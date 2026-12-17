import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The seam between the framework's packages and tracing (`docs/contracts/tracing.md` section 6.1).
 * The base packages make their spans through these helpers and never import `@seroni/trace`, whose
 * `Span` implements `ActiveSpan` and shares the one storage below. With no active span every
 * helper does next to nothing and changes nothing.
 */

export type SpanKindName = "INTERNAL" | "SERVER" | "CLIENT" | "PRODUCER" | "CONSUMER";

export const SPAN_KINDS: Readonly<Record<SpanKindName, SpanKindName>> = {
  INTERNAL: "INTERNAL",
  SERVER: "SERVER",
  CLIENT: "CLIENT",
  PRODUCER: "PRODUCER",
  CONSUMER: "CONSUMER",
};

export type SpanAttrValue = string | number | bigint | boolean;
/** An `undefined` value is skipped. Never put a bound value, a body, a query string or an error's text here. */
export type SpanAttributes = Readonly<Record<string, SpanAttrValue | undefined>>;

/** What travels to another process: the `traceparent` and `tracestate` values. */
export interface TraceCarrier {
  readonly traceparent: string;
  readonly tracestate: string;
}

export interface ActiveSpan {
  isRecording(): boolean;
  /** A child span; it is not bound as the active one (see `withActiveSpan`). */
  startChild(kind: SpanKindName, name: string, attrs?: SpanAttributes): ActiveSpan;
  /** A root of a new trace that links to this span, kept when this span's part was (a job outliving its request). */
  startLinkedRoot(kind: SpanKindName, name: string, attrs?: SpanAttributes): ActiveSpan;
  setAttributes(attrs: SpanAttributes): void;
  recordEvent(name: string, attrs?: SpanAttributes): void;
  rename(name: string): void;
  /** `message` is fixed by the framework, never an error's own text; `errorType` is `error.type`. */
  markFailed(message: string, errorType?: string): void;
  /** The caller was verified (a signature passed): its `sampled` flag is honoured (contract section 7 rule 6). */
  trustCaller(): void;
  /** The request or run this span belongs to is a long-lived stream, so its length does not count as slow. */
  markStream(): void;
  /** `"call"` for an outgoing request (no `fw` entry), `"row"` for an outbox row written at `nowMs`. */
  carrier(use: "call" | "row", nowMs?: number): TraceCarrier | undefined;
  end(): void;
}

/** Starts the local roots that have no active span: a loop run. Set by `buildTracing`. */
export interface SpanRoots {
  root(kind: SpanKindName, name: string, attrs?: SpanAttributes): ActiveSpan;
}

/** Settings `buildTracing` hands to the packages that make spans. Read live, so the order of building does not matter. */
export interface SpanControl {
  /** `tracing.database`: false turns the statement spans off and leaves the metrics. */
  databaseStatements: boolean;
  roots: SpanRoots | undefined;
}

export function createSpanControl(): SpanControl {
  return { databaseStatements: true, roots: undefined };
}

const storage = new AsyncLocalStorage<ActiveSpan>();

export function activeSpan(): ActiveSpan | undefined {
  return storage.getStore();
}

/** Binds `span` as the active one for `fn` and everything it continues into. Does not end it. */
export function withActiveSpan<T>(span: ActiveSpan, fn: () => T): T {
  return storage.run(span, fn);
}

/** Runs `fn` with no active span (a loop started inside a request must not inherit the request's trace). */
export function withoutActiveSpan<T>(fn: () => T): T {
  return storage.exit(fn);
}

/** A child span beneath the active one, or `undefined` outside a trace. The caller ends it. */
export function startChildSpan(
  kind: SpanKindName,
  name: string,
  attrs?: SpanAttributes,
): ActiveSpan | undefined {
  const parent = storage.getStore();
  return parent === undefined ? undefined : parent.startChild(kind, name, attrs);
}

function errorTypeOf(e: unknown): string {
  if (e instanceof Error) {
    const ctor = e.constructor?.name;
    return ctor !== undefined && ctor !== "" && ctor !== "Error" ? ctor : e.name || "Error";
  }
  return typeof e;
}

function isThenable(v: unknown): v is PromiseLike<unknown> {
  return v !== null && typeof v === "object" && typeof (v as { then?: unknown }).then === "function";
}

/**
 * Runs `fn` inside a child span of the active span, bound for the call and ended when it returns,
 * resolves, throws or rejects. A throw marks the span failed with the fixed message
 * `the operation failed`; an expected outcome is not a throw, so `fn` records it on the span it is given.
 * Outside a trace `fn` runs with `undefined` and nothing else happens.
 */
export function childSpan<R>(
  kind: SpanKindName,
  name: string,
  attrs: SpanAttributes | undefined,
  fn: (span: ActiveSpan | undefined) => R,
): R {
  const parent = storage.getStore();
  if (parent === undefined) return fn(undefined);
  const span = parent.startChild(kind, name, attrs);
  let result: R;
  try {
    result = storage.run(span, () => fn(span));
  } catch (e: unknown) {
    span.markFailed("the operation failed", errorTypeOf(e));
    span.end();
    throw e;
  }
  if (isThenable(result)) {
    return result.then(
      (v) => {
        span.end();
        return v;
      },
      (e: unknown) => {
        span.markFailed("the operation failed", errorTypeOf(e));
        span.end();
        throw e;
      },
    ) as R;
  }
  span.end();
  return result;
}

/** The turn of one client inside a loop run or a request (`client turn`, contract section 6.1). */
export function clientTurn<R>(
  client: string,
  correlation: string,
  fn: (span: ActiveSpan | undefined) => R,
): R {
  return childSpan("INTERNAL", "client turn", { "fw.client": client, "fw.correlation_id": correlation }, fn);
}

/** Honours the caller's `sampled` flag on the active request span: call it once a signature or a platform token was verified. */
export function trustVerifiedCaller(): void {
  storage.getStore()?.trustCaller();
}

/** The type name recorded as `error.type` for a thrown value; never its message. */
export function spanErrorType(e: unknown): string {
  return errorTypeOf(e);
}
