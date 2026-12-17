import { createHash } from "node:crypto";
import {
  err,
  formatRfc3339,
  instantFromMillis,
  ok,
  parseRfc3339,
  systemClock,
  type Instant,
  type Result,
} from "@seroni/core";
import { encodeBase64Url } from "./base64url.ts";
import type { SigningKey } from "./keys.ts";
import {
  DOMAIN_PREFIX,
  MAX_ENVELOPE_BYTES,
  VERSION,
  VerificationReason,
  validatePath,
  verificationError,
  type ByteInput,
  type Envelope,
  type FileDigest,
  type FileInput,
  type SignOptions,
  type SignatureEntry,
  type VerificationError,
} from "./types.ts";

const UTF8_ENCODER = new TextEncoder();
const DOMAIN_PREFIX_BYTES = UTF8_ENCODER.encode(DOMAIN_PREFIX);

export interface HashResult {
  readonly sha256: Uint8Array;
  readonly sha512: Uint8Array;
  readonly sizeBytes: number;
}

/**
 * Iterates over chunks of a `ByteInput` (Uint8Array, string, AsyncIterable, or ReadableStream).
 */
export async function* iterateByteInput(input: ByteInput): AsyncGenerator<Uint8Array> {
  if (input instanceof Uint8Array) {
    yield input;
    return;
  }
  if (typeof input === "string") {
    yield UTF8_ENCODER.encode(input);
    return;
  }
  if (typeof (input as ReadableStream<Uint8Array>).getReader === "function") {
    const reader = (input as ReadableStream<Uint8Array>).getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) yield value;
      }
    } finally {
      reader.releaseLock();
    }
    return;
  }
  for await (const chunk of input as AsyncIterable<Uint8Array>) {
    yield chunk;
  }
}

/**
 * Streams `input` in a single pass and returns its SHA-256, SHA-512, and exact byte count.
 */
export async function hashInput(
  input: ByteInput,
): Promise<Result<HashResult, VerificationError>> {
  const h256 = createHash("sha256");
  const h512 = createHash("sha512");
  let sizeBytes = 0;
  try {
    for await (const chunk of iterateByteInput(input)) {
      h256.update(chunk);
      h512.update(chunk);
      sizeBytes += chunk.byteLength;
    }
  } catch (e) {
    return err(
      verificationError(
        VerificationReason.MALFORMED,
        `hash stream: ${e instanceof Error ? e.message : String(e)}`,
      ),
    );
  }
  const d256 = h256.digest();
  const d512 = h512.digest();
  return ok({
    sha256: new Uint8Array(d256.buffer, d256.byteOffset, d256.byteLength),
    sha512: new Uint8Array(d512.buffer, d512.byteOffset, d512.byteLength),
    sizeBytes,
  });
}

/**
 * Hashes a single file stream into a `FileDigest`.
 */
export async function digestFile(
  path: string,
  contentType: string | undefined,
  data: ByteInput,
): Promise<Result<FileDigest, VerificationError>> {
  const pathRes = validatePath(path);
  if (!pathRes.ok) return pathRes;
  const hashRes = await hashInput(data);
  if (!hashRes.ok) return hashRes;
  return ok({
    path,
    sha256: encodeBase64Url(hashRes.value.sha256),
    sha512: encodeBase64Url(hashRes.value.sha512),
    sizeBytes: hashRes.value.sizeBytes,
    ...(contentType !== undefined && contentType.length > 0 ? { contentType } : {}),
  });
}

export interface SignedEnvelopeResult {
  readonly envelope: Envelope;
  readonly bytes: Uint8Array;
}

function resolveIssuedAt(
  issuedAt: Instant | Date | string | undefined,
  clock = systemClock(),
): Result<string, VerificationError> {
  if (issuedAt === undefined) {
    return ok(formatRfc3339(clock.now()));
  }
  if (issuedAt instanceof Date) {
    const ms = issuedAt.getTime();
    if (!Number.isFinite(ms)) {
      return err(verificationError(VerificationReason.MALFORMED, "invalid issuedAt Date"));
    }
    return ok(formatRfc3339(instantFromMillis(ms)));
  }
  if (typeof issuedAt === "string") {
    const parsed = parseRfc3339(issuedAt);
    if (!parsed.ok) {
      return err(verificationError(VerificationReason.MALFORMED, parsed.error));
    }
    return ok(formatRfc3339(parsed.value));
  }
  return ok(formatRfc3339(issuedAt));
}

/**
 * Signs pre-computed `FileDigest`s with every key in `signers` and returns both the
 * structured `Envelope` and its serialized UTF-8 JSON bytes.
 */
export function signDigests(
  signers: readonly SigningKey[],
  digests: readonly FileDigest[],
  opts: SignOptions,
): Result<SignedEnvelopeResult, VerificationError> {
  if (signers.length === 0) {
    return err(
      verificationError(VerificationReason.MALFORMED, "at least one signing key is required"),
    );
  }
  if (digests.length === 0) {
    return err(
      verificationError(VerificationReason.MALFORMED, "at least one file digest is required"),
    );
  }
  if (!opts.issuer) {
    return err(verificationError(VerificationReason.MALFORMED, "issuer is required"));
  }

  const seen = new Set<string>();
  const wireFiles: Record<string, unknown>[] = [];
  for (const d of digests) {
    const pathRes = validatePath(d.path);
    if (!pathRes.ok) return pathRes;
    if (seen.has(d.path)) {
      return err(
        verificationError(VerificationReason.MALFORMED, `duplicate path "${d.path}"`),
      );
    }
    seen.add(d.path);
    const entry: Record<string, unknown> = {
      path: d.path,
      sha256: d.sha256,
      sha512: d.sha512,
      sizeBytes: d.sizeBytes,
    };
    if (d.contentType !== undefined && d.contentType.length > 0) {
      entry["contentType"] = d.contentType;
    }
    wireFiles.push(entry);
  }

  const issuedAtRes = resolveIssuedAt(opts.issuedAt, opts.clock);
  if (!issuedAtRes.ok) return issuedAtRes;

  const wirePayload: Record<string, unknown> = {
    version: VERSION,
    issuer: opts.issuer,
    issuedAt: issuedAtRes.value,
  };
  if (opts.clientId !== undefined && opts.clientId.length > 0) {
    wirePayload["clientId"] = opts.clientId;
  }
  if (opts.purpose !== undefined && opts.purpose.length > 0) {
    wirePayload["purpose"] = opts.purpose;
  }
  wirePayload["files"] = wireFiles;
  if (opts.metadata !== undefined && Object.keys(opts.metadata).length > 0) {
    wirePayload["metadata"] = { ...opts.metadata };
  }

  const payloadBytes = UTF8_ENCODER.encode(JSON.stringify(wirePayload));
  const signingInput = new Uint8Array(DOMAIN_PREFIX_BYTES.byteLength + payloadBytes.byteLength);
  signingInput.set(DOMAIN_PREFIX_BYTES, 0);
  signingInput.set(payloadBytes, DOMAIN_PREFIX_BYTES.byteLength);

  const signatures: SignatureEntry[] = [];
  for (const k of signers) {
    const rawSig = k.signMessage(signingInput);
    signatures.push({
      alg: k.alg,
      kid: k.kid,
      sig: encodeBase64Url(rawSig),
    });
  }

  const envelope: Envelope = {
    version: VERSION,
    payloadCanonical: encodeBase64Url(payloadBytes),
    signatures,
  };
  const bytes = UTF8_ENCODER.encode(JSON.stringify(envelope));
  if (bytes.byteLength > MAX_ENVELOPE_BYTES) {
    return err(
      verificationError(
        VerificationReason.ENVELOPE_TOO_LARGE,
        `envelope is ${bytes.byteLength} bytes (max ${MAX_ENVELOPE_BYTES})`,
      ),
    );
  }
  return ok({ envelope, bytes });
}

/**
 * Hashes a single streaming file and produces an `fc-file-sig/v1` envelope.
 */
export async function signFile(
  signers: readonly SigningKey[],
  path: string,
  contentType: string | undefined,
  data: ByteInput,
  opts: SignOptions,
): Promise<Result<SignedEnvelopeResult, VerificationError>> {
  const fdRes = await digestFile(path, contentType, data);
  if (!fdRes.ok) return fdRes;
  return signDigests(signers, [fdRes.value], opts);
}

/**
 * Hashes one or more streaming files and produces a multi-file `fc-file-sig/v1` envelope.
 */
export async function signFiles(
  signers: readonly SigningKey[],
  files: readonly FileInput[],
  opts: SignOptions,
): Promise<Result<SignedEnvelopeResult, VerificationError>> {
  if (files.length === 0) {
    return err(verificationError(VerificationReason.MALFORMED, "at least one file is required"));
  }
  const digests: FileDigest[] = [];
  const seen = new Set<string>();
  for (const f of files) {
    const pathRes = validatePath(f.path);
    if (!pathRes.ok) return pathRes;
    if (seen.has(f.path)) {
      return err(
        verificationError(VerificationReason.MALFORMED, `duplicate path "${f.path}"`),
      );
    }
    seen.add(f.path);
    const fdRes = await digestFile(f.path, f.contentType, f.data);
    if (!fdRes.ok) return fdRes;
    digests.push(fdRes.value);
  }
  return signDigests(signers, digests, opts);
}
