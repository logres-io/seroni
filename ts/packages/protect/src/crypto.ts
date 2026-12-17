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

/** Prefix opening an envelope-wrapped key ring at rest: `fwpw1.<data>`. */
export const ENVELOPE_PREFIX = "fwpw1";

/** AES-256-GCM nonce length in bytes (96 bits). */
export const NONCE_SIZE = 12;

/** AES-256-GCM authentication tag length in bytes (128 bits). */
export const TAG_SIZE = 16;

const EMPTY_SALT = new Uint8Array(0);
const ZERO_BYTE = new Uint8Array([0]);
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

/**
 * Derives a 32-byte key for `purpose` (`"seal"`, `"index"`, or `"wrap"`) and `label` via
 * HKDF-SHA-256 with no salt and info `fw-protect/v1/<purpose>/<label>`.
 */
export function deriveKey(
  ringKey: Uint8Array,
  purpose: "seal" | "index" | "wrap",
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

function envelopeAssociatedData(client: string, secretName: string): Uint8Array {
  return Buffer.concat([
    Buffer.from(`${FORMAT_NAME}/wrap`, "utf8"),
    ZERO_BYTE,
    Buffer.from(client, "utf8"),
    ZERO_BYTE,
    Buffer.from(secretName, "utf8"),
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

/**
 * Envelope-encrypts a secret payload (such as a client's key ring or erasure marker) at rest
 * using a 32-byte master key (KEK), HKDF-SHA-256 per secret name, and AES-256-GCM bound to
 * `(client, secretName)`. Format: `fwpw1.<base64url(nonce || ciphertext || tag)>`.
 */
export function wrapEnvelope(
  masterKey: Uint8Array,
  client: string,
  secretName: string,
  plaintext: string,
  nonce: Uint8Array = generateNonce(),
): string {
  if (masterKey.byteLength !== KEY_LENGTH) {
    throw new RangeError(`Master key must be ${KEY_LENGTH} bytes, got ${masterKey.byteLength}`);
  }
  if (nonce.byteLength !== NONCE_SIZE) {
    throw new RangeError(`AES-256-GCM nonce must be ${NONCE_SIZE} bytes, got ${nonce.byteLength}`);
  }
  const kek = deriveKey(masterKey, "wrap", secretName);
  const cipher = createCipheriv("aes-256-gcm", kek, nonce, { authTagLength: TAG_SIZE });
  cipher.setAAD(envelopeAssociatedData(client, secretName));
  const part1 = cipher.update(plaintext, "utf8");
  const part2 = cipher.final();
  const tag = cipher.getAuthTag();
  const combined = Buffer.concat([nonce, part1, part2, tag]);
  return `${ENVELOPE_PREFIX}.${encodeBase64UrlNoPad(combined)}`;
}

/**
 * Envelope-decrypts a `fwpw1.<data>` payload wrapped by {@link wrapEnvelope}.
 * Returns `null` if format, key, AAD, tag, or UTF-8 validation fails.
 */
export function unwrapEnvelope(
  masterKey: Uint8Array,
  client: string,
  secretName: string,
  wrapped: string,
): string | null {
  if (masterKey.byteLength !== KEY_LENGTH) {
    return null;
  }
  const dotIdx = wrapped.indexOf(".");
  if (dotIdx < 0 || wrapped.indexOf(".", dotIdx + 1) >= 0) {
    return null;
  }
  const prefix = wrapped.slice(0, dotIdx);
  const encoded = wrapped.slice(dotIdx + 1);
  if (prefix !== ENVELOPE_PREFIX) {
    return null;
  }
  const data = decodeBase64UrlStrict(encoded);
  if (data === null || data.byteLength < NONCE_SIZE + TAG_SIZE) {
    return null;
  }
  const nonce = data.subarray(0, NONCE_SIZE);
  const ciphertext = data.subarray(NONCE_SIZE, data.byteLength - TAG_SIZE);
  const tag = data.subarray(data.byteLength - TAG_SIZE);
  const kek = deriveKey(masterKey, "wrap", secretName);

  try {
    const decipher = createDecipheriv("aes-256-gcm", kek, nonce, { authTagLength: TAG_SIZE });
    decipher.setAAD(envelopeAssociatedData(client, secretName));
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decodeUtf8Strict(new Uint8Array(plain.buffer, plain.byteOffset, plain.byteLength));
  } catch {
    return null;
  }
}
