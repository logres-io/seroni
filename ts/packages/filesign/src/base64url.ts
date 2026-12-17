import { err, ok, type Result } from "@seroni/core";

const B64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const B64URL_DECODE = new Int8Array(128).fill(-1);
for (let i = 0; i < B64URL_ALPHABET.length; i++) {
  B64URL_DECODE[B64URL_ALPHABET.charCodeAt(i)] = i;
}

/**
 * Encodes bytes as canonical unpadded base64url (RFC 4648 §5).
 */
export function encodeBase64Url(bytes: Uint8Array): string {
  const len = bytes.byteLength;
  if (len === 0) return "";
  let out = "";
  let i = 0;
  for (; i + 2 < len; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out +=
      B64URL_ALPHABET[(n >>> 18) & 63]! +
      B64URL_ALPHABET[(n >>> 12) & 63]! +
      B64URL_ALPHABET[(n >>> 6) & 63]! +
      B64URL_ALPHABET[n & 63]!;
  }
  const rem = len - i;
  if (rem === 1) {
    const n = bytes[i]! << 16;
    out += B64URL_ALPHABET[(n >>> 18) & 63]! + B64URL_ALPHABET[(n >>> 12) & 63]!;
  } else if (rem === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out +=
      B64URL_ALPHABET[(n >>> 18) & 63]! +
      B64URL_ALPHABET[(n >>> 12) & 63]! +
      B64URL_ALPHABET[(n >>> 6) & 63]!;
  }
  return out;
}

/**
 * Strictly decodes canonical unpadded base64url:
 * - Only ASCII `[A-Za-z0-9_-]` (no `=`, no whitespace, no `+`/`/`).
 * - Length mod 4 != 1.
 * - Unused trailing bits MUST be zero.
 */
export function decodeBase64UrlCanonical(text: string): Result<Uint8Array, string> {
  const len = text.length;
  if (len === 0) return ok(new Uint8Array(0));
  const rem = len & 3;
  if (rem === 1) return err("non-canonical base64url");

  const fullGroups = len >>> 2;
  const outLen = fullGroups * 3 + (rem === 2 ? 1 : rem === 3 ? 2 : 0);
  const out = new Uint8Array(outLen);

  let inIdx = 0;
  let outIdx = 0;

  for (let g = 0; g < fullGroups; g++) {
    const c0 = text.charCodeAt(inIdx++);
    const c1 = text.charCodeAt(inIdx++);
    const c2 = text.charCodeAt(inIdx++);
    const c3 = text.charCodeAt(inIdx++);
    if ((c0 | c1 | c2 | c3) >= 128) return err("non-canonical base64url");
    const v0 = B64URL_DECODE[c0]!;
    const v1 = B64URL_DECODE[c1]!;
    const v2 = B64URL_DECODE[c2]!;
    const v3 = B64URL_DECODE[c3]!;
    if ((v0 | v1 | v2 | v3) < 0) return err("non-canonical base64url");
    const n = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[outIdx++] = (n >>> 16) & 0xff;
    out[outIdx++] = (n >>> 8) & 0xff;
    out[outIdx++] = n & 0xff;
  }

  if (rem === 2) {
    const c0 = text.charCodeAt(inIdx++);
    const c1 = text.charCodeAt(inIdx++);
    if ((c0 | c1) >= 128) return err("non-canonical base64url");
    const v0 = B64URL_DECODE[c0]!;
    const v1 = B64URL_DECODE[c1]!;
    if ((v0 | v1) < 0) return err("non-canonical base64url");
    if ((v1 & 0x0f) !== 0) return err("non-canonical base64url");
    out[outIdx] = ((v0 << 2) | (v1 >>> 4)) & 0xff;
  } else if (rem === 3) {
    const c0 = text.charCodeAt(inIdx++);
    const c1 = text.charCodeAt(inIdx++);
    const c2 = text.charCodeAt(inIdx++);
    if ((c0 | c1 | c2) >= 128) return err("non-canonical base64url");
    const v0 = B64URL_DECODE[c0]!;
    const v1 = B64URL_DECODE[c1]!;
    const v2 = B64URL_DECODE[c2]!;
    if ((v0 | v1 | v2) < 0) return err("non-canonical base64url");
    if ((v2 & 0x03) !== 0) return err("non-canonical base64url");
    const n = (v0 << 12) | (v1 << 6) | v2;
    out[outIdx++] = (n >>> 10) & 0xff;
    out[outIdx] = (n >>> 2) & 0xff;
  }

  return ok(out);
}

const B64_STD_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * Decodes standard Base64 (ignoring ASCII whitespace) with strict validation.
 */
export function decodeBase64Strict(text: string): Result<Uint8Array, string> {
  const compact = text.replace(/[\r\n \t]/g, "");
  if (compact.length === 0) return ok(new Uint8Array(0));
  if (compact.length % 4 !== 0 || !B64_STD_RE.test(compact)) {
    return err("invalid base64 encoding");
  }
  const buf = Buffer.from(compact, "base64");
  return ok(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
}

export function encodeBase64Std(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}
