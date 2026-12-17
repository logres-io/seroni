import {
  err,
  noopLogger,
  ok,
  systemClock,
  type Clock,
  type Logger,
  type Result,
} from "@seroni/core";
import type { RedisClient } from "@seroni/redis";
import {
  gcraStep,
  isValidLimiterName,
  type RateLimitDecision,
  type RateLimitPolicy,
} from "./gcra.ts";
import { warnThrottle } from "./throttle.ts";

export type RateLimitStoreError = {
  readonly kind: "store-error";
  readonly message: string;
};

export interface RateLimiter {
  readonly name: string;
  readonly policy: RateLimitPolicy;
  readonly supportsPerRequestPolicy: boolean;
  acquire(
    key: string,
    cost?: number,
    policy?: RateLimitPolicy,
  ): Promise<Result<RateLimitDecision, RateLimitStoreError>>;
}

const DEFAULT_MAX_KEYS = 100_000;
const MAX_ALLOWED_KEYS = 10_000_000;
const PURGE_INTERVAL_NS = 1_000_000_000n; // 1 second
const OVERFLOW_KEY = "\0overflow";

/**
 * Exact shared Redis GCRA Lua script (rate-limiting contract section 2).
 */
export const LUA_GCRA_SCRIPT =
  "local t = redis.call('TIME')\n" +
  "local now = tonumber(t[1]) * 1000000 + tonumber(t[2])\n" +
  "local interval = tonumber(ARGV[1])\n" +
  "local burst = tonumber(ARGV[2])\n" +
  "local cost = tonumber(ARGV[3])\n" +
  "local window = burst * interval\n" +
  "local stored = redis.call('GET', KEYS[1])\n" +
  "local tat = now\n" +
  "if stored then\n" +
  "  stored = tonumber(stored)\n" +
  "  tat = math.min(math.max(stored, now), now + window)\n" +
  "end\n" +
  "local nxt = tat + interval * cost\n" +
  "local allow_at = nxt - window\n" +
  "if now < allow_at then\n" +
  "  if stored and tat < stored then\n" +
  "    redis.call('SET', KEYS[1], string.format('%d', tat), 'PX', math.ceil((tat - now) / 1000) + 1)\n" +
  "  end\n" +
  "  return {0, allow_at - now, tat - now}\n" +
  "end\n" +
  "redis.call('SET', KEYS[1], string.format('%d', nxt), 'PX', math.ceil((nxt - now) / 1000) + 1)\n" +
  "return {1, math.floor((now - allow_at) / interval), nxt - now}";

export interface MemoryRateLimiterOptions {
  readonly maxKeys?: number;
  readonly clock?: Clock;
  readonly logger?: Logger;
}

export class MemoryRateLimiter implements RateLimiter {
  readonly name: string;
  readonly policy: RateLimitPolicy;
  readonly supportsPerRequestPolicy = true;

  readonly #maxKeys: number;
  readonly #clock: Clock;
  readonly #buckets = new Map<string, bigint>();
  #overflowTat: bigint | undefined;
  #lastPurgeAt: bigint | undefined;
  readonly #logger: Logger;
  readonly #fullWarnDue: () => boolean;

  private constructor(
    name: string,
    policy: RateLimitPolicy,
    maxKeys: number,
    clock: Clock,
    logger: Logger,
  ) {
    this.name = name;
    this.policy = policy;
    this.#maxKeys = maxKeys;
    this.#clock = clock;
    this.#logger = logger;
    this.#fullWarnDue = warnThrottle(clock);
  }

  static create(
    name: string,
    policy: RateLimitPolicy,
    opts?: MemoryRateLimiterOptions,
  ): MemoryRateLimiter {
    if (!isValidLimiterName(name)) {
      throw new RangeError(`Invalid limiter name '${name}'`);
    }
    const maxKeys = opts?.maxKeys ?? DEFAULT_MAX_KEYS;
    if (!Number.isInteger(maxKeys) || maxKeys < 1 || maxKeys > MAX_ALLOWED_KEYS) {
      throw new RangeError(`maxKeys must be between 1 and ${MAX_ALLOWED_KEYS}`);
    }
    return new MemoryRateLimiter(
      name,
      policy,
      maxKeys,
      opts?.clock ?? systemClock(),
      opts?.logger ?? noopLogger(),
    );
  }

  /** Synchronous acquire helper useful for deterministic conformance tests. */
  acquireSync(key: string, cost = 1, policy: RateLimitPolicy = this.policy): RateLimitDecision {
    const now = this.#clock.monotonicNanos();

    if (this.#buckets.has(key)) {
      const step = gcraStep(this.#buckets.get(key), now, policy, cost);
      if (step.nextTat !== undefined) {
        this.#buckets.set(key, step.nextTat);
      }
      return step.decision;
    }

    // New key: check capacity
    if (this.#buckets.size >= this.#maxKeys) {
      if (this.#lastPurgeAt === undefined || now - this.#lastPurgeAt >= PURGE_INTERVAL_NS) {
        this.#lastPurgeAt = now;
        for (const [k, tat] of this.#buckets.entries()) {
          if (tat <= now) {
            this.#buckets.delete(k);
          }
        }
      }
    }

    if (this.#buckets.size >= this.#maxKeys) {
      if (this.#fullWarnDue()) {
        this.#logger.warn("rate limiter is full; new callers share one overflow bucket", {
          limiter: this.name,
          max_keys: this.#maxKeys,
        });
      }
      const step = gcraStep(this.#overflowTat, now, policy, cost);
      if (step.nextTat !== undefined) {
        this.#overflowTat = step.nextTat;
      }
      return step.decision;
    }

    const step = gcraStep(undefined, now, policy, cost);
    if (step.nextTat !== undefined) {
      this.#buckets.set(key, step.nextTat);
    }
    return step.decision;
  }

  async acquire(
    key: string,
    cost = 1,
    policy: RateLimitPolicy = this.policy,
  ): Promise<Result<RateLimitDecision, RateLimitStoreError>> {
    return ok(this.acquireSync(key, cost, policy));
  }

  get bucketCount(): number {
    return this.#buckets.size + (this.#overflowTat !== undefined ? 1 : 0);
  }

  /** Reference key name for overflow bucket diagnostics. */
  static readonly OVERFLOW_KEY = OVERFLOW_KEY;
}

export class RedisRateLimiter implements RateLimiter {
  readonly name: string;
  readonly policy: RateLimitPolicy;
  readonly supportsPerRequestPolicy = true;

  readonly #redis: RedisClient;
  readonly #prefix: string;

  private constructor(name: string, redis: RedisClient, policy: RateLimitPolicy, prefix: string) {
    this.name = name;
    this.#redis = redis;
    this.policy = policy;
    this.#prefix = prefix;
  }

  static async create(
    name: string,
    redis: RedisClient,
    policy: RateLimitPolicy,
    prefix = "fw:rl:",
  ): Promise<Result<RedisRateLimiter, RateLimitStoreError>> {
    if (!isValidLimiterName(name)) {
      throw new RangeError(`Invalid limiter name '${name}'`);
    }
    const loaded = await redis.scriptLoad(LUA_GCRA_SCRIPT);
    if (!loaded.ok) {
      return err({ kind: "store-error", message: loaded.error.message });
    }
    return ok(new RedisRateLimiter(name, redis, policy, prefix));
  }

  async acquire(
    key: string,
    cost = 1,
    policy: RateLimitPolicy = this.policy,
  ): Promise<Result<RateLimitDecision, RateLimitStoreError>> {
    if (!Number.isInteger(cost) || cost < 1 || cost > policy.burst) {
      throw new RangeError(`cost must be between 1 and burst (${policy.burst}), got ${cost}`);
    }
    const redisKey = `${this.#prefix}${this.name}:${key}`;
    const intervalMicros = policy.intervalNanos / 1000n;
    const res = await this.#redis.evalSha(
      LUA_GCRA_SCRIPT,
      [redisKey],
      [intervalMicros.toString(), String(policy.burst), String(cost)],
    );
    if (!res.ok) {
      return err({ kind: "store-error", message: res.error.message });
    }
    if (!Array.isArray(res.value) || res.value.length < 3) {
      return err({ kind: "store-error", message: "Unexpected Redis GCRA response" });
    }
    const allowedFlag = Number(res.value[0]);
    const second = Number(res.value[1]);
    const thirdMicros = BigInt(Math.max(0, Math.trunc(Number(res.value[2]))));
    if (allowedFlag === 1) {
      return ok({
        allowed: true,
        remaining: second,
        resetAfterNanos: thirdMicros * 1000n,
      });
    }
    const retryMicros = BigInt(Math.max(0, Math.trunc(second)));
    return ok({
      allowed: false,
      retryAfterNanos: retryMicros * 1000n,
      resetAfterNanos: thirdMicros * 1000n,
    });
  }
}
