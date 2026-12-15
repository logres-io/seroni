import cluster from "node:cluster";
import http from "node:http";
import type { AddressInfo, ListenOptions as NetListenOptions } from "node:net";
import { err, ok, serviceError, startupError, type Result, type StartupError } from "@seroni/core";
import { problem, type AppHandler, type ListenOptions, type ListeningServer, type ServerAdapter } from "@seroni/http";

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
      let drainResolve: (() => void) | undefined;

      return new Promise((resolve) => {
        const server = http.createServer(async (nodeReq, nodeRes) => {
          inFlight++;
          try {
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
            const webReq = new Request(`http://${reqHost}${rawTarget}`, reqInit);
            const webRes = await handler(webReq, {
              ...(nodeReq.socket.remoteAddress !== undefined
                ? { remoteAddress: nodeReq.socket.remoteAddress }
                : {}),
              rawTarget,
            });

            const setCookies =
              typeof webRes.headers.getSetCookie === "function" ? webRes.headers.getSetCookie() : [];
            webRes.headers.forEach((v, k) => {
              if (k.toLowerCase() !== "set-cookie") {
                nodeRes.setHeader(k, v);
              }
            });
            if (setCookies.length > 0) {
              nodeRes.setHeader("Set-Cookie", setCookies);
            }

            nodeRes.statusCode = webRes.status;
            if (webRes.body === null) {
              nodeRes.end();
            } else {
              const buf = Buffer.from(await webRes.arrayBuffer());
              if (!nodeRes.hasHeader("content-length")) {
                nodeRes.setHeader("Content-Length", buf.byteLength);
              }
              nodeRes.end(buf);
            }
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
            inFlight--;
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
