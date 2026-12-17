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
  HASH_SHA224,
  HASH_SHA3_256,
  HASH_SHA3_512,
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
  SIG_TYPE_BINARY,
  SIG_TYPE_CASUAL_CERT,
  SIG_TYPE_CERT_REVOCATION,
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
  /** The newest binding signature by the primary key. */
  readonly binding: ParsedSignature;
  readonly revocations: readonly ParsedSignature[];
}

export interface PgpEntity {
  readonly primaryKey: ParsedPublicKey;
  /** The user ids that the primary key itself signed. */
  readonly identities: readonly string[];
  readonly subkeys: readonly PgpSubkey[];
  /**
   * The self-signature that says what the primary key may do and until when. Null when the
   * primary key is too weak or of an unsupported kind, so nothing it signed can be checked.
   */
  readonly selfSignature: ParsedSignature | null;
  /** Revocations of the key and of the user id that `selfSignature` belongs to. */
  readonly revocations: readonly ParsedSignature[];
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

type NodeHashAlg = "sha1" | "sha224" | "sha256" | "sha384" | "sha512" | "sha3-256" | "sha3-512";

const NODE_HASHES: ReadonlyMap<number, NodeHashAlg> = new Map<number, NodeHashAlg>([
  [HASH_SHA1, "sha1"],
  [HASH_SHA224, "sha224"],
  [HASH_SHA256, "sha256"],
  [HASH_SHA384, "sha384"],
  [HASH_SHA512, "sha512"],
  [HASH_SHA3_256, "sha3-256"],
  [HASH_SHA3_512, "sha3-512"],
]);

/** Which hashes a file signature may use. Signatures inside a key may also use the others. */
function checkHashPolicy(
  hashAlg: number,
  allowSha1: boolean,
): Result<void, PgpVerificationError> {
  if (hashAlg === HASH_SHA256 || hashAlg === HASH_SHA384 || hashAlg === HASH_SHA512) {
    return ok(undefined);
  }
  if (hashAlg === HASH_SHA1) {
    if (allowSha1) return ok(undefined);
    return err(
      pgpRefuse(
        PgpReason.UNSUPPORTED_ALG,
        "weak PGP hash algorithm SHA-1 refused (set allowLegacySha1 to opt in)",
      ),
    );
  }
  return err(
    pgpRefuse(
      PgpReason.UNSUPPORTED_ALG,
      `unsupported or weak PGP hash algorithm ${hashAlg} refused`,
    ),
  );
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
  parts: readonly Uint8Array[],
): boolean {
  const nodeHash = NODE_HASHES.get(sig.hashAlgo);
  if (nodeHash === undefined || key.keyObject === null || key.rsaWeak) return false;
  if (key.pubKeyAlgo !== sig.pubKeyAlgo) return false;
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
  if (sig.version === 6 && gotLeft16 !== sig.left16) return false;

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

function isIssuedBy(sig: ParsedSignature, key: ParsedPublicKey): boolean {
  if (sig.issuerFingerprintHex !== null) return sig.issuerFingerprintHex === key.fingerprintHex;
  return sig.issuerKeyIdHex !== null && sig.issuerKeyIdHex === key.keyIdHex;
}

function isNewer(sig: ParsedSignature, than: ParsedSignature | null): boolean {
  return than === null || (sig.creationTimeSec ?? 0) > (than.creationTimeSec ?? 0);
}

interface Identity {
  readonly name: string;
  selfSignature: ParsedSignature | null;
  readonly revocations: ParsedSignature[];
}

// The user id whose self-signature speaks for the key: not revoked, marked primary, newest.
function primaryIdentity(identities: Iterable<Identity>): Identity | null {
  let best: Identity | null = null;
  for (const next of identities) {
    if (best === null) best = next;
    else if (next.revocations.length !== best.revocations.length) {
      if (next.revocations.length < best.revocations.length) best = next;
    } else if (best.selfSignature === null) best = next;
    else if (next.selfSignature === null) continue;
    else if (next.selfSignature.isPrimaryUserId !== best.selfSignature.isPrimaryUserId) {
      if (next.selfSignature.isPrimaryUserId) best = next;
    } else if (isNewer(next.selfSignature, best.selfSignature)) best = next;
  }
  return best;
}

function encodeUserIdForSigHash(uid: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + uid.byteLength);
  out[0] = 0xb4;
  new DataView(out.buffer).setUint32(1, uid.byteLength, false);
  out.set(uid, 5);
  return out;
}

const USER_ID_SIGNATURES: ReadonlySet<number> = new Set([
  SIG_TYPE_GENERIC_CERT,
  SIG_TYPE_PERSONA_CERT,
  SIG_TYPE_CASUAL_CERT,
  SIG_TYPE_POSITIVE_CERT,
  SIG_TYPE_CERT_REVOCATION,
]);

type Item =
  | { readonly kind: "user-id"; readonly body: Uint8Array }
  | { readonly kind: "subkey"; readonly key: ParsedPublicKey }
  | { readonly kind: "signature"; readonly sig: ParsedSignature };

/** The packets of one key, without those that are to be passed over. */
function readItems(packets: readonly RawPacket[]): Result<Item[], string> {
  const items: Item[] = [];
  for (const p of packets) {
    if (p.tag === PACKET_USER_ID) {
      items.push({ kind: "user-id", body: p.body });
    } else if (p.tag === PACKET_PUBLIC_SUBKEY) {
      const res = parsePublicKeyPacket(p.body);
      if (res.ok) items.push({ kind: "subkey", key: res.value });
      else if (!res.error.startsWith("unsupported")) return err(`parse subkey: ${res.error}`);
    } else if (p.tag === PACKET_SIGNATURE) {
      const res = parseSignaturePacket(p.body);
      if (res.ok) {
        if (NODE_HASHES.has(res.value.hashAlgo)) items.push({ kind: "signature", sig: res.value });
      } else if (!res.error.startsWith("unsupported")) {
        return err(`parse signature: ${res.error}`);
      }
    }
  }
  return ok(items);
}

/**
 * Builds one key from its packets. Everything the key says about itself must be signed by the
 * primary key, or the whole key is refused: anyone can append packets to a public key.
 */
function buildEntity(packets: readonly RawPacket[]): Result<PgpEntity, string> {
  const primaryRes = parsePublicKeyPacket(packets[0]!.body);
  if (!primaryRes.ok) return err(`parse primary key: ${primaryRes.error}`);
  const primary = primaryRes.value;
  const itemsRes = readItems(packets.slice(1));
  if (!itemsRes.ok) return itemsRes;
  const items = itemsRes.value;

  if (primary.keyObject === null || primary.rsaWeak) {
    const names = items.flatMap((item) => (item.kind === "user-id" ? [decodeUserId(item.body)] : []));
    return ok({
      primaryKey: primary,
      identities: [...new Set(names)],
      subkeys: [],
      selfSignature: null,
      revocations: [],
    });
  }

  const primaryBytes = encodeKeyForSigHash(primary);
  const identities = new Map<string, Identity>();
  const subkeys: PgpSubkey[] = [];
  const revocations: ParsedSignature[] = [];
  let directSignature: ParsedSignature | null = null;

  let i = 0;
  const nextSignature = (): ParsedSignature | null => {
    const item = items[i];
    if (item === undefined || item.kind !== "signature") return null;
    i++;
    return item.sig;
  };
  while (i < items.length) {
    const item = items[i++]!;
    if (item.kind === "signature") {
      const sig = item.sig;
      if (sig.sigType === SIG_TYPE_KEY_REVOCATION) {
        if (!verifySignatureOverBuffers(primary, sig, [primaryBytes])) {
          return err("revocation signature is not by the primary key");
        }
        revocations.push(sig);
      } else if (
        sig.sigType === SIG_TYPE_DIRECT_KEY &&
        isIssuedBy(sig, primary) &&
        isNewer(sig, directSignature)
      ) {
        directSignature = sig;
      }
    } else if (item.kind === "user-id") {
      const identity: Identity = {
        name: decodeUserId(item.body),
        selfSignature: null,
        revocations: [],
      };
      const signed = [primaryBytes, encodeUserIdForSigHash(item.body)];
      for (let sig = nextSignature(); sig !== null; sig = nextSignature()) {
        if (!USER_ID_SIGNATURES.has(sig.sigType)) return err("user ID signature with wrong type");
        if (!isIssuedBy(sig, primary)) continue; // someone else's certification
        if (!verifySignatureOverBuffers(primary, sig, signed)) {
          return err("user ID self-signature is invalid");
        }
        if (sig.sigType === SIG_TYPE_CERT_REVOCATION) identity.revocations.push(sig);
        else if (isNewer(sig, identity.selfSignature)) identity.selfSignature = sig;
        identities.set(identity.name, identity);
      }
    } else {
      const signed = [primaryBytes, encodeKeyForSigHash(item.key)];
      const subkeyRevocations: ParsedSignature[] = [];
      let binding: ParsedSignature | null = null;
      for (let sig = nextSignature(); sig !== null; sig = nextSignature()) {
        if (sig.sigType !== SIG_TYPE_SUBKEY_BINDING && sig.sigType !== SIG_TYPE_SUBKEY_REVOCATION) {
          return err("subkey signature with wrong type");
        }
        if (!verifySignatureOverBuffers(primary, sig, signed)) {
          return err("subkey signature is invalid");
        }
        if (maySign(sig) && item.key.keyObject !== null) {
          // Without the subkey's own signature, a key could claim another person's subkey.
          const cross = sig.embeddedSignature;
          if (cross === null || !verifySignatureOverBuffers(item.key, cross, signed)) {
            return err("signing subkey has no valid cross-signature");
          }
        }
        if (sig.sigType === SIG_TYPE_SUBKEY_REVOCATION) subkeyRevocations.push(sig);
        else if (isNewer(sig, binding)) binding = sig;
      }
      if (binding === null) return err("subkey is not signed by the primary key");
      subkeys.push({ key: item.key, binding, revocations: subkeyRevocations });
    }
  }

  let selfSignature: ParsedSignature | null;
  if (primary.version === 6) {
    if (
      directSignature === null ||
      !verifySignatureOverBuffers(primary, directSignature, [primaryBytes])
    ) {
      return err("v6 key has no valid direct-key signature");
    }
    selfSignature = directSignature;
  } else {
    const identity = primaryIdentity(identities.values());
    if (identity === null) return err("key has no user ID signed by its primary key");
    selfSignature = identity.selfSignature;
    revocations.push(...identity.revocations);
  }
  if (selfSignature === null) return err("key has no valid self-signature");
  return ok({
    primaryKey: primary,
    identities: [...identities.keys()],
    subkeys,
    selfSignature,
    revocations,
  });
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
  let lastError = "key ring contains no keys";
  let start = 0;
  if (allPackets.length > 0 && allPackets[0]!.tag !== PACKET_PUBLIC_KEY) {
    lastError = `expected Public-Key packet (tag 6), got tag ${allPackets[0]!.tag}`;
  }
  while (start < allPackets.length) {
    if (allPackets[start]!.tag !== PACKET_PUBLIC_KEY) {
      start++;
      continue;
    }
    let next = start + 1;
    while (next < allPackets.length && allPackets[next]!.tag !== PACKET_PUBLIC_KEY) next++;
    // A key that cannot be read is left out, so one bad key does not disable the ring.
    const entityRes = buildEntity(allPackets.slice(start, next));
    if (entityRes.ok) entities.push(entityRes.value);
    else lastError = entityRes.error;
    start = next;
  }
  if (entities.length === 0) {
    return err(pgpRefuse(PgpReason.MALFORMED, `parse key ring: ${lastError}`));
  }
  return ok({ entities });
}

const KEY_FLAG_SIGN = 0x02;

function maySign(sig: ParsedSignature): boolean {
  return sig.keyFlags !== null && (sig.keyFlags & KEY_FLAG_SIGN) !== 0;
}

interface MatchedSigningKey {
  readonly entity: PgpEntity;
  readonly signingKey: ParsedPublicKey;
  readonly subkey: PgpSubkey | null;
}

/** Finds the key that a signature names, if that key is allowed to sign files. */
function findSigningKey(keyRing: PgpKeyRing, sig: ParsedSignature): MatchedSigningKey | null {
  for (const entity of keyRing.entities) {
    const { primaryKey, selfSignature } = entity;
    if (isIssuedBy(sig, primaryKey) && (selfSignature === null || maySign(selfSignature))) {
      return { entity, signingKey: primaryKey, subkey: null };
    }
    for (const subkey of entity.subkeys) {
      if (isIssuedBy(sig, subkey.key) && maySign(subkey.binding)) {
        return { entity, signingKey: subkey.key, subkey };
      }
    }
  }
  return null;
}

function isSignatureExpired(sig: ParsedSignature, nowSec: number): boolean {
  if (sig.creationTimeSec === null) return false;
  if (sig.creationTimeSec > nowSec) return true; // not valid yet
  return sig.sigExpirationSec !== null && nowSec > sig.creationTimeSec + sig.sigExpirationSec;
}

function isKeyExpired(key: ParsedPublicKey, selfSig: ParsedSignature, nowSec: number): boolean {
  if (key.creationTimeSec > nowSec) return true;
  return (
    selfSig.keyExpirationSec !== null && nowSec > key.creationTimeSec + selfSig.keyExpirationSec
  );
}

const REVOCATION_KEY_COMPROMISED = 2;

function isRevoked(revocations: readonly ParsedSignature[], nowSec: number): boolean {
  // A compromised key is revoked also for the time before the revocation.
  return revocations.some(
    (r) => r.revocationReason === REVOCATION_KEY_COMPROMISED || !isSignatureExpired(r, nowSec),
  );
}

/** What else must hold once the signature itself has proved right. */
function checkTrust(
  matched: MatchedSigningKey,
  selfSignature: ParsedSignature,
  sig: ParsedSignature,
  nowSec: number,
): Result<void, PgpVerificationError> {
  const refuse = (detail: string) => err(pgpRefuse(PgpReason.INVALID_SIGNATURE, detail));
  const { entity, subkey } = matched;
  const signatures = [sig, selfSignature];
  if (subkey !== null) {
    signatures.push(subkey.binding);
    if (subkey.binding.embeddedSignature !== null) signatures.push(subkey.binding.embeddedSignature);
  }
  if (signatures.some((s) => s.hasCriticalNotation)) return refuse("unknown critical notation");
  if (
    isRevoked(entity.revocations, nowSec) ||
    (subkey !== null && isRevoked(subkey.revocations, nowSec))
  ) {
    return refuse("PGP signing key is revoked");
  }
  if (
    isKeyExpired(entity.primaryKey, selfSignature, nowSec) ||
    (subkey !== null && isKeyExpired(subkey.key, subkey.binding, nowSec))
  ) {
    return refuse("PGP signing key is expired");
  }
  if (signatures.some((s) => isSignatureExpired(s, nowSec))) {
    return refuse("PGP signature is expired or not valid yet");
  }
  return ok(undefined);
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
    state.prevCR = b === 0x0d && !state.prevCR;
  }
  return new Uint8Array(out);
}

/** Of several signatures, takes the first one made by a key in the ring. */
function chooseSignature(
  packets: readonly RawPacket[],
  keyRing: PgpKeyRing,
): Result<ParsedSignature, PgpVerificationError> {
  if (packets.length === 0) {
    return err(pgpRefuse(PgpReason.MALFORMED, "no OpenPGP signature packet found"));
  }
  for (const packet of packets) {
    if (packet.tag !== PACKET_SIGNATURE) {
      return err(pgpRefuse(PgpReason.MALFORMED, `unexpected packet ${packet.tag} in PGP signature`));
    }
    const sigRes = parseSignaturePacket(packet.body);
    if (!sigRes.ok) {
      if (sigRes.error.startsWith("unsupported")) continue;
      return err(pgpRefuse(PgpReason.MALFORMED, `parse PGP signature packet: ${sigRes.error}`));
    }
    if (findSigningKey(keyRing, sigRes.value) !== null) return sigRes;
  }
  return err(
    pgpRefuse(PgpReason.UNTRUSTED_SIGNER, "PGP signature does not match any key in keyRing"),
  );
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
  const matched = findSigningKey(keyRing, sig);
  if (matched === null) {
    return err(
      pgpRefuse(PgpReason.UNTRUSTED_SIGNER, "PGP signature does not match any key in keyRing"),
    );
  }
  const { entity, signingKey } = matched;
  if (entity.primaryKey.rsaWeak || signingKey.rsaWeak) {
    return err(
      pgpRefuse(PgpReason.UNSUPPORTED_ALG, "PGP RSA signing key must be at least 2048 bits"),
    );
  }
  if (signingKey.keyObject === null || entity.selfSignature === null) {
    return err(
      pgpRefuse(
        PgpReason.UNSUPPORTED_ALG,
        `unsupported PGP signing key algorithm ${signingKey.pubKeyAlgo}`,
      ),
    );
  }
  const hashPolicy = checkHashPolicy(sig.hashAlgo, opts.allowLegacySha1 === true);
  const nodeHash = NODE_HASHES.get(sig.hashAlgo);
  if (nodeHash === undefined) {
    return hashPolicy.ok
      ? err(pgpRefuse(PgpReason.UNSUPPORTED_ALG, `unknown PGP hash algorithm ${sig.hashAlgo}`))
      : hashPolicy;
  }
  // A signature of another type says something about a key. Taken for a file signature, it
  // would make the bytes of that key pass as a signed file.
  if (sig.sigType !== SIG_TYPE_BINARY && sig.sigType !== SIG_TYPE_TEXT) {
    return err(
      pgpRefuse(PgpReason.INVALID_SIGNATURE, `PGP signature type ${sig.sigType} is not for files`),
    );
  }
  if (sig.pubKeyAlgo !== signingKey.pubKeyAlgo) {
    return err(
      pgpRefuse(PgpReason.INVALID_SIGNATURE, "PGP signature and key use different algorithms"),
    );
  }

  const verifyTimeRes = resolveVerifyTimeSec(opts);
  if (!verifyTimeRes.ok) return verifyTimeRes;
  const nowSec = verifyTimeRes.value;

  const sigBytesRes = extractSignatureBytes(sig, signingKey);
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
  if (sig.version === 6 && gotLeft16 !== sig.left16) {
    return err(pgpRefuse(PgpReason.INVALID_SIGNATURE, "PGP signature digest prefix mismatch"));
  }

  let valid = false;
  try {
    if (sig.pubKeyAlgo === PUBKEY_EDDSA_LEGACY || sig.pubKeyAlgo === PUBKEY_ED25519) {
      valid = cryptoVerify(null, digest, signingKey.keyObject, sigBytes);
    } else if (verifier !== null) {
      valid = verifier.verify(signingKey.keyObject, sigBytes);
    }
  } catch {
    valid = false;
  }

  if (!valid) {
    return err(pgpRefuse(PgpReason.INVALID_SIGNATURE, "PGP signature verification failed"));
  }

  const trustRes = checkTrust(matched, entity.selfSignature, sig, nowSec);
  if (!trustRes.ok) return trustRes;
  if (!hashPolicy.ok) return hashPolicy;
  return buildVerified(entity, inline, opts);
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
  const sigRes = chooseSignature(pktsRes.value, opts.keyRing);
  if (!sigRes.ok) return sigRes;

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
    // One character per byte: a message in another charset than UTF-8 is signed as it is.
    const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");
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
    if (!pktsRes.ok) {
      return err(pgpRefuse(PgpReason.MALFORMED, "missing signature packet in clearsigned message"));
    }
    const sigRes = chooseSignature(pktsRes.value, opts.keyRing);
    if (!sigRes.ok) return sigRes;
    const verifiedRes = await verifySignatureAgainstStream(
      sigRes.value,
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

  // One-pass signatures, the data, then their signatures in reverse order; every signer signs the
  // data itself. As in Go, the innermost signer is the one that counts.
  const signers = pkts.findIndex((p) => p.tag !== PACKET_ONE_PASS_SIG);
  if (signers <= 0) {
    return err(pgpRefuse(PgpReason.MALFORMED, "PGP message is not signed"));
  }
  if (pkts[signers]!.tag !== PACKET_LITERAL) {
    return err(pgpRefuse(PgpReason.MALFORMED, "expected literal data packet"));
  }
  const trailing = pkts.slice(signers + 1);
  if (trailing.length < signers || trailing.slice(0, signers).some((p) => p.tag !== PACKET_SIGNATURE)) {
    return err(pgpRefuse(PgpReason.MALFORMED, "missing trailing signature packet"));
  }
  if (trailing.length > signers) {
    return err(
      pgpRefuse(PgpReason.MALFORMED, "unexpected trailing packet after inline PGP signature"),
    );
  }

  for (const outer of pkts.slice(0, signers - 1)) {
    const parsed = parseOnePassSigPacket(outer.body);
    if (!parsed.ok) return err(pgpRefuse(PgpReason.MALFORMED, parsed.error));
    if (!parsed.value.nested) {
      return err(pgpRefuse(PgpReason.INVALID_SIGNATURE, "a PGP signer follows the last one"));
    }
  }
  const opsRes = parseOnePassSigPacket(pkts[signers - 1]!.body);
  if (!opsRes.ok) return err(pgpRefuse(PgpReason.MALFORMED, opsRes.error));
  const ops = opsRes.value;

  const allowSha1 = opts.allowLegacySha1 === true;
  const opsHashCheck = checkHashPolicy(ops.hashAlgo, allowSha1);
  if (!opsHashCheck.ok) return opsHashCheck;

  const litRes = parseLiteralPacket(pkts[signers]!.body);
  if (!litRes.ok) return err(pgpRefuse(PgpReason.MALFORMED, litRes.error));
  if (litRes.value.data.byteLength > maxBytes) {
    return err(pgpRefuse(PgpReason.ENVELOPE_TOO_LARGE, "PGP plaintext exceeds max size"));
  }

  const sigRes = parseSignaturePacket(trailing[0]!.body);
  if (!sigRes.ok) return err(pgpRefuse(PgpReason.MALFORMED, sigRes.error));
  const sig = sigRes.value;

  // Enforce hash policy on BOTH OnePassSignature and trailing Signature packet!
  const sigHashCheck = checkHashPolicy(sig.hashAlgo, allowSha1);
  if (!sigHashCheck.ok) return sigHashCheck;

  if (ops.hashAlgo !== sig.hashAlgo) {
    return err(
      pgpRefuse(PgpReason.INVALID_SIGNATURE, "One-Pass Signature hash does not match Signature"),
    );
  }

  const { keyRing } = opts;
  if (findSigningKey(keyRing, sig) === null) {
    const outerIsKnown = trailing.slice(1).some((p) => {
      const outer = parseSignaturePacket(p.body);
      return outer.ok && findSigningKey(keyRing, outer.value) !== null;
    });
    if (outerIsKnown) {
      return err(
        pgpRefuse(PgpReason.INVALID_SIGNATURE, "the innermost PGP signer is not in keyRing"),
      );
    }
  } else if (sig.issuerKeyIdHex !== null && ops.keyIdHex !== null && sig.issuerKeyIdHex !== ops.keyIdHex) {
    return err(pgpRefuse(PgpReason.INVALID_SIGNATURE, "PGP signature is not by the signer it names"));
  }

  const verifiedRes = await verifySignatureAgainstStream(sig, litRes.value.data, opts, true);
  if (!verifiedRes.ok) return verifiedRes;

  return ok({
    verified: verifiedRes.value,
    payload: litRes.value.data,
  });
}
