import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  err,
  ok,
  parseRfc3339,
  serviceError,
  systemClock,
  type Clock,
  type Result,
  type ServiceError,
} from "@seroni/core";

export type HeaderEntry = readonly [string, string];

export const HEADER_LOGRES_SIGNATURE = "x-logres-signature";
export const HEADER_LEGACY_SIGNATURE = "x-flowcatalyst-signature";
export const HEADER_LOGRES_TIMESTAMP = "x-logres-timestamp";
export const HEADER_LEGACY_TIMESTAMP = "x-flowcatalyst-timestamp";
export const HEADER_LOGRES_CLIENT = "x-logres-client";
export const HEADER_LEGACY_CLIENT = "x-flowcatalyst-client";

const HEX64_RE = /^[0-9a-fA-F]{64}$/;
const ASCII_DIGITS_RE = /^[0-9]{1,20}$/;
const MAX_PAST_SECONDS = 300;
const MAX_FUTURE_SECONDS = 60;
const MAX_TIMESTAMP_LEN = 64;

export type SignatureRefusalReason =
  | "DUPLICATE_HEADER"
  | "MISSING_BEARER"
  | "INVALID_BEARER"
  | "MISSING_SECRET"
  | "MISSING_SIGNATURE"
  | "MISSING_TIMESTAMP"
  | "INVALID_TIMESTAMP"
  | "TIMESTAMP_EXPIRED"
  | "TIMESTAMP_IN_FUTURE"
  | "INVALID_SIGNATURE";

export interface ReceiverGateConfig {
  readonly signingSecret?: string | null;
  readonly bearerToken?: string | null;
  readonly requireSignature?: boolean;
  readonly clock?: Clock;
}

export interface ReceiverGateFailure {
  readonly status: 401;
  readonly error: "UNAUTHENTICATED";
  readonly message: "the delivery could not be authenticated";
  readonly reason: SignatureRefusalReason;
}

export function gateFailureToServiceError(f: ReceiverGateFailure): ServiceError {
  return serviceError(401, "UNAUTHENTICATED", f.message, { reason: f.reason });
}

/**
 * Computes lowercase hex HMAC-SHA256(secret_utf8, timestamp_utf8 || body_bytes).
 */
export function computeSignatureHex(
  secret: string,
  timestamp: string,
  body: Uint8Array | string,
): string {
  const hmac = createHmac("sha256", Buffer.from(secret, "utf8"));
  hmac.update(Buffer.from(timestamp, "utf8"));
  if (typeof body === "string") {
    hmac.update(Buffer.from(body, "utf8"));
  } else {
    hmac.update(body);
  }
  return hmac.digest("hex");
}

function constantTimeDigestEquals(expected: string, actual: string): boolean {
  const a = createHash("sha256").update(expected, "utf8").digest();
  const b = createHash("sha256").update(actual, "utf8").digest();
  return timingSafeEqual(a, b);
}

function collectHeaders(
  headers: Headers | readonly HeaderEntry[],
): Map<string, string[]> {
  const map = new Map<string, string[]>();
  if (Array.isArray(headers)) {
    for (const [name, value] of headers) {
      const lower = name.toLowerCase();
      const list = map.get(lower);
      if (list) list.push(value);
      else map.set(lower, [value]);
    }
  } else {
    (headers as Headers).forEach((value, name) => {
      const lower = name.toLowerCase();
      // WHATWG Headers joins duplicate headers with ", " — split for single-value auth/id headers
      const list = map.get(lower);
      if (list) list.push(value);
      else map.set(lower, [value]);
    });
  }
  return map;
}

/**
 * Resolves a single-value header supporting dual primary + legacy names.
 * - Sending the same header name twice is reported as `{ kind: "duplicate" }`.
 * - Sending BOTH primary (`X-Logres-*`) and legacy (`X-FlowCatalyst-*`) once each
 *   gives explicit precedence to the primary `X-Logres-*` header.
 */
export function resolveDualHeader(
  headerMap: ReadonlyMap<string, readonly string[]>,
  primaryLower: string,
  legacyLower: string,
  fromWhatwgHeaders = false,
): { readonly kind: "absent" } | { readonly kind: "duplicate" } | { readonly kind: "present"; readonly value: string; readonly source: "primary" | "legacy" } {
  const primaryVals = headerMap.get(primaryLower);
  const legacyVals = headerMap.get(legacyLower);

  const checkSingle = (vals: readonly string[] | undefined): "absent" | "duplicate" | string => {
    if (!vals || vals.length === 0) return "absent";
    if (vals.length > 1) return "duplicate";
    const v = vals[0]!;
    if (fromWhatwgHeaders && v.includes(", ")) return "duplicate";
    return v;
  };

  const p = checkSingle(primaryVals);
  if (p === "duplicate") return { kind: "duplicate" };
  // a header of the first family settles it: the other family is not looked at
  if (p !== "absent") {
    return { kind: "present", value: p, source: "primary" };
  }
  const l = checkSingle(legacyVals);
  if (l === "duplicate") return { kind: "duplicate" };
  if (l !== "absent") {
    return { kind: "present", value: l, source: "legacy" };
  }
  return { kind: "absent" };
}

export function resolveSingleHeader(
  headerMap: ReadonlyMap<string, readonly string[]>,
  nameLower: string,
  fromWhatwgHeaders = false,
): { readonly kind: "absent" } | { readonly kind: "duplicate" } | { readonly kind: "present"; readonly value: string } {
  const vals = headerMap.get(nameLower);
  if (!vals || vals.length === 0) return { kind: "absent" };
  if (vals.length > 1) return { kind: "duplicate" };
  const v = vals[0]!;
  if (fromWhatwgHeaders && v.includes(", ")) return { kind: "duplicate" };
  return { kind: "present", value: v };
}

function parseTimestampEpochSec(raw: string): number | null {
  if (raw.length === 0 || raw.length > MAX_TIMESTAMP_LEN) return null;
  if (ASCII_DIGITS_RE.test(raw)) {
    const num = Number(raw);
    if (!Number.isSafeInteger(num) || num < 0) return null;
    return num;
  }
  const parsed = parseRfc3339(raw);
  if (!parsed.ok) return null;
  return Math.floor(Number(parsed.value) / 1000);
}

function fail(reason: SignatureRefusalReason): Result<void, ReceiverGateFailure> {
  return err({
    status: 401,
    error: "UNAUTHENTICATED",
    message: "the delivery could not be authenticated",
    reason,
  });
}

/**
 * Verifies inbound receiver authentication (optional Bearer gate + HMAC-SHA256 signature gate)
 * matching `conformance/receivers/signature.json` and dual-header `X-Logres-*` / `X-FlowCatalyst-*`
 * precedence rules.
 */
export function verifyReceiverGate(
  config: ReceiverGateConfig,
  headers: Headers | readonly HeaderEntry[],
  body: Uint8Array | string,
): Result<void, ReceiverGateFailure> {
  const fromWhatwg = !Array.isArray(headers);
  const map = collectHeaders(headers);
  const requireSig = config.requireSignature ?? true;
  const clock = config.clock ?? systemClock();

  // 1. Optional Bearer token gate (always checked when configured, signed or not)
  const expectedBearer = config.bearerToken;
  if (expectedBearer !== undefined && expectedBearer !== null && expectedBearer.length > 0) {
    const authHdr = resolveSingleHeader(map, "authorization", fromWhatwg);
    if (authHdr.kind === "duplicate") return fail("DUPLICATE_HEADER");
    if (authHdr.kind === "absent") return fail("MISSING_BEARER");
    // Exact case-sensitive "Bearer " prefix per signature.json
    if (!authHdr.value.startsWith("Bearer ")) return fail("MISSING_BEARER");
    const providedToken = authHdr.value.slice("Bearer ".length);
    if (!constantTimeDigestEquals(expectedBearer, providedToken)) {
      return fail("INVALID_BEARER");
    }
  }

  // 2. Signature + Timestamp headers (X-Logres-* takes precedence over X-FlowCatalyst-*)
  const sigHdr = resolveDualHeader(map, HEADER_LOGRES_SIGNATURE, HEADER_LEGACY_SIGNATURE, fromWhatwg);
  if (sigHdr.kind === "duplicate") return fail("DUPLICATE_HEADER");
  const tsHdr = resolveDualHeader(map, HEADER_LOGRES_TIMESTAMP, HEADER_LEGACY_TIMESTAMP, fromWhatwg);
  if (tsHdr.kind === "duplicate") return fail("DUPLICATE_HEADER");

  const secret = config.signingSecret;
  const hasSecret = secret !== undefined && secret !== null && secret.length > 0;

  if (!requireSig) {
    if (!hasSecret) {
      // requireSignature false, no secret -> accepted unverified
      return ok(undefined);
    }
    if (sigHdr.kind === "absent" && tsHdr.kind === "absent") {
      // unsigned accepted when requireSignature is false
      return ok(undefined);
    }
  }

  // If requireSignature is true (or signature/timestamp headers are present with a secret configured)
  if (!hasSecret) {
    return fail("MISSING_SECRET");
  }

  if (sigHdr.kind === "absent" || sigHdr.value.length === 0) {
    return fail("MISSING_SIGNATURE");
  }
  if (tsHdr.kind === "absent" || tsHdr.value.length === 0) {
    return fail("MISSING_TIMESTAMP");
  }

  // Validate timestamp format and whole-second window [-300s, +60s]
  const tsSec = parseTimestampEpochSec(tsHdr.value);
  if (tsSec === null) {
    return fail("INVALID_TIMESTAMP");
  }
  const nowSec = Math.floor(Number(clock.now()) / 1000);
  if (tsSec < nowSec - MAX_PAST_SECONDS) {
    return fail("TIMESTAMP_EXPIRED");
  }
  if (tsSec > nowSec + MAX_FUTURE_SECONDS) {
    return fail("TIMESTAMP_IN_FUTURE");
  }

  // Signature must be exactly 64 hex chars before hashing
  if (!HEX64_RE.test(sigHdr.value)) {
    return fail("INVALID_SIGNATURE");
  }
  const providedHex = sigHdr.value.toLowerCase();
  const expectedHex = computeSignatureHex(secret, tsHdr.value, body);

  if (!timingSafeEqual(Buffer.from(providedHex, "ascii"), Buffer.from(expectedHex, "ascii"))) {
    return fail("INVALID_SIGNATURE");
  }

  return ok(undefined);
}

/**
 * Whether a delivery that passed `verifyReceiverGate` was actually authenticated, so its trace
 * `sampled` flag may be honoured (tracing contract section 7 rule 6): the configured bearer token
 * matched, or its signature was checked. A delivery accepted unsigned because
 * `requireSignature` is false proves nothing.
 */
export function isVerifiedDelivery(
  config: ReceiverGateConfig,
  headers: Headers | readonly HeaderEntry[],
): boolean {
  const bearer = config.bearerToken;
  if (bearer !== undefined && bearer !== null && bearer.length > 0) return true;
  const secret = config.signingSecret;
  if (secret === undefined || secret === null || secret.length === 0) return false;
  if (config.requireSignature ?? true) return true;
  const fromWhatwg = !Array.isArray(headers);
  const map = collectHeaders(headers);
  const sig = resolveDualHeader(map, HEADER_LOGRES_SIGNATURE, HEADER_LEGACY_SIGNATURE, fromWhatwg);
  const ts = resolveDualHeader(map, HEADER_LOGRES_TIMESTAMP, HEADER_LEGACY_TIMESTAMP, fromWhatwg);
  return !(sig.kind === "absent" && ts.kind === "absent");
}
