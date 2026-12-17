import { timingSafeEqual } from "node:crypto";
import {
  err,
  instantFromMillis,
  instantToMillis,
  ok,
  parseRfc3339,
  systemClock,
  type Instant,
  type Result,
} from "@seroni/core";
import { decodeBase64UrlCanonical } from "./base64url.ts";
import { MLDSA65_SIG_BYTES, type KeySource } from "./keys.ts";
import { hashInput } from "./sign.ts";
import { parsePayloadJsonStrict } from "./strict-json.ts";
import {
  ALG_ML_DSA_65,
  DOMAIN_PREFIX,
  MAX_ENVELOPE_BYTES,
  MAX_SIGNATURES,
  POLICY_CLASSICAL,
  POLICY_HYBRID,
  POLICY_PQ,
  VERSION,
  VerificationReason,
  isAllowedAlg,
  isClassicalAlg,
  validateKid,
  validatePath,
  verificationError,
  type ByteInput,
  type Envelope,
  type FileDigest,
  type Payload,
  type Policy,
  type SignatureEntry,
  type VerificationError,
  type VerifiedManifest,
  type VerifiedSignature,
  type VerifyOptions,
} from "./types.ts";

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const DOMAIN_PREFIX_BYTES = UTF8_ENCODER.encode(DOMAIN_PREFIX);
const SHA256_BYTES = 32;
const SHA512_BYTES = 64;

export interface ParsedEnvelope {
  readonly envelope: Envelope;
  readonly payloadBytes: Uint8Array;
}

/**
 * Parses and structurally validates an `fc-file-sig/v1` JSON envelope without verifying signatures.
 */
export function parseEnvelope(
  data: Uint8Array | string,
): Result<ParsedEnvelope, VerificationError> {
  const bytes = typeof data === "string" ? UTF8_ENCODER.encode(data) : data;
  if (bytes.byteLength === 0) {
    return err(verificationError(VerificationReason.MALFORMED, "empty envelope"));
  }
  if (bytes.byteLength > MAX_ENVELOPE_BYTES) {
    return err(
      verificationError(
        VerificationReason.ENVELOPE_TOO_LARGE,
        `envelope is ${bytes.byteLength} bytes (max ${MAX_ENVELOPE_BYTES})`,
      ),
    );
  }
  let text: string;
  try {
    text = UTF8_DECODER.decode(bytes);
  } catch {
    return err(verificationError(VerificationReason.MALFORMED, "envelope is not valid UTF-8"));
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return err(
      verificationError(
        VerificationReason.MALFORMED,
        `invalid envelope JSON: ${e instanceof Error ? e.message : String(e)}`,
      ),
    );
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return err(verificationError(VerificationReason.MALFORMED, "envelope must be a JSON object"));
  }
  const obj = raw as Record<string, unknown>;
  if (obj["version"] !== undefined && obj["version"] !== null && typeof obj["version"] !== "string") {
    return err(verificationError(VerificationReason.MALFORMED, "envelope version must be a string"));
  }
  const version = typeof obj["version"] === "string" ? obj["version"] : "";
  if (version !== VERSION) {
    return err(
      verificationError(
        VerificationReason.UNSUPPORTED_VERSION,
        `unsupported version "${version}"`,
      ),
    );
  }
  const payloadCanonical =
    typeof obj["payloadCanonical"] === "string" ? obj["payloadCanonical"] : "";
  const rawSigs = obj["signatures"];
  if (payloadCanonical.length === 0 || !Array.isArray(rawSigs) || rawSigs.length === 0) {
    return err(
      verificationError(VerificationReason.MALFORMED, "missing payloadCanonical or signatures"),
    );
  }
  if (rawSigs.length > MAX_SIGNATURES) {
    return err(
      verificationError(
        VerificationReason.MALFORMED,
        `envelope has ${rawSigs.length} signatures (max ${MAX_SIGNATURES})`,
      ),
    );
  }
  const payloadRes = decodeBase64UrlCanonical(payloadCanonical);
  if (!payloadRes.ok || payloadRes.value.byteLength === 0) {
    return err(
      verificationError(VerificationReason.MALFORMED, "invalid payloadCanonical encoding"),
    );
  }

  const signatures: SignatureEntry[] = [];
  for (const item of rawSigs) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      return err(
        verificationError(VerificationReason.MALFORMED, "signature entry must be an object"),
      );
    }
    const s = item as Record<string, unknown>;
    signatures.push({
      alg: typeof s["alg"] === "string" ? s["alg"] : "",
      kid: typeof s["kid"] === "string" ? s["kid"] : "",
      sig: typeof s["sig"] === "string" ? s["sig"] : "",
    });
  }

  return ok({
    envelope: { version, payloadCanonical, signatures },
    payloadBytes: payloadRes.value,
  });
}

function resolveNowMs(opts: VerifyOptions): Result<number, VerificationError> {
  if (opts.now === undefined) {
    const clock = opts.clock ?? systemClock();
    return ok(instantToMillis(clock.now()));
  }
  if (opts.now instanceof Date) {
    const ms = opts.now.getTime();
    if (!Number.isFinite(ms)) {
      return err(verificationError(VerificationReason.MALFORMED, "invalid now Date"));
    }
    return ok(ms);
  }
  if (typeof opts.now === "string") {
    const parsed = parseRfc3339(opts.now);
    if (!parsed.ok) {
      return err(verificationError(VerificationReason.MALFORMED, parsed.error));
    }
    return ok(instantToMillis(parsed.value));
  }
  return ok(instantToMillis(opts.now));
}

// A null member is an absent one, as in Go's JSON reader.
function withoutNulls(obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== null));
}

function parseValidatedPayload(
  payloadBytes: Uint8Array,
): Result<Payload, VerificationError> {
  const strictRes = parsePayloadJsonStrict(payloadBytes);
  if (!strictRes.ok) return strictRes;
  const obj = withoutNulls(strictRes.value);

  const version = typeof obj["version"] === "string" ? obj["version"] : "";
  if (version !== VERSION) {
    return err(
      verificationError(
        VerificationReason.UNSUPPORTED_VERSION,
        `payload version "${version}" != "${VERSION}"`,
      ),
    );
  }

  const issuer = typeof obj["issuer"] === "string" ? obj["issuer"] : "";
  const issuedAtStr = typeof obj["issuedAt"] === "string" ? obj["issuedAt"] : "";
  const rawFiles = obj["files"];
  if (
    issuer.length === 0 ||
    issuedAtStr.length === 0 ||
    !Array.isArray(rawFiles) ||
    rawFiles.length === 0
  ) {
    return err(
      verificationError(
        VerificationReason.MALFORMED,
        "payload missing required issuer, issuedAt, or files",
      ),
    );
  }

  const issuedAtParsed = parseRfc3339(issuedAtStr);
  if (!issuedAtParsed.ok) {
    return err(
      verificationError(
        VerificationReason.MALFORMED,
        `invalid payload issuedAt "${issuedAtStr}"`,
      ),
    );
  }
  const issuedAtInstant: Instant = issuedAtParsed.value;

  if (obj["clientId"] !== undefined && typeof obj["clientId"] !== "string") {
    return err(verificationError(VerificationReason.MALFORMED, "payload clientId must be string"));
  }
  if (obj["purpose"] !== undefined && typeof obj["purpose"] !== "string") {
    return err(verificationError(VerificationReason.MALFORMED, "payload purpose must be string"));
  }

  let metadata: Record<string, string> | undefined;
  if (obj["metadata"] !== undefined) {
    if (
      typeof obj["metadata"] !== "object" ||
      Array.isArray(obj["metadata"])
    ) {
      return err(
        verificationError(VerificationReason.MALFORMED, "payload metadata must be string map"),
      );
    }
    metadata = {};
    for (const [k, v] of Object.entries(obj["metadata"] as Record<string, unknown>)) {
      if (typeof v !== "string") {
        return err(
          verificationError(
            VerificationReason.MALFORMED,
            `payload metadata["${k}"] must be string`,
          ),
        );
      }
      metadata[k] = v;
    }
  }

  const files: FileDigest[] = [];
  const seen = new Set<string>();
  for (const item of rawFiles) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      return err(verificationError(VerificationReason.MALFORMED, "file entry must be an object"));
    }
    const f = withoutNulls(item as Record<string, unknown>);
    const path = typeof f["path"] === "string" ? f["path"] : "";
    const pathRes = validatePath(path);
    if (!pathRes.ok) return pathRes;
    if (seen.has(path)) {
      return err(
        verificationError(
          VerificationReason.MALFORMED,
          `duplicate file path "${path}" in manifest`,
        ),
      );
    }
    seen.add(path);

    const sizeBytes = f["sizeBytes"];
    if (typeof sizeBytes !== "number" || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
      return err(
        verificationError(VerificationReason.MALFORMED, `invalid sizeBytes for "${path}"`),
      );
    }
    const sha256 = typeof f["sha256"] === "string" ? f["sha256"] : "";
    const s256Res = decodeBase64UrlCanonical(sha256);
    if (!s256Res.ok || s256Res.value.byteLength !== SHA256_BYTES) {
      return err(verificationError(VerificationReason.MALFORMED, `invalid sha256 for "${path}"`));
    }
    const sha512 = typeof f["sha512"] === "string" ? f["sha512"] : "";
    const s512Res = decodeBase64UrlCanonical(sha512);
    if (!s512Res.ok || s512Res.value.byteLength !== SHA512_BYTES) {
      return err(verificationError(VerificationReason.MALFORMED, `invalid sha512 for "${path}"`));
    }
    if (f["contentType"] !== undefined && typeof f["contentType"] !== "string") {
      return err(
        verificationError(VerificationReason.MALFORMED, `invalid contentType for "${path}"`),
      );
    }
    const contentType = f["contentType"] as string | undefined;
    files.push({
      path,
      sha256,
      sha512,
      sizeBytes,
      ...(contentType !== undefined && contentType.length > 0 ? { contentType } : {}),
    });
  }

  const clientId = obj["clientId"] as string | undefined;
  const purpose = obj["purpose"] as string | undefined;
  return ok({
    version,
    issuer,
    issuedAt: issuedAtStr,
    issuedAtInstant,
    ...(clientId !== undefined && clientId.length > 0 ? { clientId } : {}),
    ...(purpose !== undefined && purpose.length > 0 ? { purpose } : {}),
    files,
    ...(metadata !== undefined ? { metadata } : {}),
  });
}

/**
 * Verifies the cryptographic signatures, policy, and payload claims of an `fc-file-sig/v1` manifest.
 */
export async function verifyEnvelope(
  keys: KeySource | null | undefined,
  envelopeBytes: Uint8Array | string,
  opts: VerifyOptions = {},
): Promise<Result<VerifiedManifest, VerificationError>> {
  if (!keys) {
    return err(verificationError(VerificationReason.KEY_UNAVAILABLE, "nil key source"));
  }
  const rawPolicy = opts.policy === undefined || opts.policy === "" ? POLICY_CLASSICAL : opts.policy;
  let policy: Policy;
  if (
    rawPolicy === POLICY_CLASSICAL ||
    rawPolicy === POLICY_HYBRID ||
    rawPolicy === POLICY_PQ
  ) {
    policy = rawPolicy;
  } else {
    return err(
      verificationError(VerificationReason.MALFORMED, `unknown policy "${String(rawPolicy)}"`),
    );
  }

  const parsedRes = parseEnvelope(envelopeBytes);
  if (!parsedRes.ok) return parsedRes;
  const { envelope, payloadBytes } = parsedRes.value;

  const signingInput = new Uint8Array(DOMAIN_PREFIX_BYTES.byteLength + payloadBytes.byteLength);
  signingInput.set(DOMAIN_PREFIX_BYTES, 0);
  signingInput.set(payloadBytes, DOMAIN_PREFIX_BYTES.byteLength);

  const verified: VerifiedSignature[] = [];
  const seenKids = new Set<string>();
  let hasClassical = false;
  let hasPQ = false;

  for (const entry of envelope.signatures) {
    if (!isAllowedAlg(entry.alg)) {
      return err(
        verificationError(
          VerificationReason.UNSUPPORTED_ALG,
          `unsupported alg "${entry.alg}"`,
        ),
      );
    }
    const kidRes = validateKid(entry.kid);
    if (!kidRes.ok) {
      return err(verificationError(VerificationReason.MALFORMED, `invalid kid "${entry.kid}"`));
    }
    if (seenKids.has(entry.kid)) {
      return err(
        verificationError(
          VerificationReason.MALFORMED,
          `duplicate signature kid "${entry.kid}"`,
        ),
      );
    }
    seenKids.add(entry.kid);

    const sigRes = decodeBase64UrlCanonical(entry.sig);
    if (!sigRes.ok || sigRes.value.byteLength === 0) {
      return err(
        verificationError(
          VerificationReason.MALFORMED,
          `invalid signature encoding for kid "${entry.kid}"`,
        ),
      );
    }
    const sigBytes = sigRes.value;
    if (entry.alg === ALG_ML_DSA_65 && sigBytes.byteLength !== MLDSA65_SIG_BYTES) {
      return err(
        verificationError(
          VerificationReason.INVALID_SIGNATURE,
          `ML-DSA-65 signature length ${sigBytes.byteLength} != ${MLDSA65_SIG_BYTES}`,
        ),
      );
    }

    const pubRes = await keys.key(entry.kid, opts.signal);
    if (!pubRes.ok) return pubRes;
    const pub = pubRes.value;
    if (pub === null) {
      if (opts.strictAllSignatures) {
        return err(
          verificationError(VerificationReason.UNKNOWN_KEY, `unknown kid "${entry.kid}"`),
        );
      }
      continue;
    }
    if (pub.alg !== entry.alg) {
      return err(
        verificationError(
          VerificationReason.KEY_ALG_MISMATCH,
          `kid "${entry.kid}" has alg "${pub.alg}", signature claims "${entry.alg}"`,
        ),
      );
    }
    if (!pub.verifyMessage(signingInput, sigBytes)) {
      return err(
        verificationError(
          VerificationReason.INVALID_SIGNATURE,
          `signature failed for ${entry.alg}/${entry.kid}`,
        ),
      );
    }
    verified.push({ alg: entry.alg, kid: entry.kid });
    if (isClassicalAlg(entry.alg)) {
      hasClassical = true;
    } else if (entry.alg === ALG_ML_DSA_65) {
      hasPQ = true;
    }
  }

  if (verified.length === 0) {
    return err(
      verificationError(
        VerificationReason.UNKNOWN_KEY,
        "no signature matched a known trusted key",
      ),
    );
  }

  if (policy === POLICY_CLASSICAL && !hasClassical) {
    return err(
      verificationError(
        VerificationReason.POLICY_NOT_MET,
        "classical policy requires a valid EdDSA or RS256 signature",
      ),
    );
  }
  if (policy === POLICY_HYBRID && (!hasClassical || !hasPQ)) {
    return err(
      verificationError(
        VerificationReason.POLICY_NOT_MET,
        "hybrid policy requires both a valid classical (EdDSA/RS256) and a valid ML-DSA-65 signature",
      ),
    );
  }
  if (policy === POLICY_PQ && !hasPQ) {
    return err(
      verificationError(
        VerificationReason.POLICY_NOT_MET,
        "pq policy requires a valid ML-DSA-65 signature",
      ),
    );
  }

  const payloadRes = parseValidatedPayload(payloadBytes);
  if (!payloadRes.ok) return payloadRes;
  const payload = payloadRes.value;

  if (opts.maxAgeMs !== undefined && opts.maxAgeMs > 0) {
    const nowRes = resolveNowMs(opts);
    if (!nowRes.ok) return nowRes;
    const ageMs = nowRes.value - instantToMillis(payload.issuedAtInstant);
    if (ageMs > opts.maxAgeMs) {
      return err(
        verificationError(
          VerificationReason.MANIFEST_EXPIRED,
          `manifest issuedAt ${payload.issuedAt} exceeds max age ${opts.maxAgeMs}ms`,
        ),
      );
    }
  }

  if (opts.expectedIssuer && payload.issuer !== opts.expectedIssuer) {
    return err(
      verificationError(
        VerificationReason.ISSUER_MISMATCH,
        `got issuer "${payload.issuer}", want "${opts.expectedIssuer}"`,
      ),
    );
  }
  if (opts.expectedClientId && (payload.clientId ?? "") !== opts.expectedClientId) {
    return err(
      verificationError(
        VerificationReason.CLIENT_MISMATCH,
        `got clientId "${payload.clientId ?? ""}", want "${opts.expectedClientId}"`,
      ),
    );
  }
  if (opts.expectedPurpose && (payload.purpose ?? "") !== opts.expectedPurpose) {
    return err(
      verificationError(
        VerificationReason.PURPOSE_MISMATCH,
        `got purpose "${payload.purpose ?? ""}", want "${opts.expectedPurpose}"`,
      ),
    );
  }

  return ok({
    payload,
    signatures: verified,
    hybrid: hasClassical && hasPQ,
  });
}

/** @internal */
export async function verifyInputAgainstDigest(
  data: ByteInput,
  want: FileDigest,
): Promise<Result<void, VerificationError>> {
  const hashRes = await hashInput(data);
  if (!hashRes.ok) return hashRes;
  const { sha256: got256, sha512: got512, sizeBytes: gotSize } = hashRes.value;
  if (gotSize !== want.sizeBytes) {
    return err(
      verificationError(
        VerificationReason.SIZE_MISMATCH,
        `${want.path}: got ${gotSize} bytes, want ${want.sizeBytes}`,
      ),
    );
  }
  const want256Res = decodeBase64UrlCanonical(want.sha256);
  if (!want256Res.ok || want256Res.value.byteLength !== SHA256_BYTES) {
    return err(
      verificationError(VerificationReason.MALFORMED, `${want.path}: invalid sha256`),
    );
  }
  const want512Res = decodeBase64UrlCanonical(want.sha512);
  if (!want512Res.ok || want512Res.value.byteLength !== SHA512_BYTES) {
    return err(
      verificationError(VerificationReason.MALFORMED, `${want.path}: invalid sha512`),
    );
  }
  if (
    !timingSafeEqual(got256, want256Res.value) ||
    !timingSafeEqual(got512, want512Res.value)
  ) {
    return err(
      verificationError(
        VerificationReason.DIGEST_MISMATCH,
        `${want.path}: content digest does not match signed manifest`,
      ),
    );
  }
  return ok(undefined);
}

/**
 * Verifies an `fc-file-sig/v1` manifest and streams `data` to verify the matching file's
 * exact size, SHA-256, and SHA-512 digests. If `path` is empty and the manifest lists
 * exactly one file, that single entry is verified.
 */
export async function verifyFile(
  keys: KeySource | null | undefined,
  envelopeBytes: Uint8Array | string,
  path: string,
  data: ByteInput,
  opts: VerifyOptions = {},
): Promise<Result<VerifiedManifest, VerificationError>> {
  const vmRes = await verifyEnvelope(keys, envelopeBytes, opts);
  if (!vmRes.ok) return vmRes;
  const vm = vmRes.value;

  let target: FileDigest | undefined;
  if (path === "" && vm.payload.files.length === 1) {
    target = vm.payload.files[0];
  } else {
    target = vm.payload.files.find((f) => f.path === path);
  }
  if (!target) {
    return err(
      verificationError(
        VerificationReason.FILE_MISSING,
        `file "${path}" not listed in manifest`,
      ),
    );
  }
  const check = await verifyInputAgainstDigest(data, target);
  if (!check.ok) return check;
  return ok(vm);
}

export type FileOpener = (
  path: string,
) => Promise<ByteInput | null | undefined> | ByteInput | null | undefined;

/**
 * Verifies a multi-file `fc-file-sig/v1` manifest by calling `open(path)` for every file
 * listed in the manifest and verifying exact size, SHA-256, and SHA-512.
 */
export async function verifyFiles(
  keys: KeySource | null | undefined,
  envelopeBytes: Uint8Array | string,
  open: FileOpener,
  opts: VerifyOptions = {},
): Promise<Result<VerifiedManifest, VerificationError>> {
  const vmRes = await verifyEnvelope(keys, envelopeBytes, opts);
  if (!vmRes.ok) return vmRes;
  const vm = vmRes.value;

  for (const fd of vm.payload.files) {
    let stream: ByteInput | null | undefined;
    try {
      stream = await open(fd.path);
    } catch (e) {
      return err(
        verificationError(
          VerificationReason.FILE_MISSING,
          `open "${fd.path}": ${e instanceof Error ? e.message : String(e)}`,
        ),
      );
    }
    if (stream === null || stream === undefined) {
      return err(
        verificationError(VerificationReason.FILE_MISSING, `open "${fd.path}": not found`),
      );
    }
    const check = await verifyInputAgainstDigest(stream, fd);
    if (!check.ok) return check;
  }
  return ok(vm);
}

export { instantFromMillis };
