import {
  err,
  ok,
  startupError,
  type Boot,
  type Declarations,
  type Module,
  type Result,
  type StartupError,
} from "@seroni/core";
import type { RedisClient } from "@seroni/redis";
import { createRateLimitPolicy, isValidLimiterName } from "./gcra.ts";
import { MemoryRateLimiter, RedisRateLimiter, type RateLimiter } from "./stores.ts";

export const RATELIMIT_MODULE_ID = "rate-limit";

export interface RateLimiterSpec {
  /** `[a-z][a-z0-9_-]{0,62}`. */
  readonly name: string;
  /** Requests per period, 1 to 1 000 000. */
  readonly limit: number;
  /** The period in milliseconds, 1 ms to 1 day. */
  readonly periodMs: number;
  /** Default `limit`. */
  readonly burst?: number;
  /** `memory` (default, one process) or a Redis client (shared by every replica). */
  readonly store?: "memory" | { readonly redis: RedisClient; readonly prefix?: string };
  /** Memory only: most keys kept (1 to 10 000 000). */
  readonly maxKeys?: number;
}

export interface RateLimitDeclared {
  /** Builds limiters from their specs, reporting every wrong one at once. */
  build(boot: Boot, specs: readonly RateLimiterSpec[]): Promise<Result<readonly RateLimiter[], StartupError>>;
}

/** Rate limiters are code (MA item 10); the module has no setting and `rate-limits:` fails as a removed key. */
export const RateLimitModule: Module<RateLimitDeclared> = {
  id: RATELIMIT_MODULE_ID,
  declare(_d: Declarations): RateLimitDeclared {
    return {
      async build(boot, specs) {
        const problems: string[] = [];
        const out: RateLimiter[] = [];
        const seen = new Set<string>();
        for (const s of specs) {
          const at = `module '${RATELIMIT_MODULE_ID}': limiter '${s.name}'`;
          if (!isValidLimiterName(s.name)) {
            problems.push(`module '${RATELIMIT_MODULE_ID}': limiter name '${s.name}' must match [a-z][a-z0-9_-]{0,62}`);
            continue;
          }
          if (seen.has(s.name)) {
            problems.push(`${at}: the name is used twice`);
            continue;
          }
          seen.add(s.name);
          try {
            const policy = createRateLimitPolicy(s.limit, BigInt(Math.round(s.periodMs)) * 1_000_000n, s.burst ?? s.limit);
            if (s.store === undefined || s.store === "memory") {
              out.push(
                MemoryRateLimiter.create(s.name, policy, {
                  clock: boot.clock,
                  logger: boot.logger,
                  ...(s.maxKeys !== undefined ? { maxKeys: s.maxKeys } : {}),
                }),
              );
            } else {
              const made = await RedisRateLimiter.create(s.name, s.store.redis, policy, s.store.prefix);
              if (made.ok) out.push(made.value);
              else problems.push(`${at}: ${made.error.message}`);
            }
          } catch (e: unknown) {
            problems.push(`${at}: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
        return problems.length > 0 ? err(startupError(problems)) : ok(out);
      },
    };
  },
};
