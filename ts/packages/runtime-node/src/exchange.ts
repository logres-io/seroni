import { serviceError } from "@seroni/core";
import { problem, readReady } from "@seroni/http";

/*
 * What the two Node servers share: the WHATWG request made from what the engine parsed, and the writing of
 * the answer. An engine brings the flow control of its request body and a `Sink`.
 */

/** A declared body up to this size is read before the handler runs, which is cheaper than a stream. */
export const COLLECT_BYTES = 64 * 1024;
/** What a streamed request body holds at most before its source is paused. */
const REQUEST_BUFFER_BYTES = 64 * 1024;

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
  /** The source has come to its end. */
  readonly ended: boolean;
  /** Bytes pushed and not read yet. Once the reader has taken all of an ended body, a queue's worth too many. */
  readonly queued: number;
  /** Bytes the reader took. */
  readonly taken: number;
  /**
   * Drops the body and reads on: true when the rest, with what the reader left queued, ends within `most`
   * bytes; false past them, or when the source fails.
   */
  rest(most: number): Promise<boolean>;
}

/**
 * Go's server reads at most this much of an upload that the handler left, so the connection can take the next
 * request; with more left, the answer says the connection ends (net/http's maxPostHandlerReadBytes).
 */
export const DRAIN_BYTES = 256 * 1024;

/**
 * Whether the connection ends after the answer for what the handler left of its upload, as Go decides it: a
 * declared rest of `DRAIN_BYTES` or more, or an undeclared one past them. An undeclared rest that nobody took is
 * read first, as Go does; one that a handler or a streamed answer may still be reading ends the connection.
 */
export async function leftTooMuch(body: PushedBody | undefined, declared: number | undefined): Promise<boolean> {
  // what the engine has received counts as left as long as nobody read it, as Go counts what it buffered
  if (body === undefined) return false;
  if (declared !== undefined) return declared - body.taken >= DRAIN_BYTES;
  if (body.stream.locked || body.taken > 0) return !body.ended || body.queued > DRAIN_BYTES;
  return !(await body.rest(DRAIN_BYTES));
}

/** A body the engine pushes. A reader that falls behind pauses the source; once cancelled, the rest is dropped. */
export function pushedBody(source: { pause(queued: number): unknown; resume(): unknown }): PushedBody {
  let ctl: ReadableStreamDefaultController<Uint8Array> | undefined;
  /** Kept after the end, for what is still queued. */
  let queue: ReadableStreamDefaultController<Uint8Array> | undefined;
  let paused = false;
  let pushed = 0;
  let ended = false;
  /** Counts what comes once the body is dropped, for `rest`. */
  let after: { n: number; most: number; settle(ends: boolean): void } | undefined;
  const queued = (): number => (queue === undefined ? 0 : REQUEST_BUFFER_BYTES - (queue.desiredSize ?? REQUEST_BUFFER_BYTES));
  const resume = (): void => {
    if (!paused) return;
    paused = false;
    source.resume();
  };
  const drop = (): void => {
    ctl?.error(new Error("the request has been answered"));
    ctl = undefined;
    queue = undefined;
    resume();
  };
  const stream = new ReadableStream<Uint8Array>(
    {
      start(c) {
        ctl = queue = c;
      },
      pull: resume,
      cancel: () => drop(),
    },
    new ByteLengthQueuingStrategy({ highWaterMark: REQUEST_BUFFER_BYTES }),
  );
  return {
    stream,
    push(chunk) {
      pushed += chunk.byteLength;
      if (after !== undefined && (after.n += chunk.byteLength) > after.most) after.settle(false);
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
      ended = true;
      ctl?.close();
      ctl = undefined;
      after?.settle(true);
    },
    fail(reason) {
      ctl?.error(reason);
      ctl = undefined;
      queue = undefined;
      after?.settle(false);
    },
    drop,
    get ended() {
      return ended;
    },
    get queued() {
      return queued();
    },
    get taken() {
      return pushed - queued();
    },
    rest(most) {
      const n = queued();
      drop();
      if (ended || n > most) return Promise.resolve(ended && n <= most);
      return new Promise<boolean>((resolve) => {
        after = {
          n,
          most,
          settle: (ends) => {
            after = undefined;
            resolve(ends);
          },
        };
      });
    },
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

const ABORT = Symbol("abort");

/** One getter for every request: a function of its own would give each a hidden class of its own, which is slow and holds memory. */
function signalOf(this: Request): AbortSignal {
  return (this as unknown as { readonly [ABORT]: RequestAbort })[ABORT].signal;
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
  Object.defineProperty(request, ABORT, { value: p.abort, configurable: true });
  Object.defineProperty(request, "signal", { get: signalOf, configurable: true });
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
  /** See `leftTooMuch`. */
  leftTooMuch(): boolean | Promise<boolean>;
}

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
  // asked when the answer begins, as Go does; a request without a body, as most are, has nothing to wait for
  const headOf = (): Head | Promise<Head> => {
    if (close) return head;
    const left = sink.leftTooMuch();
    return left === false ? head : Promise.resolve(left).then((tooMuch) => (tooMuch ? { ...head, close: true } : head));
  };

  const bodiless = method === "HEAD" || status === 204 || status === 304;
  if (bodiless || res.body === null) {
    await sink.whole(await headOf(), undefined, bodiless ? (status === 204 ? undefined : length) : 0);
    await res.body?.cancel().catch(() => undefined);
    return;
  }
  const fast = res.bodyUsed ? undefined : (res as unknown as Record<symbol, unknown>)[FAST_TEXT_BODY];
  if (typeof fast === "string") {
    const now = headOf();
    await sink.whole(now instanceof Promise ? await now : now, fast, undefined);
    return;
  }

  let cancel = (): void => undefined;
  sink.onGone(() => cancel());
  const body = await readReady(res.body, (c) => (cancel = c));
  if (body.state === "failed") return sink.cut();
  const { chunks, size } = body;
  if (body.state === "whole" && (length === undefined || length === size)) {
    await sink.whole(await headOf(), chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks), size);
    return;
  }

  sink.start(await headOf(), length);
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
  for (const c of chunks) if (!(await put(c))) return cancel();
  while (body.state === "open") {
    const r = await body.next();
    if (r.kind === "failed") return sink.cut();
    if (r.kind === "end") break;
    if (!(await put(r.value))) return cancel();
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
