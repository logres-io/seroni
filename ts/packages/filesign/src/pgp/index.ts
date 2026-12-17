import { createHash, createVerify, verify as cryptoVerify } from "node:crypto";
import {
  err,
  instantToMillis,
  ok,
  parseRfc3339,
  systemClock,
  type Clock,
  type Instant,
  type Result,
} from "@seroni/core";
import { iterateByteInput } from "../sign.ts";
import type { ByteInput } from "../types.ts";
import { decodeArmorBlock, decodeClearsigned } from "./armor.ts";
import {
  HASH_SHA1,
  HASH_SHA256,
  HASH_SHA384,
  HASH_SHA512,
  PACKET_COMPRESSED,
  PACKET_LITERAL,
  PACKET_ONE_PASS_SIG,
  PACKET_PUBLIC_KEY,
  PACKET_PUBLIC_SUBKEY,
  PACKET_SIGNATURE,
  PACKET_USER_ID,
  PUBKEY_ECDSA,
  PUBKEY_ED25519,
  PUBKEY_EDDSA_LEGACY,
  PUBKEY_RSA,
  PUBKEY_RSA_SIGN_ONLY,
  SIG_TYPE_CASUAL_CERT,
  SIG_TYPE_DIRECT_KEY,
  SIG_TYPE_GENERIC_CERT,
  SIG_TYPE_KEY_REVOCATION,
  SIG_TYPE_PERSONA_CERT,
  SIG_TYPE_POSITIVE_CERT,
  SIG_TYPE_SUBKEY_BINDING,
  SIG_TYPE_SUBKEY_REVOCATION,
  SIG_TYPE_TEXT,
  buildSignatureTrailer,
  decodeUserId,
  decompressPacket,
  extractSignatureBytes,
  parseLiteralPacket,
  parseOnePassSigPacket,
  parsePackets,
  parsePublicKeyPacket,
  parseSignaturePacket,
  type ParsedPublicKey,
  type ParsedSignature,
  type RawPacket,
} from "./packets.ts";

export const MAX_DETACHED_BYTES = 256 * 1024;
export const DEFAULT_MAX_INLINE_BYTES = 64 * 1024 * 1024;

export const PgpReason = {
  MALFORMED: "malformed",
  ENVELOPE_TOO_LARGE: "envelope_too_large",
  NO_TRUST_ANCHOR: "no_trust_anchor",
  UNTRUSTED_SIGNER: "untrusted_signer",
  INVALID_SIGNATURE: "invalid_signature",
  UNSUPPORTED_ALG: "unsupported_alg",
  PIN_MISMATCH: "pin_mismatch",
} as const;

export type PgpReason = (typeof PgpReason)[keyof typeof PgpReason];

export interface PgpVerificationError {
  readonly reason: PgpReason;
  readonly detail: string;
  readonly message: string;
}

function pgpRefuse(reason: PgpReason, detail: string): PgpVerificationError {
  return {
    reason,
    detail,
    message: detail.length > 0 ? `pgp: ${reason}: ${detail}` : `pgp: ${reason}`,
  };
}

export interface PgpSubkey {
  readonly key: ParsedPublicKey;
  readonly expirationSec: number | null;
  readonly revoked: boolean;
  readonly canSign: boolean;
}

export interface PgpEntity {
  readonly primaryKey: ParsedPublicKey;
  readonly identities: readonly string[];
  readonly subkeys: readonly PgpSubkey[];
  readonly expirationSec: number | null;
  readonly revoked: boolean;
}

export interface PgpKeyRing {
  readonly entities: readonly PgpEntity[];
}

export interface PgpVerifyOptions {
  readonly keyRing: PgpKeyRing | null | undefined;
  readonly allowedFingerprints?: readonly string[];
  readonly verifyTime?: Instant | Date | string;
  readonly allowLegacySha1?: boolean;
  readonly maxInlineBytes?: number;
  readonly clock?: Clock;
}

export interface PgpVerified {
  readonly fingerprint: string;
  readonly keyId: string;
  readonly identities: readonly string[];
  readonly inline: boolean;
}

export interface PgpInlineResult {
  readonly verified: PgpVerified;
  readonly payload: Uint8Array;
}

type NodeHashAlg = "sha1" | "sha256" | "sha384" | "sha512";

function hashAlgToNode(
  hashAlg: number,
  allowSha1: boolean,
): Result<NodeHashAlg, PgpVerificationError> {
  if (hashAlg === HASH_SHA256) return ok("sha256");
  if (hashAlg === HASH_SHA384) return ok("sha384");
  if (hashAlg === HASH_SHA512) return ok("sha512");
  if (hashAlg === HASH_SHA1) {
    if (!allowSha1) {
      return err(
        pgpRefuse(
          PgpReason.UNSUPPORTED_ALG,
          "weak PGP hash algorithm SHA-1 refused (set allowLegacySha1 to opt in)",
        ),
      );
    }
    return ok("sha1");
  }
  return err(
    pgpRefuse(
      PgpReason.UNSUPPORTED_ALG,
      `unsupported or weak PGP hash algorithm ${hashAlg} refused`,
    ),
  );
}

function hashAlgToNodeForKeyMeta(hashAlg: number): NodeHashAlg | null {
  if (hashAlg === HASH_SHA256) return "sha256";
  if (hashAlg === HASH_SHA384) return "sha384";
  if (hashAlg === HASH_SHA512) return "sha512";
  if (hashAlg === HASH_SHA1) return "sha1";
  return null;
}

function encodeKeyForSigHash(key: ParsedPublicKey): Uint8Array {
  if (key.version === 4) {
    const out = new Uint8Array(3 + key.rawBody.byteLength);
    out[0] = 0x99;
    out[1] = (key.rawBody.byteLength >>> 8) & 0xff;
    out[2] = key.rawBody.byteLength & 0xff;
    out.set(key.rawBody, 3);
    return out;
  }
  const out = new Uint8Array(5 + key.rawBody.byteLength);
  out[0] = 0x9b;
  out[1] = (key.rawBody.byteLength >>> 24) & 0xff;
  out[2] = (key.rawBody.byteLength >>> 16) & 0xff;
  out[3] = (key.rawBody.byteLength >>> 8) & 0xff;
  out[4] = key.rawBody.byteLength & 0xff;
  out.set(key.rawBody, 5);
  return out;
}

function verifySignatureOverBuffers(
  key: ParsedPublicKey,
  sig: ParsedSignature,
  nodeHash: NodeHashAlg,
  parts: readonly Uint8Array[],
): boolean {
  if (key.keyObject === null || key.rsaWeak) return false;
  const sigBytesRes = extractSignatureBytes(sig, key);
  if (!sigBytesRes.ok) return false;
  const sigBytes = sigBytesRes.value;
  const trailer = buildSignatureTrailer(sig);

  const hasher = createHash(nodeHash);
  if (sig.salt.byteLength > 0) hasher.update(sig.salt);
  for (const p of parts) hasher.update(p);
  hasher.update(sig.hashHeader);
  hasher.update(trailer);
  const digest = hasher.digest();

  const gotLeft16 = (digest[0]! << 8) | digest[1]!;
  if (gotLeft16 !== sig.left16) return false;

  try {
    if (sig.pubKeyAlgo === PUBKEY_EDDSA_LEGACY || sig.pubKeyAlgo === PUBKEY_ED25519) {
      return cryptoVerify(null, digest, key.keyObject, sigBytes);
    }
    if (
      sig.pubKeyAlgo === PUBKEY_RSA ||
      sig.pubKeyAlgo === PUBKEY_RSA_SIGN_ONLY ||
      sig.pubKeyAlgo === PUBKEY_ECDSA
    ) {
      const verifier = createVerify(nodeHash);
      if (sig.salt.byteLength > 0) verifier.update(sig.salt);
      for (const p of parts) verifier.update(p);
      verifier.update(sig.hashHeader);
      verifier.update(trailer);
      return verifier.verify(key.keyObject, sigBytes);
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Parses an ASCII-armored or binary OpenPGP public key ring into a `PgpKeyRing`.
 */
export function parseKeyRing(
  keyInput: Uint8Array | string,
): Result<PgpKeyRing, PgpVerificationError> {
  const raw = typeof keyInput === "string" ? Buffer.from(keyInput, "utf8") : keyInput;
  if (raw.byteLength === 0) {
    return err(pgpRefuse(PgpReason.MALFORMED, "empty public key"));
  }
  const text = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("utf8");
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return err(pgpRefuse(PgpReason.MALFORMED, "empty public key"));
  }

  let packetBytesList: Uint8Array[];
  if (trimmed.startsWith("-----BEGIN PGP PUBLIC KEY BLOCK-----")) {
    packetBytesList = [];
    let rest = trimmed;
    while (rest.trim().length > 0) {
      const blockRes = decodeArmorBlock(rest);
      if (!blockRes.ok) {
        return err(pgpRefuse(PgpReason.MALFORMED, `parse key ring: ${blockRes.error}`));
      }
      if (blockRes.value.type !== "PGP PUBLIC KEY BLOCK") {
        return err(
          pgpRefuse(
            PgpReason.MALFORMED,
            `unexpected PGP armor type "${blockRes.value.type}" in key ring`,
          ),
        );
      }
      packetBytesList.push(blockRes.value.body);
      rest = blockRes.value.remainder;
    }
  } else {
    packetBytesList = [raw instanceof Uint8Array ? raw : new Uint8Array(raw)];
  }

  const allPackets: RawPacket[] = [];
  for (const chunk of packetBytesList) {
    const pktRes = parsePackets(chunk, MAX_DETACHED_BYTES);
    if (!pktRes.ok) {
      return err(pgpRefuse(PgpReason.MALFORMED, `parse key ring: ${pktRes.error}`));
    }
    allPackets.push(...pktRes.value);
  }

  const entities: PgpEntity[] = [];
  let i = 0;
  while (i < allPackets.length) {
    const pkt = allPackets[i]!;
    if (pkt.tag !== PACKET_PUBLIC_KEY) {
      return err(
        pgpRefuse(PgpReason.MALFORMED, `expected Public-Key packet (tag 6), got tag ${pkt.tag}`),
      );
    }
    const primaryRes = parsePublicKeyPacket(pkt.body);
    if (!primaryRes.ok) {
      return err(pgpRefuse(PgpReason.MALFORMED, `parse primary key: ${primaryRes.error}`));
    }
    const primary = primaryRes.value;
    const primaryHashBytes = encodeKeyForSigHash(primary);
    i++;

    const identities: string[] = [];
    const subkeys: PgpSubkey[] = [];
    let primaryExpSec: number | null = null;
    let primaryRevoked = false;

    let currentUidBytes: Uint8Array | null = null;
    let currentSubkey: {
      key: ParsedPublicKey;
      expirationSec: number | null;
      revoked: boolean;
      canSign: boolean;
    } | null = null;

    while (i < allPackets.length && allPackets[i]!.tag !== PACKET_PUBLIC_KEY) {
      const p = allPackets[i]!;
      i++;
      if (p.tag === PACKET_USER_ID) {
        currentSubkey = null;
        currentUidBytes = p.body;
        const uid = decodeUserId(p.body);
        if (!identities.includes(uid)) {
          identities.push(uid);
        }
      } else if (p.tag === PACKET_PUBLIC_SUBKEY) {
        currentUidBytes = null;
        const subRes = parsePublicKeyPacket(p.body);
        if (!subRes.ok) {
          return err(pgpRefuse(PgpReason.MALFORMED, `parse subkey: ${subRes.error}`));
        }
        currentSubkey = {
          key: subRes.value,
          expirationSec: null,
          revoked: false,
          canSign: false,
        };
        subkeys.push(currentSubkey);
      } else if (p.tag === PACKET_SIGNATURE) {
        const sigRes = parseSignaturePacket(p.body);
        if (!sigRes.ok) continue;
        const sig = sigRes.value;
        const nodeHash = hashAlgToNodeForKeyMeta(sig.hashAlgo);
        if (nodeHash === null) continue;

        if (sig.sigType === SIG_TYPE_KEY_REVOCATION) {
          if (verifySignatureOverBuffers(primary, sig, nodeHash, [primaryHashBytes])) {
            primaryRevoked = true;
          }
        } else if (sig.sigType === SIG_TYPE_DIRECT_KEY) {
          if (verifySignatureOverBuffers(primary, sig, nodeHash, [primaryHashBytes])) {
            if (sig.keyExpirationSec !== null) {
              primaryExpSec = sig.keyExpirationSec;
            }
          }
        } else if (
          currentUidBytes !== null &&
          (sig.sigType === SIG_TYPE_GENERIC_CERT ||
            sig.sigType === SIG_TYPE_PERSONA_CERT ||
            sig.sigType === SIG_TYPE_CASUAL_CERT ||
            sig.sigType === SIG_TYPE_POSITIVE_CERT)
        ) {
          const uidHdr = new Uint8Array(5 + currentUidBytes.byteLength);
          uidHdr[0] = 0xb4;
          uidHdr[1] = (currentUidBytes.byteLength >>> 24) & 0xff;
          uidHdr[2] = (currentUidBytes.byteLength >>> 16) & 0xff;
          uidHdr[3] = (currentUidBytes.byteLength >>> 8) & 0xff;
          uidHdr[4] = currentUidBytes.byteLength & 0xff;
          uidHdr.set(currentUidBytes, 5);
          if (verifySignatureOverBuffers(primary, sig, nodeHash, [primaryHashBytes, uidHdr])) {
            if (sig.keyExpirationSec !== null) {
              primaryExpSec = sig.keyExpirationSec;
            }
          }
        } else if (currentSubkey !== null && sig.sigType === SIG_TYPE_SUBKEY_BINDING) {
          const subHashBytes = encodeKeyForSigHash(currentSubkey.key);
          if (
            verifySignatureOverBuffers(primary, sig, nodeHash, [primaryHashBytes, subHashBytes])
          ) {
            if (sig.keyExpirationSec !== null) {
              currentSubkey.expirationSec = sig.keyExpirationSec;
            }
            if (sig.keyFlags !== null && (sig.keyFlags & 0x02) !== 0) {
              currentSubkey.canSign = true;
            }
          }
        } else if (currentSubkey !== null && sig.sigType === SIG_TYPE_SUBKEY_REVOCATION) {
          const subHashBytes = encodeKeyForSigHash(currentSubkey.key);
          if (
            verifySignatureOverBuffers(primary, sig, nodeHash, [primaryHashBytes, subHashBytes])
          ) {
            currentSubkey.revoked = true;
          }
        }
      }
    }

    entities.push({
      primaryKey: primary,
      identities,
      subkeys,
      expirationSec: primaryExpSec,
      revoked: primaryRevoked,
    });
  }

  if (entities.length === 0) {
    return err(pgpRefuse(PgpReason.MALFORMED, "key ring contains no keys"));
  }
  return ok({ entities });
}

interface MatchedSigningKey {
  readonly entity: PgpEntity;
  readonly signingKey: ParsedPublicKey;
  readonly expirationSec: number | null;
  readonly revoked: boolean;
}

function findSigningKey(
  keyRing: PgpKeyRing,
  issuerFpHex: string | null,
  issuerKeyIdHex: string | null,
): MatchedSigningKey | null {
  for (const entity of keyRing.entities) {
    const pk = entity.primaryKey;
    const matchPrimary =
      (issuerFpHex !== null && pk.fingerprintHex === issuerFpHex) ||
      (issuerKeyIdHex !== null && pk.keyIdHex === issuerKeyIdHex);
    if (matchPrimary) {
      return {
        entity,
        signingKey: pk,
        expirationSec: entity.expirationSec,
        revoked: entity.revoked,
      };
    }
    for (const sub of entity.subkeys) {
      const sk = sub.key;
      const matchSub =
        (issuerFpHex !== null && sk.fingerprintHex === issuerFpHex) ||
        (issuerKeyIdHex !== null && sk.keyIdHex === issuerKeyIdHex);
      if (matchSub) {
        return {
          entity,
          signingKey: sk,
          expirationSec: sub.expirationSec ?? entity.expirationSec,
          revoked: entity.revoked || sub.revoked,
        };
      }
    }
  }
  return null;
}

function resolveVerifyTimeSec(opts: PgpVerifyOptions): Result<number, PgpVerificationError> {
  if (opts.verifyTime === undefined) {
    const clock = opts.clock ?? systemClock();
    return ok(Math.floor(instantToMillis(clock.now()) / 1000));
  }
  if (opts.verifyTime instanceof Date) {
    const ms = opts.verifyTime.getTime();
    if (!Number.isFinite(ms)) return err(pgpRefuse(PgpReason.MALFORMED, "invalid verifyTime"));
    return ok(Math.floor(ms / 1000));
  }
  if (typeof opts.verifyTime === "string") {
    const p = parseRfc3339(opts.verifyTime);
    if (!p.ok) return err(pgpRefuse(PgpReason.MALFORMED, p.error));
    return ok(Math.floor(instantToMillis(p.value) / 1000));
  }
  return ok(Math.floor(instantToMillis(opts.verifyTime) / 1000));
}

function buildVerified(
  entity: PgpEntity,
  inline: boolean,
  opts: PgpVerifyOptions,
): Result<PgpVerified, PgpVerificationError> {
  const fp = entity.primaryKey.fingerprintHex.toLowerCase();
  if (opts.allowedFingerprints && opts.allowedFingerprints.length > 0) {
    const matched = opts.allowedFingerprints.some(
      (want) => want.replace(/\s+/g, "").toLowerCase() === fp,
    );
    if (!matched) {
      return err(
        pgpRefuse(
          PgpReason.PIN_MISMATCH,
          `signer fingerprint ${fp} not in allowedFingerprints`,
        ),
      );
    }
  }
  return ok({
    fingerprint: fp,
    keyId: entity.primaryKey.keyIdHex,
    identities: [...entity.identities],
    inline,
  });
}

function canonicalizeTextChunk(
  chunk: Uint8Array,
  state: { prevCR: boolean },
): Uint8Array {
  // Convert standalone LF -> CRLF without doubling existing CRLF.
  const out: number[] = [];
  for (let i = 0; i < chunk.byteLength; i++) {
    const b = chunk[i]!;
    if (b === 0x0a && !state.prevCR) {
      out.push(0x0d, 0x0a);
    } else {
      out.push(b);
    }
    state.prevCR = b === 0x0d;
  }
  return new Uint8Array(out);
}

async function verifySignatureAgainstStream(
  sig: ParsedSignature,
  payload: ByteInput,
  opts: PgpVerifyOptions,
  inline: boolean,
): Promise<Result<PgpVerified, PgpVerificationError>> {
  const keyRing = opts.keyRing;
  if (!keyRing || keyRing.entities.length === 0) {
    return err(pgpRefuse(PgpReason.NO_TRUST_ANCHOR, "caller must configure keyRing"));
  }
  const allowSha1 = opts.allowLegacySha1 === true;
  const hashRes = hashAlgToNode(sig.hashAlgo, allowSha1);
  if (!hashRes.ok) return hashRes;
  const nodeHash = hashRes.value;

  const matched = findSigningKey(keyRing, sig.issuerFingerprintHex, sig.issuerKeyIdHex);
  if (matched === null) {
    return err(
      pgpRefuse(PgpReason.UNTRUSTED_SIGNER, "PGP signature does not match any key in keyRing"),
    );
  }
  if (matched.revoked) {
    return err(pgpRefuse(PgpReason.UNTRUSTED_SIGNER, "PGP signing key is revoked"));
  }
  if (matched.signingKey.rsaWeak) {
    return err(
      pgpRefuse(PgpReason.UNSUPPORTED_ALG, "PGP RSA signing key must be at least 2048 bits"),
    );
  }
  if (matched.signingKey.keyObject === null) {
    return err(
      pgpRefuse(
        PgpReason.UNSUPPORTED_ALG,
        `unsupported PGP signing key algorithm ${matched.signingKey.pubKeyAlgo}`,
      ),
    );
  }

  const verifyTimeRes = resolveVerifyTimeSec(opts);
  if (!verifyTimeRes.ok) return verifyTimeRes;
  const nowSec = verifyTimeRes.value;

  // Check key expiration
  if (
    matched.expirationSec !== null &&
    nowSec > matched.signingKey.creationTimeSec + matched.expirationSec
  ) {
    return err(pgpRefuse(PgpReason.INVALID_SIGNATURE, "PGP signing key is expired"));
  }
  // Check signature expiration
  if (
    sig.creationTimeSec !== null &&
    sig.sigExpirationSec !== null &&
    nowSec > sig.creationTimeSec + sig.sigExpirationSec
  ) {
    return err(pgpRefuse(PgpReason.INVALID_SIGNATURE, "PGP signature is expired"));
  }

  const sigBytesRes = extractSignatureBytes(sig, matched.signingKey);
  if (!sigBytesRes.ok) {
    return err(pgpRefuse(PgpReason.INVALID_SIGNATURE, sigBytesRes.error));
  }
  const sigBytes = sigBytesRes.value;
  const trailer = buildSignatureTrailer(sig);

  const hasher = createHash(nodeHash);
  const needsCryptoVerifier =
    sig.pubKeyAlgo === PUBKEY_RSA ||
    sig.pubKeyAlgo === PUBKEY_RSA_SIGN_ONLY ||
    sig.pubKeyAlgo === PUBKEY_ECDSA;
  const verifier = needsCryptoVerifier ? createVerify(nodeHash) : null;

  if (sig.salt.byteLength > 0) {
    hasher.update(sig.salt);
    verifier?.update(sig.salt);
  }

  const isTextSig = sig.sigType === SIG_TYPE_TEXT;
  const crState = { prevCR: false };
  try {
    for await (const rawChunk of iterateByteInput(payload)) {
      const chunk = isTextSig ? canonicalizeTextChunk(rawChunk, crState) : rawChunk;
      hasher.update(chunk);
      verifier?.update(chunk);
    }
  } catch (e) {
    return err(
      pgpRefuse(
        PgpReason.MALFORMED,
        `read payload: ${e instanceof Error ? e.message : String(e)}`,
      ),
    );
  }

  hasher.update(sig.hashHeader);
  hasher.update(trailer);
  verifier?.update(sig.hashHeader);
  verifier?.update(trailer);

  const digest = hasher.digest();
  const gotLeft16 = (digest[0]! << 8) | digest[1]!;
  if (gotLeft16 !== sig.left16) {
    return err(pgpRefuse(PgpReason.INVALID_SIGNATURE, "PGP signature digest prefix mismatch"));
  }

  let valid = false;
  try {
    if (sig.pubKeyAlgo === PUBKEY_EDDSA_LEGACY || sig.pubKeyAlgo === PUBKEY_ED25519) {
      valid = cryptoVerify(null, digest, matched.signingKey.keyObject, sigBytes);
    } else if (verifier !== null) {
      valid = verifier.verify(matched.signingKey.keyObject, sigBytes);
    }
  } catch {
    valid = false;
  }

  if (!valid) {
    return err(pgpRefuse(PgpReason.INVALID_SIGNATURE, "PGP signature verification failed"));
  }

  return buildVerified(matched.entity, inline, opts);
}

/**
 * Verifies a detached OpenPGP signature (`.asc` ASCII-armored or `.sig` binary)
 * against a streaming payload.
 */
export async function verifyDetached(
  sigInput: Uint8Array | string,
  payload: ByteInput,
  opts: PgpVerifyOptions,
): Promise<Result<PgpVerified, PgpVerificationError>> {
  if (!opts.keyRing || opts.keyRing.entities.length === 0) {
    return err(pgpRefuse(PgpReason.NO_TRUST_ANCHOR, "caller must configure keyRing"));
  }
  const bytes = typeof sigInput === "string" ? Buffer.from(sigInput, "utf8") : sigInput;
  if (bytes.byteLength === 0) {
    return err(pgpRefuse(PgpReason.MALFORMED, "empty detached signature"));
  }
  if (bytes.byteLength > MAX_DETACHED_BYTES) {
    return err(
      pgpRefuse(
        PgpReason.ENVELOPE_TOO_LARGE,
        `detached PGP signature is ${bytes.byteLength} bytes (max ${MAX_DETACHED_BYTES})`,
      ),
    );
  }

  let packetData: Uint8Array;
  const head = Buffer.from(bytes.subarray(0, Math.min(bytes.byteLength, 64)))
    .toString("utf8")
    .trim();
  if (head.startsWith("-----BEGIN PGP SIGNATURE-----")) {
    const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
    const armorRes = decodeArmorBlock(text);
    if (!armorRes.ok) {
      return err(
        pgpRefuse(PgpReason.MALFORMED, `decode armored PGP signature: ${armorRes.error}`),
      );
    }
    if (armorRes.value.type !== "PGP SIGNATURE") {
      return err(
        pgpRefuse(PgpReason.MALFORMED, `unexpected PGP armor type "${armorRes.value.type}"`),
      );
    }
    if (armorRes.value.remainder.trim().length > 0) {
      return err(
        pgpRefuse(PgpReason.MALFORMED, "unsigned trailing data after armored PGP signature"),
      );
    }
    packetData = armorRes.value.body;
  } else {
    packetData = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  }

  const pktsRes = parsePackets(packetData, MAX_DETACHED_BYTES);
  if (!pktsRes.ok) {
    return err(pgpRefuse(PgpReason.MALFORMED, `parse PGP signature: ${pktsRes.error}`));
  }
  let pkts = pktsRes.value;
  if (pkts.length === 1 && pkts[0]!.tag === PACKET_COMPRESSED) {
    const decompRes = decompressPacket(pkts[0]!.body, MAX_DETACHED_BYTES);
    if (!decompRes.ok) {
      if (decompRes.error === "packet_too_large") {
        return err(pgpRefuse(PgpReason.ENVELOPE_TOO_LARGE, "compressed PGP signature exceeds limit"));
      }
      if (decompRes.error.startsWith("unsupported_compression")) {
        return err(pgpRefuse(PgpReason.UNSUPPORTED_ALG, decompRes.error));
      }
      return err(pgpRefuse(PgpReason.MALFORMED, decompRes.error));
    }
    const innerRes = parsePackets(decompRes.value, MAX_DETACHED_BYTES);
    if (!innerRes.ok) return err(pgpRefuse(PgpReason.MALFORMED, innerRes.error));
    pkts = innerRes.value;
  }

  const sigPkt = pkts.find((p) => p.tag === PACKET_SIGNATURE);
  if (!sigPkt) {
    return err(pgpRefuse(PgpReason.MALFORMED, "no OpenPGP signature packet found"));
  }
  const sigRes = parseSignaturePacket(sigPkt.body);
  if (!sigRes.ok) {
    return err(pgpRefuse(PgpReason.MALFORMED, `parse PGP signature packet: ${sigRes.error}`));
  }

  return verifySignatureAgainstStream(sigRes.value, payload, opts, false);
}

/**
 * Verifies an inline OpenPGP signed file (clearsigned ASCII, ASCII-armored PGP message,
 * or binary OpenPGP signed message) and returns the verified metadata and payload bytes.
 */
export async function verifyInline(
  signedInput: Uint8Array | string,
  opts: PgpVerifyOptions,
): Promise<Result<PgpInlineResult, PgpVerificationError>> {
  if (!opts.keyRing || opts.keyRing.entities.length === 0) {
    return err(pgpRefuse(PgpReason.NO_TRUST_ANCHOR, "caller must configure keyRing"));
  }
  const maxBytes =
    opts.maxInlineBytes !== undefined && opts.maxInlineBytes > 0
      ? opts.maxInlineBytes
      : DEFAULT_MAX_INLINE_BYTES;
  const bytes = typeof signedInput === "string" ? Buffer.from(signedInput, "utf8") : signedInput;
  if (bytes.byteLength === 0) {
    return err(pgpRefuse(PgpReason.MALFORMED, "empty inline signed message"));
  }
  if (bytes.byteLength > maxBytes) {
    return err(
      pgpRefuse(
        PgpReason.ENVELOPE_TOO_LARGE,
        `inline PGP message is ${bytes.byteLength} bytes (max ${maxBytes})`,
      ),
    );
  }

  const head = Buffer.from(bytes.subarray(0, Math.min(bytes.byteLength, 64)))
    .toString("utf8")
    .trim();

  // 1. Clearsigned ASCII message (-----BEGIN PGP SIGNED MESSAGE-----)
  if (head.startsWith("-----BEGIN PGP SIGNED MESSAGE-----")) {
    const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
    const csRes = decodeClearsigned(text);
    if (!csRes.ok) {
      return err(pgpRefuse(PgpReason.MALFORMED, csRes.error));
    }
    if (csRes.value.remainder.trim().length > 0) {
      return err(
        pgpRefuse(PgpReason.MALFORMED, "unsigned trailing data after clearsigned PGP message"),
      );
    }
    const pktsRes = parsePackets(csRes.value.signatureBytes, MAX_DETACHED_BYTES);
    if (!pktsRes.ok || pktsRes.value.length === 0 || pktsRes.value[0]!.tag !== PACKET_SIGNATURE) {
      return err(pgpRefuse(PgpReason.MALFORMED, "missing signature packet in clearsigned message"));
    }
    const sigRes = parseSignaturePacket(pktsRes.value[0]!.body);
    if (!sigRes.ok) {
      return err(pgpRefuse(PgpReason.MALFORMED, sigRes.error));
    }
    // Note: signedBytes is already canonicalized with CRLF per RFC 4880 §7.1!
    // Force binary-mode hashing on already-canonicalized signedBytes so CRLF is not double-processed.
    const verifiedRes = await verifySignatureAgainstStream(
      { ...sigRes.value, sigType: 0x00 },
      csRes.value.signedBytes,
      opts,
      true,
    );
    if (!verifiedRes.ok) return verifiedRes;
    return ok({ verified: verifiedRes.value, payload: csRes.value.plaintext });
  }

  // 2. ASCII-armored or binary OpenPGP signed message
  let packetBytes: Uint8Array;
  if (head.startsWith("-----BEGIN PGP MESSAGE-----")) {
    const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
    const armorRes = decodeArmorBlock(text);
    if (!armorRes.ok) {
      return err(pgpRefuse(PgpReason.MALFORMED, `decode armored PGP message: ${armorRes.error}`));
    }
    if (armorRes.value.remainder.trim().length > 0) {
      return err(pgpRefuse(PgpReason.MALFORMED, "unsigned trailing data after armored PGP message"));
    }
    packetBytes = armorRes.value.body;
  } else {
    packetBytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  }

  const outerPktsRes = parsePackets(packetBytes, maxBytes);
  if (!outerPktsRes.ok) {
    if (outerPktsRes.error === "packet_too_large") {
      return err(pgpRefuse(PgpReason.ENVELOPE_TOO_LARGE, "PGP packet exceeds max size"));
    }
    return err(pgpRefuse(PgpReason.MALFORMED, outerPktsRes.error));
  }
  let pkts = outerPktsRes.value;
  if (pkts.length === 0) {
    return err(pgpRefuse(PgpReason.MALFORMED, "PGP message contains no packets"));
  }

  if (pkts[0]!.tag === PACKET_COMPRESSED) {
    if (pkts.length > 1) {
      return err(
        pgpRefuse(
          PgpReason.MALFORMED,
          "unexpected trailing packet outside compressed inline PGP message",
        ),
      );
    }
    const decompRes = decompressPacket(pkts[0]!.body, maxBytes);
    if (!decompRes.ok) {
      if (decompRes.error === "packet_too_large") {
        return err(pgpRefuse(PgpReason.ENVELOPE_TOO_LARGE, "PGP plaintext exceeds max size"));
      }
      if (decompRes.error.startsWith("unsupported_compression")) {
        return err(pgpRefuse(PgpReason.UNSUPPORTED_ALG, decompRes.error));
      }
      return err(pgpRefuse(PgpReason.MALFORMED, decompRes.error));
    }
    const innerRes = parsePackets(decompRes.value, maxBytes);
    if (!innerRes.ok) {
      if (innerRes.error === "packet_too_large") {
        return err(pgpRefuse(PgpReason.ENVELOPE_TOO_LARGE, "PGP plaintext exceeds max size"));
      }
      return err(pgpRefuse(PgpReason.MALFORMED, innerRes.error));
    }
    pkts = innerRes.value;
  }

  // Expect: [One-Pass Signature, Literal Data, Signature] (exact, no trailing packets!)
  if (pkts.length < 3) {
    return err(pgpRefuse(PgpReason.MALFORMED, "PGP message is not signed"));
  }
  if (pkts[0]!.tag !== PACKET_ONE_PASS_SIG) {
    return err(pgpRefuse(PgpReason.MALFORMED, "PGP message is not signed"));
  }
  if (pkts[1]!.tag !== PACKET_LITERAL) {
    return err(pgpRefuse(PgpReason.MALFORMED, "expected literal data packet"));
  }
  if (pkts[2]!.tag !== PACKET_SIGNATURE) {
    return err(pgpRefuse(PgpReason.MALFORMED, "missing trailing signature packet"));
  }
  if (pkts.length > 3) {
    return err(
      pgpRefuse(PgpReason.MALFORMED, "unexpected trailing packet after inline PGP signature"),
    );
  }

  const opsRes = parseOnePassSigPacket(pkts[0]!.body);
  if (!opsRes.ok) return err(pgpRefuse(PgpReason.MALFORMED, opsRes.error));
  const ops = opsRes.value;

  const allowSha1 = opts.allowLegacySha1 === true;
  const opsHashCheck = hashAlgToNode(ops.hashAlgo, allowSha1);
  if (!opsHashCheck.ok) return opsHashCheck;

  const litRes = parseLiteralPacket(pkts[1]!.body);
  if (!litRes.ok) return err(pgpRefuse(PgpReason.MALFORMED, litRes.error));
  if (litRes.value.data.byteLength > maxBytes) {
    return err(pgpRefuse(PgpReason.ENVELOPE_TOO_LARGE, "PGP plaintext exceeds max size"));
  }

  const sigRes = parseSignaturePacket(pkts[2]!.body);
  if (!sigRes.ok) return err(pgpRefuse(PgpReason.MALFORMED, sigRes.error));
  const sig = sigRes.value;

  // Enforce hash policy on BOTH OnePassSignature and trailing Signature packet!
  const sigHashCheck = hashAlgToNode(sig.hashAlgo, allowSha1);
  if (!sigHashCheck.ok) return sigHashCheck;

  if (ops.hashAlgo !== sig.hashAlgo) {
    return err(
      pgpRefuse(PgpReason.INVALID_SIGNATURE, "One-Pass Signature hash does not match Signature"),
    );
  }

  const verifiedRes = await verifySignatureAgainstStream(sig, litRes.value.data, opts, true);
  if (!verifiedRes.ok) return verifiedRes;

  return ok({
    verified: verifiedRes.value,
    payload: litRes.value.data,
  });
}
