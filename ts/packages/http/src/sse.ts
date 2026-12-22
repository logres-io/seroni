import { activeSpan } from "@seroni/core";
import { draining } from "./drain.ts";
import { parseQuery, rawQueryOf } from "./query.ts";
import { markStreamed } from "./types.ts";

/** One server-sent event. */
export interface SseEvent {
  /** Increasing position in its stream; sent as the event's id. Absent or 0 sends no id, and such an event is never skipped as already sent. */
  readonly id?: number | bigint;
  /** The client's `addEventListener` name; absent is "message". Must not contain a line break. */
  readonly type?: string;
  /** Sent as one `data:` line per line. */
  readonly data: string;
}

/** Reads the events of a stream after a cursor, in id order, at most `limit`; a shorter page ends the replay. */
export type SseReplay = (after: bigint, limit: number, signal: AbortSignal) => Promise<readonly SseEvent[]>;

export type SseEndReason = "client" | "source" | "drain" | "replay-failed" | "bad-event";

export interface SseOptions {
  /** The live events; the stream ends when it ends. Without it the stream only sends heartbeats. */
  readonly live?: AsyncIterable<SseEvent>;
  /** What a reconnecting client missed; without it a Last-Event-ID is ignored. */
  readonly replay?: SseReplay;
  /** Page size of a replay call (default 1000). */
  readonly replayLimit?: number;
  /** An idle stream sends a `: ping` comment this often (default 25 000 ms). */
  readonly heartbeatMs?: number;
  /** The reconnection delay sent first (default 3000 ms). */
  readonly retryMs?: number;
  /** Called once when the stream ends; `error` is set for "replay-failed", "bad-event" and a "source" that failed (the response has begun, so it cannot be answered). */
  readonly onEnd?: (reason: SseEndReason, error?: Error) => void;
}

/** The part of a request an event stream reads: `HttpRequestState` fits. */
export interface SseSource {
  readonly request: { readonly url: string; readonly headers: { get(name: string): string | null }; readonly signal: AbortSignal };
  /** Aborted when the drain begins; without it the signal of the request itself is used (`draining`). */
  readonly drainSignal?: AbortSignal | undefined;
}

export const SSE_DEFAULT_HEARTBEAT_MS = 25_000;
export const SSE_DEFAULT_REPLAY_LIMIT = 1000;
export const SSE_DEFAULT_RETRY_MS = 3000;

const MAX_INT64 = 9223372036854775807n;

/** The client's cursor: the Last-Event-ID header, else the `lastEventId` query parameter; anything but a non-negative integer is none. */
export function lastEventId(source: Pick<SseSource, "request">): bigint | undefined {
  let raw = (source.request.headers.get("Last-Event-ID") ?? "").trim();
  if (raw === "") {
    const query = parseQuery(rawQueryOf(source.request));
    if (!query.ok) return undefined;
    raw = (query.value.get("lastEventId")?.[0] ?? "").trim();
  }
  if (!/^[+-]?\d+$/.test(raw)) return undefined;
  const n = BigInt(raw);
  return n < 0n || n > MAX_INT64 ? undefined : n;
}

const enc = new TextEncoder();

function eventText(e: SseEvent): string {
  let out = "";
  const id = e.id === undefined ? 0n : BigInt(e.id);
  if (id !== 0n) out += `id: ${id}\n`;
  if (e.type !== undefined && e.type !== "") out += `event: ${e.type}\n`;
  for (const line of e.data.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n")) out += `data: ${line}\n`;
  return `${out}\n`;
}

class EndStream extends Error {
  readonly reason: SseEndReason;
  readonly cause2: Error | undefined;
  constructor(reason: SseEndReason, error?: Error) {
    super(reason);
    this.reason = reason;
    this.cause2 = error;
  }
}

/**
 * A text/event-stream response: headers, a `retry:` field, the replay after the client's Last-Event-ID,
 * then the live events (each once, ids already sent are skipped), `: ping` while idle. It ends when the
 * client goes, the live source ends or the drain begins. When the replay or the live source fails, or an
 * event is malformed, the body fails with that error: it is logged, and the server cuts the connection off
 * (http contract section 8), upon which the client connects again.
 *
 * Backpressure: the live source is read one event at a time, and only when the client has read the
 * last chunk, so a slow client buffers nothing here; bound the source with `sseQueue`. The response is
 * marked streamed (Idempotency-Key does not keep it). A server's request timeout must not end it: the
 * adapters clear it for a response of this type.
 */
export function sseResponse(source: SseSource, opts: SseOptions = {}): Response {
  const heartbeatMs = opts.heartbeatMs !== undefined && opts.heartbeatMs > 0 ? opts.heartbeatMs : SSE_DEFAULT_HEARTBEAT_MS;
  const replayLimit = opts.replayLimit !== undefined && opts.replayLimit > 0 ? opts.replayLimit : SSE_DEFAULT_REPLAY_LIMIT;
  const retryMs = opts.retryMs !== undefined && opts.retryMs > 0 ? opts.retryMs : SSE_DEFAULT_RETRY_MS;
  const stop = new AbortController();
  const iterator = opts.live?.[Symbol.asyncIterator]();
  const request = source.request.signal;
  const drain = source.drainSignal ?? draining(source.request);
  activeSpan()?.markStream();
  let ended = false;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;

  const finish = (reason: SseEndReason, error?: Error): void => {
    if (ended) return;
    ended = true;
    stop.abort();
    void iterator?.return?.().catch(() => undefined);
    try {
      opts.onEnd?.(reason, error);
    } catch {
      // an observer must not break the stream
    }
    try {
      if (error === undefined) controllerRef?.close();
      else controllerRef?.error(error);
    } catch {
      // already closed or cancelled
    }
  };

  const onRequestAbort = (): void => finish("client");
  const onDrain = (): void => finish("drain");
  if (request.aborted) onRequestAbort();
  else request.addEventListener("abort", onRequestAbort, { once: true });
  if (drain?.aborted === true) onDrain();
  else drain?.addEventListener("abort", onDrain, { once: true });
  const detach = (): void => {
    request.removeEventListener("abort", onRequestAbort);
    drain?.removeEventListener("abort", onDrain);
  };

  /** Ends the wait below: the stream stops, an event came, or the heartbeat is due. One slot, so a long stream piles up no listeners. */
  let wake: (() => void) | undefined;
  stop.signal.addEventListener("abort", () => wake?.(), { once: true });

  async function* frames(): AsyncGenerator<string, void> {
    try {
      yield `retry: ${retryMs}\n\n`;
      let sent = 0n;
      const cursor = opts.replay !== undefined ? lastEventId(source) : undefined;
      if (cursor !== undefined && opts.replay !== undefined) {
        sent = cursor;
        for (;;) {
          let page: readonly SseEvent[];
          try {
            page = await opts.replay(sent, replayLimit, stop.signal);
          } catch (e: unknown) {
            if (stop.signal.aborted) return;
            const cause = e instanceof Error ? e.message : String(e);
            throw new EndStream("replay-failed", new Error(`sse: the replay after ${sent} failed: ${cause}`));
          }
          for (const e of page) {
            if (e.type !== undefined && /[\r\n]/.test(e.type)) {
              throw new EndStream("bad-event", new Error("sse: an event type must not contain a line break"));
            }
            yield eventText(e);
            const id = e.id === undefined ? 0n : BigInt(e.id);
            if (id > sent) sent = id;
          }
          if (page.length < replayLimit) break;
        }
      }
      let asked = false;
      let arrived: { readonly event: IteratorResult<SseEvent> } | { readonly failure: unknown } | undefined;
      for (;;) {
        if (iterator !== undefined && !asked) {
          asked = true;
          iterator.next().then(
            (event) => {
              arrived = { event };
              wake?.();
            },
            (failure: unknown) => {
              arrived = { failure };
              wake?.();
            },
          );
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        await new Promise<void>((resolve) => {
          wake = resolve;
          if (stop.signal.aborted || arrived !== undefined) return resolve();
          timer = setTimeout(resolve, heartbeatMs);
          // a heartbeat must not keep a process alive
          (timer as { unref?: () => void }).unref?.();
        });
        wake = undefined;
        clearTimeout(timer);
        if (stop.signal.aborted) return;
        const got = arrived as { readonly event: IteratorResult<SseEvent> } | { readonly failure: unknown } | undefined;
        if (got === undefined) {
          yield ": ping\n\n";
          continue;
        }
        asked = false;
        arrived = undefined;
        if ("failure" in got) throw got.failure;
        const won = got.event;
        if (won.done === true) throw new EndStream("source");
        const e = won.value;
        if (e.type !== undefined && /[\r\n]/.test(e.type)) {
          throw new EndStream("bad-event", new Error("sse: an event type must not contain a line break"));
        }
        const id = e.id === undefined ? 0n : BigInt(e.id);
        if (id !== 0n && id <= sent) continue; // the replay sent it
        yield eventText(e);
        if (id > sent) sent = id;
      }
    } finally {
      detach();
    }
  }

  const gen = frames();
  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        controllerRef = controller;
        if (stop.signal.aborted) controller.close();
      },
      async pull(controller) {
        try {
          const r = await gen.next();
          if (ended && r.done !== true) return;
          if (r.done === true) {
            finish("client");
            return;
          }
          controller.enqueue(enc.encode(r.value));
        } catch (e: unknown) {
          if (e instanceof EndStream) finish(e.reason, e.cause2);
          else finish("source", e instanceof Error ? e : new Error(String(e)));
        }
      },
      cancel() {
        finish("client");
        void gen.return();
      },
    },
    new CountQueuingStrategy({ highWaterMark: 1 }),
  );
  return markStreamed(
    new Response(body, {
      status: 200,
      headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" },
    }),
  );
}

/**
 * A bounded queue of events for a push-style producer, read by `sseResponse` as `live`. `offer` returns
 * false once the queue is full or closed; a full queue ends the stream after its buffered events (the client
 * reconnects with its Last-Event-ID), so a slow client never holds unbounded memory.
 */
export interface SseQueue extends AsyncIterable<SseEvent> {
  offer(event: SseEvent): boolean;
  close(): void;
  readonly size: number;
  /** True when the queue closed because it was full. */
  readonly overflowed: boolean;
}

export function sseQueue(capacity: number): SseQueue {
  if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError("capacity must be a positive integer");
  const buffer: SseEvent[] = [];
  let closed = false;
  let overflowed = false;
  let waiting: ((r: IteratorResult<SseEvent>) => void) | undefined;
  const end = (): IteratorResult<SseEvent> => ({ done: true, value: undefined });
  return {
    offer(event) {
      if (closed) return false;
      if (waiting !== undefined) {
        const w = waiting;
        waiting = undefined;
        w({ done: false, value: event });
        return true;
      }
      if (buffer.length >= capacity) {
        overflowed = true;
        this.close();
        return false;
      }
      buffer.push(event);
      return true;
    },
    close() {
      closed = true;
      if (waiting !== undefined) {
        const w = waiting;
        waiting = undefined;
        w(end());
      }
    },
    get size() {
      return buffer.length;
    },
    get overflowed() {
      return overflowed;
    },
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<SseEvent>> {
          const head = buffer.shift();
          if (head !== undefined) return Promise.resolve({ done: false, value: head });
          if (closed) return Promise.resolve(end());
          return new Promise((resolve) => {
            waiting = resolve;
          });
        },
        return(): Promise<IteratorResult<SseEvent>> {
          closed = true;
          buffer.length = 0;
          return Promise.resolve(end());
        },
      };
    },
  };
}
