import {
  PrometheusText,
  nodeCrypto,
  serviceError,
  type CryptoPort,
  type Health,
  type Metrics,
  type Secret,
} from "@seroni/core";
import { json, problem, route, type Route } from "./types.ts";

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
        if (opts.bearerToken) {
          const authHeader = req.headers.get("Authorization") ?? "";
          if (!authHeader.startsWith("Bearer ")) {
            return problem(serviceError(401, "UNAUTHENTICATED", "missing or invalid bearer token"));
          }
          const supplied = authHeader.slice("Bearer ".length);
          if (!opts.bearerToken.matches(supplied, cryptoPort)) {
            return problem(serviceError(401, "UNAUTHENTICATED", "missing or invalid bearer token"));
          }
        }
        const body = PrometheusText.write(opts.metrics.snapshot());
        return new Response(body, {
          status: 200,
          headers: {
            "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
          },
        });
      },
    }),
  ];
}
