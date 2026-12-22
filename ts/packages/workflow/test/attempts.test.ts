import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { ok } from "@seroni/core";
import { createDbHandle, type SqlClient } from "@seroni/db";
import { acquireTestPostgres } from "@seroni/testing";
import { emit } from "@seroni/usecase";
import { defineKind, defineToken, type StartOptions, type WorkflowBuilder, type WorkflowKind, type Workflows } from "../src/index.ts";
import { buildRig, makeCtx, type Rig, type RigOptions } from "./rig.ts";

// Workflows contract section 7a, what conformance/workflows/failures.json cannot say in a record.

type None = Record<string, never>;
type Kind = WorkflowKind<None, None, None>;
type Builder = WorkflowBuilder<None, None, None>;

let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
const rigs: Rig[] = [];
before(async () => {
  pg = await acquireTestPostgres();
});
afterEach(async () => {
  for (const r of rigs.splice(0).reverse()) await r.close();
});
after(() => {
  pg.release();
});

async function rigOf(builder: Builder, opts: RigOptions = {}): Promise<Rig> {
  const res = await buildRig(pg.baseUrl, {
    ...opts,
    register: (w: Workflows) => {
      const r = w.register(builder);
      assert.ok(r.ok, JSON.stringify(r));
    },
  });
  assert.ok(res.ok, JSON.stringify(res));
  rigs.push(res.value);
  return res.value;
}

const A = makeCtx("acme", "usr_ann");

async function start(rig: Rig, kind: Kind, opts: StartOptions = {}): Promise<string> {
  let id = "";
  const res = await rig.runPlan(A, (_cx, ev) => {
    const s = rig.workflows.start(A, kind, {}, opts);
    if (!s.ok) return s;
    id = s.value.id;
    return ok(s.value.addTo(emit(ev)));
  });
  assert.ok(res.ok, JSON.stringify(res));
  return id;
}

const ledger = (rig: Rig): Promise<readonly Record<string, unknown>[]> =>
  rig.rowsOf("SELECT state_name AS state, outcome, error_code AS code FROM fw_workflow_transitions ORDER BY seq");

describe("an external attempt's signal", () => {
  it("fires when the delivery is cancelled, long before the step timeout", { timeout: 20_000 }, async () => {
    const kind: Kind = defineKind("cancelled-delivery", { initialState: "call" });
    const delivery = new AbortController();
    let heard = false;
    const rig = await rigOf(
      kind.define(() => ({})).externalState("call", { terminal: true, stepTimeoutMs: 60_000 }, async (s) => {
        const aborted = new Promise<void>((resolve) => s.signal.addEventListener("abort", () => resolve(), { once: true }));
        delivery.abort();
        await aborted;
        heard = true;
        return s.complete({}, {});
      }),
    );
    const id = await start(rig, kind);
    const [job] = await rig.platform.jobs();
    assert.ok(job);
    assert.ok((await rig.platform.deliver(job, delivery.signal)).ok);
    assert.equal(heard, true);
    // the handler finished within its step timeout, so what it did counts
    const v = await rig.workflows.view(A, id);
    assert.equal(v.ok && v.value?.state, "COMPLETED");
  });

  it("an attempt that ignores its step timeout has failed, and what it returns later is dropped", { timeout: 20_000 }, async () => {
    const kind: Kind = defineKind("deaf", { initialState: "call" });
    let release: () => void = () => undefined;
    const released = new Promise<void>((r) => (release = r));
    const rig = await rigOf(
      kind.define(() => ({})).externalState("call", { terminal: true, stepTimeoutMs: 50, retries: 1 }, async (s) => {
        await released;
        return s.complete({}, {});
      }),
    );
    await start(rig, kind);
    assert.ok((await rig.platform.run()).ok);
    release();
    assert.deepEqual(await ledger(rig), [{ state: "call", outcome: "FAILED", code: "STEP_FAILED" }]);
  });
});

describe("a transactional attempt whose statement PostgreSQL refused", () => {
  it("has failed, and is counted, though its handler overlooked the error", async () => {
    const kind: Kind = defineKind("overlooked", { initialState: "a" });
    const rig = await rigOf(
      kind.define(() => ({})).txState("a", { terminal: true, retries: 1 }, async (s) => {
        await s.tx.execute("INSERT INTO test_notes (run_id, note) VALUES ($1, 'partial')", [s.id]);
        await s.tx.query("SELECT 1/0");
        return s.complete({}, {});
      }),
    );
    await start(rig, kind);
    const ran = await rig.platform.run();
    assert.ok(ran.ok, JSON.stringify(ran));
    assert.deepEqual(await ledger(rig), [{ state: "a", outcome: "FAILED", code: "STEP_FAILED" }]);
    assert.equal(await rig.count("SELECT count(*)::int AS n FROM test_notes"), 0);
  });

  it("goes on when its handler went back to a savepoint", async () => {
    const kind: Kind = defineKind("savepoint", { initialState: "a" });
    const rig = await rigOf(
      kind.define(() => ({})).txState("a", { terminal: true, retries: 1 }, async (s) => {
        await s.tx.execSimple("SAVEPOINT before");
        await s.tx.query("SELECT 1/0");
        await s.tx.execSimple("ROLLBACK TO SAVEPOINT before");
        return s.complete({}, {});
      }),
    );
    await start(rig, kind);
    assert.ok((await rig.platform.run()).ok);
    assert.deepEqual(await ledger(rig), [{ state: "a", outcome: "COMPLETED", code: null }]);
  });
});

describe("a run that enters its wait", () => {
  it("takes a signal that was stored after it looked for one", async () => {
    const kind: Kind = defineKind("race", { initialState: "w" });
    const go = defineToken<None>("go");
    const builder = kind.define(() => ({})).waitState("w", { terminal: true }, (_run, _data, w) => w.onSignal(go.for("1"), (s) => s.complete({}, {})));
    const first = await rigOf(builder);
    const id = await start(first, kind, { claim: [go.for("1")] });

    // a process whose engine has looked for a stored signal, and found none, when the resume commits
    let resumed = false;
    const { client } = first.iso;
    const slow: SqlClient = {
      ...client,
      async begin(isolation) {
        const began = await client.begin(isolation);
        if (!began.ok) return began;
        const tx = began.value;
        return ok({
          query: async (sql, params) => {
            const res = await tx.query(sql, params);
            if (!resumed && sql.includes("FROM fw_workflow_resumes")) {
              resumed = true;
              const r = first.workflows.resume(A, go.for("1"), {});
              assert.ok(r.ok);
              assert.ok((await first.runPlan(A, (_cx, ev) => ok(r.value.addTo(emit(ev))))).ok);
            }
            return res;
          },
          execute: (sql, params) => tx.execute(sql, params),
          execSimple: (sql) => tx.execSimple(sql),
          commit: () => tx.commit(),
          rollback: () => tx.rollback(),
        });
      },
    };
    const second = await rigOf(builder, { over: first, build: { db: createDbHandle("slow", slow) } });
    const [job] = await second.platform.jobs();
    assert.ok(job);
    assert.ok((await second.platform.deliver(job)).ok);
    assert.equal(resumed, true);
    const v = await first.workflows.view(A, id);
    assert.equal(v.ok && v.value?.state, "COMPLETED");
  });
});

describe("the repair of a run that is stranded while RUNNING", () => {
  it("waits for the grace and the longest step timeout, then hands the run on", async () => {
    const kind: Kind = defineKind("stranded", { initialState: "a" });
    const rig = await rigOf(
      kind
        .define(() => ({}))
        .txState("a", { transitionsTo: ["b"] }, (s) => s.goto("b", {}))
        .txState("b", { terminal: true }, (s) => s.complete({}, {})),
      { env: { WORKFLOW_DELIVERY_BUDGET: "0s" } },
    );
    const id = await start(rig, kind);
    const [job] = await rig.platform.jobs();
    assert.ok(job);
    assert.ok((await rig.platform.deliver(job)).ok);
    const running = await rig.workflows.view(A, id);
    assert.equal(running.ok && `${running.value?.state}/${running.value?.currentState}`, "RUNNING/b");
    await rig.platform.dropAllPending();

    rig.clock.advanceMs(7 * 60_000);
    assert.equal((await rig.workflows.repair()).repaired, 0, "an external attempt may still run");
    rig.clock.advanceMs(1000);
    assert.deepEqual(await rig.workflows.repair(), { repaired: 1, failures: [] });
    const v = await rig.workflows.view(A, id);
    assert.equal(v.ok && v.value?.state, "COMPLETED");
  });
});
