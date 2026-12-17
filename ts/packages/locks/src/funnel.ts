import { LockKey, type Result } from "@seroni/core";
import type {
  Acquire,
  Lease,
  LockStore,
  LockStoreError,
  Refresh,
  Release,
  WithLock,
} from "./lock-store.ts";

/** Smallest allowed funnel slot count (resilience contract section 2a.1). */
export const MIN_FUNNEL_SLOTS = 1;

/** Largest allowed funnel slot count (resilience contract section 2a.1). */
export const MAX_FUNNEL_SLOTS = 100;

/** Reserved name suffix of a funnel slot: slot `n` of key `K` is `K:slot:<n>`. */
export const SLOT_SUFFIX = ":slot:";

const MAX_LOCK_NAME_LENGTH = 200;

/**
 * Returns the lock key of slot `slot` of the funnel on `key`: same scope, name `<name>:slot:<slot>`.
 * Throws when `slot` is not a non-negative integer or when the suffixed name exceeds 200 characters.
 */
export function funnelSlotKey(key: LockKey, slot: number): LockKey {
  if (!Number.isInteger(slot) || slot < 0) {
    throw new Error(`Funnel slot index must be a non-negative integer, got ${slot}`);
  }
  const slotName = `${key.name}${SLOT_SUFFIX}${slot}`;
  if (slotName.length > MAX_LOCK_NAME_LENGTH) {
    throw new Error(
      `Funnel slot name '${slotName}' exceeds the ${MAX_LOCK_NAME_LENGTH}-character lock key limit`,
    );
  }
  if (key.scope === "client") {
    if (key.clientId === undefined) {
      throw new Error("Client-scoped LockKey is missing clientId");
    }
    return LockKey.client(key.clientId, slotName);
  }
  return LockKey.service(slotName);
}

/**
 * Validates that `slots` is an integer in `[1, 100]` and that the longest slot key
 * (`<name>:slot:<slots-1>`) fits within the 200-character lock-name limit.
 */
export function assertFunnelSlots(key: LockKey, slots: number): void {
  if (!Number.isInteger(slots) || slots < MIN_FUNNEL_SLOTS || slots > MAX_FUNNEL_SLOTS) {
    throw new Error(
      `Funnel slots must be an integer between ${MIN_FUNNEL_SLOTS} and ${MAX_FUNNEL_SLOTS}, got ${slots}`,
    );
  }
  funnelSlotKey(key, slots - 1);
}

/**
 * A fleet-wide bounded-concurrency funnel backed by a {@link LockStore}
 * (resilience contract section 2a).
 *
 * Holds at most `slots` concurrent leases across every replica on slot keys
 * `K:slot:0` .. `K:slot:<slots-1>`, working unchanged with memory, database, and Redis drivers.
 */
export class Funnel {
  readonly #store: LockStore;
  readonly #key: LockKey;
  readonly #slots: number;

  constructor(store: LockStore, key: LockKey, slots: number) {
    assertFunnelSlots(key, slots);
    this.#store = store;
    this.#key = key;
    this.#slots = slots;
  }

  get key(): LockKey {
    return this.#key;
  }

  get slots(): number {
    return this.#slots;
  }

  /** Returns the slot key for slot index `slot` in `0 .. slots - 1`. */
  slotKey(slot: number): LockKey {
    if (!Number.isInteger(slot) || slot < 0 || slot >= this.#slots) {
      throw new Error(`Funnel slot index must be an integer in [0, ${this.#slots - 1}], got ${slot}`);
    }
    return funnelSlotKey(this.#key, slot);
  }

  tryAcquire(leaseMs: number): Promise<Result<Acquire, LockStoreError>> {
    return this.#store.tryAcquireFunnel(this.#key, this.#slots, leaseMs);
  }

  acquire(
    leaseMs: number,
    maxWaitMs: number,
    signal?: AbortSignal,
  ): Promise<Result<Acquire, LockStoreError>> {
    return this.#store.acquireFunnel(this.#key, this.#slots, leaseMs, maxWaitMs, signal);
  }

  refresh(lease: Lease, newLeaseMs: number): Promise<Result<Refresh, LockStoreError>> {
    return this.#store.refresh(lease, newLeaseMs);
  }

  release(lease: Lease): Promise<Result<Release, LockStoreError>> {
    return this.#store.release(lease);
  }

  withSlot<T>(
    leaseMs: number,
    maxWaitMs: number,
    action: (lease: Lease, lost: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<Result<WithLock<T>, LockStoreError>> {
    return this.#store.withFunnel(this.#key, this.#slots, leaseMs, maxWaitMs, action, signal);
  }
}
