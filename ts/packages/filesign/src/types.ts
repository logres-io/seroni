import { err, ok, type Clock, type Instant, type Result } from "@seroni/core";

/** Wire format version of fc-file-sig/v1 manifests. */
export const VERSION = "fc-file-sig/v1" as const;

/** Domain separation prefix prepended before canonical payload bytes. */
export const DOMAIN_PREFIX = "fc-file-sig/v1\x00" as const;

/** Fixed path of the manifest inside a signed ZIP bundle. */
export const ZIP_MANIFEST_PATH = "META-INF/signature.fcsig.json" as const;

/** Standard discovery path for file-signing public keys. */
export const WELL_KNOWN_KEYS_PATH = "/.well-known/file-signing-keys.json" as const;

/** RFC 9530 HTTP Content-Digest header name. */
export const HEADER_CONTENT_DIGEST = "Content-Digest" as const;

/** HTTP header carrying a base64url-encoded fc-file-sig/v1 manifest. */
export const HEADER_SIGNATURE_MANIFEST = "X-FC-Signature-Manifest" as const;

/** Maximum detached manifest / signature envelope size before parsing (256 KiB). */
export const MAX_ENVELOPE_BYTES = 256 * 1024;

/** Maximum X-FC-Signature-Manifest header manifest size (12 KiB). */
export const MAX_HEADER_MANIFEST_BYTES = 12 * 1024;

/** Maximum signature entries permitted in a single envelope. */
export const MAX_SIGNATURES = 16;

/** Maximum length of a manifest file path. */
export const MAX_PATH_LEN = 512;

export const ALG_EDDSA = "EdDSA" as const;
export const ALG_RS256 = "RS256" as const;
export const ALG_ML_DSA_65 = "ML-DSA-65" as const;

export type Algorithm = typeof ALG_EDDSA | typeof ALG_RS256 | typeof ALG_ML_DSA_65;

export const POLICY_CLASSICAL = "classical" as const;
export const POLICY_HYBRID = "hybrid" as const;
export const POLICY_PQ = "pq" as const;

export type Policy = typeof POLICY_CLASSICAL | typeof POLICY_HYBRID | typeof POLICY_PQ;

export const VerificationReason = {
  ENVELOPE_TOO_LARGE: "envelope_too_large",
  MALFORMED: "malformed",
  UNSUPPORTED_VERSION: "unsupported_version",
  UNSUPPORTED_ALG: "unsupported_alg",
  UNKNOWN_KEY: "unknown_key",
  KEY_ALG_MISMATCH: "key_alg_mismatch",
  INVALID_SIGNATURE: "invalid_signature",
  POLICY_NOT_MET: "policy_not_met",
  ISSUER_MISMATCH: "issuer_mismatch",
  CLIENT_MISMATCH: "client_mismatch",
  PURPOSE_MISMATCH: "purpose_mismatch",
  DIGEST_MISMATCH: "digest_mismatch",
  SIZE_MISMATCH: "size_mismatch",
  FILE_MISSING: "file_missing",
  UNEXPECTED_FILE: "unexpected_file",
  INVALID_PATH: "invalid_path",
  KEY_UNAVAILABLE: "key_unavailable",
  MANIFEST_EXPIRED: "manifest_expired",
} as const;

export type VerificationReason = (typeof VerificationReason)[keyof typeof VerificationReason];

export interface VerificationError {
  readonly reason: VerificationReason;
  readonly detail: string;
  readonly message: string;
}

export function verificationError(
  reason: VerificationReason,
  detail: string,
): VerificationError {
  return {
    reason,
    detail,
    message: detail.length > 0 ? `filesign: ${reason}: ${detail}` : `filesign: ${reason}`,
  };
}

export type ByteInput =
  | Uint8Array
  | string
  | AsyncIterable<Uint8Array>
  | ReadableStream<Uint8Array>;

export interface FileInput {
  readonly path: string;
  readonly contentType?: string;
  readonly data: ByteInput;
}

export interface Envelope {
  readonly version: string;
  readonly payloadCanonical: string;
  readonly signatures: readonly SignatureEntry[];
}

export interface SignatureEntry {
  readonly alg: string;
  readonly kid: string;
  readonly sig: string;
}

export interface FileDigest {
  readonly path: string;
  readonly sha256: string;
  readonly sha512: string;
  readonly sizeBytes: number;
  readonly contentType?: string;
}

export interface Payload {
  readonly version: string;
  readonly issuer: string;
  readonly issuedAt: string;
  readonly issuedAtInstant: Instant;
  readonly clientId?: string;
  readonly purpose?: string;
  readonly files: readonly FileDigest[];
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface SignOptions {
  readonly issuer: string;
  readonly issuedAt?: Instant | Date | string;
  readonly clientId?: string;
  readonly purpose?: string;
  readonly metadata?: Readonly<Record<string, string>>;
  readonly clock?: Clock;
}

export interface VerifyOptions {
  readonly policy?: Policy | string;
  readonly expectedIssuer?: string;
  readonly expectedClientId?: string;
  readonly expectedPurpose?: string;
  readonly strictAllSignatures?: boolean;
  /** Maximum manifest age in milliseconds. Positive value enables check. */
  readonly maxAgeMs?: number;
  /** Explicit current time for maxAgeMs checks (defaults to clock.now()). */
  readonly now?: Instant | Date | string;
  readonly clock?: Clock;
  readonly signal?: AbortSignal;
}

export interface VerifiedSignature {
  readonly alg: Algorithm;
  readonly kid: string;
}

export interface VerifiedManifest {
  readonly payload: Payload;
  readonly signatures: readonly VerifiedSignature[];
  readonly hybrid: boolean;
}

/**
 * Validates a safe relative POSIX path:
 * non-empty, <= 512 chars, segments `[A-Za-z0-9._-]+` separated by single `/`,
 * no `.` or `..` segments, no leading/trailing `/`, no backslashes, and not `META-INF/signature.fcsig.json`.
 */
export function validatePath(p: string): Result<string, VerificationError> {
  if (p.length === 0 || p.length > MAX_PATH_LEN) {
    return err(verificationError(VerificationReason.INVALID_PATH, "path length out of range"));
  }
  if (p === ZIP_MANIFEST_PATH) {
    return err(
      verificationError(VerificationReason.INVALID_PATH, `reserved manifest path "${p}"`),
    );
  }
  if (p.startsWith("/") || p.endsWith("/") || p.includes("\\")) {
    return err(
      verificationError(
        VerificationReason.INVALID_PATH,
        `path "${p}" must be relative POSIX without leading/trailing slash`,
      ),
    );
  }
  const segments = p.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === "..") {
      return err(
        verificationError(
          VerificationReason.INVALID_PATH,
          `path "${p}" contains disallowed segment "${seg}"`,
        ),
      );
    }
    for (let i = 0; i < seg.length; i++) {
      const c = seg.charCodeAt(i);
      const allowed =
        (c >= 0x61 && c <= 0x7a) || // a-z
        (c >= 0x41 && c <= 0x5a) || // A-Z
        (c >= 0x30 && c <= 0x39) || // 0-9
        c === 0x2e || // .
        c === 0x5f || // _
        c === 0x2d; // -
      if (!allowed) {
        return err(
          verificationError(
            VerificationReason.INVALID_PATH,
            `path "${p}" contains disallowed byte 0x${c.toString(16).padStart(2, "0")}`,
          ),
        );
      }
    }
  }
  return ok(p);
}

/**
 * Validates that a key identifier is non-empty, <= 64 ASCII chars in `[A-Za-z0-9._-]`.
 */
export function validateKid(kid: string): Result<string, VerificationError> {
  if (kid.length === 0 || kid.length > 64) {
    return err(verificationError(VerificationReason.MALFORMED, "invalid kid length"));
  }
  for (let i = 0; i < kid.length; i++) {
    const c = kid.charCodeAt(i);
    const allowed =
      (c >= 0x61 && c <= 0x7a) ||
      (c >= 0x41 && c <= 0x5a) ||
      (c >= 0x30 && c <= 0x39) ||
      c === 0x2e ||
      c === 0x5f ||
      c === 0x2d;
    if (!allowed) {
      return err(
        verificationError(VerificationReason.MALFORMED, `invalid character in kid "${kid}"`),
      );
    }
  }
  return ok(kid);
}

export function isClassicalAlg(alg: string): alg is typeof ALG_EDDSA | typeof ALG_RS256 {
  return alg === ALG_EDDSA || alg === ALG_RS256;
}

export function isAllowedAlg(alg: string): alg is Algorithm {
  return alg === ALG_EDDSA || alg === ALG_RS256 || alg === ALG_ML_DSA_65;
}

export function parsePolicy(raw: string): Result<Policy, VerificationError> {
  const norm = raw.trim().toLowerCase();
  if (norm === "" || norm === POLICY_CLASSICAL) return ok(POLICY_CLASSICAL);
  if (norm === POLICY_HYBRID) return ok(POLICY_HYBRID);
  if (norm === POLICY_PQ) return ok(POLICY_PQ);
  return err(
    verificationError(VerificationReason.MALFORMED, `unknown verification policy "${raw}"`),
  );
}
