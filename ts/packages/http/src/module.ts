import {
  Setting,
  between,
  err,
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
import { cors } from "./middleware.ts";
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

export const DEFAULT_CORS_METHODS: readonly string[] = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];
export const DEFAULT_CORS_HEADERS: readonly string[] = [
  "Authorization",
  "Content-Type",
  "DPoP",
  "Idempotency-Key",
  "Last-Event-ID",
  "X-Correlation-Id",
  "traceparent",
  "tracestate",
];
export const DEFAULT_CORS_EXPOSED: readonly string[] = [
  "X-Correlation-Id",
  "Idempotency-Replayed",
  "traceparent",
];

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
  corsAllowedOrigins: Setting.stringList(
    "http.cors.allowed-origins",
    "Origins (scheme://host[:port]) that may call from a browser, or * alone; empty turns CORS off.",
  ).default([]),
  corsAllowedMethods: Setting.stringList("http.cors.allowed-methods", "Methods a preflight allows.").default(
    DEFAULT_CORS_METHODS,
  ),
  corsAllowedHeaders: Setting.stringList("http.cors.allowed-headers", "Request headers a preflight allows.").default(
    DEFAULT_CORS_HEADERS,
  ),
  corsExposedHeaders: Setting.stringList(
    "http.cors.exposed-headers",
    "Response headers a browser may read.",
  ).default(DEFAULT_CORS_EXPOSED),
  corsMaxAge: Setting.duration("http.cors.max-age", "How long a browser may cache a preflight answer.").default(
    600_000n * NS_PER_MS,
  ),
} as const;

export interface HttpBuildOptions {
  /** The server engine: `createServerAdapter()` of `@seroni/runtime` (`@seroni/http` cannot import it). */
  readonly adapter: ServerAdapter;
  /** The application's routes; the health routes, and the metrics route when enabled, are added. */
  readonly routes: readonly Route[];
  readonly resolver?: ContextResolver;
  readonly spa?: SpaBundle;
  readonly globalMiddleware?: readonly HttpMiddleware[];
}

export interface HttpServing {
  readonly app: CompiledHttpApp;
  /** What `App.launch`'s build function returns. */
  readonly serve: Serve;
  /** The address after start, undefined before it. */
  url(): string | undefined;
}

export interface HttpDeclared {
  /** Builds the health and metrics routes, CORS and the compiled application, and the `Serve` that listens. */
  build(boot: Boot, opts: HttpBuildOptions): Result<HttpServing, StartupError>;
}

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const ORIGIN = /^[a-z][a-z0-9+.-]*:\/\/[^/\s?#]+$/i;

interface CorsHandles {
  readonly origins: SettingHandle<readonly string[], "present">;
  readonly methods: SettingHandle<readonly string[], "present">;
  readonly headers: SettingHandle<readonly string[], "present">;
  readonly exposed: SettingHandle<readonly string[], "present">;
  readonly maxAge: SettingHandle<bigint, "present">;
}

function corsProblems(boot: Boot, c: CorsHandles): { readonly problems: StartupProblem[]; readonly mw?: HttpMiddleware } {
  const problems: StartupProblem[] = [];
  const bad = (setting: { readonly key: string }, msg: string): void => {
    problems.push({
      module: HTTP_MODULE_ID,
      key: setting.key,
      message: `module '${HTTP_MODULE_ID}': key '${setting.key}': ${msg}`,
    });
  };
  const origins = boot.read(c.origins);
  const methods = boot.read(c.methods);
  const headers = boot.read(c.headers);
  const exposed = boot.read(c.exposed);
  const maxAge = boot.read(c.maxAge);
  const list = origins.map((o) => o.trim()).filter((o) => o.length > 0);
  if (list.includes("*") && list.length > 1) bad(httpSettings.corsAllowedOrigins, "* must be the only entry");
  for (const o of list) {
    if (o !== "*" && !ORIGIN.test(o)) {
      bad(httpSettings.corsAllowedOrigins, "an origin is scheme://host[:port] or * alone");
      break;
    }
  }
  if (methods.length === 0 || methods.some((m) => !TOKEN.test(m.trim()))) {
    bad(httpSettings.corsAllowedMethods, "a list of HTTP method names");
  }
  if (headers.some((h) => !TOKEN.test(h.trim()))) bad(httpSettings.corsAllowedHeaders, "a list of header names");
  if (exposed.some((h) => !TOKEN.test(h.trim()))) bad(httpSettings.corsExposedHeaders, "a list of header names");
  if (maxAge < 0n) bad(httpSettings.corsMaxAge, "must not be negative");
  if (problems.length > 0 || list.length === 0) return { problems };
  return {
    problems,
    mw: cors({
      allowedOrigins: list,
      allowedMethods: methods.map((m) => m.trim().toUpperCase()),
      allowedHeaders: headers.map((h) => h.trim()),
      exposedHeaders: exposed.map((h) => h.trim()),
      maxAgeSeconds: Number(maxAge / 1_000_000_000n),
    }),
  };
}

export const HttpModule: Module<HttpDeclared> = {
  id: HTTP_MODULE_ID,
  declare(d: Declarations): HttpDeclared {
    d.claimComponent("http");
    const h = {
      host: d.setting(httpSettings.host),
      port: d.setting(httpSettings.port),
      maxBody: d.setting(httpSettings.maxBodyBytes),
      requestTimeout: d.setting(httpSettings.requestTimeout),
      grace: d.setting(httpSettings.shutdownGrace),
      metricsEnabled: d.setting(httpSettings.metricsEnabled),
      metricsPath: d.setting(httpSettings.metricsPath),
      metricsToken: d.setting(httpSettings.metricsBearerToken),
    };
    const cors: CorsHandles = {
      origins: d.setting(httpSettings.corsAllowedOrigins),
      methods: d.setting(httpSettings.corsAllowedMethods),
      headers: d.setting(httpSettings.corsAllowedHeaders),
      exposed: d.setting(httpSettings.corsExposedHeaders),
      maxAge: d.setting(httpSettings.corsMaxAge),
    };
    return {
      build(boot, opts) {
        const { problems, mw } = corsProblems(boot, cors);
        if (problems.length > 0) return err(startupError(problems));

        const metricsToken = boot.read(h.metricsToken);
        let appRef: CompiledHttpApp | undefined;
        const routes: Route[] = [
          ...healthRoutes({ health: boot.health, isDraining: () => appRef?.isDraining() ?? false }),
          ...(boot.read(h.metricsEnabled)
            ? metricsRoutes({
                metrics: boot.metrics,
                path: boot.read(h.metricsPath),
                ...(metricsToken !== undefined && !metricsToken.isEmpty() ? { bearerToken: metricsToken } : {}),
                crypto: boot.crypto,
              })
            : []),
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
        if (!compiled.ok) return compiled;
        const app = compiled.value;
        appRef = app;

        let listening: ListeningServer | undefined;
        const grace = boot.read(h.grace);
        const serve: Serve = {
          async start() {
            const res = await opts.adapter.listen(app.handler, {
              host: boot.read(h.host),
              port: boot.read(h.port),
              maxBodyBytes: boot.read(h.maxBody),
              requestTimeoutMs: Number(boot.read(h.requestTimeout) / NS_PER_MS),
            });
            if (!res.ok) return res;
            listening = res.value;
            boot.logger.info("http: listening", { url: listening.url });
            return ok({
              async close(drainMs) {
                app.beginDrain();
                await res.value.close(grace !== undefined ? Number(grace / NS_PER_MS) : drainMs);
              },
            });
          },
        };
        return ok({ app, serve, url: () => listening?.url });
      },
    };
  },
};
