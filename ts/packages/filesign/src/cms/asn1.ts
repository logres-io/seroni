import { X509Certificate, createHash } from "node:crypto";
import { err, ok, utcMillis, type Result } from "@seroni/core";
import {
  parseNameConstraints,
  parseSubjectNames,
  type NameConstraints,
  type SubjectNames,
} from "./name-constraints.ts";

const MAX_BER_DEPTH = 64;

export const ASN1_CLASS_UNIVERSAL = 0;
export const ASN1_CLASS_APPLICATION = 1;
export const ASN1_CLASS_CONTEXT = 2;
export const ASN1_CLASS_PRIVATE = 3;

export const TAG_BOOLEAN = 1;
export const TAG_INTEGER = 2;
export const TAG_BIT_STRING = 3;
export const TAG_OCTET_STRING = 4;
export const TAG_NULL = 5;
export const TAG_OID = 6;
export const TAG_SEQUENCE = 16;
export const TAG_SET = 17;
export const TAG_UTC_TIME = 23;
export const TAG_GENERALIZED_TIME = 24;

interface BerHeader {
  readonly tagEnd: number;
  readonly constructed: boolean;
  readonly indefinite: boolean;
  readonly canonical: boolean;
  readonly contentStart: number;
  readonly length: number;
}

function parseBerHeader(buf: Uint8Array, offset: number, end: number): Result<BerHeader, string> {
  if (end - offset < 2) {
    return err("cms: truncated ASN.1 element");
  }
  const first = buf[offset]!;
  const constructed = (first & 0x20) !== 0;
  let tagEnd = offset + 1;
  if ((first & 0x1f) === 0x1f) {
    while (true) {
      if (tagEnd >= end || tagEnd - offset > 6) {
        return err("cms: malformed ASN.1 high tag");
      }
      const b = buf[tagEnd++]!;
      if ((b & 0x80) === 0) break;
    }
  }
  if (tagEnd >= end) {
    return err("cms: truncated ASN.1 length");
  }

  const lenByte = buf[tagEnd]!;
  let pos = tagEnd + 1;

  if (lenByte === 0x80) {
    if (!constructed) {
      return err("cms: indefinite length on primitive ASN.1 element");
    }
    return ok({
      tagEnd,
      constructed: true,
      indefinite: true,
      canonical: false,
      contentStart: pos,
      length: 0,
    });
  }

  let length = 0;
  let canonical = false;
  if ((lenByte & 0x80) === 0) {
    length = lenByte;
    canonical = true;
  } else {
    const nBytes = lenByte & 0x7f;
    if (nBytes === 0 || nBytes > 4 || nBytes > end - pos) {
      return err("cms: invalid ASN.1 length encoding");
    }
    if (nBytes === 4 && (buf[pos]! & 0x80) !== 0) {
      return err("cms: invalid ASN.1 length encoding");
    }
    for (let i = 0; i < nBytes; i++) {
      length = (length << 8) | buf[pos + i]!;
    }
    canonical = length >= 128 && buf[pos]! !== 0x00;
    pos += nBytes;
  }
  if (length < 0 || length > end - pos) {
    return err("cms: ASN.1 element exceeds input bounds");
  }
  return ok({
    tagEnd,
    constructed,
    indefinite: false,
    canonical,
    contentStart: pos,
    length,
  });
}

function derLenSize(len: number): number {
  if (len < 128) return 1;
  if (len < 0x100) return 2;
  if (len < 0x10000) return 3;
  if (len < 0x1000000) return 4;
  return 5;
}

function writeDerLen(out: Uint8Array, pos: number, len: number): number {
  if (len < 128) {
    out[pos] = len;
    return pos + 1;
  }
  if (len < 0x100) {
    out[pos] = 0x81;
    out[pos + 1] = len;
    return pos + 2;
  }
  if (len < 0x10000) {
    out[pos] = 0x82;
    out[pos + 1] = (len >>> 8) & 0xff;
    out[pos + 2] = len & 0xff;
    return pos + 3;
  }
  if (len < 0x1000000) {
    out[pos] = 0x83;
    out[pos + 1] = (len >>> 16) & 0xff;
    out[pos + 2] = (len >>> 8) & 0xff;
    out[pos + 3] = len & 0xff;
    return pos + 4;
  }
  out[pos] = 0x84;
  out[pos + 1] = (len >>> 24) & 0xff;
  out[pos + 2] = (len >>> 16) & 0xff;
  out[pos + 3] = (len >>> 8) & 0xff;
  out[pos + 4] = len & 0xff;
  return pos + 5;
}

function checkCanonicalDer(
  buf: Uint8Array,
  offset: number,
  end: number,
  depth: number,
): Result<{ canonical: boolean; nextOffset: number }, string> {
  if (depth > MAX_BER_DEPTH) {
    return err("cms: ASN.1 nesting depth exceeded");
  }
  const hdrRes = parseBerHeader(buf, offset, end);
  if (!hdrRes.ok) return hdrRes;
  const h = hdrRes.value;
  if (h.indefinite || !h.canonical) {
    return ok({ canonical: false, nextOffset: offset });
  }
  const elemEnd = h.contentStart + h.length;
  if (!h.constructed) {
    return ok({ canonical: true, nextOffset: elemEnd });
  }
  let cur = h.contentStart;
  while (cur < elemEnd) {
    const childRes = checkCanonicalDer(buf, cur, elemEnd, depth + 1);
    if (!childRes.ok) return childRes;
    if (!childRes.value.canonical) {
      return ok({ canonical: false, nextOffset: offset });
    }
    cur = childRes.value.nextOffset;
  }
  return ok({ canonical: true, nextOffset: elemEnd });
}

function measureBer(
  buf: Uint8Array,
  offset: number,
  end: number,
  depth: number,
  sizes: number[],
): Result<{ totalLen: number; nextOffset: number }, string> {
  if (depth > MAX_BER_DEPTH) {
    return err("cms: ASN.1 nesting depth exceeded");
  }
  const hdrRes = parseBerHeader(buf, offset, end);
  if (!hdrRes.ok) return hdrRes;
  const h = hdrRes.value;
  const tagLen = h.tagEnd - offset;

  if (h.indefinite) {
    const idx = sizes.length;
    sizes.push(0);
    let bodyLen = 0;
    let cur = h.contentStart;
    while (true) {
      if (end - cur < 2) {
        return err("cms: unterminated indefinite-length ASN.1 element");
      }
      if (buf[cur] === 0x00 && buf[cur + 1] === 0x00) {
        cur += 2;
        break;
      }
      const childRes = measureBer(buf, cur, end, depth + 1, sizes);
      if (!childRes.ok) return childRes;
      bodyLen += childRes.value.totalLen;
      cur = childRes.value.nextOffset;
    }
    sizes[idx] = bodyLen;
    return ok({ totalLen: tagLen + derLenSize(bodyLen) + bodyLen, nextOffset: cur });
  }

  const elemEnd = h.contentStart + h.length;
  if (!h.constructed) {
    return ok({ totalLen: tagLen + derLenSize(h.length) + h.length, nextOffset: elemEnd });
  }

  const idx = sizes.length;
  sizes.push(0);
  let bodyLen = 0;
  let cur = h.contentStart;
  while (cur < elemEnd) {
    const childRes = measureBer(buf, cur, elemEnd, depth + 1, sizes);
    if (!childRes.ok) return childRes;
    bodyLen += childRes.value.totalLen;
    cur = childRes.value.nextOffset;
  }
  sizes[idx] = bodyLen;
  return ok({ totalLen: tagLen + derLenSize(bodyLen) + bodyLen, nextOffset: elemEnd });
}

function writeBer(
  buf: Uint8Array,
  offset: number,
  end: number,
  sizes: readonly number[],
  state: { sizeIdx: number; outPos: number },
  out: Uint8Array,
): number {
  const hdr = parseBerHeader(buf, offset, end);
  if (!hdr.ok) return end;
  const h = hdr.value;
  const tagBytes = buf.subarray(offset, h.tagEnd);
  out.set(tagBytes, state.outPos);
  state.outPos += tagBytes.byteLength;

  if (h.indefinite) {
    const bodyLen = sizes[state.sizeIdx++]!;
    state.outPos = writeDerLen(out, state.outPos, bodyLen);
    let cur = h.contentStart;
    while (true) {
      if (buf[cur] === 0x00 && buf[cur + 1] === 0x00) {
        return cur + 2;
      }
      cur = writeBer(buf, cur, end, sizes, state, out);
    }
  }

  const elemEnd = h.contentStart + h.length;
  if (!h.constructed) {
    state.outPos = writeDerLen(out, state.outPos, h.length);
    out.set(buf.subarray(h.contentStart, elemEnd), state.outPos);
    state.outPos += h.length;
    return elemEnd;
  }

  const bodyLen = sizes[state.sizeIdx++]!;
  state.outPos = writeDerLen(out, state.outPos, bodyLen);
  let cur = h.contentStart;
  while (cur < elemEnd) {
    cur = writeBer(buf, cur, elemEnd, sizes, state, out);
  }
  return elemEnd;
}

/**
 * Converts BER-encoded ASN.1 (including indefinite-length streaming CMS envelopes)
 * into definite-length canonical DER. Already-canonical DER passes through without copying.
 */
export function berToDer(input: Uint8Array): Result<Uint8Array, string> {
  const checkRes = checkCanonicalDer(input, 0, input.byteLength, 0);
  if (!checkRes.ok) return checkRes;
  if (checkRes.value.canonical) {
    if (checkRes.value.nextOffset !== input.byteLength) {
      return err(
        `cms: trailing bytes after ASN.1 structure (${input.byteLength - checkRes.value.nextOffset} bytes)`,
      );
    }
    return ok(input);
  }

  const sizes: number[] = [];
  const measureRes = measureBer(input, 0, input.byteLength, 0, sizes);
  if (!measureRes.ok) return measureRes;
  if (measureRes.value.nextOffset !== input.byteLength) {
    return err(
      `cms: trailing bytes after ASN.1 structure (${input.byteLength - measureRes.value.nextOffset} bytes)`,
    );
  }
  const out = new Uint8Array(measureRes.value.totalLen);
  const state = { sizeIdx: 0, outPos: 0 };
  writeBer(input, 0, input.byteLength, sizes, state, out);
  return ok(out);
}

export interface DerElement {
  readonly tagClass: number;
  readonly constructed: boolean;
  readonly tagNumber: number;
  readonly fullBytes: Uint8Array;
  readonly valueBytes: Uint8Array;
  readonly nextOffset: number;
}

export function parseDerElement(
  buf: Uint8Array,
  offset = 0,
): Result<DerElement, string> {
  if (offset >= buf.byteLength || buf.byteLength - offset < 2) {
    return err("truncated DER element");
  }
  const first = buf[offset]!;
  const tagClass = (first >>> 6) & 0x03;
  const constructed = (first & 0x20) !== 0;
  let tagNumber = first & 0x1f;
  let pos = offset + 1;
  if (tagNumber === 0x1f) {
    tagNumber = 0;
    let count = 0;
    while (true) {
      if (pos >= buf.byteLength || count > 4) {
        return err("malformed DER high tag");
      }
      const b = buf[pos++]!;
      tagNumber = (tagNumber << 7) | (b & 0x7f);
      count++;
      if ((b & 0x80) === 0) break;
    }
  }
  if (pos >= buf.byteLength) {
    return err("truncated DER length");
  }
  const lenByte = buf[pos++]!;
  let length = 0;
  if ((lenByte & 0x80) === 0) {
    length = lenByte;
  } else {
    const nBytes = lenByte & 0x7f;
    if (nBytes === 0 || nBytes > 4 || pos + nBytes > buf.byteLength) {
      return err("invalid DER length");
    }
    if (nBytes === 4 && (buf[pos]! & 0x80) !== 0) {
      return err("DER length overflow");
    }
    for (let i = 0; i < nBytes; i++) {
      length = (length << 8) | buf[pos + i]!;
    }
    pos += nBytes;
  }
  const end = pos + length;
  if (end > buf.byteLength) {
    return err("DER element exceeds bounds");
  }
  return ok({
    tagClass,
    constructed,
    tagNumber,
    fullBytes: buf.subarray(offset, end),
    valueBytes: buf.subarray(pos, end),
    nextOffset: end,
  });
}

export function parseDerSingle(buf: Uint8Array): Result<DerElement, string> {
  const res = parseDerElement(buf, 0);
  if (!res.ok) return res;
  if (res.value.nextOffset !== buf.byteLength) {
    return err("trailing bytes after DER element");
  }
  return res;
}

export function parseDerChildren(buf: Uint8Array): Result<DerElement[], string> {
  const out: DerElement[] = [];
  let pos = 0;
  while (pos < buf.byteLength) {
    const res = parseDerElement(buf, pos);
    if (!res.ok) return res;
    out.push(res.value);
    pos = res.value.nextOffset;
  }
  return ok(out);
}

export function decodeOid(valueBytes: Uint8Array): Result<string, string> {
  if (valueBytes.byteLength === 0) {
    return err("empty OID");
  }
  const first = valueBytes[0]!;
  const arcs: number[] = [];
  if (first < 40) {
    arcs.push(0, first);
  } else if (first < 80) {
    arcs.push(1, first - 40);
  } else {
    arcs.push(2, first - 80);
  }
  let pos = 1;
  while (pos < valueBytes.byteLength) {
    let val = 0n;
    if (valueBytes[pos] === 0x80) {
      return err("non-minimal OID arc");
    }
    let terminated = false;
    while (pos < valueBytes.byteLength) {
      const b = valueBytes[pos++]!;
      val = (val << 7n) | BigInt(b & 0x7f);
      if ((b & 0x80) === 0) {
        terminated = true;
        break;
      }
    }
    if (!terminated) {
      return err("truncated OID arc");
    }
    arcs.push(Number(val));
  }
  return ok(arcs.join("."));
}

export function decodeIntegerBigInt(valueBytes: Uint8Array): Result<bigint, string> {
  if (valueBytes.byteLength === 0) {
    return err("empty INTEGER");
  }
  const negative = (valueBytes[0]! & 0x80) !== 0;
  let val = 0n;
  for (let i = 0; i < valueBytes.byteLength; i++) {
    val = (val << 8n) | BigInt(valueBytes[i]!);
  }
  if (negative) {
    const mod = 1n << BigInt(valueBytes.byteLength * 8);
    val -= mod;
  }
  return ok(val);
}

export function decodeAsn1Time(elem: DerElement): Result<Date, string> {
  if (elem.tagClass !== ASN1_CLASS_UNIVERSAL) {
    return err("not a universal time tag");
  }
  const str = Buffer.from(elem.valueBytes).toString("ascii");
  if (elem.tagNumber === TAG_UTC_TIME) {
    const m = /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?Z$/.exec(str);
    if (!m) return err(`invalid UTCTime "${str}"`);
    const yy = Number(m[1]);
    const year = yy >= 50 ? 1900 + yy : 2000 + yy;
    const ms = Date.UTC(
      year,
      Number(m[2]) - 1,
      Number(m[3]),
      Number(m[4]),
      Number(m[5]),
      m[6] ? Number(m[6]) : 0,
    );
    return ok(new Date(ms));
  }
  if (elem.tagNumber === TAG_GENERALIZED_TIME) {
    const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.(\d+))?Z$/.exec(str);
    if (!m) return err(`invalid GeneralizedTime "${str}"`);
    const fracMs = m[7] ? Number(m[7].slice(0, 3).padEnd(3, "0")) : 0;
    const ms =
      utcMillis(
        Number(m[1]),
        Number(m[2]) - 1,
        Number(m[3]),
        Number(m[4]),
        Number(m[5]),
        Number(m[6]),
      ) + fracMs;
    return ok(new Date(ms));
  }
  return err(`unexpected time tag ${elem.tagNumber}`);
}

export function decodeBitString(
  valueBytes: Uint8Array,
): Result<{ unusedBits: number; bytes: Uint8Array }, string> {
  if (valueBytes.byteLength === 0) return err("empty BIT STRING");
  const unusedBits = valueBytes[0]!;
  if (unusedBits > 7) return err("invalid BIT STRING unused bits");
  return ok({ unusedBits, bytes: valueBytes.subarray(1) });
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export const KEY_USAGE_DIGITAL_SIGNATURE = 1 << 0;
export const KEY_USAGE_CONTENT_COMMITMENT = 1 << 1;
export const KEY_USAGE_KEY_ENCIPHERMENT = 1 << 2;
export const KEY_USAGE_DATA_ENCIPHERMENT = 1 << 3;
export const KEY_USAGE_KEY_AGREEMENT = 1 << 4;
export const KEY_USAGE_KEY_CERT_SIGN = 1 << 5;
export const KEY_USAGE_CRL_SIGN = 1 << 6;

const OID_EXT_SUBJECT_KEY_ID = "2.5.29.14";
const OID_EXT_KEY_USAGE = "2.5.29.15";
const OID_EXT_BASIC_CONSTRAINTS = "2.5.29.19";
const OID_EXT_SUBJECT_ALT_NAME = "2.5.29.17";
const OID_EXT_NAME_CONSTRAINTS = "2.5.29.30";

// The critical extensions a chain may carry. Any other critical extension says something
// this verifier does not understand, so a certificate with one is refused (RFC 5280, 4.2).
const UNDERSTOOD_EXTENSIONS: ReadonlySet<string> = new Set([
  OID_EXT_KEY_USAGE,
  OID_EXT_SUBJECT_ALT_NAME,
  OID_EXT_BASIC_CONSTRAINTS,
  OID_EXT_NAME_CONSTRAINTS,
  "2.5.29.31", // cRLDistributionPoints
  "2.5.29.32", // certificatePolicies
  "2.5.29.33", // policyMappings
  "2.5.29.35", // authorityKeyIdentifier
  "2.5.29.36", // policyConstraints
  "2.5.29.37", // extKeyUsage
  "2.5.29.54", // inhibitAnyPolicy
]);

const OID_RSASSA_PSS_SIG = "1.2.840.113549.1.1.10";

// The algorithms a certificate in a chain may be signed with: no MD5 and no SHA-1.
const CERT_SIGNATURE_OIDS: ReadonlySet<string> = new Set([
  "1.2.840.113549.1.1.11", // sha256WithRSAEncryption
  "1.2.840.113549.1.1.12",
  "1.2.840.113549.1.1.13",
  "1.2.840.10045.4.3.2", // ecdsa-with-SHA256
  "1.2.840.10045.4.3.3",
  "1.2.840.10045.4.3.4",
  "1.3.101.112", // Ed25519
  "2.16.840.1.101.3.4.3.17", // ML-DSA
  "2.16.840.1.101.3.4.3.18",
  "2.16.840.1.101.3.4.3.19",
]);

const PSS_HASH_OIDS: ReadonlySet<string> = new Set([
  "2.16.840.1.101.3.4.2.1", // SHA-256
  "2.16.840.1.101.3.4.2.2",
  "2.16.840.1.101.3.4.2.3",
]);

function isStrongCertSignature(algorithm: DerElement): boolean {
  const parts = parseDerChildren(algorithm.valueBytes);
  if (!parts.ok || parts.value.length === 0) return false;
  const oid = decodeOid(parts.value[0]!.valueBytes);
  if (!oid.ok) return false;
  if (oid.value !== OID_RSASSA_PSS_SIG) return CERT_SIGNATURE_OIDS.has(oid.value);
  // RSA-PSS names its hash in [0]; without it the hash is SHA-1.
  const params = parts.value[1];
  if (params === undefined) return false;
  const fields = parseDerChildren(params.valueBytes);
  if (!fields.ok) return false;
  const hashField = fields.value.find((f) => f.tagClass === ASN1_CLASS_CONTEXT && f.tagNumber === 0);
  if (hashField === undefined) return false;
  const hashAlg = parseDerSingle(hashField.valueBytes);
  if (!hashAlg.ok) return false;
  const hashParts = parseDerChildren(hashAlg.value.valueBytes);
  if (!hashParts.ok || hashParts.value.length === 0) return false;
  const hashOid = decodeOid(hashParts.value[0]!.valueBytes);
  return hashOid.ok && PSS_HASH_OIDS.has(hashOid.value);
}

export interface ParsedCertificate {
  readonly x509: X509Certificate;
  readonly raw: Uint8Array;
  readonly sha256Hex: string;
  readonly serialNumber: bigint;
  readonly rawIssuer: Uint8Array;
  readonly rawSubject: Uint8Array;
  readonly subject: string;
  readonly issuer: string;
  readonly notBefore: Date;
  readonly notAfter: Date;
  readonly subjectKeyId: Uint8Array | null;
  readonly keyUsage: number | null;
  readonly isCa: boolean;
  readonly maxPathLen: number | null;
  /** True when this certificate may sign other certificates as a trust anchor. */
  readonly mayBeAnchor: boolean;
  /** False when the certificate is signed with MD5, SHA-1 or an algorithm nobody checks. */
  readonly strongSignature: boolean;
  /** True when a critical extension is present that this verifier does not understand. */
  readonly hasUnknownCriticalExtension: boolean;
  /** The limits this certificate puts on the names of those below it. */
  readonly nameConstraints: NameConstraints | null;
  readonly subjectNames: SubjectNames | null;
}

/**
 * Parses an X.509 DER certificate into a `ParsedCertificate` with both `node:crypto`
 * `X509Certificate` and exact DER fields needed for RFC 5652 CMS verification.
 */
export function parseX509CertDer(der: Uint8Array): Result<ParsedCertificate, string> {
  let x509: X509Certificate;
  try {
    x509 = new X509Certificate(der);
  } catch (e) {
    return err(`parse X.509 certificate: ${e instanceof Error ? e.message : String(e)}`);
  }
  const raw = new Uint8Array(x509.raw.buffer, x509.raw.byteOffset, x509.raw.byteLength);
  const certElemRes = parseDerSingle(raw);
  if (!certElemRes.ok) return err(`parse X.509 DER: ${certElemRes.error}`);
  const certChildrenRes = parseDerChildren(certElemRes.value.valueBytes);
  if (!certChildrenRes.ok || certChildrenRes.value.length < 3) {
    return err("malformed X.509 Certificate SEQUENCE");
  }
  const tbsElem = certChildrenRes.value[0]!;
  const tbsChildrenRes = parseDerChildren(tbsElem.valueBytes);
  if (!tbsChildrenRes.ok) return err(`parse TBSCertificate: ${tbsChildrenRes.error}`);
  const tbs = tbsChildrenRes.value;

  let idx = 0;
  let version = 1;
  // Optional version [0] EXPLICIT
  if (
    idx < tbs.length &&
    tbs[idx]!.tagClass === ASN1_CLASS_CONTEXT &&
    tbs[idx]!.tagNumber === 0
  ) {
    const versionElem = parseDerSingle(tbs[idx]!.valueBytes);
    const value = versionElem.ok ? decodeIntegerBigInt(versionElem.value.valueBytes) : versionElem;
    if (!value.ok) return err("malformed X.509 version");
    version = Number(value.value) + 1;
    idx++;
  }
  // serialNumber, signature, issuer, validity, subject, subjectPublicKeyInfo
  if (idx + 5 >= tbs.length) {
    return err("truncated TBSCertificate");
  }
  // RFC 5280, 4.1.1.2: the algorithm is named twice, and only the inner name is signed.
  if (!Buffer.from(tbs[idx + 1]!.fullBytes).equals(certChildrenRes.value[1]!.fullBytes)) {
    return err("certificate names two different signature algorithms");
  }
  const serialRes = decodeIntegerBigInt(tbs[idx]!.valueBytes);
  if (!serialRes.ok) return err(`parse cert serial: ${serialRes.error}`);
  const serialNumber = serialRes.value;
  // idx + 1 is signature AlgorithmIdentifier
  const rawIssuer = tbs[idx + 2]!.fullBytes;
  const validityElem = tbs[idx + 3]!;
  const rawSubject = tbs[idx + 4]!.fullBytes;

  const valChildrenRes = parseDerChildren(validityElem.valueBytes);
  if (!valChildrenRes.ok || valChildrenRes.value.length < 2) {
    return err("malformed X.509 Validity");
  }
  const nbRes = decodeAsn1Time(valChildrenRes.value[0]!);
  const naRes = decodeAsn1Time(valChildrenRes.value[1]!);
  if (!nbRes.ok || !naRes.ok) {
    return err("malformed X.509 Validity timestamps");
  }

  let subjectKeyId: Uint8Array | null = null;
  let keyUsage: number | null = null;
  let isCa = false;
  let maxPathLen: number | null = null;
  let hasBasicConstraints = false;
  let hasUnknownCriticalExtension = false;
  let nameConstraints: NameConstraints | null = null;
  let subjectNames: SubjectNames | null = null;
  const seenExtensions = new Set<string>();

  // Look for [3] EXPLICIT Extensions
  for (let i = idx + 6; i < tbs.length; i++) {
    const field = tbs[i]!;
    if (field.tagClass === ASN1_CLASS_CONTEXT && field.tagNumber === 3 && field.constructed) {
      const extSeqRes = parseDerSingle(field.valueBytes);
      if (!extSeqRes.ok) continue;
      const extsRes = parseDerChildren(extSeqRes.value.valueBytes);
      if (!extsRes.ok) continue;
      for (const ext of extsRes.value) {
        const partsRes = parseDerChildren(ext.valueBytes);
        if (!partsRes.ok || partsRes.value.length < 2) continue;
        const oidRes = decodeOid(partsRes.value[0]!.valueBytes);
        if (!oidRes.ok) continue;
        const oid = oidRes.value;
        if (seenExtensions.has(oid)) return err(`X.509 certificate has extension ${oid} twice`);
        seenExtensions.add(oid);
        const criticalElem = partsRes.value[1]!;
        const critical =
          partsRes.value.length > 2 &&
          criticalElem.tagClass === ASN1_CLASS_UNIVERSAL &&
          criticalElem.tagNumber === TAG_BOOLEAN &&
          criticalElem.valueBytes.byteLength > 0 &&
          criticalElem.valueBytes[0] !== 0;
        if (critical && !UNDERSTOOD_EXTENSIONS.has(oid)) hasUnknownCriticalExtension = true;
        // extnValue is the last element (OCTET STRING)
        const valOctet = partsRes.value[partsRes.value.length - 1]!;
        if (
          valOctet.tagClass !== ASN1_CLASS_UNIVERSAL ||
          valOctet.tagNumber !== TAG_OCTET_STRING
        ) {
          continue;
        }
        if (oid === OID_EXT_NAME_CONSTRAINTS) {
          const parsed = parseNameConstraints(valOctet.valueBytes);
          if (!parsed.ok) return parsed;
          nameConstraints = parsed.value.constraints;
          if (critical && !parsed.value.evaluated) hasUnknownCriticalExtension = true;
        } else if (oid === OID_EXT_SUBJECT_ALT_NAME) {
          const parsed = parseSubjectNames(valOctet.valueBytes);
          if (!parsed.ok) return parsed;
          subjectNames = parsed.value.names;
          if (critical && !parsed.value.evaluated) hasUnknownCriticalExtension = true;
        } else if (oid === OID_EXT_SUBJECT_KEY_ID) {
          const skiRes = parseDerSingle(valOctet.valueBytes);
          if (
            skiRes.ok &&
            skiRes.value.tagClass === ASN1_CLASS_UNIVERSAL &&
            skiRes.value.tagNumber === TAG_OCTET_STRING
          ) {
            subjectKeyId = skiRes.value.valueBytes;
          }
        } else if (oid === OID_EXT_KEY_USAGE) {
          const kuElem = parseDerSingle(valOctet.valueBytes);
          if (
            kuElem.ok &&
            kuElem.value.tagClass === ASN1_CLASS_UNIVERSAL &&
            kuElem.value.tagNumber === TAG_BIT_STRING
          ) {
            const bs = decodeBitString(kuElem.value.valueBytes);
            if (bs.ok && bs.value.bytes.byteLength >= 1) {
              const b0 = bs.value.bytes[0]!;
              let mask = 0;
              for (let bit = 0; bit < 8; bit++) {
                if ((b0 & (0x80 >>> bit)) !== 0) {
                  mask |= 1 << bit;
                }
              }
              keyUsage = mask;
            }
          }
        } else if (oid === OID_EXT_BASIC_CONSTRAINTS) {
          hasBasicConstraints = true;
          const bcElem = parseDerSingle(valOctet.valueBytes);
          if (bcElem.ok) {
            const bcChildren = parseDerChildren(bcElem.value.valueBytes);
            if (bcChildren.ok) {
              for (const child of bcChildren.value) {
                if (child.tagClass === ASN1_CLASS_UNIVERSAL && child.tagNumber === TAG_BOOLEAN) {
                  isCa = child.valueBytes.byteLength > 0 && child.valueBytes[0] !== 0;
                } else if (
                  child.tagClass === ASN1_CLASS_UNIVERSAL &&
                  child.tagNumber === TAG_INTEGER
                ) {
                  const mpl = decodeIntegerBigInt(child.valueBytes);
                  if (mpl.ok) maxPathLen = Number(mpl.value);
                }
              }
            }
          }
        }
      }
    }
  }

  const sha256Hex = createHash("sha256").update(raw).digest("hex");
  return ok({
    x509,
    raw,
    sha256Hex,
    serialNumber,
    rawIssuer,
    rawSubject,
    subject: x509.subject,
    issuer: x509.issuer,
    notBefore: nbRes.value,
    notAfter: naRes.value,
    subjectKeyId,
    keyUsage,
    isCa,
    maxPathLen,
    // Version 1 certificates have no extensions to say it with: old internal CAs are such.
    mayBeAnchor: hasBasicConstraints ? isCa : version !== 3,
    strongSignature: isStrongCertSignature(certChildrenRes.value[1]!),
    hasUnknownCriticalExtension,
    nameConstraints,
    subjectNames,
  });
}
