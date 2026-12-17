import {
  createHash,
  createPublicKey,
  timingSafeEqual,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import {
  ApplicationCode,
  ClientId,
  PrincipalId,
  createContext,
  err,
  ok,
  serviceError,
  startupError,
  systemClock,
  type Clock,
  type Context,
  type CorrelationId,
  type Instant,
  type Permission,
  type Result,
  type ServiceError,
  type StartupError,
  type StartupProblem,
} from "@seroni/core";
import type { Db, MigrationSet } from "@seroni/db";
import {
  problem,
  type ContextResolver,
  type HttpMiddleware,
  type HttpRequestState,
} from "@seroni/http";
import type { RedisClient } from "@seroni/redis";
import { decodeBase64UrlCanonical, encodeBase64Url } from "./base64url.ts";
import type { FieldNonces } from "./cookie-keys.ts";
import type { JwksCache, ParsedJwk } from "./jwt.ts";

// ---------------------------------------------------------------------------
// Constants (docs/contracts/sessions-and-login.md section 15 & RFC 9449)
// ---------------------------------------------------------------------------

export const FIELD_TOKEN_TYPE = "logres-field+jwt";
export const LEGACY_FIELD_TOKEN_TYPE = "fc-field+jwt";
export const DPOP_PROOF_TYPE = "dpop+jwt";
export const DPOP_PROOF_ALG = "ES256";
export const FIELD_SUB_PREFIX = "fwu_";

/** Maximum accepted length for a compact JWS (token or proof) per contract §5.5. */
export const MAX_FIELD_TOKEN_LENGTH = 16_384;
/** Maximum accepted length for a DPoP proof `jti` claim per contract §15.3. */
export const MAX_DPOP_JTI_LENGTH = 256;
/** Default clock skew tolerance (seconds) for field access token exp/nbf/iat (§5.5 / §15.2). */
export const DEFAULT_FIELD_CLOCK_SKEW_SEC = 60;
/** Default DPoP proof `iat` window (24 hours; field devices keep bad time, §15.3). */
export const DEFAULT_PROOF_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Default DPoP `(jkt, jti)` replay cache TTL: two 5-min nonce buckets + 1 min = 11 min (§15.4). */
export const FIELD_REPLAY_WINDOW_MS = 11 * 60 * 1000;

const ML_DSA_65_SIG_BYTES = 3309;
const MIN_RSA_MODULUS_BITS = 2048;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// NIST P-256 (secp256r1) curve parameters: y^2 = x^3 - 3x + b (mod p)
const P256_P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const P256_B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

/** Impersonation actor (`act` claim, RFC 8693). */
export interface FieldActor {
  readonly id: string;
  readonly type: string;
  readonly name: string;
}

/** Verified field worker on a verified DPoP device (contract §15.5). */
export interface FieldPrincipal {
  /** Worker principal id (`sub`, `fwu_...`). */
  readonly workerId: string;
  /** Worker code (`worker_code`). */
  readonly workerCode: string;
  /** Worker display name (`name`). */
  readonly name: string;
  /** Platform client id (`client_id`, `clt_...`). */
  readonly clientId: string;
  /** Client identifier (`client_identifier`, used as the `Context`'s `ClientId`). */
  readonly clientIdentifier: string;
  /** Application code (`aud`). */
  readonly appCode: string;
  /** Enrolled device id (`device_id`); empty string when `UNENROLLED`. */
  readonly deviceId: string;
  /** Device mode (`PERSONAL`, `SHARED`, `UNENROLLED`). */
  readonly deviceMode: string;
  /** Authentication method references (`amr`). */
  readonly amr: readonly string[];
  /** Authentication timestamp (`auth_time`), when present. */
  readonly authTime?: Instant;
  /** Login family / session id (`sid`). */
  readonly sessionId: string;
  /** Access token expiry (`exp`). */
  readonly expiresAt: Instant;
  /** Impersonation actor (`act`), when present. */
  readonly actor?: FieldActor;
  /** Whether this is a test identity (`test: true`). */
  readonly test: boolean;
  /** Linked platform user id (`linked_principal_id`); empty when absent; audit-only. */
  readonly linkedPrincipalId: string;
  /** RFC 7638 JWK thumbprint of the bound device key (`cnf.jkt`). */
  readonly keyThumbprint: string;
}

/** Refusal reasons defined by contract §5.5, §15.2, and §15.3. */
export type FieldInvalidReason =
  | "malformed"
  | "alg"
  | "crit"
  | "kid"
  | "unknown_kid"
  | "signature"
  | "wrong_typ"
  | "iss"
  | "wrong_aud"
  | "expired"
  | "not_yet_valid"
  | "iat"
  | "wrong_token_use"
  | "sub"
  | "claims"
  | "pcr"
  | "missing_proof"
  | "invalid_proof"
  | "jkt_mismatch"
  | "htm_mismatch"
  | "htu_mismatch"
  | "ath_mismatch"
  | "stale_proof"
  | "replayed";

/** Closed set of outcomes from `FieldTokens.verify`. */
export type FieldVerifyOutcome =
  | { readonly kind: "valid"; readonly principal: FieldPrincipal }
  | { readonly kind: "invalid"; readonly reason: FieldInvalidReason; readonly message: string }
  | { readonly kind: "nonce_required"; readonly message: string }
  | { readonly kind: "unavailable"; readonly reason: string };

/** Minimal public EC P-256 JWK shape embedded in a DPoP proof header. */
export interface EcP256PublicJwk {
  readonly kty: string;
  readonly crv: string;
  readonly x: string;
  readonly y: string;
  readonly [key: string]: unknown;
}

/** Cryptographically verified DPoP proof claims (RFC 9449). */
export interface ParsedDpopProof {
  readonly jkt: string;
  readonly htm: string;
  readonly htu: string;
  readonly ath: string;
  readonly nonce: string;
  readonly jti: string;
  readonly iatSec: number;
  readonly header: Readonly<Record<string, unknown>>;
  readonly claims: Readonly<Record<string, unknown>>;
}

// ---------------------------------------------------------------------------
// Low-level Crypto, Canonicalization, and JWK Helpers
// ---------------------------------------------------------------------------

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

function parseJsonObject(bytes: Uint8Array): Record<string, unknown> | null {
  try {
    const text = UTF8_DECODER.decode(bytes);
    const parsed: unknown = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function constantTimeEqualsAscii(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.byteLength !== bb.byteLength) return false;
  return timingSafeEqual(ab, bb);
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let n = 0n;
  for (let i = 0; i < bytes.byteLength; i++) {
    n = (n << 8n) | BigInt(bytes[i]!);
  }
  return n;
}

function modP256(n: bigint): bigint {
  const r = n % P256_P;
  return r >= 0n ? r : r + P256_P;
}

function isOnP256Curve(xBytes: Uint8Array, yBytes: Uint8Array): boolean {
  if (xBytes.byteLength !== 32 || yBytes.byteLength !== 32) return false;
  const x = bytesToBigInt(xBytes);
  const y = bytesToBigInt(yBytes);
  if (x < 0n || x >= P256_P || y < 0n || y >= P256_P) return false;
  const lhs = modP256(y * y);
  const x2 = modP256(x * x);
  const rhs = modP256(x2 * x - 3n * x + P256_B);
  return lhs === rhs;
}

interface VerifiedP256Jwk {
  readonly publicKey: KeyObject;
  readonly jkt: string;
}

function parseP256ProofJwk(raw: unknown): VerifiedP256Jwk | null {
  if (!isPlainObject(raw)) return null;
  if (raw["kty"] !== "EC" || raw["crv"] !== "P-256") return null;
  // Private key material MUST NOT appear in a DPoP proof JWK (RFC 9449 §4.2)
  if ("d" in raw) return null;

  const xStr = raw["x"];
  const yStr = raw["y"];
  if (typeof xStr !== "string" || typeof yStr !== "string") return null;

  const xDecoded = decodeBase64UrlCanonical(xStr);
  const yDecoded = decodeBase64UrlCanonical(yStr);
  if (!xDecoded.ok || !yDecoded.ok) return null;

  const xBytes = xDecoded.value;
  const yBytes = yDecoded.value;
  if (xBytes.byteLength !== 32 || yBytes.byteLength !== 32) return null;
  if (!isOnP256Curve(xBytes, yBytes)) return null;

  const canonX = encodeBase64Url(xBytes);
  const canonY = encodeBase64Url(yBytes);

  let publicKey: KeyObject;
  try {
    publicKey = createPublicKey({
      key: { kty: "EC", crv: "P-256", x: canonX, y: canonY },
      format: "jwk",
    });
  } catch {
    return null;
  }
  if (publicKey.asymmetricKeyType !== "ec") return null;

  // RFC 7638 §3.2 canonical member order for EC keys: crv, kty, x, y
  const canonical = `{"crv":"P-256","kty":"EC","x":"${canonX}","y":"${canonY}"}`;
  const digest = createHash("sha256").update(canonical, "utf8").digest();
  const jkt = encodeBase64Url(new Uint8Array(digest));
  return { publicKey, jkt };
}

/**
 * Computes the RFC 7638 SHA-256 JWK thumbprint (`jkt`) of a public EC P-256 JWK.
 * Rejects private key members (`d`), non-canonical base64url coordinates, and off-curve points.
 */
export function computeP256JwkThumbprint(
  jwk: EcP256PublicJwk,
): Result<string, "invalid_jwk"> {
  const parsed = parseP256ProofJwk(jwk);
  if (!parsed) return err("invalid_jwk");
  return ok(parsed.jkt);
}

/**
 * Computes the RFC 9449 `ath` (access token hash): `base64url(SHA-256(ASCII(accessToken)))`.
 */
export function computeDpopAccessTokenHash(accessToken: string): string {
  const digest = createHash("sha256").update(accessToken, "utf8").digest();
  return encodeBase64Url(new Uint8Array(digest));
}

/**
 * Strips any query (`?...`) and fragment (`#...`) component from a URL or raw request path
 * without normalizing percent-encoding (RFC 9449 §4.2 / contract §15.3).
 */
export function stripQueryAndFragment(urlOrPath: string): string {
  let end = urlOrPath.length;
  const qIdx = urlOrPath.indexOf("?");
  if (qIdx >= 0 && qIdx < end) end = qIdx;
  const hIdx = urlOrPath.indexOf("#");
  if (hIdx >= 0 && hIdx < end) end = hIdx;
  return urlOrPath.slice(0, end);
}

/**
 * Canonicalizes the expected DPoP `htu` from the configured `publicBaseUrl` and the request's
 * escaped path (stripping any query/fragment). Never consults the HTTP `Host` header.
 */
export function canonicalizeHtu(publicBaseUrl: string, rawPath: string): string {
  const base = publicBaseUrl.replace(/\/+$/, "");
  const cleanPath = stripQueryAndFragment(rawPath);
  if (cleanPath.length === 0) return `${base}/`;
  return cleanPath.startsWith("/") ? `${base}${cleanPath}` : `${base}/${cleanPath}`;
}

/**
 * Parses and cryptographically verifies an RFC 9449 compact JWS DPoP proof (`typ: "dpop+jwt"`,
 * `alg: "ES256"`, embedded public P-256 `jwk`, canonical base64url segments, IEEE P1363 64-byte sig).
 *
 * The input is checked as received and never trimmed (`docs/contracts/token-spelling.md`).
 */
export function parseAndVerifyDpopProof(
  compact: string,
): Result<ParsedDpopProof, "invalid_proof"> {
  if (typeof compact !== "string" || compact.length === 0 || compact.length > MAX_FIELD_TOKEN_LENGTH) {
    return err("invalid_proof");
  }

  const d1 = compact.indexOf(".");
  if (d1 <= 0) return err("invalid_proof");
  const d2 = compact.indexOf(".", d1 + 1);
  if (d2 <= d1 + 1 || compact.indexOf(".", d2 + 1) >= 0) {
    return err("invalid_proof");
  }

  const part0 = compact.slice(0, d1);
  const part1 = compact.slice(d1 + 1, d2);
  const part2 = compact.slice(d2 + 1);
  if (part2.length === 0) return err("invalid_proof");

  // 1. Decode and validate header
  const headerBytes = decodeBase64UrlCanonical(part0);
  if (!headerBytes.ok) return err("invalid_proof");
  const header = parseJsonObject(headerBytes.value);
  if (!header) return err("invalid_proof");
  if (
    header["typ"] !== DPOP_PROOF_TYPE ||
    header["alg"] !== DPOP_PROOF_ALG ||
    "crit" in header
  ) {
    return err("invalid_proof");
  }

  const parsedKey = parseP256ProofJwk(header["jwk"]);
  if (!parsedKey) return err("invalid_proof");

  // 2. Decode and verify ES256 (IEEE P1363 r||s, 64 bytes) signature over exact ASCII "<part0>.<part1>"
  const sigBytes = decodeBase64UrlCanonical(part2);
  if (!sigBytes.ok || sigBytes.value.byteLength !== 64) {
    return err("invalid_proof");
  }
  const signingInput = Buffer.from(`${part0}.${part1}`, "ascii");
  let sigOk = false;
  try {
    sigOk = cryptoVerify(
      "sha256",
      signingInput,
      { key: parsedKey.publicKey, dsaEncoding: "ieee-p1363" },
      sigBytes.value,
    );
  } catch {
    sigOk = false;
  }
  if (!sigOk) return err("invalid_proof");

  // 3. Decode payload strictly as canonical base64url + JSON object
  const payloadBytes = decodeBase64UrlCanonical(part1);
  if (!payloadBytes.ok) return err("invalid_proof");
  const claims = parseJsonObject(payloadBytes.value);
  if (!claims) return err("invalid_proof");

  const iat = claims["iat"];
  if (typeof iat !== "number" || !Number.isFinite(iat)) {
    return err("invalid_proof");
  }
  const jti = claims["jti"];
  if (typeof jti !== "string" || jti.length === 0 || jti.length > MAX_DPOP_JTI_LENGTH) {
    return err("invalid_proof");
  }

  return ok({
    jkt: parsedKey.jkt,
    htm: typeof claims["htm"] === "string" ? claims["htm"] : "",
    htu: typeof claims["htu"] === "string" ? claims["htu"] : "",
    ath: typeof claims["ath"] === "string" ? claims["ath"] : "",
    nonce: typeof claims["nonce"] === "string" ? claims["nonce"] : "",
    jti,
    iatSec: Math.floor(iat),
    header,
    claims,
  });
}

// ---------------------------------------------------------------------------
// DPoP Replay Stores (Memory, Redis, SQL)
// ---------------------------------------------------------------------------

/**
 * Replay cache for DPoP `(jkt, jti)` pairs (contract §15.4).
 */
export interface FieldReplayStore {
  /**
   * Records `(jkt, jti)` for `ttlMs`.
   * - `ok(true)`  -> unseen pair, recorded (request allowed)
   * - `ok(false)` -> already seen within TTL (request rejected as `replayed`)
   * - `err(msg)`  -> cache unavailable (request answered HTTP 503 `UNAVAILABLE`)
   */
  remember(jkt: string, jti: string, ttlMs: number): Promise<Result<boolean, string>>;
}

export interface MemoryFieldReplayStoreOptions {
  readonly clock?: Clock;
}

/**
 * In-process DPoP replay cache (single-instance / tests).
 * Sweeps expired entries every 1024 insertions.
 */
export class MemoryFieldReplayStore implements FieldReplayStore {
  readonly #clock: Clock;
  readonly #seen = new Map<string, number>();
  #inserts = 0;

  constructor(opts: MemoryFieldReplayStoreOptions = {}) {
    this.#clock = opts.clock ?? systemClock();
  }

  async remember(jkt: string, jti: string, ttlMs: number): Promise<Result<boolean, string>> {
    const nowMs = Number(this.#clock.now());
    const key = `${jkt}\x00${jti}`;
    const existingExp = this.#seen.get(key);
    if (existingExp !== undefined && nowMs < existingExp) {
      return ok(false);
    }
    this.#seen.set(key, nowMs + Math.max(1, ttlMs));
    this.#inserts++;
    if (this.#inserts % 1024 === 0) {
      for (const [k, exp] of this.#seen) {
        if (nowMs >= exp) {
          this.#seen.delete(k);
        }
      }
    }
    return ok(true);
  }
}

export function memoryFieldReplayStore(
  opts: MemoryFieldReplayStoreOptions = {},
): MemoryFieldReplayStore {
  return new MemoryFieldReplayStore(opts);
}

export const DEFAULT_REDIS_DPOP_REPLAY_PREFIX = "fw:dpop:";

export interface RedisFieldReplayStoreOptions {
  /** Key prefix (default: `"fw:dpop:"`, giving `fw:dpop:{jkt}:{jti}` per contract §15.4). */
  readonly prefix?: string;
}

/**
 * Redis-backed DPoP replay store using atomic `SET fw:dpop:{jkt}:{jti} 1 NX PX <ttlMs>`.
 */
export function redisFieldReplayStore(
  redis: RedisClient,
  opts: RedisFieldReplayStoreOptions = {},
): FieldReplayStore {
  const prefix = opts.prefix ?? DEFAULT_REDIS_DPOP_REPLAY_PREFIX;
  return {
    async remember(jkt: string, jti: string, ttlMs: number): Promise<Result<boolean, string>> {
      const key = `${prefix}${jkt}:${jti}`;
      const res = await redis.set(key, "1", {
        nx: true,
        pxMs: Math.max(1, Math.trunc(ttlMs)),
      });
      if (!res.ok) return err(res.error.message);
      return ok(res.value);
    },
  };
}

/**
 * Optional SQL migration set for the PostgreSQL DPoP replay table (`fw_dpop_replay`).
 */
export const FIELD_REPLAY_MIGRATION_SET: MigrationSet = {
  module: "auth-field-replay",
  migrations: [
    {
      version: 1,
      description: "create_dpop_replay_table",
      sql: `CREATE TABLE fw_dpop_replay (
    key_hash   text        PRIMARY KEY,
    expires_at timestamptz NOT NULL
);
CREATE INDEX fw_dpop_replay_expires_at ON fw_dpop_replay (expires_at);
`,
    },
  ],
};

export interface SqlFieldReplayStoreOptions {
  readonly clock?: Clock;
}

export interface SqlFieldReplayStore extends FieldReplayStore {
  purgeExpired(): Promise<Result<number, string>>;
}

function hashReplayKey(jkt: string, jti: string): string {
  return createHash("sha256").update(jkt, "utf8").update("\x00").update(jti, "utf8").digest("hex");
}

/**
 * PostgreSQL-backed atomic DPoP replay store against `fw_dpop_replay`.
 */
export function sqlFieldReplayStore(
  db: Db,
  opts: SqlFieldReplayStoreOptions = {},
): SqlFieldReplayStore {
  const clock = opts.clock ?? systemClock();
  return {
    async remember(jkt: string, jti: string, ttlMs: number): Promise<Result<boolean, string>> {
      const nowMs = Number(clock.now());
      const nowIso = new Date(nowMs).toISOString();
      const expIso = new Date(nowMs + Math.max(1, ttlMs)).toISOString();
      const keyHash = hashReplayKey(jkt, jti);
      const res = await db.execute(
        `INSERT INTO fw_dpop_replay (key_hash, expires_at)
         VALUES ($1, $2::timestamptz)
         ON CONFLICT (key_hash) DO UPDATE
           SET expires_at = EXCLUDED.expires_at
           WHERE fw_dpop_replay.expires_at <= $3::timestamptz`,
        [keyHash, expIso, nowIso],
      );
      if (!res.ok) return err(res.error.message);
      return ok(res.value > 0);
    },
    async purgeExpired(): Promise<Result<number, string>> {
      const nowIso = new Date(Number(clock.now())).toISOString();
      const res = await db.execute(
        `DELETE FROM fw_dpop_replay WHERE expires_at <= $1::timestamptz`,
        [nowIso],
      );
      if (!res.ok) return err(res.error.message);
      return ok(res.value);
    },
  };
}

// ---------------------------------------------------------------------------
// Field Access Token + DPoP Proof Verifier (`FieldTokens`)
// ---------------------------------------------------------------------------

export interface FieldTokensOptions {
  /** Platform OIDC issuer URL (trailing slash stripped before comparing). */
  readonly issuer: string;
  /** Application code expected as the token's `aud` claim. */
  readonly appCode: string;
  /** Application public base URL (`auth.public-base-url`, used to construct `htu`). */
  readonly publicBaseUrl: string;
  /** Platform JWKS cache (shared with `JwtVerifier`). */
  readonly jwks: JwksCache;
  /** Stateless application nonce generator/verifier derived from `CookieKeys`. Required unless `skipNonce` is true. */
  readonly nonces?: FieldNonces;
  /** Replay cache for `(jkt, jti)` pairs (default: in-memory single-instance cache). */
  readonly replay?: FieldReplayStore;
  /** Injected clock (default: `systemClock()`). */
  readonly clock?: Clock;
  /** Clock skew allowance in seconds for access token exp/nbf/iat (default: 60). */
  readonly clockSkewSec?: number;
  /** Allowed proof `iat` drift window in milliseconds (default: 24h). */
  readonly proofWindowMs?: number;
  /** Replay cache TTL in milliseconds (default: 11m). */
  readonly replayWindowMs?: number;
  /** Test/conformance-only flag to skip application nonce verification (§15.9). */
  readonly skipNonce?: boolean;
}

function readStringClaim(claims: Readonly<Record<string, unknown>>, key: string): string {
  const val = claims[key];
  return typeof val === "string" ? val : "";
}

function readStringArrayClaim(val: unknown): readonly string[] {
  if (typeof val === "string") return [val];
  if (!Array.isArray(val)) return [];
  const out: string[] = [];
  for (const item of val) {
    if (typeof item === "string") {
      out.push(item);
    }
  }
  return out;
}

function verifyFieldAccessTokenSignature(
  alg: "RS256" | "ML-DSA-65",
  signingInput: Uint8Array,
  sigBytes: Uint8Array,
  key: ParsedJwk,
): boolean {
  if (key.alg !== undefined && key.alg !== alg) return false;
  try {
    if (alg === "RS256") {
      if (key.kty !== "RSA" || key.keyObject.asymmetricKeyType !== "rsa") return false;
      const bits = key.keyObject.asymmetricKeyDetails?.modulusLength;
      if (bits !== undefined && bits < MIN_RSA_MODULUS_BITS) return false;
      return cryptoVerify("sha256", signingInput, key.keyObject, sigBytes);
    }
    if (key.kty !== "AKP" || key.keyObject.asymmetricKeyType !== "ml-dsa-65") return false;
    if (sigBytes.byteLength !== ML_DSA_65_SIG_BYTES) return false;
    return cryptoVerify(null, signingInput, key.keyObject, sigBytes);
  } catch {
    return false;
  }
}

function toInstantFromSeconds(sec: number): Instant {
  return (Math.floor(sec) * 1000) as Instant;
}

function checkAccessTokenTimes(
  claims: Readonly<Record<string, unknown>>,
  nowMs: number,
  skewSec: number,
): FieldInvalidReason | null {
  const skewMs = skewSec * 1000;
  const exp = claims["exp"];
  if (typeof exp !== "number" || !Number.isFinite(exp)) {
    return "expired";
  }
  if (!(nowMs < Math.floor(exp) * 1000 + skewMs)) {
    return "expired";
  }

  if ("nbf" in claims && claims["nbf"] !== undefined) {
    const nbf = claims["nbf"];
    if (typeof nbf !== "number" || !Number.isFinite(nbf)) {
      return "not_yet_valid";
    }
    if (nowMs < Math.floor(nbf) * 1000 - skewMs) {
      return "not_yet_valid";
    }
  }

  if ("iat" in claims && claims["iat"] !== undefined) {
    const iat = claims["iat"];
    if (typeof iat !== "number" || !Number.isFinite(iat)) {
      return "iat";
    }
    if (Math.floor(iat) * 1000 > nowMs + skewMs) {
      return "iat";
    }
  }

  return null;
}

/**
 * Verifier for FlowCatalyst/Logres field-worker access tokens and RFC 9449 ES256 DPoP proofs
 * (`docs/contracts/sessions-and-login.md` §15).
 */
export class FieldTokens {
  readonly #issuer: string;
  readonly #appCode: string;
  readonly #publicBaseUrl: string;
  readonly #jwks: JwksCache;
  readonly #nonces: FieldNonces | undefined;
  readonly #replay: FieldReplayStore;
  readonly #clock: Clock;
  readonly #clockSkewSec: number;
  readonly #proofWindowMs: number;
  readonly #replayWindowMs: number;
  readonly #skipNonce: boolean;

  constructor(opts: FieldTokensOptions) {
    if (!opts.skipNonce && !opts.nonces) {
      throw new Error("FieldTokens requires FieldNonces unless skipNonce is enabled for conformance tests");
    }
    this.#issuer = opts.issuer.replace(/\/+$/, "");
    this.#appCode = opts.appCode;
    this.#publicBaseUrl = opts.publicBaseUrl.replace(/\/+$/, "");
    this.#jwks = opts.jwks;
    this.#nonces = opts.nonces;
    this.#clock = opts.clock ?? systemClock();
    this.#replay = opts.replay ?? new MemoryFieldReplayStore({ clock: this.#clock });
    this.#clockSkewSec = opts.clockSkewSec ?? DEFAULT_FIELD_CLOCK_SKEW_SEC;
    this.#proofWindowMs = opts.proofWindowMs ?? DEFAULT_PROOF_WINDOW_MS;
    this.#replayWindowMs = opts.replayWindowMs ?? FIELD_REPLAY_WINDOW_MS;
    this.#skipNonce = opts.skipNonce ?? false;
  }

  /**
   * Validates configuration and constructs a `FieldTokens` verifier returning `Result<FieldTokens, StartupError>`.
   */
  static create(opts: FieldTokensOptions): Result<FieldTokens, StartupError> {
    const problems: StartupProblem[] = [];
    if (!opts.issuer || opts.issuer.trim().length === 0) {
      problems.push({ module: "auth", key: "auth.issuer", message: "auth.issuer is required for field workers" });
    }
    if (!opts.appCode || opts.appCode.trim().length === 0) {
      problems.push({
        module: "auth",
        key: "flowcatalyst.application-code",
        message: "application code is required for field workers",
      });
    }
    if (!opts.publicBaseUrl || opts.publicBaseUrl.trim().length === 0) {
      problems.push({
        module: "auth",
        key: "auth.public-base-url",
        message: "auth.public-base-url is required for field workers",
      });
    }
    if (!opts.skipNonce && !opts.nonces) {
      problems.push({
        module: "auth",
        key: "auth.cookie-keys",
        message: "FieldNonces (from auth.cookie-keys) is required for field workers",
      });
    }
    if (problems.length > 0) {
      return err(startupError(problems));
    }
    return ok(new FieldTokens(opts));
  }

  /**
   * Constructs a `FieldTokens` verifier configured for `conformance/field/` vectors (§15.9):
   * application-nonce check disabled and 5-minute proof `iat` window by default.
   */
  static forConformance(opts: {
    readonly issuer: string;
    readonly appCode: string;
    readonly publicBaseUrl?: string;
    readonly jwks: JwksCache;
    readonly clock?: Clock;
    readonly replay?: FieldReplayStore;
    readonly proofWindowMs?: number;
  }): FieldTokens {
    return new FieldTokens({
      issuer: opts.issuer,
      appCode: opts.appCode,
      publicBaseUrl: opts.publicBaseUrl ?? "https://app.example.test",
      jwks: opts.jwks,
      ...(opts.clock !== undefined ? { clock: opts.clock } : {}),
      ...(opts.replay !== undefined ? { replay: opts.replay } : {}),
      proofWindowMs: opts.proofWindowMs ?? 5 * 60 * 1000,
      skipNonce: true,
    });
  }

  get issuer(): string {
    return this.#issuer;
  }

  get appCode(): string {
    return this.#appCode;
  }

  /** The public base URL without a trailing slash: what a proof's `htu` starts with. */
  get publicBaseUrl(): string {
    return this.#publicBaseUrl;
  }

  /** Issues a fresh application `DPoP-Nonce` header value for the current time bucket. */
  nonce(): string {
    if (!this.#nonces) return "";
    return this.#nonces.issue(this.#clock.now());
  }

  /**
   * Verifies ONLY the field access token (signature, header `typ`, and §15.2 claims)
   * without requiring a DPoP proof.
   */
  async verifyAccessTokenOnly(token: string): Promise<FieldVerifyOutcome> {
    const res = await this.#verifyAccessToken(token, Number(this.#clock.now()));
    if (res.kind !== "token_valid") return res;
    return { kind: "valid", principal: res.principal };
  }

  /**
   * Verifies a field access token + DPoP proof for a request targeting `publicBaseUrl + escapedPath`.
   */
  async verify(
    token: string,
    proof: string,
    method: string,
    escapedPath: string,
  ): Promise<FieldVerifyOutcome> {
    const htu = canonicalizeHtu(this.#publicBaseUrl, escapedPath);
    return this.verifyWithHtu(token, proof, method, htu);
  }

  /**
   * Verifies a field access token + DPoP proof against an explicit target URL (query and fragment stripped).
   */
  async verifyWithHtu(
    token: string,
    proof: string,
    method: string,
    urlOrHtu: string,
  ): Promise<FieldVerifyOutcome> {
    const nowMs = Number(this.#clock.now());
    const tokenRes = await this.#verifyAccessToken(token, nowMs);
    if (tokenRes.kind !== "token_valid") {
      return tokenRes;
    }
    const expectedHtu = stripQueryAndFragment(urlOrHtu);
    return this.#verifyProof(tokenRes.principal, tokenRes.jkt, token, proof, method, expectedHtu, nowMs);
  }

  async #verifyAccessToken(
    token: string,
    nowMs: number,
  ): Promise<
    | { readonly kind: "token_valid"; readonly principal: FieldPrincipal; readonly jkt: string }
    | Exclude<FieldVerifyOutcome, { readonly kind: "valid" }>
  > {
    // §5.5 step 1: never trimmed, max 16 384 chars, 3 dot-separated parts, first two non-empty
    if (typeof token !== "string" || token.length === 0 || token.length > MAX_FIELD_TOKEN_LENGTH) {
      return { kind: "invalid", reason: "malformed", message: "malformed field access token" };
    }
    const d1 = token.indexOf(".");
    if (d1 <= 0) {
      return { kind: "invalid", reason: "malformed", message: "missing JWS separator" };
    }
    const d2 = token.indexOf(".", d1 + 1);
    if (d2 <= d1 + 1 || token.indexOf(".", d2 + 1) >= 0) {
      return { kind: "invalid", reason: "malformed", message: "JWS must have exactly 3 segments" };
    }

    const part0 = token.slice(0, d1);
    const part1 = token.slice(d1 + 1, d2);
    const part2 = token.slice(d2 + 1);

    // §5.5 step 2: header canonical base64url + JSON object, alg RS256|ML-DSA-65, no crit, non-empty kid
    const headerBytes = decodeBase64UrlCanonical(part0);
    if (!headerBytes.ok) {
      return { kind: "invalid", reason: "malformed", message: "non-canonical header encoding" };
    }
    const header = parseJsonObject(headerBytes.value);
    if (!header) {
      return { kind: "invalid", reason: "malformed", message: "invalid JWS header JSON" };
    }

    const alg = header["alg"];
    if (alg !== "RS256" && alg !== "ML-DSA-65") {
      return { kind: "invalid", reason: "alg", message: "disallowed or missing JWT algorithm" };
    }
    if ("crit" in header) {
      return { kind: "invalid", reason: "crit", message: "unsupported crit header parameter" };
    }
    const kid = header["kid"];
    if (typeof kid !== "string" || kid.length === 0) {
      return { kind: "invalid", reason: "kid", message: "missing JWT kid" };
    }

    // §5.5 step 3: JWKS lookup + canonical signature decode + cryptographic verify
    const keyRes = await this.#jwks.getKeyChecked(kid);
    if (!keyRes.ok) {
      return { kind: "unavailable", reason: keyRes.error };
    }
    const key = keyRes.value;
    if (!key) {
      return { kind: "invalid", reason: "unknown_kid", message: "unknown JWT kid" };
    }

    if (part2.length === 0) {
      return { kind: "invalid", reason: "signature", message: "empty signature" };
    }
    const sigBytes = decodeBase64UrlCanonical(part2);
    if (!sigBytes.ok) {
      return { kind: "invalid", reason: "signature", message: "non-canonical signature encoding" };
    }
    const signingInput = Buffer.from(`${part0}.${part1}`, "ascii");
    if (!verifyFieldAccessTokenSignature(alg, signingInput, sigBytes.value, key)) {
      return { kind: "invalid", reason: "signature", message: "JWT signature verification failed" };
    }

    // §5.5 step 4: payload canonical base64url + JSON object
    const payloadBytes = decodeBase64UrlCanonical(part1);
    if (!payloadBytes.ok) {
      return { kind: "invalid", reason: "malformed", message: "non-canonical payload encoding" };
    }
    const claims = parseJsonObject(payloadBytes.value);
    if (!claims) {
      return { kind: "invalid", reason: "malformed", message: "invalid JWT payload JSON" };
    }

    // §15.2: typ checked AFTER signature verification
    const typ = header["typ"];
    if (typ !== FIELD_TOKEN_TYPE && typ !== LEGACY_FIELD_TOKEN_TYPE) {
      return { kind: "invalid", reason: "wrong_typ", message: "unexpected field token typ" };
    }

    // §15.2 claim checks in contract order
    if (readStringClaim(claims, "iss") !== this.#issuer) {
      return { kind: "invalid", reason: "iss", message: "field token issuer mismatch" };
    }
    if (typeof claims["aud"] !== "string" || claims["aud"] !== this.#appCode) {
      return { kind: "invalid", reason: "wrong_aud", message: "field token audience mismatch" };
    }
    const timeReason = checkAccessTokenTimes(claims, nowMs, this.#clockSkewSec);
    if (timeReason !== null) {
      return { kind: "invalid", reason: timeReason, message: `field token time check failed (${timeReason})` };
    }
    if (readStringClaim(claims, "token_use") !== "field") {
      return { kind: "invalid", reason: "wrong_token_use", message: "field token_use must be 'field'" };
    }
    const sub = readStringClaim(claims, "sub");
    if (!sub.startsWith(FIELD_SUB_PREFIX) || sub.length === FIELD_SUB_PREFIX.length) {
      return { kind: "invalid", reason: "sub", message: "field token sub must start with fwu_" };
    }

    const cnf = claims["cnf"];
    const jkt = isPlainObject(cnf) && typeof cnf["jkt"] === "string" ? cnf["jkt"] : "";
    const clientId = readStringClaim(claims, "client_id");
    const clientIdentifier = readStringClaim(claims, "client_identifier");
    const sessionId = readStringClaim(claims, "sid");
    if (
      clientId.length === 0 ||
      clientIdentifier.length === 0 ||
      sessionId.length === 0 ||
      jkt.length === 0 ||
      !ClientId.parse(clientIdentifier).ok
    ) {
      return { kind: "invalid", reason: "claims", message: "missing or invalid required field token claims" };
    }

    if (claims["pcr"] === true) {
      return { kind: "invalid", reason: "pcr", message: "worker must change PIN before using this application" };
    }

    let actor: FieldActor | undefined;
    const rawAct = claims["act"];
    if (isPlainObject(rawAct)) {
      const actId = readStringClaim(rawAct, "sub");
      if (actId.length > 0) {
        actor = Object.freeze({
          id: actId,
          type: readStringClaim(rawAct, "typ"),
          name: readStringClaim(rawAct, "name"),
        });
      }
    }

    const exp = claims["exp"] as number;
    const authTimeRaw = claims["auth_time"];
    const authTime =
      typeof authTimeRaw === "number" && Number.isFinite(authTimeRaw)
        ? toInstantFromSeconds(authTimeRaw)
        : undefined;

    const principal: FieldPrincipal = Object.freeze({
      workerId: sub,
      workerCode: readStringClaim(claims, "worker_code"),
      name: readStringClaim(claims, "name"),
      clientId,
      clientIdentifier,
      appCode: this.#appCode,
      deviceId: readStringClaim(claims, "device_id"),
      deviceMode: readStringClaim(claims, "device_mode"),
      amr: Object.freeze([...readStringArrayClaim(claims["amr"])]),
      ...(authTime !== undefined ? { authTime } : {}),
      sessionId,
      expiresAt: toInstantFromSeconds(exp),
      ...(actor !== undefined ? { actor } : {}),
      test: claims["test"] === true,
      linkedPrincipalId: readStringClaim(claims, "linked_principal_id"),
      keyThumbprint: jkt,
    });

    return { kind: "token_valid", principal, jkt };
  }

  async #verifyProof(
    principal: FieldPrincipal,
    jkt: string,
    token: string,
    proof: string,
    method: string,
    expectedHtu: string,
    nowMs: number,
  ): Promise<FieldVerifyOutcome> {
    if (typeof proof !== "string" || proof.trim().length === 0) {
      return { kind: "invalid", reason: "missing_proof", message: "missing DPoP proof header" };
    }

    const parsed = parseAndVerifyDpopProof(proof);
    if (!parsed.ok) {
      return { kind: "invalid", reason: "invalid_proof", message: "invalid DPoP proof" };
    }
    const pr = parsed.value;

    if (!constantTimeEqualsAscii(pr.jkt, jkt)) {
      return { kind: "invalid", reason: "jkt_mismatch", message: "DPoP proof key does not match token cnf.jkt" };
    }
    if (pr.htm !== method) {
      return { kind: "invalid", reason: "htm_mismatch", message: "DPoP proof htm does not match request method" };
    }
    if (pr.htu !== expectedHtu) {
      return { kind: "invalid", reason: "htu_mismatch", message: "DPoP proof htu does not match target URL" };
    }

    const expectedAth = computeDpopAccessTokenHash(token);
    if (!constantTimeEqualsAscii(pr.ath, expectedAth)) {
      return { kind: "invalid", reason: "ath_mismatch", message: "DPoP proof ath does not match access token" };
    }

    const iatMs = pr.iatSec * 1000;
    const diffMs = nowMs - iatMs;
    if (diffMs > this.#proofWindowMs || diffMs < -this.#proofWindowMs) {
      return { kind: "invalid", reason: "stale_proof", message: "DPoP proof iat is outside allowed window" };
    }

    if (!this.#skipNonce) {
      const nonceOk = this.#nonces !== undefined && this.#nonces.verify(pr.nonce, nowMs);
      if (!nonceOk) {
        return {
          kind: "nonce_required",
          message: "the proof needs a current DPoP-Nonce; retry with the one in the response",
        };
      }
    }

    // Replay cache is written LAST, only after every other check passed (§15.3)
    const remembered = await this.#replay.remember(pr.jkt, pr.jti, this.#replayWindowMs);
    if (!remembered.ok) {
      return { kind: "unavailable", reason: "the replay cache cannot be asked" };
    }
    if (!remembered.value) {
      return { kind: "invalid", reason: "replayed", message: "DPoP proof jti has already been seen" };
    }

    return { kind: "valid", principal };
  }
}

// ---------------------------------------------------------------------------
// Field Permission Mappers & Resolver (§15.5)
// ---------------------------------------------------------------------------

export type FieldPermissionMapper = (principal: FieldPrincipal) => readonly string[];

export type FieldPermissionResolver = (
  principal: FieldPrincipal,
  request: Request,
) => Promise<Result<readonly string[], string>> | Result<readonly string[], string>;

/** Default field permission mapping: grants nothing (fail closed). */
export const fieldNoPermissions: FieldPermissionMapper = () => [];

/** Grants the same fixed set of permissions to every verified field worker. */
export function fieldPermissionsAll(...permissions: readonly string[]): FieldPermissionMapper {
  const frozen = Object.freeze([...permissions]);
  return () => frozen;
}

/**
 * Grants `personal` on `PERSONAL` devices and `shared` on `SHARED`, `UNENROLLED`, or unknown modes.
 */
export function fieldPermissionsByDeviceMode(
  personal: readonly string[],
  shared: readonly string[],
): FieldPermissionMapper {
  const p = Object.freeze([...personal]);
  const s = Object.freeze([...shared]);
  return (principal) => (principal.deviceMode === "PERSONAL" ? p : s);
}

/**
 * Grants permissions per explicit device mode (`PERSONAL`, `SHARED`, `UNENROLLED`).
 * Any mode without an entry receives no permissions (fails closed).
 */
export function fieldPermissionsByDeviceModes(
  byMode: Readonly<Record<string, readonly string[]>>,
): FieldPermissionMapper {
  const table = new Map<string, readonly string[]>();
  for (const [mode, perms] of Object.entries(byMode)) {
    table.set(mode, Object.freeze([...perms]));
  }
  return (principal) => table.get(principal.deviceMode) ?? [];
}

/** Adapts a synchronous `FieldPermissionMapper` into a `FieldPermissionResolver`. */
export function fieldPermissionResolverFromMapper(
  mapper: FieldPermissionMapper,
): FieldPermissionResolver {
  return (principal) => ok(mapper(principal));
}

// ---------------------------------------------------------------------------
// Request State Tracking & HTTP Helpers
// ---------------------------------------------------------------------------

const FIELD_PRINCIPAL_BY_REQUEST = new WeakMap<Request, FieldPrincipal>();
const FIELD_PRINCIPAL_BY_STATE = new WeakMap<HttpRequestState, FieldPrincipal>();
const FIELD_RESPONSE_HEADERS = new WeakMap<HttpRequestState, Record<string, string>>();

/** Reports whether the request uses the `DPoP` authorization scheme (case-insensitive). */
export function isDpopRequest(request: Request): boolean {
  const auth = request.headers.get("authorization");
  return auth !== null && auth.length > 5 && auth.slice(0, 5).toLowerCase() === "dpop ";
}

/** Returns the verified `FieldPrincipal` attached to `request`, if authenticated via DPoP. */
export function getFieldPrincipal(request: Request): FieldPrincipal | undefined {
  return FIELD_PRINCIPAL_BY_REQUEST.get(request);
}

/** Returns the verified `FieldPrincipal` attached to `state`, if authenticated via DPoP. */
export function getFieldPrincipalFromState(state: HttpRequestState): FieldPrincipal | undefined {
  return FIELD_PRINCIPAL_BY_STATE.get(state);
}

function recordFieldHeader(state: HttpRequestState, name: string, value: string): void {
  if (!value) return;
  let map = FIELD_RESPONSE_HEADERS.get(state);
  if (!map) {
    map = {};
    FIELD_RESPONSE_HEADERS.set(state, map);
  }
  map[name] = value;
}

// ---------------------------------------------------------------------------
// FieldWorkerContextResolver & Middleware Helpers
// ---------------------------------------------------------------------------

/**
 * Optional client selector consulted before permissions (§15.5 amended 2026-11-07).
 * Returning a client other than `_platform`, `principal.clientIdentifier`, or `principal.clientId`
 * refuses the request with `403 CLIENT_NOT_PERMITTED`.
 */
export type FieldClientSelector = (
  request: Request,
  principal: FieldPrincipal,
) => string | ClientId | null | undefined;

export interface FieldWorkerContextResolverOptions {
  readonly verifier: FieldTokens;
  /** Async permission resolver (takes precedence over `permissionMapper`). Errors answer HTTP 503. */
  readonly permissionResolver?: FieldPermissionResolver;
  /** Synchronous permission mapper (default: `fieldNoPermissions`, fail closed). */
  readonly permissionMapper?: FieldPermissionMapper;
  /** Optional client selector consulted before permissions (§15.5). */
  readonly clientSelector?: FieldClientSelector;
  /** Optional HTTP header name for requested client check when `clientSelector` is not given (e.g. `"X-Client-Id"`). */
  readonly clientHeader?: string;
}

/**
 * `@seroni/http` `ContextResolver` for field-worker `Authorization: DPoP <token>` + `DPoP: <proof>`
 * requests (contract §15). Pair with `dpopFieldMiddleware(verifier)` in `compileApp({ globalMiddleware })`
 * so every DPoP response carries `DPoP-Nonce` and (on 401) `WWW-Authenticate`.
 */
export class FieldWorkerContextResolver implements ContextResolver {
  readonly #verifier: FieldTokens;
  readonly #permissionResolver: FieldPermissionResolver;
  readonly #clientSelector: FieldClientSelector | undefined;
  readonly #clientHeader: string | undefined;

  constructor(opts: FieldWorkerContextResolverOptions) {
    this.#verifier = opts.verifier;
    this.#permissionResolver =
      opts.permissionResolver ??
      fieldPermissionResolverFromMapper(opts.permissionMapper ?? fieldNoPermissions);
    this.#clientSelector = opts.clientSelector;
    this.#clientHeader = opts.clientHeader;
  }

  get verifier(): FieldTokens {
    return this.#verifier;
  }

  async resolve(
    request: Request,
    correlationId: CorrelationId,
    state: HttpRequestState,
  ): Promise<Result<Context, ServiceError>> {
    const authHeader = request.headers.get("authorization");
    if (!authHeader || authHeader.length <= 5 || authHeader.slice(0, 5).toLowerCase() !== "dpop ") {
      return err(serviceError(401, "UNAUTHENTICATED", "Authorization header must use DPoP scheme"));
    }

    const freshNonce = this.#verifier.nonce();
    if (freshNonce.length > 0) {
      recordFieldHeader(state, "DPoP-Nonce", freshNonce);
    }

    const token = authHeader.slice(5);
    const rawProof = request.headers.get("dpop") ?? "";

    // Fetch API joins multiple headers with ", "; a valid compact JWS never contains a comma.
    if (rawProof.includes(",")) {
      recordFieldHeader(state, "WWW-Authenticate", 'DPoP error="invalid_token"');
      return err(serviceError(401, "UNAUTHENTICATED", "authentication is required"));
    }

    const outcome = await this.#verifier.verify(token, rawProof, request.method, state.rawPath);

    switch (outcome.kind) {
      case "invalid": {
        if (outcome.reason === "pcr") {
          return err(
            serviceError(
              403,
              "PIN_CHANGE_REQUIRED",
              "the worker must change the PIN before using this application",
            ),
          );
        }
        recordFieldHeader(state, "WWW-Authenticate", 'DPoP error="invalid_token"');
        return err(serviceError(401, "UNAUTHENTICATED", "authentication is required"));
      }
      case "nonce_required": {
        recordFieldHeader(state, "WWW-Authenticate", 'DPoP error="use_dpop_nonce"');
        return err(
          serviceError(
            401,
            "USE_DPOP_NONCE",
            "the proof needs a current DPoP-Nonce; retry with the one in the response",
          ),
        );
      }
      case "unavailable": {
        return err(
          serviceError(503, "UNAVAILABLE", "tokens cannot be checked right now; try again"),
        );
      }
      case "valid": {
        const principal = outcome.principal;

        // Client selector check runs BEFORE permission resolution (§15.5 amended 2026-11-07)
        const selectedRaw = this.#clientSelector
          ? this.#clientSelector(request, principal)
          : this.#clientHeader
            ? request.headers.get(this.#clientHeader)
            : null;
        if (typeof selectedRaw === "string" && selectedRaw.trim().length > 0) {
          const selected = selectedRaw.trim();
          if (
            selected !== ClientId.PLATFORM &&
            selected !== principal.clientIdentifier &&
            selected !== principal.clientId
          ) {
            return err(
              serviceError(
                403,
                "CLIENT_NOT_PERMITTED",
                "the field worker is not permitted for the requested client",
              ),
            );
          }
        }

        const permsRes = await this.#permissionResolver(principal, request);
        if (!permsRes.ok) {
          return err(
            serviceError(503, "UNAVAILABLE", "permissions cannot be checked right now; try again"),
          );
        }

        const clientRes = ClientId.parse(principal.clientIdentifier);
        const principalIdRes = PrincipalId.parse(principal.workerId);
        if (!clientRes.ok || !principalIdRes.ok) {
          recordFieldHeader(state, "WWW-Authenticate", 'DPoP error="invalid_token"');
          return err(serviceError(401, "UNAUTHENTICATED", "authentication is required"));
        }

        const appCodeRes = ApplicationCode.parse(principal.appCode);
        FIELD_PRINCIPAL_BY_REQUEST.set(request, principal);
        FIELD_PRINCIPAL_BY_STATE.set(state, principal);

        return ok(
          createContext({
            client: clientRes.value,
            correlation: correlationId,
            principal: Object.freeze({
              id: principalIdRes.value,
              kind: "user",
              permissions: Object.freeze([...permsRes.value] as Permission[]),
            }),
            // the worker stays the subject; a session or bearer token never carries an actor
            ...(principal.actor !== undefined ? { actor: principal.actor } : {}),
            ...(appCodeRes.ok ? { application: appCodeRes.value } : {}),
          }),
        );
      }
    }
  }
}

function attachHeadersToResponse(res: Response, entries: readonly (readonly [string, string])[]): Response {
  if (entries.length === 0) return res;
  try {
    for (const [k, v] of entries) {
      if (v.length > 0) {
        res.headers.set(k, v);
      }
    }
    return res;
  } catch {
    const headers = new Headers(res.headers);
    for (const [k, v] of entries) {
      if (v.length > 0) {
        headers.set(k, v);
      }
    }
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  }
}

/**
 * Global HTTP middleware that ensures every response to a request using `Authorization: DPoP ...`
 * carries a fresh `DPoP-Nonce` header (success or error) and any `WWW-Authenticate` challenge
 * recorded by `FieldWorkerContextResolver` (contract §15.3 & §15.4).
 */
export function dpopFieldMiddleware(verifier: FieldTokens): HttpMiddleware {
  return async (state, next) => {
    const isDpop = isDpopRequest(state.request);
    const res = await next(state);
    const pending = FIELD_RESPONSE_HEADERS.get(state);
    if (!isDpop && !pending) {
      return res;
    }

    const toSet: [string, string][] = [];
    if (isDpop && !pending?.["DPoP-Nonce"]) {
      const nonce = verifier.nonce();
      if (nonce.length > 0) {
        toSet.push(["DPoP-Nonce", nonce]);
      }
    }
    if (pending) {
      for (const [k, v] of Object.entries(pending)) {
        toSet.push([k, v]);
      }
    }
    return attachHeadersToResponse(res, toSet);
  };
}

/**
 * Route middleware that refuses non-field-worker requests with `403 FORBIDDEN`
 * (contract §15.5, equivalent to Go `auth.RequireSource(auth.SourceField)`).
 */
export function requireFieldSource(): HttpMiddleware {
  return async (state, next) => {
    if (!FIELD_PRINCIPAL_BY_STATE.has(state)) {
      state.errorCode = "FORBIDDEN";
      return problem(serviceError(403, "FORBIDDEN", "field-worker authentication is required"));
    }
    return next(state);
  };
}
