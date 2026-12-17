import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import {
  KEY_LENGTH,
  decodeBase64UrlStrict,
  encodeBase64UrlNoPad,
  isValidKid,
  type RingKey,
} from "./ring.ts";

/** Format prefix opening associated data and HKDF info strings (`docs/contracts/data-protection.md` §4). */
export const FORMAT_NAME = "fw-protect/v1";

/** Prefix opening a sealed text: `fwp1.<kid>.<data>`. */
export const SEALED_PREFIX = "fwp1";

/** AES-256-GCM nonce length in bytes (96 bits). */
export const NONCE_SIZE = 12;

/** AES-256-GCM authentication tag length in bytes (128 bits). */
export const TAG_SIZE = 16;

const EMPTY_SALT = new Uint8Array(0);
const ZERO_BYTE = new Uint8Array([0]);
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Derives a 32-byte key for `purpose` (`"seal"` or `"index"`) and `label` via
 * HKDF-SHA-256 with no salt and info `fw-protect/v1/<purpose>/<label>`.
 */
export function deriveKey(
  ringKey: Uint8Array,
  purpose: "seal" | "index",
  label: string,
): Uint8Array {
  const info = `${FORMAT_NAME}/${purpose}/${label}`;
  const raw = hkdfSync("sha256", ringKey, EMPTY_SALT, info, KEY_LENGTH);
  return new Uint8Array(raw);
}

/**
 * Builds the associated data bound into every sealed text:
 * `fw-protect/v1\0<client>\0<label>\0` (`docs/contracts/data-protection.md` §4).
 */
export function associatedData(client: string, label: string): Uint8Array {
  return Buffer.concat([
    Buffer.from(FORMAT_NAME, "utf8"),
    ZERO_BYTE,
    Buffer.from(client, "utf8"),
    ZERO_BYTE,
    Buffer.from(label, "utf8"),
    ZERO_BYTE,
  ]);
}

/** Generates a fresh random 96-bit AES-GCM nonce. */
export function generateNonce(): Uint8Array {
  return new Uint8Array(randomBytes(NONCE_SIZE));
}

/**
 * Seals `plaintext` bytes for `(client, label)` under `ringKey` with `nonce`, returning
 * `fwp1.<kid>.<base64url(nonce || ciphertext || tag)>`.
 */
export function sealBytes(
  ringKey: RingKey,
  client: string,
  label: string,
  nonce: Uint8Array,
  plaintext: Uint8Array,
): string {
  if (nonce.byteLength !== NONCE_SIZE) {
    throw new RangeError(`AES-256-GCM nonce must be ${NONCE_SIZE} bytes, got ${nonce.byteLength}`);
  }
  const key = deriveKey(ringKey.key, "seal", label);
  const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_SIZE });
  cipher.setAAD(associatedData(client, label));
  const part1 = cipher.update(plaintext);
  const part2 = cipher.final();
  const tag = cipher.getAuthTag();
  const combined = Buffer.concat([nonce, part1, part2, tag]);
  return `${SEALED_PREFIX}.${ringKey.kid}.${encodeBase64UrlNoPad(combined)}`;
}

/**
 * Parses `fwp1.<kid>.<canonical base64url of at least 28 bytes>` into `{ kid, data }`.
 * Returns `null` for any malformed text.
 */
export function parseSealed(text: string): { readonly kid: string; readonly data: Uint8Array } | null {
  const firstDot = text.indexOf(".");
  if (firstDot < 0) return null;
  const secondDot = text.indexOf(".", firstDot + 1);
  if (secondDot < 0) return null;
  if (text.indexOf(".", secondDot + 1) >= 0) return null;

  const prefix = text.slice(0, firstDot);
  const kid = text.slice(firstDot + 1, secondDot);
  const encoded = text.slice(secondDot + 1);

  if (prefix !== SEALED_PREFIX || !isValidKid(kid)) {
    return null;
  }
  const data = decodeBase64UrlStrict(encoded);
  if (data === null || data.byteLength < NONCE_SIZE + TAG_SIZE) {
    return null;
  }
  return { kid, data };
}

/**
 * Opens `data` (`nonce || ciphertext || tag`) for `(client, label)` under `ringKey`.
 * Returns `null` if authentication fails or data is too short.
 */
export function openBytes(
  ringKey: RingKey,
  client: string,
  label: string,
  data: Uint8Array,
): Uint8Array | null {
  if (data.byteLength < NONCE_SIZE + TAG_SIZE) {
    return null;
  }
  const nonce = data.subarray(0, NONCE_SIZE);
  const ciphertext = data.subarray(NONCE_SIZE, data.byteLength - TAG_SIZE);
  const tag = data.subarray(data.byteLength - TAG_SIZE);
  const key = deriveKey(ringKey.key, "seal", label);

  try {
    const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_SIZE });
    decipher.setAAD(associatedData(client, label));
    decipher.setAuthTag(tag);
    const out = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  } catch {
    return null;
  }
}

/** Strictly decodes UTF-8 bytes, returning `null` if invalid UTF-8. */
export function decodeUtf8Strict(bytes: Uint8Array): string | null {
  try {
    return STRICT_UTF8_DECODER.decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Computes the blind equality index `<kid>.<base64url(HMAC-SHA-256(index_key, normalised))>`
 * (`docs/contracts/data-protection.md` §6).
 */
export function indexText(ringKey: RingKey, label: string, normalised: string): string {
  const key = deriveKey(ringKey.key, "index", label);
  const mac = createHmac("sha256", key).update(normalised, "utf8").digest();
  return `${ringKey.kid}.${encodeBase64UrlNoPad(mac)}`;
}
