import { err, ok, serviceError, startupError, type Result, type StartupError } from "@seroni/core";
import { problem, type AppHandler, type ListenOptions, type ListeningServer, type ServerAdapter } from "@seroni/http";
import { nodeServer } from "./node-http-server.ts";

interface UwsRequest {
  getMethod(): string;
  getUrl(): string;
  getQuery(): string;
  forEach(cb: (key: string, value: string) => void): void;
}

interface UwsResponse {
  writeStatus(status: string): UwsResponse;
  writeHeader(key: string, value: string): UwsResponse;
  end(body?: string | Uint8Array): UwsResponse;
  cork(cb: () => void): UwsResponse;
  onData(cb: (chunk: ArrayBuffer, isLast: boolean) => void): void;
  onAborted(cb: () => void): void;
  getRemoteAddressAsText(): ArrayBuffer;
  close(): UwsResponse;
}

interface UwsApp {
  any(pattern: string, handler: (res: UwsResponse, req: UwsRequest) => void): UwsApp;
  listen(host: string, port: number, cb: (token: unknown) => void): UwsApp;
  listen(host: string, port: number, options: number, cb: (token: unknown) => void): UwsApp;
}

interface UwsModule {
  App(): UwsApp;
  us_listen_socket_close(token: unknown): void;
  us_socket_local_port(token: unknown): number;
  readonly LIBUS_LISTEN_EXCLUSIVE_PORT?: number;
}

const UTF8_DECODER = new TextDecoder();
const FAST_TEXT_BODY = Symbol.for("seroni.http.fastTextBody");

export async function tryLoadUws(): Promise<UwsModule | undefined> {
  try {
    const modName = "uWebSockets.js";
    const mod = (await import(modName)) as { default?: UwsModule } & Partial<UwsModule>;
    const uws = (mod.default ?? mod) as UwsModule;
    if (typeof uws.App === "function") return uws;
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * High-performance Node.js `ServerAdapter` powered by `uWebSockets.js`
 * (automatically falls back to `node:http` if the native addon cannot be loaded).
 */
export function uwsServer(): ServerAdapter {
  let activeEngine = "uWebSockets.js";

  return {
    get engine(): string {
      return activeEngine;
    },

    async listen(
      handler: AppHandler,
      opts: ListenOptions = {},
    ): Promise<Result<ListeningServer, StartupError>> {
      const uws = await tryLoadUws();
      if (!uws) {
        activeEngine = "node:http";
        return nodeServer().listen(handler, opts);
      }

      const host = opts.host ?? "127.0.0.1";
      const port = opts.port ?? 0;
      const maxBodyBytes = opts.maxBodyBytes ?? 5 * 1024 * 1024;
      let inFlight = 0;
      let drainResolve: (() => void) | undefined;

      return new Promise((resolve) => {
        const app = uws.App();

        app.any("/*", (uwsRes, uwsReq) => {
          let aborted = false;
          uwsRes.onAborted(() => {
            aborted = true;
          });

          // Copy uWebSockets request metadata synchronously before returning
          const method = uwsReq.getMethod().toUpperCase();
          const urlPath = uwsReq.getUrl();
          const query = uwsReq.getQuery();
          const rawTarget = query ? `${urlPath}?${query}` : urlPath;
          const headers = new Headers();
          uwsReq.forEach((k, v) => {
            headers.append(k, v);
          });
          const remoteAddress = UTF8_DECODER.decode(new Uint8Array(uwsRes.getRemoteAddressAsText()));

          const sendWebResponse = async (webRes: Response): Promise<void> => {
            const fastBody =
              !webRes.bodyUsed
                ? (webRes as unknown as Record<symbol, unknown>)[FAST_TEXT_BODY]
                : undefined;
            if (typeof fastBody === "string") {
              if (aborted) return;
              uwsRes.cork(() => {
                uwsRes.writeStatus(`${webRes.status}`);
                webRes.headers.forEach((v, k) => {
                  uwsRes.writeHeader(k, v);
                });
                if (fastBody.length > 0) {
                  uwsRes.end(fastBody);
                } else {
                  uwsRes.end();
                }
              });
              return;
            }
            const payload =
              webRes.body === null ? undefined : new Uint8Array(await webRes.arrayBuffer());
            if (aborted) return;
            uwsRes.cork(() => {
              uwsRes.writeStatus(`${webRes.status}`);
              webRes.headers.forEach((v, k) => {
                uwsRes.writeHeader(k, v);
              });
              if (payload && payload.byteLength > 0) {
                uwsRes.end(payload);
              } else {
                uwsRes.end();
              }
            });
          };

          const clHeader = headers.get("content-length");
          if (clHeader !== null && Number(clHeader) > maxBodyBytes) {
            const tooBig = problem(
              serviceError(413, "PAYLOAD_TOO_LARGE", "request body exceeds maximum size"),
              { Connection: "close", "X-Content-Type-Options": "nosniff" },
            );
            void sendWebResponse(tooBig);
            return;
          }

          const chunks: Uint8Array[] = [];
          let totalBytes = 0;
          let exceeded = false;

          const finish = async (): Promise<void> => {
            if (aborted) return;
            if (exceeded) {
              const tooBig = problem(
                serviceError(413, "PAYLOAD_TOO_LARGE", "request body exceeds maximum size"),
                { Connection: "close", "X-Content-Type-Options": "nosniff" },
              );
              await sendWebResponse(tooBig);
              return;
            }
            inFlight++;
            try {
              let body: Uint8Array | undefined;
              if (chunks.length === 1) {
                body = chunks[0];
              } else if (chunks.length > 1) {
                body = new Uint8Array(totalBytes);
                let off = 0;
                for (const c of chunks) {
                  body.set(c, off);
                  off += c.byteLength;
                }
              }
              const reqHost = headers.get("host") ?? `${host}:${port}`;
              const reqInit: RequestInit = { method, headers };
              if (body && body.byteLength > 0 && method !== "GET" && method !== "HEAD") {
                reqInit.body = body as unknown as RequestInit["body"];
              }
              const webReq = new Request(`http://${reqHost}${rawTarget}`, reqInit);
              const webRes = await handler(webReq, { remoteAddress, rawTarget });
              await sendWebResponse(webRes);
            } catch {
              if (!aborted) {
                uwsRes.cork(() => {
                  uwsRes.writeStatus("500");
                  uwsRes.writeHeader("Content-Type", "application/json");
                  uwsRes.writeHeader("X-Content-Type-Options", "nosniff");
                  uwsRes.end('{"error":"INTERNAL","message":"internal error"}');
                });
              }
            } finally {
              inFlight--;
              if (inFlight === 0 && drainResolve) {
                drainResolve();
              }
            }
          };

          if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
            void finish();
          } else {
            uwsRes.onData((ab, isLast) => {
              if (ab.byteLength > 0 && !exceeded) {
                totalBytes += ab.byteLength;
                if (totalBytes > maxBodyBytes) {
                  exceeded = true;
                } else {
                  const copy = new Uint8Array(ab.byteLength);
                  copy.set(new Uint8Array(ab));
                  chunks.push(copy);
                }
              }
              if (isLast) {
                void finish();
              }
            });
          }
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
                uws.us_listen_socket_close(listenToken);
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
              },
            }),
          );
        };

        if (opts.reusePort === true) {
          // LIBUS_LISTEN_DEFAULT (0) enables SO_REUSEPORT on non-zero ports in uSockets.
          app.listen(host, port, 0, onListen);
        } else if (opts.reusePort === false) {
          app.listen(host, port, uws.LIBUS_LISTEN_EXCLUSIVE_PORT ?? 1, onListen);
        } else {
          app.listen(host, port, onListen);
        }
      });
    },
  };
}
