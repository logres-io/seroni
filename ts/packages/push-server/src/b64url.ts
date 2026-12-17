import { Buffer } from "node:buffer";

const ALPHABET = /^[A-Za-z0-9_-]*$/;

/** Unpadded base64url of `bytes`. */
export function b64urlEncode(bytes: Uint8Array | string): string {
  return Buffer.from(bytes as Uint8Array).toString("base64url");
}

/**
 * Decodes the one canonical spelling only (token-spelling contract): URL-safe alphabet, no padding,
 * no whitespace, no non-zero trailing bits. Anything else is `undefined`.
 */
export function b64urlDecode(text: string): Uint8Array | undefined {
  if (!ALPHABET.test(text) || text.length % 4 === 1) return undefined;
  const bytes = Buffer.from(text, "base64url");
  return bytes.toString("base64url") === text ? new Uint8Array(bytes) : undefined;
}
