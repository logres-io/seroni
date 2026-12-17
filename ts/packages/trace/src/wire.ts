import { instantFromMillis, type Instant } from "@seroni/core";
import {
  SpanId,
  TraceFlags,
  TraceId,
  ZERO_SPAN_ID,
  ZERO_TRACE_ID,
  decodeLowerHex,
} from "./ids.ts";

/** Standard W3C `traceparent` header name. */
export const HEADER_TRACEPARENT = "traceparent";
/** Standard W3C `tracestate` header name. */
export const HEADER_TRACESTATE = "tracestate";
/** Caller-requested capture header (`X-Trace-Keep: 1`, requires `{app}:admin:tracing:capture`). */
export const HEADER_TRACE_KEEP = "x-trace-keep";

/** Maximum length of a `tracestate` value the framework passes through (contract §2). */
export const MAX_TRACESTATE_LEN = 512;

/**
 * How long after an outbox row was written a delivery still continues the producer's trace;
 * a later delivery starts a new trace linked back to the producer (contract §5).
 */
export const LATE_AFTER_MS = 3_600_000;

const TRACEPARENT_LEN = 55;
const STATE_KEY = "fw";

/** Propagation context carried across process boundaries (`traceparent` + `tracestate`). */
export interface SpanContext {
  readonly traceId: TraceId;
  readonly spanId: SpanId;
  readonly sampled: boolean;
  readonly traceState: string;
}

export const INVALID_SPAN_CONTEXT: SpanContext = Object.freeze({
  traceId: ZERO_TRACE_ID,
  spanId: ZERO_SPAN_ID,
  sampled: false,
  traceState: "",
});

/** Reports whether both `traceId` and `spanId` are non-zero. */
export function isValidSpanContext(sc: SpanContext | undefined): sc is SpanContext {
  return sc !== undefined && !TraceId.isZero(sc.traceId) && !SpanId.isZero(sc.spanId);
}

/** Constructs a `SpanContext` (dropping an invalid `traceState` per contract §2). */
export function createSpanContext(
  traceId: TraceId,
  spanId: SpanId,
  sampled: boolean,
  traceState = "",
): SpanContext {
  return {
    traceId,
    spanId,
    sampled,
    traceState: validTracestate(traceState) ? traceState : "",
  };
}

/**
 * Formats a `SpanContext` into a W3C Trace Context Level 1 `traceparent` header value
 * (`00-{traceId}-{spanId}-{01|00}`). Only bit 0 (`sampled`) is emitted.
 */
export function formatTraceparent(sc: SpanContext): string {
  const flags = TraceFlags.format(TraceFlags.fromSampled(sc.sampled));
  return `00-${sc.traceId}-${sc.spanId}-${flags}`;
}

/**
 * Parses a W3C Trace Context Level 1 `traceparent` header value per contract §2:
 * - Version `00` must be exactly 55 characters: `00-<32 lower hex>-<16 lower hex>-<2 lower hex>`.
 * - Higher versions (`01`..`fe`) accept 55 characters or `55 + "-<trailing>"` (trailing ignored).
 * - Version `ff`, uppercase hex, all-zero trace/span IDs, or any other shape returns `undefined`.
 * - Only bit `0x01` (`sampled`) of the flags byte is preserved.
 */
export function parseTraceparent(raw: string): SpanContext | undefined {
  if (
    raw.length < TRACEPARENT_LEN ||
    raw.charCodeAt(2) !== 0x2d ||
    raw.charCodeAt(35) !== 0x2d ||
    raw.charCodeAt(52) !== 0x2d
  ) {
    return undefined;
  }

  const version = new Uint8Array(1);
  if (!decodeLowerHex(version, raw, 0, 2) || version[0] === 0xff) {
    return undefined;
  }
  if (version[0] === 0x00 && raw.length !== TRACEPARENT_LEN) {
    return undefined;
  }
  if (raw.length > TRACEPARENT_LEN && raw.charCodeAt(TRACEPARENT_LEN) !== 0x2d) {
    return undefined;
  }

  const traceBytes = new Uint8Array(16);
  const spanBytes = new Uint8Array(8);
  const flagBytes = new Uint8Array(1);
  if (
    !decodeLowerHex(traceBytes, raw, 3, 32) ||
    !decodeLowerHex(spanBytes, raw, 36, 16) ||
    !decodeLowerHex(flagBytes, raw, 53, 2)
  ) {
    return undefined;
  }

  const traceId = TraceId.fromBytes(traceBytes);
  const spanId = SpanId.fromBytes(spanBytes);
  if (traceId === undefined || spanId === undefined) {
    return undefined;
  }

  return {
    traceId,
    spanId,
    sampled: TraceFlags.isSampled(flagBytes[0]!),
    traceState: "",
  };
}

/**
 * Reports whether a `tracestate` string is valid for pass-through: at most 512 bytes of
 * visible ASCII (`0x20..=0x7e`).
 */
export function validTracestate(s: string): boolean {
  if (s.length > MAX_TRACESTATE_LEN) return false;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

export type HeaderSource =
  | Headers
  | Readonly<Record<string, string | readonly string[] | undefined>>
  | Iterable<readonly [string, string]>;

export type MutableHeaders = Headers | Record<string, string>;

function collectHeaderValues(source: HeaderSource, lowerName: string): string[] {
  if (source instanceof Headers) {
    const v = source.get(lowerName);
    if (v === null) return [];
    // Fetch Headers combines duplicate headers with ", ".
    // For traceparent, a comma always indicates duplicate headers (invalid per contract §2).
    if (lowerName === HEADER_TRACEPARENT && v.includes(",")) {
      return v.split(",");
    }
    return [v];
  }
  if (Symbol.iterator in source) {
    const out: string[] = [];
    for (const [k, v] of source as Iterable<readonly [string, string]>) {
      if (k.toLowerCase() === lowerName) {
        out.push(v);
      }
    }
    return out;
  }
  const out: string[] = [];
  for (const [k, v] of Object.entries(source)) {
    if (k.toLowerCase() !== lowerName || v === undefined) continue;
    if (Array.isArray(v)) {
      for (const item of v) {
        out.push(item);
      }
    } else {
      out.push(v as string);
    }
  }
  return out;
}

/**
 * Extracts W3C Trace Context (`traceparent` and `tracestate`) from HTTP headers.
 * More than one `traceparent` header or an invalid `traceparent` returns `undefined`.
 * An invalid `tracestate` is silently dropped while keeping the parsed `traceparent`.
 */
export function extractHeaders(headers: HeaderSource): SpanContext | undefined {
  const tpValues = collectHeaderValues(headers, HEADER_TRACEPARENT);
  if (tpValues.length !== 1) return undefined;

  const parsed = parseTraceparent(tpValues[0]!.trim());
  if (parsed === undefined) return undefined;

  const tsValues = collectHeaderValues(headers, HEADER_TRACESTATE);
  if (tsValues.length > 0) {
    const joined = tsValues.join(",");
    if (validTracestate(joined)) {
      return {
        ...parsed,
        traceState: joined,
      };
    }
  }
  return parsed;
}

function setHeader(target: MutableHeaders, name: string, value: string): void {
  if (target instanceof Headers) {
    target.set(name, value);
  } else {
    target[name] = value;
  }
}

/**
 * Injects `traceparent` (and `tracestate` when non-empty and valid) into `target`.
 * An invalid `SpanContext` writes nothing.
 */
export function injectHeaders(sc: SpanContext, target: MutableHeaders): void {
  if (!isValidSpanContext(sc)) return;
  setHeader(target, HEADER_TRACEPARENT, formatTraceparent(sc));
  if (sc.traceState.length > 0 && validTracestate(sc.traceState)) {
    setHeader(target, HEADER_TRACESTATE, sc.traceState);
  }
}

/**
 * Injects trace headers for an outgoing HTTP request, stripping the framework's internal
 * `fw=t...` outbox timestamp entry from `tracestate` (contract §5).
 */
export function injectOutgoingHeaders(sc: SpanContext, target: MutableHeaders): void {
  if (!isValidSpanContext(sc)) return;
  const cleanState = stateWithoutWrittenAt(sc.traceState);
  injectHeaders({ ...sc, traceState: cleanState }, target);
}

/**
 * Returns `state` with `fw=t{unixSeconds}` placed first (replacing any existing `fw` entry).
 * Trailing entries are dropped if the result would exceed 512 bytes (contract §5).
 */
export function stateWrittenAt(state: string, writtenAtMs: Instant | number): string {
  const secs = Math.floor(Number(writtenAtMs) / 1000);
  const members: string[] = [`${STATE_KEY}=t${secs}`];
  for (const raw of state.split(",")) {
    const member = raw.trim();
    const eq = member.indexOf("=");
    if (eq < 0) continue;
    const key = member.slice(0, eq);
    if (key === STATE_KEY) continue;
    members.push(member);
  }
  while (joinedLen(members) > MAX_TRACESTATE_LEN && members.length > 1) {
    members.pop();
  }
  return members.join(",");
}

/**
 * Returns `state` with any `fw=...` entry removed (for outgoing HTTP calls, contract §5).
 */
export function stateWithoutWrittenAt(state: string): string {
  if (!state.includes(`${STATE_KEY}=`)) {
    return state;
  }
  const members: string[] = [];
  for (const raw of state.split(",")) {
    const member = raw.trim();
    const eq = member.indexOf("=");
    if (eq < 0) continue;
    const key = member.slice(0, eq);
    if (key === STATE_KEY) continue;
    members.push(member);
  }
  return members.join(",");
}

/**
 * Reads the `fw=t{unixSeconds}` timestamp from a `tracestate` string.
 * Returns `undefined` when absent or malformed.
 */
export function writtenAt(state: string): Instant | undefined {
  for (const raw of state.split(",")) {
    const trimmed = raw.trim();
    const eq = trimmed.indexOf("=");
    if (eq < 0) continue;
    const key = trimmed.slice(0, eq);
    if (key !== STATE_KEY) continue;
    const value = trimmed.slice(eq + 1);
    if (!value.startsWith("t")) return undefined;
    const digits = value.slice(1);
    if (digits.length === 0 || digits.length > 12) return undefined;
    for (let i = 0; i < digits.length; i++) {
      const c = digits.charCodeAt(i);
      if (c < 0x30 || c > 0x39) return undefined;
    }
    const secs = Number(digits);
    if (!Number.isSafeInteger(secs)) return undefined;
    return instantFromMillis(secs * 1000);
  }
  return undefined;
}

/**
 * Reports whether a delivery carrying `state` arrived more than `LATE_AFTER_MS` (1 hour)
 * after its outbox row was written. Returns `false` if no valid `fw` entry is present.
 */
export function isLateDelivery(state: string, now: Instant | number): boolean {
  const at = writtenAt(state);
  if (at === undefined) return false;
  return Number(now) - Number(at) > LATE_AFTER_MS;
}

export interface OutboxTraceHeaders {
  readonly traceparent: string;
  readonly tracestate?: string;
}

/**
 * Builds the JSON object for an outbox row's `headers` JSONB column (`{"traceparent": "...",
 * "tracestate": "..."}`), returning `null` when `sc` is invalid (contract §5).
 */
export function outboxHeaders(sc: SpanContext): OutboxTraceHeaders | null {
  if (!isValidSpanContext(sc)) return null;
  if (sc.traceState.length > 0 && validTracestate(sc.traceState)) {
    return {
      traceparent: formatTraceparent(sc),
      tracestate: sc.traceState,
    };
  }
  return { traceparent: formatTraceparent(sc) };
}

/**
 * Builds the JSON object for an outbox row's `headers` JSONB column with the `fw=t{seconds}`
 * entry prepended to `tracestate`, returning `null` when `sc` is invalid (contract §5).
 */
export function outboxHeadersAt(
  sc: SpanContext,
  writtenAtMs: Instant | number,
): { readonly traceparent: string; readonly tracestate: string } | null {
  if (!isValidSpanContext(sc)) return null;
  return {
    traceparent: formatTraceparent(sc),
    tracestate: stateWrittenAt(sc.traceState, writtenAtMs),
  };
}

function joinedLen(members: readonly string[]): number {
  if (members.length === 0) return 0;
  let total = members.length - 1;
  for (const m of members) {
    total += m.length;
  }
  return total;
}
