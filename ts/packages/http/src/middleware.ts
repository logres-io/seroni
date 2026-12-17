import { HTTP_METHODS, withHeaders, type HttpMiddleware, type TraceParent } from "./types.ts";

const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

/**
 * Parses a W3C `traceparent` header. Returns undefined if absent or invalid.
 */
export function parseTraceParent(raw: string | null): TraceParent | undefined {
  if (!raw) return undefined;
  const m = TRACEPARENT_RE.exec(raw.trim().toLowerCase());
  if (!m) return undefined;
  const traceId = m[1]!;
  const parentId = m[2]!;
  const flags = m[3]!;
  if (traceId === "00000000000000000000000000000000" || parentId === "0000000000000000") {
    return undefined;
  }
  return { traceId, parentId, flags };
}

export interface SecurityHeadersOptions {
  readonly contentSecurityPolicy?: string;
  readonly referrerPolicy?: string;
  readonly frameOptions?: string;
  readonly permissionsPolicy?: string;
  readonly crossOriginOpenerPolicy?: string;
  readonly hstsMaxAgeSeconds?: number;
}

export const DEFAULT_SPA_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'";

export function applySecurityHeaders(
  headers: Headers,
  opts?: SecurityHeadersOptions,
): void {
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", opts?.frameOptions ?? "DENY");
  headers.set("Referrer-Policy", opts?.referrerPolicy ?? "same-origin");
  headers.set("Cross-Origin-Opener-Policy", opts?.crossOriginOpenerPolicy ?? "same-origin");
  headers.set(
    "Permissions-Policy",
    opts?.permissionsPolicy ?? "camera=(), microphone=(), geolocation=()",
  );
  headers.set("Content-Security-Policy", opts?.contentSecurityPolicy ?? DEFAULT_SPA_CSP);
  if (opts?.hstsMaxAgeSeconds !== undefined && opts.hstsMaxAgeSeconds > 0) {
    headers.set("Strict-Transport-Security", `max-age=${opts.hstsMaxAgeSeconds}; includeSubDomains`);
  }
}

export function securityHeaders(opts?: SecurityHeadersOptions): HttpMiddleware {
  return async (state, next) => {
    return withHeaders(await next(state), (h) => applySecurityHeaders(h, opts));
  };
}

/** The defaults of the `http.cors.*` settings. */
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
export const DEFAULT_CORS_EXPOSED: readonly string[] = ["X-Correlation-Id", "Idempotency-Replayed", "traceparent"];
export const DEFAULT_CORS_MAX_AGE_SECONDS = 600;

/** What is wrong with a list of origins that may call from a browser; undefined when nothing is. */
export function checkCorsOrigins(origins: readonly string[]): string | undefined {
  for (const o of origins) {
    if (o === "*") {
      if (origins.length > 1) return "* allows any origin and cannot be listed with others";
      continue;
    }
    if (!/^https?:\/\/(\[[0-9A-Fa-f:.]+\]|[^\s/?#@:\\[\]]+)(:\d+)?$/.test(o)) {
      return `'${o}' is not an origin: scheme://host[:port], nothing after it`;
    }
  }
  return undefined;
}

export function checkCorsMethods(methods: readonly string[]): string | undefined {
  const known = new Set<string>(HTTP_METHODS);
  const bad = methods.find((m) => !known.has(m));
  return bad === undefined ? undefined : `'${bad}' is not one of GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS`;
}

export function checkHeaderNames(names: readonly string[]): string | undefined {
  const bad = names.find((n) => !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(n));
  return bad === undefined ? undefined : `'${bad}' is not a header name`;
}

export interface CorsOptions {
  /** `scheme://host[:port]` of the pages that may call, or `*` alone for any. */
  readonly allowedOrigins: readonly string[];
  readonly allowedMethods?: readonly string[];
  readonly allowedHeaders?: readonly string[];
  readonly exposedHeaders?: readonly string[];
  readonly maxAgeSeconds?: number;
}

/**
 * The CORS step of the pipeline (`CompileAppOptions.corsMiddleware`): outside the application's middleware
 * and the context resolution, so a preflight is answered without authenticating it. Credentials are never
 * allowed: an allowed origin calls with a bearer token. A request from another origin, or without one,
 * passes through with only `Vary: Origin`. Throws for a list the settings would refuse.
 */
export function cors(opts: CorsOptions): HttpMiddleware {
  const methods = opts.allowedMethods ?? DEFAULT_CORS_METHODS;
  const headers = opts.allowedHeaders ?? DEFAULT_CORS_HEADERS;
  const exposed = opts.exposedHeaders ?? DEFAULT_CORS_EXPOSED;
  const problem =
    checkCorsOrigins(opts.allowedOrigins) ?? checkCorsMethods(methods) ?? checkHeaderNames([...headers, ...exposed]);
  if (problem !== undefined) throw new Error(`cors: ${problem}`);
  const any = opts.allowedOrigins.includes("*");
  const allow = new Set(opts.allowedOrigins);
  const maxAge = String(opts.maxAgeSeconds ?? DEFAULT_CORS_MAX_AGE_SECONDS);

  return async (state, next) => {
    const origin = state.request.headers.get("Origin") ?? "";
    if (origin === "" || !(any || allow.has(origin))) {
      return withHeaders(await next(state), (h) => h.append("Vary", "Origin"));
    }
    const allowOrigin = any ? "*" : origin;
    if (state.method === "OPTIONS" && (state.request.headers.get("Access-Control-Request-Method") ?? "") !== "") {
      state.matchedRoute = "(preflight)";
      return new Response(null, {
        status: 204,
        headers: {
          Vary: "Origin",
          "Access-Control-Allow-Origin": allowOrigin,
          "Access-Control-Allow-Methods": methods.join(", "),
          ...(headers.length > 0 ? { "Access-Control-Allow-Headers": headers.join(", ") } : {}),
          "Access-Control-Max-Age": maxAge,
        },
      });
    }
    return withHeaders(await next(state), (h) => {
      h.append("Vary", "Origin");
      h.set("Access-Control-Allow-Origin", allowOrigin);
      if (exposed.length > 0) h.set("Access-Control-Expose-Headers", exposed.join(", "));
    });
  };
}
