import { createHash, createPublicKey, type KeyObject } from "node:crypto";
import { inflateRawSync, inflateSync } from "node:zlib";
import { err, ok, type Result } from "@seroni/core";
import { encodeBase64Url } from "../base64url.ts";

export const PACKET_SIGNATURE = 2;
export const PACKET_ONE_PASS_SIG = 4;
export const PACKET_PUBLIC_KEY = 6;
export const PACKET_COMPRESSED = 8;
export const PACKET_LITERAL = 11;
export const PACKET_USER_ID = 13;
export const PACKET_PUBLIC_SUBKEY = 14;
export const PACKET_USER_ATTR = 17;

export const PUBKEY_RSA = 1;
export const PUBKEY_RSA_SIGN_ONLY = 3;
export const PUBKEY_ECDH = 18;
export const PUBKEY_ECDSA = 19;
export const PUBKEY_EDDSA_LEGACY = 22;
export const PUBKEY_X25519 = 25;
export const PUBKEY_X448 = 26;
export const PUBKEY_ED25519 = 27;

export const HASH_MD5 = 1;
export const HASH_SHA1 = 2;
export const HASH_RIPEMD160 = 3;
export const HASH_SHA256 = 8;
export const HASH_SHA384 = 9;
export const HASH_SHA512 = 10;
export const HASH_SHA224 = 11;
export const HASH_SHA3_256 = 12;
export const HASH_SHA3_512 = 14;

export const SIG_TYPE_BINARY = 0x00;
export const SIG_TYPE_TEXT = 0x01;
export const SIG_TYPE_GENERIC_CERT = 0x10;
export const SIG_TYPE_PERSONA_CERT = 0x11;
export const SIG_TYPE_CASUAL_CERT = 0x12;
export const SIG_TYPE_POSITIVE_CERT = 0x13;
export const SIG_TYPE_SUBKEY_BINDING = 0x18;
export const SIG_TYPE_PRIMARY_BINDING = 0x19;
export const SIG_TYPE_DIRECT_KEY = 0x1f;
export const SIG_TYPE_KEY_REVOCATION = 0x20;
export const SIG_TYPE_SUBKEY_REVOCATION = 0x28;
export const SIG_TYPE_CERT_REVOCATION = 0x30;

export const SUBPACKET_CREATION_TIME = 2;
export const SUBPACKET_SIG_EXPIRATION = 3;
export const SUBPACKET_EXPORTABLE = 4;
export const SUBPACKET_KEY_EXPIRATION = 9;
export const SUBPACKET_ISSUER_KEY_ID = 16;
export const SUBPACKET_NOTATION = 20;
export const SUBPACKET_PRIMARY_USER_ID = 25;
export const SUBPACKET_KEY_FLAGS = 27;
export const SUBPACKET_REVOCATION_REASON = 29;
export const SUBPACKET_EMBEDDED_SIGNATURE = 32;
export const SUBPACKET_ISSUER_FINGERPRINT = 33;

const MIN_RSA_BITS = 2048;
const UTF8_DECODER = new TextDecoder("utf-8", { ignoreBOM: true });

export interface RawPacket {
  readonly tag: number;
  readonly body: Uint8Array;
}

/**
 * Parses a stream of OpenPGP packets (RFC 4880 / 9580 old & new packet headers,
 * including partial body lengths bounded by `maxBodyBytes`).
 */
export function parsePackets(
  data: Uint8Array,
  maxBodyBytes = 64 * 1024 * 1024,
): Result<RawPacket[], string> {
  const packets: RawPacket[] = [];
  let pos = 0;
  const len = data.byteLength;

  while (pos < len) {
    const hdr = data[pos++]!;
    if ((hdr & 0x80) === 0) {
      return err(`invalid OpenPGP packet header byte 0x${hdr.toString(16)}`);
    }
    const isNew = (hdr & 0x40) !== 0;

    if (!isNew) {
      const tag = (hdr >>> 2) & 0x0f;
      if (tag === 0) return err("reserved OpenPGP packet tag 0");
      const lenType = hdr & 0x03;
      let bodyLen = 0;
      if (lenType === 0) {
        if (pos + 1 > len) return err("truncated old-format 1-byte packet length");
        bodyLen = data[pos++]!;
      } else if (lenType === 1) {
        if (pos + 2 > len) return err("truncated old-format 2-byte packet length");
        bodyLen = (data[pos]! << 8) | data[pos + 1]!;
        pos += 2;
      } else if (lenType === 2) {
        if (pos + 4 > len) return err("truncated old-format 4-byte packet length");
        bodyLen =
          ((data[pos]! << 24) |
            (data[pos + 1]! << 16) |
            (data[pos + 2]! << 8) |
            data[pos + 3]!) >>>
          0;
        pos += 4;
      } else {
        bodyLen = len - pos;
      }
      if (bodyLen > maxBodyBytes) {
        return err("packet_too_large");
      }
      if (pos + bodyLen > len) {
        return err("truncated OpenPGP old-format packet body");
      }
      packets.push({ tag, body: data.subarray(pos, pos + bodyLen) });
      pos += bodyLen;
    } else {
      const tag = hdr & 0x3f;
      if (tag === 0) return err("reserved OpenPGP packet tag 0");
      if (pos >= len) return err("truncated new-format packet length");
      const l0 = data[pos++]!;
      if (l0 < 192) {
        const bodyLen = l0;
        if (pos + bodyLen > len) return err("truncated new-format packet body");
        packets.push({ tag, body: data.subarray(pos, pos + bodyLen) });
        pos += bodyLen;
      } else if (l0 < 224) {
        if (pos >= len) return err("truncated new-format 2-byte packet length");
        const l1 = data[pos++]!;
        const bodyLen = ((l0 - 192) << 8) + l1 + 192;
        if (pos + bodyLen > len) return err("truncated new-format packet body");
        packets.push({ tag, body: data.subarray(pos, pos + bodyLen) });
        pos += bodyLen;
      } else if (l0 === 255) {
        if (pos + 4 > len) return err("truncated new-format 5-byte packet length");
        const bodyLen =
          ((data[pos]! << 24) |
            (data[pos + 1]! << 16) |
            (data[pos + 2]! << 8) |
            data[pos + 3]!) >>>
          0;
        pos += 4;
        if (bodyLen > maxBodyBytes) return err("packet_too_large");
        if (pos + bodyLen > len) return err("truncated new-format packet body");
        packets.push({ tag, body: data.subarray(pos, pos + bodyLen) });
        pos += bodyLen;
      } else {
        // Partial body length (224..254)
        const chunks: Uint8Array[] = [];
        let total = 0;
        let firstLen = 1 << (l0 & 0x1f);
        if (total + firstLen > maxBodyBytes) return err("packet_too_large");
        if (pos + firstLen > len) return err("truncated partial packet chunk");
        chunks.push(data.subarray(pos, pos + firstLen));
        pos += firstLen;
        total += firstLen;

        while (true) {
          if (pos >= len) return err("unterminated partial body length packet");
          const c0 = data[pos++]!;
          if (c0 < 192) {
            if (total + c0 > maxBodyBytes) return err("packet_too_large");
            if (pos + c0 > len) return err("truncated final partial chunk");
            chunks.push(data.subarray(pos, pos + c0));
            pos += c0;
            total += c0;
            break;
          } else if (c0 < 224) {
            if (pos >= len) return err("truncated partial 2-byte length");
            const c1 = data[pos++]!;
            const clen = ((c0 - 192) << 8) + c1 + 192;
            if (total + clen > maxBodyBytes) return err("packet_too_large");
            if (pos + clen > len) return err("truncated final partial chunk");
            chunks.push(data.subarray(pos, pos + clen));
            pos += clen;
            total += clen;
            break;
          } else if (c0 === 255) {
            if (pos + 4 > len) return err("truncated partial 5-byte length");
            const clen =
              ((data[pos]! << 24) |
                (data[pos + 1]! << 16) |
                (data[pos + 2]! << 8) |
                data[pos + 3]!) >>>
              0;
            pos += 4;
            if (total + clen > maxBodyBytes) return err("packet_too_large");
            if (pos + clen > len) return err("truncated final partial chunk");
            chunks.push(data.subarray(pos, pos + clen));
            pos += clen;
            total += clen;
            break;
          } else {
            const clen = 1 << (c0 & 0x1f);
            if (total + clen > maxBodyBytes) return err("packet_too_large");
            if (pos + clen > len) return err("truncated partial chunk");
            chunks.push(data.subarray(pos, pos + clen));
            pos += clen;
            total += clen;
          }
        }
        const combined = new Uint8Array(total);
        let off = 0;
        for (const c of chunks) {
          combined.set(c, off);
          off += c.byteLength;
        }
        packets.push({ tag, body: combined });
      }
    }
  }

  return ok(packets);
}

export function readMpi(
  buf: Uint8Array,
  offset: number,
): Result<{ bitLength: number; bytes: Uint8Array; nextOffset: number }, string> {
  if (offset + 2 > buf.byteLength) return err("truncated MPI length");
  const bitLength = (buf[offset]! << 8) | buf[offset + 1]!;
  const byteLength = Math.ceil(bitLength / 8);
  const start = offset + 2;
  if (start + byteLength > buf.byteLength) return err("truncated MPI body");
  return ok({
    bitLength,
    bytes: buf.subarray(start, start + byteLength),
    nextOffset: start + byteLength,
  });
}

function leftPadBytes(src: Uint8Array, targetLen: number): Uint8Array {
  if (src.byteLength === targetLen) return src;
  if (src.byteLength > targetLen) {
    // Strip leading zeros if any
    const trimmed = src.subarray(src.byteLength - targetLen);
    return trimmed;
  }
  const out = new Uint8Array(targetLen);
  out.set(src, targetLen - src.byteLength);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    s += bytes[i]!.toString(16).padStart(2, "0");
  }
  return s;
}

const OID_HEX_ED25519 = "2b06010401da470f01"; // 1.3.6.1.4.1.11591.15.1
const OID_HEX_P256 = "2a8648ce3d030107"; // 1.2.840.10045.3.1.7
const OID_HEX_P384 = "2b81040022"; // 1.3.132.0.34
const OID_HEX_P521 = "2b81040023"; // 1.3.132.0.35

export interface ParsedPublicKey {
  readonly version: number;
  readonly creationTimeSec: number;
  readonly pubKeyAlgo: number;
  readonly rawBody: Uint8Array;
  readonly fingerprint: Uint8Array;
  readonly fingerprintHex: string;
  /** 16-character uppercase hex Key ID */
  readonly keyIdHex: string;
  readonly keyObject: KeyObject | null;
  readonly rsaModulusBytes: number;
  readonly rsaWeak: boolean;
  readonly ecCoordBytes: number;
}

/**
 * Parses an OpenPGP Public-Key (Tag 6) or Public-Subkey (Tag 14) packet (v4 or v6).
 * Encryption-only subkeys (ECDH, X25519, etc.) are parsed with `keyObject: null`.
 */
export function parsePublicKeyPacket(body: Uint8Array): Result<ParsedPublicKey, string> {
  if (body.byteLength < 6) return err("truncated public key packet");
  const version = body[0]!;
  if (version !== 4 && version !== 6) {
    return err(`unsupported OpenPGP key version ${version}`);
  }
  const creationTimeSec =
    ((body[1]! << 24) | (body[2]! << 16) | (body[3]! << 8) | body[4]!) >>> 0;
  const pubKeyAlgo = body[5]!;
  let pos = 6;
  if (version === 6) {
    if (pos + 4 > body.byteLength) return err("truncated v6 public key octet count");
    pos += 4;
  }

  let fingerprint: Uint8Array;
  if (version === 4) {
    const hdr = new Uint8Array(3);
    hdr[0] = 0x99;
    hdr[1] = (body.byteLength >>> 8) & 0xff;
    hdr[2] = body.byteLength & 0xff;
    const d = createHash("sha1").update(hdr).update(body).digest();
    fingerprint = new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
  } else {
    const hdr = new Uint8Array(5);
    hdr[0] = 0x9b;
    hdr[1] = (body.byteLength >>> 24) & 0xff;
    hdr[2] = (body.byteLength >>> 16) & 0xff;
    hdr[3] = (body.byteLength >>> 8) & 0xff;
    hdr[4] = body.byteLength & 0xff;
    const d = createHash("sha256").update(hdr).update(body).digest();
    fingerprint = new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
  }
  const fingerprintHex = bytesToHex(fingerprint);
  const keyIdBytes =
    version === 4
      ? fingerprint.subarray(fingerprint.byteLength - 8)
      : fingerprint.subarray(0, 8);
  const keyIdHex = bytesToHex(keyIdBytes).toUpperCase();

  let keyObject: KeyObject | null = null;
  let rsaModulusBytes = 0;
  let rsaWeak = false;
  let ecCoordBytes = 0;

  if (pubKeyAlgo === PUBKEY_RSA || pubKeyAlgo === PUBKEY_RSA_SIGN_ONLY) {
    const nRes = readMpi(body, pos);
    if (!nRes.ok) return err(`RSA n: ${nRes.error}`);
    const eRes = readMpi(body, nRes.value.nextOffset);
    if (!eRes.ok) return err(`RSA e: ${eRes.error}`);
    rsaModulusBytes = Math.ceil(nRes.value.bitLength / 8);
    if (nRes.value.bitLength < MIN_RSA_BITS) {
      rsaWeak = true;
    } else {
      try {
        keyObject = createPublicKey({
          key: {
            kty: "RSA",
            n: encodeBase64Url(nRes.value.bytes),
            e: encodeBase64Url(eRes.value.bytes),
          },
          format: "jwk",
        });
      } catch (e) {
        return err(`invalid OpenPGP RSA public key: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  } else if (pubKeyAlgo === PUBKEY_ECDSA) {
    if (pos >= body.byteLength) return err("truncated ECDSA OID length");
    const oidLen = body[pos++]!;
    if (oidLen === 0 || oidLen === 0xff || pos + oidLen > body.byteLength) {
      return err("invalid ECDSA OID length");
    }
    const oidHex = bytesToHex(body.subarray(pos, pos + oidLen));
    pos += oidLen;
    const qRes = readMpi(body, pos);
    if (!qRes.ok) return err(`ECDSA Q: ${qRes.error}`);
    let crv: string | null = null;
    if (oidHex === OID_HEX_P256) {
      crv = "P-256";
      ecCoordBytes = 32;
    } else if (oidHex === OID_HEX_P384) {
      crv = "P-384";
      ecCoordBytes = 48;
    } else if (oidHex === OID_HEX_P521) {
      crv = "P-521";
      ecCoordBytes = 66;
    }
    if (crv !== null) {
      const q = qRes.value.bytes;
      if (q.byteLength !== 1 + 2 * ecCoordBytes || q[0] !== 0x04) {
        return err("invalid uncompressed ECDSA point");
      }
      const x = q.subarray(1, 1 + ecCoordBytes);
      const y = q.subarray(1 + ecCoordBytes);
      try {
        keyObject = createPublicKey({
          key: {
            kty: "EC",
            crv,
            x: encodeBase64Url(x),
            y: encodeBase64Url(y),
          },
          format: "jwk",
        });
      } catch (e) {
        return err(
          `invalid OpenPGP ECDSA public key: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
  } else if (pubKeyAlgo === PUBKEY_EDDSA_LEGACY) {
    if (pos >= body.byteLength) return err("truncated EdDSA OID length");
    const oidLen = body[pos++]!;
    if (oidLen === 0 || oidLen === 0xff || pos + oidLen > body.byteLength) {
      return err("invalid EdDSA OID length");
    }
    const oidHex = bytesToHex(body.subarray(pos, pos + oidLen));
    pos += oidLen;
    const qRes = readMpi(body, pos);
    if (!qRes.ok) return err(`EdDSA Q: ${qRes.error}`);
    if (oidHex === OID_HEX_ED25519) {
      const q = qRes.value.bytes;
      let pub32: Uint8Array;
      if (q.byteLength === 33 && q[0] === 0x40) {
        pub32 = q.subarray(1);
      } else if (q.byteLength === 32) {
        pub32 = q;
      } else {
        return err(`invalid Ed25519 public key MPI length ${q.byteLength}`);
      }
      try {
        keyObject = createPublicKey({
          key: { kty: "OKP", crv: "Ed25519", x: encodeBase64Url(pub32) },
          format: "jwk",
        });
      } catch (e) {
        return err(
          `invalid OpenPGP EdDSA public key: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
  } else if (pubKeyAlgo === PUBKEY_ED25519) {
    if (pos + 32 > body.byteLength) return err("truncated RFC 9580 Ed25519 key");
    const pub32 = body.subarray(pos, pos + 32);
    try {
      keyObject = createPublicKey({
        key: { kty: "OKP", crv: "Ed25519", x: encodeBase64Url(pub32) },
        format: "jwk",
      });
    } catch (e) {
      return err(
        `invalid OpenPGP Ed25519 public key: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
  // Encryption-only algorithms (ECDH=18, X25519=25, X448=26, etc.) keep keyObject=null.

  return ok({
    version,
    creationTimeSec,
    pubKeyAlgo,
    rawBody: body,
    fingerprint,
    fingerprintHex,
    keyIdHex,
    keyObject,
    rsaModulusBytes,
    rsaWeak,
    ecCoordBytes,
  });
}

export interface ParsedSubpacket {
  readonly type: number;
  readonly critical: boolean;
  readonly data: Uint8Array;
}

export function parseSubpackets(buf: Uint8Array): Result<ParsedSubpacket[], string> {
  const out: ParsedSubpacket[] = [];
  let pos = 0;
  const len = buf.byteLength;
  while (pos < len) {
    const l0 = buf[pos++]!;
    let subLen = 0;
    if (l0 < 192) {
      subLen = l0;
    } else if (l0 < 255) {
      if (pos >= len) return err("truncated 2-byte subpacket length");
      subLen = ((l0 - 192) << 8) + buf[pos++]! + 192;
    } else {
      if (pos + 4 > len) return err("truncated 5-byte subpacket length");
      subLen =
        ((buf[pos]! << 24) |
          (buf[pos + 1]! << 16) |
          (buf[pos + 2]! << 8) |
          buf[pos + 3]!) >>>
        0;
      pos += 4;
    }
    if (subLen === 0 || pos + subLen > len) {
      return err("truncated OpenPGP signature subpacket");
    }
    const typeByte = buf[pos]!;
    out.push({
      type: typeByte & 0x7f,
      critical: (typeByte & 0x80) !== 0,
      data: buf.subarray(pos + 1, pos + subLen),
    });
    pos += subLen;
  }
  return ok(out);
}

export interface ParsedSignature {
  readonly version: number;
  readonly sigType: number;
  readonly pubKeyAlgo: number;
  readonly hashAlgo: number;
  /** Header bytes hashed after message (version..hashedSubpackets). */
  readonly hashHeader: Uint8Array;
  readonly hashedSubpackets: readonly ParsedSubpacket[];
  readonly unhashedSubpackets: readonly ParsedSubpacket[];
  readonly left16: number;
  readonly salt: Uint8Array;
  readonly sigData: Uint8Array;
  readonly creationTimeSec: number | null;
  readonly sigExpirationSec: number | null;
  readonly keyExpirationSec: number | null;
  /** Null without a key flags subpacket; such a key may not sign. */
  readonly keyFlags: number | null;
  readonly isPrimaryUserId: boolean;
  readonly revocationReason: number | null;
  readonly hasCriticalNotation: boolean;
  /** The subkey's own signature over the primary key (RFC 9580, 5.2.3.34). */
  readonly embeddedSignature: ParsedSignature | null;
  readonly issuerKeyIdHex: string | null;
  readonly issuerFingerprintHex: string | null;
}

function readUint32BE(buf: Uint8Array, off: number): number {
  return ((buf[off]! << 24) | (buf[off + 1]! << 16) | (buf[off + 2]! << 8) | buf[off + 3]!) >>> 0;
}

// The subpackets that may be critical. Any other critical one changes what the signature
// means in a way nobody here understands, so the signature does not count.
const UNDERSTOOD_SUBPACKETS: ReadonlySet<number> = new Set([
  2, 3, 4, 5, 6, 9, 11, 16, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 32, 33, 35, 39,
]);

/**
 * Reads a signature packet. An error that starts with "unsupported" means the packet is to be
 * passed over; any other error means it is broken.
 */
export function parseSignaturePacket(body: Uint8Array): Result<ParsedSignature, string> {
  if (body.byteLength < 6) return err("truncated signature packet");
  const version = body[0]!;
  if (version !== 4 && version !== 6) {
    return err(`unsupported OpenPGP signature version ${version}`);
  }
  const sigType = body[1]!;
  const pubKeyAlgo = body[2]!;
  const hashAlgo = body[3]!;
  let pos = 4;

  let hashedLen = 0;
  if (version === 4) {
    if (pos + 2 > body.byteLength) return err("truncated v4 hashed subpacket length");
    hashedLen = (body[pos]! << 8) | body[pos + 1]!;
    pos += 2;
  } else {
    if (pos + 4 > body.byteLength) return err("truncated v6 hashed subpacket length");
    hashedLen = readUint32BE(body, pos);
    pos += 4;
  }
  if (pos + hashedLen > body.byteLength) return err("truncated hashed subpackets");
  const hashedBytes = body.subarray(pos, pos + hashedLen);
  const hashHeaderEnd = pos + hashedLen;
  const hashHeader = body.subarray(0, hashHeaderEnd);
  pos = hashHeaderEnd;

  let unhashedLen = 0;
  if (version === 4) {
    if (pos + 2 > body.byteLength) return err("truncated v4 unhashed subpacket length");
    unhashedLen = (body[pos]! << 8) | body[pos + 1]!;
    pos += 2;
  } else {
    if (pos + 4 > body.byteLength) return err("truncated v6 unhashed subpacket length");
    unhashedLen = readUint32BE(body, pos);
    pos += 4;
  }
  if (pos + unhashedLen > body.byteLength) return err("truncated unhashed subpackets");
  const unhashedBytes = body.subarray(pos, pos + unhashedLen);
  pos += unhashedLen;

  if (pos + 2 > body.byteLength) return err("truncated signature left16");
  const left16 = (body[pos]! << 8) | body[pos + 1]!;
  pos += 2;

  let salt: Uint8Array = new Uint8Array(0);
  if (version === 6) {
    if (pos >= body.byteLength) return err("truncated v6 signature salt length");
    const saltLen = body[pos++]!;
    if (pos + saltLen > body.byteLength) return err("truncated v6 signature salt");
    salt = body.subarray(pos, pos + saltLen);
    pos += saltLen;
  }

  const sigData = body.subarray(pos);

  const hashedRes = parseSubpackets(hashedBytes);
  if (!hashedRes.ok) return err(`hashed subpackets: ${hashedRes.error}`);
  const unhashedRes = parseSubpackets(unhashedBytes);
  if (!unhashedRes.ok) return err(`unhashed subpackets: ${unhashedRes.error}`);

  let creationTimeSec: number | null = null;
  let sigExpirationSec: number | null = null;
  let keyExpirationSec: number | null = null;
  let keyFlags: number | null = null;
  let isPrimaryUserId = false;
  let revocationReason: number | null = null;
  let hasCriticalNotation = false;
  let embeddedSignature: ParsedSignature | null = null;
  let issuerKeyIdHex: string | null = null;
  let issuerFingerprintHex: string | null = null;

  for (const sp of hashedRes.value) {
    if (sp.type === SUBPACKET_CREATION_TIME && sp.data.byteLength === 4) {
      creationTimeSec = readUint32BE(sp.data, 0);
    } else if (sp.type === SUBPACKET_SIG_EXPIRATION && sp.data.byteLength === 4) {
      const v = readUint32BE(sp.data, 0);
      sigExpirationSec = v === 0 ? null : v;
    } else if (sp.type === SUBPACKET_KEY_EXPIRATION && sp.data.byteLength === 4) {
      const v = readUint32BE(sp.data, 0);
      keyExpirationSec = v === 0 ? null : v;
    } else if (sp.type === SUBPACKET_KEY_FLAGS) {
      keyFlags = sp.data[0] ?? 0;
    } else if (sp.type === SUBPACKET_PRIMARY_USER_ID && sp.data.byteLength === 1) {
      isPrimaryUserId = sp.data[0] !== 0;
    } else if (sp.type === SUBPACKET_REVOCATION_REASON && sp.data.byteLength >= 1) {
      revocationReason = sp.data[0]!;
    } else if (sp.type === SUBPACKET_NOTATION && sp.critical) {
      hasCriticalNotation = true;
    } else if (sp.type === SUBPACKET_EXPORTABLE && sp.data[0] === 0) {
      return err("unsupported non-exportable certification");
    } else if (sp.critical && !UNDERSTOOD_SUBPACKETS.has(sp.type)) {
      return err(`unsupported critical signature subpacket ${sp.type}`);
    } else if (sp.type === SUBPACKET_ISSUER_KEY_ID && sp.data.byteLength === 8) {
      issuerKeyIdHex = bytesToHex(sp.data).toUpperCase();
    } else if (sp.type === SUBPACKET_ISSUER_FINGERPRINT && sp.data.byteLength >= 21) {
      issuerFingerprintHex = bytesToHex(sp.data.subarray(1));
    }
  }
  for (const sp of [...hashedRes.value, ...unhashedRes.value]) {
    if (sp.type !== SUBPACKET_EMBEDDED_SIGNATURE) continue;
    // Such a signature is always of type 0x19, which itself may not embed another one.
    if (embeddedSignature !== null || sigType === SIG_TYPE_PRIMARY_BINDING) {
      return err("unexpected embedded signature");
    }
    const embeddedRes = parseSignaturePacket(sp.data);
    if (!embeddedRes.ok) return err(embeddedRes.error);
    if (embeddedRes.value.sigType !== SIG_TYPE_PRIMARY_BINDING) {
      return err("embedded signature has the wrong type");
    }
    embeddedSignature = embeddedRes.value;
  }
  for (const sp of unhashedRes.value) {
    if (
      issuerKeyIdHex === null &&
      sp.type === SUBPACKET_ISSUER_KEY_ID &&
      sp.data.byteLength === 8
    ) {
      issuerKeyIdHex = bytesToHex(sp.data).toUpperCase();
    }
    if (
      issuerFingerprintHex === null &&
      sp.type === SUBPACKET_ISSUER_FINGERPRINT &&
      sp.data.byteLength >= 21
    ) {
      issuerFingerprintHex = bytesToHex(sp.data.subarray(1));
    }
  }

  return ok({
    version,
    sigType,
    pubKeyAlgo,
    hashAlgo,
    hashHeader,
    hashedSubpackets: hashedRes.value,
    unhashedSubpackets: unhashedRes.value,
    left16,
    salt,
    sigData,
    creationTimeSec,
    sigExpirationSec,
    keyExpirationSec,
    keyFlags,
    isPrimaryUserId,
    revocationReason,
    hasCriticalNotation,
    embeddedSignature,
    issuerKeyIdHex,
    issuerFingerprintHex,
  });
}

export interface ParsedOnePassSig {
  readonly version: number;
  readonly sigType: number;
  readonly hashAlgo: number;
  readonly pubKeyAlgo: number;
  readonly keyIdHex: string | null;
  readonly fingerprintHex: string | null;
  readonly nested: boolean;
}

export function parseOnePassSigPacket(body: Uint8Array): Result<ParsedOnePassSig, string> {
  if (body.byteLength < 13) return err("truncated One-Pass Signature packet");
  const version = body[0]!;
  if (version === 3) {
    if (body.byteLength !== 13) return err("invalid v3 One-Pass Signature length");
    return ok({
      version,
      sigType: body[1]!,
      hashAlgo: body[2]!,
      pubKeyAlgo: body[3]!,
      keyIdHex: bytesToHex(body.subarray(4, 12)).toUpperCase(),
      fingerprintHex: null,
      nested: body[12] === 0,
    });
  }
  if (version === 6) {
    const saltLen = body[4]!;
    if (body.byteLength !== 5 + saltLen + 32 + 1) {
      return err("invalid v6 One-Pass Signature length");
    }
    const fp = body.subarray(5 + saltLen, 5 + saltLen + 32);
    return ok({
      version,
      sigType: body[1]!,
      hashAlgo: body[2]!,
      pubKeyAlgo: body[3]!,
      keyIdHex: bytesToHex(fp.subarray(0, 8)).toUpperCase(),
      fingerprintHex: bytesToHex(fp),
      nested: body[body.byteLength - 1] === 0,
    });
  }
  return err(`unsupported One-Pass Signature version ${version}`);
}

export interface ParsedLiteralData {
  readonly format: number;
  readonly filename: string;
  readonly dateSec: number;
  readonly data: Uint8Array;
}

export function parseLiteralPacket(body: Uint8Array): Result<ParsedLiteralData, string> {
  if (body.byteLength < 6) return err("truncated Literal Data packet");
  const format = body[0]!;
  const nameLen = body[1]!;
  if (2 + nameLen + 4 > body.byteLength) return err("truncated Literal Data header");
  const filename = UTF8_DECODER.decode(body.subarray(2, 2 + nameLen));
  const dateSec = readUint32BE(body, 2 + nameLen);
  return ok({
    format,
    filename,
    dateSec,
    data: body.subarray(2 + nameLen + 4),
  });
}

export function decompressPacket(
  body: Uint8Array,
  maxOutputBytes: number,
): Result<Uint8Array, string> {
  if (body.byteLength < 1) return err("empty Compressed Data packet");
  const alg = body[0]!;
  const payload = body.subarray(1);
  if (alg === 0) {
    if (payload.byteLength > maxOutputBytes) return err("packet_too_large");
    return ok(payload);
  }
  if (alg === 1) {
    // ZIP (raw deflate)
    try {
      const buf = inflateRawSync(payload, { maxOutputLength: maxOutputBytes });
      return ok(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
    } catch (e) {
      const code = (e as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ERR_BUFFER_TOO_LARGE") return err("packet_too_large");
      return err(`inflate ZIP packet: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (alg === 2) {
    // ZLIB
    try {
      const buf = inflateSync(payload, { maxOutputLength: maxOutputBytes });
      return ok(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
    } catch (e) {
      const code = (e as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ERR_BUFFER_TOO_LARGE") return err("packet_too_large");
      return err(`inflate ZLIB packet: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return err(`unsupported_compression_${alg}`);
}

export function decodeUserId(body: Uint8Array): string {
  return UTF8_DECODER.decode(body);
}

/**
 * Encodes two unsigned big-endian integers `(r, s)` into ASN.1 DER `SEQUENCE { INTEGER r, INTEGER s }`
 * for ECDSA verification via `node:crypto`.
 */
export function ecdsaMpisToDer(rBytes: Uint8Array, sBytes: Uint8Array): Uint8Array {
  const encodeInt = (raw: Uint8Array): Uint8Array => {
    let i = 0;
    while (i < raw.byteLength - 1 && raw[i] === 0) i++;
    const trimmed = raw.subarray(i);
    const needsPad = (trimmed[0]! & 0x80) !== 0;
    const contentLen = trimmed.byteLength + (needsPad ? 1 : 0);
    const out = new Uint8Array(2 + contentLen);
    out[0] = 0x02;
    out[1] = contentLen;
    if (needsPad) {
      out[2] = 0x00;
      out.set(trimmed, 3);
    } else {
      out.set(trimmed, 2);
    }
    return out;
  };
  const rEnc = encodeInt(rBytes);
  const sEnc = encodeInt(sBytes);
  const totalLen = rEnc.byteLength + sEnc.byteLength;
  const seq = new Uint8Array(2 + totalLen);
  seq[0] = 0x30;
  seq[1] = totalLen;
  seq.set(rEnc, 2);
  seq.set(sEnc, 2 + rEnc.byteLength);
  return seq;
}

export function extractSignatureBytes(
  sig: ParsedSignature,
  key: ParsedPublicKey,
): Result<Uint8Array, string> {
  if (sig.pubKeyAlgo === PUBKEY_RSA || sig.pubKeyAlgo === PUBKEY_RSA_SIGN_ONLY) {
    const mpiRes = readMpi(sig.sigData, 0);
    if (!mpiRes.ok) return err(`RSA signature MPI: ${mpiRes.error}`);
    return ok(leftPadBytes(mpiRes.value.bytes, key.rsaModulusBytes));
  }
  if (sig.pubKeyAlgo === PUBKEY_ECDSA) {
    const rRes = readMpi(sig.sigData, 0);
    if (!rRes.ok) return err(`ECDSA r MPI: ${rRes.error}`);
    const sRes = readMpi(sig.sigData, rRes.value.nextOffset);
    if (!sRes.ok) return err(`ECDSA s MPI: ${sRes.error}`);
    return ok(ecdsaMpisToDer(rRes.value.bytes, sRes.value.bytes));
  }
  if (sig.pubKeyAlgo === PUBKEY_EDDSA_LEGACY) {
    const rRes = readMpi(sig.sigData, 0);
    if (!rRes.ok) return err(`EdDSA r MPI: ${rRes.error}`);
    const sRes = readMpi(sig.sigData, rRes.value.nextOffset);
    if (!sRes.ok) return err(`EdDSA s MPI: ${sRes.error}`);
    if (rRes.value.bytes.byteLength > 32 || sRes.value.bytes.byteLength > 32) {
      return err("EdDSA signature MPI exceeds 32 bytes");
    }
    const out = new Uint8Array(64);
    out.set(leftPadBytes(rRes.value.bytes, 32), 0);
    out.set(leftPadBytes(sRes.value.bytes, 32), 32);
    return ok(out);
  }
  if (sig.pubKeyAlgo === PUBKEY_ED25519) {
    if (sig.sigData.byteLength !== 64) return err("RFC 9580 Ed25519 signature must be 64 bytes");
    return ok(sig.sigData);
  }
  return err(`unsupported OpenPGP signature algorithm ${sig.pubKeyAlgo}`);
}

export function buildSignatureTrailer(sig: ParsedSignature): Uint8Array {
  if (sig.version === 4) {
    const trailer = new Uint8Array(6);
    const len = sig.hashHeader.byteLength;
    trailer[0] = 0x04;
    trailer[1] = 0xff;
    trailer[2] = (len >>> 24) & 0xff;
    trailer[3] = (len >>> 16) & 0xff;
    trailer[4] = (len >>> 8) & 0xff;
    trailer[5] = len & 0xff;
    return trailer;
  }
  // v6: 0x06 || 0xff || uint64_be(headerLen)
  const trailer = new Uint8Array(10);
  const len = BigInt(sig.hashHeader.byteLength);
  trailer[0] = 0x06;
  trailer[1] = 0xff;
  for (let i = 0; i < 8; i++) {
    trailer[9 - i] = Number((len >> BigInt(i * 8)) & 0xffn);
  }
  return trailer;
}
