import {
  err,
  nodeCrypto,
  noopLogger,
  ok,
  startChildSpan,
  systemClock,
  type ActiveSpan,
  type Clock,
  type CryptoPort,
  type LockKey,
  type Logger,
  type LoopGate,
  type LoopGateOutcome,
  type Result,
} from "@seroni/core";
import { Funnel, assertFunnelSlots, funnelSlotKey } from "./funnel.ts";

export const MIN_LEASE_MS = 100;
export const MAX_LEASE_MS = 24 * 60 * 60 * 1000;
export const MAX_WAIT_MS = 24 * 60 * 60 * 1000;

export type LockStoreError = {
  readonly kind: "unavailable";
  readonly message: string;
};

export interface Lease {
  readonly storeId: symbol;
  readonly key: LockKey;
  readonly owner: string;
  readonly fencingToken: bigint;
  readonly localDeadlineMs: number;
  remainingMs(clock?: Clock): number;
  expiredLocally(clock?: Clock): boolean;
}

export type Acquire =
  | { readonly kind: "acquired"; readonly lease: Lease }
  | { readonly kind: "busy" };

export type Refresh =
  | { readonly kind: "refreshed"; readonly lease: Lease }
  | { readonly kind: "lost" };

export type Release =
  | { readonly kind: "released" }
  | { readonly kind: "not-held" };

export type WithLock<T> =
  | { readonly kind: "completed"; readonly value: T }
  | { readonly kind: "not-acquired" }
  | { readonly kind: "lost"; readonly value?: T };

export interface LockDriver {
  readonly id: symbol;
  /** True for the in-process driver: only correct for one process. */
  readonly inMemory?: boolean;
  tryAcquire(
    storedKey: string,
    owner: string,
    leaseMs: number,
  ): Promise<Result<{ readonly acquired: true; readonly fencingToken: bigint } | { readonly acquired: false }, LockStoreError>>;
  refresh(
    storedKey: string,
    owner: string,
    fencingToken: bigint,
    leaseMs: number,
  ): Promise<Result<boolean, LockStoreError>>;
  release(
    storedKey: string,
    owner: string,
    fencingToken: bigint,
  ): Promise<Result<boolean, LockStoreError>>;
}

function assertLeaseMs(leaseMs: number): void {
  if (!Number.isFinite(leaseMs) || leaseMs < MIN_LEASE_MS || leaseMs > MAX_LEASE_MS) {
    throw new Error(`Lease length must be between ${MIN_LEASE_MS}ms and ${MAX_LEASE_MS}ms, got ${leaseMs}`);
  }
}

function assertMaxWaitMs(maxWaitMs: number): void {
  if (!Number.isFinite(maxWaitMs) || maxWaitMs < 0 || maxWaitMs > MAX_WAIT_MS) {
    throw new Error(`maxWait must be between 0ms and ${MAX_WAIT_MS}ms, got ${maxWaitMs}`);
  }
}

function makeLease(
  storeId: symbol,
  key: LockKey,
  owner: string,
  fencingToken: bigint,
  localDeadlineMs: number,
  defaultClock: Clock,
): Lease {
  return Object.freeze({
    storeId,
    key,
    owner,
    fencingToken,
    localDeadlineMs,
    remainingMs(clock: Clock = defaultClock): number {
      return Math.max(0, localDeadlineMs - clock.monotonicMs());
    },
    expiredLocally(clock: Clock = defaultClock): boolean {
      return clock.monotonicMs() >= localDeadlineMs;
    },
  });
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class LockStore {
  readonly #driver: LockDriver;
  readonly #clock: Clock;
  readonly #crypto: CryptoPort;
  #logger: Logger;

  constructor(
    driver: LockDriver,
    opts?: { readonly clock?: Clock; readonly crypto?: CryptoPort; readonly logger?: Logger },
  ) {
    this.#driver = driver;
    this.#logger = opts?.logger ?? noopLogger();
    this.#clock = opts?.clock ?? systemClock();
    this.#crypto = opts?.crypto ?? nodeCrypto();
  }

  get id(): symbol {
    return this.#driver.id;
  }

  /** The logger of failed refreshes and releases; `LocksModule` gives every store the application's. */
  bindLogger(logger: Logger): void {
    this.#logger = logger;
  }

  /** Whether the lock is held in this process only (the memory driver). */
  get inMemory(): boolean {
    return this.#driver.inMemory === true;
  }

  async tryAcquire(key: LockKey, leaseMs: number): Promise<Result<Acquire, LockStoreError>> {
    assertLeaseMs(leaseMs);
    const owner = this.#crypto.randomHex(16); // 128 random bits
    const beforeMs = this.#clock.monotonicMs();
    const res = await this.#driver.tryAcquire(key.stored, owner, Math.trunc(leaseMs));
    if (!res.ok) return res;
    if (!res.value.acquired) {
      return ok({ kind: "busy" });
    }
    const lease = makeLease(
      this.#driver.id,
      key,
      owner,
      res.value.fencingToken,
      beforeMs + leaseMs,
      this.#clock,
    );
    return ok({ kind: "acquired", lease });
  }

  async acquire(
    key: LockKey,
    leaseMs: number,
    maxWaitMs: number,
    signal?: AbortSignal,
  ): Promise<Result<Acquire, LockStoreError>> {
    assertLeaseMs(leaseMs);
    assertMaxWaitMs(maxWaitMs);
    return this.#retryTry(key, maxWaitMs, () => this.tryAcquire(key, leaseMs), signal);
  }

  /**
   * Tries once to acquire one of `slots` funnel slots (`1..=100`) on `key` (resilience contract
   * section 2a), starting at a random slot and wrapping around. The returned lease's key is the
   * acquired slot's key (`<key>:slot:<n>`), and `refresh` / `release` work on it unchanged.
   * A store failure ends the try immediately without trying remaining slots.
   */
  async tryAcquireFunnel(
    key: LockKey,
    slots: number,
    leaseMs: number,
  ): Promise<Result<Acquire, LockStoreError>> {
    assertLeaseMs(leaseMs);
    assertFunnelSlots(key, slots);
    const start = Math.floor(Math.random() * slots);
    for (let i = 0; i < slots; i++) {
      const slotKey = funnelSlotKey(key, (start + i) % slots);
      const attempt = await this.tryAcquire(slotKey, leaseMs);
      if (!attempt.ok) return attempt;
      if (attempt.value.kind === "acquired") return attempt;
    }
    return ok({ kind: "busy" });
  }

  /**
   * Acquires one of `slots` funnel slots on `key`, repeating `tryAcquireFunnel` with the locks
   * backoff (10 ms doubling to 250 ms, with jitter) until a slot is acquired or `maxWaitMs`
   * elapses. Waiters poll with no queue and no fairness.
   */
  async acquireFunnel(
    key: LockKey,
    slots: number,
    leaseMs: number,
    maxWaitMs: number,
    signal?: AbortSignal,
  ): Promise<Result<Acquire, LockStoreError>> {
    assertLeaseMs(leaseMs);
    assertMaxWaitMs(maxWaitMs);
    assertFunnelSlots(key, slots);
    return this.#retryTry(key, maxWaitMs, () => this.tryAcquireFunnel(key, slots, leaseMs), signal);
  }

  /**
   * Runs `action` while holding one of `slots` funnel slots on `key`, refreshing and releasing
   * the slot's lease exactly as {@link withLock} does.
   */
  async withFunnel<T>(
    key: LockKey,
    slots: number,
    leaseMs: number,
    maxWaitMs: number,
    action: (lease: Lease, lost: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<Result<WithLock<T>, LockStoreError>> {
    const acquired = await this.acquireFunnel(key, slots, leaseMs, maxWaitMs, signal);
    if (!acquired.ok) return acquired;
    if (acquired.value.kind === "busy") {
      return ok({ kind: "not-acquired" });
    }
    return this.#runHeld(acquired.value.lease, leaseMs, action);
  }

  /** Creates a bound {@link Funnel} handle for `(key, slots)` on this lock store. */
  funnel(key: LockKey, slots: number): Funnel {
    return new Funnel(this, key, slots);
  }

  /**
   * An acquire that has to wait is a span, `lock service` or `lock client`, from its first refusal to
   * its end (tracing contract section 6.1); one that gets the key at once makes none.
   */
  async #retryTry(
    key: LockKey,
    maxWaitMs: number,
    attempt: () => Promise<Result<Acquire, LockStoreError>>,
    signal?: AbortSignal,
  ): Promise<Result<Acquire, LockStoreError>> {
    const deadlineMs = this.#clock.monotonicMs() + maxWaitMs;
    let backoffMs = 10;
    let span: ActiveSpan | undefined;

    while (true) {
      if (signal?.aborted) {
        span?.end();
        return ok({ kind: "busy" });
      }
      const res = await attempt();
      if (!res.ok) {
        span?.markFailed("the lock store failed", "LockStoreError");
        span?.end();
        return res;
      }
      if (res.value.kind === "acquired") {
        span?.setAttributes({ "fw.lock.acquired": true });
        span?.end();
        return res;
      }

      const remaining = deadlineMs - this.#clock.monotonicMs();
      if (remaining <= 0) {
        span?.setAttributes({ "fw.lock.acquired": false });
        span?.end();
        return ok({ kind: "busy" });
      }
      span ??= startChildSpan("INTERNAL", `lock ${key.scope}`, { "fw.lock.key": key.name });
      const jittered = Math.max(1, Math.round(backoffMs * (0.5 + Math.random() * 0.5)));
      const waitMs = Math.min(jittered, remaining);
      const completed = await sleepAbortable(waitMs, signal);
      if (!completed) {
        span?.end();
        return ok({ kind: "busy" });
      }
      backoffMs = Math.min(250, backoffMs * 2);
    }
  }

  async refresh(lease: Lease, newLeaseMs: number): Promise<Result<Refresh, LockStoreError>> {
    assertLeaseMs(newLeaseMs);
    if (lease.storeId !== this.#driver.id) {
      throw new Error("Lease does not belong to this LockStore instance");
    }
    const beforeMs = this.#clock.monotonicMs();
    const res = await this.#driver.refresh(
      lease.key.stored,
      lease.owner,
      lease.fencingToken,
      Math.trunc(newLeaseMs),
    );
    if (!res.ok) return res;
    if (!res.value) {
      return ok({ kind: "lost" });
    }
    const updated = makeLease(
      this.#driver.id,
      lease.key,
      lease.owner,
      lease.fencingToken,
      beforeMs + newLeaseMs,
      this.#clock,
    );
    return ok({ kind: "refreshed", lease: updated });
  }

  async release(lease: Lease): Promise<Result<Release, LockStoreError>> {
    if (lease.storeId !== this.#driver.id) {
      throw new Error("Lease does not belong to this LockStore instance");
    }
    const res = await this.#driver.release(lease.key.stored, lease.owner, lease.fencingToken);
    if (!res.ok) return res;
    return ok(res.value ? { kind: "released" } : { kind: "not-held" });
  }

  async withLock<T>(
    key: LockKey,
    leaseMs: number,
    maxWaitMs: number,
    action: (lease: Lease, lost: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<Result<WithLock<T>, LockStoreError>> {
    const acquired = await this.acquire(key, leaseMs, maxWaitMs, signal);
    if (!acquired.ok) return acquired;
    if (acquired.value.kind === "busy") {
      return ok({ kind: "not-acquired" });
    }
    return this.#runHeld(acquired.value.lease, leaseMs, action);
  }

  async #runHeld<T>(
    firstLease: Lease,
    leaseMs: number,
    action: (lease: Lease, lost: AbortSignal) => Promise<T>,
  ): Promise<Result<WithLock<T>, LockStoreError>> {
    let lease = firstLease;
    const lost = new AbortController();
    const ended = new AbortController();
    const refreshIntervalMs = Math.max(20, Math.floor(leaseMs / 3));
    const retryIntervalMs = Math.max(10, Math.min(refreshIntervalMs, 250));

    const keepRefreshed = async (): Promise<void> => {
      let waitMs = refreshIntervalMs;
      let failure = NO_ANSWER;
      while (await sleepAbortable(waitMs, ended.signal)) {
        let expired = lease.expiredLocally(this.#clock);
        if (!expired) {
          const refreshed = await answerWithin(lease.remainingMs(this.#clock), () => this.refresh(lease, leaseMs), ended.signal);
          if (ended.signal.aborted) return;
          expired = refreshed === "no-answer" || lease.expiredLocally(this.#clock);
          if (refreshed === "no-answer") failure = NO_ANSWER;
          else if (!refreshed.ok) failure = refreshed.error.message;
          else if (refreshed.value.kind === "lost") break;
          else if (!expired) {
            lease = refreshed.value.lease;
            waitMs = refreshIntervalMs;
            continue;
          }
        }
        this.#logger.warn(
          expired
            ? "lock lost: refresh kept failing until the lease deadline"
            : "refreshing lock failed; will retry until its deadline",
          { module: "locks", key: lease.key.stored, error: failure },
        );
        if (expired) break;
        waitMs = Math.min(retryIntervalMs, lease.remainingMs(this.#clock));
      }
      if (!ended.signal.aborted) lost.abort();
    };
    // Not awaited: a refresh that is still out when the action ends changes nothing any more. The release
    // asks the store itself whether the lease was held to the end.
    void keepRefreshed();

    let outcome: { readonly value: T } | { readonly thrown: unknown };
    try {
      outcome = { value: await action(lease, lost.signal) };
    } catch (thrown: unknown) {
      outcome = { thrown };
    }
    ended.abort();
    const held = !lost.signal.aborted && !lease.expiredLocally(this.#clock) && (await this.#releaseHeld(lease));

    if ("thrown" in outcome) {
      // An error that is not the cancellation itself is the action's own and must reach the caller.
      if (held || !isCancellation(outcome.thrown, lost.signal)) throw outcome.thrown;
      return ok({ kind: "lost" });
    }
    return ok({ kind: held ? "completed" : "lost", value: outcome.value });
  }

  /** Releases at the end of an action: false when the lease was not held any more. A failure is logged only. */
  async #releaseHeld(lease: Lease): Promise<boolean> {
    const waitMs = Math.min(lease.remainingMs(this.#clock), RELEASE_WAIT_MS);
    const released = await answerWithin(waitMs, () => this.release(lease));
    if (released !== "no-answer" && released.ok) return released.value.kind === "released";
    this.#logger.warn("could not release lock", {
      module: "locks",
      key: lease.key.stored,
      error: released === "no-answer" ? NO_ANSWER : released.error.message,
    });
    return true;
  }
}

/** How long a release is waited for at most: the lease runs out by itself. */
const RELEASE_WAIT_MS = 5_000;
const NO_ANSWER = "the lock store did not answer in time";

/**
 * The store's answer to `ask`, or "no-answer" after `ms` or once `signal` aborts. The call itself cannot be
 * taken back, so an answer that comes later is dropped. A driver that throws has failed.
 */
async function answerWithin<T>(
  ms: number,
  ask: () => Promise<Result<T, LockStoreError>>,
  signal?: AbortSignal,
): Promise<Result<T, LockStoreError> | "no-answer"> {
  if (ms <= 0) return "no-answer";
  const answered = new AbortController();
  const answer = ask().catch(
    (e: unknown): Result<T, LockStoreError> => err({ kind: "unavailable", message: e instanceof Error ? e.message : String(e) }),
  );
  const timeUp = sleepAbortable(ms, signal === undefined ? answered.signal : AbortSignal.any([answered.signal, signal]));
  const first = await Promise.race([answer, timeUp.then((): "no-answer" => "no-answer")]);
  answered.abort();
  return first;
}

function isCancellation(thrown: unknown, signal: AbortSignal): boolean {
  return thrown === signal.reason || (thrown instanceof Error && thrown.name === "AbortError");
}

export class Locks {
  readonly #stores = new Map<string, LockStore>();
  readonly #defaultName: string;

  constructor(
    entries: readonly { readonly name: string; readonly store: LockStore }[],
    defaultName?: string,
  ) {
    if (entries.length === 0) {
      throw new Error("Locks requires at least one lock store");
    }
    for (const e of entries) {
      this.#stores.set(e.name, e.store);
    }
    this.#defaultName = defaultName ?? entries[0]!.name;
    if (!this.#stores.has(this.#defaultName)) {
      throw new Error(`Default lock store '${this.#defaultName}' does not exist`);
    }
  }

  get(name: string): LockStore | undefined {
    return this.#stores.get(name);
  }

  defaultStore(): LockStore {
    return this.#stores.get(this.#defaultName)!;
  }
}

/**
 * Lock gate for `@seroni/core` Background loops: acquires with `maxWaitMs = 0` so a held
 * lock skips the run rather than blocking, and refreshes the lease while the tick executes.
 */
export function lockGate(store: LockStore, key: LockKey, leaseMs: number): LoopGate {
  return {
    async run(
      signal: AbortSignal,
      fn: (fencingToken?: bigint, lostSignal?: AbortSignal) => Promise<void>,
    ): Promise<LoopGateOutcome> {
      let token: bigint | undefined;
      const res = await store.withLock(
        key,
        leaseMs,
        0,
        async (lease, lost) => {
          token = lease.fencingToken;
          await fn(lease.fencingToken, lost);
        },
        signal,
      );
      if (!res.ok) {
        return { kind: "failed", reason: `LockStore unavailable: ${res.error.message}` };
      }
      switch (res.value.kind) {
        case "not-acquired":
          return { kind: "skipped", reason: "lock held by another holder" };
        case "lost":
          return { kind: "lost" };
        case "completed":
          return token !== undefined ? { kind: "ran", fencingToken: token } : { kind: "ran" };
      }
    },
  };
}
