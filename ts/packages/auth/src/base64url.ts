import { err, ok, type Result } from "@seroni/core";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const DECODE_TABLE = new Int8Array(128).fill(-1);
for (let i = 0; i < ALPHABET.length; i++) {
  DECODE_TABLE[ALPHABET.charCodeAt(i)] = i;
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
      ALPHABET[(n >>> 18) & 63]! +
      ALPHABET[(n >>> 12) & 63]! +
      ALPHABET[(n >>> 6) & 63]! +
      ALPHABET[n & 63]!;
  }
  const rem = len - i;
  if (rem === 1) {
    const n = bytes[i]! << 16;
    out += ALPHABET[(n >>> 18) & 63]! + ALPHABET[(n >>> 12) & 63]!;
  } else if (rem === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out += ALPHABET[(n >>> 18) & 63]! + ALPHABET[(n >>> 12) & 63]! + ALPHABET[(n >>> 6) & 63]!;
  }
  return out;
}

/**
 * Strictly decodes canonical unpadded base64url per `docs/contracts/token-spelling.md`:
 * - Only ASCII `[A-Za-z0-9_-]` (no `=`, no whitespace, no `+`/`/`).
 * - Length mod 4 != 1.
 * - Any unused trailing bits (4 bits when len % 4 === 2; 2 bits when len % 4 === 3) MUST be zero.
 */
export function decodeBase64UrlCanonical(text: string): Result<Uint8Array, "non-canonical"> {
  const len = text.length;
  if (len === 0) return ok(new Uint8Array(0));
  const rem = len & 3;
  if (rem === 1) return err("non-canonical");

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
    if ((c0 | c1 | c2 | c3) >= 128) return err("non-canonical");
    const v0 = DECODE_TABLE[c0]!;
    const v1 = DECODE_TABLE[c1]!;
    const v2 = DECODE_TABLE[c2]!;
    const v3 = DECODE_TABLE[c3]!;
    if ((v0 | v1 | v2 | v3) < 0) return err("non-canonical");
    const n = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[outIdx++] = (n >>> 16) & 0xff;
    out[outIdx++] = (n >>> 8) & 0xff;
    out[outIdx++] = n & 0xff;
  }

  if (rem === 2) {
    const c0 = text.charCodeAt(inIdx++);
    const c1 = text.charCodeAt(inIdx++);
    if ((c0 | c1) >= 128) return err("non-canonical");
    const v0 = DECODE_TABLE[c0]!;
    const v1 = DECODE_TABLE[c1]!;
    if ((v0 | v1) < 0) return err("non-canonical");
    // Last 4 bits of v1 MUST be zero
    if ((v1 & 0x0f) !== 0) return err("non-canonical");
    out[outIdx] = ((v0 << 2) | (v1 >>> 4)) & 0xff;
  } else if (rem === 3) {
    const c0 = text.charCodeAt(inIdx++);
    const c1 = text.charCodeAt(inIdx++);
    const c2 = text.charCodeAt(inIdx++);
    if ((c0 | c1 | c2) >= 128) return err("non-canonical");
    const v0 = DECODE_TABLE[c0]!;
    const v1 = DECODE_TABLE[c1]!;
    const v2 = DECODE_TABLE[c2]!;
    if ((v0 | v1 | v2) < 0) return err("non-canonical");
    // Last 2 bits of v2 MUST be zero
    if ((v2 & 0x03) !== 0) return err("non-canonical");
    const n = (v0 << 12) | (v1 << 6) | v2;
    out[outIdx++] = (n >>> 10) & 0xff;
    out[outIdx] = (n >>> 2) & 0xff;
  }

  return ok(out);
}
