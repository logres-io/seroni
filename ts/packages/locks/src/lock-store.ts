import {
  err,
  nodeCrypto,
  ok,
  systemClock,
  type Clock,
  type CryptoPort,
  type LockKey,
  type LoopGate,
  type LoopGateOutcome,
  type Result,
} from "@seroni/core";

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

  constructor(driver: LockDriver, opts?: { readonly clock?: Clock; readonly crypto?: CryptoPort }) {
    this.#driver = driver;
    this.#clock = opts?.clock ?? systemClock();
    this.#crypto = opts?.crypto ?? nodeCrypto();
  }

  get id(): symbol {
    return this.#driver.id;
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
    const deadlineMs = this.#clock.monotonicMs() + maxWaitMs;
    let backoffMs = 10;

    while (true) {
      if (signal?.aborted) {
        return ok({ kind: "busy" });
      }
      const attempt = await this.tryAcquire(key, leaseMs);
      if (!attempt.ok) return attempt;
      if (attempt.value.kind === "acquired") return attempt;

      const remaining = deadlineMs - this.#clock.monotonicMs();
      if (remaining <= 0) {
        return ok({ kind: "busy" });
      }
      const jittered = Math.max(1, Math.round(backoffMs * (0.5 + Math.random())));
      const waitMs = Math.min(jittered, remaining);
      const completed = await sleepAbortable(waitMs, signal);
      if (!completed) return ok({ kind: "busy" });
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

    let currentLease = acquired.value.lease;
    const lostController = new AbortController();
    let lost = false;
    let actionFinished = false;
    const refreshIntervalMs = Math.max(20, Math.floor(leaseMs / 3));

    const refresherStop = new AbortController();
    const refresher = (async () => {
      while (!actionFinished && !refresherStop.signal.aborted) {
        const waited = await sleepAbortable(refreshIntervalMs, refresherStop.signal);
        if (!waited || actionFinished) break;
        const ref = await this.refresh(currentLease, leaseMs);
        if (!ref.ok) {
          if (currentLease.expiredLocally(this.#clock)) {
            lost = true;
            lostController.abort();
            break;
          }
          continue;
        }
        if (ref.value.kind === "lost") {
          lost = true;
          lostController.abort();
          break;
        }
        currentLease = ref.value.lease;
      }
    })();

    let actionValue: T | undefined;
    let hasValue = false;
    let actionThrown: unknown;
    let didThrow = false;

    try {
      actionValue = await action(currentLease, lostController.signal);
      hasValue = true;
    } catch (e: unknown) {
      didThrow = true;
      actionThrown = e;
    } finally {
      actionFinished = true;
      refresherStop.abort();
      await refresher;
      if (!lost) {
        // Release failure is ignored per contract section 4 step 4
        await this.release(currentLease).catch(() => {});
      }
    }

    if (lost) {
      if (hasValue) {
        return ok({ kind: "lost", value: actionValue as T });
      }
      return ok({ kind: "lost" });
    }
    if (didThrow) {
      throw actionThrown;
    }
    return ok({ kind: "completed", value: actionValue as T });
  }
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
