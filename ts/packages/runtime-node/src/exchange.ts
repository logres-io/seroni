import { serviceError } from "@seroni/core";
import { problem } from "@seroni/http";

/*
 * What the two Node servers share: the WHATWG request made from what the engine parsed, and the writing of
 * the answer. An engine brings the flow control of its request body and a `Sink`.
 */

/** A declared body up to this size is read before the handler runs, which is cheaper than a stream. */
export const COLLECT_BYTES = 64 * 1024;
/** What a streamed body, either way, holds at most before its source is paused or the answer's head is sent. */
const REQUEST_BUFFER_BYTES = 64 * 1024;
const HEAD_BYTES = 4 * 1024 * 1024;
const HEAD_CHUNKS = 256;

const FAST_TEXT_BODY = Symbol.for("seroni.http.fastTextBody");
/** The methods the WHATWG `Request` refuses; the application answers them 405 like any other. */
const FORBIDDEN_METHODS: ReadonlySet<string> = new Set(["CONNECT", "TRACE", "TRACK"]);

// ---- the request ------------------------------------------------------------------------------------

export interface PushedBody {
  readonly stream: ReadableStream<Uint8Array>;
  /** Takes ownership of the chunk. */
  push(chunk: Uint8Array): void;
  end(): void;
  fail(reason: Error): void;
  /** The answer is complete: what still comes is dropped, and a read fails. */
  drop(): void;
}

/** A body the engine pushes. A reader that falls behind pauses the source; once cancelled, the rest is dropped. */
export function pushedBody(source: { pause(queued: number): unknown; resume(): unknown }): PushedBody {
  let ctl: ReadableStreamDefaultController<Uint8Array> | undefined;
  let paused = false;
  const resume = (): void => {
    if (!paused) return;
    paused = false;
    source.resume();
  };
  const drop = (): void => {
    ctl?.error(new Error("the request has been answered"));
    ctl = undefined;
    resume();
  };
  const stream = new ReadableStream<Uint8Array>(
    {
      start(c) {
        ctl = c;
      },
      pull: resume,
      cancel: () => drop(),
    },
    new ByteLengthQueuingStrategy({ highWaterMark: REQUEST_BUFFER_BYTES }),
  );
  return {
    stream,
    push(chunk) {
      if (ctl === undefined) return;
      ctl.enqueue(chunk);
      // asked again at each chunk, for a source may go on for a while
      const room = ctl.desiredSize ?? 0;
      if (room <= 0) {
        paused = true;
        source.pause(REQUEST_BUFFER_BYTES - room);
      }
    },
    end() {
      ctl?.close();
      ctl = undefined;
    },
    fail(reason) {
      ctl?.error(reason);
      ctl = undefined;
    },
    drop,
  };
}

/** The abort of a request's signal. The controller is made when the signal is first read: most handlers never do. */
export class RequestAbort {
  #controller: AbortController | undefined;
  #aborted = false;

  abort(): void {
    this.#aborted = true;
    this.#controller?.abort();
  }

  get signal(): AbortSignal {
    if (this.#controller === undefined) {
      this.#controller = new AbortController();
      if (this.#aborted) this.#controller.abort();
    }
    return this.#controller.signal;
  }
}

export interface RequestParts {
  readonly method: string;
  /** As the request line has it: a path with its query, or a whole URL. */
  readonly target: string;
  readonly headers: Headers;
  readonly defaultHost: string;
  readonly body: Uint8Array | ReadableStream<Uint8Array> | undefined;
  readonly abort: RequestAbort;
}

/** The request and its raw target, or undefined when the target or the Host header is no URL. */
export function webRequest(p: RequestParts): { readonly request: Request; readonly rawTarget: string } | undefined {
  let url: string;
  let rawTarget = p.target;
  if (p.target.startsWith("/")) {
    url = `http://${p.headers.get("host") ?? p.defaultHost}${p.target}`;
  } else {
    const absolute = /^https?:\/\//i.test(p.target) ? URL.parse(p.target) : null;
    if (absolute === null) return undefined;
    url = p.target;
    rawTarget = absolute.pathname + absolute.search;
  }
  const hidden = FORBIDDEN_METHODS.has(p.method);
  const init: { method: string; headers: Headers; body?: unknown; duplex?: string } = {
    method: hidden ? "X-REFUSED" : p.method,
    headers: p.headers,
  };
  if (p.body !== undefined && p.method !== "GET" && p.method !== "HEAD") {
    init.body = p.body;
    init.duplex = "half";
  }
  let request: Request;
  try {
    request = new Request(url, init as RequestInit);
  } catch {
    return undefined;
  }
  // `Request` writes "get" as "GET", where a method is case sensitive
  const renamed = request.method !== p.method;
  Object.defineProperty(request, "signal", { get: () => p.abort.signal, configurable: true });
  if (renamed) Object.defineProperty(request, "method", { value: p.method, configurable: true });
  return { request, rawTarget };
}

export function badRequest(): Response {
  return problem(serviceError(400, "BAD_REQUEST", "malformed request target or Host header"), {
    Connection: "close",
    "X-Content-Type-Options": "nosniff",
  });
}

export function internalError(): Response {
  return problem(serviceError(500, "INTERNAL", "internal error"), { "X-Content-Type-Options": "nosniff" });
}

// ---- the answer -------------------------------------------------------------------------------------

export interface Head {
  readonly status: number;
  /** Every header but Content-Length and Connection, which the sink writes; one pair per Set-Cookie. */
  readonly headers: readonly (readonly [string, string])[];
  readonly close: boolean;
}

/** One answer as an engine writes it. A promise of false says the client has gone. */
export interface Sink {
  /** A whole answer. `body` undefined is an answer without one (HEAD, 204, 304); `length` is what its Content-Length says. */
  whole(head: Head, body: Uint8Array | string | undefined, length: number | undefined): Promise<boolean>;
  /** Starts a streamed answer: chunked when `length` is undefined. */
  start(head: Head, length: number | undefined): void;
  /** Resolves when the engine takes more, so a client that reads slowly slows the source. */
  write(chunk: Uint8Array): Promise<boolean>;
  end(): void;
  /** Cuts the connection, so the client does not take a broken body for a whole one. */
  cut(): void;
  /** Called at once when the client goes away. */
  onGone(listener: () => void): void;
}

const FAILED = Symbol("failed");
const SLOW = Symbol("slow");

/**
 * Writes `res` to `sink`. A body that is complete when the handler returns keeps a fixed length; any other
 * is streamed, its headers first, at the speed of the client. A client that goes away cancels the body.
 */
export async function sendResponse(method: string, res: Response, draining: boolean, sink: Sink): Promise<void> {
  const headers: [string, string][] = [];
  let length: number | undefined;
  let close = draining;
  let cookies = false;
  res.headers.forEach((v, k) => {
    if (k === "content-length") length = /^\d+$/.test(v) ? Number(v) : undefined;
    else if (k === "connection") close ||= /(?:^|,)\s*close\s*(?:,|$)/i.test(v);
    // some runtimes join the cookies here, and one header line may hold one cookie only
    else if (k === "set-cookie") cookies = true;
    else if (k !== "transfer-encoding") headers.push([k, v]);
  });
  if (cookies) for (const c of res.headers.getSetCookie()) headers.push(["set-cookie", c]);
  const status = res.status;
  const head: Head = { status, headers, close };

  const bodiless = method === "HEAD" || status === 204 || status === 304;
  if (bodiless || res.body === null) {
    await sink.whole(head, undefined, bodiless ? (status === 204 ? undefined : length) : 0);
    await res.body?.cancel().catch(() => undefined);
    return;
  }
  const fast = res.bodyUsed ? undefined : (res as unknown as Record<symbol, unknown>)[FAST_TEXT_BODY];
  if (typeof fast === "string") {
    await sink.whole(head, fast, undefined);
    return;
  }

  const reader = res.body.getReader();
  const next = (): Promise<{ readonly done: boolean; readonly value?: Uint8Array } | typeof FAILED> => reader.read().catch(() => FAILED);
  const gone = (): void => void reader.cancel().catch(() => undefined);
  sink.onGone(gone);

  // Reads that settle before the next macrotask need no I/O: that is a buffered body. The cap counts chunks
  // as well as bytes, so an endless source of small or empty chunks is a stream too.
  const first: Uint8Array[] = [];
  let size = 0;
  // a read that lost the race stays pending and is awaited again, so no chunk is dropped
  let pending = next();
  let finished = false;
  while (size < HEAD_BYTES && first.length < HEAD_CHUNKS) {
    const r = await Promise.race([pending, new Promise<typeof SLOW>((resolve) => setImmediate(resolve, SLOW))]);
    if (r === SLOW) break;
    if (r === FAILED) return sink.cut();
    if (r.done) {
      finished = true;
      break;
    }
    first.push(r.value!);
    size += r.value!.byteLength;
    pending = next();
  }
  if (finished && (length === undefined || length === size)) {
    await sink.whole(head, first.length === 1 ? first[0]! : Buffer.concat(first), size);
    return;
  }

  sink.start(head, length);
  let sent = 0;
  const put = async (chunk: Uint8Array): Promise<boolean> => {
    if (chunk.byteLength === 0) return true;
    sent += chunk.byteLength;
    if (length !== undefined && sent > length) {
      sink.cut();
      return false;
    }
    return sink.write(chunk);
  };
  for (const c of first) if (!(await put(c))) return gone();
  while (!finished) {
    const r = await pending;
    if (r === FAILED) return sink.cut();
    if (r.done) break;
    if (!(await put(r.value!))) return gone();
    pending = next();
  }
  if (length !== undefined && sent !== length) return sink.cut();
  sink.end();
}

// ---- the drain --------------------------------------------------------------------------------------

/** Counts the requests whose answer has not left yet. */
export class InFlight {
  #count = 0;
  #idle: (() => void) | undefined;

  enter(): void {
    this.#count++;
  }

  leave(): void {
    if (--this.#count === 0) this.#idle?.();
  }

  /** Resolves when none is left, or after `ms`. */
  async settled(ms: number): Promise<void> {
    if (this.#count === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await new Promise<void>((resolve) => {
      this.#idle = resolve;
      timer = setTimeout(resolve, ms);
    });
    clearTimeout(timer);
  }
}
