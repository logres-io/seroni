import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { err, ok, type Instant, type Result } from "@seroni/core";
import { decodeBase64UrlCanonical, encodeBase64Url } from "./base64url.ts";

const KID_RE = /^[A-Za-z0-9_-]{1,16}$/;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

const UTF8_ENCODER = new TextEncoder();

export interface CookieKeyEntry {
  readonly kid: string;
  readonly key: Uint8Array;
}

/**
 * AES-256-GCM cookie key ring compatible with Seroni Java and Go `CookieKeys`
 * (`conformance/auth/issued-before.json` and `conformance/auth/spelling.json`).
 *
 * Format: `"v1.<kid>.<canonical-base64url(iv12 || ciphertext || tag16)>"`
 * AAD: ASCII `"fw:" + kind`
 */
export class CookieKeys {
  readonly #keys: readonly CookieKeyEntry[];
  readonly #byKid: ReadonlyMap<string, Uint8Array>;

  constructor(keys: readonly CookieKeyEntry[]) {
    if (keys.length === 0) {
      throw new Error("CookieKeys requires at least one key");
    }
    const map = new Map<string, Uint8Array>();
    const copy: CookieKeyEntry[] = [];
    for (const entry of keys) {
      if (!KID_RE.test(entry.kid)) {
        throw new Error(`Invalid cookie key id '${entry.kid}'`);
      }
      if (entry.key.byteLength !== KEY_BYTES) {
        throw new Error(`Cookie key '${entry.kid}' must be exactly 32 bytes`);
      }
      if (map.has(entry.kid)) {
        throw new Error(`Duplicate cookie key id '${entry.kid}'`);
      }
      const cloned = new Uint8Array(entry.key);
      map.set(entry.kid, cloned);
      copy.push({ kid: entry.kid, key: cloned });
    }
    this.#keys = copy;
    this.#byKid = map;
  }

  /**
   * Parses `auth.cookie-keys` format: `"kid1:base64url32[,kid2:base64url32,...]"`.
   */
  static parse(spec: string): Result<CookieKeys, string> {
    if (!spec || spec.trim().length === 0) {
      return err("auth.cookie-keys must not be empty");
    }
    const parts = spec.split(",");
    const entries: CookieKeyEntry[] = [];
    const seenKids = new Set<string>();
    for (const raw of parts) {
      const part = raw.trim();
      const idx = part.indexOf(":");
      if (idx <= 0 || part.indexOf(":", idx + 1) >= 0) {
        return err("auth.cookie-keys entry must have format '<kid>:<base64url-32-bytes>'");
      }
      const kid = part.slice(0, idx);
      if (!KID_RE.test(kid)) {
        return err(`Invalid cookie key id '${kid}'`);
      }
      if (seenKids.has(kid)) {
        return err(`Duplicate cookie key id '${kid}'`);
      }
      const b64 = part.slice(idx + 1);
      const decoded = decodeBase64UrlCanonical(b64);
      if (!decoded.ok) {
        return err(`auth.cookie-keys entry '${kid}' key must be canonical base64url`);
      }
      if (decoded.value.byteLength !== KEY_BYTES) {
        return err(`auth.cookie-keys entry '${kid}' key must decode to 32 bytes`);
      }
      seenKids.add(kid);
      entries.push({ kid, key: decoded.value });
    }
    return ok(new CookieKeys(entries));
  }

  /**
   * Parses `auth.cookie-keys` format or throws an Error on invalid input.
   * Use in tests or static wiring; prefer `CookieKeys.parse()` for external configuration.
   */
  static of(spec: string): CookieKeys {
    const res = CookieKeys.parse(spec);
    if (!res.ok) throw new Error(res.error);
    return res.value;
  }

  static generate(kid = "k1"): CookieKeys {
    return new CookieKeys([{ kid, key: new Uint8Array(randomBytes(KEY_BYTES)) }]);
  }

  keys(): readonly CookieKeyEntry[] {
    return this.#keys;
  }

  seal(kind: string, plaintext: Uint8Array | string): string {
    const primary = this.#keys[0]!;
    const iv = new Uint8Array(randomBytes(IV_BYTES));
    const data = typeof plaintext === "string" ? UTF8_ENCODER.encode(plaintext) : plaintext;
    const aad = Buffer.from(`fw:${kind}`, "ascii");

    const cipher = createCipheriv("aes-256-gcm", primary.key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(aad);
    const enc1 = cipher.update(data);
    const enc2 = cipher.final();
    const tag = cipher.getAuthTag();

    const combined = new Uint8Array(IV_BYTES + enc1.byteLength + enc2.byteLength + TAG_BYTES);
    combined.set(iv, 0);
    combined.set(enc1, IV_BYTES);
    combined.set(enc2, IV_BYTES + enc1.byteLength);
    combined.set(tag, IV_BYTES + enc1.byteLength + enc2.byteLength);

    return `v1.${primary.kid}.${encodeBase64Url(combined)}`;
  }

  open(kind: string, sealed: string): Result<Uint8Array, "refused"> {
    if (typeof sealed !== "string" || sealed.length === 0) {
      return err("refused");
    }
    const d1 = sealed.indexOf(".");
    if (d1 < 0) return err("refused");
    const d2 = sealed.indexOf(".", d1 + 1);
    if (d2 < 0 || sealed.indexOf(".", d2 + 1) >= 0) return err("refused");

    const version = sealed.slice(0, d1);
    if (version !== "v1") return err("refused");
    const kid = sealed.slice(d1 + 1, d2);
    const key = this.#byKid.get(kid);
    if (!key) return err("refused");

    const payloadB64 = sealed.slice(d2 + 1);
    const decoded = decodeBase64UrlCanonical(payloadB64);
    if (!decoded.ok) return err("refused");
    const raw = decoded.value;
    if (raw.byteLength < IV_BYTES + TAG_BYTES) return err("refused");

    const iv = raw.subarray(0, IV_BYTES);
    const ciphertext = raw.subarray(IV_BYTES, raw.byteLength - TAG_BYTES);
    const tag = raw.subarray(raw.byteLength - TAG_BYTES);
    const aad = Buffer.from(`fw:${kind}`, "ascii");

    try {
      const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
      decipher.setAAD(aad);
      decipher.setAuthTag(tag);
      const dec1 = decipher.update(ciphertext);
      const dec2 = decipher.final();
      const out = new Uint8Array(dec1.byteLength + dec2.byteLength);
      out.set(dec1, 0);
      out.set(dec2, dec1.byteLength);
      return ok(out);
    } catch {
      return err("refused");
    }
  }
}

const NONCE_INFO = Buffer.from("fw-field-nonce", "ascii");
const ZERO_SALT = new Uint8Array(32);
const BUCKET_SECONDS = 300n;

function deriveNonceKey(cookieKey: Uint8Array): Uint8Array {
  return new Uint8Array(hkdfSync("sha256", cookieKey, ZERO_SALT, NONCE_INFO, 32));
}

function encodeBucketBe64(bucket: bigint): Uint8Array {
  const buf = new Uint8Array(8);
  const view = new DataView(buf.buffer);
  view.setBigInt64(0, bucket, false);
  return buf;
}

function computeNonceMac(key: Uint8Array, bucketBytes: Uint8Array): Uint8Array {
  const mac = createHmac("sha256", key).update(NONCE_INFO).update(bucketBytes).digest();
  return new Uint8Array(mac.subarray(0, 16));
}

/**
 * Stateless rotating 5-minute application nonces derived via HKDF-SHA256 from `CookieKeys`.
 * Byte-for-byte compatible with Go and Java `FieldNonces` (`conformance/auth/issued-before.json`
 * and `conformance/auth/spelling.json`).
 */
export class FieldNonces {
  readonly #derivedKeys: readonly Uint8Array[];

  constructor(cookieKeys: CookieKeys) {
    this.#derivedKeys = cookieKeys.keys().map((k) => deriveNonceKey(k.key));
  }

  issue(nowMs: Instant | number): string {
    const epochSec = BigInt(Math.floor(Number(nowMs) / 1000));
    const bucket = epochSec >= 0n ? epochSec / BUCKET_SECONDS : (epochSec - BUCKET_SECONDS + 1n) / BUCKET_SECONDS;
    const bucketBytes = encodeBucketBe64(bucket);
    const mac = computeNonceMac(this.#derivedKeys[0]!, bucketBytes);
    const out = new Uint8Array(24);
    out.set(bucketBytes, 0);
    out.set(mac, 8);
    return encodeBase64Url(out);
  }

  verify(nonce: string, nowMs: Instant | number): boolean {
    const decoded = decodeBase64UrlCanonical(nonce);
    if (!decoded.ok || decoded.value.byteLength !== 24) {
      return false;
    }
    const raw = decoded.value;
    const bucketBytes = raw.subarray(0, 8);
    const gotMac = raw.subarray(8, 24);

    const view = new DataView(raw.buffer, raw.byteOffset, 8);
    const bucket = view.getBigInt64(0, false);

    const epochSec = BigInt(Math.floor(Number(nowMs) / 1000));
    const currentBucket =
      epochSec >= 0n ? epochSec / BUCKET_SECONDS : (epochSec - BUCKET_SECONDS + 1n) / BUCKET_SECONDS;

    if (bucket !== currentBucket && bucket !== currentBucket - 1n) {
      return false;
    }

    let matched = false;
    for (const k of this.#derivedKeys) {
      const expected = computeNonceMac(k, bucketBytes);
      if (timingSafeEqual(expected, gotMac)) {
        matched = true;
      }
    }
    return matched;
  }
}
