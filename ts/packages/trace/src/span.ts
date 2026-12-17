import {
  Secret,
  activeSpan,
  withActiveSpan,
  type ActiveSpan,
  type Instant,
  type SpanAttributes,
  type SpanKindName,
  type TraceCarrier,
} from "@seroni/core";
import type { SpanId, TraceId } from "./ids.ts";
import {
  INVALID_SPAN_CONTEXT,
  formatTraceparent,
  isValidSpanContext,
  stateWithoutWrittenAt,
  stateWrittenAt,
  type SpanContext,
} from "./wire.ts";

/** Maximum number of attributes held on a single span (contract §6.3). */
export const MAX_ATTRS = 32;
/** Maximum number of events held on a single span (contract §6.3). */
export const MAX_EVENTS = 32;
/** Maximum UTF-8 byte length of a regular string attribute or error message (contract §6.3). */
export const MAX_ATTR_VALUE_BYTES = 200;
/** Maximum UTF-8 byte length of `db.query.text` (contract §6.3). */
export const MAX_QUERY_TEXT_BYTES = 4000;

/** Attribute key for SQL statement text with placeholders (allowed up to 4000 bytes). */
export const ATTR_QUERY_TEXT = "db.query.text";
/** Attribute key for the error type on a failed span. */
export const ATTR_ERROR_TYPE = "error.type";
/** Attribute key set on a root span when its local part hit `tracing.max-spans`. */
export const ATTR_TRUNCATED = "fw.trace.truncated";

/** Which side of an operation a span represents (contract §1, §6.1). */
export const SpanKind = {
  INTERNAL: "INTERNAL",
  SERVER: "SERVER",
  CLIENT: "CLIENT",
  PRODUCER: "PRODUCER",
  CONSUMER: "CONSUMER",
} as const;

export type SpanKind = (typeof SpanKind)[keyof typeof SpanKind];

/** OpenTelemetry OTLP numeric span kind (`1=INTERNAL` .. `5=CONSUMER`). */
export function spanKindOtlpCode(kind: SpanKind): number {
  switch (kind) {
    case "INTERNAL":
      return 1;
    case "SERVER":
      return 2;
    case "CLIENT":
      return 3;
    case "PRODUCER":
      return 4;
    case "CONSUMER":
      return 5;
  }
}

/** Outcome status of a span (contract §6.3). */
export const SpanStatus = {
  UNSET: "UNSET",
  OK: "OK",
  ERROR: "ERROR",
} as const;

export type SpanStatus = (typeof SpanStatus)[keyof typeof SpanStatus];

/** Typed value carried by a span or event attribute. */
export type AttrValue =
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "int"; readonly value: number | bigint }
  | { readonly kind: "float"; readonly value: number }
  | { readonly kind: "bool"; readonly value: boolean };

/** One key-value attribute on a span or span event. */
export interface Attr {
  readonly key: string;
  readonly value: AttrValue;
}

export function attrStr(key: string, value: string): Attr {
  return { key, value: { kind: "string", value } };
}

export function attrInt(key: string, value: number | bigint): Attr {
  return {
    key,
    value: {
      kind: "int",
      value: typeof value === "bigint" ? value : Math.trunc(value),
    },
  };
}

export function attrFloat(key: string, value: number): Attr {
  return { key, value: { kind: "float", value } };
}

export function attrBool(key: string, value: boolean): Attr {
  return { key, value: { kind: "bool", value } };
}

/** Truncates `s` to at most `maxBytes` UTF-8 bytes without splitting code points. */
export function cutUtf8Bytes(s: string, maxBytes: number): string {
  if (s.length * 3 <= maxBytes || Buffer.byteLength(s, "utf8") <= maxBytes) {
    return s;
  }
  let bytes = 0;
  let end = 0;
  for (const ch of s) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) {
      break;
    }
    bytes += chBytes;
    end += ch.length;
  }
  return s.slice(0, end);
}

function limitAttr(attr: Attr): Attr {
  if (attr.value.kind !== "string") return attr;
  const limit = attr.key === ATTR_QUERY_TEXT ? MAX_QUERY_TEXT_BYTES : MAX_ATTR_VALUE_BYTES;
  const cut = cutUtf8Bytes(attr.value.value, limit);
  if (cut === attr.value.value) return attr;
  return { key: attr.key, value: { kind: "string", value: cut } };
}

/**
 * Inserts or updates attributes on `list`, enforcing `MAX_ATTRS` and byte length limits.
 * Returns the number of dropped attributes.
 */
export function applyAttrs(list: Attr[], attrs: Iterable<Attr>): number {
  let dropped = 0;
  for (const raw of attrs) {
    if (raw.key.length === 0) continue;
    const attr = limitAttr(raw);
    const existingIdx = list.findIndex((a) => a.key === attr.key);
    if (existingIdx >= 0) {
      list[existingIdx] = attr;
      continue;
    }
    if (list.length >= MAX_ATTRS) {
      dropped++;
      continue;
    }
    list.push(attr);
  }
  return dropped;
}

/** A timestamped event attached to a span (e.g. a use-case conflict `retry`). */
export interface SpanEvent {
  readonly name: string;
  readonly time: Instant;
  readonly attrs: readonly Attr[];
}

/** A causal link to a span in another trace (e.g. a late outbox delivery or scheduled job). */
export interface SpanLink {
  readonly traceId: TraceId;
  readonly spanId: SpanId;
}

/** A finished span passed to `SpanExporter` and captured by `MemoryExporter`. */
export interface CompletedSpan {
  readonly traceId: TraceId;
  readonly spanId: SpanId;
  readonly parentSpanId?: SpanId;
  readonly traceState: string;
  readonly name: string;
  readonly kind: SpanKind;
  readonly startTime: Instant;
  readonly endTime: Instant;
  readonly attrs: readonly Attr[];
  readonly events: readonly SpanEvent[];
  readonly links: readonly SpanLink[];
  readonly status: SpanStatus;
  readonly statusMessage?: string;
  readonly droppedAttrs: number;
  readonly droppedEvents: number;
}

/** Looks up an attribute value by key on a `CompletedSpan`. */
export function findSpanAttr(span: CompletedSpan, key: string): AttrValue | undefined {
  return span.attrs.find((a) => a.key === key)?.value;
}

/** Elapsed wall duration of a `CompletedSpan` in milliseconds. */
export function spanDurationMs(span: CompletedSpan): number {
  return Number(span.endTime) - Number(span.startTime);
}

/**
 * Why a local trace part was kept or discarded (`fw_tracing_parts_total{kept}`, contract §7–§8).
 */
export const KeepReason = {
  NO: "no",
  SHARE: "share",
  CALLER: "caller",
  ASKED: "asked",
  CAPTURE: "capture",
  SLOW: "slow",
  ERROR: "error",
} as const;

export type KeepReason = (typeof KeepReason)[keyof typeof KeepReason];

const KEEP_REASON_RANK: Readonly<Record<KeepReason, number>> = {
  no: 0,
  share: 1,
  caller: 2,
  asked: 3,
  capture: 4,
  slow: 5,
  error: 6,
};

export function keepReasonRank(reason: KeepReason): number {
  return KEEP_REASON_RANK[reason];
}

export function isKeptReason(reason: KeepReason): boolean {
  return reason !== KeepReason.NO;
}

/** Summary of the keep/drop decision made for a local part (or aged group). */
export interface Decision {
  readonly reason: KeepReason;
  readonly spans: number;
  readonly dropped: number;
}

/** Internal seam implemented by `Part` in `tracer.ts`. */
export interface SpanPart {
  readonly recording: boolean;
  readonly traceId: TraceId;
  readonly traceState: string;
  isSampled(): boolean;
  isLive(seq: number): boolean;
  startChild(parent: SpanInner, kind: SpanKind, name: string, attrs?: Iterable<Attr>): Span;
  startLinkedRoot(from: SpanInner, kind: SpanKind, name: string, attrs?: Iterable<Attr>): Span;
  trustCaller(): void;
  setName(seq: number, name: string): void;
  setAttrs(seq: number, attrs: Iterable<Attr>): void;
  addEvent(seq: number, name: string, attrs?: Iterable<Attr>): void;
  markStream(): void;
  raiseMark(reason: KeepReason): void;
  setOk(seq: number): void;
  fail(seq: number, message: string, errorType?: string): void;
  endSpan(seq: number, isRoot: boolean): void;
}

export interface SpanInner {
  readonly part: SpanPart;
  readonly spanId: SpanId;
  readonly seq: number;
  readonly isRoot: boolean;
}

const DNS_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "EAI_NODATA", "EAI_NONAME", "EAI_FAIL"]);
const FILE_CODES = new Set([
  "ENOENT",
  "EACCES",
  "EPERM",
  "EISDIR",
  "ENOTDIR",
  "EEXIST",
  "EMFILE",
  "ENFILE",
  "EROFS",
]);
const NET_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "ERR_SOCKET_CLOSED",
]);

function classifyLeakingError(err: unknown): string | undefined {
  const seen = new Set<unknown>();
  let current: unknown = err;

  while (current !== null && current !== undefined && !seen.has(current)) {
    seen.add(current);

    if (current instanceof Secret) {
      return "[REDACTED]";
    }
    if (current instanceof SyntaxError) {
      return "invalid JSON syntax";
    }
    if (current instanceof URIError) {
      return "URL error";
    }
    if (typeof current === "object") {
      const rec = current as Record<string, unknown>;
      const code = typeof rec["code"] === "string" ? rec["code"] : undefined;
      const syscall = typeof rec["syscall"] === "string" ? rec["syscall"] : undefined;
      const name = typeof rec["name"] === "string" ? rec["name"] : "";
      const message = typeof rec["message"] === "string" ? rec["message"] : "";

      if (code === "ERR_INVALID_URL") {
        return "URL error";
      }
      if (
        (code !== undefined && DNS_CODES.has(code)) ||
        syscall === "getaddrinfo" ||
        syscall === "getnameinfo" ||
        typeof rec["hostname"] === "string"
      ) {
        return "DNS lookup error";
      }
      // Go names the operation ("file open error", "network dial error"), never the path or the address
      if (typeof rec["path"] === "string" || (code !== undefined && FILE_CODES.has(code))) {
        return syscall !== undefined && /^[a-z]{2,12}$/.test(syscall) ? `file ${syscall} error` : "file error";
      }
      if ((code !== undefined && NET_CODES.has(code)) || syscall === "connect") {
        const op = syscall === "connect" ? "dial" : syscall;
        return op !== undefined && /^[a-z]{2,12}$/.test(op) ? `network ${op} error` : "network error";
      }
      if (
        /pg|postgres|sql|database/i.test(name) ||
        (typeof rec["severity"] === "string" && code !== undefined && /^[0-9A-Z]{5}$/.test(code))
      ) {
        return "database error";
      }
      if (name === "TypeError") {
        if (/invalid url/i.test(message)) return "URL error";
        if (/fetch failed/i.test(message)) return "HTTP client error";
      }
      if (code !== undefined && syscall !== undefined) {
        return "I/O error";
      }
      current = rec["cause"];
    } else {
      break;
    }
  }
  return undefined;
}

/**
 * Scrubs messages of known data-leaking JS/Node error types (JSON syntax errors, URL errors,
 * DNS/network/file system errors, database errors, `Secret`s) before recording on a span.
 */
export function safeErrorInfo(err: unknown): { readonly message: string; readonly errorType: string } {
  if (err instanceof Secret) {
    return { message: "[REDACTED]", errorType: "Secret" };
  }
  const scrubbed = classifyLeakingError(err);
  if (err instanceof Error) {
    const ctorName = err.constructor?.name;
    const errorType =
      ctorName && ctorName !== "Error" && ctorName !== "Object"
        ? ctorName
        : err.name || "Error";
    return {
      message: scrubbed ?? err.message,
      errorType,
    };
  }
  return {
    message: scrubbed ?? String(err),
    errorType: typeof err,
  };
}

/** Converts a plain record to typed attributes; integers become `int`, other numbers `float`. */
export function attrsFromRecord(rec: SpanAttributes): Attr[] {
  const out: Attr[] = [];
  for (const key of Object.keys(rec)) {
    const v = rec[key];
    if (v === undefined) continue;
    if (typeof v === "string") out.push(attrStr(key, v));
    else if (typeof v === "boolean") out.push(attrBool(key, v));
    else if (typeof v === "bigint") out.push(attrInt(key, v));
    else out.push(Number.isInteger(v) ? attrInt(key, v) : attrFloat(key, v));
  }
  return out;
}

/**
 * Handle to an active span. Safe to call after `end()` or on a no-op span (all mutations become
 * no-ops).
 */
export class Span implements ActiveSpan {
  readonly #inner: SpanInner | undefined;

  constructor(inner?: SpanInner) {
    this.#inner = inner;
  }

  static noop(): Span {
    return NOOP_SPAN;
  }

  /** @internal */
  _inner(): SpanInner | undefined {
    return this.#inner;
  }

  /**
   * Returns the W3C `SpanContext` of this span (`INVALID_SPAN_CONTEXT` for a no-op span).
   * `sampled` reflects whether this span's local part is already known to be kept.
   */
  context(): SpanContext {
    if (this.#inner === undefined) return INVALID_SPAN_CONTEXT;
    return {
      traceId: this.#inner.part.traceId,
      spanId: this.#inner.spanId,
      sampled: this.#inner.part.isSampled(),
      traceState: this.#inner.part.traceState,
    };
  }

  /** Reports whether this span is actively recording attributes, events, and timing. */
  isRecording(): boolean {
    if (this.#inner === undefined) return false;
    if (!this.#inner.part.recording || this.#inner.seq === 0) return false;
    return this.#inner.part.isLive(this.#inner.seq);
  }

  /** Renames the span while live (e.g. once an HTTP route pattern is matched). */
  setName(name: string): void {
    if (this.#inner === undefined || !this.#inner.part.recording || this.#inner.seq === 0) return;
    this.#inner.part.setName(this.#inner.seq, name);
  }

  /** Sets one attribute on the span, replacing any existing attribute with the same key. */
  setAttr(attr: Attr): void {
    this.setAttrs([attr]);
  }

  /** Sets multiple attributes on the span, enforcing `MAX_ATTRS` and byte length limits. */
  setAttrs(attrs: Iterable<Attr>): void {
    if (this.#inner === undefined || !this.#inner.part.recording || this.#inner.seq === 0) return;
    this.#inner.part.setAttrs(this.#inner.seq, attrs);
  }

  /** Records a timestamped event on this span, up to `MAX_EVENTS`. */
  addEvent(name: string, attrs?: Iterable<Attr>): void {
    if (this.#inner === undefined || !this.#inner.part.recording || this.#inner.seq === 0) return;
    this.#inner.part.addEvent(this.#inner.seq, name, attrs);
  }

  /** Marks the local part as a long-lived stream (e.g. SSE), exempting it from the slow rule. */
  markStream(): void {
    if (this.#inner === undefined) return;
    this.#inner.part.markStream();
  }

  /**
   * Raises the part's keep reason while it runs (`share`, `caller`, `asked`, `capture`).
   * `slow` and `error` are decided automatically and ignored here.
   */
  keep(reason: KeepReason): void {
    if (this.#inner === undefined) return;
    if (
      reason === KeepReason.SHARE ||
      reason === KeepReason.CALLER ||
      reason === KeepReason.ASKED ||
      reason === KeepReason.CAPTURE
    ) {
      this.#inner.part.raiseMark(reason);
    }
  }

  /** Marks the span status as `OK` unless it has already failed. */
  setOk(): void {
    if (this.#inner === undefined || !this.#inner.part.recording || this.#inner.seq === 0) return;
    this.#inner.part.setOk(this.#inner.seq);
  }

  /**
   * Marks this span as `ERROR` with a message truncated to 200 UTF-8 bytes, and marks the local
   * part as failed (ensuring the entire part is kept).
   */
  fail(message: string | Error): void {
    if (this.#inner === undefined || !this.#inner.part.recording || this.#inner.seq === 0) return;
    // an error object is scrubbed as `failError` does; a string is the caller's own text (Go's FailWith)
    if (typeof message !== "string") {
      this.failError(message);
      return;
    }
    this.#inner.part.fail(this.#inner.seq, message);
  }

  /** Like `fail`, also setting the `error.type` attribute. */
  failWithType(message: string, errorType: string): void {
    if (this.#inner === undefined || !this.#inner.part.recording || this.#inner.seq === 0) return;
    this.#inner.part.fail(this.#inner.seq, message, errorType);
  }

  /**
   * Marks the span as failed from a JS/Node error, scrubbing messages of known data-leaking
   * error types before recording on the span while preserving `error.type`.
   */
  failError(error: unknown): void {
    if (this.#inner === undefined || !this.#inner.part.recording || this.#inner.seq === 0) return;
    const { message, errorType } = safeErrorInfo(error);
    this.#inner.part.fail(this.#inner.seq, message, errorType);
  }

  startChild(kind: SpanKindName, name: string, attrs?: SpanAttributes): Span {
    const inner = this.#inner;
    if (inner === undefined) return Span.noop();
    return inner.part.startChild(inner, kind, name, attrs === undefined ? undefined : attrsFromRecord(attrs));
  }

  /** A root of a new trace that links back to this span and is kept when this span's part was. */
  startLinkedRoot(kind: SpanKindName, name: string, attrs?: SpanAttributes): Span {
    const inner = this.#inner;
    if (inner === undefined) return Span.noop();
    return inner.part.startLinkedRoot(inner, kind, name, attrs === undefined ? undefined : attrsFromRecord(attrs));
  }

  setAttributes(attrs: SpanAttributes): void {
    this.setAttrs(attrsFromRecord(attrs));
  }

  recordEvent(name: string, attrs?: SpanAttributes): void {
    this.addEvent(name, attrs === undefined ? undefined : attrsFromRecord(attrs));
  }

  rename(name: string): void {
    this.setName(name);
  }

  markFailed(message: string, errorType?: string): void {
    if (errorType === undefined) this.fail(message);
    else this.failWithType(message, errorType);
  }

  trustCaller(): void {
    if (this.#inner === undefined) return;
    this.#inner.part.trustCaller();
  }

  carrier(use: "call" | "row", nowMs?: number): TraceCarrier | undefined {
    const sc = this.context();
    if (!isValidSpanContext(sc)) return undefined;
    return {
      traceparent: formatTraceparent(sc),
      tracestate: use === "row" ? stateWrittenAt(sc.traceState, nowMs ?? 0) : stateWithoutWrittenAt(sc.traceState),
    };
  }

  /**
   * Ends the span (and any descendant spans still open beneath it).
   * Ending a root span finalizes the local part and runs the keep rule.
   * Calling `end()` more than once is a no-op.
   */
  end(): void {
    if (this.#inner === undefined || !this.#inner.part.recording || this.#inner.seq === 0) return;
    this.#inner.part.endSpan(this.#inner.seq, this.#inner.isRoot);
  }
}

const NOOP_SPAN = new Span(undefined);

/**
 * Executes `fn` with `span` bound as the AsyncLocalStorage active span across synchronous and
 * asynchronous continuations. Does not end `span` on completion.
 */
export function withSpan<T>(span: Span, fn: () => T): T {
  return withActiveSpan(span, fn);
}

/**
 * Returns the `SpanContext` of the current AsyncLocalStorage active span, or `undefined` outside
 * a trace.
 */
export function current(): SpanContext | undefined {
  const span = activeSpan();
  if (!(span instanceof Span)) return undefined;
  const sc = span.context();
  return isValidSpanContext(sc) ? sc : undefined;
}

/**
 * Returns the current AsyncLocalStorage active `Span`, or `undefined` outside a trace.
 */
export function currentSpan(): Span | undefined {
  const span = activeSpan();
  if (!(span instanceof Span)) return undefined;
  return isValidSpanContext(span.context()) ? span : undefined;
}

/**
 * Starts a child `Span` beneath the current AsyncLocalStorage active span.
 * Outside a trace, returns `Span.noop()`.
 */
export function startSpan(
  name: string,
  kind: SpanKind = SpanKind.INTERNAL,
  attrs?: Iterable<Attr>,
): Span {
  const parent = activeSpan();
  const parentInner = parent instanceof Span ? parent._inner() : undefined;
  if (parentInner === undefined) return Span.noop();
  return parentInner.part.startChild(parentInner, kind, name, attrs);
}

export interface TracedOptions {
  readonly kind?: SpanKind;
  readonly attrs?: Iterable<Attr>;
}

/**
 * Starts a child span beneath the current AsyncLocalStorage active span, binds it for the
 * duration of `fn`, and ends it automatically when `fn` completes or rejects.
 */
export async function traced<T>(
  name: string,
  fn: (span: Span) => Promise<T> | T,
  opts?: TracedOptions,
): Promise<T> {
  const span = startSpan(name, opts?.kind ?? SpanKind.INTERNAL, opts?.attrs);
  try {
    return await withSpan(span, () => fn(span));
  } finally {
    span.end();
  }
}

/**
 * Synchronous variant of `traced`.
 */
export function tracedSync<T>(
  name: string,
  fn: (span: Span) => T,
  opts?: TracedOptions,
): T {
  const span = startSpan(name, opts?.kind ?? SpanKind.INTERNAL, opts?.attrs);
  try {
    return withSpan(span, () => fn(span));
  } finally {
    span.end();
  }
}
