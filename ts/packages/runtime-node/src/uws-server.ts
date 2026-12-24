import { STATUS_CODES } from "node:http";
import { err, ok, startupError, type Result, type StartupError } from "@seroni/core";
import { declaredLength, limitRequestBodies, type AppHandler, type ListenOptions, type ListeningServer, type ServerAdapter } from "@seroni/http";
import {
  COLLECT_BYTES,
  InFlight,
  RequestAbort,
  badRequest,
  internalError,
  leftTooMuch,
  pushedBody,
  sendResponse,
  webRequest,
  type Head,
  type PushedBody,
  type Sink,
} from "./exchange.ts";
import { nodeServer } from "./node-http-server.ts";

interface UwsRequest {
  getCaseSensitiveMethod(): string;
  getUrl(): string;
  getQuery(): string;
  forEach(cb: (key: string, value: string) => void): void;
}

interface UwsResponse {
  writeStatus(status: string): UwsResponse;
  writeHeader(key: string, value: string): UwsResponse;
  beginWrite(): UwsResponse;
  write(chunk: Uint8Array): boolean;
  tryEnd(chunk: Uint8Array, total: number): [ok: boolean, done: boolean];
  getWriteOffset(): number;
  onWritable(cb: (offset: number) => boolean): UwsResponse;
  end(body?: string | Uint8Array, closeConnection?: boolean): UwsResponse;
  endWithoutBody(reportedContentLength?: number, closeConnection?: boolean): UwsResponse;
  cork(cb: () => void): UwsResponse;
  onData(cb: (chunk: ArrayBuffer, isLast: boolean) => void): void;
  onAborted(cb: () => void): void;
  pause(): void;
  resume(): void;
  getRemoteAddressAsText(): ArrayBuffer;
  close(): UwsResponse;
}

interface UwsApp {
  /** Called with 1 for a connection as it opens, and -1 as it closes. */
  filter(cb: (res: UwsResponse, count: number) => void): UwsApp;
  any(pattern: string, handler: (res: UwsResponse, req: UwsRequest) => void): UwsApp;
  listen(host: string, port: number, cb: (token: unknown) => void): UwsApp;
  listen(host: string, port: number, options: number, cb: (token: unknown) => void): UwsApp;
  close(): UwsApp;
}

interface UwsModule {
  App(): UwsApp;
  us_listen_socket_close(token: unknown): void;
  us_socket_local_port(token: unknown): number;
  readonly LIBUS_LISTEN_EXCLUSIVE_PORT?: number;
}

/** As in this package's `optionalDependencies`; a test compares them. */
export const UWS_SPEC = "github:uNetworking/uWebSockets.js#v20.72.0";

export async function tryLoadUws(): Promise<UwsModule | undefined> {
  const loaded = await loadUws();
  return loaded.ok ? loaded.value : undefined;
}

async function loadUws(): Promise<Result<UwsModule, unknown>> {
  try {
    const modName = "uWebSockets.js";
    const mod = (await import(modName)) as { default?: UwsModule } & Partial<UwsModule>;
    const uws = (mod.default ?? mod) as UwsModule;
    return typeof uws.App === "function" ? ok(uws) : err(new Error("the module has no App"));
  } catch (e: unknown) {
    return err(e);
  }
}

/** What a request body may queue while the answer waits for the client; past it the engine stops reading at any rate. */
const MAX_QUEUED_BYTES = 16 * 1024 * 1024;
const BLOCK_BYTES = 64 * 1024;
const TAIL_BYTES = 1024;
const PROBE_BYTES = 32;
/** How long a closing server leaves the engine to send what it still holds of an ended answer. */
const FLUSH_MS = 250;

/** How long a refused upload may go on before its connection is closed, as Go's server has it. */
const LINGER_MS = 500;

/** One request: its state, its body as it arrives, and its answer. Nothing may touch `#res` once `#over`. */
class UwsExchange implements Sink {
  readonly abort = new RequestAbort();
  readonly #res: UwsResponse;
  /** The client has gone, or the answer is complete: the engine's object may no longer be used. */
  #over = false;
  #gone: (() => void) | undefined;
  /** The reader of the body is behind. */
  #wantPause = false;
  /** The engine is told to stop reading. */
  #paused = false;
  /** A write is under way, or has left bytes with the engine. */
  #writing = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #pollMs = 2;
  /** The client took something since the last write. */
  #ready = false;
  /** Settles a write that waits for the client. */
  #blocked: ((open: boolean) => void) | undefined;
  /** Called when the body has come to its end, or the client has gone. */
  #settled: (() => void) | undefined;
  #body: PushedBody | undefined;
  #received: boolean;
  readonly #uploadLength: number | undefined;
  #length: number | undefined;
  #sent = 0;
  #started = false;
  /** The engine holds bytes of a chunked body that the client has not taken. */
  #backlog = false;
  endedWithBacklog = false;

  constructor(res: UwsResponse, hasBody: boolean, declared: number | undefined) {
    this.#res = res;
    this.#received = !hasBody;
    this.#uploadLength = declared;
    res.onAborted(() => {
      this.#over = true;
      this.abort.abort();
      this.#body?.fail(new Error("the client closed the connection"));
      this.#gone?.();
      this.#blocked?.(false);
      this.#settled?.();
    });
  }

  /** True while an answer can still be given. */
  get unanswered(): boolean {
    return !this.#over && !this.#started;
  }

  /**
   * The engine sometimes forgets a connection that was paused while a write waited for the client: no event of
   * either kind comes again. So the body is paused between two writes only, and a write first lets it go on.
   */
  #hold(): void {
    this.#paused = true;
    this.#res.pause();
    if (this.#blocked !== undefined) this.#poll();
  }

  #unhold(): void {
    this.#pollMs = 2;
    if (!this.#paused || this.#over) return;
    this.#paused = false;
    this.#res.resume();
  }

  /** The whole body, then `run`. */
  collect(length: number, run: (body: Uint8Array) => void): void {
    const all = new Uint8Array(length);
    let at = 0;
    this.#res.onData((chunk, last) => {
      all.set(new Uint8Array(chunk), at);
      at += chunk.byteLength;
      if (!last) return;
      this.#received = true;
      run(at === length ? all : all.subarray(0, at));
    });
  }

  /** The body as a stream, whose reader sets the pace of the connection. */
  stream(): ReadableStream<Uint8Array> {
    const body = pushedBody({
      pause: (queued) => {
        if (this.#over) return;
        this.#wantPause = true;
        if (!this.#writing || queued > MAX_QUEUED_BYTES) this.#hold();
      },
      resume: () => {
        this.#wantPause = false;
        this.#unhold();
      },
    });
    this.#body = body;
    this.#res.onData((chunk, last) => {
      // the engine takes its buffer back when this returns
      if (chunk.byteLength > 0) body.push(new Uint8Array(chunk).slice());
      if (!last) return;
      this.#received = true;
      body.end();
      this.#settled?.();
    });
    return body.stream;
  }

  leftTooMuch(): boolean | Promise<boolean> {
    return this.#over || this.#body === undefined ? false : leftTooMuch(this.#body, this.#uploadLength);
  }

  onGone(listener: () => void): void {
    if (this.#over) listener();
    else this.#gone = listener;
  }

  #head(head: Head): void {
    this.#started = true;
    this.#res.writeStatus(`${head.status} ${STATUS_CODES[head.status] ?? ""}`);
    for (const [k, v] of head.headers) this.#res.writeHeader(k, v);
  }

  async whole(head: Head, body: Uint8Array | string | undefined, length: number | undefined): Promise<boolean> {
    if (this.#over) return false;
    this.#body?.drop();
    this.#unhold();
    if (body instanceof Uint8Array && body.byteLength > COLLECT_BYTES) {
      // `end` would keep what the client does not take yet, where a closing server loses it
      this.start(head, body.byteLength);
      const sent = await this.write(body);
      this.#over = true;
      return sent;
    }
    // Closing with an upload still on its way resets the connection, and the client may lose the answer: the
    // rest gets a moment to come.
    if (head.close && !this.#received) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, LINGER_MS);
        this.#settled = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      if (this.#over) return false;
    }
    this.#res.cork(() => {
      this.#head(head);
      if (body !== undefined) this.#res.end(body, head.close);
      else if (length === 0) this.#res.end("", head.close);
      else this.#res.endWithoutBody(length, head.close);
    });
    this.#over = true;
    return true;
  }

  start(head: Head, length: number | undefined): void {
    if (this.#over) return;
    this.#length = length;
    this.#res.cork(() => {
      this.#head(head);
      if (head.close) this.#res.writeHeader("connection", "close");
      if (length === undefined) this.#res.beginWrite();
    });
    this.#res.onWritable(() => {
      this.#flush();
      return true;
    });
  }

  /** With a writable listener the engine leaves what it holds to us, and an empty cork sends it. */
  #flush(): void {
    this.#res.cork(() => undefined);
    this.#ready = true;
    const blocked = this.#blocked;
    this.#blocked = undefined;
    blocked?.(true);
  }

  /** No event says that a client took something while its body is paused, so a waiting write asks by itself. */
  #poll(): void {
    if (this.#timer !== undefined) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#pollMs = Math.min(this.#pollMs * 2, 1000);
      if (!this.#over && this.#blocked !== undefined) this.#flush();
    }, this.#pollMs);
  }

  async write(chunk: Uint8Array): Promise<boolean> {
    this.#writing = true;
    this.#unhold();
    const open = await (this.#length === undefined ? this.#writeChunked(chunk) : this.#writeSized(chunk, this.#length));
    this.#writing = this.#backlog;
    if (this.#wantPause && !this.#writing && !this.#over) this.#hold();
    return open;
  }

  /** Resolves when the client has taken something since the last write, and false when it has gone. */
  #writable(): Promise<boolean> {
    if (this.#over) return Promise.resolve(false);
    if (this.#ready) return Promise.resolve(true);
    return new Promise((resolve) => {
      this.#blocked = resolve;
      if (this.#paused) this.#poll();
    });
  }

  /** The engine keeps nothing of a body of a known length: what did not fit is offered again. */
  async #writeSized(chunk: Uint8Array, length: number): Promise<boolean> {
    this.#sent += chunk.byteLength;
    // the last byte ends the answer, and the engine's object with it
    if (this.#sent >= length) this.#body?.drop();
    for (let rest = chunk; !this.#over; ) {
      const from = this.#res.getWriteOffset();
      let fits = false;
      this.#ready = false;
      this.#res.cork(() => {
        let done = false;
        [fits, done] = this.#res.tryEnd(rest, length);
        if (done) this.#over = true;
      });
      if (fits || this.#over) return true;
      rest = rest.subarray(this.#res.getWriteOffset() - from);
      if (!(await this.#writable())) return false;
    }
    return false;
  }

  /**
   * A chunked write is always taken, and what the client does not read is kept by the engine. Only the next
   * write says whether that is gone, so the tail of each block is held back to ask with: at each writable
   * event a few bytes, until the engine holds nothing. It so never holds much more than one block.
   */
  async #writeChunked(chunk: Uint8Array): Promise<boolean> {
    let at = 0;
    const put = (n: number): void => {
      const part = chunk.subarray(at, at + n);
      at += part.byteLength;
      this.#ready = false;
      this.#res.cork(() => {
        this.#backlog = !this.#res.write(part);
      });
    };
    while (at < chunk.byteLength) {
      if (this.#over) return false;
      if (this.#backlog) {
        if (!(await this.#writable())) return false;
        put(PROBE_BYTES);
        continue;
      }
      const rest = chunk.byteLength - at;
      const block = Math.min(rest, BLOCK_BYTES);
      put(block > 2 * TAIL_BYTES ? block - TAIL_BYTES : block);
      if (!this.#backlog && block > 2 * TAIL_BYTES) put(TAIL_BYTES);
    }
    return true;
  }

  end(): void {
    // a body of a known length ended with its last byte
    if (this.#over) return;
    this.#body?.drop();
    this.#unhold();
    this.#over = true;
    this.endedWithBacklog = this.#backlog;
    // never `end("", true)`: after a chunked body the engine writes a header into the terminator
    this.#res.cork(() => this.#res.end());
  }

  cut(): void {
    if (this.#over) return;
    this.#res.close();
  }
}

/**
 * High-performance Node.js `ServerAdapter` powered by `uWebSockets.js`. When the native addon cannot be loaded the
 * application does not start: serving with `node:http`, several times slower, is a choice (`nodeServer()`) and not
 * an accident of an install. A program compiled by Perry, which cannot load an addon, is served by `node:http`.
 *
 * The engine ends a connection on which nothing moved for about ten seconds while it was idle, while a body
 * was arriving, or while a client did not read what waits for it. A stream that is only silent is kept.
 */
export function uwsServer(): ServerAdapter {
  let activeEngine = "uWebSockets.js";

  return {
    get engine(): string {
      return activeEngine;
    },

    async listen(
      app: AppHandler,
      opts: ListenOptions = {},
    ): Promise<Result<ListeningServer, StartupError>> {
      if (process.versions["perry"] !== undefined) {
        activeEngine = "node:http";
        return nodeServer().listen(app, opts);
      }
      const loaded = await loadUws();
      if (!loaded.ok) {
        const reason = loaded.error instanceof Error ? loaded.error.message.split("\n", 1)[0]! : String(loaded.error);
        return err(
          startupError([
            `uWebSockets.js could not be loaded on Node ${process.versions.node} (${process.platform} ${process.arch}): ${reason}. ` +
              "Install the optional dependencies (`optional = false` in bunfig.toml and `npm install --omit=optional` leave them out). " +
              `npm 12 skips this one unless the application's own optionalDependencies have "uWebSockets.js": "${UWS_SPEC}" ` +
              "and its .npmrc has allow-git=root; pnpm 12 needs `blockExoticSubdeps: false` in pnpm-workspace.yaml. " +
              "Or choose the slower node:http with createServerAdapter({ preferNodeHttp: true })",
          ]),
        );
      }
      const uws = loaded.value;

      const handler = opts.maxBodyBytes === undefined ? app : limitRequestBodies(app, opts.maxBodyBytes);
      const host = opts.host ?? "127.0.0.1";
      const port = opts.port ?? 0;
      const defaultHost = `${host}:${port}`;
      const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });
      const inFlight = new InFlight();
      let draining = false;

      return new Promise((resolve) => {
        const server = uws.App();

        const most = opts.maxConnections ?? 0;
        if (most > 0) {
          let connections = 0;
          server.filter((conn, count) => {
            connections += count;
            if (count > 0 && connections > most) conn.close();
          });
        }

        server.any("/*", (uwsRes, uwsReq) => {
          // the engine's request is only valid until this returns
          const method = uwsReq.getCaseSensitiveMethod();
          const path = uwsReq.getUrl();
          const query = uwsReq.getQuery();
          const target = query ? `${path}?${query}` : path;
          const headers = new Headers();
          uwsReq.forEach((k, v) => headers.append(k, v));
          const remoteAddress = utf8.decode(uwsRes.getRemoteAddressAsText());

          const declared = declaredLength({ headers });
          const hasBody = (declared ?? 0) > 0 || headers.has("transfer-encoding");
          const exchange = new UwsExchange(uwsRes, hasBody, declared);

          const run = async (body: Uint8Array | ReadableStream<Uint8Array> | undefined): Promise<void> => {
            inFlight.enter();
            try {
              const made = webRequest({ method, target, headers, defaultHost, body, abort: exchange.abort });
              const res = made === undefined ? badRequest() : await handler(made.request, { remoteAddress, rawTarget: made.rawTarget });
              await sendResponse(method, res, draining, exchange);
            } catch {
              if (exchange.unanswered) await sendResponse(method, internalError(), draining, exchange);
              else exchange.cut();
            } finally {
              // the engine does not say when it has sent the rest
              if (exchange.endedWithBacklog) setTimeout(() => inFlight.leave(), FLUSH_MS);
              else inFlight.leave();
            }
          };

          if (!hasBody) void run(undefined);
          else if (declared !== undefined && declared <= Math.min(COLLECT_BYTES, opts.maxBodyBytes ?? COLLECT_BYTES)) {
            exchange.collect(declared, (body) => void run(body));
          } else void run(exchange.stream());
        });

        const onListen = (listenToken: unknown): void => {
          if (!listenToken) {
            resolve(
              err(startupError([`uWebSockets.js failed to bind ${host}:${port}`])),
            );
            return;
          }
          const boundPort = uws.us_socket_local_port(listenToken);
          resolve(
            ok({
              engine: "uWebSockets.js",
              host,
              port: boundPort,
              url: `http://${host}:${boundPort}`,
              async close(drainMs = 10_000): Promise<void> {
                if (draining) return;
                draining = true;
                uws.us_listen_socket_close(listenToken);
                await inFlight.settled(drainMs);
                // an answer written in the engine's own callback leaves when that returns
                await new Promise((r) => setImmediate(r));
                // ends the idle connections, and whatever the drain did not wait for
                server.close();
              },
            }),
          );
        };

        if (opts.reusePort === true) {
          // LIBUS_LISTEN_DEFAULT (0) enables SO_REUSEPORT on non-zero ports in uSockets.
          server.listen(host, port, 0, onListen);
        } else if (opts.reusePort === false) {
          server.listen(host, port, uws.LIBUS_LISTEN_EXCLUSIVE_PORT ?? 1, onListen);
        } else {
          server.listen(host, port, onListen);
        }
      });
    },
  };
}
