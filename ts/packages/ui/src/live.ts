import { draining } from "@seroni/http";
import type { Patches, Views } from "@seroni/views";

/** The default interval of the polling bridge: a service hosts no push streams, so the poll refreshes the page (contract section 21 rule 3). */
export const DEFAULT_LIVE_FALLBACK_POLL_MS = 15_000;

/** The default idle time before a `: ping` comment keeps the stream open for load balancers (contract section 21 rule 3). */
export const DEFAULT_LIVE_HEARTBEAT_MS = 25_000;

/** Runs `fn` every `ms` milliseconds until the returned function is called; injectable so a test needs no real time. */
export interface LiveTimers {
  every(ms: number, fn: () => void): () => void;
}

const systemTimers: LiveTimers = {
  every(ms, fn) {
    const t = setInterval(fn, ms);
    return () => clearInterval(t);
  },
};

/** The options of {@link live}. */
export interface LiveOptions {
  /** How often the page renders again, in milliseconds (default 15 000); 0 disables the poll, a negative value is ignored. */
  readonly fallbackPollMs?: number;
  /** How long an idle stream waits before sending a `: ping` comment (default 25 000); 0 disables heartbeats, a negative value is ignored. */
  readonly heartbeatMs?: number;
  /** Render on connect (default true); false patches only when the poll fires. */
  readonly initialRender?: boolean;
  /** The interval timers (default `setInterval`). */
  readonly timers?: LiveTimers;
  /** Told why the stream ended when a render or a write failed (not when the client left or the server drained). */
  readonly onError?: (error: unknown) => void;
}

/**
 * Thrown by a render function to end the stream without it being a failure (a run reached a final state and its last
 * render was written): {@link live} ends the stream and does not report it to `onError`.
 */
export class LiveDone extends Error {
  constructor() {
    super("live: the stream is done");
    this.name = "LiveDone";
  }
}

function duration(v: number | undefined, fallback: number): number {
  return v !== undefined && Number.isFinite(v) && v >= 0 ? v : fallback;
}

/**
 * Streams server-rendered live updates to a Datastar SSE response (contract section 21 rule 3; no browser polling):
 *
 * 1. renders on connect through `render(patches)` unless `initialRender` is false;
 * 2. renders again every `fallbackPollMs` (default 15 s) to emit Datastar morph patches;
 * 3. sends a `: ping` comment when idle (`heartbeatMs`, default 25 s; a render restarts the idle time).
 *
 * A service does not host push streams (push contract section 18), so there is no stream to follow and the poll is
 * the refresh. The stream ends when the request is aborted, when the server drains or when a render throws
 * {@link LiveDone}. A render that fails otherwise is told to `onError` and breaks the connection off, so the browser
 * connects again. A render never overlaps the one before it.
 */
export function live(
  views: Views,
  req: Request,
  render: (patches: Patches) => void | Promise<void>,
  opts: LiveOptions = {},
): Response {
  const pollMs = duration(opts.fallbackPollMs, DEFAULT_LIVE_FALLBACK_POLL_MS);
  const beatMs = duration(opts.heartbeatMs, DEFAULT_LIVE_HEARTBEAT_MS);
  const timers = opts.timers ?? systemTimers;
  return views.live(
    req,
    async (p) => {
      try {
        if (opts.initialRender !== false) await render(p);
        const drain = draining(req);
        await new Promise<void>((resolve, reject) => {
          let stopPoll: (() => void) | undefined;
          let stopBeat: (() => void) | undefined;
          let ended = false;
          let busy = false;
          const end = (e?: unknown): void => {
            if (ended) return;
            ended = true;
            stopPoll?.();
            stopBeat?.();
            p.signal.removeEventListener("abort", onAbort);
            drain?.removeEventListener("abort", onAbort);
            if (e === undefined) resolve();
            else reject(e);
          };
          const onAbort = (): void => end();
          const beat = (): void => {
            stopBeat?.();
            stopBeat = undefined;
            if (beatMs > 0) {
              stopBeat = timers.every(beatMs, () => {
                try {
                  p.ping();
                } catch (e) {
                  end(e);
                }
              });
            }
          };
          if (p.signal.aborted || drain?.aborted === true) return end();
          p.signal.addEventListener("abort", onAbort, { once: true });
          drain?.addEventListener("abort", onAbort, { once: true });
          if (pollMs > 0) {
            stopPoll = timers.every(pollMs, () => {
              if (busy || ended) return;
              busy = true;
              void (async () => {
                try {
                  await render(p);
                  if (!ended) beat();
                } catch (e) {
                  end(e);
                } finally {
                  busy = false;
                }
              })();
            });
          }
          beat();
        });
      } catch (e) {
        if (!(e instanceof LiveDone)) throw e;
      }
    },
    opts.onError === undefined ? {} : { onError: opts.onError },
  );
}
