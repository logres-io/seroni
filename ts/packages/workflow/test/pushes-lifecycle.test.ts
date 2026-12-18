import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { err, ok, type Context, type Result } from "@seroni/core";
import { withTransaction, type Tx } from "@seroni/db";
import { acquireTestPostgres } from "@seroni/testing";
import { emit } from "@seroni/usecase";
import type {
  LifecycleCheckpoint,
  LifecycleExportStep,
  LifecycleHooks,
  LifecycleOutcome,
  LifecycleStep,
  WorkflowPush,
  WorkflowPushes,
  Workflows,
} from "../src/index.ts";
import { approval, expenseBuilder, expenseKind, newBehavior, type Behavior } from "./expense.ts";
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

async function rigOf(b: Behavior, opts: RigOptions = {}): Promise<Rig> {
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

async function start(rig: Rig, ctx: Context, id: string): Promise<string> {
  let runId = "";
  const res = await rig.runPlan(ctx, (_cx, ev) => {
    const s = rig.workflows.start(ctx, expenseKind, { id, amount: 50 }, { uniqueKey: id, attrs: { order: id } });
    if (!s.ok) return s;
    runId = s.value.id;
    return ok(s.value.addTo(emit(ev)));
  });
  assert.ok(res.ok, JSON.stringify(res));
  return runId;
}

async function run(rig: Rig): Promise<void> {
  const r = await rig.platform.run();
  assert.ok(r.ok, JSON.stringify(r));
}

/** Writes each push as a row in the caller's transaction, so a rolled-back one leaves none. */
class FakePushes implements WorkflowPushes {
  readonly application = "orders";
  readonly seen: { push: WorkflowPush; client: string }[] = [];
  fail: { kind?: string; message: string } | undefined;

  async publish(tx: Tx, ctx: Context, push: WorkflowPush): Promise<Result<void, { readonly message: string }>> {
    if (this.fail !== undefined) return err(this.fail);
    const r = await tx.execute("INSERT INTO test_notes (run_id, note) VALUES ($1, 'push')", [String(push.data["id"])]);
    assert.ok(r.ok);
    this.seen.push({ push, client: ctx.client });
    return ok(undefined);
  }

  states(): string[] {
    return this.seen.map((s) => `${String(s.push.data["state"])}/${String(s.push.data["currentState"])}`);
  }
}

const A = makeCtx("acme", "usr_ann");
const B = makeCtx("beta", "usr_bea");

describe("workflow.changed pushes", () => {
  it("pushes every change of state with ids and states only, in the transition's transaction", async () => {
    const b = newBehavior();
    b.pay = async () => {
      throw new Error("card 4111 refused");
    };
    const pushes = new FakePushes();
    const rig = await rigOf(b, { build: { pushes }, env: { WORKFLOW_PROGRESS_INTERVAL: "0s" } });
    const id = await start(rig, A, "x1");
    assert.equal(pushes.seen.length, 0, "nothing is pushed at the start");
    await run(rig);
    rig.clock.advanceMs(HOUR);
    await run(rig);
    const r = await rig.runPlan(A, (_cx, ev) => {
      const s = rig.workflows.resume(A, approval.for("x1"), { approved: true, by: "boss" });
      return s.ok ? ok(s.value.addTo(emit(ev))) : s;
    });
    assert.ok(r.ok);
    for (const ms of [0, 10_000, 60_000, 60_000]) {
      rig.clock.advanceMs(ms);
      await run(rig);
    }
    assert.deepEqual(pushes.states(), [
      "RUNNING/notify-manager",
      "SLEEPING/await-approval",
      "WAITING/await-approval",
      "RUNNING/pay",
      "RETRYING/pay",
      "RETRYING/pay",
      "RUNNING/compensate",
      "COMPLETED/compensate",
    ]);
    assert.equal(
      await rig.count("SELECT count(*)::int AS n FROM test_notes WHERE note = 'push'"),
      pushes.seen.length,
      "every push written is committed with its transition",
    );
    assert.deepEqual([...new Set(pushes.seen.map((s) => `${s.push.topic} ${s.push.type} ${s.client}`))], [
      `orders:workflow:${id} workflow.changed acme`,
    ]);
    assert.equal(
      JSON.stringify(pushes.seen[1]?.push.data),
      `{"id":"${id}","workflow":"approve-expense","state":"SLEEPING","currentState":"await-approval","stage":"review","transitions":1}`,
    );
    assert.equal("stage" in (pushes.seen.at(-1)?.push.data ?? {}), false, "a state without a stage names none");
    assert.ok(!JSON.stringify(pushes.seen).includes("4111"));
    assert.equal(
      await rig.count("SELECT count(*)::int AS n FROM fw_workflow_runs WHERE progress_pushed_at = finished_at"),
      1,
    );
  });

  it("holds back plain steps within workflow.progress-interval, never a change of state", async () => {
    const pushes = new FakePushes();
    const rig = await rigOf(newBehavior(), { build: { pushes }, env: { WORKFLOW_PROGRESS_INTERVAL: "10s" } });
    await start(rig, A, "x2");
    await run(rig);
    rig.clock.advanceMs(HOUR);
    await run(rig);
    const r = await rig.runPlan(A, (_cx, ev) => {
      const s = rig.workflows.resume(A, approval.for("x2"), { approved: true, by: "boss" });
      return s.ok ? ok(s.value.addTo(emit(ev))) : s;
    });
    assert.ok(r.ok);
    await run(rig);
    assert.deepEqual(pushes.states(), [
      "RUNNING/notify-manager",
      "SLEEPING/await-approval",
      "WAITING/await-approval",
      "COMPLETED/done",
    ]);
  });

  it("names the push topic in the run's view when the module has pushes, and none without", async () => {
    const withPushes = await rigOf(newBehavior(), { build: { pushes: new FakePushes() } });
    const id = await start(withPushes, A, "t1");
    const v = await withPushes.workflows.view(A, id);
    assert.ok(v.ok && v.value !== undefined);
    assert.equal(v.value.topic, `orders:workflow:${id}`);

    const without = await rigOf(newBehavior());
    const id2 = await start(without, A, "t2");
    const v2 = await without.workflows.view(A, id2);
    assert.ok(v2.ok && v2.value !== undefined);
    assert.equal("topic" in v2.value, false);
  });

  it("rolls the transition back when the push cannot be written, and does not name the push's data", async () => {
    const pushes = new FakePushes();
    const rig = await rigOf(newBehavior(), { build: { pushes } });
    const id = await start(rig, A, "x3");
    const [job] = await rig.platform.jobs();
    assert.ok(job);
    const at = rig.platform.context(job);
    for (const [fail, kind] of [
      [{ kind: "connection", message: "the database is away" }, "database"],
      [{ kind: "invalid-push", message: "INVALID" }, "bug"],
      [{ message: "refused" }, "bug"],
    ] as const) {
      pushes.fail = fail;
      const out = await rig.workflows.deliver(at, { run: id, seq: 1 });
      assert.ok(!out.ok);
      assert.equal(out.error.kind, kind);
    }
    assert.equal(await rig.count("SELECT count(*)::int AS n FROM fw_workflow_runs WHERE state = 'QUEUED'"), 1);
    assert.equal(await rig.count("SELECT count(*)::int AS n FROM test_notes WHERE note = 'push'"), 0, "no push of a rolled-back transition");
    pushes.fail = undefined;
    await run(rig);
    assert.equal(await rig.count("SELECT count(*)::int AS n FROM fw_workflow_runs WHERE state = 'SLEEPING'"), 1);
  });
});

// ---- client lifecycle ----------------------------------------------------------------------------

type ExportFn = (s: LifecycleExportStep) => Promise<Result<LifecycleOutcome, string>>;
type PurgeFn = (s: LifecycleStep) => Promise<Result<LifecycleOutcome, string>>;

/** Runs a hook's steps as the registry does: a transaction each, the checkpoint through JSON. */
class FakeRegistry implements LifecycleHooks {
  readonly names: string[] = [];
  readonly files = new Map<string, string>();
  writeError: string | undefined;
  #export: ExportFn | undefined;
  #purge: PurgeFn | undefined;

  onExport(name: string, step: ExportFn) {
    this.names.push(`export ${name}`);
    this.#export = step;
    return ok(undefined);
  }

  onPurge(name: string, step: PurgeFn) {
    this.names.push(`purge ${name}`);
    this.#purge = step;
    return ok(undefined);
  }

  async drive(rig: Rig, ctx: Context, what: "export" | "purge", maxSteps = 100): Promise<Result<LifecycleOutcome & { steps: number }, string>> {
    let saved: string | undefined;
    for (let number = 1; number <= maxSteps; number++) {
      const res = await withTransaction<LifecycleOutcome, string>(
        rig.db,
        (tx) => {
          const base: LifecycleStep = {
            ctx,
            tx,
            number,
            checkpoint: saved === undefined ? undefined : (JSON.parse(saved) as LifecycleCheckpoint),
          };
          if (what === "purge") return (this.#purge as PurgeFn)(base);
          return (this.#export as ExportFn)({
            ...base,
            write: async (name, type, content) => {
              if (this.writeError !== undefined) return err({ message: this.writeError });
              this.files.set(`${ctx.client}/${name} ${type}`, content);
              return ok(undefined);
            },
          });
        },
        (e) => e.message,
      );
      if (!res.ok) return res;
      if (res.value.kind === "done") return ok({ ...res.value, steps: number });
      saved = JSON.stringify(res.value.next);
    }
    return err("too many steps");
  }
}

const TABLES = ["runs", "transitions", "resumes", "attributes", "unique_keys", "waits"];

async function perTable(rig: Rig, client: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const t of TABLES) {
    out[t] = await rig.count(`SELECT count(*)::int AS n FROM fw_workflow_${t} WHERE client_id = $1`, [client]);
  }
  return out;
}

async function copies(rig: Rig, client: string, n: number): Promise<void> {
  // 1..n copies of the client's first run with a transition each, so the hooks need more than one page
  const r = await rig.db.execute(
    `INSERT INTO fw_workflow_runs (id, client_id, workflow, state, current_state, correlation_id, created_at, updated_at, finished_at)
     SELECT r.id || lpad(g::text, 4, '0'), r.client_id, r.workflow, 'COMPLETED', 'done', 'corr', r.created_at, r.created_at, r.created_at
     FROM (SELECT * FROM fw_workflow_runs WHERE client_id = $1 ORDER BY id LIMIT 1) r, generate_series(1, $2::int) g`,
    [client, n],
  );
  assert.ok(r.ok, JSON.stringify(r));
  const t = await rig.db.execute(
    `INSERT INTO fw_workflow_transitions (run_id, seq, client_id, state_name, state_kind, outcome, started_at, finished_at, duration_ms)
     SELECT id, 1, client_id, 'done', 'TX', 'COMPLETED', created_at, created_at, 0
     FROM fw_workflow_runs WHERE client_id = $1 AND correlation_id = 'corr'`,
    [client],
  );
  assert.ok(t.ok, JSON.stringify(t));
}

describe("client lifecycle hooks", () => {
  async function seeded(): Promise<{ rig: Rig; reg: FakeRegistry; a: string; b: string }> {
    const rig = await rigOf(newBehavior());
    const reg = new FakeRegistry();
    assert.deepEqual(rig.workflows.registerClientLifecycle(reg), ok(undefined));
    assert.deepEqual(reg.names, ["export workflows", "purge workflows"]);
    const a = await start(rig, A, "a1");
    const b = await start(rig, B, "b1");
    await run(rig);
    rig.clock.advanceMs(HOUR);
    await run(rig);
    for (const [ctx, key] of [[A, "a1"], [B, "b1"]] as const) {
      // an unconsumed signal leaves a row in the sixth table
      const r = await rig.runPlan(ctx, (_cx, ev) => {
        const s = rig.workflows.resume(ctx, approval.for(key), { approved: true, by: "boss" });
        return s.ok ? ok(s.value.addTo(emit(ev))) : s;
      });
      assert.ok(r.ok);
    }
    return { rig, reg, a, b };
  }

  it("exports the client's runs and transitions as NDJSON, page by page, and nothing else's", async () => {
    const { rig, reg, a, b } = await seeded();
    const one = await reg.drive(rig, A, "export");
    assert.deepEqual(one, ok({ kind: "done", count: 1, steps: 1 }));
    assert.equal(
      reg.files.get("acme/runs-0001.ndjson application/x-ndjson"),
      `{"id":"${a}","workflow":"approve-expense","version":1,"state":"WAITING","currentState":"await-approval","startedBy":"usr_ann","correlationId":"corr-1","createdAt":"2026-12-04T12:00:00Z","startedAt":"2026-12-04T12:00:00Z"}\n`,
    );
    const steps = String(reg.files.get("acme/transitions-0001.ndjson application/x-ndjson")).trimEnd().split("\n");
    assert.deepEqual(JSON.parse(steps[0] ?? ""), {
      runId: a,
      seq: 1,
      stateName: "notify-manager",
      stateKind: "TX",
      outcome: "SLEEP",
      nextState: "await-approval",
      attempts: 1,
      startedAt: "2026-12-04T12:00:00Z",
      finishedAt: "2026-12-04T12:00:00Z",
      durationMs: 0,
    });
    assert.equal(steps.length, 2);
    assert.ok(![...reg.files.values()].join("").includes(b));
    assert.ok(![...reg.files.values()].join("").includes("amount"), "no input or data");

    reg.files.clear();
    await copies(rig, "acme", 399);
    const many = await reg.drive(rig, A, "export");
    assert.deepEqual(many, ok({ kind: "done", count: 400, steps: 3 }));
    const ids = [...reg.files].filter(([n]) => n.startsWith("acme/runs-")).flatMap(([, c]) =>
      c.trimEnd().split("\n").map((l) => (JSON.parse(l) as { id: string }).id),
    );
    assert.equal(new Set(ids).size, 400);
    assert.deepEqual([...reg.files.keys()].sort(), [
      "acme/runs-0001.ndjson application/x-ndjson",
      "acme/runs-0002.ndjson application/x-ndjson",
      "acme/transitions-0001.ndjson application/x-ndjson",
      "acme/transitions-0002.ndjson application/x-ndjson",
    ]);
  });

  it("is repeated, not skipped, when a file cannot be written; a client with no runs writes no file", async () => {
    const { rig, reg } = await seeded();
    reg.writeError = "the store is away";
    assert.deepEqual(await reg.drive(rig, A, "export"), err("the store is away"));
    reg.writeError = undefined;
    assert.deepEqual(await reg.drive(rig, makeCtx("nobody"), "export"), ok({ kind: "done", count: 0, steps: 1 }));
    assert.equal(reg.files.size, 0);
  });

  it("purges all six tables of the client in pages, leaves the others, and the late jobs change nothing", async () => {
    const { rig, reg, a } = await seeded();
    await copies(rig, "acme", 250);
    for (const [t, n] of Object.entries(await perTable(rig, "acme"))) assert.ok(n > 0, t);
    const beta = await perTable(rig, "beta");
    const res = await reg.drive(rig, A, "purge");
    assert.deepEqual(res, ok({ kind: "done", count: 251, remaining: 0, steps: 2 }));
    assert.deepEqual(Object.values(await perTable(rig, "acme")), [0, 0, 0, 0, 0, 0]);
    assert.deepEqual(await perTable(rig, "beta"), beta);

    // the purged run's signal job is still with the platform
    await run(rig);
    assert.deepEqual(Object.values(await perTable(rig, "acme")), [0, 0, 0, 0, 0, 0]);
    const gone = await rig.workflows.view(A, a);
    assert.ok(gone.ok && gone.value === undefined);
    assert.deepEqual(await reg.drive(rig, A, "purge"), ok({ kind: "done", count: 0, remaining: 0, steps: 1 }));
  });

  it("waits for a delivery that is running the run, so none of its rows are left behind", async () => {
    let release = (): void => {};
    let inside = false;
    const b = newBehavior();
    const rig = await rigOf(b);
    const reg = new FakeRegistry();
    assert.ok(rig.workflows.registerClientLifecycle(reg).ok);
    const id = await start(rig, A, "w1");
    // another connection holds the run's lock and writes a transition of it, as a turn does
    const turn = withTransaction<void, string>(
      rig.db,
      async (tx) => {
        await tx.query("SELECT pg_advisory_xact_lock(hashtext('fw_workflow_run'), hashtext($1))", [id]);
        inside = true;
        await new Promise<void>((r) => {
          release = r;
        });
        const w = await tx.execute(
          `INSERT INTO fw_workflow_transitions (run_id, seq, client_id, state_name, state_kind, outcome, started_at, finished_at, duration_ms)
           VALUES ($1, 1, 'acme', 'x', 'TX', 'GOTO', now(), now(), 0)`,
          [id],
        );
        return w.ok ? ok(undefined) : err(w.error.message);
      },
      (e) => e.message,
    );
    const until = async (done: () => boolean | Promise<boolean>): Promise<void> => {
      for (let i = 0; i < 1000 && !(await done()); i++) await new Promise((r) => setTimeout(r, 5));
    };
    await until(() => inside);
    const purge = reg.drive(rig, A, "purge");
    await until(async () => (await rig.count("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted")) > 0);
    release();
    assert.deepEqual(await turn, ok(undefined));
    assert.deepEqual(await purge, ok({ kind: "done", count: 1, remaining: 0, steps: 1 }));
    assert.deepEqual(Object.values(await perTable(rig, "acme")), [0, 0, 0, 0, 0, 0]);
  });
});
