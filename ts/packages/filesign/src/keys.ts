import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import {
  err,
  instantToMillis,
  ok,
  systemClock,
  type Clock,
  type Result,
} from "@seroni/core";
import { decodeBase64UrlCanonical } from "./base64url.ts";
import {
  ALG_EDDSA,
  ALG_ML_DSA_65,
  ALG_RS256,
  VerificationReason,
  validateKid,
  verificationError,
  type Algorithm,
  type VerificationError,
} from "./types.ts";

const MIN_RSA_MODULUS_BITS = 2048;
export const ED25519_PUB_BYTES = 32;
export const ED25519_SIG_BYTES = 64;
export const MLDSA65_PUB_BYTES = 1952;
export const MLDSA65_SIG_BYTES = 3309;
const MAX_JWKS_BODY_BYTES = 1024 * 1024; // 1 MiB
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface PublicJwk {
  readonly kty: string;
  readonly use: "sig";
  readonly alg: Algorithm;
  readonly kid: string;
  readonly crv?: string;
  readonly x?: string;
  readonly n?: string;
  readonly e?: string;
  readonly pub?: string;
}

export interface JwksDocument {
  readonly keys: readonly PublicJwk[];
}

function unsignedBigEndianBitLength(bytes: Uint8Array): number {
  let i = 0;
  while (i < bytes.length && bytes[i] === 0) i++;
  if (i === bytes.length) return 0;
  const first = bytes[i]!;
  return (bytes.length - i - 1) * 8 + (32 - Math.clz32(first));
}

function unsignedBigEndianToBigInt(bytes: Uint8Array): bigint {
  let val = 0n;
  for (let i = 0; i < bytes.length; i++) {
    val = (val << 8n) | BigInt(bytes[i]!);
  }
  return val;
}

function validateRsaDetails(key: KeyObject): Result<void, VerificationError> {
  const details = key.asymmetricKeyDetails;
  const modBits = details?.modulusLength ?? 0;
  if (modBits < MIN_RSA_MODULUS_BITS) {
    return err(
      verificationError(
        VerificationReason.MALFORMED,
        `RSA key must be at least ${MIN_RSA_MODULUS_BITS} bits`,
      ),
    );
  }
  const exp = details?.publicExponent;
  if (exp !== undefined && (exp < 3n || exp > 0x7fffffffn || (exp & 1n) === 0n)) {
    return err(
      verificationError(
        VerificationReason.MALFORMED,
        `RSA key has invalid public exponent ${exp.toString()}`,
      ),
    );
  }
  return ok(undefined);
}

/**
 * Public key for inbound `fc-file-sig/v1` verification.
 */
export class PublicKey {
  readonly kid: string;
  readonly alg: Algorithm;
  readonly #key: KeyObject;
  readonly #jwk: PublicJwk;

  private constructor(kid: string, alg: Algorithm, key: KeyObject, jwk: PublicJwk) {
    this.kid = kid;
    this.alg = alg;
    this.#key = key;
    this.#jwk = jwk;
  }

  /** @internal */
  static fromKeyObject(kid: string, alg: Algorithm, key: KeyObject): PublicKey {
    const rawJwk = key.export({ format: "jwk" }) as Record<string, unknown>;
    let jwk: PublicJwk;
    if (alg === ALG_EDDSA) {
      jwk = {
        kty: "OKP",
        crv: "Ed25519",
        use: "sig",
        alg: ALG_EDDSA,
        kid,
        x: String(rawJwk["x"] ?? ""),
      };
    } else if (alg === ALG_RS256) {
      jwk = {
        kty: "RSA",
        use: "sig",
        alg: ALG_RS256,
        kid,
        n: String(rawJwk["n"] ?? ""),
        e: String(rawJwk["e"] ?? ""),
      };
    } else {
      jwk = {
        kty: "AKP",
        use: "sig",
        alg: ALG_ML_DSA_65,
        kid,
        pub: String(rawJwk["pub"] ?? ""),
      };
    }
    return new PublicKey(kid, alg, key, jwk);
  }

  toJwk(): PublicJwk {
    return { ...this.#jwk };
  }

  verifyMessage(msg: Uint8Array, sig: Uint8Array): boolean {
    try {
      if (this.alg === ALG_EDDSA) {
        if (sig.byteLength !== ED25519_SIG_BYTES) return false;
        return cryptoVerify(null, msg, this.#key, sig);
      }
      if (this.alg === ALG_RS256) {
        return cryptoVerify("sha256", msg, this.#key, sig);
      }
      if (this.alg === ALG_ML_DSA_65) {
        if (sig.byteLength !== MLDSA65_SIG_BYTES) return false;
        return cryptoVerify(null, msg, this.#key, sig);
      }
      return false;
    } catch {
      return false;
    }
  }
}

/**
 * Private signing key for outbound `fc-file-sig/v1` signing.
 */
// PrivateKeyInfo { 0, { id-ml-dsa-65 }, OCTET STRING { [0] seed } } up to the 32 seed bytes.
const MLDSA65_SEED_PKCS8_PREFIX = Buffer.from("3034020100300b060960864801650304031204228020", "hex");

// OpenSSL writes the seed and the expanded key; Go's x509 reads the seed-only form alone.
function mlDsa65SeedPem(key: KeyObject): string {
  const jwk = key.export({ format: "jwk" }) as Record<string, unknown>;
  const seed = Buffer.from(String(jwk["priv"] ?? ""), "base64url");
  if (seed.byteLength !== 32) throw new Error("filesign: ML-DSA-65 key has no seed to export");
  const b64 = Buffer.concat([MLDSA65_SEED_PKCS8_PREFIX, seed]).toString("base64");
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN PRIVATE KEY-----\n${lines.join("\n")}\n-----END PRIVATE KEY-----\n`;
}

export class SigningKey {
  readonly kid: string;
  readonly alg: Algorithm;
  readonly #key: KeyObject;
  readonly #pub: PublicKey;

  private constructor(kid: string, alg: Algorithm, key: KeyObject) {
    this.kid = kid;
    this.alg = alg;
    this.#key = key;
    const pubObj = createPublicKey(key);
    this.#pub = PublicKey.fromKeyObject(kid, alg, pubObj);
  }

  /** @internal */
  static _create(kid: string, alg: Algorithm, key: KeyObject): SigningKey {
    return new SigningKey(kid, alg, key);
  }

  publicKey(): PublicKey {
    return this.#pub;
  }

  toPrivateKeyPem(): string {
    if (this.alg === ALG_ML_DSA_65) return mlDsa65SeedPem(this.#key);
    return this.#key.export({ type: "pkcs8", format: "pem" }) as string;
  }

  signMessage(msg: Uint8Array): Uint8Array {
    if (this.alg === ALG_EDDSA || this.alg === ALG_ML_DSA_65) {
      const buf = cryptoSign(null, msg, this.#key);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    const buf = cryptoSign("sha256", msg, this.#key);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
}

export function generateEd25519Key(kid: string): Result<SigningKey, VerificationError> {
  const kidRes = validateKid(kid);
  if (!kidRes.ok) return kidRes;
  const { privateKey } = generateKeyPairSync("ed25519");
  return ok(SigningKey._create(kid, ALG_EDDSA, privateKey));
}

export function generateRsaKey(
  kid: string,
  bits = MIN_RSA_MODULUS_BITS,
): Result<SigningKey, VerificationError> {
  const kidRes = validateKid(kid);
  if (!kidRes.ok) return kidRes;
  const modulusLength = bits < MIN_RSA_MODULUS_BITS ? MIN_RSA_MODULUS_BITS : bits;
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength });
  return ok(SigningKey._create(kid, ALG_RS256, privateKey));
}

export function generateMlDsa65Key(kid: string): Result<SigningKey, VerificationError> {
  const kidRes = validateKid(kid);
  if (!kidRes.ok) return kidRes;
  const { privateKey } = (
    generateKeyPairSync as unknown as (type: string) => { privateKey: KeyObject }
  )("ml-dsa-65");
  return ok(SigningKey._create(kid, ALG_ML_DSA_65, privateKey));
}

/**
 * Parses a PKCS#8 (or PKCS#1 RSA) PEM private key for Ed25519, RSA (>= 2048 bits), or ML-DSA-65.
 */
export function parsePrivateKeyPem(
  kid: string,
  pem: Uint8Array | string,
): Result<SigningKey, VerificationError> {
  const kidRes = validateKid(kid);
  if (!kidRes.ok) return kidRes;
  const text = typeof pem === "string" ? pem : Buffer.from(pem).toString("utf8");
  if (!text.includes("-----BEGIN ")) {
    return err(verificationError(VerificationReason.MALFORMED, "no PEM block found"));
  }
  let key: KeyObject;
  try {
    key = createPrivateKey(text);
  } catch (e) {
    return err(
      verificationError(
        VerificationReason.MALFORMED,
        `parse private key PEM: ${e instanceof Error ? e.message : String(e)}`,
      ),
    );
  }
  const keyType = key.asymmetricKeyType as string | undefined;
  if (keyType === "ed25519") {
    return ok(SigningKey._create(kid, ALG_EDDSA, key));
  }
  if (keyType === "rsa") {
    const check = validateRsaDetails(key);
    if (!check.ok) return check;
    return ok(SigningKey._create(kid, ALG_RS256, key));
  }
  if (keyType === "ml-dsa-65") {
    return ok(SigningKey._create(kid, ALG_ML_DSA_65, key));
  }
  return err(
    verificationError(
      VerificationReason.UNSUPPORTED_ALG,
      `unsupported private key type "${String(keyType)}"`,
    ),
  );
}

/**
 * Parses one public JWK (EdDSA OKP, RS256 RSA >= 2048-bit, or ML-DSA-65 AKP).
 * Returns `ok(null)` for unsupported/ignored key types (e.g. `use="enc"` or invalid kid),
 * or `err(...)` for malformed keys of a supported type.
 */
export function parseJwk(
  jwk: Record<string, unknown>,
): Result<PublicKey | null, VerificationError> {
  const kid = typeof jwk["kid"] === "string" ? jwk["kid"] : "";
  if (!validateKid(kid).ok) {
    return ok(null);
  }
  const use = jwk["use"];
  if (typeof use === "string" && use !== "" && use !== "sig") {
    return ok(null);
  }
  const kty = typeof jwk["kty"] === "string" ? jwk["kty"] : "";

  if (kty === "OKP") {
    const crv = typeof jwk["crv"] === "string" ? jwk["crv"] : "";
    const alg = typeof jwk["alg"] === "string" ? jwk["alg"] : "";
    if (crv !== "Ed25519" || (alg !== "" && alg !== ALG_EDDSA)) {
      return ok(null);
    }
    if ("d" in jwk) {
      return err(
        verificationError(VerificationReason.MALFORMED, "JWK must not carry private member d"),
      );
    }
    const xStr = typeof jwk["x"] === "string" ? jwk["x"] : "";
    const rawRes = decodeBase64UrlCanonical(xStr);
    if (!rawRes.ok || rawRes.value.byteLength !== ED25519_PUB_BYTES) {
      return err(
        verificationError(VerificationReason.MALFORMED, `invalid Ed25519 JWK "${kid}"`),
      );
    }
    try {
      const keyObj = createPublicKey({
        key: { kty: "OKP", crv: "Ed25519", x: xStr },
        format: "jwk",
      });
      return ok(PublicKey.fromKeyObject(kid, ALG_EDDSA, keyObj));
    } catch (e) {
      return err(
        verificationError(
          VerificationReason.MALFORMED,
          `parse Ed25519 JWK "${kid}": ${e instanceof Error ? e.message : String(e)}`,
        ),
      );
    }
  }

  if (kty === "RSA") {
    const alg = typeof jwk["alg"] === "string" ? jwk["alg"] : "";
    if (alg !== "" && alg !== ALG_RS256) {
      return ok(null);
    }
    if ("d" in jwk) {
      return err(
        verificationError(VerificationReason.MALFORMED, "JWK must not carry private member d"),
      );
    }
    const nStr = typeof jwk["n"] === "string" ? jwk["n"] : "";
    const eStr = typeof jwk["e"] === "string" ? jwk["e"] : "";
    const nbRes = decodeBase64UrlCanonical(nStr);
    const ebRes = decodeBase64UrlCanonical(eStr);
    if (
      !nbRes.ok ||
      !ebRes.ok ||
      nbRes.value.byteLength === 0 ||
      ebRes.value.byteLength === 0
    ) {
      return err(verificationError(VerificationReason.MALFORMED, `invalid RSA JWK "${kid}"`));
    }
    const bitLen = unsignedBigEndianBitLength(nbRes.value);
    const eVal = unsignedBigEndianToBigInt(ebRes.value);
    if (bitLen < MIN_RSA_MODULUS_BITS) {
      return err(
        verificationError(
          VerificationReason.MALFORMED,
          `RSA JWK "${kid}" modulus under ${MIN_RSA_MODULUS_BITS} bits`,
        ),
      );
    }
    if (eVal < 3n || eVal > 0x7fffffffn || (eVal & 1n) === 0n) {
      return err(
        verificationError(
          VerificationReason.MALFORMED,
          `RSA JWK "${kid}" invalid public exponent ${eVal.toString()} (must be odd and >= 3)`,
        ),
      );
    }
    try {
      const keyObj = createPublicKey({
        key: { kty: "RSA", n: nStr, e: eStr },
        format: "jwk",
      });
      return ok(PublicKey.fromKeyObject(kid, ALG_RS256, keyObj));
    } catch (e) {
      return err(
        verificationError(
          VerificationReason.MALFORMED,
          `parse RSA JWK "${kid}": ${e instanceof Error ? e.message : String(e)}`,
        ),
      );
    }
  }

  if (kty === "AKP") {
    const alg = typeof jwk["alg"] === "string" ? jwk["alg"] : "";
    if (alg !== ALG_ML_DSA_65) {
      return ok(null);
    }
    if ("priv" in jwk) {
      return err(
        verificationError(
          VerificationReason.MALFORMED,
          "AKP JWK must not carry private member priv",
        ),
      );
    }
    const pubStr = typeof jwk["pub"] === "string" ? jwk["pub"] : "";
    const rawRes = decodeBase64UrlCanonical(pubStr);
    if (!rawRes.ok || rawRes.value.byteLength !== MLDSA65_PUB_BYTES) {
      return err(
        verificationError(VerificationReason.MALFORMED, `invalid ML-DSA-65 JWK "${kid}"`),
      );
    }
    try {
      const keyObj = createPublicKey({
        key: { kty: "AKP", alg: ALG_ML_DSA_65, pub: pubStr } as unknown as Record<string, unknown>,
        format: "jwk",
      });
      return ok(PublicKey.fromKeyObject(kid, ALG_ML_DSA_65, keyObj));
    } catch (e) {
      return err(
        verificationError(
          VerificationReason.MALFORMED,
          `parse ML-DSA-65 JWK "${kid}": ${e instanceof Error ? e.message : String(e)}`,
        ),
      );
    }
  }

  return ok(null);
}

/**
 * Resolves a public key by `kid`.
 */
export interface KeySource {
  key(
    kid: string,
    signal?: AbortSignal,
  ): Promise<Result<PublicKey | null, VerificationError>> | Result<PublicKey | null, VerificationError>;
}

/**
 * In-memory set of public keys indexed by `kid`.
 */
export class KeySet implements KeySource {
  readonly #keys = new Map<string, PublicKey>();
  readonly #list: PublicKey[] = [];

  static fromPublicKeys(keys: readonly PublicKey[]): Result<KeySet, VerificationError> {
    const ks = new KeySet();
    for (const k of keys) {
      const res = ks.add(k);
      if (!res.ok) return res;
    }
    return ok(ks);
  }

  static fromSigners(signers: readonly SigningKey[]): Result<KeySet, VerificationError> {
    return KeySet.fromPublicKeys(signers.map((s) => s.publicKey()));
  }

  add(key: PublicKey): Result<void, VerificationError> {
    const kidRes = validateKid(key.kid);
    if (!kidRes.ok) return kidRes;
    if (this.#keys.has(key.kid)) {
      return err(
        verificationError(VerificationReason.MALFORMED, `duplicate kid "${key.kid}"`),
      );
    }
    this.#keys.set(key.kid, key);
    this.#list.push(key);
    return ok(undefined);
  }

  key(kid: string): Result<PublicKey | null, VerificationError> {
    return ok(this.#keys.get(kid) ?? null);
  }

  toJwks(): JwksDocument {
    return { keys: this.#list.map((k) => k.toJwk()) };
  }

  marshalJwks(): Uint8Array {
    return UTF8_ENCODER.encode(JSON.stringify(this.toJwks()));
  }
}

/**
 * Parses a JWKS JSON document into a `KeySet`.
 */
export function parseJwks(data: Uint8Array | string): Result<KeySet, VerificationError> {
  let text: string;
  if (typeof data === "string") {
    text = data;
  } else {
    try {
      text = UTF8_DECODER.decode(data);
    } catch {
      return err(verificationError(VerificationReason.MALFORMED, "JWKS is not valid UTF-8"));
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return err(
      verificationError(
        VerificationReason.MALFORMED,
        `parse JWKS: ${e instanceof Error ? e.message : String(e)}`,
      ),
    );
  }
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    !Array.isArray((parsed as Record<string, unknown>)["keys"])
  ) {
    return err(verificationError(VerificationReason.MALFORMED, "JWKS missing keys array"));
  }
  const keysArr = (parsed as { keys: unknown[] }).keys;
  const ks = new KeySet();
  for (const item of keysArr) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const pubRes = parseJwk(item as Record<string, unknown>);
    if (!pubRes.ok) return pubRes;
    if (pubRes.value === null) continue;
    const addRes = ks.add(pubRes.value);
    if (!addRes.ok) return addRes;
  }
  return ok(ks);
}

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface JwksFetcherOptions {
  /** Custom fetch function (supplying one permits `http://` URLs unless `allowInsecureHttp: false`). */
  readonly fetch?: FetchLike;
  /** Explicitly allow `http://` URLs. Defaults to `true` when custom `fetch` is supplied, `false` otherwise. */
  readonly allowInsecureHttp?: boolean;
  /** Cache TTL in milliseconds (default: 1 hour). */
  readonly ttlMs?: number;
  /** Minimum wait before refetching on an unknown `kid` in milliseconds (default: 1 minute). */
  readonly refetchMinWaitMs?: number;
  /** Request timeout in milliseconds (default: 10 seconds). */
  readonly timeoutMs?: number;
  readonly clock?: Clock;
}

/**
 * Caching HTTP `KeySource` for `/.well-known/file-signing-keys.json`.
 * By default requires `https://`, refuses HTTP redirects, and caps response body at 1 MiB.
 */
export class JwksFetcher implements KeySource {
  readonly #url: string;
  readonly #fetch: FetchLike;
  readonly #allowInsecureHttp: boolean;
  readonly #ttlMs: number;
  readonly #refetchMinWaitMs: number;
  readonly #timeoutMs: number;
  readonly #clock: Clock;

  #ks: KeySet | null = null;
  #fetchedMs = -Infinity;
  #inFlight: Promise<Result<KeySet, VerificationError>> | null = null;

  constructor(jwksUrl: string, opts: JwksFetcherOptions = {}) {
    this.#url = jwksUrl;
    this.#fetch = opts.fetch ?? globalThis.fetch;
    this.#allowInsecureHttp = opts.allowInsecureHttp ?? opts.fetch !== undefined;
    this.#ttlMs = opts.ttlMs ?? 60 * 60 * 1000;
    this.#refetchMinWaitMs = opts.refetchMinWaitMs ?? 60 * 1000;
    this.#timeoutMs = opts.timeoutMs ?? 10_000;
    this.#clock = opts.clock ?? systemClock();
  }

  async key(
    kid: string,
    signal?: AbortSignal,
  ): Promise<Result<PublicKey | null, VerificationError>> {
    const nowMs = instantToMillis(this.#clock.now());
    const cached = this.#ks;
    const ageMs = nowMs - this.#fetchedMs;

    if (cached !== null && ageMs < this.#ttlMs) {
      const found = cached.key(kid);
      if (found.ok && found.value !== null) {
        return found;
      }
      if (ageMs < this.#refetchMinWaitMs) {
        return ok(null);
      }
    }

    const refreshRes = await this.#refresh(signal);
    if (!refreshRes.ok) {
      if (cached !== null) {
        return cached.key(kid);
      }
      return refreshRes;
    }
    return refreshRes.value.key(kid);
  }

  async #refresh(signal?: AbortSignal): Promise<Result<KeySet, VerificationError>> {
    if (this.#inFlight !== null) {
      return this.#inFlight;
    }
    const p = this.#doFetch(signal).finally(() => {
      this.#inFlight = null;
    });
    this.#inFlight = p;
    return p;
  }

  async #doFetch(signal?: AbortSignal): Promise<Result<KeySet, VerificationError>> {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(this.#url);
    } catch {
      return err(
        verificationError(
          VerificationReason.KEY_UNAVAILABLE,
          `invalid JWKS URL "${this.#url}"`,
        ),
      );
    }
    if (!parsedUrl.host) {
      return err(
        verificationError(
          VerificationReason.KEY_UNAVAILABLE,
          `invalid JWKS URL "${this.#url}"`,
        ),
      );
    }
    if (
      parsedUrl.protocol !== "https:" &&
      (!this.#allowInsecureHttp || parsedUrl.protocol !== "http:")
    ) {
      return err(
        verificationError(
          VerificationReason.KEY_UNAVAILABLE,
          `JWKS URL "${this.#url}" must use https scheme`,
        ),
      );
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const resp = await this.#fetch(this.#url, {
        method: "GET",
        headers: { Accept: "application/json" },
        redirect: "error",
        signal: controller.signal,
      });
      if (resp.status >= 300 && resp.status < 400) {
        return err(
          verificationError(
            VerificationReason.KEY_UNAVAILABLE,
            `HTTP redirects are not permitted for JWKS fetch (status ${resp.status})`,
          ),
        );
      }
      if (resp.status !== 200) {
        return err(
          verificationError(
            VerificationReason.KEY_UNAVAILABLE,
            `fetch JWKS ${this.#url}: HTTP ${resp.status}`,
          ),
        );
      }

      const bodyRes = await readResponseBounded(resp, MAX_JWKS_BODY_BYTES);
      if (!bodyRes.ok) return bodyRes;

      const ksRes = parseJwks(bodyRes.value);
      if (!ksRes.ok) {
        return err(
          verificationError(
            VerificationReason.KEY_UNAVAILABLE,
            `fetch JWKS ${this.#url}: ${ksRes.error.detail}`,
          ),
        );
      }
      this.#ks = ksRes.value;
      this.#fetchedMs = instantToMillis(this.#clock.now());
      return ok(ksRes.value);
    } catch (e) {
      return err(
        verificationError(
          VerificationReason.KEY_UNAVAILABLE,
          `fetch JWKS ${this.#url}: ${e instanceof Error ? e.message : String(e)}`,
        ),
      );
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
}

async function readResponseBounded(
  resp: Response,
  maxBytes: number,
): Promise<Result<Uint8Array, VerificationError>> {
  if (!resp.body) {
    const ab = await resp.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      return err(
        verificationError(
          VerificationReason.KEY_UNAVAILABLE,
          "JWKS body exceeds 1 MiB limit",
        ),
      );
    }
    return ok(new Uint8Array(ab));
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          return err(
            verificationError(
              VerificationReason.KEY_UNAVAILABLE,
              "JWKS body exceeds 1 MiB limit",
            ),
          );
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return ok(out);
}
