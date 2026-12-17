import { err, ok, startupError, type Result, type StartupError } from "@seroni/core";
import { declaredLength, isStreamed, isWatched, limitRequestBodies, readReady, rebuilt, withHeaders, type AppHandler, type ListenOptions, type ListeningServer, type ServerAdapter } from "@seroni/http";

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
 * Go's server reads at most this much of an upload that the handler left, so the connection can take the next
 * request; with more left, the answer says the connection ends (net/http's maxPostHandlerReadBytes).
 */
const DRAIN_BYTES = 256 * 1024;

function once<T>(make: () => T): () => T {
  let made: { value: T } | undefined;
  return () => (made ??= { value: make() }).value;
}

interface Upload {
  /**
   * Whether the connection ends after the answer for an upload that nobody took, as Go decides it: a declared
   * one of `DRAIN_BYTES` or more, or an undeclared one past them, which is read up to there first.
   */
  leftTooMuch(): Promise<boolean>;
  /** Reads the rest for a moment, so that closing does not reset the connection under the answer. */
  linger(): Promise<void>;
}

/**
 * Watches an upload long enough to matter; Bun drops a shorter rest itself. An upload that the handler took is
 * left to Bun as well: a streamed answer may still be reading it, so nothing here may read it, and closing with
 * it on its way could lose the answer. Its getter says whether `req.body` was taken.
 */
function watchUpload(req: Request): Upload | undefined {
  const declared = declaredLength(req);
  if (declared === undefined ? !req.headers.has("transfer-encoding") : declared < DRAIN_BYTES) return undefined;
  const native = Object.getOwnPropertyDescriptor(Request.prototype, "body")?.get;
  if (native === undefined) return undefined;
  const source = once(() => native.call(req) as ReadableStream<Uint8Array> | null);
  const reader = once(() => source()!.getReader());
  let given = false;
  let taken = 0;
  let ended = false;
  const read = async (): Promise<Uint8Array | undefined> => {
    const r = await reader().read();
    if (r.done) ended = true;
    else taken += r.value.byteLength;
    return r.value;
  };
  Object.defineProperty(req, "body", {
    configurable: true,
    get: () => {
      given = true;
      return source();
    },
  });
  return {
    async leftTooMuch() {
      if (given || req.bodyUsed || source() === null) return false;
      if (declared !== undefined) return declared >= DRAIN_BYTES;
      try {
        while ((await read()) !== undefined) if (taken > DRAIN_BYTES) return true;
        return false;
      } catch {
        return true;
      }
    },
    async linger() {
      const timer = setTimeout(() => void reader().cancel().catch(() => undefined), LINGER_MS);
      try {
        while (!ended) await read();
      } catch {
        // the client went away
      } finally {
        clearTimeout(timer);
      }
    },
  };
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
            const upload = watchUpload(req);
            const res = await settled(await handler(req, ip !== undefined ? { remoteAddress: ip } : {}));
            let close = draining;
            if (res.status === 413) await lingerOn(req);
            else if (!close && upload !== undefined && (await upload.leftTooMuch())) {
              close = true;
              await upload.linger();
            }
            if (!isStreamed(res)) srv.timeout(req, idleTimeout);
            // While the server drains, an answer says its connection ends with it.
            return close ? withHeaders(res, (h) => h.set("connection", "close")) : res;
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
