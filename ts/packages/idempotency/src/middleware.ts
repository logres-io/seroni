import {
  noopLogger,
  serviceError,
  systemClock,
  type Clock,
  type CryptoPort,
  type Logger,
  type ServiceError,
  instantFromMillis,
  instantToMillis,
  nodeCrypto,
} from "@seroni/core";
import { problem, type HttpMiddleware, type HttpRequestState } from "@seroni/http";
import { databaseKeyStore, type KeyScope, type KeyStore, type KeptAnswer, type KeptRow } from "./store.ts";
import type { Db } from "@seroni/db";

/** The request header that carries the key. */
export const IDEMPOTENCY_HEADER = "Idempotency-Key";
/** Marks an answer that is a repeat of the first one. */
export const IDEMPOTENCY_REPLAYED_HEADER = "Idempotency-Replayed";
/** The longest key, in characters. */
export const MAX_KEY_LENGTH = 200;

export const DEFAULT_RETENTION_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_WAIT_MS = 10_000;
export const DEFAULT_IN_FLIGHT_TIMEOUT_MS = 5 * 60 * 1000;
/** The default largest request body the middleware reads (the server's default limit). */
export const DEFAULT_MAX_BODY_BYTES = 5 * 1024 * 1024;
/** The default largest answer kept; a larger one is sent on but not kept (its key is freed). */
export const DEFAULT_MAX_KEPT_BYTES = 8 * 1024 * 1024;

export interface IdempotencyOptions {
  /** How long a key and its answer are kept (default 24 h); after it a repeat runs again. */
  readonly retentionMs?: number;
  /** How long a repeat waits for the first request to finish (default 10 s), then 409 IDEMPOTENCY_IN_PROGRESS. */
  readonly waitMs?: number;
  /** How long an unfinished reservation holds its key (default 5 min). */
  readonly inFlightTimeoutMs?: number;
  /** The largest request body read for the hash; the route's own limit is not visible to a middleware. */
  readonly maxBodyBytes?: number;
  /** The largest answer kept; a larger one is not kept, like a streamed one. */
  readonly maxKeptBytes?: number;
  /** Extra test for a streamed answer (an event stream or a response marked with `markStreamed` always is). */
  readonly isStreamed?: (res: Response) => boolean;
  readonly clock?: Clock;
  readonly crypto?: CryptoPort;
  readonly logger?: Logger;
}

const STREAMED = Symbol.for("seroni.http.streamed");

/** Marks a response whose body is a stream the handler keeps writing: it is never kept (the key is freed). */
export function markStreamed<R extends Response>(res: R): R {
  Object.defineProperty(res, STREAMED, { value: true, enumerable: false, configurable: true });
  return res;
}

function streamedByNature(res: Response, extra: ((r: Response) => boolean) | undefined): boolean {
  if ((res as unknown as Record<symbol, unknown>)[STREAMED] === true) return true;
  if ((res.headers.get("Content-Type") ?? "").toLowerCase().startsWith("text/event-stream")) return true;
  return extra?.(res) === true;
}

export function validKey(key: string): boolean {
  if (key === "" || key.length > MAX_KEY_LENGTH) return false;
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i);
    if (c < 0x21 || c > 0x7e) return false;
  }
  return true;
}

/** Hex SHA-256 of `METHOD SP path "?" query LF body` (the path and query as sent). */
export function requestHash(crypto: CryptoPort, method: string, rawPath: string, rawQuery: string, body: Uint8Array): string {
  const head = new TextEncoder().encode(`${method} ${rawPath}?${rawQuery}\n`);
  const all = new Uint8Array(head.byteLength + body.byteLength);
  all.set(head, 0);
  all.set(body, head.byteLength);
  return crypto.sha256Hex(all);
}

function refuse(state: HttpRequestState, status: number, code: string, message: string): Response {
  state.errorCode = code;
  return problem(serviceError(status, code, message));
}

async function readLimited(
  req: { readonly headers: { get(name: string): string | null }; readonly body: ReadableStream<Uint8Array> | null },
  max: number,
): Promise<Uint8Array | "too-large" | "unreadable"> {
  const cl = req.headers.get("Content-Length");
  if (cl !== null && Number.isFinite(Number(cl)) && Number(cl) > max) return "too-large";
  if (req.body === null) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        // not awaited: the cancel of one branch of a tee settles only when the other is cancelled too
        void reader.cancel().catch(() => undefined);
        return "too-large";
      }
      chunks.push(value);
    }
  } catch {
    return "unreadable";
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

const sleep = (ms: number, signal: AbortSignal | undefined): Promise<boolean> =>
  new Promise((resolve) => {
    if (signal?.aborted === true) return resolve(false);
    const onAbort = (): void => {
      clearTimeout(t);
      resolve(false);
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/**
 * Reads at most `max` bytes of a response body. Over it, the answer is handed on as the bytes read plus
 * the rest of the stream, unbuffered, and is not kept.
 */
async function bufferAnswer(
  res: Response,
  max: number,
): Promise<{ readonly kept: Uint8Array } | { readonly passed: Response }> {
  if (res.body === null) return { kept: new Uint8Array(0) };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
    if (total > max) {
      const head = chunks;
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const next = head.shift();
          if (next !== undefined) {
            controller.enqueue(next);
            return;
          }
          const r = await reader.read();
          if (r.done) controller.close();
          else controller.enqueue(r.value);
        },
        cancel: (reason) => reader.cancel(reason),
      });
      return { passed: new Response(stream, { status: res.status, statusText: res.statusText, headers: res.headers }) };
    }
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return { kept: out };
}

function replay(row: KeptRow): Response {
  const headers = new Headers();
  if (row.contentType !== null && row.contentType !== "") headers.set("Content-Type", row.contentType);
  headers.set(IDEMPOTENCY_REPLAYED_HEADER, "true");
  const status = row.status ?? 200;
  const bodyless = status === 204 || status === 205 || status === 304;
  return new Response(bodyless ? null : row.body, { status, headers });
}

/**
 * Runs a request with an Idempotency-Key once per client, caller and key. Route middleware for a route
 * with `auth: { context: true }`: on a route without a context it fails (500).
 *
 * The first request takes the key; a 2xx answer is kept (status, Content-Type, body), any other status, a
 * thrown error or a streamed or oversized answer frees the key. A repeat with the same method, path, query
 * and body gets the kept answer with `Idempotency-Replayed: true`, waiting for the first while it runs
 * (409 IDEMPOTENCY_IN_PROGRESS when the wait runs out); another request under the key is 422
 * IDEMPOTENCY_KEY_REUSED; an invalid key is 400 IDEMPOTENCY_KEY_INVALID; a context without a principal is 400
 * IDEMPOTENCY_KEY_UNSUPPORTED. A request without the header runs as it is.
 */
export function idempotencyMiddleware(store: KeyStore, opts: IdempotencyOptions = {}): HttpMiddleware {
  const clock = opts.clock ?? systemClock();
  const crypto = opts.crypto ?? nodeCrypto();
  const log = opts.logger ?? noopLogger();
  const retentionMs = opts.retentionMs ?? DEFAULT_RETENTION_MS;
  const waitMs = opts.waitMs ?? DEFAULT_WAIT_MS;
  const inFlightMs = opts.inFlightTimeoutMs ?? DEFAULT_IN_FLIGHT_TIMEOUT_MS;
  const maxBody = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const maxKept = opts.maxKeptBytes ?? DEFAULT_MAX_KEPT_BYTES;

  const dbFailure = (what: string, e: { readonly message: string }): Error => new Error(`idempotency: ${what}: ${e.message}`);

  const free = async (sc: KeyScope, token: string): Promise<void> => {
    const res = await store.release(sc, token);
    if (!res.ok) {
      log.warn("an Idempotency-Key could not be freed; it is freed when its reservation times out", {
        error: res.error.message,
      });
    }
  };

  return async (state, next) => {
    const headers = state.request.headers;
    if (!headers.has(IDEMPOTENCY_HEADER)) return next(state);
    const key = headers.get(IDEMPOTENCY_HEADER) ?? "";
    // a header sent twice reaches here joined with ", ", which holds a space
    if (!validKey(key)) {
      return refuse(
        state,
        400,
        "IDEMPOTENCY_KEY_INVALID",
        `an Idempotency-Key is 1 to ${MAX_KEY_LENGTH} printable ASCII characters, sent once`,
      );
    }
    const cx = state.context;
    if (cx === undefined) {
      throw new Error(`idempotency: the middleware is on route ${state.matchedRoute}, which resolves no context`);
    }
    if (cx.principal === undefined) {
      return refuse(state, 400, "IDEMPOTENCY_KEY_UNSUPPORTED", "an Idempotency-Key needs an authenticated caller");
    }
    const body = await readLimited(state.request.clone(), maxBody);
    if (body === "too-large") {
      const e: ServiceError = serviceError(413, "PAYLOAD_TOO_LARGE", "request body exceeds maximum size");
      state.errorCode = e.code;
      return problem(e, { Connection: "close" });
    }
    if (body === "unreadable") {
      return refuse(state, 400, "BAD_REQUEST", "failed to read request body");
    }
    const sc: KeyScope = { client: cx.client, principal: cx.principal.id, key };
    const hash = requestHash(crypto, state.method, state.rawPath, state.rawQuery, body);
    const signal = state.request.signal;

    let timedOut = false;
    const deadline = setTimeout(() => {
      timedOut = true;
    }, waitMs);
    let poll = 20;
    try {
      for (;;) {
        const token = crypto.randomHex(16);
        const now = clock.now();
        const reserved = await store.reserve(sc, hash, token, {
          now,
          expiredBefore: instantFromMillis(instantToMillis(now) - retentionMs),
          abandonedBefore: instantFromMillis(instantToMillis(now) - inFlightMs),
        });
        if (!reserved.ok) throw dbFailure("reserve", reserved.error);
        if (reserved.value) {
          clearTimeout(deadline);
          return await first(state, next, sc, token);
        }
        const found = await store.find(sc);
        if (!found.ok) throw dbFailure("read", found.error);
        const row = found.value;
        if (row === undefined) continue; // freed (or expired) since: take it
        if (row.hash !== hash) {
          return refuse(state, 422, "IDEMPOTENCY_KEY_REUSED", "this Idempotency-Key was used for another request");
        }
        if (row.status !== null) return replay(row);
        if (timedOut) {
          return refuse(
            state,
            409,
            "IDEMPOTENCY_IN_PROGRESS",
            "the first request with this Idempotency-Key is still running; retry shortly",
          );
        }
        if (!(await sleep(poll, signal))) {
          return refuse(state, 499, "CANCELED", "the request was canceled");
        }
        poll = Math.min(2 * poll, 250);
      }
    } finally {
      clearTimeout(deadline);
    }

    async function first(
      s: HttpRequestState,
      nextFn: (st: HttpRequestState) => Promise<Response>,
      scope: KeyScope,
      token: string,
    ): Promise<Response> {
      let res: Response;
      try {
        res = await nextFn(s);
      } catch (e: unknown) {
        await free(scope, token);
        throw e;
      }
      if (res.status >= 300 || streamedByNature(res, opts.isStreamed)) {
        await free(scope, token);
        return res;
      }
      let buffered: Awaited<ReturnType<typeof bufferAnswer>>;
      try {
        buffered = await bufferAnswer(res, maxKept);
      } catch (e: unknown) {
        await free(scope, token);
        throw e;
      }
      if ("passed" in buffered) {
        await free(scope, token);
        return buffered.passed;
      }
      const answer: KeptAnswer = {
        status: res.status,
        contentType: res.headers.get("Content-Type") ?? "",
        body: buffered.kept,
      };
      const kept = await store.complete(scope, token, answer, clock.now());
      if (!kept.ok) {
        await free(scope, token);
        throw dbFailure("keep the answer", kept.error);
      }
      const bodyless = res.status === 204 || res.status === 205 || res.status === 304;
      return new Response(bodyless ? null : buffered.kept, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      });
    }
  };
}

/** The key table over `db`, as route middleware. */
export function idempotencyMiddlewareFor(db: Db, opts: IdempotencyOptions = {}): HttpMiddleware {
  return idempotencyMiddleware(databaseKeyStore(db), opts);
}
