import cluster from "node:cluster";
import http from "node:http";
import type { AddressInfo, ListenOptions as NetListenOptions } from "node:net";
import { err, ok, serviceError, startupError, type Result, type StartupError } from "@seroni/core";
import { problem, type AppHandler, type ListenOptions, type ListeningServer, type ServerAdapter } from "@seroni/http";

/**
 * Writes `webRes` to `nodeRes`: headers go out as soon as the body cannot be sized without waiting,
 * chunks honour backpressure, and a client that went away cancels the body stream.
 * A body that is already complete when the handler returns keeps a fixed Content-Length.
 */
async function writeResponse(
  method: string,
  webRes: Response,
  nodeRes: http.ServerResponse,
  closeConnection: boolean,
): Promise<void> {
  const pairs: [string, string][] = [];
  webRes.headers.forEach((v, k) => {
    if (k !== "set-cookie" && !(closeConnection && k === "connection")) pairs.push([k, v]);
  });
  // While the server drains, an answer says the connection ends with it (Go's Server.Shutdown).
  if (closeConnection) pairs.push(["connection", "close"]);
  for (const c of webRes.headers.getSetCookie()) pairs.push(["set-cookie", c]);
  const status = webRes.status;
  const body = webRes.body;
  if (body === null || method === "HEAD" || status === 204 || status === 304 || status < 200) {
    nodeRes.writeHead(status, pairs.flat());
    nodeRes.end();
    if (body !== null) await body.cancel().catch(() => {});
    return;
  }
  const reader = body.getReader();
  const onClose = (): void => {
    void reader.cancel().catch(() => {});
  };
  nodeRes.once("close", onClose);
  try {
    // Reads that settle before the next macrotask need no I/O: that is a buffered body.
    const head: Uint8Array[] = [];
    let size = 0;
    let finished = false;
    // A read that lost the race stays pending and is awaited again, so no chunk is dropped.
    let pending = reader.read().catch(() => "failed" as const);
    for (;;) {
      const r = await Promise.race([
        pending,
        new Promise<"slow">((resolve) => setImmediate(() => resolve("slow"))),
      ]);
      if (r === "slow") break;
      if (r === "failed") {
        nodeRes.destroy();
        return;
      }
      if (r.done) {
        finished = true;
        break;
      }
      head.push(r.value);
      size += r.value.byteLength;
      pending = reader.read().catch(() => "failed" as const);
      // Never buffer a body that produces without pause; it is a stream, not a sized response. The
      // cap counts chunks as well as bytes: a runtime that detaches or empties a chunk's bytes
      // on read must not let an endless source grow `head` without limit.
      if (size >= 4 * 1024 * 1024 || head.length >= 256) break;
    }
    if (finished && !pairs.some(([k]) => k === "content-length")) pairs.push(["content-length", String(size)]);
    nodeRes.writeHead(status, pairs.flat());
    for (const c of head) if (!(await write(nodeRes, c))) return;
    if (finished) {
      nodeRes.end();
      return;
    }
    nodeRes.flushHeaders();
    for (;;) {
      const r = await pending;
      if (r === "failed") {
        nodeRes.destroy();
        return;
      }
      if (r.done) break;
      if (!(await write(nodeRes, r.value))) return;
      pending = reader.read().catch(() => "failed" as const);
    }
    nodeRes.end();
  } finally {
    nodeRes.off("close", onClose);
  }
}

/** Resolves false when the connection closed before the chunk could be written. */
function write(res: http.ServerResponse, chunk: Uint8Array): Promise<boolean> {
  if (res.destroyed) return Promise.resolve(false);
  if (res.write(chunk)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const settle = (v: boolean): void => {
      res.off("drain", onDrain);
      res.off("close", onClose);
      resolve(v);
    };
    const onDrain = (): void => settle(true);
    const onClose = (): void => settle(false);
    res.once("drain", onDrain);
    res.once("close", onClose);
  });
}

/**
 * Standard Node.js `node:http` `ServerAdapter`.
 */
export function nodeServer(): ServerAdapter {
  return {
    engine: "node:http",
    listen(
      handler: AppHandler,
      opts: ListenOptions = {},
    ): Promise<Result<ListeningServer, StartupError>> {
      const host = opts.host ?? "127.0.0.1";
      const port = opts.port ?? 0;
      const maxBodyBytes = opts.maxBodyBytes ?? 5 * 1024 * 1024;
      const timeoutMs = opts.requestTimeoutMs ?? 30_000;

      let inFlight = 0;
      let draining = false;
      let drainResolve: (() => void) | undefined;

      return new Promise((resolve) => {
        const server = http.createServer(async (nodeReq, nodeRes) => {
          inFlight++;
          try {
            if (draining) nodeRes.shouldKeepAlive = false;
            const method = (nodeReq.method ?? "GET").toUpperCase();
            const rawTarget = nodeReq.url ?? "/";

            // Check Content-Length upfront
            const clHeader = nodeReq.headers["content-length"];
            if (clHeader !== undefined && Number(clHeader) > maxBodyBytes) {
              const res = problem(
                serviceError(413, "PAYLOAD_TOO_LARGE", "request body exceeds maximum size"),
                { Connection: "close", "X-Content-Type-Options": "nosniff" },
              );
              const bytes = new Uint8Array(await res.arrayBuffer());
              nodeRes.statusCode = res.status;
              res.headers.forEach((v, k) => nodeRes.setHeader(k, v));
              nodeRes.end(bytes);
              nodeReq.destroy();
              return;
            }

            let bodyBytes: Uint8Array | undefined;
            if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
              const chunks: Buffer[] = [];
              let total = 0;
              let tooLarge = false;
              for await (const chunk of nodeReq) {
                const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
                total += buf.byteLength;
                if (total > maxBodyBytes) {
                  tooLarge = true;
                  break;
                }
                chunks.push(buf);
              }
              if (tooLarge) {
                const res = problem(
                  serviceError(413, "PAYLOAD_TOO_LARGE", "request body exceeds maximum size"),
                  { Connection: "close", "X-Content-Type-Options": "nosniff" },
                );
                const bytes = new Uint8Array(await res.arrayBuffer());
                nodeRes.statusCode = res.status;
                res.headers.forEach((v, k) => nodeRes.setHeader(k, v));
                nodeRes.end(bytes);
                nodeReq.destroy();
                return;
              }
              bodyBytes = chunks.length > 0 ? new Uint8Array(Buffer.concat(chunks)) : new Uint8Array(0);
            }

            const headers = new Headers();
            for (const [k, v] of Object.entries(nodeReq.headers)) {
              if (v === undefined) continue;
              if (Array.isArray(v)) {
                for (const item of v) headers.append(k, item);
              } else {
                headers.set(k, v);
              }
            }

            const reqHost = nodeReq.headers.host ?? `${host}:${port}`;
            const reqInit: RequestInit = { method, headers };
            if (bodyBytes && bodyBytes.byteLength > 0) {
              reqInit.body = bodyBytes as unknown as RequestInit["body"];
            }
            const abort = new AbortController();
            nodeRes.once("close", () => {
              if (!nodeRes.writableFinished) abort.abort();
            });
            const webReq = new Request(`http://${reqHost}${rawTarget}`, { ...reqInit, signal: abort.signal });
            const webRes = await handler(webReq, {
              ...(nodeReq.socket.remoteAddress !== undefined
                ? { remoteAddress: nodeReq.socket.remoteAddress }
                : {}),
              rawTarget,
            });
            await writeResponse(method, webRes, nodeRes, draining);
          } catch {
            if (!nodeRes.headersSent) {
              nodeRes.statusCode = 500;
              nodeRes.setHeader("Content-Type", "application/json");
              nodeRes.setHeader("X-Content-Type-Options", "nosniff");
              nodeRes.end('{"error":"INTERNAL","message":"internal error"}');
            } else if (!nodeRes.writableEnded) {
              nodeRes.end();
            }
          } finally {
            // The request is done when its answer has left, not when the handler returned: closing
            // the connections after the drain must not cut an answer that is still being flushed.
            if (!nodeRes.writableFinished && !nodeRes.destroyed) {
              await new Promise<void>((r) => {
                nodeRes.once("finish", () => r());
                nodeRes.once("close", () => r());
              });
            }
            inFlight--;
            // A connection that just became idle while draining ends now, not at the drain bound.
            if (draining && typeof server.closeIdleConnections === "function") {
              if (nodeRes.writableFinished) setImmediate(() => server.closeIdleConnections());
              else nodeRes.once("finish", () => setImmediate(() => server.closeIdleConnections()));
            }
            if (inFlight === 0 && drainResolve) {
              drainResolve();
            }
          }
        });

        server.headersTimeout = timeoutMs;
        server.requestTimeout = timeoutMs;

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
                const closePromise = new Promise<void>((resClose) => {
                  server.close(() => resClose());
                });
                if (typeof server.closeIdleConnections === "function") {
                  server.closeIdleConnections();
                }
                if (inFlight > 0) {
                  let timer: ReturnType<typeof setTimeout> | undefined;
                  try {
                    await Promise.race([
                      new Promise<void>((res) => {
                        drainResolve = res;
                      }),
                      new Promise<void>((res) => {
                        timer = setTimeout(res, drainMs);
                      }),
                    ]);
                  } finally {
                    if (timer !== undefined) clearTimeout(timer);
                  }
                }
                if (typeof server.closeAllConnections === "function") {
                  server.closeAllConnections();
                }
                await closePromise;
              },
            }),
          );
        });
      });
    },
  };
}
