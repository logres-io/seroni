import {
  err,
  hasPermission,
  ok,
  permission,
  startupError,
  type Clock,
  type Context,
  type Instant,
  type Logger,
  type Metrics,
  type Permission,
  type Result,
  type StartupError,
} from "@seroni/core";
import { randomIdGenerator, TraceId, type IdGenerator, type SpanId } from "./ids.ts";
import {
  ATTR_ERROR_TYPE,
  ATTR_TRUNCATED,
  applyAttrs,
  attrBool,
  attrStr,
  cutUtf8Bytes,
  isKeptReason,
  KeepReason,
  keepReasonRank,
  MAX_ATTR_VALUE_BYTES,
  MAX_EVENTS,
  Span,
  SpanKind,
  SpanStatus,
  withSpan,
  type Attr,
  type CompletedSpan,
  type Decision,
  type SpanEvent,
  type SpanInner,
  type SpanLink,
  type SpanPart,
} from "./span.ts";
import {
  HEADER_TRACE_KEEP,
  isLateDelivery,
  isValidSpanContext,
  type HeaderSource,
  type SpanContext,
} from "./wire.ts";

/** Built-in operator capture flag key (`docs/contracts/tracing.md` §7). */
export const TRACING_CAPTURE_KEY = "tracing-capture";

/** Default maximum spans buffered in one local part (`tracing.max-spans`, contract §7). */
export const DEFAULT_MAX_SPANS = 512;
/** Default maximum age before an open local part flushes a group (`tracing.max-part-age`: 10m). */
export const DEFAULT_MAX_PART_AGE_MS = 600_000;
/** Default slow-request threshold (`tracing.slow-threshold`: 2s, contract §7). */
export const DEFAULT_SLOW_THRESHOLD_MS = 2_000;
/** Default deterministic head-sampling share (`tracing.sample-ratio`, contract §7). */
export const DEFAULT_SAMPLE_RATIO = 0.1;

/** Callback receiving finished spans for each kept local part (must not block). */
export type SpanSink = (spans: readonly CompletedSpan[]) => void;
/** Callback notified of every keep/drop decision (must not block; feeds metrics). */
export type DecisionHook = (decision: Decision) => void;
/** Predicate checking whether operator capture (`tracing-capture`) is active for a `Context`. */
export type CapturePredicate = (ctx: Context) => boolean;

/** Minimal interface implemented by a feature-flags registry to integrate `tracing-capture`. */
export interface CaptureFlagReader {
  isEnabled(key: string, ctx: Context): boolean;
  tracingCaptureStats(): { readonly clients: number; readonly all: boolean };
}

/** Options configuring a `Tracer`. */
export interface TracerOptions {
  /** Injected application wall clock (required). */
  readonly clock: Clock;
  /** Random/seeded ID generator (defaults to OS CSPRNG). */
  readonly ids?: IdGenerator;
  /** Non-blocking sink for kept spans (`undefined` disables span recording while still propagating IDs). */
  readonly sink?: SpanSink;
  /** Optional hook notified of every part decision. */
  readonly decided?: DecisionHook;
  /** Deterministic head-sampling share in `0.0..=1.0` (default `0.1`). */
  readonly sampleRatio?: number;
  /** Root duration in ms at or above which a non-stream part is kept (`0` disables; default `2000`). */
  readonly slowThresholdMs?: number;
  /** Maximum spans buffered in a single local part (`0` or omitted uses `DEFAULT_MAX_SPANS`). */
  readonly maxSpans?: number;
  /** Maximum age in ms before an open part flushes a partial group (`0` or omitted uses `DEFAULT_MAX_PART_AGE_MS`). */
  readonly maxPartAgeMs?: number;
  /** Optional operator capture predicate (`tracing-capture`). */
  readonly captureWhen?: CapturePredicate;
  /** Optional logger for warning once per unclosed span name (contract §6.2). */
  readonly logger?: Logger;
}

/** Origin and initial attributes for a local root span started by `Tracer.root`. */
export interface RootOptions {
  /** Continues the caller's trace as a child span. */
  readonly parent?: SpanContext;
  /** Starts a fresh trace whose root links back to `link` (late outbox delivery or scheduled job). */
  readonly link?: SpanContext;
  /**
   * Must only be `true` when the caller was authenticated/signed (e.g. a verified dispatch
   * delivery or valid platform service token); only then is incoming `sampled` honoured (§7 rule 6).
   */
  readonly verified?: boolean;
  /** Initial attributes attached to the root span. */
  readonly attrs?: readonly Attr[];
}

/**
 * Applies the contract §5 late-delivery rule to an incoming context: if `incoming.traceState`
 * carries a `fw=t...` timestamp older than 1 hour relative to `now`, links to it in a fresh
 * trace; otherwise continues as a child.
 */
export function rootOptionsFromIncoming(
  incoming: SpanContext | undefined,
  verified: boolean,
  now: Instant,
  attrs?: readonly Attr[],
): RootOptions {
  if (!isValidSpanContext(incoming)) {
    return attrs !== undefined ? { verified, attrs } : { verified };
  }
  if (isLateDelivery(incoming.traceState, now)) {
    return attrs !== undefined
      ? { link: incoming, verified, attrs }
      : { link: incoming, verified };
  }
  return attrs !== undefined
    ? { parent: incoming, verified, attrs }
    : { parent: incoming, verified };
}

interface MutableSpanData {
  readonly traceId: TraceId;
  readonly spanId: SpanId;
  readonly parentSpanId?: SpanId;
  readonly traceState: string;
  name: string;
  readonly kind: SpanKind;
  readonly startTime: Instant;
  endTime: Instant;
  readonly attrs: Attr[];
  readonly events: SpanEvent[];
  readonly links: readonly SpanLink[];
  status: SpanStatus;
  statusMessage?: string;
  droppedAttrs: number;
  droppedEvents: number;
}

interface OpenSpan {
  readonly isRoot: boolean;
  readonly data: MutableSpanData;
}

const TWO_POW_63 = 9223372036854775808; // exact in IEEE-754 float64 (1n << 63n)

class TracerCore {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly sink: SpanSink | undefined;
  readonly decided: DecisionHook | undefined;
  readonly share: bigint;
  readonly all: boolean;
  readonly slowMs: number;
  readonly maxSpans: number;
  readonly maxPartAgeMs: number;
  captureWhen: CapturePredicate | undefined;
  readonly logger: Logger | undefined;
  readonly #warnedUnclosed = new Set<string>();

  constructor(opts: {
    clock: Clock;
    ids: IdGenerator;
    sink: SpanSink | undefined;
    decided: DecisionHook | undefined;
    share: bigint;
    all: boolean;
    slowMs: number;
    maxSpans: number;
    maxPartAgeMs: number;
    captureWhen: CapturePredicate | undefined;
    logger: Logger | undefined;
  }) {
    this.clock = opts.clock;
    this.ids = opts.ids;
    this.sink = opts.sink;
    this.decided = opts.decided;
    this.share = opts.share;
    this.all = opts.all;
    this.slowMs = opts.slowMs;
    this.maxSpans = opts.maxSpans;
    this.maxPartAgeMs = opts.maxPartAgeMs;
    this.captureWhen = opts.captureWhen;
    this.logger = opts.logger;
  }

  now(): Instant {
    return this.clock.now();
  }

  inShare(traceId: TraceId): boolean {
    if (this.all) return true;
    const b = TraceId.toBytes(traceId);
    let low = 0n;
    for (let i = 8; i < 16; i++) {
      low = (low << 8n) | BigInt(b[i]!);
    }
    return (low >> 1n) < this.share;
  }

  deliver(decision: Decision, spans: readonly CompletedSpan[], leftOpen: readonly string[]): void {
    if (leftOpen.length > 0 && this.logger !== undefined) {
      for (const name of leftOpen) {
        if (!this.#warnedUnclosed.has(name)) {
          this.#warnedUnclosed.add(name);
          this.logger.warn(
            "a span was still open when its parent ended; it was ended with it",
            { span: name },
          );
        }
      }
    }
    if (decision.spans === 0 && decision.dropped === 0) return;
    if (this.decided !== undefined) {
      this.decided(decision);
    }
    if (isKeptReason(decision.reason) && spans.length > 0 && this.sink !== undefined) {
      this.sink(spans);
    }
  }
}

class Part implements SpanPart {
  readonly #tracer: TracerCore;
  readonly recording: boolean;
  readonly traceId: TraceId;
  readonly traceState: string;
  #mark: KeepReason;
  #stream = false;
  readonly #callerSampled: boolean;

  #nextSeq = 0;
  readonly #open = new Map<number, OpenSpan>();
  readonly #parentOf = new Map<number, number>();
  #spans: CompletedSpan[] = [];
  #dropped = 0;
  #failed = false;
  #closed = false;
  #groupStart: Instant;

  constructor(
    tracer: TracerCore,
    recording: boolean,
    traceId: TraceId,
    traceState: string,
    initialMark: KeepReason,
    groupStart: Instant,
    callerSampled = false,
  ) {
    this.#callerSampled = callerSampled;
    this.#tracer = tracer;
    this.recording = recording;
    this.traceId = traceId;
    this.traceState = traceState;
    this.#mark = initialMark;
    this.#groupStart = groupStart;
  }

  addRoot(data: MutableSpanData): number {
    const seq = ++this.#nextSeq;
    this.#open.set(seq, { isRoot: true, data });
    return seq;
  }

  isSampled(): boolean {
    return isKeptReason(this.#mark);
  }

  raiseMark(reason: KeepReason): void {
    if (keepReasonRank(reason) > keepReasonRank(this.#mark)) {
      this.#mark = reason;
    }
  }

  markStream(): void {
    this.#stream = true;
  }

  trustCaller(): void {
    if (this.#callerSampled) this.raiseMark(KeepReason.CALLER);
  }

  startLinkedRoot(from: SpanInner, kind: SpanKind, name: string, attrs?: Iterable<Attr>): Span {
    const link: SpanContext = {
      traceId: this.traceId,
      spanId: from.spanId,
      sampled: this.isSampled(),
      traceState: this.traceState,
    };
    return makeRoot(this.#tracer, kind, name, {
      link,
      verified: true,
      ...(attrs !== undefined ? { attrs: [...attrs] } : {}),
    });
  }

  isLive(seq: number): boolean {
    return this.#open.has(seq);
  }

  startChild(parent: SpanInner, kind: SpanKind, name: string, attrs?: Iterable<Attr>): Span {
    const spanId = this.#tracer.ids.spanId();
    if (!this.recording || this.#closed) {
      return new Span({
        part: this,
        spanId,
        seq: 0,
        isRoot: false,
      });
    }

    const now = this.#tracer.now();
    const seq = ++this.#nextSeq;
    if (parent.seq !== 0) {
      this.#parentOf.set(seq, parent.seq);
    }
    const attrList: Attr[] = [];
    const droppedAttrs = attrs !== undefined ? applyAttrs(attrList, attrs) : 0;
    const data: MutableSpanData = {
      traceId: this.traceId,
      spanId,
      parentSpanId: parent.spanId,
      traceState: this.traceState,
      name,
      kind,
      startTime: now,
      endTime: now,
      attrs: attrList,
      events: [],
      links: [],
      status: SpanStatus.UNSET,
      droppedAttrs,
      droppedEvents: 0,
    };
    this.#open.set(seq, { isRoot: false, data });
    return new Span({
      part: this,
      spanId,
      seq,
      isRoot: false,
    });
  }

  setName(seq: number, name: string): void {
    const open = this.#open.get(seq);
    if (open !== undefined) {
      open.data.name = name;
    }
  }

  setAttrs(seq: number, attrs: Iterable<Attr>): void {
    const open = this.#open.get(seq);
    if (open !== undefined) {
      open.data.droppedAttrs += applyAttrs(open.data.attrs, attrs);
    }
  }

  addEvent(seq: number, name: string, attrs?: Iterable<Attr>): void {
    const open = this.#open.get(seq);
    if (open === undefined) return;
    if (open.data.events.length >= MAX_EVENTS) {
      open.data.droppedEvents++;
      return;
    }
    const list: Attr[] = [];
    if (attrs !== undefined) {
      applyAttrs(list, attrs);
    }
    open.data.events.push({
      name,
      time: this.#tracer.now(),
      attrs: list,
    });
  }

  setOk(seq: number): void {
    const open = this.#open.get(seq);
    if (open !== undefined && open.data.status !== SpanStatus.ERROR) {
      open.data.status = SpanStatus.OK;
    }
  }

  fail(seq: number, message: string, errorType?: string): void {
    const open = this.#open.get(seq);
    if (open === undefined) return;
    open.data.status = SpanStatus.ERROR;
    open.data.statusMessage = cutUtf8Bytes(message, MAX_ATTR_VALUE_BYTES);
    if (errorType !== undefined) {
      open.data.droppedAttrs += applyAttrs(open.data.attrs, [attrStr(ATTR_ERROR_TYPE, errorType)]);
    }
    this.#failed = true;
  }

  #isDescendantOf(candidate: number, ancestor: number): boolean {
    let cur = candidate;
    for (;;) {
      const parent = this.#parentOf.get(cur);
      if (parent === undefined) return false;
      if (parent === ancestor) return true;
      cur = parent;
    }
  }

  #finish(seq: number, now: Instant): void {
    const open = this.#open.get(seq);
    if (open === undefined) return;
    this.#open.delete(seq);
    open.data.endTime = now;
    if (open.isRoot && this.#dropped > 0) {
      applyAttrs(open.data.attrs, [attrBool(ATTR_TRUNCATED, true)]);
    }
    if (!open.isRoot && this.#spans.length >= this.#tracer.maxSpans) {
      this.#dropped++;
      return;
    }
    const completed: CompletedSpan = {
      traceId: open.data.traceId,
      spanId: open.data.spanId,
      ...(open.data.parentSpanId !== undefined ? { parentSpanId: open.data.parentSpanId } : {}),
      traceState: open.data.traceState,
      name: open.data.name,
      kind: open.data.kind,
      startTime: open.data.startTime,
      endTime: open.data.endTime,
      attrs: [...open.data.attrs],
      events: [...open.data.events],
      links: [...open.data.links],
      status: open.data.status,
      ...(open.data.statusMessage !== undefined ? { statusMessage: open.data.statusMessage } : {}),
      droppedAttrs: open.data.droppedAttrs,
      droppedEvents: open.data.droppedEvents,
    };
    this.#spans.push(completed);
  }

  #endWithDescendants(seq: number, now: Instant): string[] {
    const descendants: Array<{ readonly seq: number; readonly name: string }> = [];
    for (const [oSeq, open] of this.#open.entries()) {
      if (oSeq !== seq && this.#isDescendantOf(oSeq, seq)) {
        descendants.push({ seq: oSeq, name: open.data.name });
      }
    }
    descendants.sort((a, b) => a.seq - b.seq);
    const leftNames: string[] = [];
    for (const d of descendants) {
      leftNames.push(d.name);
      this.#finish(d.seq, now);
    }
    this.#finish(seq, now);
    return leftNames;
  }

  #computeReason(rootLastedMs: number, rootEnded: boolean): KeepReason {
    if (this.#failed) return KeepReason.ERROR;
    if (
      rootEnded &&
      this.#tracer.slowMs > 0 &&
      rootLastedMs >= this.#tracer.slowMs &&
      !this.#stream
    ) {
      return KeepReason.SLOW;
    }
    return this.#mark;
  }

  #take(reason: KeepReason): { readonly decision: Decision; readonly spans: CompletedSpan[] } {
    const spans = this.#spans;
    const dropped = this.#dropped;
    this.#spans = [];
    this.#dropped = 0;
    return {
      decision: {
        reason,
        spans: spans.length,
        dropped,
      },
      spans,
    };
  }

  endSpan(seq: number, isRoot: boolean): void {
    const open = this.#open.get(seq);
    if (open === undefined) return;
    const now = this.#tracer.now();
    const lastedMs = Number(now) - Number(open.data.startTime);
    const leftOpen = this.#endWithDescendants(seq, now);

    if (isRoot) {
      this.#closed = true;
      const reason = this.#computeReason(lastedMs, true);
      const { decision, spans } = this.#take(reason);
      this.#tracer.deliver(decision, spans, leftOpen);
    } else if (Number(now) - Number(this.#groupStart) >= this.#tracer.maxPartAgeMs) {
      this.#groupStart = now;
      const reason = this.#computeReason(0, false);
      const { decision, spans } = this.#take(reason);
      this.#tracer.deliver(decision, spans, leftOpen);
    } else if (leftOpen.length > 0) {
      this.#tracer.deliver({ reason: KeepReason.NO, spans: 0, dropped: 0 }, [], leftOpen);
    }
  }
}

function makeRoot(core: TracerCore, kind: SpanKind, name: string, opts?: RootOptions): Span {
  const recording = core.sink !== undefined;
  const parent = opts?.parent;
  const link = opts?.link;
  const verified = opts?.verified ?? false;

  let traceId: TraceId;
  let traceState: string;
  let parentSpanId: SpanContext["spanId"] | undefined;

  if (isValidSpanContext(parent)) {
    traceId = parent.traceId;
    traceState = parent.traceState;
    parentSpanId = parent.spanId;
  } else {
    traceId = core.ids.traceId();
    traceState = "";
    parentSpanId = undefined;
  }

  const callerSampled =
    (isValidSpanContext(parent) && parent.sampled) ||
    (isValidSpanContext(link) && link.sampled);

  let initialMark: KeepReason;
  if (callerSampled && verified) {
    initialMark = KeepReason.CALLER;
  } else if (core.inShare(traceId)) {
    initialMark = KeepReason.SHARE;
  } else {
    initialMark = KeepReason.NO;
  }

  const spanId = core.ids.spanId();
  const now = core.now();

  if (!recording) {
    const part = new Part(core, false, traceId, traceState, initialMark, now, callerSampled);
    return new Span({
      part,
      spanId,
      seq: 0,
      isRoot: true,
    });
  }

  const attrList: Attr[] = [];
  const droppedAttrs = opts?.attrs !== undefined ? applyAttrs(attrList, opts.attrs) : 0;
  const links: SpanLink[] = isValidSpanContext(link)
    ? [{ traceId: link.traceId, spanId: link.spanId }]
    : [];

  const data: MutableSpanData = {
    traceId,
    spanId,
    ...(parentSpanId !== undefined ? { parentSpanId } : {}),
    traceState,
    name,
    kind,
    startTime: now,
    endTime: now,
    attrs: attrList,
    events: [],
    links,
    status: SpanStatus.UNSET,
    droppedAttrs,
    droppedEvents: 0,
  };

  const part = new Part(core, true, traceId, traceState, initialMark, now, callerSampled);
  const seq = part.addRoot(data);
  return new Span({
    part,
    spanId,
    seq,
    isRoot: true,
  });
}

/**
 * Application tracer starting local root spans and applying head/tail keep and capture rules.
 * There is no global tracer (contract §1); build one per application and pass it explicitly.
 */
export class Tracer {
  readonly #core: TracerCore;

  private constructor(core: TracerCore) {
    this.#core = core;
  }

  /**
   * Creates a validated `Tracer` from options.
   */
  static create(opts: TracerOptions): Result<Tracer, StartupError> {
    const sampleRatio = opts.sampleRatio ?? DEFAULT_SAMPLE_RATIO;
    if (!Number.isFinite(sampleRatio) || sampleRatio < 0 || sampleRatio > 1) {
      return err(
        startupError([
          {
            module: "tracing",
            key: "tracing.sample-ratio",
            message: "sampleRatio must be between 0.0 and 1.0",
          },
        ]),
      );
    }
    const slowMs = opts.slowThresholdMs ?? DEFAULT_SLOW_THRESHOLD_MS;
    if (!Number.isFinite(slowMs) || slowMs < 0) {
      return err(
        startupError([
          {
            module: "tracing",
            key: "tracing.slow-threshold",
            message: "slowThresholdMs must be non-negative",
          },
        ]),
      );
    }
    const maxSpans =
      opts.maxSpans === undefined || opts.maxSpans === 0 ? DEFAULT_MAX_SPANS : opts.maxSpans;
    if (!Number.isInteger(maxSpans) || maxSpans < 1) {
      return err(
        startupError([
          {
            module: "tracing",
            key: "tracing.max-spans",
            message: "maxSpans must be a positive integer",
          },
        ]),
      );
    }
    const maxPartAgeMs =
      opts.maxPartAgeMs === undefined || opts.maxPartAgeMs === 0
        ? DEFAULT_MAX_PART_AGE_MS
        : opts.maxPartAgeMs;
    if (!Number.isFinite(maxPartAgeMs) || maxPartAgeMs <= 0) {
      return err(
        startupError([
          {
            module: "tracing",
            key: "tracing.max-part-age",
            message: "maxPartAgeMs must be positive",
          },
        ]),
      );
    }

    const all = sampleRatio >= 1.0;
    const share = all ? 1n << 63n : BigInt(Math.floor(sampleRatio * TWO_POW_63));

    return ok(
      new Tracer(
        new TracerCore({
          clock: opts.clock,
          ids: opts.ids ?? randomIdGenerator(),
          sink: opts.sink,
          decided: opts.decided,
          share,
          all,
          slowMs,
          maxSpans,
          maxPartAgeMs,
          captureWhen: opts.captureWhen,
          logger: opts.logger,
        }),
      ),
    );
  }

  /**
   * Creates a non-recording tracer (`tracing.exporter = none`): trace and span IDs are still
   * generated and propagated, but no spans are recorded.
   */
  static noop(clock: Clock, ids?: IdGenerator): Tracer {
    const res = Tracer.create(ids !== undefined ? { clock, ids } : { clock });
    if (!res.ok) {
      throw new Error("default tracer options must be valid");
    }
    return res.value;
  }

  /** Returns the injected clock owned by this tracer. */
  get clock(): Clock {
    return this.#core.clock;
  }

  /** Reports whether this tracer records spans (true when configured with a sink). */
  isRecording(): boolean {
    return this.#core.sink !== undefined;
  }

  /**
   * Reports whether `traceId` falls inside the deterministic head-sampling share (contract §7 rule 3).
   */
  inShare(traceId: TraceId): boolean {
    return this.#core.inShare(traceId);
  }

  /** Replaces the operator capture predicate used by `applyContext`. */
  setCaptureWhen(predicate: CapturePredicate): void {
    this.#core.captureWhen = predicate;
  }

  /**
   * Connects a feature-flag reader for `TRACING_CAPTURE_KEY` (`tracing-capture`) and, when
   * `metrics` is provided, registers `fw_tracing_capture_clients` and `fw_tracing_capture_all`
   * callback gauges (contract §7).
   */
  attachFlags(flags: CaptureFlagReader, metrics?: Metrics): void {
    this.setCaptureWhen((cx) => flags.isEnabled(TRACING_CAPTURE_KEY, cx));
    if (metrics !== undefined) {
      registerCaptureGauges(metrics, flags);
    }
  }

  /**
   * Evaluates the configured `tracing-capture` predicate for `cx` and, if enabled, marks
   * `span`'s local part as `KeepReason.CAPTURE`.
   */
  applyContext(span: Span, cx: Context): void {
    const pred = this.#core.captureWhen;
    if (pred !== undefined && pred(cx)) {
      span.keep(KeepReason.CAPTURE);
    }
  }

  /**
   * Starts a new local root span (an incoming HTTP request, dispatch delivery, job firing, or
   * background loop run). Pair with `withSpan` + `span.end()`, or prefer `inRoot`.
   */
  root(kind: SpanKind, name: string, opts?: RootOptions): Span {
    return makeRoot(this.#core, kind, name, opts);
  }

  /**
   * Starts a root span, binds it in AsyncLocalStorage for `fn`, and ends it automatically when
   * `fn` completes or rejects.
   */
  async inRoot<T>(
    kind: SpanKind,
    name: string,
    opts: RootOptions | undefined,
    fn: (span: Span) => Promise<T> | T,
  ): Promise<T> {
    const span = this.root(kind, name, opts);
    try {
      return await withSpan(span, () => fn(span));
    } finally {
      span.end();
    }
  }

  /** Starts a child span directly beneath an explicit `parent` span. */
  startChild(parent: Span, kind: SpanKind, name: string, attrs?: Iterable<Attr>): Span {
    const parentInner = parent._inner();
    if (parentInner === undefined) return Span.noop();
    return parentInner.part.startChild(parentInner, kind, name, attrs);
  }
}

/**
 * Registers the `fw_tracing_capture_clients` and `fw_tracing_capture_all` callback gauges on
 * `metrics` backed by `flags.tracingCaptureStats()` (contract §7).
 */
export function registerCaptureGauges(metrics: Metrics, flags: CaptureFlagReader): void {
  metrics.callbackGauge(
    "fw_tracing_capture_clients",
    "Clients the tracing-capture flag is switched on for by a client override.",
    () => flags.tracingCaptureStats().clients,
  );
  metrics.callbackGauge(
    "fw_tracing_capture_all",
    "1 when the tracing-capture flag is on for every client, else 0.",
    () => (flags.tracingCaptureStats().all ? 1 : 0),
  );
}

/**
 * Returns the permission `{application}:admin:tracing:capture` required to honour
 * `X-Trace-Keep: 1` (contract §7 rule 5).
 */
export function capturePermission(application: string): Result<Permission, string> {
  try {
    return ok(permission(`${application}:admin:tracing:capture`));
  } catch (e: unknown) {
    return err(e instanceof Error ? e.message : String(e));
  }
}

function getTraceKeepValue(headers: HeaderSource): string | undefined {
  if (headers instanceof Headers) {
    return headers.get(HEADER_TRACE_KEEP) ?? undefined;
  }
  if (Symbol.iterator in headers) {
    for (const [k, v] of headers as Iterable<readonly [string, string]>) {
      if (k.toLowerCase() === HEADER_TRACE_KEEP) return v;
    }
    return undefined;
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === HEADER_TRACE_KEEP && v !== undefined) {
      return Array.isArray(v) ? v[0] : (v as string);
    }
  }
  return undefined;
}

/**
 * Applies contract §7 rule 5: if `headers` contains `X-Trace-Keep: 1` and `cx` holds
 * `{application}:admin:tracing:capture`, marks `span` with `KeepReason.ASKED`.
 */
export function applyTraceKeep(
  span: Span,
  headers: HeaderSource,
  cx: Context,
  application: string | undefined,
): void {
  if (application === undefined || application.length === 0) return;
  const raw = getTraceKeepValue(headers);
  if (raw === undefined || raw.trim() !== "1") return;
  const perm = capturePermission(application);
  if (perm.ok && hasPermission(cx, perm.value)) {
    span.keep(KeepReason.ASKED);
  }
}
