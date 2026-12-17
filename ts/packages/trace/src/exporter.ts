import {
  err,
  ok,
  type Clock,
  type CounterFamily,
  type Instant,
  type Logger,
  type Metrics,
  type Result,
  type TimerFamily,
} from "@seroni/core";
import { SpanId } from "./ids.ts";
import {
  spanDurationMs,
  spanKindOtlpCode,
  SpanStatus,
  type Attr,
  type CompletedSpan,
} from "./span.ts";
import type { SpanSink } from "./tracer.ts";

/** Default bounded export queue capacity (`tracing.queue-size`, contract §8). */
export const DEFAULT_QUEUE_SIZE = 2048;
/** Default maximum spans per exported batch (contract §8). */
export const DEFAULT_BATCH_SIZE = 512;
/** Default periodic flush interval (`tracing.export-interval`: 5s, contract §8). */
export const DEFAULT_EXPORT_INTERVAL_MS = 5_000;
/** Default per-batch export timeout (10s). */
export const DEFAULT_EXPORT_TIMEOUT_MS = 10_000;
/** Default initial retry backoff in ms (doubled for the second retry). */
export const DEFAULT_BACKOFF_MS = 500;

/** Number of retries after a failed export attempt (contract §8: retried twice). */
export const SEND_RETRIES = 2;
/** Number of consecutive failed batches after which the `tracing` health check reports down. */
export const FAILING_AFTER = 3;

/** `fw_tracing_spans_total{result}` label for exported spans. */
export const RESULT_EXPORTED = "exported";
/** `fw_tracing_spans_total{result}` label for spans discarded by the keep rule. */
export const RESULT_NOT_KEPT = "not_kept";
/** `fw_tracing_spans_total{result}` label for spans dropped due to a full or closed queue. */
export const RESULT_DROPPED_QUEUE = "dropped_queue";
/** `fw_tracing_spans_total{result}` label for spans dropped after exhausting export retries. */
export const RESULT_DROPPED_SEND = "dropped_send";
/** `fw_tracing_spans_total{result}` label for spans dropped for exceeding `tracing.max-spans`. */
export const RESULT_DROPPED_PART_LIMIT = "dropped_part_limit";

const OTLP_DEFAULT_PATH = "/v1/traces";
const OTLP_SCOPE_NAME = "github.com/flowcatalyst/framework";

/**
 * Errors produced when configuring or running a `SpanExporter`.
 * Messages never repeat the configured collector endpoint URL or header secrets.
 */
export type ExportError =
  | { readonly kind: "invalid-endpoint"; readonly message: string }
  | { readonly kind: "build-request"; readonly message: string }
  | { readonly kind: "transport"; readonly message: string }
  | { readonly kind: "http-status"; readonly status: number; readonly message: string }
  | { readonly kind: "other"; readonly message: string };

/** Destination for batches of kept `CompletedSpan`s (contract §8). */
export interface SpanExporter {
  export(spans: readonly CompletedSpan[], signal?: AbortSignal): Promise<Result<void, ExportError>>;
  shutdown(): Promise<Result<void, ExportError>>;
}

/**
 * In-memory `SpanExporter` and synchronous test recorder capturing all exported `CompletedSpan`s.
 */
export class MemoryExporter implements SpanExporter {
  readonly #batches: CompletedSpan[][] = [];
  #shutdown = false;

  spans(): CompletedSpan[] {
    const out: CompletedSpan[] = [];
    for (const batch of this.#batches) {
      for (const s of batch) {
        out.push(s);
      }
    }
    return out;
  }

  batches(): readonly (readonly CompletedSpan[])[] {
    return this.#batches.map((b) => [...b]);
  }

  find(name: string): CompletedSpan | undefined {
    for (const batch of this.#batches) {
      const hit = batch.find((s) => s.name === name);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }

  clear(): void {
    this.#batches.length = 0;
  }

  isShutdown(): boolean {
    return this.#shutdown;
  }

  /**
   * Returns a synchronous `SpanSink` that appends kept parts directly to this recorder
   * (convenient for unit tests without a background `ExportQueue`).
   */
  sink(): SpanSink {
    return (spans) => {
      if (spans.length > 0) {
        this.#batches.push([...spans]);
      }
    };
  }

  async export(spans: readonly CompletedSpan[]): Promise<Result<void, ExportError>> {
    if (spans.length > 0) {
      this.#batches.push([...spans]);
    }
    return ok(undefined);
  }

  async shutdown(): Promise<Result<void, ExportError>> {
    this.#shutdown = true;
    return ok(undefined);
  }
}

/** Alias for `MemoryExporter` for test code. */
export type Recorder = MemoryExporter;

/**
 * Exporter that writes each finished span as one DEBUG log line (`tracing.exporter = log`,
 * allowed in `local` and `test` environments only, contract §8).
 */
export class LogExporter implements SpanExporter {
  readonly #logger: Logger;

  constructor(logger: Logger) {
    this.#logger = logger;
  }

  async export(spans: readonly CompletedSpan[]): Promise<Result<void, ExportError>> {
    for (const s of spans) {
      this.#logger.debug("span", {
        span: s.name,
        kind: s.kind,
        trace_id: s.traceId,
        span_id: s.spanId,
        parent_span_id: s.parentSpanId ?? "",
        took_ms: spanDurationMs(s),
        status: s.status,
        error: s.statusMessage ?? "",
      });
    }
    return ok(undefined);
  }

  async shutdown(): Promise<Result<void, ExportError>> {
    return ok(undefined);
  }
}

export type CountedHook = (result: string, count: number) => void;
export type TimedHook = (durationMs: number) => void;

export interface QueueOptions {
  readonly exporter: SpanExporter;
  readonly clock: Clock;
  readonly maxQueue?: number;
  readonly batchSize?: number;
  readonly exportIntervalMs?: number;
  readonly exportTimeoutMs?: number;
  readonly backoffMs?: number;
  readonly metrics?: Metrics;
  readonly logger?: Logger;
  readonly counted?: CountedHook;
  readonly timed?: TimedHook;
}

interface QueueMetrics {
  readonly spansTotal: CounterFamily;
  readonly droppedSpansTotal: CounterFamily;
  readonly exportDuration: TimerFamily;
}

function registerQueueMetrics(metrics: Metrics): QueueMetrics {
  return {
    spansTotal: metrics.counter(
      "fw_tracing_spans_total",
      "Spans by what became of them.",
      "result",
    ),
    droppedSpansTotal: metrics.counter(
      "fw_tracing_dropped_spans_total",
      "Spans dropped because the bounded export queue was full or export failed.",
    ),
    exportDuration: metrics.timer(
      "fw_tracing_export_duration_seconds",
      "Time one export of spans took.",
    ),
  };
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

/**
 * Non-blocking bounded export queue sitting between `Tracer` and a `SpanExporter` (contract §8).
 *
 * `keep()` never blocks: overflow spans are dropped immediately and recorded in
 * `fw_tracing_dropped_spans_total` and `fw_tracing_spans_total{result="dropped_queue"}`.
 */
export class ExportQueue {
  readonly #exporter: SpanExporter;
  readonly #clock: Clock;
  readonly #maxQueue: number;
  readonly #batchSize: number;
  readonly #exportIntervalMs: number;
  readonly #exportTimeoutMs: number;
  readonly #backoffMs: number;
  readonly #metrics: QueueMetrics | undefined;
  readonly #logger: Logger | undefined;
  readonly #counted: CountedHook | undefined;
  readonly #timed: TimedHook | undefined;

  readonly #buf: CompletedSpan[] = [];
  #closed = false;
  #consecutiveFailures = 0;
  #timer: ReturnType<typeof setInterval> | undefined;
  #draining: Promise<void> | undefined;
  #drainAgain = false;

  constructor(opts: QueueOptions) {
    this.#exporter = opts.exporter;
    this.#clock = opts.clock;
    this.#maxQueue =
      opts.maxQueue === undefined || opts.maxQueue === 0 ? DEFAULT_QUEUE_SIZE : opts.maxQueue;
    this.#batchSize =
      opts.batchSize === undefined || opts.batchSize === 0 ? DEFAULT_BATCH_SIZE : opts.batchSize;
    this.#exportIntervalMs =
      opts.exportIntervalMs === undefined || opts.exportIntervalMs === 0
        ? DEFAULT_EXPORT_INTERVAL_MS
        : opts.exportIntervalMs;
    this.#exportTimeoutMs =
      opts.exportTimeoutMs === undefined || opts.exportTimeoutMs === 0
        ? DEFAULT_EXPORT_TIMEOUT_MS
        : opts.exportTimeoutMs;
    this.#backoffMs =
      opts.backoffMs === undefined ? DEFAULT_BACKOFF_MS : opts.backoffMs;
    this.#metrics = opts.metrics !== undefined ? registerQueueMetrics(opts.metrics) : undefined;
    this.#logger = opts.logger;
    this.#counted = opts.counted;
    this.#timed = opts.timed;
  }

  /** Returns a `SpanSink` forwarding kept parts into `keep()`. */
  sink(): SpanSink {
    return (spans) => this.keep(spans);
  }

  /**
   * Enqueues kept spans without blocking. Spans that do not fit in `maxQueue` (or arrive after
   * `close()`) are dropped immediately and counted.
   */
  keep(spans: readonly CompletedSpan[]): void {
    if (spans.length === 0) return;

    if (this.#closed) {
      this.#recordCount(RESULT_DROPPED_QUEUE, spans.length);
      return;
    }

    const avail = Math.max(0, this.#maxQueue - this.#buf.length);
    const fit = Math.min(spans.length, avail);
    for (let i = 0; i < fit; i++) {
      this.#buf.push(spans[i]!);
    }
    const dropped = spans.length - fit;
    if (dropped > 0) {
      this.#recordCount(RESULT_DROPPED_QUEUE, dropped);
    }
    if (this.#buf.length >= this.#batchSize) {
      void this.flush();
    }
  }

  /** Returns the number of spans currently waiting in the queue. */
  queuedLen(): number {
    return this.#buf.length;
  }

  /**
   * Reports whether the last `FAILING_AFTER` (3) batches in a row failed to export
   * (used by the informational `tracing` health check, contract §8).
   */
  isFailing(): boolean {
    return this.#consecutiveFailures >= FAILING_AFTER;
  }

  /** Starts the periodic background flush interval. Idempotent. */
  start(): void {
    if (this.#timer !== undefined || this.#closed) return;
    this.#timer = setInterval(() => {
      if (this.#buf.length > 0) {
        void this.flush();
      }
    }, this.#exportIntervalMs);
    this.#timer.unref?.();
  }

  /** Stops the periodic background flush interval without draining. */
  stop(): void {
    if (this.#timer !== undefined) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
  }

  /** Drains all currently queued spans in batches up to `batchSize`. */
  async flush(): Promise<void> {
    if (this.#draining !== undefined) {
      this.#drainAgain = true;
      await this.#draining;
      return;
    }
    this.#draining = this.#drainLoop();
    try {
      await this.#draining;
    } finally {
      this.#draining = undefined;
    }
  }

  /**
   * Marks the queue closed (dropping subsequent `keep()` calls), stops the periodic timer,
   * flushes all remaining buffered spans, and shuts down the underlying `SpanExporter`.
   */
  async close(): Promise<Result<void, ExportError>> {
    this.#closed = true;
    this.stop();
    await this.flush();
    return this.#exporter.shutdown();
  }

  async #drainLoop(): Promise<void> {
    do {
      this.#drainAgain = false;
      for (;;) {
        const batch = this.#takeBatch();
        if (batch.length === 0) break;
        await this.#sendBatch(batch);
      }
    } while (this.#drainAgain && this.#buf.length > 0);
  }

  #takeBatch(): CompletedSpan[] {
    if (this.#buf.length === 0) return [];
    const n = Math.min(this.#buf.length, this.#batchSize);
    return this.#buf.splice(0, n);
  }

  async #sendBatch(batch: readonly CompletedSpan[]): Promise<void> {
    let lastErr: ExportError | undefined;
    for (let attempt = 0; attempt <= SEND_RETRIES; attempt++) {
      const start = this.#clock.monotonicMs();
      const res = await this.#exportWithTimeout(batch);
      const elapsedMs = Math.max(0, this.#clock.monotonicMs() - start);
      this.#recordTiming(elapsedMs);

      if (res.ok) {
        this.#consecutiveFailures = 0;
        this.#recordCount(RESULT_EXPORTED, batch.length);
        return;
      }
      lastErr = res.error;
      if (attempt < SEND_RETRIES) {
        const waitMs = this.#backoffMs * (1 << attempt);
        await sleepMs(waitMs);
      }
    }

    this.#consecutiveFailures++;
    this.#recordCount(RESULT_DROPPED_SEND, batch.length);
    if (lastErr !== undefined && this.#logger !== undefined) {
      this.#logger.warn("spans could not be exported and were dropped", {
        spans: batch.length,
        error: lastErr.message,
      });
    }
  }

  async #exportWithTimeout(batch: readonly CompletedSpan[]): Promise<Result<void, ExportError>> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<Result<void, ExportError>>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(err({ kind: "transport", message: "trace: the collector could not be reached: export timed out" }));
      }, this.#exportTimeoutMs);
      timer.unref?.();
    });

    try {
      return await Promise.race([
        this.#exporter.export(batch, controller.signal).catch((e: unknown) =>
          err<ExportError>({
            kind: "transport",
            message: `trace: the collector could not be reached: ${e instanceof Error ? e.name : "Error"}`,
          }),
        ),
        timeoutPromise,
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  #recordCount(result: string, count: number): void {
    if (count === 0) return;
    if (this.#metrics !== undefined) {
      this.#metrics.spansTotal.labels(result).inc(count);
      if (result === RESULT_DROPPED_QUEUE || result === RESULT_DROPPED_SEND) {
        this.#metrics.droppedSpansTotal.inc(count);
      }
    }
    if (this.#counted !== undefined) {
      this.#counted(result, count);
    }
  }

  #recordTiming(durationMs: number): void {
    if (this.#metrics !== undefined) {
      this.#metrics.exportDuration.recordMs(durationMs);
    }
    if (this.#timed !== undefined) {
      this.#timed(durationMs);
    }
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface OtlpOptions {
  /**
   * Collector absolute `http` or `https` URL (no userinfo, query, or fragment; `/v1/traces`
   * is appended when the path is empty or `/`).
   */
  readonly endpoint: string;
  /** Optional secret headers (e.g. collector API key) sent on every export request. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Resource attributes (`service.name`, `service.version`, `deployment.environment.name`, `service.instance.id`). */
  readonly resource?: readonly Attr[];
  /** Per-request timeout in ms (defaults to `DEFAULT_EXPORT_TIMEOUT_MS`). */
  readonly timeoutMs?: number;
  /** Optional custom `fetch` implementation (defaults to `globalThis.fetch`). */
  readonly fetch?: FetchLike;
}

/**
 * Validates and normalizes an OTLP HTTP endpoint URL (contract §8).
 * Errors never repeat the raw endpoint string.
 */
export function validateOtlpEndpoint(raw: string): Result<string, ExportError> {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return err({
      kind: "invalid-endpoint",
      message: "trace: the OTLP endpoint must be an absolute http or https URL",
    });
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.hostname.length === 0) {
    return err({
      kind: "invalid-endpoint",
      message: "trace: the OTLP endpoint must be an absolute http or https URL",
    });
  }
  // Check raw authority for bare "@" as well as parsed username/password, and raw string for "?"/"#"
  const afterScheme = raw.slice(parsed.protocol.length + 2);
  const firstSlash = afterScheme.indexOf("/");
  const authority = firstSlash >= 0 ? afterScheme.slice(0, firstSlash) : afterScheme;
  if (
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    authority.includes("@") ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0 ||
    raw.includes("?") ||
    raw.includes("#")
  ) {
    return err({
      kind: "invalid-endpoint",
      message: "trace: the OTLP endpoint must carry no user, query or fragment",
    });
  }
  if (parsed.pathname === "" || parsed.pathname === "/") {
    parsed.pathname = OTLP_DEFAULT_PATH;
  }
  return ok(parsed.toString());
}

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * OTLP/HTTP JSON (`v1/traces`) `SpanExporter` using standard `fetch` (contract §8).
 * Its own HTTP requests are never traced.
 */
export class OtlpHttpExporter implements SpanExporter {
  readonly #url: string;
  readonly #headers: ReadonlyArray<readonly [string, string]>;
  readonly #resource: readonly Attr[];
  readonly #timeoutMs: number;
  readonly #fetchFn: FetchLike;

  private constructor(
    url: string,
    headers: ReadonlyArray<readonly [string, string]>,
    resource: readonly Attr[],
    timeoutMs: number,
    fetchFn: FetchLike,
  ) {
    this.#url = url;
    this.#headers = headers;
    this.#resource = resource;
    this.#timeoutMs = timeoutMs;
    this.#fetchFn = fetchFn;
  }

  static create(opts: OtlpOptions): Result<OtlpHttpExporter, ExportError> {
    const urlRes = validateOtlpEndpoint(opts.endpoint);
    if (!urlRes.ok) return urlRes;

    const headerList: Array<readonly [string, string]> = [];
    if (opts.headers !== undefined) {
      for (const [k, v] of Object.entries(opts.headers)) {
        if (!HEADER_NAME_RE.test(k) || v.includes("\r") || v.includes("\n")) {
          return err({
            kind: "build-request",
            message: "trace: the OTLP request could not be built",
          });
        }
        headerList.push([k, v]);
      }
    }

    const timeoutMs =
      opts.timeoutMs === undefined || opts.timeoutMs <= 0
        ? DEFAULT_EXPORT_TIMEOUT_MS
        : opts.timeoutMs;
    const fetchFn: FetchLike = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));

    return ok(
      new OtlpHttpExporter(
        urlRes.value,
        headerList,
        opts.resource ? [...opts.resource] : [],
        timeoutMs,
        fetchFn,
      ),
    );
  }

  /** Returns the normalized collector URL (with `/v1/traces` appended when path was empty). */
  get endpoint(): string {
    return this.#url;
  }

  async export(
    spans: readonly CompletedSpan[],
    signal?: AbortSignal,
  ): Promise<Result<void, ExportError>> {
    if (spans.length === 0) return ok(undefined);

    const body = encodeOtlp(this.#resource, spans);
    const headers = new Headers();
    for (const [k, v] of this.#headers) {
      headers.set(k, v);
    }
    headers.set("Content-Type", "application/json");

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.#timeoutMs);
    timer.unref?.();

    const onCallerAbort = (): void => {
      controller.abort();
    };
    if (signal !== undefined) {
      if (signal.aborted) {
        clearTimeout(timer);
        return err({
          kind: "transport",
          message: "trace: the collector could not be reached: aborted",
        });
      }
      signal.addEventListener("abort", onCallerAbort, { once: true });
    }

    try {
      const resp = await this.#fetchFn(this.#url, {
        method: "POST",
        headers,
        body,
        signal: controller.signal,
      });
      // Drain body for connection reuse, ignoring read errors.
      await resp.arrayBuffer().catch(() => undefined);
      if (resp.status < 200 || resp.status > 299) {
        return err({
          kind: "http-status",
          status: resp.status,
          message: `trace: the collector answered ${resp.status}`,
        });
      }
      return ok(undefined);
    } catch (e: unknown) {
      // Never include the endpoint URL or raw transport message that might quote the URL.
      let reason = "transport error";
      if (timedOut) {
        reason = "timeout";
      } else if (signal?.aborted) {
        reason = "aborted";
      } else if (e instanceof Error) {
        const code = (e as { code?: unknown }).code;
        if (typeof code === "string" && code.length > 0) {
          reason = code;
        } else if (e.cause && typeof e.cause === "object") {
          const causeCode = (e.cause as { code?: unknown }).code;
          if (typeof causeCode === "string" && causeCode.length > 0) {
            reason = causeCode;
          } else {
            reason = e.name || "Error";
          }
        } else {
          reason = e.name || "Error";
        }
      }
      return err({
        kind: "transport",
        message: `trace: the collector could not be reached: ${reason}`,
      });
    } finally {
      clearTimeout(timer);
      if (signal !== undefined) {
        signal.removeEventListener("abort", onCallerAbort);
      }
    }
  }

  async shutdown(): Promise<Result<void, ExportError>> {
    return ok(undefined);
  }
}

function formatNanos(instant: Instant): string {
  const ns = BigInt(Math.trunc(Number(instant))) * 1_000_000n;
  return `"${ns.toString()}"`;
}

function encodeAttrs(attrs: readonly Attr[]): string {
  let out = "[";
  for (let i = 0; i < attrs.length; i++) {
    if (i > 0) out += ",";
    const attr = attrs[i]!;
    out += `{"key":${JSON.stringify(attr.key)},"value":{`;
    switch (attr.value.kind) {
      case "string":
        out += `"stringValue":${JSON.stringify(attr.value.value)}`;
        break;
      case "int":
        out += `"intValue":"${String(attr.value.value)}"`;
        break;
      case "bool":
        out += `"boolValue":${attr.value.value ? "true" : "false"}`;
        break;
      case "float": {
        const f = attr.value.value;
        out += `"doubleValue":`;
        if (Number.isNaN(f)) {
          out += `"NaN"`;
        } else if (!Number.isFinite(f)) {
          out += f > 0 ? `"Infinity"` : `"-Infinity"`;
        } else {
          out += String(f);
        }
        break;
      }
    }
    out += "}}";
  }
  out += "]";
  return out;
}

function encodeSpan(s: CompletedSpan): string {
  let out = `{"traceId":"${s.traceId}","spanId":"${s.spanId}"`;
  if (s.parentSpanId !== undefined && !SpanId.isZero(s.parentSpanId)) {
    out += `,"parentSpanId":"${s.parentSpanId}"`;
  }
  if (s.traceState.length > 0) {
    out += `,"traceState":${JSON.stringify(s.traceState)}`;
  }
  out += `,"name":${JSON.stringify(s.name)}`;
  out += `,"kind":${spanKindOtlpCode(s.kind)}`;
  out += `,"startTimeUnixNano":${formatNanos(s.startTime)}`;
  out += `,"endTimeUnixNano":${formatNanos(s.endTime)}`;
  if (s.attrs.length > 0) {
    out += `,"attributes":${encodeAttrs(s.attrs)}`;
  }
  if (s.droppedAttrs > 0) {
    out += `,"droppedAttributesCount":${s.droppedAttrs}`;
  }
  if (s.events.length > 0) {
    out += `,"events":[`;
    for (let i = 0; i < s.events.length; i++) {
      if (i > 0) out += ",";
      const ev = s.events[i]!;
      out += `{"timeUnixNano":${formatNanos(ev.time)},"name":${JSON.stringify(ev.name)}`;
      if (ev.attrs.length > 0) {
        out += `,"attributes":${encodeAttrs(ev.attrs)}`;
      }
      out += "}";
    }
    out += "]";
  }
  if (s.droppedEvents > 0) {
    out += `,"droppedEventsCount":${s.droppedEvents}`;
  }
  if (s.links.length > 0) {
    out += `,"links":[`;
    for (let i = 0; i < s.links.length; i++) {
      if (i > 0) out += ",";
      const link = s.links[i]!;
      out += `{"traceId":"${link.traceId}","spanId":"${link.spanId}"}`;
    }
    out += "]";
  }
  if (s.status === SpanStatus.OK) {
    out += `,"status":{"code":1}`;
  } else if (s.status === SpanStatus.ERROR) {
    out += `,"status":{"code":2`;
    if (s.statusMessage !== undefined && s.statusMessage.length > 0) {
      out += `,"message":${JSON.stringify(s.statusMessage)}`;
    }
    out += "}";
  }
  out += "}";
  return out;
}

/**
 * Encodes `resource` and `spans` as an OTLP/HTTP JSON `ExportTraceServiceRequest` body
 * matching the contract and Go/Rust/Java byte layout.
 */
export function encodeOtlp(resource: readonly Attr[], spans: readonly CompletedSpan[]): string {
  let out = `{"resourceSpans":[{"resource":{"attributes":${encodeAttrs(resource)}},"scopeSpans":[{"scope":{"name":${JSON.stringify(OTLP_SCOPE_NAME)}},"spans":[`;
  for (let i = 0; i < spans.length; i++) {
    if (i > 0) out += ",";
    out += encodeSpan(spans[i]!);
  }
  out += "]}]}]}";
  return out;
}
