import {
  PrometheusText,
  nodeCrypto,
  serviceError,
  type CryptoPort,
  type Health,
  type Metrics,
  type Secret,
} from "@seroni/core";
import { json, problem, route, text, type Route } from "./types.ts";

export interface HealthRoutesOptions {
  readonly health: Health;
  readonly isDraining?: () => boolean;
}

export function healthRoutes(opts: HealthRoutesOptions): readonly Route[] {
  return [
    route({
      method: "GET",
      path: "/health/live",
      module: "http",
      auth: "public",
      bypassGlobalMiddleware: true,
      handler: () => json(200, { status: "UP" }),
    }),
    route({
      method: "GET",
      path: "/health/ready",
      module: "http",
      auth: "public",
      bypassGlobalMiddleware: true,
      handler: async () => {
        if (opts.isDraining?.()) {
          return json(503, { status: "DOWN", reason: "draining" });
        }
        const report = await opts.health.check();
        const status = report.ready ? 200 : 503;
        return json(status, {
          status: report.status,
          checks: report.checks,
        });
      },
    }),
  ];
}

/**
 * True when the request presents exactly one `Authorization: Bearer <token>` with this token, compared as
 * digests in constant time (Go's rule for the metrics and profiling endpoints).
 */
export function bearerIs(req: Request, token: Secret, crypto: CryptoPort): boolean {
  // two headers arrive joined with a comma, and then match no token
  const sent = /^bearer (.*)$/i.exec(req.headers.get("Authorization") ?? "")?.[1];
  return sent !== undefined && token.matches(sent, crypto);
}

export interface MetricsRouteOptions {
  readonly metrics: Metrics;
  readonly path?: string;
  readonly bearerToken?: Secret;
  readonly crypto?: CryptoPort;
}

export function metricsRoutes(opts: MetricsRouteOptions): readonly Route[] {
  const routePath = opts.path ?? "/metrics";
  const cryptoPort = opts.crypto ?? nodeCrypto();

  return [
    route({
      method: "GET",
      path: routePath,
      module: "http",
      auth: "public",
      bypassGlobalMiddleware: true,
      handler: (req) => {
        if (opts.bearerToken !== undefined && !bearerIs(req, opts.bearerToken, cryptoPort)) {
          return problem(serviceError(401, "UNAUTHENTICATED", "a bearer token is required"));
        }
        const body = PrometheusText.write(opts.metrics.snapshot());
        return text(200, body, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });
      },
    }),
  ];
}
