import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { err, ok, type Context } from "@seroni/core";
import { acquireTestPostgres } from "@seroni/testing";
import { andStep, businessRuleError, emit } from "@seroni/usecase";
import { Codes, defineKind, defineToken, fatal, retryAfter, type Workflows } from "../src/index.ts";
import { approval, expenseBuilder, expenseKind, newBehavior, type Behavior } from "./expense.ts";
import { HOUR, buildRig, makeCtx, type Rig } from "./rig.ts";

let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
const rigs: Rig[] = [];

before(async () => {
  pg = await acquireTestPostgres();
});
// Each rig holds its own pool: closing them only at the end runs the server out of connections.
afterEach(async () => {
  for (const r of rigs.splice(0).reverse()) await r.close();
});
after(() => {
  pg.release();
});

async function rigWith(b: Behavior, opts: Parameters<typeof buildRig>[1] = {}): Promise<Rig> {
  const res = await buildRig(pg.baseUrl, {
    ...opts,
    register: (w: Workflows) => {
      const r = w.register(expenseBuilder(b));
      assert.ok(r.ok, JSON.stringify(r));
    },
  });
  assert.ok(res.ok, JSON.stringify(res));
  rigs.push(res.value);
  return res.value;
}

async function startExpense(rig: Rig, ctx: Context, id: string, opts: Parameters<Workflows["start"]>[3] = {}): Promise<string> {
  let runId = "";
  const res = await rig.runPlan(ctx, (_cx, ev) => {
    const s = rig.workflows.start(ctx, expenseKind, { id, amount: 50 }, opts);
    if (!s.ok) return s;
    runId = s.value.id;
    return ok(s.value.addTo(emit(ev)));
  });
  assert.ok(res.ok, JSON.stringify(res));
  return runId;
}

async function signal(rig: Rig, ctx: Context, id: string, d: { approved: boolean; by: string }) {
  return rig.runPlan(ctx, (_cx, ev) => {
    const r = rig.workflows.resume(ctx, approval.for(id), d);
    if (!r.ok) return r;
    return ok(r.value.addTo(emit(ev)));
  });
}

async function stateOf(rig: Rig, ctx: Context, id: string): Promise<string> {
  const v = await rig.workflows.view(ctx, id);
  assert.ok(v.ok && v.value, JSON.stringify(v));
  return `${v.value.state}/${v.value.currentState}`;
}

async function runAll(rig: Rig): Promise<number> {
  const r = await rig.platform.run();
  assert.ok(r.ok, JSON.stringify(r));
  return r.value;
}

const A = makeCtx("clt_acme");

describe("full run", () => {
  it("starts in a use case, sleeps, waits for a signal, pays and completes with an end event", async () => {
    const b = newBehavior();
    const rig = await rigWith(b);
    const id = await startExpense(rig, A, "e1");
    assert.equal(await stateOf(rig, A, id), "QUEUED/notify-manager");
    assert.equal(await rig.count("SELECT count(*)::int AS n FROM test_notes"), 0);
    const jobs = await rig.platform.jobs();
    assert.equal(jobs.length, 2);
    const wake = jobs.find((j) => !j.deadline);
    assert.equal(wake?.code, "orders:workflow:approve-expense");
    assert.equal(wake?.idempotencyKey, `${id}:w:1`);
    assert.equal(wake?.messageGroup, undefined);
    const dl = jobs.find((j) => j.deadline);
    assert.equal(dl?.scheduledFor, rig.clock.now() + 7 * 24 * HOUR, "the 30-day deadline is hopped by workflow.max-sleep-hop (7d)");

    await runAll(rig);
    assert.equal(await stateOf(rig, A, id), "SLEEPING/await-approval");
    assert.equal(await rig.count("SELECT count(*)::int AS n FROM test_notes"), 1);
    rig.clock.advanceMs(HOUR);
    await runAll(rig);
    assert.equal(await stateOf(rig, A, id), "WAITING/await-approval");
    const v = await rig.workflows.view(A, id);
    assert.ok(v.ok && v.value);
    assert.equal(v.value.activeWaits?.length, 1);
    assert.equal(v.value.activeWaits?.[0]?.token, "approval:e1");
    assert.equal(v.value.attributes?.["phase"], "notified");

    const sig = await signal(rig, A, "e1", { approved: true, by: "boss" });
    assert.ok(sig.ok, JSON.stringify(sig));
    await runAll(rig);
    assert.equal(await stateOf(rig, A, id), "COMPLETED/done");
    assert.equal(b.payCalls, 1);
    assert.equal(b.keys[0], `${id}:pay:${b.keys[0]?.split(":").pop()}`);

    const d = await rig.workflows.detail(A, id);
    assert.ok(d.ok && d.value);
    assert.deepEqual(
      d.value.transitions.map((t) => `${t.stateName}:${t.outcome}`),
      ["notify-manager:SLEEP", "await-approval:WAIT", "await-approval:RESUMED", "pay:GOTO", "done:COMPLETED"],
    );
    assert.ok(d.value.mermaid?.includes("class s_done visited"));

    const ended = await rig.rowsOf(
      "SELECT payload::text AS p, type FROM outbox_messages WHERE type = 'EVENT' AND payload::text LIKE '%workflow:run:ended%'",
    );
    assert.equal(ended.length, 1);
    const ev = JSON.parse(String(ended[0]?.["p"]));
    assert.ok(String(ev.type ?? ev.eventType ?? JSON.stringify(ev)).includes("orders:workflow:run:ended"));
    assert.equal(await rig.count("SELECT count(*)::int AS n FROM fw_workflow_waits"), 0);
    const m = rig.boot.metrics.snapshot().families.find((f) => f.name === "fw_workflow_finished_total");
    assert.equal(m?.series[0]?.kind === "counter" ? m.series[0].value : -1, 1);
  });

  it("takes the timeout path, loops through escalation and finishes rejected", async () => {
    const b = newBehavior();
    const rig = await rigWith(b);
    const id = await startExpense(rig, A, "e2");
    await runAll(rig);
    rig.clock.advanceMs(HOUR);
    await runAll(rig);
    assert.equal(await stateOf(rig, A, id), "WAITING/await-approval");
    rig.clock.advanceMs(25 * HOUR);
    await runAll(rig);
    assert.equal(await stateOf(rig, A, id), "WAITING/await-approval");
    rig.clock.advanceMs(25 * HOUR);
    await runAll(rig);
    assert.equal(await stateOf(rig, A, id), "COMPLETED/mark-rejected");
    const d = await rig.workflows.detail(A, id);
    assert.ok(d.ok && d.value);
    const outcomes = d.value.transitions.map((t) => `${t.stateName}:${t.outcome}`);
    assert.ok(outcomes.includes("await-approval:TIMED_OUT"), outcomes.join(","));
    assert.equal(b.payCalls, 0);
  });
});

describe("signals", () => {
  it("buffers a signal that arrives before the wait (claimed token) and consumes it on entering", async () => {
    const b = newBehavior();
    const rig = await rigWith(b);
    const id = await startExpense(rig, A, "e3", { claim: [approval.for("e3")] });
    const sig = await signal(rig, A, "e3", { approved: true, by: "early" });
    assert.ok(sig.ok, JSON.stringify(sig));
    await runAll(rig);
    rig.clock.advanceMs(HOUR);
    await runAll(rig);
    assert.equal(await stateOf(rig, A, id), "COMPLETED/done");
    assert.equal(b.payCalls, 1);
  });

  it("a second signal to a finished run is not delivered and a token is exclusive while active", async () => {
    const b = newBehavior();
    const rig = await rigWith(b);
    const id = await startExpense(rig, A, "e4");
    await runAll(rig);
    rig.clock.advanceMs(HOUR);
    await runAll(rig);
    const s1 = await signal(rig, A, "e4", { approved: false, by: "x" });
    assert.ok(s1.ok);
    const s2 = await signal(rig, A, "e4", { approved: true, by: "y" });
    assert.ok(s2.ok, JSON.stringify(s2));
    await runAll(rig);
    assert.equal(await stateOf(rig, A, id), "COMPLETED/mark-rejected");
    assert.equal(b.payCalls, 0);
    const strict = await rig.runPlan(A, (_cx, ev) => {
      const r = rig.workflows.resume(A, approval.for("e4"), { approved: true, by: "z" }, { requireActive: true });
      return r.ok ? ok(r.value.addTo(emit(ev))) : r;
    });
    assert.ok(!strict.ok);
    assert.equal(strict.error.code, "WORKFLOW_WAIT_NOT_FOUND");
  });
});

describe("at-least-once delivery", () => {
  it("a wake job delivered twice and a stale dispatch_seq change nothing", async () => {
    const b = newBehavior();
    const rig = await rigWith(b);
    const id = await startExpense(rig, A, "e5");
    const [job] = await rig.platform.jobs();
    assert.ok(job);
    const first = await rig.platform.deliver(job);
    assert.ok(first.ok, JSON.stringify(first));
    assert.equal(await stateOf(rig, A, id), "SLEEPING/await-approval");
    const t1 = await rig.count("SELECT count(*)::int AS n FROM fw_workflow_transitions");
    const second = await rig.platform.deliver(job);
    assert.ok(second.ok, JSON.stringify(second));
    assert.equal(await rig.count("SELECT count(*)::int AS n FROM fw_workflow_transitions"), t1);
    assert.equal(await stateOf(rig, A, id), "SLEEPING/await-approval");
    assert.equal(await rig.count("SELECT count(*)::int AS n FROM test_notes"), 1);
  });

  it("a wake job delivered late with an old dispatch_seq is acknowledged and changes nothing", async () => {
    const rig = await rigWith(newBehavior());
    const id = await startExpense(rig, A, "e5b");
    const old = (await rig.platform.jobs()).find((j) => !j.deadline);
    assert.ok(old);
    assert.equal(old.seq, 1);
    await rig.platform.deliver(old);
    assert.equal(await stateOf(rig, A, id), "SLEEPING/await-approval");
    rig.clock.advanceMs(2 * HOUR);
    const late = await rig.platform.deliver(old);
    assert.ok(late.ok, JSON.stringify(late));
    assert.equal(late.value.retryInMs ?? 0, 0);
    assert.equal(await stateOf(rig, A, id), "SLEEPING/await-approval", "the stale job must not wake the run");
    await runAll(rig);
    assert.equal(await stateOf(rig, A, id), "WAITING/await-approval");
  });

  it("two workers on one run at once: one runs, the other defers", async () => {
    const b = newBehavior();
    const rig = await rigWith(b);
    const id = await startExpense(rig, A, "e6");
    const [job] = await rig.platform.jobs();
    assert.ok(job);
    const results = await Promise.all([rig.platform.deliver(job), rig.platform.deliver(job), rig.platform.deliver(job)]);
    for (const r of results) assert.ok(r.ok, JSON.stringify(r));
    assert.equal(await rig.count("SELECT count(*)::int AS n FROM test_notes"), 1);
    assert.equal(await stateOf(rig, A, id), "SLEEPING/await-approval");
  });

  it("repairs a run whose wake job was lost", async () => {
    const b = newBehavior();
    const rig = await rigWith(b);
    const id = await startExpense(rig, A, "e7");
    await rig.platform.dropAllPending();
    assert.equal(await runAll(rig), 0);
    assert.equal(await stateOf(rig, A, id), "QUEUED/notify-manager");
    const early = await rig.workflows.repair();
    assert.equal(early.repaired, 0);
    rig.clock.advanceMs(3 * 60_000);
    const pass = await rig.workflows.repair();
    assert.deepEqual(pass.failures, []);
    assert.equal(pass.repaired, 1);
    assert.equal(await stateOf(rig, A, id), "SLEEPING/await-approval");
    const m = rig.boot.metrics.snapshot().families.find((f) => f.name === "fw_workflow_repaired_total");
    assert.equal(m?.series[0]?.kind === "counter" ? m.series[0].value : -1, 1);
  });
});

describe("external state", () => {
  async function toPay(rig: Rig, id: string, sigId: string): Promise<void> {
    await runAll(rig);
    rig.clock.advanceMs(HOUR);
    await runAll(rig);
    const s = await signal(rig, A, sigId, { approved: true, by: "b" });
    assert.ok(s.ok, JSON.stringify(s));
    void id;
  }

  it("retries with backoff and the same idempotency key, then succeeds", async () => {
    const b = newBehavior();
    let n = 0;
    b.pay = async (key) => {
      n++;
      if (n < 3) throw new Error("boom");
      return `ref-${key}`;
    };
    const rig = await rigWith(b);
    const id = await startExpense(rig, A, "x1");
    await toPay(rig, id, "x1");
    await runAll(rig);
    assert.equal(await stateOf(rig, A, id), "RETRYING/pay");
    rig.clock.advanceMs(10_000);
    await runAll(rig);
    assert.equal(await stateOf(rig, A, id), "RETRYING/pay");
    rig.clock.advanceMs(60_000);
    await runAll(rig);
    assert.equal(await stateOf(rig, A, id), "COMPLETED/done");
    assert.equal(b.payCalls, 3);
    assert.equal(new Set(b.keys).size, 1, b.keys.join(","));
    assert.deepEqual(b.attempts, [1, 2, 3]);
  });

  it("permanent failure goes to the compensation state with the last error", async () => {
    const b = newBehavior();
    b.pay = async () => {
      throw fatal("CARD_DECLINED", new Error("declined"));
    };
    const rig = await rigWith(b);
    const id = await startExpense(rig, A, "x2");
    await toPay(rig, id, "x2");
    await runAll(rig);
    assert.equal(await stateOf(rig, A, id), "COMPLETED/compensate");
    assert.equal(b.payCalls, 1);
    const v = await rig.workflows.view(A, id);
    assert.ok(v.ok && v.value);
    const p = await rig.workflows.payload(A, id);
    assert.ok(p.ok && p.value);
    assert.equal((p.value.output as { result: string }).result, "compensated:CARD_DECLINED:pay");
  });

  it("exhausted retries without compensation fail; RetryAfter overrides the backoff", async () => {
    const b = newBehavior();
    b.pay = async () => {
      throw retryAfter(5_000, new Error("later"));
    };
    const rig = await rigWith(b);
    const id = await startExpense(rig, A, "x3");
    await toPay(rig, id, "x3");
    await runAll(rig);
    assert.equal(await stateOf(rig, A, id), "RETRYING/pay");
    rig.clock.advanceMs(5_000);
    await runAll(rig);
    rig.clock.advanceMs(5_000);
    await runAll(rig);
    assert.equal(b.payCalls, 3);
    assert.equal(await stateOf(rig, A, id), "COMPLETED/compensate");
  });

  it("a crash between the external call and the commit repeats the call with the same key", async () => {
    const b = newBehavior();
    const rig = await rigWith(b);
    const id = await startExpense(rig, A, "x4");
    await toPay(rig, id, "x4");
    // Simulate a crash after the call: the call happens, the worker dies before it records the result.
    const crash = new AbortController();
    b.pay = async (key) => {
      crash.abort();
      return `ref-${key}`;
    };
    const [job] = (await rig.platform.jobs()).filter((j) => j.scheduledFor === undefined || j.scheduledFor <= rig.clock.now());
    assert.ok(job);
    await rig.platform.deliver(job, crash.signal).catch(() => undefined);
    const afterCrash = await stateOf(rig, A, id);
    b.pay = async (key) => `ref-${key}`;
    // The platform delivers the job again (nothing was acknowledged).
    await rig.platform.deliver(job);
    await runAll(rig);
    assert.equal(await stateOf(rig, A, id), "COMPLETED/done");
    assert.ok(b.payCalls >= 1);
    assert.equal(new Set(b.keys).size, 1, `${afterCrash} ${b.keys.join(",")}`);
  });
});

describe("cancel", () => {
  async function cancel(rig: Rig, ctx: Context, id: string) {
    return rig.runPlan(ctx, (_cx, ev) => {
      const c = rig.workflows.cancel(ctx, id, "no longer needed");
      return c.ok ? ok(c.value.addTo(emit(ev))) : c;
    });
  }

  it("cancels a run that is sleeping", async () => {
    const rig = await rigWith(newBehavior());
    const id = await startExpense(rig, A, "c1");
    await runAll(rig);
    assert.equal(await stateOf(rig, A, id), "SLEEPING/await-approval");
    const c = await cancel(rig, A, id);
    assert.ok(c.ok, JSON.stringify(c));
    await runAll(rig);
    assert.equal(await stateOf(rig, A, id), "CANCELLED/await-approval");
    assert.equal(await rig.count("SELECT count(*)::int AS n FROM fw_workflow_waits"), 0);
  });

  it("cancels a run that is waiting and frees its token", async () => {
    const rig = await rigWith(newBehavior());
    const id = await startExpense(rig, A, "c2");
    await runAll(rig);
    rig.clock.advanceMs(HOUR);
    await runAll(rig);
    assert.equal(await stateOf(rig, A, id), "WAITING/await-approval");
    const c = await cancel(rig, A, id);
    assert.ok(c.ok, JSON.stringify(c));
    await runAll(rig);
    assert.equal(await stateOf(rig, A, id), "CANCELLED/await-approval");
    assert.equal(await rig.count("SELECT count(*)::int AS n FROM fw_workflow_waits"), 0);
    const ended = await rig.count("SELECT count(*)::int AS n FROM outbox_messages WHERE payload::text LIKE '%workflow:run:ended%'");
    assert.equal(ended, 1);
  });
});

describe("start rules", () => {
  it("a starting use case that rolls back leaves no run and no job", async () => {
    const rig = await rigWith(newBehavior());
    const outboxBefore = await rig.count("SELECT count(*)::int AS n FROM outbox_messages");
    const res = await rig.runPlan(A, (_cx, ev) => {
      const s = rig.workflows.start(A, expenseKind, { id: "r1", amount: 1 }, { claim: ["approval:r1"], attrs: { a: "b" } });
      if (!s.ok) return s;
      const plan = andStep(s.value.addTo(emit(ev)), {
        client: A.client,
        write: async () => err(businessRuleError("LATER_STEP_REFUSED", "a later step refused")),
      });
      return ok(plan);
    });
    assert.ok(!res.ok);
    assert.equal(res.error.code, "LATER_STEP_REFUSED");
    for (const t of ["fw_workflow_runs", "fw_workflow_waits", "fw_workflow_attributes", "fw_workflow_unique_keys", "outbox_messages"]) {
      const want = t === "outbox_messages" ? outboxBefore : 0;
      assert.equal(await rig.count(`SELECT count(*)::int AS n FROM ${t}`), want, t);
    }
    assert.equal(await runAll(rig), 0);
  });

  it("a business refusal inside the transaction leaves nothing", async () => {
    const rig = await rigWith(newBehavior());
    await startExpense(rig, A, "r2", { uniqueKey: "dup" });
    const jobsBefore = await rig.count("SELECT count(*)::int AS n FROM outbox_messages");
    const runsBefore = await rig.count("SELECT count(*)::int AS n FROM fw_workflow_runs");
    const dup = await rig.runPlan(A, (_cx, ev) => {
      const s = rig.workflows.start(A, expenseKind, { id: "r3", amount: 1 }, { uniqueKey: "dup" });
      return s.ok ? ok(s.value.addTo(emit(ev))) : s;
    });
    assert.ok(!dup.ok);
    assert.equal(dup.error.code, "WORKFLOW_ALREADY_ACTIVE");
    assert.equal(await rig.count("SELECT count(*)::int AS n FROM outbox_messages"), jobsBefore);
    assert.equal(await rig.count("SELECT count(*)::int AS n FROM fw_workflow_runs"), runsBefore);
  });

  it("a unique key is refused while active and accepted after the end; skipIfActive is a no-op", async () => {
    const rig = await rigWith(newBehavior());
    const first = await startExpense(rig, A, "u1", { uniqueKey: "k" });
    const skip = await rig.runPlan(A, (_cx, ev) => {
      const s = rig.workflows.start(A, expenseKind, { id: "u2", amount: 1 }, { uniqueKey: "k", skipIfActive: true });
      return s.ok ? ok(s.value.addTo(emit(ev))) : s;
    });
    assert.ok(skip.ok, JSON.stringify(skip));
    assert.equal(await rig.count("SELECT count(*)::int AS n FROM fw_workflow_runs"), 1);
    const c = await rig.runPlan(A, (_cx, ev) => {
      const x = rig.workflows.cancel(A, first);
      return x.ok ? ok(x.value.addTo(emit(ev))) : x;
    });
    assert.ok(c.ok);
    await runAll(rig);
    assert.equal(await stateOf(rig, A, first), "CANCELLED/notify-manager");
    const again = await startExpense(rig, A, "u3", { uniqueKey: "k" });
    assert.notEqual(again, first);
  });
});

describe("tenant isolation", () => {
  it("another client cannot read, resume or cancel a run", async () => {
    const rig = await rigWith(newBehavior());
    const id = await startExpense(rig, A, "t1");
    await runAll(rig);
    rig.clock.advanceMs(HOUR);
    await runAll(rig);
    const B = makeCtx("clt_other");
    const v = await rig.workflows.view(B, id);
    assert.ok(v.ok);
    assert.equal(v.value, undefined);
    const d = await rig.workflows.detail(B, id);
    assert.ok(d.ok && d.value === undefined, JSON.stringify(d));
    const cancel = await rig.runPlan(B, (_cx, ev) => {
      const x = rig.workflows.cancel(B, id);
      return x.ok ? ok(x.value.addTo(emit(ev))) : x;
    });
    assert.ok(cancel.ok, "a cancel of a run of another client is a no-op, as in Go");
    const strict = await rig.runPlan(B, (_cx, ev) => {
      const r = rig.workflows.resume(B, approval.for("t1"), { approved: true, by: "evil" }, { requireActive: true });
      return r.ok ? ok(r.value.addTo(emit(ev))) : r;
    });
    assert.ok(!strict.ok);
    await runAll(rig);
    assert.equal(await stateOf(rig, A, id), "WAITING/await-approval");
    const list = await rig.workflows.list(B);
    assert.ok(list.ok);
    assert.equal(list.value.items.length, 0);
  });
});

describe("a wait's timeout target", () => {
  it("fails the run with UNDECLARED_TRANSITION when the wait is entered, not when the timer fires", async () => {
    const kind = defineKind<{ id: string }, { id: string }, string>("review-undeclared-timeout", { initialState: "open" });
    const verdict = defineToken<string>("review-verdict");
    const builder = kind
      .define((i) => ({ id: i.id }))
      .txState("open", { transitionsTo: ["await", "escalate"] }, (s) => s.goto("await", s.data))
      // "escalate" is a state of the workflow, but this wait declares no timeoutTo for it
      .waitState("await", { terminal: true }, (_run, data, w) =>
        w.onSignal(verdict.for(data.id), (s, v) => s.complete(v, s.data)).timeout(48 * HOUR, "escalate" as never),
      )
      .txState("escalate", { terminal: true }, (s) => s.complete("escalated", s.data));
    const res = await buildRig(pg.baseUrl, {
      register: (w: Workflows) => {
        const r = w.register(builder);
        assert.ok(r.ok, JSON.stringify(r));
      },
    });
    assert.ok(res.ok, JSON.stringify(res));
    const rig = res.value;
    rigs.push(rig);
    let id = "";
    const started = await rig.runPlan(A, (_cx, ev) => {
      const s = rig.workflows.start(A, kind, { id: "r1" }, { claim: [verdict.for("r1")] });
      if (!s.ok) return s;
      id = s.value.id;
      return ok(s.value.addTo(emit(ev)));
    });
    assert.ok(started.ok, JSON.stringify(started));
    // no clock advance: the run fails on reaching the wait, 48 hours before its timer
    await runAll(rig);
    const v = await rig.workflows.view(A, id);
    assert.ok(v.ok && v.value, JSON.stringify(v));
    assert.equal(v.value.state, "FAILED");
    assert.equal(v.value.errorCode, Codes.UNDECLARED_TRANSITION);
    assert.match(v.value.errorMessage ?? "", /"await".*"escalate"/);
    assert.equal(await rig.count("SELECT count(*)::int AS n FROM fw_workflow_waits"), 0);
  });
});
