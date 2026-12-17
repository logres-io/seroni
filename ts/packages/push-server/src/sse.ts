import { err, ok, type Logger, type Result } from "@seroni/core";
import {
  EndReason,
  Hub,
  type OpenError,
  frameOf,
  type Frame,
  type HubMetrics,
  type Opening,
  type Stream,
  type Subscription,
} from "./hub.ts";
import type { Log } from "./log.ts";
import type { TimerHandle, Timers } from "./timers.ts";
import { Waker } from "./timers.ts";
import {
  HEARTBEAT,
  RESET_RETENTION,
  RESET_UNKNOWN_ID,
  STREAM_HEARTBEAT_MS,
  STREAM_RETRY_MS,
  authExpiredEvent,
  pushEventBytes,
  resetEvent,
  retryField,
  subscribedEvent,
  textBytes,
  type ResetReason,
} from "./wire.ts";

/** The response headers of a push stream. */
export const SSE_HEADERS: Readonly<Record<string, string>> = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  "X-Accel-Buffering": "no",
};

/** How a `Last-Event-ID` reads (push contract 6.2). */
export type LastEvent =
  | { readonly kind: "none" }
  | { readonly kind: "id"; readonly id: bigint }
  | { readonly kind: "bad" };

export function parseLastEventId(raw: string | null | undefined): LastEvent {
  const text = (raw ?? "").trim();
  if (text === "") return { kind: "none" };
  if (!/^\d{1,30}$/.test(text)) return { kind: "bad" };
  return { kind: "id", id: BigInt(text) };
}

export interface SessionDeps {
  readonly hub: Hub;
  readonly log: Log;
  readonly metrics: HubMetrics;
  readonly timers: Timers;
  readonly logger: Logger;
  readonly nowMs: () => number;
  readonly heartbeatMs?: number;
}

/** Bounded write side of a response body: a write waits while the client has not read the last chunk. */
class Sink {
  closed = false;
  abandon = false;
  readonly #demand = new Waker();
  readonly #controller: ReadableStreamDefaultController<Uint8Array>;

  constructor(controller: ReadableStreamDefaultController<Uint8Array>) {
    this.#controller = controller;
  }

  pulled(): void {
    this.#demand.notify();
  }

  kick(): void {
    this.#demand.notify();
  }

  /** False once the response is closed, or the client does not read and the stream was ended. */
  async write(bytes: Uint8Array): Promise<boolean> {
    while (!this.closed) {
      const room = this.#controller.desiredSize;
      if (room === null || room > 0) break;
      if (this.abandon) return false;
      await this.#demand.wait();
    }
    if (this.closed) return false;
    try {
      this.#controller.enqueue(bytes);
    } catch {
      this.closed = true;
      return false;
    }
    return true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.#controller.close();
    } catch {
      // already cancelled
    }
    this.#demand.notify();
  }
}

/**
 * Opens a push stream response for `sub` (push contract 6.2). The stream is registered with the hub
 * before this returns, so a limit is an error the route answers 429 and a push committed after the
 * answer is never missed.
 */
export function openSse(
  deps: SessionDeps,
  sub: Subscription,
  platform: boolean,
  expiresMs: number,
  last: LastEvent,
  caps: Parameters<Hub["open"]>[3],
): Result<Response, OpenError> {
  const opened = deps.hub.open(sub, platform, last.kind === "id" ? last.id : undefined, caps);
  if (!opened.ok) return err(opened.error);
  const { stream, opening } = opened.value;
  let sink: Sink | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const s = new Sink(controller);
      sink = s;
      stream.onEnd = () => {
        s.abandon = true;
        s.kick();
      };
      void session(deps, stream, opening, last, expiresMs, s).catch((e: unknown) => {
        deps.logger.warn("push: a stream failed", {
          module: "push",
          error: e instanceof Error ? e.message : String(e),
        });
        deps.hub.close(stream, EndReason.CLIENT);
        s.close();
      });
    },
    pull() {
      sink?.pulled();
    },
    cancel() {
      deps.hub.close(stream, EndReason.CLIENT);
      if (sink !== undefined) {
        sink.closed = true;
        sink.abandon = true;
        sink.kick();
      }
      stream.wake.notify();
    },
  });
  return ok(new Response(body, { status: 200, headers: SSE_HEADERS }));
}

async function session(
  deps: SessionDeps,
  s: Stream,
  opening: Opening,
  last: LastEvent,
  expiresMs: number,
  sink: Sink,
): Promise<void> {
  const m = deps.metrics;
  const hub = deps.hub;
  let sent = 0n;
  let heartbeatDue = false;
  let expired = false;
  let hb: TimerHandle | undefined;
  let exp: TimerHandle | undefined;
  const hbMs = deps.heartbeatMs ?? STREAM_HEARTBEAT_MS;

  const armHeartbeat = (): void => {
    hb?.cancel();
    hb = deps.timers.after(hbMs, () => {
      heartbeatDue = true;
      s.wake.notify();
    });
  };
  const w = async (bytes: Uint8Array): Promise<boolean> => {
    const ok = await sink.write(bytes);
    if (ok) armHeartbeat();
    return ok;
  };
  const wt = (text: string): Promise<boolean> => w(textBytes(text));

  try {
    exp = deps.timers.after(Math.max(0, expiresMs - deps.nowMs()), () => {
      expired = true;
      s.wake.notify();
    });
    if (!(await wt(retryField(STREAM_RETRY_MS)))) return;
    if (!(await wt(subscribedEvent(s.sub.topics, opening.latest)))) return;
    armHeartbeat();
    sent = opening.latest;

    // replay (push contract 6.2 and section 9)
    const latest = opening.latest;
    const sendReset = async (reason: ResetReason): Promise<boolean> => {
      m.resets.labels(reason).inc();
      return wt(resetEvent(reason, latest));
    };
    if (last.kind === "bad") {
      if (!(await sendReset(RESET_UNKNOWN_ID))) return;
    } else if (last.kind === "id" && last.id !== latest) {
      if (last.id > latest) {
        const top = await deps.log.latest();
        if (last.id > top && !(await sendReset(RESET_UNKNOWN_ID))) return;
        // a cursor between this instance's view and the log is within what it will dispatch: skip to it
        if (last.id <= top) sent = last.id > sent ? last.id : sent;
      } else if (opening.memory) {
        m.replaySource.labels("memory").inc();
        for (const f of opening.replay) {
          if (!(await w(f.wire))) return;
          m.delivered.inc();
        }
      } else {
        m.replaySource.labels("log").inc();
        let writeFailed = false;
        const outcome = await hub.replayLog(s, last.id, latest, async (e) => {
          if (!(await w(pushEventBytes(e)))) {
            writeFailed = true;
            return false;
          }
          m.delivered.inc();
          return true;
        });
        if (writeFailed) return;
        if (outcome === "reset" && !(await sendReset(RESET_RETENTION))) return;
        if (outcome === "ended" || outcome === "closed") {
          if (!s.ended) return;
        }
      }
    }

    // live
    for (;;) {
      if (sink.closed) return;
      let f: Frame | undefined;
      while ((f = s.next()) !== undefined) {
        if (f.entry.id <= sent) continue;
        if (!(await w(f.wire))) return;
        sent = f.entry.id;
        m.delivered.inc();
      }
      if (s.ended) break;
      if (expired) {
        hub.close(s, EndReason.EXPIRED);
        break;
      }
      if (heartbeatDue) {
        heartbeatDue = false;
        if (!(await wt(HEARTBEAT))) return;
      }
      await s.wake.wait();
    }
    if (s.reason === EndReason.EXPIRED || s.reason === EndReason.REVOKED) {
      const guard = deps.timers.after(5000, () => {
        sink.abandon = true;
        sink.kick();
      });
      await wt(authExpiredEvent());
      guard.cancel();
    }
  } finally {
    hb?.cancel();
    exp?.cancel();
    hub.close(s, EndReason.CLIENT);
    sink.close();
  }
}

export { frameOf };
