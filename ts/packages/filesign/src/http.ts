import { err, ok, type Result } from "@seroni/core";
import { decodeBase64UrlCanonical, encodeBase64Std, encodeBase64Url } from "./base64url.ts";
import type { KeySet } from "./keys.ts";
import {
  HEADER_CONTENT_DIGEST,
  HEADER_SIGNATURE_MANIFEST,
  MAX_ENVELOPE_BYTES,
  MAX_HEADER_MANIFEST_BYTES,
  VerificationReason,
  verificationError,
  type FileDigest,
  type VerificationError,
} from "./types.ts";

/**
 * Formats an RFC 9530 `Content-Digest` header carrying both SHA-256 and SHA-512.
 */
export function contentDigestHeader(sha256: Uint8Array, sha512: Uint8Array): string {
  return `sha-256=:${encodeBase64Std(sha256)}:, sha-512=:${encodeBase64Std(sha512)}:`;
}

/**
 * Base64url-encodes an `fc-file-sig/v1` manifest JSON for the `X-FC-Signature-Manifest`
 * HTTP response header, refusing envelopes over `MAX_HEADER_MANIFEST_BYTES` (12 KiB).
 */
export function manifestHeader(
  envelopeBytes: Uint8Array,
): Result<string, VerificationError> {
  if (envelopeBytes.byteLength === 0) {
    return err(verificationError(VerificationReason.MALFORMED, "empty manifest"));
  }
  if (envelopeBytes.byteLength > MAX_HEADER_MANIFEST_BYTES) {
    return err(
      verificationError(
        VerificationReason.ENVELOPE_TOO_LARGE,
        `manifest is ${envelopeBytes.byteLength} bytes (header max ${MAX_HEADER_MANIFEST_BYTES}; use sidecar or signed ZIP)`,
      ),
    );
  }
  return ok(encodeBase64Url(envelopeBytes));
}

/**
 * Decodes an `X-FC-Signature-Manifest` HTTP header back to raw manifest JSON bytes.
 */
export function parseManifestHeader(val: string): Result<Uint8Array, VerificationError> {
  const trimmed = val.trim();
  if (trimmed.length === 0) {
    return err(
      verificationError(
        VerificationReason.MALFORMED,
        `empty ${HEADER_SIGNATURE_MANIFEST} header`,
      ),
    );
  }
  const maxEncodedLen = Math.ceil((MAX_ENVELOPE_BYTES * 4) / 3);
  if (trimmed.length > maxEncodedLen) {
    return err(
      verificationError(VerificationReason.ENVELOPE_TOO_LARGE, "manifest header exceeds limit"),
    );
  }
  const rawRes = decodeBase64UrlCanonical(trimmed);
  if (!rawRes.ok || rawRes.value.byteLength === 0) {
    return err(
      verificationError(
        VerificationReason.MALFORMED,
        `invalid ${HEADER_SIGNATURE_MANIFEST} header encoding`,
      ),
    );
  }
  if (rawRes.value.byteLength > MAX_ENVELOPE_BYTES) {
    return err(
      verificationError(VerificationReason.ENVELOPE_TOO_LARGE, "manifest header exceeds limit"),
    );
  }
  return ok(rawRes.value);
}

/**
 * Builds the `Content-Digest` and `X-FC-Signature-Manifest` HTTP headers for a signed
 * single-file HTTP download.
 */
export function buildDownloadHeaders(
  fd: FileDigest,
  envelopeBytes: Uint8Array,
): Result<Record<string, string>, VerificationError> {
  const s256 = decodeBase64UrlCanonical(fd.sha256);
  if (!s256.ok) {
    return err(verificationError(VerificationReason.MALFORMED, "invalid sha256 in FileDigest"));
  }
  const s512 = decodeBase64UrlCanonical(fd.sha512);
  if (!s512.ok) {
    return err(verificationError(VerificationReason.MALFORMED, "invalid sha512 in FileDigest"));
  }
  const hdrRes = manifestHeader(envelopeBytes);
  if (!hdrRes.ok) return hdrRes;
  return ok({
    [HEADER_CONTENT_DIGEST]: contentDigestHeader(s256.value, s512.value),
    [HEADER_SIGNATURE_MANIFEST]: hdrRes.value,
  });
}

/**
 * Creates a Web Fetch API `Response` serving `ks` as a JWKS JSON document
 * suitable for `/.well-known/file-signing-keys.json`.
 */
export function handleKeysRequest(ks: KeySet, method: string): Response {
  const upper = method.toUpperCase();
  if (upper !== "GET" && upper !== "HEAD") {
    return new Response("method not allowed", {
      status: 405,
      headers: { Allow: "GET, HEAD" },
    });
  }
  const body = ks.marshalJwks();
  return new Response(upper === "HEAD" ? null : body, {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=300",
    },
  });
}
