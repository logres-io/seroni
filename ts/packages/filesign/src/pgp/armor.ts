import { err, ok, type Result } from "@seroni/core";
import { decodeBase64Strict } from "../base64url.ts";

const CRC24_INIT = 0xb704ce;
const CRC24_POLY = 0x1864cfb;

/**
 * Computes RFC 4880 §6.1 CRC-24 checksum over `data`.
 */
export function crc24(data: Uint8Array): number {
  let crc = CRC24_INIT;
  for (let i = 0; i < data.byteLength; i++) {
    crc ^= data[i]! << 16;
    for (let j = 0; j < 8; j++) {
      crc <<= 1;
      if ((crc & 0x1000000) !== 0) {
        crc ^= CRC24_POLY;
      }
    }
  }
  return crc & 0xffffff;
}

export interface ArmorBlock {
  readonly type: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  readonly remainder: string;
}

/**
 * Decodes one RFC 4880 / 9580 ASCII-armored block starting at the beginning of `text`
 * (ignoring leading whitespace). Validates the optional `=XXXX` CRC-24 checksum when present.
 */
export function decodeArmorBlock(text: string): Result<ArmorBlock, string> {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");

  let i = 0;
  while (i < lines.length && lines[i]!.trim().length === 0) {
    i++;
  }
  if (i >= lines.length) {
    return err("empty armored block");
  }
  const beginLine = lines[i]!.trim();
  const beginMatch = /^-----BEGIN ([^-]+)-----$/.exec(beginLine);
  if (!beginMatch) {
    return err("missing PGP armor BEGIN header");
  }
  const type = beginMatch[1]!;
  const endMarker = `-----END ${type}-----`;
  i++;

  // Parse armor headers until blank line
  const headers: Record<string, string> = {};
  let sawBlank = false;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim().length === 0) {
      sawBlank = true;
      i++;
      break;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) {
      return err("malformed armor header line");
    }
    const k = line.slice(0, colon).trim();
    const v = line.slice(colon + 1).trim();
    headers[k] = v;
    i++;
  }
  if (!sawBlank) {
    return err("missing blank line after PGP armor headers");
  }

  // Read base64 body lines until optional =XXXX checksum and END marker
  const b64Parts: string[] = [];
  let expectedCrc: number | null = null;
  let foundEnd = false;
  while (i < lines.length) {
    const line = lines[i]!.trim();
    if (line === endMarker) {
      foundEnd = true;
      i++;
      break;
    }
    if (line.startsWith("=")) {
      const crcB64 = line.slice(1);
      const crcBytesRes = decodeBase64Strict(crcB64);
      if (!crcBytesRes.ok || crcBytesRes.value.byteLength !== 3) {
        return err("invalid PGP armor CRC-24 encoding");
      }
      const b = crcBytesRes.value;
      expectedCrc = (b[0]! << 16) | (b[1]! << 8) | b[2]!;
      i++;
      // Next non-empty line must be END marker
      if (i >= lines.length || lines[i]!.trim() !== endMarker) {
        return err("missing PGP armor END marker after CRC-24");
      }
      foundEnd = true;
      i++;
      break;
    }
    if (line.length > 0) {
      b64Parts.push(line);
    }
    i++;
  }
  if (!foundEnd) {
    return err(`missing ${endMarker}`);
  }

  const bodyRes = decodeBase64Strict(b64Parts.join(""));
  if (!bodyRes.ok || bodyRes.value.byteLength === 0) {
    return err("invalid PGP armor base64 body");
  }
  if (expectedCrc !== null) {
    const actual = crc24(bodyRes.value);
    if (actual !== expectedCrc) {
      return err(
        `PGP armor CRC-24 mismatch (got 0x${actual.toString(16)}, want 0x${expectedCrc.toString(16)})`,
      );
    }
  }

  const remainder = lines.slice(i).join("\n");
  return ok({
    type,
    headers,
    body: bodyRes.value,
    remainder,
  });
}

export interface ClearsignedBlock {
  /** Dash-unescaped plaintext lines joined with LF. */
  readonly plaintext: Uint8Array;
  /** RFC 4880 §7.1 canonicalized bytes (trailing space/tab trimmed per line, CRLF line endings, no final CRLF). */
  readonly signedBytes: Uint8Array;
  /** Decoded raw OpenPGP signature packet bytes. */
  readonly signatureBytes: Uint8Array;
  /** Remainder after `-----END PGP SIGNATURE-----` (must be empty/whitespace for valid messages). */
  readonly remainder: string;
}

const ALLOWED_HASH_NAMES: ReadonlySet<string> = new Set([
  "MD5", "SHA1", "RIPEMD160", "SHA224", "SHA256", "SHA384", "SHA512", "SHA3-256", "SHA3-512",
]);

function encodeLatin1(text: string): Uint8Array {
  const buf = Buffer.from(text, "latin1");
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function trimTrailingSpaceAndTab(line: string): string {
  let end = line.length;
  while (end > 0) {
    const c = line.charCodeAt(end - 1);
    if (c === 0x20 || c === 0x09) {
      end--;
    } else {
      break;
    }
  }
  return line.slice(0, end);
}

/**
 * Decodes an RFC 4880 §7 clearsigned OpenPGP message. `text` holds one character per byte.
 */
export function decodeClearsigned(text: string): Result<ClearsignedBlock, string> {
  const lines = text.replace(/\r\n/g, "\n").split("\n");

  let i = 0;
  while (i < lines.length && lines[i]!.trim().length === 0) {
    i++;
  }
  if (i >= lines.length || lines[i]!.trim() !== "-----BEGIN PGP SIGNED MESSAGE-----") {
    return err("missing BEGIN PGP SIGNED MESSAGE header");
  }
  i++;

  // Header lines (e.g. Hash: SHA256) until blank line
  let sawBlank = false;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim().length === 0) {
      sawBlank = true;
      i++;
      break;
    }
    // The headers are not signed, so nothing but the hash names may stand there.
    const header = /^\s*Hash\s*:([\x20-\x7e]*)$/.exec(line);
    const names = header === null ? [] : header[1]!.split(",").map((n) => n.trim().toUpperCase());
    if (names.length === 0 || names.some((name) => !ALLOWED_HASH_NAMES.has(name))) {
      return err("malformed clearsign header line");
    }
    i++;
  }
  if (!sawBlank) {
    return err("missing blank line after clearsign headers");
  }

  // Body lines until -----BEGIN PGP SIGNATURE-----
  const rawLines: string[] = [];
  let foundSig = false;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line === "-----BEGIN PGP SIGNATURE-----") {
      foundSig = true;
      break;
    }
    // Dash-unescape per RFC 4880 §7.1
    rawLines.push(line.startsWith("- ") ? line.slice(2) : line);
    i++;
  }
  if (!foundSig) {
    return err("missing BEGIN PGP SIGNATURE in clearsigned message");
  }

  const sigText = lines.slice(i).join("\n");
  const armorRes = decodeArmorBlock(sigText);
  if (!armorRes.ok) {
    return err(`clearsign signature block: ${armorRes.error}`);
  }
  if (armorRes.value.type !== "PGP SIGNATURE") {
    return err(`unexpected clearsign armor type "${armorRes.value.type}"`);
  }

  const canonicalLines = rawLines.map(trimTrailingSpaceAndTab);
  const signedBytes = encodeLatin1(canonicalLines.join("\r\n"));
  // Spaces at the end of a line are not signed, so they are not returned either.
  const plaintext = encodeLatin1(canonicalLines.join("\n"));

  return ok({
    plaintext,
    signedBytes,
    signatureBytes: armorRes.value.body,
    remainder: armorRes.value.remainder,
  });
}
