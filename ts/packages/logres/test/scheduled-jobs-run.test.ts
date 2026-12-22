import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Ids, LockKey, PrincipalId, err, ok, systemClock } from "@seroni/core";
import { memoryLockStore, type LockStore } from "@seroni/locks";
import { JobResults, Receivers, computeSignatureHex, type ScheduledJobHandler } from "../src/index.ts";

// How a scheduled job's run ends and how long its overlap lock is held (flowcatalyst contract section 4,
// "Run"): on the real clock, for the lock's lease and the job's timeout are timers.

const SECRET = "whsec-test-only";
const LOCK = LockKey.service("scheduled-job:nightly");
const STOPPING = { status: "FAILURE", result: { error: "interrupted: the application is stopping" } };

function gate(): { readonly passed: Promise<void>; open(): void } {
  let open: () => void = () => undefined;
  const passed = new Promise<void>((r) => (open = r));
  return { passed, open: () => open() };
}

const aborted = (signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });

interface RigOptions {
  readonly store?: LockStore;
  readonly timeoutMs?: number;
  readonly leaseMs?: number;
}

function rig(handler: ScheduledJobHandler, opts: RigOptions = {}) {
  const clock = systemClock();
  const reports: unknown[] = [];
  const waiting: { n: number; resolve(): void }[] = [];
  const store = opts.store ?? memoryLockStore().store;
  const receivers = new Receivers({
    application: "orders",
    gate: { signingSecret: SECRET, requireSignature: true, clock },
    servicePrincipal: { id: PrincipalId.of("prn_orders"), kind: "service", permissions: [] },
    clock,
    ids: new Ids(clock),
    lockStore: store,
    jobTimeoutMs: opts.timeoutMs ?? 60_000,
    jobLockLeaseMs: opts.leaseMs ?? 60_000,
    completionReporter: {
      async complete(_id, payload) {
        reports.push(payload);
        for (const w of waiting) if (reports.length >= w.n) w.resolve();
        return ok(undefined);
      },
    },
  });
  receivers.onScheduledJob("nightly", handler);
  return {
    receivers,
    reports,
    store,
    reported: (n: number) => new Promise<void>((resolve) => (reports.length >= n ? resolve() : waiting.push({ n, resolve }))),
    fire(over: Record<string, unknown> = {}) {
      const raw = new TextEncoder().encode(
        JSON.stringify({
          jobId: "job_1", jobCode: "nightly", instanceId: "ins_1", firedAt: "2026-12-22T08:00:00Z", triggerKind: "CRON",
          tracksCompletion: true, concurrent: false, ...over,
        }),
      );
      const ts = new Date().toISOString();
      return receivers.handleScheduledJob([["X-Logres-Signature", computeSignatureHex(SECRET, ts, raw)], ["X-Logres-Timestamp", ts]], raw);
    },
  };
}

describe("a scheduled job's run", () => {
  it("reports a timeout at once and holds the lock until the handler has returned", { timeout: 10_000 }, async () => {
    const release = gate();
    let runs = 0;
    const r = rig(async () => {
      runs++;
      await release.passed;
      return JobResults.success();
    }, { timeoutMs: 30 });
    await r.fire();
    await r.reported(1);
    assert.deepEqual(r.reports, [{ status: "FAILURE", result: { error: "timed out after 30ms" } }]);

    await r.fire({ instanceId: "ins_2" });
    await r.reported(2);
    assert.deepEqual(r.reports[1], { status: "FAILURE", result: { skipped: true, reason: "lock-held" } });
    assert.equal(runs, 1, "the second firing ran beside the first");

    release.open();
    await r.receivers.drainBackground();
    assert.equal(r.reports.length, 2, "one report for each firing");
    const free = await r.store.tryAcquire(LOCK, 1_000);
    assert.equal(free.ok && free.value.kind, "acquired");
  });

  it("goes on after one refresh of its lock that failed", { timeout: 10_000 }, async () => {
    const { store } = memoryLockStore();
    const refresh = store.refresh.bind(store);
    const second = gate();
    let refreshes = 0;
    store.refresh = (lease, ms) => {
      if (++refreshes === 1) return Promise.resolve(err({ kind: "unavailable", message: "blip" }));
      second.open();
      return refresh(lease, ms);
    };
    const r = rig(async (_c, _f, signal) => {
      await Promise.race([second.passed, aborted(signal)]);
      return JobResults.success();
    }, { store, leaseMs: 900 });
    await r.fire();
    await r.receivers.drainBackground();
    assert.deepEqual(r.reports, [{ status: "SUCCESS" }]);
  });

  it("retries a completion report that threw, as one that was refused", async () => {
    let calls = 0;
    const clock = systemClock();
    const receivers = new Receivers({
      application: "orders",
      gate: { signingSecret: SECRET, requireSignature: false, clock },
      servicePrincipal: { id: PrincipalId.of("prn_orders"), kind: "service", permissions: [] },
      completionRetryDelayMs: 1,
      completionReporter: {
        async complete() {
          if (++calls === 1) throw new Error("socket closed");
          return ok(undefined);
        },
      },
    });
    receivers.onScheduledJob("nightly", () => JobResults.success());
    const raw = new TextEncoder().encode(
      JSON.stringify({ jobId: "j", jobCode: "nightly", instanceId: "i", firedAt: "2026-12-22T08:00:00Z", triggerKind: "CRON", tracksCompletion: true, concurrent: true }),
    );
    assert.equal((await receivers.handleScheduledJob([], raw)).status, 202);
    await receivers.drainBackground();
    assert.equal(calls, 2);
  });
});

describe("stopping the receivers", () => {
  for (const concurrent of [false, true]) {
    it(`interrupts a running job (concurrent ${concurrent}) and waits for its handler`, { timeout: 10_000 }, async () => {
      const started = gate();
      let returned = false;
      const r = rig(async (_c, _f, signal) => {
        started.open();
        await aborted(signal);
        returned = true;
        return JobResults.success();
      });
      await r.fire({ concurrent });
      await started.passed;
      await r.receivers.stop();
      assert.equal(returned, true);
      assert.deepEqual(r.reports, [STOPPING]);
      assert.equal((await r.fire()).status, 503);
    });
  }

  it("does not start a handler whose lock came after the stop", { timeout: 10_000 }, async () => {
    const { store } = memoryLockStore();
    const asked = gate();
    const answer = gate();
    const tryAcquire = store.tryAcquire.bind(store);
    store.tryAcquire = async (key, ms) => {
      asked.open();
      await answer.passed;
      return tryAcquire(key, ms);
    };
    let runs = 0;
    const r = rig(() => (runs++, JobResults.success()), { store });
    await r.fire();
    await asked.passed;
    const stopped = r.receivers.stop();
    answer.open();
    await stopped;
    assert.equal(runs, 0);
    assert.deepEqual(r.reports, [STOPPING]);
  });
});
