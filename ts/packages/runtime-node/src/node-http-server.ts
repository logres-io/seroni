import cluster from "node:cluster";
import http from "node:http";
import type { AddressInfo, ListenOptions as NetListenOptions } from "node:net";
import { err, ok, startupError, type Result, type StartupError } from "@seroni/core";
import { declaredLength, limitRequestBodies, type AppHandler, type ListenOptions, type ListeningServer, type ServerAdapter } from "@seroni/http";
import { COLLECT_BYTES, InFlight, RequestAbort, badRequest, internalError, leftTooMuch, pushedBody, sendResponse, webRequest, type Head, type PushedBody, type Sink } from "./exchange.ts";

/** How long a refused upload may go on before its connection is closed, as Go's server has it. */
const LINGER_MS = 500;

/** One answer over `node:http`. */
class NodeSink implements Sink {
  readonly #req: http.IncomingMessage;
  readonly #res: http.ServerResponse;
  /** The request body, when the handler got it as a stream. */
  body: PushedBody | undefined;
  readonly #declared: number | undefined;

  constructor(req: http.IncomingMessage, res: http.ServerResponse, declared: number | undefined) {
    this.#req = req;
    this.#res = res;
    this.#declared = declared;
  }

  leftTooMuch(): Promise<boolean> {
    return leftTooMuch(this.body, this.#declared);
  }

  /** What the handler left of the body is dropped as it comes. */
  #dropBody(): void {
    this.body?.drop();
    if (!this.#req.readableEnded) this.#req.resume();
  }

  onGone(listener: () => void): void {
    if (this.#res.destroyed) listener();
    else this.#res.once("close", listener);
  }

  #head(head: Head, length: number | undefined): void {
    const flat = head.headers.flat() as string[];
    if (head.close) flat.push("connection", "close");
    if (length !== undefined) flat.push("content-length", String(length));
    this.#res.writeHead(head.status, flat);
  }

  async whole(head: Head, body: Uint8Array | string | undefined, length: number | undefined): Promise<boolean> {
    this.#head(head, body === undefined ? length : Buffer.byteLength(body));
    this.#dropBody();
    if (head.close && body !== undefined && !this.#req.complete) {
      // Closing with an upload still on its way resets the connection, and the client may lose the answer:
      // it gets a moment to read it and stop.
      this.#res.write(body);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, LINGER_MS);
        const settle = (): void => {
          clearTimeout(timer);
          resolve();
        };
        this.#req.once("end", settle);
        this.#res.once("close", settle);
      });
      this.#res.end();
    } else this.#res.end(body);
    return !this.#res.destroyed;
  }

  start(head: Head, length: number | undefined): void {
    this.#head(head, length);
    this.#res.flushHeaders();
  }

  write(chunk: Uint8Array): Promise<boolean> {
    const res = this.#res;
    if (res.destroyed) return Promise.resolve(false);
    if (res.write(chunk)) return Promise.resolve(true);
    return new Promise((resolve) => {
      const settle = (open: boolean): void => {
        res.off("drain", onDrain);
        res.off("close", onClose);
        resolve(open);
      };
      const onDrain = (): void => settle(true);
      const onClose = (): void => settle(false);
      res.once("drain", onDrain);
      res.once("close", onClose);
    });
  }

  end(): void {
    this.#dropBody();
    this.#res.end();
  }

  cut(): void {
    this.#res.destroy();
  }
}

function streamBody(req: http.IncomingMessage): PushedBody {
  const body = pushedBody(req);
  req.on("data", (chunk: Buffer) => body.push(chunk));
  req.once("end", () => body.end());
  req.once("error", (e) => body.fail(e));
  req.once("close", () => {
    if (!req.readableEnded) body.fail(new Error("the client closed the connection"));
  });
  return body;
}

async function collectBody(req: http.IncomingMessage): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
}

function headersOf(req: http.IncomingMessage): Headers {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) for (const item of v) headers.append(k, item);
    else headers.set(k, v);
  }
  return headers;
}

/**
 * Standard Node.js `node:http` `ServerAdapter`.
 */
export function nodeServer(): ServerAdapter {
  return {
    engine: "node:http",
    listen(
      app: AppHandler,
      opts: ListenOptions = {},
    ): Promise<Result<ListeningServer, StartupError>> {
      const handler = opts.maxBodyBytes === undefined ? app : limitRequestBodies(app, opts.maxBodyBytes);
      const collect = Math.min(COLLECT_BYTES, opts.maxBodyBytes ?? COLLECT_BYTES);
      const host = opts.host ?? "127.0.0.1";
      const port = opts.port ?? 0;
      const defaultHost = `${host}:${port}`;
      const timeoutMs = opts.requestTimeoutMs ?? 30_000;

      const inFlight = new InFlight();
      let draining = false;

      return new Promise((resolve) => {
        const server = http.createServer(async (nodeReq, nodeRes) => {
          inFlight.enter();
          const method = nodeReq.method ?? "GET";
          const headers = headersOf(nodeReq);
          const declared = declaredLength({ headers });
          const sink = new NodeSink(nodeReq, nodeRes, declared);
          const abort = new RequestAbort();
          nodeRes.once("close", () => {
            if (!nodeRes.writableFinished) abort.abort();
          });
          try {
            const hasBody = (declared ?? 0) > 0 || headers.has("transfer-encoding");
            let body: Uint8Array | ReadableStream<Uint8Array> | undefined;
            if (hasBody && declared !== undefined && declared <= collect) body = await collectBody(nodeReq);
            else if (hasBody) body = (sink.body = streamBody(nodeReq)).stream;
            const made = webRequest({ method, target: nodeReq.url ?? "/", headers, defaultHost, body, abort });
            const remoteAddress = nodeReq.socket.remoteAddress;
            const res =
              made === undefined
                ? badRequest()
                : await handler(made.request, { ...(remoteAddress !== undefined ? { remoteAddress } : {}), rawTarget: made.rawTarget });
            await sendResponse(method, res, draining, sink);
          } catch {
            if (nodeRes.headersSent || nodeRes.destroyed) sink.cut();
            else await sendResponse(method, internalError(), draining, sink);
          } finally {
            // The request is done when its answer has left, not when the handler returned: closing
            // the connections after the drain must not cut an answer that is still being flushed.
            if (!nodeRes.writableFinished && !nodeRes.destroyed) {
              await new Promise<void>((r) => {
                nodeRes.once("finish", () => r());
                nodeRes.once("close", () => r());
              });
            }
            inFlight.leave();
            // A connection that just became idle while draining ends now, not at the drain bound.
            if (draining) setImmediate(() => server.closeIdleConnections());
          }
        });

        // how long a request may take to arrive, and how long a connection waits for the next one
        server.headersTimeout = timeoutMs;
        server.requestTimeout = timeoutMs;
        server.keepAliveTimeout = timeoutMs;

        if (opts.maxConnections !== undefined && opts.maxConnections > 0) server.maxConnections = opts.maxConnections;

        server.once("error", (e: Error) => {
          resolve(err(startupError([`node:http failed to bind ${host}:${port}: ${e.message}`])));
        });

        const listenOpts: NetListenOptions = { port, host };
        // Inside a node:cluster worker, Node shares the listening socket via cluster IPC
        // (and combining reusePort with cluster or macOS libuv throws ENOTSUP/EINVAL).
        // Outside node:cluster on Linux/FreeBSD, pass reusePort directly to libuv.
        if (
          opts.reusePort === true &&
          !cluster.isWorker &&
          (process.platform === "linux" || process.platform === "freebsd")
        ) {
          listenOpts.reusePort = true;
        }

        server.listen(listenOpts, () => {
          const addr = server.address() as AddressInfo;
          resolve(
            ok({
              engine: "node:http",
              host,
              port: addr.port,
              url: `http://${host}:${addr.port}`,
              async close(drainMs = 10_000): Promise<void> {
                draining = true;
                const closed = new Promise<void>((resClose) => {
                  server.close(() => resClose());
                });
                server.closeIdleConnections();
                await inFlight.settled(drainMs);
                server.closeAllConnections();
                await closed;
              },
            }),
          );
        });
      });
    },
  };
}
