import assert from "node:assert/strict";
import { ClientId, LockKey } from "@seroni/core";
import type { Lease, LockStore } from "./lock-store.ts";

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
  // a held lease is given back: a store that cannot is broken too
  const release = async (store: LockStore, lease: Lease): Promise<void> => {
    const released = await store.release(lease);
    assert.equal(released.ok && released.value.kind, "released", `release of ${lease.key.stored}`);
  };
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
            await release(store, waited.value.lease);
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
            await release(store, checkFree.value.lease);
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

          // The action's own error is not hidden by the loss; its cancellation is the loss.
          const loseThen = (e: (signal: AbortSignal) => unknown) =>
            store.withLock(key, 120, 0, async (_lease, lostSignal) => {
              await expireLease(key);
              await new Promise<void>((resolve) => {
                lostSignal.addEventListener("abort", () => resolve(), { once: true });
              });
              throw e(lostSignal);
            });
          await assert.rejects(() => loseThen(() => new Error("after the loss")), /after the loss/);
          const cancelled = await loseThen((s) => s.reason);
          assert.equal(cancelled.ok && cancelled.value.kind, "lost");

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
            await release(store, afterThrow.value.lease);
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
    {
      name: `${harness.name}: funnel admits slots holders and then reports busy`,
      async run() {
        await withHarness(async ({ store }) => {
          const key = LockKey.service("funnel-fill");
          const seen = new Set<string>();
          for (let i = 0; i < 3; i++) {
            const acq = await store.tryAcquireFunnel(key, 3, 5000);
            assert.equal(acq.ok && acq.value.kind, "acquired");
            if (acq.ok && acq.value.kind === "acquired") {
              seen.add(acq.value.lease.key.stored);
            }
          }
          assert.equal(seen.size, 3);
          const fourth = await store.tryAcquireFunnel(key, 3, 5000);
          assert.equal(fourth.ok && fourth.value.kind, "busy");
        });
      },
    },
    {
      name: `${harness.name}: funnel slot freed by release is taken by a waiter and times out when full`,
      async run() {
        await withHarness(async ({ store }) => {
          const key = LockKey.service("funnel-wait");
          const first = await store.tryAcquireFunnel(key, 2, 5000);
          const second = await store.tryAcquireFunnel(key, 2, 5000);
          assert.equal(first.ok && first.value.kind, "acquired");
          assert.equal(second.ok && second.value.kind, "acquired");
          if (!first.ok || first.value.kind !== "acquired") return;
          if (!second.ok || second.value.kind !== "acquired") return;

          const leaseA = first.value.lease;
          const leaseB = second.value.lease;

          // Times out when all slots stay held
          const timedOut = await store.acquireFunnel(key, 2, 5000, 45);
          assert.equal(timedOut.ok && timedOut.value.kind, "busy");

          // Release one slot after 30ms -> waiter acquires that exact slot
          setTimeout(() => {
            void store.release(leaseA);
          }, 30);
          const waited = await store.acquireFunnel(key, 2, 5000, 2000);
          assert.equal(waited.ok && waited.value.kind, "acquired");
          if (waited.ok && waited.value.kind === "acquired") {
            assert.equal(waited.value.lease.key.stored, leaseA.key.stored);
            await release(store, waited.value.lease);
          }
          await release(store, leaseB);
        });
      },
    },
    {
      name: `${harness.name}: funnel never exceeds slots concurrent holders`,
      async run() {
        await withHarness(async ({ store }) => {
          const key = LockKey.service("funnel-race");
          const slots = 3;
          const workers = 12;
          let inside = 0;
          let peak = 0;
          let ran = 0;

          await Promise.all(
            Array.from({ length: workers }, async () => {
              const res = await store.withFunnel(key, slots, 5000, 10_000, async () => {
                inside++;
                if (inside > peak) peak = inside;
                await new Promise((r) => setTimeout(r, 25));
                inside--;
                ran++;
                return "ok";
              });
              assert.equal(res.ok && res.value.kind, "completed");
            }),
          );

          assert.equal(ran, workers);
          assert.ok(peak <= slots, `peak concurrency ${peak} exceeded ${slots}`);
          assert.ok(peak >= 2, `expected concurrent holders >= 2, got ${peak}`);
        });
      },
    },
    {
      name: `${harness.name}: funnel slot keys carry scope and suffix and work with ordinary lock operations`,
      async run() {
        await withHarness(async ({ store }) => {
          const svc = LockKey.service("funnel-keys");
          const clientA = LockKey.client(ClientId.of("client-a"), "funnel-keys");
          const clientB = LockKey.client(ClientId.of("client-b"), "funnel-keys");

          const s = await store.tryAcquireFunnel(svc, 1, 5000);
          const ca = await store.tryAcquireFunnel(clientA, 1, 5000);
          const cb = await store.tryAcquireFunnel(clientB, 1, 5000);

          assert.equal(s.ok && s.value.kind, "acquired");
          assert.equal(ca.ok && ca.value.kind, "acquired");
          assert.equal(cb.ok && cb.value.kind, "acquired");
          if (!s.ok || s.value.kind !== "acquired") return;
          if (!ca.ok || ca.value.kind !== "acquired") return;
          if (!cb.ok || cb.value.kind !== "acquired") return;

          assert.equal(s.value.lease.key.stored, "svc:funnel-keys:slot:0");
          assert.equal(ca.value.lease.key.stored, "client:client-a:funnel-keys:slot:0");
          assert.equal(ca.value.lease.key.scope, "client");
          assert.equal(ca.value.lease.key.clientId, ClientId.of("client-a"));
          assert.equal(cb.value.lease.key.stored, "client:client-b:funnel-keys:slot:0");

          // Slot lease is an ordinary lock of that name
          const busy = await store.tryAcquire(s.value.lease.key, 5000);
          assert.equal(busy.ok && busy.value.kind, "busy");

          const ref = await store.refresh(s.value.lease, 5000);
          assert.equal(ref.ok && ref.value.kind, "refreshed");

          const rel = await store.release(s.value.lease);
          assert.equal(rel.ok && rel.value.kind, "released");

          const free = await store.tryAcquire(s.value.lease.key, 5000);
          assert.equal(free.ok && free.value.kind, "acquired");
          if (free.ok && free.value.kind === "acquired") {
            await release(store, free.value.lease);
          }
          await release(store, ca.value.lease);
          await release(store, cb.value.lease);
        });
      },
    },
    {
      name: `${harness.name}: withFunnel refreshes, detects loss, releases on throw, and reports not-acquired`,
      async run() {
        await withHarness(async ({ store, expireLease }) => {
          const key = LockKey.service("funnel-with");

          // 1) Refreshes beyond lease length and releases afterwards
          let busyDuring = false;
          const res = await store.withFunnel(key, 1, 900, 0, async (lease) => {
            assert.ok(lease.fencingToken >= 1n);
            await new Promise((r) => setTimeout(r, 1300));
            const check = await store.tryAcquireFunnel(key, 1, 5000);
            busyDuring = check.ok && check.value.kind === "busy";
            return "done";
          });
          assert.equal(res.ok && res.value.kind, "completed");
          if (res.ok && res.value.kind === "completed") {
            assert.equal(res.value.value, "done");
          }
          assert.equal(busyDuring, true);

          // 2) NotAcquired when full (action does not run)
          const held = await store.tryAcquireFunnel(key, 1, 5000);
          assert.equal(held.ok && held.value.kind, "acquired");
          if (!held.ok || held.value.kind !== "acquired") return;
          let ran = false;
          const fullRes = await store.withFunnel(key, 1, 5000, 0, async () => {
            ran = true;
            return 1;
          });
          assert.equal(fullRes.ok && fullRes.value.kind, "not-acquired");
          assert.equal(ran, false);
          await release(store, held.value.lease);

          // 3) Loss detected during action
          let sawAbort = false;
          const lostRes = await store.withFunnel(key, 1, 120, 0, async (lease, lostSignal) => {
            await expireLease(lease.key);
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

          // 4) Release after action throws
          await assert.rejects(
            () =>
              store.withFunnel(key, 1, 5000, 0, async () => {
                throw new Error("funnel-boom");
              }),
            /funnel-boom/,
          );
          const afterThrow = await store.tryAcquireFunnel(key, 1, 5000);
          assert.equal(afterThrow.ok && afterThrow.value.kind, "acquired");
          if (afterThrow.ok && afterThrow.value.kind === "acquired") {
            await release(store, afterThrow.value.lease);
          }
        });
      },
    },
    {
      name: `${harness.name}: funnel argument limits reject invalid slots, lease, maxWait, and over-length slot keys`,
      async run() {
        await withHarness(async ({ store }) => {
          const key = LockKey.service("funnel-args");
          for (const badSlots of [0, -1, 101, 1.5, Number.NaN]) {
            await assert.rejects(() => store.tryAcquireFunnel(key, badSlots, 1000));
            await assert.rejects(() => store.acquireFunnel(key, badSlots, 1000, 0));
            await assert.rejects(() =>
              store.withFunnel(key, badSlots, 1000, 0, async () => "x"),
            );
          }
          await assert.rejects(() => store.tryAcquireFunnel(key, 1, 99));
          await assert.rejects(() => store.tryAcquireFunnel(key, 1, 24 * 60 * 60 * 1000 + 1));
          await assert.rejects(() => store.acquireFunnel(key, 1, 1000, -1));
          await assert.rejects(() =>
            store.acquireFunnel(key, 1, 1000, 24 * 60 * 60 * 1000 + 1),
          );

          // ":slot:0" is 7 characters: a 193-char name fits (200), 194 does not
          const fits1 = await store.tryAcquireFunnel(LockKey.service("a".repeat(193)), 1, 1000);
          assert.equal(fits1.ok && fits1.value.kind, "acquired");
          await assert.rejects(() =>
            store.tryAcquireFunnel(LockKey.service("a".repeat(194)), 1, 1000),
          );

          // With 11 slots the longest suffix is ":slot:10" (8 chars): 192 fits, 193 does not
          const fits11 = await store.tryAcquireFunnel(LockKey.service("b".repeat(192)), 11, 1000);
          assert.equal(fits11.ok && fits11.value.kind, "acquired");
          await assert.rejects(() =>
            store.tryAcquireFunnel(LockKey.service("b".repeat(193)), 11, 1000),
          );
        });
      },
    },
  ];
}
