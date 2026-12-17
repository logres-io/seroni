import { systemClock, type Clock } from "@seroni/core";

export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";
export type CircuitOutcome = "success" | "failure" | "neutral";

export interface CircuitBreakerPolicy {
  readonly enabled: boolean;
  readonly failureRateThreshold: number; // 1..100
  readonly minimumAttempts: number; // 1..1000
  readonly windowSize: number; // minimumAttempts..1000
  readonly windowAgeMs: number; // 1_000..3_600_000
  readonly openDurationMs: number; // 100..3_600_000
  readonly maxOpenDurationMs: number; // openDurationMs..3_600_000
  readonly halfOpenProbes: number; // 1..100
  readonly successesToClose: number; // 1..100
  readonly failureStatuses: readonly number[]; // each 500..599
}

export const DEFAULT_CIRCUIT_BREAKER_POLICY: CircuitBreakerPolicy = Object.freeze({
  enabled: true,
  failureRateThreshold: 50,
  minimumAttempts: 10,
  windowSize: 50,
  windowAgeMs: 60_000,
  openDurationMs: 10_000,
  maxOpenDurationMs: 120_000,
  halfOpenProbes: 1,
  successesToClose: 3,
  failureStatuses: [500, 502, 503, 504],
});

export function noCircuitBreaker(): CircuitBreakerPolicy {
  return Object.freeze({
    ...DEFAULT_CIRCUIT_BREAKER_POLICY,
    enabled: false,
  });
}

export function createCircuitBreakerPolicy(
  overrides: Partial<Omit<CircuitBreakerPolicy, "enabled">> = {},
): CircuitBreakerPolicy {
  const p: CircuitBreakerPolicy = {
    enabled: true,
    failureRateThreshold: overrides.failureRateThreshold ?? DEFAULT_CIRCUIT_BREAKER_POLICY.failureRateThreshold,
    minimumAttempts: overrides.minimumAttempts ?? DEFAULT_CIRCUIT_BREAKER_POLICY.minimumAttempts,
    windowSize: overrides.windowSize ?? DEFAULT_CIRCUIT_BREAKER_POLICY.windowSize,
    windowAgeMs: overrides.windowAgeMs ?? DEFAULT_CIRCUIT_BREAKER_POLICY.windowAgeMs,
    openDurationMs: overrides.openDurationMs ?? DEFAULT_CIRCUIT_BREAKER_POLICY.openDurationMs,
    maxOpenDurationMs: overrides.maxOpenDurationMs ?? DEFAULT_CIRCUIT_BREAKER_POLICY.maxOpenDurationMs,
    halfOpenProbes: overrides.halfOpenProbes ?? DEFAULT_CIRCUIT_BREAKER_POLICY.halfOpenProbes,
    successesToClose: overrides.successesToClose ?? DEFAULT_CIRCUIT_BREAKER_POLICY.successesToClose,
    failureStatuses: overrides.failureStatuses
      ? [...overrides.failureStatuses]
      : [...DEFAULT_CIRCUIT_BREAKER_POLICY.failureStatuses],
  };

  if (!Number.isInteger(p.failureRateThreshold) || p.failureRateThreshold < 1 || p.failureRateThreshold > 100) {
    throw new RangeError("failureRateThreshold must be 1..100");
  }
  if (!Number.isInteger(p.minimumAttempts) || p.minimumAttempts < 1 || p.minimumAttempts > 1000) {
    throw new RangeError("minimumAttempts must be 1..1000");
  }
  if (!Number.isInteger(p.windowSize) || p.windowSize < p.minimumAttempts || p.windowSize > 1000) {
    throw new RangeError("windowSize must be minimumAttempts..1000");
  }
  if (!Number.isFinite(p.windowAgeMs) || p.windowAgeMs < 1_000 || p.windowAgeMs > 3_600_000) {
    throw new RangeError("windowAgeMs must be 1s..1h");
  }
  if (!Number.isFinite(p.openDurationMs) || p.openDurationMs < 100 || p.openDurationMs > 3_600_000) {
    throw new RangeError("openDurationMs must be 100ms..1h");
  }
  if (
    !Number.isFinite(p.maxOpenDurationMs) ||
    p.maxOpenDurationMs < p.openDurationMs ||
    p.maxOpenDurationMs > 3_600_000
  ) {
    throw new RangeError("maxOpenDurationMs must be openDurationMs..1h");
  }
  if (!Number.isInteger(p.halfOpenProbes) || p.halfOpenProbes < 1 || p.halfOpenProbes > 100) {
    throw new RangeError("halfOpenProbes must be 1..100");
  }
  if (!Number.isInteger(p.successesToClose) || p.successesToClose < 1 || p.successesToClose > 100) {
    throw new RangeError("successesToClose must be 1..100");
  }
  for (const s of p.failureStatuses) {
    if (!Number.isInteger(s) || s < 500 || s > 599) {
      throw new RangeError(`failureStatuses must be 500..599, got ${s}`);
    }
  }
  return Object.freeze(p);
}

export type CircuitPermit =
  | { readonly kind: "normal"; readonly generation: number }
  | { readonly kind: "probe"; readonly generation: number }
  | { readonly kind: "refused"; readonly retryAfterMs?: number };

export function classifyStatusOutcome(status: number, policy: CircuitBreakerPolicy): CircuitOutcome {
  if (status === 429) return "neutral";
  if (policy.failureStatuses.includes(status)) return "failure";
  return "success";
}

export function classifyFailureKindOutcome(kind: string): CircuitOutcome {
  switch (kind) {
    case "connect":
    case "timeout":
    case "io":
      return "failure";
    case "canceled":
    case "interrupted":
    case "closed":
      return "neutral";
    case "response_too_large":
      return "success";
    default:
      return "neutral";
  }
}

export interface CircuitChangeInfo {
  readonly openDurationMs?: number;
  /** The window at the moment a closed circuit opened; 0 when a probe reopened it. */
  readonly windowAttempts?: number;
  readonly windowFailures?: number;
  /** True when {@link CircuitBreaker.reset} closed it. */
  readonly reset?: boolean;
}

export interface CircuitBreakerObserver {
  onStateChange?(from: CircuitState, to: CircuitState, info?: CircuitChangeInfo): void;
  onRejected?(): void;
}

interface WindowEntry {
  readonly timeMs: number;
  readonly failed: boolean;
}

/**
 * In-process circuit breaker state machine matching `docs/contracts/resilience.md` section 1
 * and `conformance/httpclient/circuit-breaker.json`.
 */
export class CircuitBreaker {
  readonly policy: CircuitBreakerPolicy;
  readonly #clock: Clock;
  readonly #observer: CircuitBreakerObserver | undefined;

  #state: CircuitState = "CLOSED";
  #generation = 0;
  #opens = 0;
  #openUntilMs = 0;
  #probesInFlight = 0;
  #halfOpenSuccesses = 0;
  #window: WindowEntry[] = [];

  constructor(
    policy: CircuitBreakerPolicy = DEFAULT_CIRCUIT_BREAKER_POLICY,
    opts?: { readonly clock?: Clock; readonly observer?: CircuitBreakerObserver },
  ) {
    this.policy = policy;
    this.#clock = opts?.clock ?? systemClock();
    this.#observer = opts?.observer;
  }

  state(): CircuitState {
    return this.#state;
  }

  reset(): void {
    if (!this.policy.enabled) return;
    const prev = this.#state;
    this.#state = "CLOSED";
    this.#generation++;
    this.#opens = 0;
    this.#openUntilMs = 0;
    this.#probesInFlight = 0;
    this.#halfOpenSuccesses = 0;
    this.#window = [];
    if (prev !== "CLOSED") {
      this.#observer?.onStateChange?.(prev, "CLOSED", { reset: true });
    }
  }

  acquire(): CircuitPermit {
    if (!this.policy.enabled) {
      return { kind: "normal", generation: this.#generation };
    }
    const now = this.#clock.monotonicMs();

    if (this.#state === "CLOSED") {
      return { kind: "normal", generation: this.#generation };
    }

    if (this.#state === "OPEN") {
      if (now < this.#openUntilMs) {
        this.#observer?.onRejected?.();
        return { kind: "refused", retryAfterMs: this.#openUntilMs - now };
      }
      // Transition OPEN -> HALF_OPEN
      this.#state = "HALF_OPEN";
      this.#generation++;
      this.#probesInFlight = 0;
      this.#halfOpenSuccesses = 0;
      this.#observer?.onStateChange?.("OPEN", "HALF_OPEN");
    }

    // HALF_OPEN
    if (this.#probesInFlight < this.policy.halfOpenProbes) {
      this.#probesInFlight++;
      return { kind: "probe", generation: this.#generation };
    }
    this.#observer?.onRejected?.();
    return { kind: "refused" };
  }

  record(permit: CircuitPermit, outcome: CircuitOutcome): void {
    if (!this.policy.enabled || permit.kind === "refused") return;
    if (permit.generation !== this.#generation) return;

    const now = this.#clock.monotonicMs();

    if (permit.kind === "normal" && this.#state === "CLOSED") {
      if (outcome === "neutral") return;
      this.#window.push({ timeMs: now, failed: outcome === "failure" });
      if (this.#window.length > this.policy.windowSize) {
        this.#window.shift();
      }
      if (outcome === "failure") {
        const cutoff = now - this.policy.windowAgeMs;
        let count = 0;
        let failures = 0;
        for (const entry of this.#window) {
          if (entry.timeMs > cutoff) {
            count++;
            if (entry.failed) failures++;
          }
        }
        if (
          count >= this.policy.minimumAttempts &&
          failures * 100 >= this.policy.failureRateThreshold * count
        ) {
          this.#open(now, count, failures);
        }
      }
      return;
    }

    if (permit.kind === "probe" && this.#state === "HALF_OPEN") {
      if (this.#probesInFlight > 0) this.#probesInFlight--;
      if (outcome === "success") {
        this.#halfOpenSuccesses++;
        if (this.#halfOpenSuccesses >= this.policy.successesToClose) {
          this.#close();
        }
      } else if (outcome === "failure") {
        this.#open(now);
      }
    }
  }

  #open(nowMs: number, windowAttempts = 0, windowFailures = 0): void {
    const prev = this.#state;
    this.#opens++;
    const mult = Math.pow(2, Math.min(this.#opens - 1, 30));
    const dur = Math.min(this.policy.openDurationMs * mult, this.policy.maxOpenDurationMs);
    this.#state = "OPEN";
    this.#generation++;
    this.#openUntilMs = nowMs + dur;
    this.#probesInFlight = 0;
    this.#halfOpenSuccesses = 0;
    this.#window = [];
    this.#observer?.onStateChange?.(prev, "OPEN", { openDurationMs: dur, windowAttempts, windowFailures });
  }

  #close(): void {
    const prev = this.#state;
    this.#state = "CLOSED";
    this.#generation++;
    this.#opens = 0;
    this.#openUntilMs = 0;
    this.#probesInFlight = 0;
    this.#halfOpenSuccesses = 0;
    this.#window = [];
    this.#observer?.onStateChange?.(prev, "CLOSED");
  }
}
