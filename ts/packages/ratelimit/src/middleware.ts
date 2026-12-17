import {
  NoopMetrics,
  nodeCrypto,
  noopLogger,
  serviceError,
  systemClock,
  type Clock,
  type CryptoPort,
  type Logger,
  type Metrics,
} from "@seroni/core";
import { problem, type HttpMiddleware, type HttpRequestState } from "@seroni/http";
import { isUnlimitedPolicy, type RateLimitPolicy } from "./gcra.ts";
import { normalizeIpLiteral } from "./ip.ts";
import type { RateLimiter } from "./stores.ts";
import { warnThrottle } from "./throttle.ts";

export type KeyResolver = (state: HttpRequestState) => string | null | undefined;
export type PolicyResolver = (state: HttpRequestState) => RateLimitPolicy | null | undefined;
export type OnStoreFailure = "ALLOW" | "DENY";

export const KeyResolvers = {
  clientAddress(): KeyResolver {
    return (state) => normalizeIpLiteral(state.remoteAddress);
  },

  forwardedFor(trustedProxies: number): KeyResolver {
    if (!Number.isInteger(trustedProxies) || trustedProxies < 1 || trustedProxies > 10) {
      throw new RangeError(`trustedProxies must be between 1 and 10, got ${trustedProxies}`);
    }
    return (state) => {
      const header = state.request.headers.get("X-Forwarded-For");
      if (header !== null && header.trim().length > 0) {
        const entries = header.split(",").map((e) => e.trim());
        while (entries.at(-1) === "") entries.pop();
        if (entries.length >= trustedProxies) {
          const chosen = entries[entries.length - trustedProxies];
          const normalized = normalizeIpLiteral(chosen);
          if (normalized !== null) {
            return normalized;
          }
        }
      }
      return normalizeIpLiteral(state.remoteAddress);
    };
  },

  header(name: string, cryptoPort: CryptoPort = nodeCrypto()): KeyResolver {
    if (name.trim().length === 0) {
      throw new RangeError("Header name must not be blank");
    }
    return (state) => {
      const val = state.request.headers.get(name);
      if (val === null || val.length === 0) return null;
      return `h:${cryptoPort.sha256Hex(val)}`;
    };
  },

  client(): KeyResolver {
    return (state) => (state.context ? `c:${state.context.client}` : null);
  },

  principal(): KeyResolver {
    return (state) => (state.context?.principal ? `p:${state.context.principal.id}` : null);
  },
} as const;

export function normalizeRateLimitKey(
  rawKey: string | null | undefined,
  cryptoPort: CryptoPort = nodeCrypto(),
): string {
  if (rawKey === null || rawKey === undefined || rawKey.length === 0) {
    return "-";
  }
  if (rawKey.length > 200) {
    return `sha256:${cryptoPort.sha256Hex(rawKey)}`;
  }
  return rawKey;
}

const NS_PER_SEC = 1_000_000_000n;

function ceilSeconds(nanos: bigint, minValue: number): number {
  if (nanos <= 0n) return minValue;
  const secs = Number((nanos + NS_PER_SEC - 1n) / NS_PER_SEC);
  return Math.max(minValue, secs);
}

export interface RateLimitMiddlewareOptions {
  readonly limiter: RateLimiter;
  readonly keyResolver: KeyResolver;
  readonly cost?: number;
  readonly headers?: boolean;
  readonly onStoreFailure?: OnStoreFailure;
  readonly policyResolver?: PolicyResolver;
  readonly metrics?: Metrics;
  readonly logger?: Logger;
  readonly crypto?: CryptoPort;
  readonly clock?: Clock;
  /** Optional observer hook (used by conformance tests to verify the resolved key). */
  readonly onKeyEvaluated?: (key: string) => void;
}

export function rateLimitMiddleware(opts: RateLimitMiddlewareOptions): HttpMiddleware {
  const cost = opts.cost ?? 1;
  if (!Number.isInteger(cost) || cost < 1 || cost > opts.limiter.policy.burst) {
    throw new RangeError(
      `cost must be between 1 and limiter burst (${opts.limiter.policy.burst}), got ${cost}`,
    );
  }
  if (opts.policyResolver && !opts.limiter.supportsPerRequestPolicy) {
    throw new Error(`Limiter '${opts.limiter.name}' does not support per-request policies`);
  }

  const sendHeaders = opts.headers ?? true;
  const onStoreFailure = opts.onStoreFailure ?? "ALLOW";
  const cryptoPort = opts.crypto ?? nodeCrypto();
  const logger = opts.logger ?? noopLogger();
  const metrics = opts.metrics ?? new NoopMetrics();
  const clock = opts.clock ?? systemClock();
  const storeWarnDue = warnThrottle(clock);
  const policyWarnDue = warnThrottle(clock);

  const limitedCounter = metrics.counter(
    "fw_http_rate_limited_total",
    "Total HTTP requests rejected by rate limiting",
    "limiter",
  );
  const storeFailureCounter = metrics.counter(
    "fw_http_rate_limit_store_failures_total",
    "Total rate-limit store failures",
    "limiter",
  );
  const policyFailureCounter = metrics.counter(
    "fw_http_rate_limit_policy_failures_total",
    "Total rate-limit policy resolver failures",
    "limiter",
  );

  return async (state, next) => {
    const rawKey = opts.keyResolver(state);
    const key = normalizeRateLimitKey(rawKey, cryptoPort);

    let effectivePolicy = opts.limiter.policy;
    if (opts.policyResolver) {
      let resolved: RateLimitPolicy | null | undefined;
      try {
        resolved = opts.policyResolver(state);
      } catch (e: unknown) {
        policyFailureCounter.labels(opts.limiter.name).inc();
        if (policyWarnDue()) {
          logger.warn("rate limit policy resolver threw", {
            limiter: opts.limiter.name,
            error: e instanceof Error ? e.message : String(e),
          });
        }
        if (onStoreFailure === "DENY") {
          return problem(serviceError(503, "UNAVAILABLE", "rate limiting is unavailable"));
        }
        resolved = null;
      }

      if (resolved !== null && resolved !== undefined) {
        if (isUnlimitedPolicy(resolved)) {
          return next(state);
        }
        if (resolved.burst < cost) {
          policyFailureCounter.labels(opts.limiter.name).inc();
          if (policyWarnDue()) {
            logger.warn("rate limit policy burst is below request cost", {
              limiter: opts.limiter.name,
              burst: resolved.burst,
              cost,
            });
          }
          if (onStoreFailure === "DENY") {
            return problem(serviceError(503, "UNAVAILABLE", "rate limiting is unavailable"));
          }
          effectivePolicy = opts.limiter.policy;
        } else {
          effectivePolicy = resolved;
        }
      }
    }

    opts.onKeyEvaluated?.(key);

    const decisionRes = await opts.limiter.acquire(key, cost, effectivePolicy);
    if (!decisionRes.ok) {
      storeFailureCounter.labels(opts.limiter.name).inc();
      if (storeWarnDue()) {
        logger.warn("rate limit store unavailable", {
          limiter: opts.limiter.name,
          error: decisionRes.error.message,
        });
      }
      if (onStoreFailure === "DENY") {
        return problem(serviceError(503, "UNAVAILABLE", "rate limiting is unavailable"));
      }
      return next(state);
    }

    const decision = decisionRes.value;
    if (!decision.allowed) {
      limitedCounter.labels(opts.limiter.name).inc();
      const extraHeaders: Record<string, string> = {
        "Retry-After": String(ceilSeconds(decision.retryAfterNanos, 1)),
      };
      if (sendHeaders) {
        extraHeaders["RateLimit-Limit"] = String(effectivePolicy.burst);
        extraHeaders["RateLimit-Remaining"] = "0";
        extraHeaders["RateLimit-Reset"] = String(ceilSeconds(decision.resetAfterNanos, 0));
      }
      return problem(serviceError(429, "RATE_LIMITED", "too many requests"), extraHeaders);
    }

    const res = await next(state);
    if (!sendHeaders) return res;

    const out = new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
    out.headers.set("RateLimit-Limit", String(effectivePolicy.burst));
    out.headers.set("RateLimit-Remaining", String(decision.remaining));
    out.headers.set("RateLimit-Reset", String(ceilSeconds(decision.resetAfterNanos, 0)));
    return out;
  };
}
