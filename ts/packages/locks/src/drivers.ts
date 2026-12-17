import { err, ok, systemClock, type Clock, type Result } from "@seroni/core";
import type { Db } from "@seroni/db";
import type { RedisClient } from "@seroni/redis";
import { LockStore, type LockDriver, type LockStoreError } from "./lock-store.ts";
import {
  LUA_LOCK_ACQUIRE,
  LUA_LOCK_REFRESH,
  LUA_LOCK_RELEASE,
  SQL_LOCK_ACQUIRE,
  SQL_LOCK_REFRESH,
  SQL_LOCK_RELEASE,
} from "./shared.ts";

interface MemoryEntry {
  owner: string;
  fencingToken: bigint;
  expiresAtMs: number;
}

export interface MemoryLockStoreHandle {
  readonly store: LockStore;
  /** Test helper: immediately expires the lease for `storedKey`. */
  expireNow(storedKey: string): void;
}

/**
 * In-process memory lock driver (single process, local dev, and unit tests).
 */
export function memoryLockStore(clock: Clock = systemClock()): MemoryLockStoreHandle {
  const entries = new Map<string, MemoryEntry>();
  let fenceCounter = 0n;
  const id = Symbol("memory-lock-store");

  const driver: LockDriver = {
    id,
    inMemory: true,
    async tryAcquire(storedKey, owner, leaseMs) {
      const now = clock.monotonicMs();
      const existing = entries.get(storedKey);
      if (existing && existing.expiresAtMs > now) {
        return ok({ acquired: false as const });
      }
      fenceCounter += 1n;
      entries.set(storedKey, {
        owner,
        fencingToken: fenceCounter,
        expiresAtMs: now + leaseMs,
      });
      return ok({ acquired: true as const, fencingToken: fenceCounter });
    },
    async refresh(storedKey, owner, fencingToken, leaseMs) {
      const now = clock.monotonicMs();
      const existing = entries.get(storedKey);
      if (
        !existing ||
        existing.owner !== owner ||
        existing.fencingToken !== fencingToken ||
        existing.expiresAtMs <= now
      ) {
        return ok(false);
      }
      existing.expiresAtMs = now + leaseMs;
      return ok(true);
    },
    async release(storedKey, owner, fencingToken) {
      const now = clock.monotonicMs();
      const existing = entries.get(storedKey);
      if (
        !existing ||
        existing.owner !== owner ||
        existing.fencingToken !== fencingToken ||
        existing.expiresAtMs <= now
      ) {
        return ok(false);
      }
      entries.delete(storedKey);
      return ok(true);
    },
  };

  return {
    store: new LockStore(driver, { clock }),
    expireNow(storedKey: string): void {
      const e = entries.get(storedKey);
      if (e) {
        e.expiresAtMs = clock.monotonicMs() - 1;
      }
    },
  };
}

/**
 * PostgreSQL lock driver using the exact shared SQL bytes from `conformance/sql/locks/`.
 */
export function databaseLockStore(db: Db, clock: Clock = systemClock()): LockStore {
  const id = Symbol(`database-lock-store:${db.name}`);

  const driver: LockDriver = {
    id,
    async tryAcquire(storedKey, owner, leaseMs): Promise<
      Result<
        { readonly acquired: true; readonly fencingToken: bigint } | { readonly acquired: false },
        LockStoreError
      >
    > {
      const res = await db.query(SQL_LOCK_ACQUIRE, [storedKey, owner, leaseMs]);
      if (!res.ok) {
        return err({ kind: "unavailable", message: res.error.message });
      }
      const row = res.value.rows[0];
      if (!row || row["fencing_token"] === undefined || row["fencing_token"] === null) {
        return ok({ acquired: false });
      }
      return ok({ acquired: true, fencingToken: BigInt(String(row["fencing_token"])) });
    },

    async refresh(storedKey, owner, fencingToken, leaseMs) {
      const res = await db.execute(SQL_LOCK_REFRESH, [
        leaseMs,
        storedKey,
        owner,
        fencingToken.toString(),
      ]);
      if (!res.ok) {
        return err({ kind: "unavailable", message: res.error.message });
      }
      return ok(res.value === 1);
    },

    async release(storedKey, owner, fencingToken) {
      const res = await db.execute(SQL_LOCK_RELEASE, [
        storedKey,
        owner,
        fencingToken.toString(),
      ]);
      if (!res.ok) {
        return err({ kind: "unavailable", message: res.error.message });
      }
      return ok(res.value === 1);
    },
  };

  return new LockStore(driver, { clock });
}

/** Longest key prefix a Redis lock store takes, in characters. */
const MAX_PREFIX_LENGTH = 100;

/**
 * Redis lock driver using the exact shared Lua scripts from `conformance/lua/locks/`.
 */
export function redisLockStore(
  redis: RedisClient,
  opts?: { readonly prefix?: string; readonly clock?: Clock },
): LockStore {
  const prefix = opts?.prefix ?? "fw:lock:";
  if (prefix.trim() === "" || [...prefix].length > MAX_PREFIX_LENGTH) {
    throw new RangeError(`the Redis lock prefix must be 1 to ${MAX_PREFIX_LENGTH} characters and not blank`);
  }
  const fenceKey = `${prefix}__fence`;
  const id = Symbol(`redis-lock-store:${prefix}`);

  const driver: LockDriver = {
    id,
    async tryAcquire(storedKey, owner, leaseMs) {
      const key = `${prefix}${storedKey}`;
      const res = await redis.evalSha(LUA_LOCK_ACQUIRE, [key, fenceKey], [owner, String(leaseMs)]);
      if (!res.ok) {
        return err({ kind: "unavailable", message: res.error.message });
      }
      if (res.value === null) {
        return ok({ acquired: false as const });
      }
      return ok({ acquired: true as const, fencingToken: BigInt(String(res.value)) });
    },

    async refresh(storedKey, owner, fencingToken, leaseMs) {
      const key = `${prefix}${storedKey}`;
      const expectedVal = `${owner}:${fencingToken.toString()}`;
      const res = await redis.evalSha(LUA_LOCK_REFRESH, [key], [expectedVal, String(leaseMs)]);
      if (!res.ok) {
        return err({ kind: "unavailable", message: res.error.message });
      }
      return ok(Number(res.value) === 1);
    },

    async release(storedKey, owner, fencingToken) {
      const key = `${prefix}${storedKey}`;
      const expectedVal = `${owner}:${fencingToken.toString()}`;
      const res = await redis.evalSha(LUA_LOCK_RELEASE, [key], [expectedVal]);
      if (!res.ok) {
        return err({ kind: "unavailable", message: res.error.message });
      }
      return ok(Number(res.value) === 1);
    },
  };

  return new LockStore(driver, { ...(opts?.clock !== undefined ? { clock: opts.clock } : {}) });
}
