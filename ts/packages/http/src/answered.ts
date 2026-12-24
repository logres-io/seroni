import { rebuilt, fixedBody } from "./types.ts";

/*
 * The end of an answer. A handler gives its `Response` before the body is read, so the access line, the
 * request metrics and the request's span wait for the body's end, as Go's do for the handler's return.
 */

const LISTENERS = Symbol.for("seroni.http.answered");

/** Set when the body failed: what the source threw. */
export interface BodyFailure {
  readonly error: unknown;
}

type Listener = (failure: BodyFailure | undefined) => void;

/** True for a body that `whenAnswered` watches: a server may gather one that is complete and send it whole. */
export function isWatched(res: Response): boolean {
  return (res as { readonly [LISTENERS]?: unknown })[LISTENERS] !== undefined;
}

/**
 * Calls `done` once, when the body of `res` was handed to the server to its end, failed, or lost its client
 * (it was cancelled, or `signal` aborted). It is called at once for an answer without a body or with one the
 * framework made whole (`json`, `text`, `problem`). Send the response it returns.
 *
 * A request's signal is made when it is first read, so give it as a function: only a body that is watched needs it.
 */
export function whenAnswered(res: Response, abort: AbortSignal | (() => AbortSignal) | undefined, done: Listener): Response {
  const present = (res as { readonly [LISTENERS]?: Listener[] })[LISTENERS];
  if (present !== undefined) {
    present.push(done);
    return res;
  }
  if (fixedBody(res) || res.body === null || res.body.locked) {
    done(undefined);
    return res;
  }
  const signal = typeof abort === "function" ? abort() : abort;
  const listeners: Listener[] = [done];
  const finish = (failure?: BodyFailure): void => {
    signal?.removeEventListener("abort", gone);
    for (const l of listeners.splice(0)) l(failure);
  };
  const gone = (): void => finish();
  const reader = res.body.getReader();
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const r = await reader.read();
          if (r.done) {
            controller.close();
            finish();
          } else controller.enqueue(r.value);
        } catch (error: unknown) {
          finish({ error });
          controller.error(error);
        }
      },
      async cancel(reason: unknown) {
        finish();
        await reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
  if (signal?.aborted) finish();
  else signal?.addEventListener("abort", gone, { once: true });
  return Object.defineProperty(rebuilt(res, body), LISTENERS, { value: listeners, enumerable: false, configurable: true });
}

const READY_BYTES = 4 * 1024 * 1024;
const READY_CHUNKS = 256;
const SLOW = Symbol("slow");

type Read = { readonly kind: "chunk"; readonly value: Uint8Array } | { readonly kind: "end" } | { readonly kind: "failed" };

/** The start of a body, and how to go on with it. */
export interface ReadyBody {
  readonly chunks: readonly Uint8Array[];
  readonly size: number;
  readonly state: "whole" | "open" | "failed";
  next(): Promise<Read>;
  cancel(): void;
}

/**
 * Reads what a body has ready. Reads that settle before the next macrotask need no I/O: that is a buffered
 * body, `whole`. The cap counts chunks as well as bytes, so an endless source of small or empty chunks is `open` too.
 */
export async function readReady(body: ReadableStream<Uint8Array>, onReader?: (cancel: () => void) => void): Promise<ReadyBody> {
  const reader = body.getReader();
  const cancel = (): void => void reader.cancel().catch(() => undefined);
  onReader?.(cancel);
  const read = (): Promise<Read> =>
    reader.read().then(
      (r): Read => (r.done ? { kind: "end" } : { kind: "chunk", value: r.value }),
      (): Read => ({ kind: "failed" }),
    );
  const chunks: Uint8Array[] = [];
  let size = 0;
  // a read that lost the race stays pending and is awaited again, so no chunk is dropped
  let pending = read();
  const at = (state: ReadyBody["state"]): ReadyBody => ({
    chunks,
    size,
    state,
    async next() {
      const r = await pending;
      if (r.kind === "chunk") pending = read();
      return r;
    },
    cancel,
  });
  while (size < READY_BYTES && chunks.length < READY_CHUNKS) {
    const r = await Promise.race([pending, new Promise<typeof SLOW>((resolve) => setImmediate(resolve, SLOW))]);
    if (r === SLOW) break;
    if (r.kind === "failed") return at("failed");
    if (r.kind === "end") return at("whole");
    chunks.push(r.value);
    size += r.value.byteLength;
    pending = read();
  }
  return at("open");
}
