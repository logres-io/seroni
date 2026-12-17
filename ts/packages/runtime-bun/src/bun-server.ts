import { err, ok, startupError, type Result, type StartupError } from "@seroni/core";
import type { AppHandler, ListenOptions, ListeningServer, ServerAdapter } from "@seroni/http";

export interface BunServerOptions {
  readonly idleTimeoutSeconds?: number;
}

/**
 * Native Bun `ServerAdapter` powered by `Bun.serve` (zero-conversion WHATWG Request/Response).
 */
export function bunServer(serverOpts?: BunServerOptions): ServerAdapter {
  return {
    engine: "Bun.serve",
    async listen(
      handler: AppHandler,
      opts: ListenOptions = {},
    ): Promise<Result<ListeningServer, StartupError>> {
      const host = opts.host ?? "127.0.0.1";
      const port = opts.port ?? 0;
      const maxBodyBytes = opts.maxBodyBytes ?? 5 * 1024 * 1024;
      const idleTimeout =
        serverOpts?.idleTimeoutSeconds ??
        Math.max(1, Math.min(255, Math.ceil((opts.requestTimeoutMs ?? 30_000) / 1000)));

      let inFlight = 0;
      let draining = false;
      let drainResolve: (() => void) | undefined;

      try {
        const server = Bun.serve({
          hostname: host,
          port,
          ...(opts.reusePort !== undefined ? { reusePort: opts.reusePort } : {}),
          maxRequestBodySize: maxBodyBytes,
          idleTimeout,
          fetch: async (req, srv) => {
            inFlight++;
            try {
              const ip = srv.requestIP(req)?.address;
              const res = await handler(req, ip !== undefined ? { remoteAddress: ip } : {});
              if (!draining) return res;
              // While the server drains, an answer says its connection ends with it.
              const headers = new Headers(res.headers);
              headers.set("connection", "close");
              return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
            } finally {
              inFlight--;
              if (inFlight === 0 && drainResolve) {
                drainResolve();
              }
            }
          },
        });

        const boundPort = server.port ?? port;
        return ok({
          engine: "Bun.serve",
          host,
          port: boundPort,
          url: `http://${host}:${boundPort}`,
          async close(drainMs = 10_000): Promise<void> {
            draining = true;
            // Stop accepting new connections; wait for in-flight up to drainMs
            server.stop(false);
            if (inFlight > 0) {
              let timer: ReturnType<typeof setTimeout> | undefined;
              try {
                await Promise.race([
                  new Promise<void>((resolve) => {
                    drainResolve = resolve;
                  }),
                  new Promise<void>((resolve) => {
                    timer = setTimeout(resolve, drainMs);
                  }),
                ]);
              } finally {
                if (timer !== undefined) clearTimeout(timer);
              }
            }
            server.stop(true);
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
