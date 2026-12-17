import {
  Setting,
  between,
  err,
  errorFields,
  formatNanos,
  ok,
  startupError,
  type Boot,
  type Declarations,
  type Module,
  type Result,
  type Serve,
  type SettingHandle,
  type StartupError,
  type StartupProblem,
} from "@seroni/core";
import { compileApp, type CompiledHttpApp } from "./app-handler.ts";
import { healthRoutes, metricsRoutes } from "./endpoints.ts";
import {
  DEFAULT_CORS_EXPOSED,
  DEFAULT_CORS_HEADERS,
  DEFAULT_CORS_MAX_AGE_SECONDS,
  DEFAULT_CORS_METHODS,
  checkCorsMethods,
  checkCorsOrigins,
  checkHeaderNames,
  cors,
} from "./middleware.ts";
import { PROFILING_PATH, profilingRoutes, runtimeProfiler, type RuntimeProfiler } from "./profiling.ts";
import type { SpaBundle } from "./spa.ts";
import type {
  ContextResolver,
  HttpMiddleware,
  ListeningServer,
  Route,
  ServerAdapter,
} from "./types.ts";

export const HTTP_MODULE_ID = "http";

const NS_PER_MS = 1_000_000n;
const DEFAULT_DRAIN_MS = 10_000;

const LITERAL_PATH = /^(\/[A-Za-z0-9._~-]+)+$/;

/** The `http.*` settings (http contract section 8 and 13.4; config-and-code section 3.4). */
export const httpSettings = {
  host: Setting.string("http.host", "Address the HTTP server binds to.").default("0.0.0.0"),
  port: Setting.integer("http.port", "Port the HTTP server listens on; 0 picks any free port.")
    .checked(between(0, 65_535))
    .default(8080),
  maxBodyBytes: Setting.long("http.max-body-bytes", "Largest request body accepted, in bytes; larger requests get 413.")
    .checked(between(0, Number.MAX_SAFE_INTEGER))
    .default(5_242_880),
  maxConnections: Setting.integer(
    "http.max-connections",
    "Maximum concurrent TCP connections accepted by the HTTP server; 0 means unlimited.",
  )
    .checked(between(0, 1_000_000))
    .default(0),
  requestTimeout: Setting.duration(
    "http.request-timeout",
    "Time a request may take to be read, and an idle connection to be kept.",
  )
    .checked((v) => (v > 0n ? undefined : "must be positive"))
    .default(30_000n * NS_PER_MS),
  shutdownGrace: Setting.duration(
    "http.shutdown-grace",
    "Time in-flight requests may take on shutdown; defaults to app.shutdown.drain.",
  ).optional(),
  metricsEnabled: Setting.boolean("http.metrics.enabled", "Mount the Prometheus metrics endpoint at http.metrics.path.").default(
    false,
  ),
  metricsPath: Setting.string(
    "http.metrics.path",
    "Path of the Prometheus metrics endpoint: literal segments, no trailing slash.",
  )
    .checked((p) => (LITERAL_PATH.test(p) ? undefined : "must be literal segments such as /metrics"))
    .default("/metrics"),
  metricsBearerToken: Setting.secret(
    "http.metrics.bearer-token",
    "When set, the metrics endpoint requires 'Authorization: Bearer <token>'.",
  ).optional(),
  profilingEnabled: Setting.boolean(
    "http.profiling.enabled",
    "Serve the runtime's profiles under /debug/pprof; needs http.profiling.bearer-token.",
  ).default(false),
  profilingBearerToken: Setting.secret(
    "http.profiling.bearer-token",
    "The token the profiling endpoints require as 'Authorization: Bearer <token>'.",
  ).optional(),
  corsAllowedOrigins: Setting.stringList(
    "http.cors.allowed-origins",
    "Origins (scheme://host[:port]) whose pages may call this API from a browser, or * for any; empty turns CORS off.",
  )
    .checked(checkCorsOrigins)
    .default([]),
  corsAllowedMethods: Setting.stringList("http.cors.allowed-methods", "Methods a cross-origin request may use.")
    .checked(checkCorsMethods)
    .default(DEFAULT_CORS_METHODS),
  corsAllowedHeaders: Setting.stringList("http.cors.allowed-headers", "Request headers a cross-origin request may send.")
    .checked(checkHeaderNames)
    .default(DEFAULT_CORS_HEADERS),
  corsExposedHeaders: Setting.stringList("http.cors.exposed-headers", "Response headers a cross-origin page may read.")
    .checked(checkHeaderNames)
    .default(DEFAULT_CORS_EXPOSED),
  corsMaxAge: Setting.duration("http.cors.max-age", "How long a browser may keep a preflight's answer.")
    .checked(between(0n, 24n * 3_600_000n * NS_PER_MS, formatNanos))
    .default(BigInt(DEFAULT_CORS_MAX_AGE_SECONDS) * 1000n * NS_PER_MS),
} as const;

export interface HttpBuildOptions {
  /** The server engine: `createServerAdapter()` of `@seroni/runtime` (`@seroni/http` cannot import it). */
  readonly adapter: ServerAdapter;
  /** The application's routes; the health routes, and the metrics route when enabled, are added. */
  readonly routes: readonly Route[];
  readonly resolver?: ContextResolver;
  readonly spa?: SpaBundle;
  readonly globalMiddleware?: readonly HttpMiddleware[];
  /** What takes the profiles of `http.profiling.enabled`; `runtimeProfiler()` unless a test gives its own. */
  readonly profiler?: RuntimeProfiler;
}

export interface HttpServing {
  readonly app: CompiledHttpApp;
  /** What `App.launch`'s build function returns. */
  readonly serve: Serve;
  /** The address after start, undefined before it. */
  url(): string | undefined;
  /**
   * Runs `hook` when shutdown begins: after the server has begun to refuse new requests, and before it waits
   * for the requests in flight. Hooks run one after another, in the order registered; `signal` is aborted
   * when the grace runs out, and the server then goes on without waiting for them. Every request sees the same moment through `drainSignal`.
   */
  beforeDrain(hook: (signal: AbortSignal) => void | Promise<void>): void;
}

export interface HttpDeclared {
  /** Builds the health, metrics and profiling routes, CORS and the compiled application, and the `Serve` that listens. */
  build(boot: Boot, opts: HttpBuildOptions): Result<HttpServing, StartupError>;
}

interface CorsHandles {
  readonly origins: SettingHandle<readonly string[], "present">;
  readonly methods: SettingHandle<readonly string[], "present">;
  readonly headers: SettingHandle<readonly string[], "present">;
  readonly exposed: SettingHandle<readonly string[], "present">;
  readonly maxAge: SettingHandle<bigint, "present">;
}

/** The CORS step of the settings; undefined when no origin is configured. The settings were checked one by one. */
function corsOf(boot: Boot, c: CorsHandles): HttpMiddleware | undefined {
  const origins = boot.read(c.origins);
  if (origins.length === 0) return undefined;
  return cors({
    allowedOrigins: origins,
    allowedMethods: boot.read(c.methods),
    allowedHeaders: boot.read(c.headers),
    exposedHeaders: boot.read(c.exposed),
    maxAgeSeconds: Number(boot.read(c.maxAge) / 1_000_000_000n),
  });
}

export const HttpModule: Module<HttpDeclared> = {
  id: HTTP_MODULE_ID,
  declare(d: Declarations): HttpDeclared {
    d.claimComponent("http");
    const h = {
      host: d.setting(httpSettings.host),
      port: d.setting(httpSettings.port),
      maxBody: d.setting(httpSettings.maxBodyBytes),
      maxConnections: d.setting(httpSettings.maxConnections),
      requestTimeout: d.setting(httpSettings.requestTimeout),
      grace: d.setting(httpSettings.shutdownGrace),
      metricsEnabled: d.setting(httpSettings.metricsEnabled),
      metricsPath: d.setting(httpSettings.metricsPath),
      metricsToken: d.setting(httpSettings.metricsBearerToken),
      profiling: d.setting(httpSettings.profilingEnabled),
      profilingToken: d.setting(httpSettings.profilingBearerToken),
    };
    const corsHandles: CorsHandles = {
      origins: d.setting(httpSettings.corsAllowedOrigins),
      methods: d.setting(httpSettings.corsAllowedMethods),
      headers: d.setting(httpSettings.corsAllowedHeaders),
      exposed: d.setting(httpSettings.corsExposedHeaders),
      maxAge: d.setting(httpSettings.corsMaxAge),
    };
    return {
      build(boot, opts) {
        const mw = corsOf(boot, corsHandles);

        const problems: StartupProblem[] = [];
        const problem = (key: string, message: string): void => {
          problems.push({ module: HTTP_MODULE_ID, key, message: `module '${HTTP_MODULE_ID}': key '${key}': ${message}` });
        };
        const maxConnections = boot.read(h.maxConnections);
        const maxStreams = boot.config.getRaw("push.max-streams");
        if (maxConnections > 0 && typeof maxStreams === "number" && maxConnections < maxStreams) {
          problem(
            h.maxConnections.key,
            `must be at least push.max-streams (${maxStreams}) when non-zero, was ${maxConnections}`,
          );
        }
        const profilingToken = boot.read(h.profilingToken);
        let profiler: RuntimeProfiler | undefined;
        const profiling: Route[] = [];
        if (boot.read(h.profiling)) {
          if (profilingToken === undefined || profilingToken.reveal().trim() === "") {
            problem(h.profilingToken.key, "is required when http.profiling.enabled is true");
          } else {
            profiler = opts.profiler ?? runtimeProfiler();
            profiling.push(...profilingRoutes({ bearerToken: profilingToken, profiler, crypto: boot.crypto }));
            boot.logger.warn("the profiling endpoints are enabled", { path: PROFILING_PATH });
          }
        }

        const metricsToken = boot.read(h.metricsToken);
        const guarded = metricsToken !== undefined && metricsToken.reveal().trim() !== "";
        if (boot.read(h.metricsEnabled)) {
          if (!guarded) {
            boot.logger.warn("the metrics endpoint is enabled without http.metrics.bearer-token", { path: boot.read(h.metricsPath) });
          }
          if (!boot.metrics.readable) {
            boot.logger.warn("the metrics endpoint is enabled but app.metrics.driver records nothing");
          }
        }
        let appRef: CompiledHttpApp | undefined;
        const routes: Route[] = [
          ...healthRoutes({ health: boot.health, isDraining: () => appRef?.isDraining() ?? false }),
          ...(boot.read(h.metricsEnabled)
            ? metricsRoutes({
                metrics: boot.metrics,
                path: boot.read(h.metricsPath),
                ...(guarded ? { bearerToken: metricsToken } : {}),
                crypto: boot.crypto,
              })
            : []),
          ...profiling,
          ...opts.routes,
        ];
        const compiled = compileApp({
          routes,
          ...(opts.resolver !== undefined ? { resolver: opts.resolver } : {}),
          ...(opts.spa !== undefined ? { spa: opts.spa } : {}),
          appEnv: boot.appEnv,
          ...(opts.globalMiddleware !== undefined ? { globalMiddleware: opts.globalMiddleware } : {}),
          ...(mw !== undefined ? { corsMiddleware: mw } : {}),
          maxBodyBytes: boot.read(h.maxBody),
          clock: boot.clock,
          ids: boot.ids,
          metrics: boot.metrics,
          logger: boot.logger,
        });
        if (!compiled.ok) problems.push(...compiled.error.problems);
        if (!compiled.ok || problems.length > 0) return err(startupError(problems));
        const app = compiled.value;
        appRef = app;

        const hooks: ((signal: AbortSignal) => void | Promise<void>)[] = [];
        /** Runs the hooks in order, for `graceMs` together; one that fails is logged and the next one runs. */
        const runHooks = async (graceMs: number): Promise<void> => {
          if (hooks.length === 0) return;
          const bound = new AbortController();
          const late = new Promise<void>((resolve) => bound.signal.addEventListener("abort", () => resolve(), { once: true }));
          const timer = setTimeout(() => bound.abort(), graceMs);
          try {
            for (const hook of hooks) {
              const run = Promise.resolve()
                .then(() => hook(bound.signal))
                .catch((e: unknown) => boot.logger.error("a before-drain hook failed", errorFields(e)));
              await Promise.race([run, late]);
              if (bound.signal.aborted) return;
            }
          } finally {
            clearTimeout(timer);
          }
        };

        let listening: ListeningServer | undefined;
        const grace = boot.read(h.grace);
        const serve: Serve = {
          async start() {
            const missing = await profiler?.unavailable();
            if (missing !== undefined) {
              return err(
                startupError([
                  {
                    module: HTTP_MODULE_ID,
                    key: h.profiling.key,
                    message: `module '${HTTP_MODULE_ID}': key '${h.profiling.key}': this runtime cannot take profiles: ${missing}`,
                  },
                ]),
              );
            }
            const res = await opts.adapter.listen(app.handler, {
              host: boot.read(h.host),
              port: boot.read(h.port),
              ...(maxConnections > 0 ? { maxConnections } : {}),
              requestTimeoutMs: Number(boot.read(h.requestTimeout) / NS_PER_MS),
            });
            if (!res.ok) return res;
            listening = res.value;
            boot.logger.info("http: listening", { url: listening.url });
            return ok({
              async close(drainMs) {
                const graceMs = grace !== undefined ? Number(grace / NS_PER_MS) : (drainMs ?? DEFAULT_DRAIN_MS);
                const startMs = boot.clock.monotonicMs();
                app.beginDrain();
                await runHooks(graceMs);
                const spentMs = hooks.length === 0 ? 0 : boot.clock.monotonicMs() - startMs;
                await res.value.close(Math.max(0, graceMs - spentMs));
              },
            });
          },
        };
        return ok({ app, serve, url: () => listening?.url, beforeDrain: (hook) => void hooks.push(hook) });
      },
    };
  },
};
