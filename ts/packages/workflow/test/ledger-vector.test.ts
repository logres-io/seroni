// conformance/workflows/ledger.json: the observable record of fourteen small workflow runs (the
// run's row, its ledger rows, the wake jobs, the workflow.changed pushes, the run:ended event, the
// delivery answers and the external state's key per attempt), which every language must leave.
// The kinds are defined here, the same as in go/workflow/ledger_vector_test.go.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import {
  App,
  ClientId,
  CorrelationId,
  PrincipalId,
  createContext,
  eventTypeCode,
  memoryEnvironment,
  memoryFileSystem,
  memoryLogger,
  ok,
  useCaseName,
  type Context,
} from "@seroni/core";
import { runMigrations, type Db } from "@seroni/db";
import { PARTITIONS_MIGRATION_SET, buildPartitions } from "@seroni/partitions";
import { buildPushes, pushModule } from "@seroni/push-server";
import { FakeClock, acquireTestPostgres, createIsolatedDatabase, readConformanceJson } from "@seroni/testing";
import {
  Events,
  Grant,
  OUTBOX_MIGRATION_SET,
  UseCaseRunner,
  auditNone,
  emit,
  type DomainEvent,
  type Plan,
  type UseCase,
} from "@seroni/usecase";
import {
  WORKFLOW_MIGRATION_SET,
  WorkflowTestPlatform,
  defineKind,
  defineToken,
  fatal,
  tables,
  workflowModule,
  type WorkflowBuilder,
  type WorkflowKind,
} from "../src/index.ts";

interface LedgerVector {
  readonly kinds: Readonly<Record<string, string>>;
  readonly steps: Readonly<Record<string, string>>;
  readonly runs: Readonly<Record<string, { readonly kind: string; readonly steps: readonly string[]; readonly expect: unknown }>>;
}

const vec = readConformanceJson<LedgerVector>("workflows/ledger.json");

const T0 = "2026-12-04T12:00:00.000Z";
const TICKET_KEY = "test-2026-a:5BgJptHbkz4uIeRqgLz3Ws_38Ovwi1uCpSdyW45yMdc"; // conformance/push/tickets.json
const HOUR = 3_600_000;
/** The test platform's service principal; the vector's end events carry it. */
const SERVICE_PRINCIPAL = "svc_workflowtest";
/** The use case that starts, resumes or cancels emits this event of its own; it is not part of the record. */
const CALLER_EVENT = "orders:test:wf:acted";

// ---- the kinds ----------------------------------------------------------------------------------

type In = Record<string, never>;
interface Data {
  readonly n: number;
}
interface Out {
  readonly ok: boolean;
  readonly late?: boolean;
}
type Kind = WorkflowKind<In, Data, Out>;
const init = (): Data => ({ n: 0 });
const approval = defineToken<{ readonly approved: boolean }>("approval");

/** Builds a kind's definition; `keys` collects `<attempt>:<key>` from its external state. */
type KindDef = (keys: string[]) => { readonly kind: Kind; readonly builder: WorkflowBuilder<In, Data, Out> };

function pTx(): KindDef {
  const kind = defineKind<In, Data, Out>("p-tx", {
    initialState: "a",
    stages: [
      { key: "prep", label: "Preparing" },
      { key: "done", label: "Done" },
    ],
  });
  return () => ({
    kind,
    builder: kind
      .define(init)
      .txState("a", { transitionsTo: ["b"], stage: "prep" }, (s) => s.goto("b", { n: s.data.n + 1 }))
      .txState("b", { terminal: true, stage: "done" }, (s) => s.complete({ ok: true }, { n: s.data.n + 1 })),
  });
}

function pExternal(name: string, retries: number, withTarget: boolean, attempt: (n: number) => void): KindDef {
  const kind = defineKind<In, Data, Out>(name, { initialState: "call" });
  return (keys) => {
    const builder = kind
      .define(init)
      .externalState(
        "call",
        { transitionsTo: ["done"], retries, backoffMs: [10_000], ...(withTarget ? { onPermanentFailure: "refund" } : {}) },
        (s) => {
          keys.push(`${s.attempt}:${s.idempotencyKey}`);
          attempt(s.attempt);
          return s.goto("done", { n: s.data.n + 1 });
        },
      )
      .txState("done", { terminal: true }, (s) => s.complete({ ok: true }, s.data));
    return {
      kind,
      builder: withTarget ? builder.txState("refund", { terminal: true }, (s) => s.complete({ ok: false }, s.data)) : builder,
    };
  };
}

function pSleep(name: string, sleepMs: number, defaultTimeoutMs?: number): KindDef {
  const kind = defineKind<In, Data, Out>(name, {
    initialState: "a",
    ...(defaultTimeoutMs === undefined ? {} : { defaultTimeoutMs }),
  });
  return () => ({
    kind,
    builder: kind
      .define(init)
      .txState("a", { transitionsTo: ["b"] }, (s) => s.sleep(sleepMs, "b", { n: s.data.n + 1 }))
      .txState("b", { terminal: true }, (s) => s.complete({ ok: true }, { n: s.data.n + 1 })),
  });
}

function pWait(): KindDef {
  const kind = defineKind<In, Data, Out>("p-wait", { initialState: "a" });
  return () => ({
    kind,
    builder: kind
      .define(init)
      .txState("a", { transitionsTo: ["w"] }, (s) => s.goto("w", { n: s.data.n + 1 }))
      .waitState("w", { timeoutTo: "late", terminal: true }, (_run, _data, w) =>
        w.onSignal(approval.for("k1"), (s, p) => s.complete({ ok: p.approved }, { n: s.data.n + 1 })).timeout(HOUR, "late"),
      )
      .txState("late", { terminal: true }, (s) => s.complete({ ok: false, late: true }, { n: s.data.n + 1 })),
  });
}

function pLoop(): KindDef {
  const kind = defineKind<In, Data, Out>("p-loop", { initialState: "a", maxTransitions: 3 });
  return () => ({
    kind,
    builder: kind
      .define(init)
      .txState("a", { transitionsTo: ["b"] }, (s) => s.goto("b", { n: s.data.n + 1 }))
      .txState("b", { transitionsTo: ["a"] }, (s) => s.goto("a", { n: s.data.n + 1 })),
  });
}

const failsFirst = (n: number): void => {
  if (n === 1) throw new Error("flaky");
};
const fails = (): void => {
  throw new Error("boom");
};
const declined = (): void => {
  throw fatal("card_declined", new Error("declined"));
};

const KINDS: Readonly<Record<string, KindDef>> = {
  "p-tx": pTx(),
  "p-ext-once": pExternal("p-ext-once", 3, false, failsFirst),
  "p-exhausted": pExternal("p-exhausted", 2, false, fails),
  "p-exhausted-target": pExternal("p-exhausted-target", 2, true, fails),
  "p-fatal": pExternal("p-fatal", 3, false, declined),
  "p-fatal-target": pExternal("p-fatal-target", 3, true, declined),
  "p-sleep": pSleep("p-sleep", HOUR),
  "p-deadline": pSleep("p-deadline", 2 * HOUR, HOUR),
  "p-wait": pWait(),
  "p-loop": pLoop(),
};

// ---- masking --------------------------------------------------------------------------------------

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

const TIME_COLUMNS = new Set(["started_at", "finished_at", "wake_at", "deadline_at", "progress_pushed_at", "cancel_requested_at"]);
const RFC3339 = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g;

class Masker {
  readonly run: string;
  readonly t0: number;

  constructor(run: string, t0: number) {
    this.run = run;
    this.t0 = t0;
  }

  offset(ms: number): string {
    return `+${(ms - this.t0) / 1000}s`;
  }

  text(s: string): string {
    return s
      .split(this.run)
      .join("RUN")
      .replace(RFC3339, (t) => this.offset(Date.parse(t)))
      .replace(/:dl:(\d+)$/, (_m, sec: string) => `:dl:${this.offset(Number(sec) * 1000)}`);
  }

  value(v: Json): Json {
    if (typeof v === "string") return this.text(v);
    if (Array.isArray(v)) return v.map((x) => this.value(x));
    if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, this.value(x)]));
    return v;
  }

  /** A row of text columns; a time column, read as epoch milliseconds, becomes an offset from t0. */
  row(r: Readonly<Record<string, unknown>>): Json {
    const out: Record<string, Json> = {};
    for (const [k, v] of Object.entries(r)) {
      if (v === null || v === undefined) out[k] = null;
      else out[k] = TIME_COLUMNS.has(k) ? this.offset(Number(v)) : this.text(String(v));
    }
    return out;
  }
}

interface OutboxRow {
  readonly type: string;
  readonly message_group: string | null;
  readonly payload: string;
}

function outboxRecord(m: Masker, rows: readonly OutboxRow[]): { wakeJobs: Json[]; pushes: Json[]; events: Json[] } {
  const wakeJobs: Json[] = [];
  const pushes: Json[] = [];
  const events: Json[] = [];
  for (const row of rows) {
    const p = JSON.parse(row.payload) as Record<string, Json>;
    if (row.type === "EVENT") {
      if (p["type"] === CALLER_EVENT) continue;
      const { correlationId: _c, causationId: _ca, deduplicationId: _d, ...e } = p;
      const data = typeof e["data"] === "string" ? (JSON.parse(e["data"]) as Json) : (e["data"] ?? null);
      const context = (Array.isArray(e["contextData"]) ? e["contextData"] : []).map((c) =>
        c !== null && typeof c === "object" && !Array.isArray(c) && c["key"] === "executionId" ? { ...c, value: "(generated)" } : c,
      );
      events.push(m.value({ ...e, data, contextData: context, rowMessageGroup: row.message_group }));
    } else if (row.type === "DISPATCH_JOB") {
      // only these five: the vector compares no other field of a job
      wakeJobs.push(
        m.value({
          idempotencyKey: p["idempotencyKey"] ?? null,
          scheduledFor: p["scheduledFor"] ?? null,
          code: p["code"] ?? null,
          payload: JSON.parse(typeof p["payload"] === "string" ? p["payload"] : "{}") as Json,
          messageGroup: row.message_group,
        }),
      );
    } else {
      const { pushId: _id, ...push } = p;
      pushes.push(m.value({ ...push, messageGroup: row.message_group }));
    }
  }
  return { wakeJobs, pushes, events };
}

// ---- running one ----------------------------------------------------------------------------------

const ms = (c: string): string => `(extract(epoch from ${c})*1000)::bigint::text AS ${c}`;
const RUN_SQL = `SELECT workflow, state, current_state, stage, transitions::text AS transitions,
  state_attempts::text AS state_attempts, dispatch_seq::text AS dispatch_seq, ${ms("started_at")}, ${ms("finished_at")},
  ${ms("wake_at")}, ${ms("deadline_at")}, ${ms("progress_pushed_at")}, ${ms("cancel_requested_at")},
  cancel_reason, error_code, error_step, error_message, output::text AS output, data::text AS data
  FROM fw_workflow_runs WHERE id = $1`;
const TRANSITIONS_SQL = `SELECT seq::text AS seq, state_name, state_kind, outcome, next_state, signal_token,
  attempts::text AS attempts, error_code, error_message, detail::text AS detail, actor_id, ${ms("started_at")}, ${ms("finished_at")},
  duration_ms::text AS duration_ms FROM fw_workflow_transitions WHERE run_id = $1 ORDER BY seq`;
const OUTBOX_SQL = `SELECT type, message_group, payload FROM outbox_messages
  WHERE type IN ('DISPATCH_JOB', 'PUSH', 'EVENT') ORDER BY id`;

const UNITS: Readonly<Record<string, number>> = { ms: 1, s: 1000, m: 60_000, h: HOUR };

function durationMs(text: string): number {
  const m = /^(\d+)(ms|s|m|h)$/.exec(text);
  const unit = m?.[2] === undefined ? undefined : UNITS[m[2]];
  if (m?.[1] === undefined || unit === undefined) throw new Error(`ledger.json: a duration '${text}' this runner does not read`);
  return Number(m[1]) * unit;
}

async function rows(db: Db, sql: string, params: readonly string[] = []): Promise<readonly Record<string, unknown>[]> {
  const r = await db.query(sql, params);
  if (!r.ok) throw new Error(r.error.message);
  return r.value.rows;
}

async function record(adminUrl: string, kindName: string, steps: readonly string[]): Promise<Json> {
  const def = KINDS[kindName];
  if (def === undefined) throw new Error(`ledger.json: kind '${kindName}' is not defined here`);
  const iso = await createIsolatedDatabase(adminUrl);
  try {
    const clock = FakeClock.atIso(T0);
    const app = App.declare({
      name: "orders",
      fs: memoryFileSystem({}),
      env: memoryEnvironment({ APP_ENV: "test", PUSH_TICKET_KEY: TICKET_KEY, WORKFLOW_REPAIR_INTERVAL: "0s" }),
      clock,
      logger: memoryLogger(clock),
    });
    const push = app.module(pushModule([]));
    const workflow = app.module(workflowModule());
    const cfg = await app.configure();
    assert.ok(cfg.ok, JSON.stringify(cfg));
    const boot = cfg.value.boot;
    const mig = await runMigrations(iso.db, [PARTITIONS_MIGRATION_SET, OUTBOX_MIGRATION_SET, WORKFLOW_MIGRATION_SET]);
    assert.ok(mig.ok, JSON.stringify(mig));
    const parts = await buildPartitions({ databases: iso.db, tables: tables(), boot });
    assert.ok(parts.ok, JSON.stringify(parts));
    const pushes = buildPushes({ boot, declared: push });
    assert.ok(pushes.ok, JSON.stringify(pushes));
    const built = await workflow.build(boot, { db: iso.db, partitions: parts.value, pushes: pushes.value.forModules() });
    assert.ok(built.ok, JSON.stringify(built));
    const wf = built.value;
    const keys: string[] = [];
    const { kind, builder } = def(keys);
    const registered = wf.register(builder);
    assert.ok(registered.ok, JSON.stringify(registered));
    assert.ok(wf.deliverTo("orders", "https://orders.example.com/fc/dispatch/workflows").ok);
    const platform = new WorkflowTestPlatform(wf, iso.db, clock);
    const runner = new UseCaseRunner({ db: iso.db, clock, ids: boot.ids, metrics: boot.metrics, logger: boot.logger });
    const events = new Events(boot.ids, clock);
    const cx: Context = createContext({
      client: ClientId.of("acme"),
      correlation: CorrelationId.of("corr-1"),
      principal: { id: PrincipalId.of("usr_1"), kind: "user", permissions: [] },
    });
    // a use case that adds the workflow's plan step to its own plan, as a service's would
    const inUseCase = async (addTo: (p: Plan<DomainEvent>) => Plan<DomainEvent>): Promise<string | undefined> => {
      const uc: UseCase<Record<string, never>, DomainEvent> = {
        name: useCaseName("test-workflow-step"),
        auditData: auditNone(),
        authorize: () => ok(Grant.public()),
        async execute(x) {
          return ok(addTo(emit(events.of(x, eventTypeCode(CALLER_EVENT), "s1", {}))));
        },
      };
      const r = await runner.run(uc, cx, {});
      return r.ok ? undefined : JSON.stringify(r.error);
    };

    const started = wf.start(cx, kind, {});
    assert.ok(started.ok, JSON.stringify(started));
    const id = started.value.id;
    assert.equal(await inUseCase((p) => started.value.addTo(p)), undefined);

    const failures: string[] = [];
    const dispositions: string[] = [];
    for (const step of steps) {
      if (step === "run") {
        const r = await platform.run();
        if (!r.ok) failures.push(`run: ${JSON.stringify(r.error)}`);
      } else if (step.startsWith("advance:")) {
        clock.advanceMs(durationMs(step.slice("advance:".length)));
      } else if (step === "resume") {
        const r = wf.resume(cx, approval.for("k1"), { approved: true });
        const f = r.ok ? await inUseCase((p) => r.value.addTo(p)) : JSON.stringify(r.error);
        if (f !== undefined) failures.push(`resume: ${f}`);
      } else if (step === "cancel") {
        const r = wf.cancel(cx, id, "no longer needed");
        const f = r.ok ? await inUseCase((p) => r.value.addTo(p)) : JSON.stringify(r.error);
        if (f !== undefined) failures.push(`cancel: ${f}`);
      } else if (step === "ghost") {
        const r = await iso.db.execute("UPDATE fw_workflow_runs SET workflow = 'ghost' WHERE id = $1", [id]);
        assert.ok(r.ok, JSON.stringify(r));
      } else if (step === "deliver") {
        const [job] = await platform.jobs();
        if (job === undefined) {
          failures.push("deliver: no job");
          continue;
        }
        // whether or not it is due, with only the job's client and the service principal
        const service = createContext({
          client: ClientId.of(job.clientCode ?? ""),
          correlation: CorrelationId.of(randomUUID()),
          principal: { id: PrincipalId.of(SERVICE_PRINCIPAL), kind: "service", permissions: [] },
        });
        const d = await wf.deliver(service, {
          run: job.run,
          ...(job.seq === undefined ? {} : { seq: job.seq }),
          ...(job.deadline ? { deadline: true } : {}),
        });
        if (d.ok) dispositions.push(`retryInMs=${d.value.retryInMs ?? 0}`);
        else failures.push(`deliver: ${d.error.message}`);
      } else if (step === "lose-deadline-job") {
        // not a step of the vector: the deadline job is lost, so a later wake finds the run past it
        const dl = (await platform.jobs()).find((j) => j.deadline);
        assert.ok(dl !== undefined, "a deadline job");
        platform.dropJob(dl.id);
      } else {
        throw new Error(`ledger.json: a step '${step}' this runner does not read`);
      }
    }

    const m = new Masker(id, Date.parse(T0));
    const [runRow] = await rows(iso.db, RUN_SQL, [id]);
    return {
      run: runRow === undefined ? {} : m.row(runRow),
      transitions: (await rows(iso.db, TRANSITIONS_SQL, [id])).map((r) => m.row(r)),
      ...outboxRecord(m, (await rows(iso.db, OUTBOX_SQL)) as unknown as readonly OutboxRow[]),
      dispositions,
      externalKeys: keys.map((k) => m.text(k)),
      failures,
    };
  } finally {
    await iso.drop();
  }
}

// ---- the tests ------------------------------------------------------------------------------------

describe("conformance/workflows/ledger.json", () => {
  let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
  before(async () => {
    pg = await acquireTestPostgres();
  });
  after(() => {
    pg.release();
  });

  it("defines every kind the vector names, and reads every step it names", () => {
    assert.deepEqual(Object.keys(KINDS).sort(), Object.keys(vec.kinds).sort());
    const known = ["run", "advance:<duration>", "resume", "cancel", "ghost", "deliver"];
    assert.deepEqual(Object.keys(vec.steps).sort(), [...known].sort());
  });

  it("a wake that finds the run past its deadline ends it as the deadline job does (not a vector run)", async () => {
    const got = (await record(pg.baseUrl, "p-deadline", ["run", "lose-deadline-job", "advance:2h", "run"])) as {
      run: Record<string, Json>;
      transitions: Record<string, Json>[];
    };
    const deadline = vec.runs["past-its-deadline"]?.expect as { run: Record<string, Json>; transitions: Record<string, Json>[] };
    assert.equal(got.run["state"], "FAILED");
    assert.equal(got.run["error_code"], "TIMED_OUT");
    assert.equal(got.run["error_step"], null);
    assert.equal(got.run["transitions"], "2");
    assert.equal(got.run["finished_at"], "+7200s");
    // the same ledger as the vector's run, but ended at the wake's time
    assert.deepEqual(
      got.transitions,
      deadline.transitions.map((t) => (t["state_kind"] === "SYSTEM" ? { ...t, started_at: "+7200s", finished_at: "+7200s" } : t)),
    );
  });

  for (const [name, run] of Object.entries(vec.runs)) {
    it(name, async () => {
      assert.deepEqual(await record(pg.baseUrl, run.kind, run.steps), run.expect);
    });
  }
});
