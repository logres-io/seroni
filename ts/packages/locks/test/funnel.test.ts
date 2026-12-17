import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ClientId, LockKey, err, ok } from "@seroni/core";
import {
  Funnel,
  LockStore,
  MAX_FUNNEL_SLOTS,
  MIN_FUNNEL_SLOTS,
  SLOT_SUFFIX,
  funnelSlotKey,
  memoryLockStore,
  type LockDriver,
} from "@seroni/locks";
import { FakeClock } from "@seroni/testing";

describe("@seroni/locks funnelSlotKey and constants", () => {
  it("exports contract constants", () => {
    assert.equal(MIN_FUNNEL_SLOTS, 1);
    assert.equal(MAX_FUNNEL_SLOTS, 100);
    assert.equal(SLOT_SUFFIX, ":slot:");
  });

  it("derives service and client slot keys preserving scope", () => {
    const svc = LockKey.service("nightly-export");
    const svcSlot = funnelSlotKey(svc, 7);
    assert.equal(svcSlot.scope, "service");
    assert.equal(svcSlot.name, "nightly-export:slot:7");
    assert.equal(svcSlot.stored, "svc:nightly-export:slot:7");

    const clientId = ClientId.of("acme");
    const cl = LockKey.client(clientId, "invoice-run");
    const clSlot = funnelSlotKey(cl, 0);
    assert.equal(clSlot.scope, "client");
    assert.equal(clSlot.clientId, clientId);
    assert.equal(clSlot.name, "invoice-run:slot:0");
    assert.equal(clSlot.stored, "client:acme:invoice-run:slot:0");
  });

  it("enforces the 200-character limit and non-negative integer slot indices", () => {
    const fits = funnelSlotKey(LockKey.service("x".repeat(193)), 0);
    assert.equal(fits.name.length, 200);

    assert.throws(() => funnelSlotKey(LockKey.service("x".repeat(194)), 0));
    const fits99 = funnelSlotKey(LockKey.service("x".repeat(192)), 99);
    assert.equal(fits99.name.length, 200);
    assert.throws(() => funnelSlotKey(LockKey.service("x".repeat(193)), 99));

    const k = LockKey.service("valid");
    assert.throws(() => funnelSlotKey(k, -1));
    assert.throws(() => funnelSlotKey(k, 1.5));
    assert.throws(() => funnelSlotKey(k, Number.NaN));
    assert.throws(() => funnelSlotKey(k, Number.POSITIVE_INFINITY));
  });
});

describe("@seroni/locks funnel behavior", () => {
  it("random starting slot spreads acquisitions across slots", async () => {
    const { store } = memoryLockStore();
    const key = LockKey.service("spread");
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const acq = await store.tryAcquireFunnel(key, 10, 1000);
      assert.equal(acq.ok && acq.value.kind, "acquired");
      if (acq.ok && acq.value.kind === "acquired") {
        seen.add(acq.value.lease.key.name);
        const rel = await store.release(acq.value.lease);
        assert.equal(rel.ok && rel.value.kind, "released");
      }
    }
    assert.ok(seen.size >= 5, `expected >= 5 distinct slots across 200 tries, saw ${seen.size}`);
  });

  it("supports the maximum 100 slots boundary", async () => {
    const { store } = memoryLockStore();
    const key = LockKey.service("max-slots");
    const slots = new Set<string>();
    for (let i = 0; i < MAX_FUNNEL_SLOTS; i++) {
      const acq = await store.tryAcquireFunnel(key, MAX_FUNNEL_SLOTS, 5000);
      assert.equal(acq.ok && acq.value.kind, "acquired");
      if (acq.ok && acq.value.kind === "acquired") {
        slots.add(acq.value.lease.key.stored);
      }
    }
    assert.equal(slots.size, MAX_FUNNEL_SLOTS);
    const overflow = await store.tryAcquireFunnel(key, MAX_FUNNEL_SLOTS, 5000);
    assert.equal(overflow.ok && overflow.value.kind, "busy");
  });

  it("stops trying remaining slots immediately when the store fails", async () => {
    let calls = 0;
    const failingOnThird: LockDriver = {
      id: Symbol("failing-on-third"),
      async tryAcquire() {
        calls++;
        if (calls === 3) {
          return err({ kind: "unavailable", message: "store unreachable" });
        }
        return ok({ acquired: false as const });
      },
      async refresh() {
        return err({ kind: "unavailable", message: "store unreachable" });
      },
      async release() {
        return err({ kind: "unavailable", message: "store unreachable" });
      },
    };

    const store = new LockStore(failingOnThird);
    const key = LockKey.service("fail-fast");

    const res = await store.tryAcquireFunnel(key, 10, 1000);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.error.kind, "unavailable");
      assert.equal(res.error.message, "store unreachable");
    }
    assert.equal(calls, 3, "must not probe remaining slots after a store failure");

    // acquireFunnel and withFunnel propagate the same Result error
    calls = 0;
    const acqRes = await store.acquireFunnel(key, 10, 1000, 500);
    assert.equal(acqRes.ok, false);
    assert.equal(calls, 3);

    calls = 0;
    let actionRan = false;
    const withRes = await store.withFunnel(key, 10, 1000, 500, async () => {
      actionRan = true;
      return "nope";
    });
    assert.equal(withRes.ok, false);
    assert.equal(actionRan, false);
    assert.equal(calls, 3);
  });

  it("honors AbortSignal before and during acquireFunnel / withFunnel wait", async () => {
    const { store } = memoryLockStore();
    const key = LockKey.service("abort-funnel");
    const held = await store.tryAcquireFunnel(key, 1, 5000);
    assert.equal(held.ok && held.value.kind, "acquired");

    // Pre-aborted signal returns busy / not-acquired immediately
    const preAborted = new AbortController();
    preAborted.abort();
    const res1 = await store.acquireFunnel(key, 1, 5000, 5000, preAborted.signal);
    assert.equal(res1.ok && res1.value.kind, "busy");

    let ran = false;
    const res2 = await store.withFunnel(
      key,
      1,
      5000,
      5000,
      async () => {
        ran = true;
        return 1;
      },
      preAborted.signal,
    );
    assert.equal(res2.ok && res2.value.kind, "not-acquired");
    assert.equal(ran, false);

    // Abort mid-wait stops promptly instead of waiting 5s
    const midAbort = new AbortController();
    setTimeout(() => midAbort.abort(), 35);
    const started = performance.now();
    const res3 = await store.acquireFunnel(key, 1, 5000, 5000, midAbort.signal);
    const elapsed = performance.now() - started;
    assert.equal(res3.ok && res3.value.kind, "busy");
    assert.ok(elapsed < 1000, `expected prompt abort, waited ${elapsed}ms`);
  });

  it("frees expired slots immediately when the clock advances", async () => {
    const clock = new FakeClock();
    const { store } = memoryLockStore(clock);
    const key = LockKey.service("clock-expiry");

    const a = await store.tryAcquireFunnel(key, 2, 500);
    const b = await store.tryAcquireFunnel(key, 2, 1000);
    assert.equal(a.ok && a.value.kind, "acquired");
    assert.equal(b.ok && b.value.kind, "acquired");
    if (!a.ok || a.value.kind !== "acquired") return;
    if (!b.ok || b.value.kind !== "acquired") return;

    const full = await store.tryAcquireFunnel(key, 2, 500);
    assert.equal(full.ok && full.value.kind, "busy");

    // Advance past slot a's lease (500ms) while slot b (1000ms) is still valid
    clock.advanceMs(600);
    const next = await store.tryAcquireFunnel(key, 2, 500);
    assert.equal(next.ok && next.value.kind, "acquired");
    if (next.ok && next.value.kind === "acquired") {
      assert.equal(next.value.lease.key.stored, a.value.lease.key.stored);
      assert.ok(next.value.lease.fencingToken > a.value.lease.fencingToken);
    }

    // Slot b is still held so funnel is full again
    const fullAgain = await store.tryAcquireFunnel(key, 2, 500);
    assert.equal(fullAgain.ok && fullAgain.value.kind, "busy");
  });

  it("releases a slot on error so a waiting acquirer succeeds", async () => {
    const { store } = memoryLockStore();
    const key = LockKey.service("release-on-err");

    let releaseHolder!: () => void;
    const holderReady = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });
    let holderEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      holderEntered = resolve;
    });

    const failingHolder = store.withFunnel(key, 1, 5000, 0, async () => {
      holderEntered();
      await holderReady;
      throw new Error("worker failed");
    });

    await entered;

    const waiterPromise = store.withFunnel(key, 1, 5000, 2000, async () => "waiter-won");
    setTimeout(() => releaseHolder(), 30);

    await assert.rejects(() => failingHolder, /worker failed/);
    const waiterResult = await waiterPromise;
    assert.equal(waiterResult.ok && waiterResult.value.kind, "completed");
    if (waiterResult.ok && waiterResult.value.kind === "completed") {
      assert.equal(waiterResult.value.value, "waiter-won");
    }
  });

  it("isolates service scope and distinct client scopes with identical names", async () => {
    const { store } = memoryLockStore();
    const svc = LockKey.service("partner-api");
    const c1 = LockKey.client(ClientId.of("tenant-1"), "partner-api");
    const c2 = LockKey.client(ClientId.of("tenant-2"), "partner-api");

    const fSvc = store.funnel(svc, 1);
    const fC1 = store.funnel(c1, 1);
    const fC2 = store.funnel(c2, 1);

    const rSvc = await fSvc.tryAcquire(5000);
    const rC1 = await fC1.tryAcquire(5000);
    const rC2 = await fC2.tryAcquire(5000);
    assert.equal(rSvc.ok && rSvc.value.kind, "acquired");
    assert.equal(rC1.ok && rC1.value.kind, "acquired");
    assert.equal(rC2.ok && rC2.value.kind, "acquired");

    // Each scope is independently full
    const svcBusy = await fSvc.tryAcquire(5000);
    const c1Busy = await fC1.tryAcquire(5000);
    const c2Busy = await fC2.tryAcquire(5000);
    assert.equal(svcBusy.ok && svcBusy.value.kind, "busy");
    assert.equal(c1Busy.ok && c1Busy.value.kind, "busy");
    assert.equal(c2Busy.ok && c2Busy.value.kind, "busy");

    // Releasing tenant-1 frees only tenant-1
    if (rC1.ok && rC1.value.kind === "acquired") {
      await fC1.release(rC1.value.lease);
    }
    const c1Free = await fC1.tryAcquire(5000);
    const svcStillBusy = await fSvc.tryAcquire(5000);
    const c2StillBusy = await fC2.tryAcquire(5000);
    assert.equal(c1Free.ok && c1Free.value.kind, "acquired");
    assert.equal(svcStillBusy.ok && svcStillBusy.value.kind, "busy");
    assert.equal(c2StillBusy.ok && c2StillBusy.value.kind, "busy");
  });
});

describe("@seroni/locks Funnel wrapper class", () => {
  it("validates arguments on construction and slotKey bounds", () => {
    const { store } = memoryLockStore();
    const key = LockKey.service("export-jobs");

    assert.throws(() => new Funnel(store, key, 0));
    assert.throws(() => new Funnel(store, key, 101));
    assert.throws(() => new Funnel(store, key, 2.5));
    assert.throws(() => new Funnel(store, LockKey.service("a".repeat(194)), 1));

    const funnel = store.funnel(key, 3);
    assert.equal(funnel.key, key);
    assert.equal(funnel.slots, 3);
    assert.equal(funnel.slotKey(0).stored, "svc:export-jobs:slot:0");
    assert.equal(funnel.slotKey(2).stored, "svc:export-jobs:slot:2");
    assert.throws(() => funnel.slotKey(-1));
    assert.throws(() => funnel.slotKey(3));
    assert.throws(() => funnel.slotKey(1.1));
  });

  it("supports tryAcquire, refresh, release, acquire, and withSlot", async () => {
    const { store } = memoryLockStore();
    const funnel = store.funnel(LockKey.service("wrapper-ops"), 2);

    const a = await funnel.tryAcquire(5000);
    assert.equal(a.ok && a.value.kind, "acquired");
    if (!a.ok || a.value.kind !== "acquired") return;
    const leaseA = a.value.lease;

    const refreshed = await funnel.refresh(leaseA, 5000);
    assert.equal(refreshed.ok && refreshed.value.kind, "refreshed");

    const b = await funnel.acquire(5000, 0);
    assert.equal(b.ok && b.value.kind, "acquired");
    if (!b.ok || b.value.kind !== "acquired") return;

    const busy = await funnel.tryAcquire(5000);
    assert.equal(busy.ok && busy.value.kind, "busy");

    const relA = await funnel.release(leaseA);
    assert.equal(relA.ok && relA.value.kind, "released");

    const slotRes = await funnel.withSlot(5000, 0, async (lease) => {
      assert.equal(lease.key.stored, leaseA.key.stored);
      return 42;
    });
    assert.equal(slotRes.ok && slotRes.value.kind, "completed");
    if (slotRes.ok && slotRes.value.kind === "completed") {
      assert.equal(slotRes.value.value, 42);
    }

    await funnel.release(b.value.lease);
  });
});
