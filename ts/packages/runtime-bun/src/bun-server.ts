import { err, ok, startupError, type Result, type StartupError } from "@seroni/core";
import { isStreamed, isWatched, limitRequestBodies, readReady, rebuilt, withHeaders, type AppHandler, type ListenOptions, type ListeningServer, type ServerAdapter } from "@seroni/http";

export interface BunServerOptions {
  readonly idleTimeoutSeconds?: number;
}

/** How long a refused upload may go on before its connection is closed, as Go's server has it. */
const LINGER_MS = 500;

/**
 * Reads the rest of a refused upload and drops it. Closing while it is on its way resets the connection, and
 * the client may then lose the answer.
 */
async function lingerOn(req: Request): Promise<void> {
  if (req.body === null || req.body.locked) return;
  const reader = req.body.getReader();
  const timer = setTimeout(() => void reader.cancel().catch(() => undefined), LINGER_MS);
  try {
    while (!(await reader.read()).done);
  } catch {
    // the client went away
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Bun sends every stream chunked. A body that the application watches to its end is a stream, so one that
 * was complete all the same is made whole again, and keeps its length.
 */
async function settled(res: Response): Promise<Response> {
  if (!isWatched(res) || isStreamed(res) || res.body === null) return res;
  const body = await readReady(res.body);
  if (body.state === "whole") return rebuilt(res, body.chunks.length === 1 ? body.chunks[0]! : Buffer.concat(body.chunks));
  let at = 0;
  return rebuilt(
    res,
    new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          const ready = body.chunks[at++];
          if (ready !== undefined) return controller.enqueue(ready);
          const r = body.state === "failed" ? { kind: "failed" as const } : await body.next();
          if (r.kind === "chunk") controller.enqueue(r.value);
          else if (r.kind === "end") controller.close();
          else controller.error(new Error("the answer's body failed"));
        },
        cancel: body.cancel,
      },
      { highWaterMark: 0 },
    ),
  );
}

/**
 * Native Bun `ServerAdapter` powered by `Bun.serve` (zero-conversion WHATWG Request/Response).
 *
 * The idle timeout covers a connection between two requests and an answer of a known length. It does not cut
 * a handler that is slow, nor a live stream that is silent: an event stream, or an answer marked as streamed.
 */
export function bunServer(serverOpts?: BunServerOptions): ServerAdapter {
  return {
    engine: "Bun.serve",
    async listen(
      app: AppHandler,
      opts: ListenOptions = {},
    ): Promise<Result<ListeningServer, StartupError>> {
      const handler = opts.maxBodyBytes === undefined ? app : limitRequestBodies(app, opts.maxBodyBytes);
      const host = opts.host ?? "127.0.0.1";
      const port = opts.port ?? 0;
      const idleTimeout =
        serverOpts?.idleTimeoutSeconds ??
        Math.max(1, Math.min(255, Math.ceil((opts.requestTimeoutMs ?? 30_000) / 1000)));
      let draining = false;
      if ((opts.maxConnections ?? 0) > 0) {
        return err(
          startupError([
            {
              module: "http",
              key: "http.max-connections",
              message:
                "module 'http': key 'http.max-connections': Bun.serve cannot limit its connections; set it to 0, or run on Node.js",
            },
          ]),
        );
      }

      try {
        const server = Bun.serve({
          hostname: host,
          port,
          ...(opts.reusePort !== undefined ? { reusePort: opts.reusePort } : {}),
          // The application has the limits. Bun would answer 413 without an envelope; a body that nobody
          // reads is not buffered, its client waits.
          maxRequestBodySize: Number.MAX_SAFE_INTEGER,
          idleTimeout,
          fetch: async (req, srv) => {
            // Bun counts the time a handler thinks as idle, and would cut the connection without an answer
            srv.timeout(req, 0);
            const ip = srv.requestIP(req)?.address;
            const res = await settled(await handler(req, ip !== undefined ? { remoteAddress: ip } : {}));
            if (res.status === 413) await lingerOn(req);
            if (!isStreamed(res)) srv.timeout(req, idleTimeout);
            // While the server drains, an answer says its connection ends with it.
            return draining ? withHeaders(res, (h) => h.set("connection", "close")) : res;
          },
          error: () => Response.json({ error: "INTERNAL", message: "internal error" }, { status: 500, headers: { "X-Content-Type-Options": "nosniff" } }),
        });

        const boundPort = server.port ?? port;
        return ok({
          engine: "Bun.serve",
          host,
          port: boundPort,
          url: `http://${host}:${boundPort}`,
          async close(drainMs = 10_000): Promise<void> {
            draining = true;
            let timer: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([
              // takes no new connection, and resolves when every answer has left, the streamed ones too
              server.stop(false),
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, drainMs);
              }),
            ]);
            clearTimeout(timer);
            void server.stop(true);
          },
        });
      } catch (e: unknown) {
        return err(
          startupError([
            `Bun.serve failed to bind ${host}:${port}: ${e instanceof Error ? e.message : String(e)}`,
          ]),
        );
      }
    },
  };
}
