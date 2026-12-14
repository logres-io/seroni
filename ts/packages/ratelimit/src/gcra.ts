const NAME_RE = /^[a-z][a-z0-9_-]{0,62}$/;
const MIN_LIMIT = 1;
const MAX_LIMIT = 1_000_000;
const MIN_PERIOD_NS = 1_000_000n; // 1 ms
const MAX_PERIOD_NS = 86_400_000_000_000n; // 1 day
const MIN_INTERVAL_NS = 1_000n; // 1 µs
const MAX_WINDOW_NS = 9_223_372_036_854_775_807n / 4n; // Long.MAX_VALUE / 4

const UNLIMITED_TAG = Symbol("RateLimitPolicy.UNLIMITED");

export interface RateLimitPolicy {
  readonly limit: number;
  readonly periodNanos: bigint;
  readonly burst: number;
  readonly intervalNanos: bigint;
  readonly windowNanos: bigint;
  readonly isUnlimited: boolean;
  readonly [UNLIMITED_TAG]?: true;
}

export function isValidLimiterName(name: string): boolean {
  return NAME_RE.test(name);
}

/**
 * Sentinel policy that lets a request through unlimited (recognized by identity only).
 */
export const UNLIMITED_POLICY: RateLimitPolicy = Object.freeze({
  limit: 1,
  periodNanos: MIN_PERIOD_NS,
  burst: 1,
  intervalNanos: MIN_PERIOD_NS,
  windowNanos: MIN_PERIOD_NS,
  isUnlimited: true,
  [UNLIMITED_TAG]: true as const,
});

export function isUnlimitedPolicy(policy: RateLimitPolicy): boolean {
  return policy[UNLIMITED_TAG] === true;
}

/**
 * Creates a validated GCRA RateLimitPolicy.
 * Throws RangeError if any parameter is outside contract limits.
 */
export function createRateLimitPolicy(
  limit: number,
  periodNanos: bigint,
  burst: number = limit,
): RateLimitPolicy {
  if (!Number.isInteger(limit) || limit < MIN_LIMIT || limit > MAX_LIMIT) {
    throw new RangeError(`limit must be between ${MIN_LIMIT} and ${MAX_LIMIT}, got ${limit}`);
  }
  if (!Number.isInteger(burst) || burst < MIN_LIMIT || burst > MAX_LIMIT) {
    throw new RangeError(`burst must be between ${MIN_LIMIT} and ${MAX_LIMIT}, got ${burst}`);
  }
  if (periodNanos < MIN_PERIOD_NS || periodNanos > MAX_PERIOD_NS) {
    throw new RangeError(`periodNanos must be between 1ms and 1 day`);
  }
  const intervalNanos = periodNanos / BigInt(limit);
  if (intervalNanos < MIN_INTERVAL_NS) {
    throw new RangeError(`period / limit must be at least 1 microsecond`);
  }
  const windowNanos = BigInt(burst) * intervalNanos;
  if (windowNanos > MAX_WINDOW_NS) {
    throw new RangeError(`burst * (period / limit) exceeds Long.MAX_VALUE / 4`);
  }
  return Object.freeze({
    limit,
    periodNanos,
    burst,
    intervalNanos,
    windowNanos,
    isUnlimited: false,
  });
}

export function policyFromMs(limit: number, periodMs: number, burst: number = limit): RateLimitPolicy {
  if (!Number.isFinite(periodMs) || periodMs <= 0) {
    throw new RangeError("periodMs must be positive");
  }
  return createRateLimitPolicy(limit, BigInt(Math.round(periodMs)) * 1_000_000n, burst);
}

export type RateLimitDecision =
  | {
      readonly allowed: true;
      readonly remaining: number;
      readonly resetAfterNanos: bigint;
    }
  | {
      readonly allowed: false;
      readonly retryAfterNanos: bigint;
      readonly resetAfterNanos: bigint;
    };

export interface GcraStepResult {
  readonly decision: RateLimitDecision;
  /** The new TAT value to store, or `undefined` if nothing needs to be written back. */
  readonly nextTat: bigint | undefined;
}

/**
 * Pure GCRA step (rate-limiting contract sections 1 and 3a) with exact bigint nanosecond arithmetic.
 */
export function gcraStep(
  storedTat: bigint | undefined,
  nowNanos: bigint,
  policy: RateLimitPolicy,
  cost: number,
): GcraStepResult {
  if (!Number.isInteger(cost) || cost < 1 || cost > policy.burst) {
    throw new RangeError(`cost must be between 1 and burst (${policy.burst}), got ${cost}`);
  }
  const T = policy.intervalNanos;
  const window = policy.windowNanos;
  const cap = nowNanos + window;

  let tat: bigint;
  let wasCapped = false;
  if (storedTat === undefined) {
    tat = nowNanos;
  } else {
    const base = storedTat > nowNanos ? storedTat : nowNanos;
    if (base > cap) {
      tat = cap;
      wasCapped = true;
    } else {
      tat = base;
    }
  }

  const next = tat + BigInt(cost) * T;
  const allowAt = next - window;

  if (nowNanos < allowAt) {
    return {
      decision: {
        allowed: false,
        retryAfterNanos: allowAt - nowNanos,
        resetAfterNanos: tat - nowNanos,
      },
      nextTat: wasCapped ? tat : undefined,
    };
  }

  const remaining = Number((nowNanos - allowAt) / T);
  return {
    decision: {
      allowed: true,
      remaining,
      resetAfterNanos: next - nowNanos,
    },
    nextTat: next,
  };
}
