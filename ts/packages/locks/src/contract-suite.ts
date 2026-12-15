import assert from "node:assert/strict";
import { ClientId, LockKey } from "@seroni/core";
import type { LockStore } from "./lock-store.ts";

export interface LockSuiteHarness {
  readonly name: string;
  createStore(): Promise<{
    readonly store: LockStore;
    expireLease(key: LockKey): Promise<void>;
    advancePastLease(leaseMs: number): Promise<void>;
    cleanup(): Promise<void>;
  }>;
}

export interface LockContractCase {
  readonly name: string;
  run(): Promise<void>;
}

/**
 * Reusable contract test suite verifying all guarantees in `docs/contracts/locks.md`
 * section 3, 4, and 6 across memory, database, and redis drivers.
 */
export function buildLockContractCases(harness: LockSuiteHarness): readonly LockContractCase[] {
  const withHarness = async (
    fn: (h: Awaited<ReturnType<LockSuiteHarness["createStore"]>>) => Promise<void>,
  ): Promise<void> => {
    const ctx = await harness.createStore();
    try {
      await fn(ctx);
    } finally {
      await ctx.cleanup();
    }
  };

  return [
    {
      name: `${harness.name}: mutual exclusion under concurrent race (50 contenders)`,
      async run() {
        await withHarness(async ({ store }) => {
          const key = LockKey.service("race-key");
          const results = await Promise.all(
            Array.from({ length: 50 }, () => store.tryAcquire(key, 5000)),
          );
          let acquired = 0;
          let busy = 0;
          for (const r of results) {
            assert.equal(r.ok, true);
            if (r.ok) {
              if (r.value.kind === "acquired") acquired++;
              else busy++;
            }
          }
          assert.equal(acquired, 1);
          assert.equal(busy, 49);
        });
      },
    },
    {
      name: `${harness.name}: fencing tokens strictly increase across release and expiry cycles`,
      async run() {
        await withHarness(async ({ store, expireLease }) => {
          const key = LockKey.service("fence-cycle");
          let prev = 0n;
          for (let i = 0; i < 10; i++) {
            const acq = await store.tryAcquire(key, 5000);
            assert.equal(acq.ok, true);
            assert.equal(acq.ok && acq.value.kind, "acquired");
            if (acq.ok && acq.value.kind === "acquired") {
              assert.ok(acq.value.lease.fencingToken > prev);
              prev = acq.value.lease.fencingToken;
              if (i % 2 === 0) {
                const rel = await store.release(acq.value.lease);
                assert.equal(rel.ok && rel.value.kind, "released");
              } else {
                await expireLease(key);
              }
            }
          }
        });
      },
    },
    {
      name: `${harness.name}: not reentrant, owner-checked refresh/release, stale lease cannot release newer holder`,
      async run() {
        await withHarness(async ({ store, expireLease }) => {
          const key = LockKey.service("owner-check");
          const first = await store.tryAcquire(key, 5000);
          assert.equal(first.ok && first.value.kind, "acquired");
          if (!first.ok || first.value.kind !== "acquired") return;
          const lease1 = first.value.lease;

          // Not reentrant
          const again = await store.tryAcquire(key, 5000);
          assert.equal(again.ok && again.value.kind, "busy");

          // Refresh works while held
          const ref1 = await store.refresh(lease1, 5000);
          assert.equal(ref1.ok && ref1.value.kind, "refreshed");

          // Expire lease1 -> refresh & release fail even when nobody else took it
          await expireLease(key);
          const refExpired = await store.refresh(lease1, 5000);
          assert.equal(refExpired.ok && refExpired.value.kind, "lost");
          const relExpired = await store.release(lease1);
          assert.equal(relExpired.ok && relExpired.value.kind, "not-held");

          // New holder acquires -> stale lease1 cannot release it
          const second = await store.tryAcquire(key, 5000);
          assert.equal(second.ok && second.value.kind, "acquired");
          if (!second.ok || second.value.kind !== "acquired") return;
          assert.ok(second.value.lease.fencingToken > lease1.fencingToken);

          const staleRel = await store.release(lease1);
          assert.equal(staleRel.ok && staleRel.value.kind, "not-held");

          // Still held by second
          const busyCheck = await store.tryAcquire(key, 5000);
          assert.equal(busyCheck.ok && busyCheck.value.kind, "busy");

          const rel2 = await store.release(second.value.lease);
          assert.equal(rel2.ok && rel2.value.kind, "released");
        });
      },
    },
    {
      name: `${harness.name}: service and client scopes never collide`,
      async run() {
        await withHarness(async ({ store }) => {
          const svcKey = LockKey.service("export");
          const c1Key = LockKey.client(ClientId.of("acme"), "export");
          const c2Key = LockKey.client(ClientId.of("beta"), "export");

          const r1 = await store.tryAcquire(svcKey, 5000);
          const r2 = await store.tryAcquire(c1Key, 5000);
          const r3 = await store.tryAcquire(c2Key, 5000);
          assert.equal(r1.ok && r1.value.kind, "acquired");
          assert.equal(r2.ok && r2.value.kind, "acquired");
          assert.equal(r3.ok && r3.value.kind, "acquired");
        });
      },
    },
    {
      name: `${harness.name}: acquire with wait succeeds after release and times out when busy`,
      async run() {
        await withHarness(async ({ store }) => {
          const key = LockKey.service("wait-key");
          const held = await store.tryAcquire(key, 5000);
          assert.equal(held.ok && held.value.kind, "acquired");
          if (!held.ok || held.value.kind !== "acquired") return;

          const heldLease = held.value.lease;
          // Times out when wait runs out
          const timedOut = await store.acquire(key, 5000, 40);
          assert.equal(timedOut.ok && timedOut.value.kind, "busy");

          // Release after 30ms -> waiter acquires
          setTimeout(() => {
            void store.release(heldLease);
          }, 30);
          const waited = await store.acquire(key, 5000, 1000);
          assert.equal(waited.ok && waited.value.kind, "acquired");
          if (waited.ok && waited.value.kind === "acquired") {
            await store.release(waited.value.lease);
          }
        });
      },
    },
    {
      name: `${harness.name}: withLock keeps lease alive, detects loss, and releases on throw`,
      async run() {
        await withHarness(async ({ store, expireLease }) => {
          const key = LockKey.service("with-lock-key");

          // 1) Normal completion
          const res = await store.withLock(key, 150, 0, async (lease) => {
            assert.ok(lease.fencingToken >= 1n);
            await new Promise((r) => setTimeout(r, 120));
            return "done";
          });
          assert.equal(res.ok && res.value.kind, "completed");
          if (res.ok && res.value.kind === "completed") {
            assert.equal(res.value.value, "done");
          }

          // Lock was released after completion
          const checkFree = await store.tryAcquire(key, 5000);
          assert.equal(checkFree.ok && checkFree.value.kind, "acquired");
          if (checkFree.ok && checkFree.value.kind === "acquired") {
            await store.release(checkFree.value.lease);
          }

          // 2) Loss detected during action
          let sawAbort = false;
          const lostRes = await store.withLock(key, 120, 0, async (_lease, lostSignal) => {
            await expireLease(key);
            await new Promise<void>((resolve) => {
              if (lostSignal.aborted) {
                sawAbort = true;
                resolve();
                return;
              }
              lostSignal.addEventListener(
                "abort",
                () => {
                  sawAbort = true;
                  resolve();
                },
                { once: true },
              );
              setTimeout(resolve, 400);
            });
            return "partial";
          });
          assert.equal(sawAbort, true);
          assert.equal(lostRes.ok && lostRes.value.kind, "lost");

          // 3) Release after action throws
          await assert.rejects(
            () =>
              store.withLock(key, 5000, 0, async () => {
                throw new Error("boom");
              }),
            /boom/,
          );
          const afterThrow = await store.tryAcquire(key, 5000);
          assert.equal(afterThrow.ok && afterThrow.value.kind, "acquired");
          if (afterThrow.ok && afterThrow.value.kind === "acquired") {
            await store.release(afterThrow.value.lease);
          }
        });
      },
    },
    {
      name: `${harness.name}: argument range checks reject out-of-range lease or maxWait`,
      async run() {
        await withHarness(async ({ store }) => {
          const key = LockKey.service("args");
          await assert.rejects(() => store.tryAcquire(key, 50));
          await assert.rejects(() => store.tryAcquire(key, 24 * 60 * 60 * 1000 + 1));
          await assert.rejects(() => store.acquire(key, 5000, -1));
        });
      },
    },
  ];
}
