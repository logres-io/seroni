import { serviceError } from "@seroni/core";
import { problem, type HttpMiddleware, type TraceParent } from "./types.ts";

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
    const res = await next(state);
    const out = new Response(res.body, { status: res.status, statusText: res.statusText, headers: res.headers });
    applySecurityHeaders(out.headers, opts);
    return out;
  };
}

export interface CorsOptions {
  readonly allowedOrigins: readonly string[];
  readonly allowedMethods?: readonly string[];
  readonly allowedHeaders?: readonly string[];
  readonly exposedHeaders?: readonly string[];
  readonly maxAgeSeconds?: number;
  readonly allowCredentials?: boolean;
}

/**
 * Opt-in CORS middleware with an explicit origin allow-list.
 * Refuses wildcard `*` when `allowCredentials` is true.
 */
export function cors(opts: CorsOptions): HttpMiddleware {
  if (opts.allowCredentials && opts.allowedOrigins.includes("*")) {
    throw new Error("CORS configuration refuses wildcard '*' origin with allowCredentials=true");
  }
  const allowSet = new Set(opts.allowedOrigins);
  const methods = (opts.allowedMethods ?? ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]).join(", ");
  const headers = (opts.allowedHeaders ?? ["Content-Type", "Authorization", "X-Correlation-Id", "X-Requested-With"]).join(", ");
  const exposed = opts.exposedHeaders?.join(", ");
  const maxAge = opts.maxAgeSeconds ?? 600;

  return async (state, next) => {
    const origin = state.request.headers.get("Origin");
    const allowed = origin !== null && (allowSet.has(origin) || allowSet.has("*"));

    if (state.method === "OPTIONS" && origin !== null && state.request.headers.has("Access-Control-Request-Method")) {
      const h = new Headers();
      if (allowed) {
        h.set("Access-Control-Allow-Origin", allowSet.has("*") ? "*" : origin);
        h.set("Vary", "Origin");
        h.set("Access-Control-Allow-Methods", methods);
        h.set("Access-Control-Allow-Headers", headers);
        h.set("Access-Control-Max-Age", String(maxAge));
        if (opts.allowCredentials) {
          h.set("Access-Control-Allow-Credentials", "true");
        }
      }
      return new Response(null, { status: 204, headers: h });
    }

    const res = await next(state);
    if (!allowed || origin === null) {
      return res;
    }
    const out = new Response(res.body, { status: res.status, statusText: res.statusText, headers: res.headers });
    out.headers.set("Access-Control-Allow-Origin", allowSet.has("*") ? "*" : origin);
    out.headers.append("Vary", "Origin");
    if (exposed) {
      out.headers.set("Access-Control-Expose-Headers", exposed);
    }
    if (opts.allowCredentials) {
      out.headers.set("Access-Control-Allow-Credentials", "true");
    }
    return out;
  };
}

export interface CsrfOptions {
  readonly allowedOrigins: readonly string[];
  readonly requiredHeader?: string;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * CSRF protection middleware for cookie-authenticated unsafe methods:
 * verifies Origin (or Referer origin) against the configured allow-list and checks a custom header.
 */
export function csrf(opts: CsrfOptions): HttpMiddleware {
  const allowed = new Set(opts.allowedOrigins);
  const requiredHeader = opts.requiredHeader ?? "X-Requested-With";

  return async (state, next) => {
    if (SAFE_METHODS.has(state.method)) {
      return next(state);
    }
    const origin = state.request.headers.get("Origin");
    const referer = state.request.headers.get("Referer");
    let sourceOrigin: string | undefined;
    if (origin) {
      sourceOrigin = origin;
    } else if (referer) {
      try {
        sourceOrigin = new URL(referer).origin;
      } catch {
        sourceOrigin = undefined;
      }
    }

    if (!sourceOrigin || !allowed.has(sourceOrigin)) {
      return problem(serviceError(403, "CSRF_FAILED", "request origin is not allowed"));
    }
    if (!state.request.headers.get(requiredHeader)) {
      return problem(
        serviceError(403, "CSRF_FAILED", `missing required header '${requiredHeader}'`),
      );
    }
    return next(state);
  };
}
