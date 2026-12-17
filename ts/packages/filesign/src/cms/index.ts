import {
  constants as cryptoConstants,
  createHash,
  createVerify,
  timingSafeEqual,
  verify as cryptoVerify,
  type Hash,
  type KeyObject,
  type Verify,
} from "node:crypto";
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
import { decodeBase64Strict } from "../base64url.ts";
import { iterateByteInput } from "../sign.ts";
import type { ByteInput } from "../types.ts";
import {
  ASN1_CLASS_CONTEXT,
  ASN1_CLASS_UNIVERSAL,
  KEY_USAGE_CONTENT_COMMITMENT,
  KEY_USAGE_DIGITAL_SIGNATURE,
  KEY_USAGE_KEY_CERT_SIGN,
  TAG_INTEGER,
  TAG_OCTET_STRING,
  TAG_OID,
  TAG_SEQUENCE,
  TAG_SET,
  berToDer,
  bytesEqual,
  decodeAsn1Time,
  decodeIntegerBigInt,
  decodeOid,
  parseDerChildren,
  parseDerSingle,
  parseX509CertDer,
  type DerElement,
  type ParsedCertificate,
} from "./asn1.ts";
import { NameChecker, type SubjectNames } from "./name-constraints.ts";

export { berToDer, parseX509CertDer, type ParsedCertificate };

export const MAX_DETACHED_BYTES = 512 * 1024;
export const DEFAULT_MAX_ATTACHED_BYTES = 64 * 1024 * 1024;
const MIN_RSA_BITS = 2048;

const OID_SIGNED_DATA = "1.2.840.113549.1.7.2";
const OID_CONTENT_TYPE = "1.2.840.113549.1.9.3";
const OID_MESSAGE_DIGEST = "1.2.840.113549.1.9.4";
const OID_SIGNING_TIME = "1.2.840.113549.1.9.5";
const OID_SHA1 = "1.3.14.3.2.26";
const OID_SHA256 = "2.16.840.1.101.3.4.2.1";
const OID_SHA384 = "2.16.840.1.101.3.4.2.2";
const OID_SHA512 = "2.16.840.1.101.3.4.2.3";
const OID_RSA_ENCRYPTION = "1.2.840.113549.1.1.1";
const OID_SHA1_WITH_RSA = "1.2.840.113549.1.1.5";
const OID_MGF1 = "1.2.840.113549.1.1.8";
const OID_RSASSA_PSS = "1.2.840.113549.1.1.10";
const OID_SHA256_WITH_RSA = "1.2.840.113549.1.1.11";
const OID_SHA384_WITH_RSA = "1.2.840.113549.1.1.12";
const OID_SHA512_WITH_RSA = "1.2.840.113549.1.1.13";
const OID_EC_PUBLIC_KEY = "1.2.840.10045.2.1";
const OID_ECDSA_WITH_SHA1 = "1.2.840.10045.4.1";
const OID_ECDSA_WITH_SHA256 = "1.2.840.10045.4.3.2";
const OID_ECDSA_WITH_SHA384 = "1.2.840.10045.4.3.3";
const OID_ECDSA_WITH_SHA512 = "1.2.840.10045.4.3.4";

const ALLOWED_EC_CURVES = new Set(["prime256v1", "secp384r1", "secp521r1"]);

export const CmsReason = {
  MALFORMED: "malformed",
  ENVELOPE_TOO_LARGE: "envelope_too_large",
  NO_TRUST_ANCHOR: "no_trust_anchor",
  UNTRUSTED_SIGNER: "untrusted_signer",
  CERT_EXPIRED: "cert_expired",
  UNSUPPORTED_ALG: "unsupported_alg",
  DIGEST_MISMATCH: "digest_mismatch",
  INVALID_SIGNATURE: "invalid_signature",
  MISSING_CONTENT: "missing_content",
  UNEXPECTED_CONTENT: "unexpected_content",
  SIGNER_NOT_FOUND: "signer_not_found",
  PIN_MISMATCH: "pin_mismatch",
} as const;

export type CmsReason = (typeof CmsReason)[keyof typeof CmsReason];

export interface CmsVerificationError {
  readonly reason: CmsReason;
  readonly detail: string;
  readonly message: string;
}

function cmsRefuse(reason: CmsReason, detail: string): CmsVerificationError {
  return {
    reason,
    detail,
    message: detail.length > 0 ? `cms: ${reason}: ${detail}` : `cms: ${reason}`,
  };
}

export interface CmsVerifyOptions {
  /** Trusted pinned leaf certificates (e.g., SAP STRUST self-signed PSE certs). */
  readonly pinnedCerts?: readonly ParsedCertificate[];
  /** Explicit partner CA root certificates (OS system roots are NEVER used). */
  readonly roots?: readonly ParsedCertificate[];
  /** Optional additional intermediate CA certificates. */
  readonly intermediates?: readonly ParsedCertificate[];
  /** Optional lowercase hex SHA-256 leaf certificate fingerprints. */
  readonly allowedCertSha256?: readonly string[];
  /** Explicit verification timestamp (defaults to clock.now() or signingTime when useSigningTime is true). */
  readonly verifyTime?: Instant | Date | string;
  /** Fall back to authenticated signingTime when verifyTime is omitted. */
  readonly useSigningTime?: boolean;
  /** Allow legacy SHA-1 digests (off by default). */
  readonly allowLegacySha1?: boolean;
  /** Override max attached .p7m bytes (default 64 MiB). */
  readonly maxAttachedBytes?: number;
  readonly clock?: Clock;
}

export interface CmsVerified {
  readonly signer: ParsedCertificate;
  readonly certSha256: string;
  readonly digestAlg: string;
  readonly signatureAlg: string;
  readonly signingTime: Date | null;
  readonly contentTypeOid: string;
  readonly attached: boolean;
}

export interface CmsAttachedResult {
  readonly verified: CmsVerified;
  readonly payload: Uint8Array;
}

/**
 * Parses one or more PEM-encoded X.509 certificates.
 */
export function parseCertificatesPem(
  pemInput: Uint8Array | string,
): Result<ParsedCertificate[], CmsVerificationError> {
  const text = typeof pemInput === "string" ? pemInput : Buffer.from(pemInput).toString("utf8");
  const certs: ParsedCertificate[] = [];
  const re = /-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const b64 = match[1] ?? "";
    const derRes = decodeBase64Strict(b64);
    if (!derRes.ok) {
      return err(cmsRefuse(CmsReason.MALFORMED, `invalid certificate PEM: ${derRes.error}`));
    }
    const certRes = parseX509CertDer(derRes.value);
    if (!certRes.ok) {
      return err(cmsRefuse(CmsReason.MALFORMED, certRes.error));
    }
    certs.push(certRes.value);
  }
  if (certs.length === 0) {
    return err(cmsRefuse(CmsReason.MALFORMED, "no CERTIFICATE PEM block found"));
  }
  return ok(certs);
}

interface AlgId {
  readonly oid: string;
  readonly params: DerElement | null;
}

interface SignerInfo {
  readonly version: number;
  readonly sid: DerElement;
  readonly digestAlg: AlgId;
  readonly signedAttrs: DerElement | null;
  readonly signatureAlg: AlgId;
  readonly signature: Uint8Array;
}

interface ParsedSignedData {
  readonly eContentType: string;
  readonly eContent: DerElement | null;
  readonly certificatesElem: DerElement | null;
  readonly signerInfos: readonly SignerInfo[];
}

function parseAlgId(elem: DerElement): Result<AlgId, CmsVerificationError> {
  if (elem.tagClass !== ASN1_CLASS_UNIVERSAL || elem.tagNumber !== TAG_SEQUENCE) {
    return err(cmsRefuse(CmsReason.MALFORMED, "AlgorithmIdentifier is not SEQUENCE"));
  }
  const childrenRes = parseDerChildren(elem.valueBytes);
  if (!childrenRes.ok || childrenRes.value.length === 0) {
    return err(cmsRefuse(CmsReason.MALFORMED, "empty AlgorithmIdentifier"));
  }
  const oidElem = childrenRes.value[0]!;
  if (oidElem.tagClass !== ASN1_CLASS_UNIVERSAL || oidElem.tagNumber !== TAG_OID) {
    return err(cmsRefuse(CmsReason.MALFORMED, "AlgorithmIdentifier missing OID"));
  }
  const oidRes = decodeOid(oidElem.valueBytes);
  if (!oidRes.ok) return err(cmsRefuse(CmsReason.MALFORMED, oidRes.error));
  const params = childrenRes.value.length > 1 ? childrenRes.value[1]! : null;
  return ok({ oid: oidRes.value, params });
}

/** @internal exported for unit tests */
export function decodeEnvelopeBytes(
  input: Uint8Array | string,
): Result<Uint8Array, CmsVerificationError> {
  const raw = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  if (raw.byteLength === 0) {
    return err(cmsRefuse(CmsReason.MALFORMED, "empty CMS input"));
  }
  // 1. Raw DER / BER SEQUENCE (0x30): check BEFORE trimming so binary DER ending in
  // 0x09 / 0x0a / 0x0d / 0x20 is preserved verbatim.
  if (raw[0] === 0x30) {
    return ok(raw instanceof Uint8Array ? raw : new Uint8Array(raw));
  }
  const text = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("utf8").trim();
  if (text.length === 0) {
    return err(cmsRefuse(CmsReason.MALFORMED, "empty CMS input"));
  }
  // 2. PEM (-----BEGIN PKCS7----- or -----BEGIN CMS-----)
  if (text.startsWith("-----BEGIN ")) {
    const m = /-----BEGIN [^-]+-----([\s\S]*?)-----END [^-]+-----/.exec(text);
    if (!m) {
      return err(cmsRefuse(CmsReason.MALFORMED, "invalid PEM block"));
    }
    const decoded = decodeBase64Strict(m[1] ?? "");
    if (!decoded.ok || decoded.value.byteLength === 0) {
      return err(cmsRefuse(CmsReason.MALFORMED, "invalid PEM base64"));
    }
    return ok(decoded.value);
  }
  // 3. Bare Base64 DER (SAP ABAP SSF_KRN_SIGN)
  const decoded = decodeBase64Strict(text);
  if (!decoded.ok || decoded.value.byteLength === 0 || decoded.value[0] !== 0x30) {
    return err(
      cmsRefuse(CmsReason.MALFORMED, "CMS input is neither DER, PEM, nor Base64 DER"),
    );
  }
  return ok(decoded.value);
}

function decodeSignedData(
  input: Uint8Array | string,
): Result<ParsedSignedData, CmsVerificationError> {
  const rawRes = decodeEnvelopeBytes(input);
  if (!rawRes.ok) return rawRes;
  const derRes = berToDer(rawRes.value);
  if (!derRes.ok) return err(cmsRefuse(CmsReason.MALFORMED, derRes.error));

  const ciElemRes = parseDerSingle(derRes.value);
  if (
    !ciElemRes.ok ||
    ciElemRes.value.tagClass !== ASN1_CLASS_UNIVERSAL ||
    ciElemRes.value.tagNumber !== TAG_SEQUENCE
  ) {
    return err(cmsRefuse(CmsReason.MALFORMED, "parse ContentInfo: not a SEQUENCE"));
  }
  const ciPartsRes = parseDerChildren(ciElemRes.value.valueBytes);
  if (!ciPartsRes.ok || ciPartsRes.value.length < 2) {
    return err(cmsRefuse(CmsReason.MALFORMED, "parse ContentInfo: incomplete"));
  }
  const ctElem = ciPartsRes.value[0]!;
  if (ctElem.tagClass !== ASN1_CLASS_UNIVERSAL || ctElem.tagNumber !== TAG_OID) {
    return err(cmsRefuse(CmsReason.MALFORMED, "ContentInfo missing ContentType OID"));
  }
  const ctOidRes = decodeOid(ctElem.valueBytes);
  if (!ctOidRes.ok) return err(cmsRefuse(CmsReason.MALFORMED, ctOidRes.error));
  if (ctOidRes.value !== OID_SIGNED_DATA) {
    return err(
      cmsRefuse(
        CmsReason.MALFORMED,
        `unexpected ContentInfo OID ${ctOidRes.value} (want SignedData)`,
      ),
    );
  }
  const contentWrapper = ciPartsRes.value[1]!;
  if (
    contentWrapper.tagClass !== ASN1_CLASS_CONTEXT ||
    contentWrapper.tagNumber !== 0 ||
    !contentWrapper.constructed
  ) {
    return err(cmsRefuse(CmsReason.MALFORMED, "ContentInfo missing [0] EXPLICIT content"));
  }

  const sdElemRes = parseDerSingle(contentWrapper.valueBytes);
  if (
    !sdElemRes.ok ||
    sdElemRes.value.tagClass !== ASN1_CLASS_UNIVERSAL ||
    sdElemRes.value.tagNumber !== TAG_SEQUENCE
  ) {
    return err(cmsRefuse(CmsReason.MALFORMED, "parse SignedData: not a SEQUENCE"));
  }
  const sdPartsRes = parseDerChildren(sdElemRes.value.valueBytes);
  if (!sdPartsRes.ok || sdPartsRes.value.length < 4) {
    return err(cmsRefuse(CmsReason.MALFORMED, "parse SignedData: incomplete"));
  }
  const sdParts = sdPartsRes.value;

  // [0]=version, [1]=digestAlgorithms, [2]=encapContentInfo, optional [0] certs, optional [1] crls, last=signerInfos
  const eciElem = sdParts[2]!;
  if (eciElem.tagClass !== ASN1_CLASS_UNIVERSAL || eciElem.tagNumber !== TAG_SEQUENCE) {
    return err(cmsRefuse(CmsReason.MALFORMED, "encapContentInfo is not SEQUENCE"));
  }
  const eciPartsRes = parseDerChildren(eciElem.valueBytes);
  if (!eciPartsRes.ok || eciPartsRes.value.length === 0) {
    return err(cmsRefuse(CmsReason.MALFORMED, "empty encapContentInfo"));
  }
  const eContentTypeOidRes = decodeOid(eciPartsRes.value[0]!.valueBytes);
  if (!eContentTypeOidRes.ok) {
    return err(cmsRefuse(CmsReason.MALFORMED, `eContentType: ${eContentTypeOidRes.error}`));
  }
  let eContent: DerElement | null = null;
  if (eciPartsRes.value.length > 1) {
    const ec = eciPartsRes.value[1]!;
    if (ec.tagClass === ASN1_CLASS_CONTEXT && ec.tagNumber === 0 && ec.constructed) {
      eContent = ec;
    } else {
      return err(cmsRefuse(CmsReason.MALFORMED, "invalid eContent tag"));
    }
  }

  let idx = 3;
  let certificatesElem: DerElement | null = null;
  if (
    idx < sdParts.length &&
    sdParts[idx]!.tagClass === ASN1_CLASS_CONTEXT &&
    sdParts[idx]!.tagNumber === 0
  ) {
    certificatesElem = sdParts[idx]!;
    idx++;
  }
  if (
    idx < sdParts.length &&
    sdParts[idx]!.tagClass === ASN1_CLASS_CONTEXT &&
    sdParts[idx]!.tagNumber === 1
  ) {
    idx++; // CRLs (optional)
  }
  if (idx >= sdParts.length) {
    return err(cmsRefuse(CmsReason.MALFORMED, "SignedData missing signerInfos"));
  }
  const signerInfosElem = sdParts[idx]!;
  if (signerInfosElem.tagClass !== ASN1_CLASS_UNIVERSAL || signerInfosElem.tagNumber !== TAG_SET) {
    return err(cmsRefuse(CmsReason.MALFORMED, "signerInfos is not SET"));
  }
  const siElemsRes = parseDerChildren(signerInfosElem.valueBytes);
  if (!siElemsRes.ok || siElemsRes.value.length === 0) {
    return err(cmsRefuse(CmsReason.MALFORMED, "SignedData has no SignerInfo"));
  }

  const signerInfos: SignerInfo[] = [];
  for (const siElem of siElemsRes.value) {
    if (siElem.tagClass !== ASN1_CLASS_UNIVERSAL || siElem.tagNumber !== TAG_SEQUENCE) {
      return err(cmsRefuse(CmsReason.MALFORMED, "SignerInfo is not SEQUENCE"));
    }
    const fRes = parseDerChildren(siElem.valueBytes);
    if (!fRes.ok || fRes.value.length < 5) {
      return err(cmsRefuse(CmsReason.MALFORMED, "incomplete SignerInfo"));
    }
    const fields = fRes.value;
    const verRes = decodeIntegerBigInt(fields[0]!.valueBytes);
    if (!verRes.ok) return err(cmsRefuse(CmsReason.MALFORMED, "invalid SignerInfo version"));
    const sid = fields[1]!;
    const digestAlgRes = parseAlgId(fields[2]!);
    if (!digestAlgRes.ok) return digestAlgRes;

    let fIdx = 3;
    let signedAttrs: DerElement | null = null;
    if (
      fIdx < fields.length &&
      fields[fIdx]!.tagClass === ASN1_CLASS_CONTEXT &&
      fields[fIdx]!.tagNumber === 0
    ) {
      signedAttrs = fields[fIdx]!;
      fIdx++;
    }
    if (fIdx + 1 >= fields.length) {
      return err(cmsRefuse(CmsReason.MALFORMED, "SignerInfo missing signatureAlgorithm/signature"));
    }
    const sigAlgRes = parseAlgId(fields[fIdx]!);
    if (!sigAlgRes.ok) return sigAlgRes;
    const sigElem = fields[fIdx + 1]!;
    if (sigElem.tagClass !== ASN1_CLASS_UNIVERSAL || sigElem.tagNumber !== TAG_OCTET_STRING) {
      return err(cmsRefuse(CmsReason.MALFORMED, "SignerInfo signature is not OCTET STRING"));
    }
    signerInfos.push({
      version: Number(verRes.value),
      sid,
      digestAlg: digestAlgRes.value,
      signedAttrs,
      signatureAlg: sigAlgRes.value,
      signature: sigElem.valueBytes,
    });
  }

  return ok({
    eContentType: eContentTypeOidRes.value,
    eContent,
    certificatesElem,
    signerInfos,
  });
}

function extractOctetStringRecursive(elem: DerElement): Result<Uint8Array, CmsVerificationError> {
  if (elem.tagClass !== ASN1_CLASS_UNIVERSAL || elem.tagNumber !== TAG_OCTET_STRING) {
    return err(cmsRefuse(CmsReason.MALFORMED, "eContent is not an OCTET STRING"));
  }
  if (!elem.constructed) {
    return ok(elem.valueBytes);
  }
  const chunksRes = parseDerChildren(elem.valueBytes);
  if (!chunksRes.ok) {
    return err(
      cmsRefuse(CmsReason.MALFORMED, `parse constructed eContent chunk: ${chunksRes.error}`),
    );
  }
  const pieces: Uint8Array[] = [];
  let total = 0;
  for (const c of chunksRes.value) {
    const pieceRes = extractOctetStringRecursive(c);
    if (!pieceRes.ok) return pieceRes;
    pieces.push(pieceRes.value);
    total += pieceRes.value.byteLength;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of pieces) {
    out.set(p, off);
    off += p.byteLength;
  }
  return ok(out);
}

function extractEncapsulatedContent(
  eContent: DerElement | null,
): Result<Uint8Array, CmsVerificationError> {
  if (eContent === null || eContent.valueBytes.byteLength === 0) {
    return err(
      cmsRefuse(
        CmsReason.MISSING_CONTENT,
        "CMS envelope has no embedded content; use verifyDetached",
      ),
    );
  }
  const innerRes = parseDerSingle(eContent.valueBytes);
  if (!innerRes.ok) {
    return err(cmsRefuse(CmsReason.MALFORMED, `parse eContent: ${innerRes.error}`));
  }
  return extractOctetStringRecursive(innerRes.value);
}

function parseEmbeddedCerts(
  certsElem: DerElement | null,
): Result<ParsedCertificate[], CmsVerificationError> {
  if (certsElem === null || certsElem.valueBytes.byteLength === 0) {
    return ok([]);
  }
  const elemsRes = parseDerChildren(certsElem.valueBytes);
  if (!elemsRes.ok) {
    return err(cmsRefuse(CmsReason.MALFORMED, `parse embedded certificate bag: ${elemsRes.error}`));
  }
  const certs: ParsedCertificate[] = [];
  for (const elem of elemsRes.value) {
    if (elem.tagClass === ASN1_CLASS_UNIVERSAL && elem.tagNumber === TAG_SEQUENCE) {
      const cRes = parseX509CertDer(elem.fullBytes);
      if (!cRes.ok) {
        return err(cmsRefuse(CmsReason.MALFORMED, `parse embedded X.509 cert: ${cRes.error}`));
      }
      certs.push(cRes.value);
    }
  }
  return ok(certs);
}

interface DigestInfo {
  readonly nodeAlg: "sha1" | "sha256" | "sha384" | "sha512";
  readonly name: string;
}

function digestAlgFromOid(
  oid: string,
  allowSha1: boolean,
): Result<DigestInfo, CmsVerificationError> {
  if (oid === OID_SHA256) return ok({ nodeAlg: "sha256", name: "SHA-256" });
  if (oid === OID_SHA384) return ok({ nodeAlg: "sha384", name: "SHA-384" });
  if (oid === OID_SHA512) return ok({ nodeAlg: "sha512", name: "SHA-512" });
  if (oid === OID_SHA1) {
    if (!allowSha1) {
      return err(
        cmsRefuse(
          CmsReason.UNSUPPORTED_ALG,
          "SHA-1 digest refused by default (set allowLegacySha1 for legacy SAP ECC)",
        ),
      );
    }
    return ok({ nodeAlg: "sha1", name: "SHA-1" });
  }
  return err(cmsRefuse(CmsReason.UNSUPPORTED_ALG, `unsupported CMS digest OID ${oid}`));
}

/** @internal exported for unit tests */
export function matchSignerCert(
  sid: DerElement,
  candidates: readonly ParsedCertificate[],
): Result<ParsedCertificate, CmsVerificationError> {
  // Version 3: [0] IMPLICIT SubjectKeyIdentifier (OCTET STRING)
  if (sid.tagClass === ASN1_CLASS_CONTEXT && sid.tagNumber === 0) {
    for (const c of candidates) {
      if (c.subjectKeyId !== null && bytesEqual(c.subjectKeyId, sid.valueBytes)) {
        return ok(c);
      }
    }
    return err(
      cmsRefuse(CmsReason.SIGNER_NOT_FOUND, "no certificate matches SignerIdentifier SKI"),
    );
  }
  // Version 1: IssuerAndSerialNumber (SEQUENCE)
  const iasElemRes = parseDerSingle(sid.fullBytes);
  if (
    !iasElemRes.ok ||
    iasElemRes.value.tagClass !== ASN1_CLASS_UNIVERSAL ||
    iasElemRes.value.tagNumber !== TAG_SEQUENCE
  ) {
    return err(cmsRefuse(CmsReason.MALFORMED, "parse IssuerAndSerialNumber: invalid SEQUENCE"));
  }
  const partsRes = parseDerChildren(iasElemRes.value.valueBytes);
  if (!partsRes.ok || partsRes.value.length !== 2) {
    return err(cmsRefuse(CmsReason.MALFORMED, "parse IssuerAndSerialNumber: expected 2 fields"));
  }
  const issuerElem = partsRes.value[0]!;
  const serialElem = partsRes.value[1]!;
  if (serialElem.tagClass !== ASN1_CLASS_UNIVERSAL || serialElem.tagNumber !== TAG_INTEGER) {
    return err(cmsRefuse(CmsReason.MALFORMED, "IssuerAndSerialNumber missing serial number"));
  }
  const serialRes = decodeIntegerBigInt(serialElem.valueBytes);
  if (!serialRes.ok) {
    return err(cmsRefuse(CmsReason.MALFORMED, "IssuerAndSerialNumber invalid serial number"));
  }
  const serial = serialRes.value;
  for (const c of candidates) {
    if (c.serialNumber === serial && bytesEqual(c.rawIssuer, issuerElem.fullBytes)) {
      return ok(c);
    }
  }
  return err(
    cmsRefuse(
      CmsReason.SIGNER_NOT_FOUND,
      "no certificate matches SignerIdentifier IssuerAndSerialNumber",
    ),
  );
}

function verifySignedAttrs(
  signedAttrs: DerElement,
  expectedContentType: string,
  payloadDigest: Uint8Array,
): Result<Date | null, CmsVerificationError> {
  const attrsRes = parseDerChildren(signedAttrs.valueBytes);
  if (!attrsRes.ok) {
    return err(cmsRefuse(CmsReason.MALFORMED, `parse signedAttrs: ${attrsRes.error}`));
  }
  let seenContentType = false;
  let seenMessageDigest = false;
  let signingTime: Date | null = null;

  for (const attrElem of attrsRes.value) {
    if (attrElem.tagClass !== ASN1_CLASS_UNIVERSAL || attrElem.tagNumber !== TAG_SEQUENCE) {
      return err(cmsRefuse(CmsReason.MALFORMED, "signedAttr is not SEQUENCE"));
    }
    const partsRes = parseDerChildren(attrElem.valueBytes);
    if (!partsRes.ok || partsRes.value.length < 2) {
      return err(cmsRefuse(CmsReason.MALFORMED, "incomplete signedAttr"));
    }
    const typeOidRes = decodeOid(partsRes.value[0]!.valueBytes);
    if (!typeOidRes.ok) return err(cmsRefuse(CmsReason.MALFORMED, "invalid signedAttr OID"));
    const valuesSet = partsRes.value[1]!;
    if (valuesSet.tagClass !== ASN1_CLASS_UNIVERSAL || valuesSet.tagNumber !== TAG_SET) {
      return err(cmsRefuse(CmsReason.MALFORMED, "signedAttr values is not SET"));
    }
    const oid = typeOidRes.value;
    if (oid === OID_CONTENT_TYPE) {
      if (seenContentType) {
        return err(cmsRefuse(CmsReason.MALFORMED, "duplicate content-type signedAttr"));
      }
      const valRes = parseDerSingle(valuesSet.valueBytes);
      if (
        !valRes.ok ||
        valRes.value.tagClass !== ASN1_CLASS_UNIVERSAL ||
        valRes.value.tagNumber !== TAG_OID
      ) {
        return err(cmsRefuse(CmsReason.MALFORMED, "invalid content-type signedAttr"));
      }
      const ctRes = decodeOid(valRes.value.valueBytes);
      if (!ctRes.ok) {
        return err(cmsRefuse(CmsReason.MALFORMED, "invalid content-type OID"));
      }
      if (ctRes.value !== expectedContentType) {
        return err(
          cmsRefuse(
            CmsReason.MALFORMED,
            `signedAttr content-type ${ctRes.value} != eContentType ${expectedContentType}`,
          ),
        );
      }
      seenContentType = true;
    } else if (oid === OID_MESSAGE_DIGEST) {
      if (seenMessageDigest) {
        return err(cmsRefuse(CmsReason.MALFORMED, "duplicate message-digest signedAttr"));
      }
      const valRes = parseDerSingle(valuesSet.valueBytes);
      if (
        !valRes.ok ||
        valRes.value.tagClass !== ASN1_CLASS_UNIVERSAL ||
        valRes.value.tagNumber !== TAG_OCTET_STRING
      ) {
        return err(cmsRefuse(CmsReason.MALFORMED, "invalid message-digest signedAttr"));
      }
      const md = valRes.value.valueBytes;
      if (md.byteLength !== payloadDigest.byteLength || !timingSafeEqual(md, payloadDigest)) {
        return err(
          cmsRefuse(CmsReason.DIGEST_MISMATCH, "CMS message-digest does not match payload"),
        );
      }
      seenMessageDigest = true;
    } else if (oid === OID_SIGNING_TIME) {
      const valRes = parseDerSingle(valuesSet.valueBytes);
      if (valRes.ok) {
        const dtRes = decodeAsn1Time(valRes.value);
        if (dtRes.ok) signingTime = dtRes.value;
      }
    }
  }

  if (!seenContentType || !seenMessageDigest) {
    return err(
      cmsRefuse(
        CmsReason.MALFORMED,
        "signedAttrs missing required content-type or message-digest",
      ),
    );
  }
  return ok(signingTime);
}

function checkRsaSigOid(
  oid: string,
  nodeAlg: DigestInfo["nodeAlg"],
  allowSha1: boolean,
): Result<void, CmsVerificationError> {
  if (oid === OID_RSA_ENCRYPTION) return ok(undefined);
  if (oid === OID_SHA256_WITH_RSA && nodeAlg === "sha256") return ok(undefined);
  if (oid === OID_SHA384_WITH_RSA && nodeAlg === "sha384") return ok(undefined);
  if (oid === OID_SHA512_WITH_RSA && nodeAlg === "sha512") return ok(undefined);
  if (oid === OID_SHA1_WITH_RSA && nodeAlg === "sha1" && allowSha1) return ok(undefined);
  return err(
    cmsRefuse(CmsReason.UNSUPPORTED_ALG, `unsupported or mismatched RSA signature OID ${oid}`),
  );
}

function checkEcdsaSigOid(
  oid: string,
  nodeAlg: DigestInfo["nodeAlg"],
  allowSha1: boolean,
): Result<void, CmsVerificationError> {
  if (oid === OID_EC_PUBLIC_KEY) return ok(undefined);
  if (oid === OID_ECDSA_WITH_SHA256 && nodeAlg === "sha256") return ok(undefined);
  if (oid === OID_ECDSA_WITH_SHA384 && nodeAlg === "sha384") return ok(undefined);
  if (oid === OID_ECDSA_WITH_SHA512 && nodeAlg === "sha512") return ok(undefined);
  if (oid === OID_ECDSA_WITH_SHA1 && nodeAlg === "sha1" && allowSha1) return ok(undefined);
  return err(
    cmsRefuse(CmsReason.UNSUPPORTED_ALG, `unsupported or mismatched ECDSA signature OID ${oid}`),
  );
}

function parseRsaPssSaltLen(
  params: DerElement | null,
  hashInfo: DigestInfo,
  allowSha1: boolean,
): Result<number, CmsVerificationError> {
  if (params === null) return ok(cryptoConstants.RSA_PSS_SALTLEN_AUTO);
  // RFC 4055: parameters without a saltLength mean 20 bytes.
  let saltLen: number = 20;

  if (params.tagClass !== ASN1_CLASS_UNIVERSAL || params.tagNumber !== TAG_SEQUENCE) {
    return err(cmsRefuse(CmsReason.MALFORMED, "RSA-PSS params is not SEQUENCE"));
  }
  const fieldsRes = parseDerChildren(params.valueBytes);
  if (!fieldsRes.ok) {
    return err(cmsRefuse(CmsReason.MALFORMED, `parse RSA-PSS params: ${fieldsRes.error}`));
  }
  for (const field of fieldsRes.value) {
    if (field.tagClass !== ASN1_CLASS_CONTEXT) {
      return err(cmsRefuse(CmsReason.MALFORMED, "unexpected tag in RSA-PSS params"));
    }
    const innerRes = parseDerSingle(field.valueBytes);
    if (!innerRes.ok) {
      return err(cmsRefuse(CmsReason.MALFORMED, `parse RSA-PSS field: ${innerRes.error}`));
    }
    if (field.tagNumber === 0) {
      // hashAlgorithm
      const algRes = parseAlgId(innerRes.value);
      if (!algRes.ok) return algRes;
      const pssHashRes = digestAlgFromOid(algRes.value.oid, allowSha1);
      if (!pssHashRes.ok) return pssHashRes;
      if (pssHashRes.value.nodeAlg !== hashInfo.nodeAlg) {
        return err(
          cmsRefuse(
            CmsReason.UNSUPPORTED_ALG,
            "RSA-PSS hash mismatch with SignerInfo digestAlgorithm",
          ),
        );
      }
    } else if (field.tagNumber === 1) {
      // maskGenAlgorithm
      const mgfRes = parseAlgId(innerRes.value);
      if (!mgfRes.ok) return mgfRes;
      if (mgfRes.value.oid !== OID_MGF1) {
        return err(
          cmsRefuse(
            CmsReason.UNSUPPORTED_ALG,
            `unsupported RSA-PSS maskGenAlgorithm OID ${mgfRes.value.oid}`,
          ),
        );
      }
      if (mgfRes.value.params === null) {
        return err(
          cmsRefuse(CmsReason.MALFORMED, "RSA-PSS MGF1 missing hash algorithm parameter"),
        );
      }
      const mgfHashAlgRes = parseAlgId(mgfRes.value.params);
      if (!mgfHashAlgRes.ok) return mgfHashAlgRes;
      const mgfDigestRes = digestAlgFromOid(mgfHashAlgRes.value.oid, allowSha1);
      if (!mgfDigestRes.ok) return mgfDigestRes;
      if (mgfDigestRes.value.nodeAlg !== hashInfo.nodeAlg) {
        return err(
          cmsRefuse(
            CmsReason.UNSUPPORTED_ALG,
            "RSA-PSS MGF1 hash mismatch with SignerInfo digestAlgorithm",
          ),
        );
      }
    } else if (field.tagNumber === 2) {
      // saltLength
      const slRes = decodeIntegerBigInt(innerRes.value.valueBytes);
      if (!slRes.ok) return err(cmsRefuse(CmsReason.MALFORMED, "invalid RSA-PSS saltLength"));
      const sl = Number(slRes.value);
      if (sl < 0) {
        return err(cmsRefuse(CmsReason.MALFORMED, `negative RSA-PSS saltLength ${sl}`));
      }
      saltLen = sl > 0 ? sl : cryptoConstants.RSA_PSS_SALTLEN_AUTO;
    } else if (field.tagNumber === 3) {
      // trailerField
      const tfRes = decodeIntegerBigInt(innerRes.value.valueBytes);
      if (!tfRes.ok) return err(cmsRefuse(CmsReason.MALFORMED, "invalid RSA-PSS trailerField"));
      const tf = Number(tfRes.value);
      if (tf !== 1) {
        return err(
          cmsRefuse(CmsReason.UNSUPPORTED_ALG, `unsupported RSA-PSS trailerField ${tf}`),
        );
      }
    }
  }
  return ok(saltLen);
}

function verifyCryptoSignature(
  pubKey: KeyObject,
  sigAlg: AlgId,
  hashInfo: DigestInfo,
  dataToVerify: Uint8Array | null,
  streamVerifier: Verify | null,
  sig: Uint8Array,
  allowSha1: boolean,
): Result<string, CmsVerificationError> {
  const keyType = pubKey.asymmetricKeyType;
  if (keyType === "rsa") {
    if (sigAlg.oid === OID_RSASSA_PSS) {
      const saltRes = parseRsaPssSaltLen(sigAlg.params, hashInfo, allowSha1);
      if (!saltRes.ok) return saltRes;
      const keyOpts = {
        key: pubKey,
        padding: cryptoConstants.RSA_PKCS1_PSS_PADDING,
        saltLength: saltRes.value,
      };
      let valid = false;
      try {
        valid =
          dataToVerify !== null
            ? cryptoVerify(hashInfo.nodeAlg, dataToVerify, keyOpts, sig)
            : streamVerifier !== null
              ? streamVerifier.verify(keyOpts, sig)
              : false;
      } catch {
        valid = false;
      }
      if (!valid) {
        return err(cmsRefuse(CmsReason.INVALID_SIGNATURE, "RSA-PSS verification failed"));
      }
      return ok("RSASSA-PSS");
    }

    const oidCheck = checkRsaSigOid(sigAlg.oid, hashInfo.nodeAlg, allowSha1);
    if (!oidCheck.ok) return oidCheck;
    let valid = false;
    try {
      valid =
        dataToVerify !== null
          ? cryptoVerify(hashInfo.nodeAlg, dataToVerify, pubKey, sig)
          : streamVerifier !== null
            ? streamVerifier.verify(pubKey, sig)
            : false;
    } catch {
      valid = false;
    }
    if (!valid) {
      return err(cmsRefuse(CmsReason.INVALID_SIGNATURE, "RSA PKCS#1 v1.5 verification failed"));
    }
    return ok("RSA-PKCS1v15");
  }

  if (keyType === "ec") {
    const oidCheck = checkEcdsaSigOid(sigAlg.oid, hashInfo.nodeAlg, allowSha1);
    if (!oidCheck.ok) return oidCheck;
    let valid = false;
    try {
      valid =
        dataToVerify !== null
          ? cryptoVerify(hashInfo.nodeAlg, dataToVerify, pubKey, sig)
          : streamVerifier !== null
            ? streamVerifier.verify(pubKey, sig)
            : false;
    } catch {
      valid = false;
    }
    if (!valid) {
      return err(cmsRefuse(CmsReason.INVALID_SIGNATURE, "ECDSA verification failed"));
    }
    return ok("ECDSA");
  }

  return err(
    cmsRefuse(CmsReason.UNSUPPORTED_ALG, `unsupported signer public key type "${String(keyType)}"`),
  );
}

function isWithinValidity(cert: ParsedCertificate, verifyTimeMs: number): boolean {
  return verifyTimeMs >= cert.notBefore.getTime() && verifyTimeMs <= cert.notAfter.getTime();
}

// An attacker can send hundreds of certificates that all name each other as issuer, so the
// search for a chain stops after this many signature checks, as Go's does.
const MAX_CHAIN_SIGNATURE_CHECKS = 100;
const MAX_INTERMEDIATES = 10;

function isSignedBy(child: ParsedCertificate, issuer: ParsedCertificate): boolean {
  if (!child.strongSignature) return false;
  try {
    return child.x509.verify(issuer.x509.publicKey);
  } catch {
    return false;
  }
}

function withNames(below: readonly SubjectNames[], cert: ParsedCertificate): readonly SubjectNames[] {
  return cert.subjectNames === null ? below : [...below, cert.subjectNames];
}

function verifyChainToRoots(
  leaf: ParsedCertificate,
  roots: readonly ParsedCertificate[],
  intermediates: readonly ParsedCertificate[],
  verifyTimeMs: number,
): Result<void, CmsVerificationError> {
  const untrusted = (detail: string) => err(cmsRefuse(CmsReason.UNTRUSTED_SIGNER, detail));
  if (leaf.hasUnknownCriticalExtension) {
    return untrusted("signer certificate has an unknown critical extension");
  }
  if (!isWithinValidity(leaf, verifyTimeMs)) {
    return err(cmsRefuse(CmsReason.CERT_EXPIRED, "signer certificate is not valid at this time"));
  }
  if (roots.some((root) => bytesEqual(root.raw, leaf.raw))) return ok(undefined);

  let sawExpired = false;
  let checks = 0;

  const nameChecker = new NameChecker();
  // `below`: the names of the certificates under the issuer, which its name constraints limit.
  const search = (
    current: ParsedCertificate,
    intermCount: number,
    below: readonly SubjectNames[],
    visited: Set<string>,
  ): boolean => {
    const mayIssue = (issuer: ParsedCertificate, isRoot: boolean): boolean => {
      if (!bytesEqual(current.rawIssuer, issuer.rawSubject)) return false;
      if (++checks > MAX_CHAIN_SIGNATURE_CHECKS) return false;
      if (isRoot ? !issuer.mayBeAnchor : !issuer.isCa) return false;
      if (issuer.keyUsage !== null && (issuer.keyUsage & KEY_USAGE_KEY_CERT_SIGN) === 0) {
        return false;
      }
      if (issuer.maxPathLen !== null && intermCount > issuer.maxPathLen) return false;
      if (issuer.hasUnknownCriticalExtension) return false;
      const { nameConstraints } = issuer;
      if (
        nameConstraints !== null &&
        below.some((names) => nameChecker.violation(nameConstraints, names) !== undefined)
      ) {
        return false;
      }
      if (!isSignedBy(current, issuer)) return false;
      if (!isWithinValidity(issuer, verifyTimeMs)) {
        sawExpired = true;
        return false;
      }
      return true;
    };

    for (const root of roots) {
      if (mayIssue(root, true)) return true;
    }
    if (intermCount >= MAX_INTERMEDIATES) return false;
    for (const inter of intermediates) {
      if (checks > MAX_CHAIN_SIGNATURE_CHECKS) return false;
      if (visited.has(inter.sha256Hex) || !mayIssue(inter, false)) continue;
      visited.add(inter.sha256Hex);
      if (search(inter, intermCount + 1, withNames(below, inter), visited)) {
        return true;
      }
      visited.delete(inter.sha256Hex);
    }
    return false;
  };

  if (search(leaf, 0, withNames([], leaf), new Set([leaf.sha256Hex]))) return ok(undefined);
  if (checks > MAX_CHAIN_SIGNATURE_CHECKS) {
    return untrusted("certificate chain needs too many signature checks");
  }
  if (sawExpired) {
    return err(cmsRefuse(CmsReason.CERT_EXPIRED, "signer certificate chain expired"));
  }
  return untrusted("certificate chain verification failed");
}

function verifyCertTrust(
  signer: ParsedCertificate,
  embedded: readonly ParsedCertificate[],
  verifyTimeMs: number,
  opts: CmsVerifyOptions,
): Result<void, CmsVerificationError> {
  // 1. Direct pinned leaf certificate check (standard for SAP STRUST self-signed PSE certs).
  if (opts.pinnedCerts) {
    for (const pinned of opts.pinnedCerts) {
      if (bytesEqual(signer.raw, pinned.raw)) {
        if (!isWithinValidity(signer, verifyTimeMs)) {
          return err(
            cmsRefuse(
              CmsReason.CERT_EXPIRED,
              `pinned signer certificate not valid at ${new Date(verifyTimeMs).toISOString()}`,
            ),
          );
        }
        return ok(undefined);
      }
    }
  }

  // 2. Explicit partner CA bundle check (never falls back to OS roots).
  if (!opts.roots || opts.roots.length === 0) {
    return err(
      cmsRefuse(
        CmsReason.UNTRUSTED_SIGNER,
        `signer certificate "${signer.subject}" does not match any pinned certificate`,
      ),
    );
  }

  const intermediates: ParsedCertificate[] = [];
  if (opts.intermediates) {
    intermediates.push(...opts.intermediates);
  }
  for (const c of embedded) {
    if (!bytesEqual(c.raw, signer.raw)) {
      intermediates.push(c);
    }
  }

  const chainRes = verifyChainToRoots(signer, opts.roots, intermediates, verifyTimeMs);
  if (!chainRes.ok) return chainRes;

  if (
    signer.keyUsage !== null &&
    (signer.keyUsage & (KEY_USAGE_DIGITAL_SIGNATURE | KEY_USAGE_CONTENT_COMMITMENT)) === 0
  ) {
    return err(
      cmsRefuse(
        CmsReason.UNTRUSTED_SIGNER,
        `signer certificate "${signer.subject}" keyUsage does not permit digital signature or content commitment`,
      ),
    );
  }
  return ok(undefined);
}

function resolveVerifyTimeMs(
  opts: CmsVerifyOptions,
  signingTime: Date | null,
): Result<number, CmsVerificationError> {
  if (opts.verifyTime !== undefined) {
    if (opts.verifyTime instanceof Date) {
      const ms = opts.verifyTime.getTime();
      if (!Number.isFinite(ms)) return err(cmsRefuse(CmsReason.MALFORMED, "invalid verifyTime"));
      return ok(ms);
    }
    if (typeof opts.verifyTime === "string") {
      const p = parseRfc3339(opts.verifyTime);
      if (!p.ok) return err(cmsRefuse(CmsReason.MALFORMED, p.error));
      return ok(instantToMillis(p.value));
    }
    return ok(instantToMillis(opts.verifyTime));
  }
  if (opts.useSigningTime && signingTime !== null) {
    return ok(signingTime.getTime());
  }
  const clock = opts.clock ?? systemClock();
  return ok(instantToMillis(clock.now()));
}

async function verifySignedData(
  sd: ParsedSignedData,
  payload: ByteInput,
  attached: boolean,
  opts: CmsVerifyOptions,
): Promise<Result<CmsVerified, CmsVerificationError>> {
  const hasPinned = (opts.pinnedCerts?.length ?? 0) > 0;
  const hasRoots = (opts.roots?.length ?? 0) > 0;
  if (!hasPinned && !hasRoots) {
    return err(
      cmsRefuse(
        CmsReason.NO_TRUST_ANCHOR,
        "caller must configure pinnedCerts and/or explicit roots",
      ),
    );
  }

  const embeddedRes = parseEmbeddedCerts(sd.certificatesElem);
  if (!embeddedRes.ok) return embeddedRes;
  const embeddedCerts = embeddedRes.value;

  const allowSha1 = opts.allowLegacySha1 === true;
  const hashers = new Map<DigestInfo["nodeAlg"], Hash>();
  const rawVerifiers: (Verify | null)[] = [];

  for (const si of sd.signerInfos) {
    const dRes = digestAlgFromOid(si.digestAlg.oid, allowSha1);
    if (!dRes.ok) return dRes;
    const alg = dRes.value.nodeAlg;
    if (!hashers.has(alg)) {
      hashers.set(alg, createHash(alg));
    }
    // If signedAttrs is absent, stream payload directly into a Verify instance.
    rawVerifiers.push(si.signedAttrs === null ? createVerify(alg) : null);
  }

  try {
    for await (const chunk of iterateByteInput(payload)) {
      for (const h of hashers.values()) {
        h.update(chunk);
      }
      for (const v of rawVerifiers) {
        if (v !== null) v.update(chunk);
      }
    }
  } catch (e) {
    return err(
      cmsRefuse(
        CmsReason.MALFORMED,
        `hash payload: ${e instanceof Error ? e.message : String(e)}`,
      ),
    );
  }

  const digests = new Map<DigestInfo["nodeAlg"], Uint8Array>();
  for (const [alg, h] of hashers.entries()) {
    const buf = h.digest();
    digests.set(alg, new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
  }

  const candidates: ParsedCertificate[] = [
    ...embeddedCerts,
    ...(opts.pinnedCerts ?? []),
  ];

  let firstVerified: CmsVerified | null = null;
  for (let i = 0; i < sd.signerInfos.length; i++) {
    const si = sd.signerInfos[i]!;
    const dRes = digestAlgFromOid(si.digestAlg.oid, allowSha1);
    if (!dRes.ok) return dRes;
    const hashInfo = dRes.value;
    const payloadDigest = digests.get(hashInfo.nodeAlg)!;

    const signerRes = matchSignerCert(si.sid, candidates);
    if (!signerRes.ok) return signerRes;
    const signerCert = signerRes.value;

    // Enforce minimum signer key strengths
    const pubKey = signerCert.x509.publicKey;
    const details = pubKey.asymmetricKeyDetails;
    if (pubKey.asymmetricKeyType === "rsa") {
      const modBits = details?.modulusLength ?? 0;
      if (modBits < MIN_RSA_BITS) {
        return err(
          cmsRefuse(
            CmsReason.UNSUPPORTED_ALG,
            `signer RSA key is ${modBits} bits (min ${MIN_RSA_BITS})`,
          ),
        );
      }
    } else if (pubKey.asymmetricKeyType === "ec") {
      const curve = details?.namedCurve ?? "";
      if (!ALLOWED_EC_CURVES.has(curve)) {
        return err(
          cmsRefuse(
            CmsReason.UNSUPPORTED_ALG,
            `signer ECDSA curve "${curve}" is not permitted (require P-256, P-384, or P-521)`,
          ),
        );
      }
    }

    let signingTime: Date | null = null;
    let setBytes: Uint8Array | null = null;
    if (si.signedAttrs !== null) {
      const saRes = verifySignedAttrs(si.signedAttrs, sd.eContentType, payloadDigest);
      if (!saRes.ok) return saRes;
      signingTime = saRes.value;
      // RFC 5652 §5.4: replace implicit [0] tag (0xA0) with EXPLICIT SET OF tag (0x31).
      setBytes = new Uint8Array(si.signedAttrs.fullBytes.byteLength);
      setBytes.set(si.signedAttrs.fullBytes);
      setBytes[0] = 0x31;
    }

    const sigRes = verifyCryptoSignature(
      pubKey,
      si.signatureAlg,
      hashInfo,
      setBytes,
      rawVerifiers[i] ?? null,
      si.signature,
      allowSha1,
    );
    if (!sigRes.ok) return sigRes;

    const verifyTimeRes = resolveVerifyTimeMs(opts, signingTime);
    if (!verifyTimeRes.ok) return verifyTimeRes;

    const trustRes = verifyCertTrust(signerCert, embeddedCerts, verifyTimeRes.value, opts);
    if (!trustRes.ok) return trustRes;

    const certHex = signerCert.sha256Hex;
    if (opts.allowedCertSha256 && opts.allowedCertSha256.length > 0) {
      const matched = opts.allowedCertSha256.some(
        (want) => want.trim().toLowerCase() === certHex,
      );
      if (!matched) {
        return err(
          cmsRefuse(
            CmsReason.PIN_MISMATCH,
            `signer cert SHA-256 ${certHex} not in allowedCertSha256`,
          ),
        );
      }
    }

    if (firstVerified === null) {
      firstVerified = {
        signer: signerCert,
        certSha256: certHex,
        digestAlg: hashInfo.name,
        signatureAlg: sigRes.value,
        signingTime,
        contentTypeOid: sd.eContentType,
        attached,
      };
    }
  }

  if (firstVerified === null) {
    return err(cmsRefuse(CmsReason.MALFORMED, "SignedData has no verified SignerInfo"));
  }
  return ok(firstVerified);
}

/**
 * Verifies a detached CMS / PKCS#7 signature (`.p7s` / `.sig` in DER, PEM, or bare Base64 DER)
 * against a streaming payload.
 */
export async function verifyDetached(
  sigInput: Uint8Array | string,
  payload: ByteInput,
  opts: CmsVerifyOptions,
): Promise<Result<CmsVerified, CmsVerificationError>> {
  const bytes = typeof sigInput === "string" ? Buffer.from(sigInput, "utf8") : sigInput;
  if (bytes.byteLength === 0) {
    return err(cmsRefuse(CmsReason.MALFORMED, "empty signature"));
  }
  if (bytes.byteLength > MAX_DETACHED_BYTES) {
    return err(
      cmsRefuse(
        CmsReason.ENVELOPE_TOO_LARGE,
        `detached CMS signature is ${bytes.byteLength} bytes (max ${MAX_DETACHED_BYTES})`,
      ),
    );
  }
  const sdRes = decodeSignedData(bytes);
  if (!sdRes.ok) return sdRes;
  if (sdRes.value.eContent !== null && sdRes.value.eContent.valueBytes.byteLength > 0) {
    return err(
      cmsRefuse(
        CmsReason.UNEXPECTED_CONTENT,
        "CMS envelope carries embedded content; use verifyAttached",
      ),
    );
  }
  return verifySignedData(sdRes.value, payload, false, opts);
}

/**
 * Verifies an attached / encapsulated CMS / PKCS#7 envelope (`.p7m` in DER, PEM, or bare
 * Base64 DER) and returns both the verified metadata and extracted payload bytes.
 */
export async function verifyAttached(
  p7mInput: Uint8Array | string,
  opts: CmsVerifyOptions,
): Promise<Result<CmsAttachedResult, CmsVerificationError>> {
  const maxBytes =
    opts.maxAttachedBytes !== undefined && opts.maxAttachedBytes > 0
      ? opts.maxAttachedBytes
      : DEFAULT_MAX_ATTACHED_BYTES;
  const bytes = typeof p7mInput === "string" ? Buffer.from(p7mInput, "utf8") : p7mInput;
  if (bytes.byteLength === 0) {
    return err(cmsRefuse(CmsReason.MALFORMED, "empty CMS envelope"));
  }
  if (bytes.byteLength > maxBytes) {
    return err(
      cmsRefuse(
        CmsReason.ENVELOPE_TOO_LARGE,
        `attached CMS envelope is ${bytes.byteLength} bytes (max ${maxBytes})`,
      ),
    );
  }
  const sdRes = decodeSignedData(bytes);
  if (!sdRes.ok) return sdRes;
  const contentRes = extractEncapsulatedContent(sdRes.value.eContent);
  if (!contentRes.ok) return contentRes;

  const vRes = await verifySignedData(sdRes.value, contentRes.value, true, opts);
  if (!vRes.ok) return vRes;
  return ok({ verified: vRes.value, payload: contentRes.value });
}
