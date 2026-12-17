import {
  NoopMetrics,
  err,
  nodeCrypto,
  noopLogger,
  ok,
  serviceError,
  startupError,
  systemClock,
  type Clock,
  type CryptoPort,
  type GaugeSeries,
  type Logger,
  type Metrics,
  type Result,
  type StartupError,
  type StartupProblem,
} from "@seroni/core";
import { problem, type HttpMiddleware, type HttpRequestState } from "./types.ts";

/** Maximum permitted value for `maxConcurrent` and `maxQueued` (`resilience.md` section 2.1). */
export const CONCURRENCY_MAX_PERMITS = 100_000;
/** Default queue wait timeout in milliseconds (`1s`). */
export const CONCURRENCY_DEFAULT_WAIT_MS = 1_000;
/** Minimum allowed queue wait timeout in milliseconds (`1ms`). */
export const CONCURRENCY_MIN_WAIT_MS = 1;
/** Maximum allowed queue wait timeout in milliseconds (`60s`). */
export const CONCURRENCY_MAX_WAIT_MS = 60_000;
/** Maximum per-key string length (UTF-16 code units) before SHA-256 hashing. */
export const CONCURRENCY_KEY_MAX_LENGTH = 200;
/** Shared bucket key used when a key resolver returns `null`, `undefined`, or `""`. */
export const CONCURRENCY_SHARED_KEY = "-";

const LIMITER_NAME_RE = /^[a-z][a-z0-9_-]{0,62}$/;
const WARN_INTERVAL_MS = 60_000;

const IN_FLIGHT_METRIC = "fw_http_concurrency_in_flight";
const IN_FLIGHT_HELP = "Requests running under a concurrency limiter.";
const QUEUED_METRIC = "fw_http_concurrency_queued";
const QUEUED_HELP = "Requests waiting for a permit of a concurrency limiter.";
const REJECTED_METRIC = "fw_http_concurrency_rejected_total";
const REJECTED_HELP =
  "Requests a concurrency limiter did not run, by reason (queue_full, wait_timeout, per_key, canceled).";
const WAIT_METRIC = "fw_http_concurrency_wait_seconds";
const WAIT_HELP = "How long queued requests that then ran waited for a permit.";

export type ConcurrencyRejectionReason = "queue_full" | "wait_timeout" | "per_key" | "canceled";

const ALL_REJECTION_REASONS: readonly ConcurrencyRejectionReason[] = [
  "queue_full",
  "wait_timeout",
  "per_key",
  "canceled",
];

export interface ConcurrencyPolicyInput {
  /** Maximum requests running concurrently (`1` to `100_000`). Required. */
  readonly maxConcurrent: number;
  /**
   * Maximum requests waiting in the FIFO queue (`0` to `100_000`).
   * Omit to default to `maxConcurrent`. Pass `0` to disable queueing and shed immediately.
   */
  readonly maxQueued?: number;
  /**
   * Maximum time a queued request waits in milliseconds (`1` to `60_000`).
   * Omit to default to `1_000` (1s). Ignored (normalized to `0`) when `maxQueued === 0`.
   */
  readonly maxWaitMs?: number;
  /**
   * `Retry-After` header value in whole seconds on rejection (`>= 1`). Defaults to `1`.
   */
  readonly retryAfterSeconds?: number;
}

export interface ConcurrencyPolicy {
  readonly maxConcurrent: number;
  readonly maxQueued: number;
  readonly maxWaitMs: number;
  readonly retryAfterSeconds: number;
}

export interface ConcurrencyPermit {
  /** Releases this permit back to the limiter (idempotent). */
  release(): void;
}

export interface ConcurrencyAcquireOptions {
  readonly signal?: AbortSignal;
  readonly drainSignal?: AbortSignal;
}

export type ConcurrencyAcquireResult =
  | { readonly outcome: "ran"; readonly permit: ConcurrencyPermit; readonly queued: boolean }
  | { readonly outcome: "queue_full"; readonly queued: false }
  | { readonly outcome: "wait_timeout"; readonly queued: true }
  | { readonly outcome: "canceled"; readonly queued: true }
  | { readonly outcome: "drained"; readonly queued: true };

export type ConcurrencyKeyResolver = (state: HttpRequestState) => string | null | undefined;

export const ConcurrencyKeyResolvers = {
  /** Scopes concurrency per authenticated tenant/client (`state.context.client`). */
  client(): ConcurrencyKeyResolver {
    return (state) => (state.context ? `client:${state.context.client}` : null);
  },

  /** Scopes concurrency per authenticated principal (`state.context.principal.id`). */
  principal(): ConcurrencyKeyResolver {
    return (state) => (state.context?.principal ? `principal:${state.context.principal.id}` : null);
  },

  /** Scopes concurrency per remote peer address (`state.remoteAddress`). */
  clientAddress(): ConcurrencyKeyResolver {
    return (state) => {
      const addr = state.remoteAddress?.trim();
      return addr && addr.length > 0 ? addr : null;
    };
  },

  /** Scopes concurrency by the value of a request header. */
  header(name: string): ConcurrencyKeyResolver {
    return (state) => {
      const value = state.request.headers.get(name);
      return value !== null && value.length > 0 ? value : null;
    };
  },
} as const;

/**
 * Normalizes a resolved per-key value per `resilience.md` section 2.3:
 * null/undefined/empty maps to `"-"`; keys longer than 200 UTF-16 code units are replaced by
 * `"sha256:<hex>"`.
 */
export function normalizeConcurrencyKey(
  rawKey: string | null | undefined,
  cryptoPort: CryptoPort = nodeCrypto(),
): string {
  if (rawKey === null || rawKey === undefined || rawKey.length === 0) {
    return CONCURRENCY_SHARED_KEY;
  }
  if (rawKey.length > CONCURRENCY_KEY_MAX_LENGTH) {
    return `sha256:${cryptoPort.sha256Hex(rawKey)}`;
  }
  return rawKey;
}

export interface ConcurrencyPerKeyOptions {
  readonly keyResolver: ConcurrencyKeyResolver;
  /** Maximum running + queued requests allowed per key (`1` to `maxConcurrent + maxQueued`). */
  readonly maxPerKey: number;
}

export interface ConcurrencyObserver {
  readonly onAcquire?: (info: {
    readonly limiter: string;
    readonly queued: boolean;
    readonly waitMs: number;
    readonly inFlight: number;
    readonly queueDepth: number;
  }) => void;
  readonly onRelease?: (info: {
    readonly limiter: string;
    readonly inFlight: number;
    readonly queueDepth: number;
  }) => void;
  readonly onReject?: (info: {
    readonly limiter: string;
    readonly reason: ConcurrencyRejectionReason;
    readonly key?: string;
    readonly inFlight: number;
    readonly queueDepth: number;
  }) => void;
}

export interface ConcurrencyLimitOptions {
  readonly perKey?: ConcurrencyPerKeyOptions;
  readonly metrics?: Metrics;
  readonly logger?: Logger;
  readonly clock?: Clock;
  readonly crypto?: CryptoPort;
  readonly observer?: ConcurrencyObserver;
}

interface GaugePair {
  readonly inFlight: GaugeSeries;
  readonly queued: GaugeSeries;
}

interface WaiterNode {
  prev: WaiterNode | undefined;
  next: WaiterNode | undefined;
  inQueue: boolean;
  settled: boolean;
  grant(): void;
}

interface DrainListenerEntry {
  readonly callbacks: Set<() => void>;
  readonly listener: () => void;
}

/**
 * Validates and resolves a concurrency policy against `docs/contracts/resilience.md` section 2.1.
 */
export function validateConcurrencyPolicy(
  input: ConcurrencyPolicyInput,
): Result<ConcurrencyPolicy, StartupError> {
  const problems: StartupProblem[] = [];

  if (
    !Number.isInteger(input.maxConcurrent) ||
    input.maxConcurrent < 1 ||
    input.maxConcurrent > CONCURRENCY_MAX_PERMITS
  ) {
    problems.push({
      module: "http",
      message: `invalid concurrency policy: maxConcurrent must be an integer from 1 to ${CONCURRENCY_MAX_PERMITS}`,
    });
  }

  const maxQueued = input.maxQueued === undefined ? input.maxConcurrent : input.maxQueued;
  if (
    input.maxQueued !== undefined &&
    (!Number.isInteger(maxQueued) || maxQueued < 0 || maxQueued > CONCURRENCY_MAX_PERMITS)
  ) {
    problems.push({
      module: "http",
      message: `invalid concurrency policy: maxQueued must be an integer from 0 to ${CONCURRENCY_MAX_PERMITS}`,
    });
  }

  let maxWaitMs = 0;
  if (maxQueued > 0) {
    maxWaitMs = input.maxWaitMs === undefined ? CONCURRENCY_DEFAULT_WAIT_MS : input.maxWaitMs;
    if (
      !Number.isFinite(maxWaitMs) ||
      maxWaitMs < CONCURRENCY_MIN_WAIT_MS ||
      maxWaitMs > CONCURRENCY_MAX_WAIT_MS
    ) {
      problems.push({
        module: "http",
        message: `invalid concurrency policy: maxWaitMs must be between ${CONCURRENCY_MIN_WAIT_MS} and ${CONCURRENCY_MAX_WAIT_MS}`,
      });
    }
  }

  const retryAfterSeconds = input.retryAfterSeconds ?? 1;
  if (!Number.isInteger(retryAfterSeconds) || retryAfterSeconds < 1) {
    problems.push({
      module: "http",
      message: "invalid concurrency policy: retryAfterSeconds must be an integer >= 1",
    });
  }

  if (problems.length > 0) {
    return err(startupError(problems));
  }

  return ok(
    Object.freeze({
      maxConcurrent: input.maxConcurrent,
      maxQueued,
      maxWaitMs,
      retryAfterSeconds,
    }),
  );
}

/**
 * In-process bounded concurrency limiter with a FIFO wait queue (`resilience.md` section 2).
 * One limiter may guard one route, many routes, or the entire server.
 */
export class ConcurrencyLimiter {
  readonly name: string;
  readonly policy: ConcurrencyPolicy;

  #running = 0;
  #head: WaiterNode | undefined = undefined;
  #tail: WaiterNode | undefined = undefined;
  #queueSize = 0;

  readonly #gauges: GaugePair[] = [];
  readonly #drainEntries = new Map<AbortSignal, DrainListenerEntry>();

  #warned = false;
  #lastWarnMs = 0;
  #sinceTotal = 0;
  #sinceQueueFull = 0;
  #sinceWaitTimeout = 0;
  #sincePerKey = 0;

  private constructor(name: string, policy: ConcurrencyPolicy) {
    this.name = name;
    this.policy = policy;
  }

  /**
   * Creates a validated `ConcurrencyLimiter`.
   */
  static create(
    name: string,
    policy: ConcurrencyPolicyInput,
  ): Result<ConcurrencyLimiter, StartupError> {
    const problems: StartupProblem[] = [];

    if (!LIMITER_NAME_RE.test(name)) {
      problems.push({
        module: "http",
        message: `a concurrency limiter name must match [a-z][a-z0-9_-]* (at most 63 characters): '${name}'`,
      });
    }

    const policyRes = validateConcurrencyPolicy(policy);
    if (!policyRes.ok) {
      problems.push(...policyRes.error.problems);
    }

    if (problems.length > 0 || !policyRes.ok) {
      return err(startupError(problems));
    }

    return ok(new ConcurrencyLimiter(name, policyRes.value));
  }

  /** Number of requests currently executing with a permit. */
  get inFlight(): number {
    return this.#running;
  }

  /** Number of requests currently waiting in the FIFO queue. */
  get queued(): number {
    return this.#queueSize;
  }

  /**
   * Acquires a permit immediately when capacity is available and nobody is queued;
   * otherwise waits FIFO up to `policy.maxWaitMs` if queue space allows, or sheds immediately.
   */
  acquire(opts?: ConcurrencyAcquireOptions): Promise<ConcurrencyAcquireResult> {
    if (this.#running < this.policy.maxConcurrent && this.#queueSize === 0) {
      this.#running++;
      this.#syncGauges();
      return Promise.resolve({
        outcome: "ran",
        permit: this.#createPermit(),
        queued: false,
      });
    }

    if (this.#queueSize >= this.policy.maxQueued) {
      return Promise.resolve({ outcome: "queue_full", queued: false });
    }

    const signal = opts?.signal;
    const drainSignal = opts?.drainSignal;

    if (drainSignal?.aborted) {
      return Promise.resolve({ outcome: "drained", queued: true });
    }
    if (signal?.aborted) {
      return Promise.resolve({ outcome: "canceled", queued: true });
    }

    return new Promise<ConcurrencyAcquireResult>((resolve) => {
      let onCancel: (() => void) | undefined;
      let onDrain: (() => void) | undefined;

      const cleanup = (): void => {
        clearTimeout(timer);
        if (signal && onCancel) {
          signal.removeEventListener("abort", onCancel);
        }
        if (drainSignal && onDrain) {
          this.#unsubscribeDrain(drainSignal, onDrain);
        }
      };

      const node: WaiterNode = {
        prev: undefined,
        next: undefined,
        inQueue: false,
        settled: false,
        grant: () => {
          if (node.settled) return;
          node.settled = true;
          cleanup();
          resolve({
            outcome: "ran",
            permit: this.#createPermit(),
            queued: true,
          });
        },
      };

      if (signal) {
        onCancel = (): void => {
          if (node.settled) return;
          node.settled = true;
          cleanup();
          this.#removeNode(node);
          this.#syncGauges();
          resolve({ outcome: "canceled", queued: true });
        };
      }

      if (drainSignal) {
        onDrain = (): void => {
          if (node.settled) return;
          node.settled = true;
          cleanup();
          this.#removeNode(node);
          this.#syncGauges();
          resolve({ outcome: "drained", queued: true });
        };
      }

      const timer = setTimeout(() => {
        if (node.settled) return;
        node.settled = true;
        cleanup();
        this.#removeNode(node);
        this.#syncGauges();
        resolve({ outcome: "wait_timeout", queued: true });
      }, this.policy.maxWaitMs);

      this.#enqueue(node);
      this.#syncGauges();

      if (signal && onCancel) {
        signal.addEventListener("abort", onCancel, { once: true });
      }
      if (drainSignal && onDrain) {
        this.#subscribeDrain(drainSignal, onDrain);
      }
    });
  }

  /** @internal */
  _attachGauges(pair: GaugePair): void {
    this.#gauges.push(pair);
    pair.inFlight.set(this.#running);
    pair.queued.set(this.#queueSize);
  }

  /** @internal */
  _recordRefusal(reason: ConcurrencyRejectionReason, nowMs: number, logger: Logger): void {
    this.#sinceTotal++;
    if (reason === "queue_full") {
      this.#sinceQueueFull++;
    } else if (reason === "wait_timeout") {
      this.#sinceWaitTimeout++;
    } else if (reason === "per_key") {
      this.#sincePerKey++;
    }

    if (this.#warned && nowMs - this.#lastWarnMs < WARN_INTERVAL_MS) {
      return;
    }

    this.#warned = true;
    this.#lastWarnMs = nowMs;

    const total = this.#sinceTotal;
    const queueFull = this.#sinceQueueFull;
    const waitTimeout = this.#sinceWaitTimeout;
    const perKey = this.#sincePerKey;

    this.#sinceTotal = 0;
    this.#sinceQueueFull = 0;
    this.#sinceWaitTimeout = 0;
    this.#sincePerKey = 0;

    logger.warn(
      `concurrency limiter ${this.name} is refusing requests: ${total} since the last warning (queue full ${queueFull}, wait timeout ${waitTimeout}, per key ${perKey}); max concurrent ${this.policy.maxConcurrent}, max queued ${this.policy.maxQueued}`,
      {
        limiter: this.name,
        refused_since_last_warning: total,
        queue_full: queueFull,
        wait_timeout: waitTimeout,
        per_key: perKey,
        max_concurrent: this.policy.maxConcurrent,
        max_queued: this.policy.maxQueued,
      },
    );
  }

  #createPermit(): ConcurrencyPermit {
    let released = false;
    return {
      release: (): void => {
        if (released) return;
        released = true;
        this.#releasePermit();
      },
    };
  }

  #releasePermit(): void {
    const nextWaiter = this.#dequeue();
    if (nextWaiter) {
      // Permit transfers directly to the oldest queued waiter; #running stays unchanged
      this.#syncGauges();
      nextWaiter.grant();
    } else {
      this.#running--;
      this.#syncGauges();
    }
  }

  #enqueue(node: WaiterNode): void {
    node.prev = this.#tail;
    node.next = undefined;
    if (this.#tail) {
      this.#tail.next = node;
    } else {
      this.#head = node;
    }
    this.#tail = node;
    node.inQueue = true;
    this.#queueSize++;
  }

  #dequeue(): WaiterNode | undefined {
    const node = this.#head;
    if (!node) return undefined;
    this.#removeNode(node);
    return node;
  }

  #removeNode(node: WaiterNode): void {
    if (!node.inQueue) return;
    if (node.prev) {
      node.prev.next = node.next;
    } else {
      this.#head = node.next;
    }
    if (node.next) {
      node.next.prev = node.prev;
    } else {
      this.#tail = node.prev;
    }
    node.prev = undefined;
    node.next = undefined;
    node.inQueue = false;
    this.#queueSize--;
  }

  #syncGauges(): void {
    for (const pair of this.#gauges) {
      pair.inFlight.set(this.#running);
      pair.queued.set(this.#queueSize);
    }
  }

  // Multiplex a single AbortSignal listener per drainSignal to avoid Node's EventTarget max-listeners warning.
  #subscribeDrain(signal: AbortSignal, callback: () => void): void {
    let entry = this.#drainEntries.get(signal);
    if (!entry) {
      const callbacks = new Set<() => void>();
      const listener = (): void => {
        this.#drainEntries.delete(signal);
        const snapshot = [...callbacks];
        callbacks.clear();
        for (const cb of snapshot) {
          cb();
        }
      };
      entry = { callbacks, listener };
      this.#drainEntries.set(signal, entry);
      signal.addEventListener("abort", listener, { once: true });
    }
    entry.callbacks.add(callback);
  }

  #unsubscribeDrain(signal: AbortSignal, callback: () => void): void {
    const entry = this.#drainEntries.get(signal);
    if (!entry) return;
    entry.callbacks.delete(callback);
    if (entry.callbacks.size === 0) {
      signal.removeEventListener("abort", entry.listener);
      this.#drainEntries.delete(signal);
    }
  }
}

/**
 * Convenience factory for `ConcurrencyLimiter.create(name, policy)`.
 */
export function createConcurrencyLimiter(
  name: string,
  policy: ConcurrencyPolicyInput,
): Result<ConcurrencyLimiter, StartupError> {
  return ConcurrencyLimiter.create(name, policy);
}

/**
 * Builds concurrency-limiting HTTP middleware (`docs/contracts/resilience.md` section 2).
 *
 * - Enforces optional per-key cap (`429 CONCURRENCY_LIMITED`, `Retry-After: <n>`).
 * - Admits up to `maxConcurrent` requests immediately, queues up to `maxQueued` FIFO for up to
 *   `maxWaitMs`, and sheds overflow/timeouts with `503 OVERLOADED` and `Retry-After: <n>`.
 * - Releases permits and per-key counts on every exit path, including thrown errors/rejections.
 * - Cancels queued requests on caller abort (`499`, counted as `canceled`) and answers queued
 *   requests with `503 UNAVAILABLE` + `Connection: close` when server drain starts.
 */
export function concurrencyLimit(
  limiter: ConcurrencyLimiter,
  opts?: ConcurrencyLimitOptions,
): Result<HttpMiddleware, StartupError> {
  const problems: StartupProblem[] = [];
  if (!(limiter instanceof ConcurrencyLimiter)) {
    problems.push({
      module: "http",
      message: "concurrency limiting needs a ConcurrencyLimiter",
    });
    return err(startupError(problems));
  }

  const perKey = opts?.perKey;
  if (perKey !== undefined) {
    const cap = limiter.policy.maxConcurrent + limiter.policy.maxQueued;
    if (typeof perKey.keyResolver !== "function") {
      problems.push({
        module: "http",
        message: "perKey.keyResolver must be a function",
      });
    }
    if (!Number.isInteger(perKey.maxPerKey) || perKey.maxPerKey < 1 || perKey.maxPerKey > cap) {
      problems.push({
        module: "http",
        message: `the per-key cap must be an integer from 1 to maxConcurrent + maxQueued (${cap})`,
      });
    }
  }

  if (problems.length > 0) {
    return err(startupError(problems));
  }

  const metrics = opts?.metrics ?? new NoopMetrics();
  const logger = opts?.logger ?? noopLogger();
  const clock = opts?.clock ?? systemClock();
  const cryptoPort = opts?.crypto ?? nodeCrypto();
  const observer = opts?.observer;

  const inFlightGauge = metrics
    .gauge(IN_FLIGHT_METRIC, IN_FLIGHT_HELP, "limiter")
    .labels(limiter.name);
  const queuedGauge = metrics
    .gauge(QUEUED_METRIC, QUEUED_HELP, "limiter")
    .labels(limiter.name);
  const rejectedFamily = metrics.counter(REJECTED_METRIC, REJECTED_HELP, "limiter", "reason");
  const rejectedCounters = {
    queue_full: rejectedFamily.labels(limiter.name, "queue_full"),
    wait_timeout: rejectedFamily.labels(limiter.name, "wait_timeout"),
    per_key: rejectedFamily.labels(limiter.name, "per_key"),
    canceled: rejectedFamily.labels(limiter.name, "canceled"),
  } as const;
  for (const reason of ALL_REJECTION_REASONS) {
    rejectedCounters[reason].inc(0);
  }
  const waitTimer = metrics
    .timer(WAIT_METRIC, WAIT_HELP, ["limiter"])
    .labels(limiter.name);

  limiter._attachGauges({ inFlight: inFlightGauge, queued: queuedGauge });

  const heldByKey = new Map<string, number>();
  const retryAfterHeader = String(limiter.policy.retryAfterSeconds);

  const takeKey = (key: string, maxPerKey: number): boolean => {
    const current = heldByKey.get(key) ?? 0;
    if (current >= maxPerKey) {
      return false;
    }
    heldByKey.set(key, current + 1);
    return true;
  };

  const dropKey = (key: string): void => {
    const current = heldByKey.get(key) ?? 0;
    if (current <= 1) {
      heldByKey.delete(key);
    } else {
      heldByKey.set(key, current - 1);
    }
  };

  const refuse = (
    state: HttpRequestState,
    reason: ConcurrencyRejectionReason,
    status: number,
    code: string,
    message: string,
    key?: string,
  ): Response => {
    rejectedCounters[reason].inc();
    limiter._recordRefusal(reason, clock.monotonicMs(), logger);
    observer?.onReject?.({
      limiter: limiter.name,
      reason,
      ...(key !== undefined ? { key } : {}),
      inFlight: limiter.inFlight,
      queueDepth: limiter.queued,
    });
    state.errorCode = code;
    return problem(serviceError(status, code, message), {
      "Retry-After": retryAfterHeader,
    });
  };

  const middleware: HttpMiddleware = async (state, next) => {
    let resolvedKey: string | undefined;
    if (perKey !== undefined) {
      resolvedKey = normalizeConcurrencyKey(perKey.keyResolver(state), cryptoPort);
      if (!takeKey(resolvedKey, perKey.maxPerKey)) {
        return refuse(
          state,
          "per_key",
          429,
          "CONCURRENCY_LIMITED",
          "too many concurrent requests",
          resolvedKey,
        );
      }
    }

    try {
      const startMs = clock.monotonicMs();
      const acq = await limiter.acquire({
        ...(state.request.signal !== undefined ? { signal: state.request.signal } : {}),
        ...(state.drainSignal !== undefined ? { drainSignal: state.drainSignal } : {}),
      });

      switch (acq.outcome) {
        case "ran": {
          const waitMs = acq.queued ? Math.max(0, clock.monotonicMs() - startMs) : 0;
          if (acq.queued) {
            waitTimer.recordMs(waitMs);
          }
          observer?.onAcquire?.({
            limiter: limiter.name,
            queued: acq.queued,
            waitMs,
            inFlight: limiter.inFlight,
            queueDepth: limiter.queued,
          });
          try {
            return await next(state);
          } finally {
            acq.permit.release();
            observer?.onRelease?.({
              limiter: limiter.name,
              inFlight: limiter.inFlight,
              queueDepth: limiter.queued,
            });
          }
        }
        case "queue_full":
          return refuse(
            state,
            "queue_full",
            503,
            "OVERLOADED",
            "the service is busy, try again shortly",
            resolvedKey,
          );
        case "wait_timeout":
          return refuse(
            state,
            "wait_timeout",
            503,
            "OVERLOADED",
            "the service is busy, try again shortly",
            resolvedKey,
          );
        case "canceled":
          rejectedCounters.canceled.inc();
          observer?.onReject?.({
            limiter: limiter.name,
            reason: "canceled",
            ...(resolvedKey !== undefined ? { key: resolvedKey } : {}),
            inFlight: limiter.inFlight,
            queueDepth: limiter.queued,
          });
          return new Response(null, { status: 499 });
        case "drained":
          state.errorCode = "UNAVAILABLE";
          return problem(serviceError(503, "UNAVAILABLE", "server is shutting down"), {
            Connection: "close",
          });
      }
    } finally {
      if (resolvedKey !== undefined) {
        dropKey(resolvedKey);
      }
    }
  };

  return ok(middleware);
}
