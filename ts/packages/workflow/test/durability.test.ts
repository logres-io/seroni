import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { ok, type Context } from "@seroni/core";
import { acquireTestPostgres } from "@seroni/testing";
import { andStep, emit } from "@seroni/usecase";
import { defineKind, type WorkflowBuilder, type Workflows } from "../src/index.ts";
import { approval, expenseBuilder, expenseKind, newBehavior } from "./expense.ts";
import { HOUR, buildRig, makeCtx, type Rig, type RigOptions } from "./rig.ts";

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

async function rigOf(opts: RigOptions, ...builders: readonly WorkflowBuilder<never, never, never>[]): Promise<Rig> {
  const res = await buildRig(pg.baseUrl, {
    ...opts,
    register: (w: Workflows) => {
      for (const b of builders) {
        const r = w.register(b);
        assert.ok(r.ok, JSON.stringify(r));
      }
    },
  });
  assert.ok(res.ok, JSON.stringify(res));
  rigs.push(res.value);
  return res.value;
}

const A = makeCtx("acme", "usr_ann");
const asAny = (b: unknown): WorkflowBuilder<never, never, never> => b as WorkflowBuilder<never, never, never>;

async function startExpense(rig: Rig, id: string): Promise<string> {
  let runId = "";
  const res = await rig.runPlan(A, (_cx, ev) => {
    const s = rig.workflows.start(A, expenseKind, { id, amount: 50 });
    if (!s.ok) return s;
    runId = s.value.id;
    return ok(s.value.addTo(emit(ev)));
  });
  assert.ok(res.ok, JSON.stringify(res));
  return runId;
}

async function stateOf(rig: Rig, ctx: Context, id: string): Promise<string> {
  const v = await rig.workflows.view(ctx, id);
  assert.ok(v.ok && v.value, JSON.stringify(v));
  return `${v.value.state}/${v.value.currentState}`;
}

async function until(what: string, done: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    if (await done()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail(`timed out waiting: ${what}`);
}

describe("the audit row of a use case with a workflow step", () => {
  async function audits(rig: Rig): Promise<readonly Record<string, unknown>[]> {
    const rows = await rig.rowsOf("SELECT payload FROM outbox_messages WHERE type = 'AUDIT_LOG' ORDER BY ctid");
    return rows.map((r) => JSON.parse(String(r["payload"])) as Record<string, unknown>);
  }

  it("is one row naming the use case's event subject, never the run or the token, for a start, a resume and a cancel, with the use case's name, principal and client", async () => {
    const rig = await rigOf({}, asAny(expenseBuilder(newBehavior())));
    const id = await startExpense(rig, "a1");
    const resumed = await rig.runPlan(A, (_cx, ev) => {
      const r = rig.workflows.resume(A, approval.for("a1"), { approved: true, by: "b" });
      return r.ok ? ok(r.value.addTo(emit(ev))) : r;
    });
    assert.ok(resumed.ok, JSON.stringify(resumed));
    const cancelled = await rig.runPlan(A, (_cx, ev) => {
      const r = rig.workflows.cancel(A, id, "no longer needed");
      return r.ok ? ok(r.value.addTo(emit(ev))) : r;
    });
    assert.ok(cancelled.ok, JSON.stringify(cancelled));
    const rows = await audits(rig);
    const type = rows[0]?.["entityType"];
    assert.notEqual(type, "WorkflowRun");
    assert.deepEqual(
      rows.map((r) => [r["entityType"], r["entityId"], r["operation"], r["principalId"], r["clientCode"], r["correlationId"]]),
      [
        [type, "t1", "workflow-test", "usr_ann", "acme", "corr-1"],
        [type, "t1", "workflow-test", "usr_ann", "acme", "corr-1"],
        [type, "t1", "workflow-test", "usr_ann", "acme", "corr-1"],
      ],
    );
    assert.ok(rows.every((r) => !("operationData" in r)));
  });

  it("names the step that names a subject, since the workflow step names none", async () => {
    const rig = await rigOf({}, asAny(expenseBuilder(newBehavior())));
    const again = await rig.runPlan(A, (_cx, ev) => {
      const s = rig.workflows.start(A, expenseKind, { id: "a3", amount: 1 });
      if (!s.ok) return s;
      return ok(s.value.addTo(andStep(emit(ev), { client: A.client, auditEntity: { type: "Order", id: "o1" } })));
    });
    assert.ok(again.ok, JSON.stringify(again));
    assert.deepEqual((await audits(rig)).map((r) => [r["entityType"], r["entityId"]]), [["Order", "o1"]]);
  });
});

describe("dispatch pool", () => {
  it("names the pool by code as the last member of every job, the rescheduled ones too", async () => {
    const rig = await rigOf({ env: { WORKFLOW_DISPATCH_POOL_CODE: "workflows" } }, asAny(expenseBuilder(newBehavior())));
    await startExpense(rig, "p1");
    await rig.platform.run();
    const jobs = await rig.rowsOf(
      "SELECT payload, payload_size, octet_length(payload) AS n FROM outbox_messages WHERE type = 'DISPATCH_JOB'",
    );
    assert.equal(jobs.length, 3, "the first wake job, the deadline timer and the sleep's wake job");
    for (const j of jobs) {
      assert.ok(String(j["payload"]).endsWith(`,"dispatchPoolCode":"workflows"}`), String(j["payload"]));
      assert.ok(!String(j["payload"]).includes("dispatchPoolId"));
      assert.equal(Number(j["payload_size"]), Number(j["n"]));
    }
  });
});

describe("a replica that does not know the workflow", () => {
  it("defers the delivery for 30 s, changes nothing, and the replica that knows it runs it", async () => {
    const known = await rigOf({}, asAny(expenseBuilder(newBehavior())));
    const old = await rigOf({ over: known });
    const id = await startExpense(known, "u1");
    const job = (await known.platform.jobs()).find((j) => !j.deadline);
    assert.ok(job);
    const before = await known.rowsOf("SELECT * FROM fw_workflow_runs");

    const answer = await old.platform.deliver(job);
    assert.deepEqual(answer, ok({ retryInMs: 30_000 }));
    assert.deepEqual(await known.rowsOf("SELECT * FROM fw_workflow_runs"), before);
    assert.equal(await known.count("SELECT count(*)::int AS n FROM fw_workflow_transitions"), 0);
    assert.ok(old.logs.text().includes("no definition"), old.logs.text());

    // delivered again later by the platform, to the other replica
    const retried = await known.platform.deliver(job);
    assert.deepEqual(retried, ok({}));
    assert.equal(await stateOf(known, A, id), "SLEEPING/await-approval");
  });
});

describe("the repair loop in the background", () => {
  it("runs by itself, advances a run whose job was lost, counts it, and stops with the application", async () => {
    const rig = await rigOf(
      { env: { WORKFLOW_REPAIR_INTERVAL: "30s" }, build: { repairFirstDelayMs: 5 } },
      asAny(expenseBuilder(newBehavior())),
    );
    const id = await startExpense(rig, "r1");
    await rig.platform.dropAllPending();
    rig.clock.advanceMs(3 * 60_000);
    rig.boot.background.startAll();
    try {
      await until("the loop's first pass", async () => (await stateOf(rig, A, id)) === "SLEEPING/await-approval");
      await until("the count", () => {
        const m = rig.boot.metrics.snapshot().families.find((f) => f.name === "fw_workflow_repaired_total");
        return m?.series[0]?.kind === "counter" && m.series[0].value === 1;
      });
    } finally {
      await rig.boot.background.stopAll(1000);
    }
    assert.ok(rig.logs.text().includes("workflow repaired"));
  });

  it("does not run on a replica that does not hold the gate, and 0s registers no loop", async () => {
    let asked = 0;
    const lockGate = {
      run: async () => {
        asked++;
        return { kind: "skipped", reason: "held elsewhere" } as const;
      },
    };
    const rig = await rigOf(
      { env: { WORKFLOW_REPAIR_INTERVAL: "30s" }, build: { repairFirstDelayMs: 5, lockGate } },
      asAny(expenseBuilder(newBehavior())),
    );
    const id = await startExpense(rig, "r2");
    rig.clock.advanceMs(3 * 60_000);
    rig.boot.background.startAll();
    try {
      await until("the gate is asked", () => asked > 0);
    } finally {
      await rig.boot.background.stopAll(1000);
    }
    assert.equal(await stateOf(rig, A, id), "QUEUED/notify-manager");

    // a loop's name is taken only when the module registered it
    const taken = (w: Rig): void => w.boot.background.loop("workflows-repair", { intervalMs: 30_000 }, async () => {});
    const off = await rigOf({ over: rig }, asAny(expenseBuilder(newBehavior())));
    assert.doesNotThrow(() => taken(off));
    const on = await rigOf({ over: rig, env: { WORKFLOW_REPAIR_INTERVAL: "30s" } }, asAny(expenseBuilder(newBehavior())));
    assert.throws(() => taken(on), /already registered/);
  });
});

// ---- crashes -----------------------------------------------------------------------------------

const crashKind = defineKind<{ n: number }, { n: number }, { steps: number }>("crash", { initialState: "one" });

/** `one` and `two` write a row; `two` reports its connection and, when told, never returns. */
function crashBuilder(b: { hang: boolean; pid: number; runs: string[] }) {
  return crashKind
    .define((i) => i)
    .txState("one", { transitionsTo: ["two"] }, async (s) => {
      b.runs.push("one");
      await s.tx.execute("INSERT INTO test_notes (run_id, note) VALUES ($1, 'one')", [s.id]);
      return s.goto("two", { n: s.data.n + 1 });
    })
    .txState("two", { transitionsTo: ["three"] }, async (s) => {
      b.runs.push("two");
      await s.tx.execute("INSERT INTO test_notes (run_id, note) VALUES ($1, 'two')", [s.id]);
      if (b.hang) {
        const r = await s.tx.query("SELECT pg_backend_pid() AS pid");
        assert.ok(r.ok);
        b.pid = Number(r.value.rows[0]?.["pid"]);
        await new Promise(() => {});
      }
      return s.goto("three", { n: s.data.n + 1 });
    })
    .txState("three", { terminal: true }, (s) => s.complete({ steps: s.data.n }, s.data));
}

describe("a crash", () => {
  it("in a transactional state: another process continues after the last committed transition, once", async () => {
    const dying = { hang: true, pid: 0, runs: [] as string[] };
    const next = { hang: false, pid: 0, runs: [] as string[] };
    const second = await rigOf({}, asAny(crashBuilder(next)));
    const first = await rigOf({ over: second }, asAny(crashBuilder(dying)));
    let id = "";
    const res = await first.runPlan(A, (_cx, ev) => {
      const s = first.workflows.start(A, crashKind, { n: 0 });
      if (!s.ok) return s;
      id = s.value.id;
      return ok(s.value.addTo(emit(ev)));
    });
    assert.ok(res.ok, JSON.stringify(res));
    const [job] = await first.platform.jobs();
    assert.ok(job);
    void first.platform.deliver(job);
    await until("the first process is inside state two", () => dying.pid !== 0);
    assert.equal(await stateOf(second, A, id), "RUNNING/two", "the transition one -> two is committed");

    // while the first still holds the run, the second waits its turn
    assert.deepEqual(await second.platform.deliver(job), ok({ retryInMs: 2_000 }));
    assert.deepEqual(next.runs, []);

    // the process dies: PostgreSQL drops its connection, and with it the open transaction
    const gone = await second.rowsOf("SELECT pg_terminate_backend($1::int) AS t", [dying.pid]);
    assert.equal(gone.length, 1);
    await until("the connection is gone", async () =>
      (await second.count("SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = $1::int", [dying.pid])) === 0,
    );
    assert.deepEqual(await second.platform.deliver(job), ok({}));
    assert.equal(await stateOf(second, A, id), "COMPLETED/three");
    assert.deepEqual(next.runs, ["two"], "state one is not run again");
    assert.deepEqual(
      (await second.rowsOf("SELECT note FROM test_notes WHERE run_id = $1 ORDER BY note", [id])).map((r) => r["note"]),
      ["one", "two"],
      "what the dead process wrote in state two was rolled back",
    );
    assert.deepEqual(
      (await second.rowsOf("SELECT state_name, outcome FROM fw_workflow_transitions WHERE run_id = $1 ORDER BY seq", [id])).map(
        (r) => `${String(r["state_name"])}:${String(r["outcome"])}`,
      ),
      ["one:GOTO", "two:GOTO", "three:COMPLETED"],
    );
    const payload = await second.workflows.payload(A, id);
    assert.ok(payload.ok);
    assert.deepEqual(payload.value?.output, { steps: 2 });
  });

  it("in an external state: another process repeats the call with the same idempotency key", async () => {
    const dying = newBehavior();
    dying.pay = () => new Promise(() => {});
    const next = newBehavior();
    const second = await rigOf({}, asAny(expenseBuilder(next)));
    const first = await rigOf({ over: second }, asAny(expenseBuilder(dying)));
    const id = await startExpense(first, "c1");
    await first.platform.run();
    first.clock.advanceMs(HOUR);
    await first.platform.run();
    const resumed = await first.runPlan(A, (_cx, ev) => {
      const r = first.workflows.resume(A, approval.for("c1"), { approved: true, by: "b" });
      return r.ok ? ok(r.value.addTo(emit(ev))) : r;
    });
    assert.ok(resumed.ok);
    void first.platform.run();
    await until("the first process is calling out", () => dying.payCalls === 1);
    assert.equal(await stateOf(second, A, id), "RUNNING/pay");

    // the platform had no answer and delivers again; the jobs of the earlier turns change nothing
    const ran = await second.platform.run();
    assert.ok(ran.ok, JSON.stringify(ran));
    assert.equal(await stateOf(second, A, id), "COMPLETED/done");
    assert.equal(next.payCalls, 1);
    assert.deepEqual(next.keys, dying.keys);
    assert.deepEqual(next.attempts, [1], "the attempt that died was never recorded");
    assert.equal(await second.count("SELECT count(*)::int AS n FROM test_notes"), 1, "state one ran once");
  });
});
