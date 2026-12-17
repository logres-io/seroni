import http from "node:http";
import type { AddressInfo } from "node:net";
import { Buffer } from "node:buffer";
import { err, ok, startupError, type Result, type StartupError } from "@seroni/core";
import type { AppHandler, ListenOptions, ListeningServer, ServerAdapter } from "@seroni/http";

/**
 * A `node:http` server adapter that streams the response body as it is produced and reports a
 * client disconnect by cancelling the body. `@seroni/runtime-node` buffers a whole response before it
 * writes it, so a push stream (which never ends) would never start there; use this adapter to serve
 * `/push/stream` on Node. Bun's server streams natively.
 */
export function streamingNodeServer(): ServerAdapter {
  return {
    engine: "node-streaming",
    async listen(handler: AppHandler, opts: ListenOptions = {}): Promise<Result<ListeningServer, StartupError>> {
      const server = http.createServer((req, res) => {
        void serve(handler, req, res);
      });
      server.keepAliveTimeout = 0;
      const host = opts.host ?? "127.0.0.1";
      try {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(opts.port ?? 0, host, () => resolve());
        });
      } catch (e: unknown) {
        return err(startupError([`push: cannot listen on ${host}:${opts.port ?? 0}: ${e instanceof Error ? e.message : String(e)}`]));
      }
      const port = (server.address() as AddressInfo).port;
      return ok({
        engine: "node-streaming",
        host,
        port,
        url: `http://${host}:${port}`,
        async close(): Promise<void> {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        },
      });
    },
  };
}

async function serve(handler: AppHandler, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const host = req.headers.host ?? "localhost";
  const url = `http://${host}${req.url ?? "/"}`;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    headers.set(k, Array.isArray(v) ? v.join(", ") : v);
  }
  const method = req.method ?? "GET";
  let body: Uint8Array | undefined;
  if (method !== "GET" && method !== "HEAD") {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    body = new Uint8Array(Buffer.concat(chunks));
  }
  const request = new Request(url, { method, headers, ...(body !== undefined ? { body } : {}) });
  const response = await handler(request, { remoteAddress: req.socket.remoteAddress ?? "" });
  const out: Record<string, string> = {};
  response.headers.forEach((v, k) => {
    out[k] = v;
  });
  res.writeHead(response.status, out);
  const reader = response.body?.getReader();
  if (reader === undefined) {
    res.end();
    return;
  }
  res.on("close", () => {
    void reader.cancel().catch(() => {});
  });
  for (;;) {
    const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
    if (done) break;
    if (!res.write(value)) await new Promise<void>((resolve) => res.once("drain", resolve));
  }
  res.end();
}
