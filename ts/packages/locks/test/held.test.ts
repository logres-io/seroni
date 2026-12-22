import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LockKey, err, memoryLogger, ok } from "@seroni/core";
import { LockStore, memoryLockStore, type LockDriver } from "@seroni/locks";
import { FakeClock } from "@seroni/testing";

// Held throughout means held throughout (locks contract section 4).

const KEY = LockKey.service("held");
const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

/** A driver that grants every lock; each test replaces the calls it is about. */
function driver(over: Partial<LockDriver>): LockDriver {
  return {
    id: Symbol("scripted"),
    tryAcquire: async () => ok({ acquired: true as const, fencingToken: 1n }),
    refresh: async () => ok(true),
    release: async () => ok(true),
    ...over,
  };
}

const untilAborted = (signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });

describe("withLock: held throughout", () => {
  it("is lost at the lease's deadline when a refresh never answers", { timeout: 5_000 }, async () => {
    const store = new LockStore(driver({ refresh: () => never() }));
    const res = await store.withLock(KEY, 150, 0, async (_lease, lost) => {
      await untilAborted(lost);
      return "partial";
    });
    assert.deepEqual(res, ok({ kind: "lost", value: "partial" }));
  });

  it("does not wait for a refresh that is still out when the action ends", { timeout: 5_000 }, async () => {
    let asked: () => void = () => undefined;
    const refreshing = new Promise<void>((r) => (asked = r));
    const store = new LockStore(
      driver({
        refresh: () => {
          asked();
          return never();
        },
      }),
    );
    const res = await store.withLock(KEY, 6_000, 0, async () => {
      await refreshing;
      return "done";
    });
    assert.deepEqual(res, ok({ kind: "completed", value: "done" }));
  });

  it("is lost when the deadline passed before the action ended, though no refresh said so", async () => {
    const clock = FakeClock.atIso("2026-12-22T08:00:00Z");
    const store = new LockStore(driver({}), { clock });
    const res = await store.withLock(KEY, 60_000, 0, async () => {
      clock.advanceMs(60_000);
      return "late";
    });
    assert.deepEqual(res, ok({ kind: "lost", value: "late" }));
  });

  it("is lost when the release finds that the lease is not held any more", async () => {
    const mem = memoryLockStore();
    const res = await mem.store.withLock(KEY, 60_000, 0, async () => {
      mem.expireNow(KEY.stored);
      return "late";
    });
    assert.deepEqual(res, ok({ kind: "lost", value: "late" }));
  });

  it("bounds the release, whose failure is logged and changes nothing", { timeout: 5_000 }, async () => {
    const log = memoryLogger();
    const store = new LockStore(driver({ release: () => never() }), { logger: log });
    const res = await store.withLock(KEY, 150, 0, async () => "done");
    assert.deepEqual(res, ok({ kind: "completed", value: "done" }));
    assert.deepEqual(log.records.map((r) => r.msg), ["could not release lock"]);
  });

  it("takes a driver that throws for a store that failed", { timeout: 5_000 }, async () => {
    const store = new LockStore(
      driver({ refresh: () => Promise.reject(new Error("socket closed")), release: () => Promise.reject(new Error("socket closed")) }),
    );
    const res = await store.withLock(KEY, 150, 0, async (_lease, lost) => untilAborted(lost));
    assert.equal(res.ok && res.value.kind, "lost");
    assert.deepEqual(await store.withLock(KEY, 150, 0, async () => 1), ok({ kind: "completed", value: 1 }));
  });

  it("goes on after one refresh that failed", { timeout: 5_000 }, async () => {
    let refreshes = 0;
    let again: () => void = () => undefined;
    const second = new Promise<void>((r) => (again = r));
    const store = new LockStore(
      driver({
        refresh: async () => {
          if (++refreshes === 1) return err({ kind: "unavailable", message: "blip" });
          again();
          return ok(true);
        },
      }),
    );
    const res = await store.withLock(KEY, 900, 0, async () => {
      await second;
      return "done";
    });
    assert.deepEqual(res, ok({ kind: "completed", value: "done" }));
  });
});
