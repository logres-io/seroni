// What the runners of conformance/workflows/ledger.json and failures.json share: playing a run's steps
// against the engine and masking the record it leaves.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
import { FakeClock, createIsolatedDatabase } from "@seroni/testing";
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
  tables,
  workflowModule,
  type TestJob,
  type WorkflowBuilder,
  type WorkflowKind,
  type Workflows,
} from "../src/index.ts";

const T0 = "2026-12-04T12:00:00.000Z";
const TICKET_KEY = "test-2026-a:5BgJptHbkz4uIeRqgLz3Ws_38Ovwi1uCpSdyW45yMdc"; // conformance/push/tickets.json
export const HOUR = 3_600_000;
/** The test platform's service principal; the vector's end events carry it. */
const SERVICE_PRINCIPAL = "svc_workflowtest";
/** The use case that starts, resumes or cancels emits this event of its own; it is not part of the record. */
const CALLER_EVENT = "orders:test:wf:acted";

// ---- what the kinds share ----------------------------------------------------------------------------------

export type In = Record<string, never>;
export interface Data {
  readonly n: number;
}
export interface Out {
  readonly ok: boolean;
  readonly late?: boolean;
}
export type Kind = WorkflowKind<In, Data, Out>;
export const init = (): Data => ({ n: 0 });
export const approval = defineToken<{ readonly approved: boolean }>("approval");

/** What a run's handlers share with the runner. */
export interface Recorder {
  /** `<attempt>:<key>` of every call of the external state. */
  readonly keys: string[];
  /** The module the kind is registered on. */
  readonly wf: Workflows;
}
/** Builds a kind's definition. */
export type KindDef = (rec: Recorder) => { readonly kind: Kind; readonly builder: WorkflowBuilder<In, Data, Out> };

// ---- masking --------------------------------------------------------------------------------------

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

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
  if (m?.[1] === undefined || unit === undefined) throw new Error(`a duration '${text}' this runner does not read`);
  return Number(m[1]) * unit;
}

export async function rows(db: Db, sql: string, params: readonly string[] = []): Promise<readonly Record<string, unknown>[]> {
  const r = await db.query(sql, params);
  if (!r.ok) throw new Error(r.error.message);
  return r.value.rows;
}

/** What a step of a vector's own works with; it returns the answer to a delivery it made, if any. */
export interface Playing {
  readonly wf: Workflows;
  readonly db: Db;
  readonly clock: FakeClock;
  readonly platform: WorkflowTestPlatform;
  readonly cx: Context;
  /** Every dispatch job written so far, acknowledged or not, in outbox order. */
  everyJob(): Promise<readonly TestJob[]>;
  inUseCase(addTo: (p: Plan<DomainEvent>) => Plan<DomainEvent>): Promise<string | undefined>;
  /** Delivers `job`, whether or not it is due, with only its client and the service principal. */
  deliver(job: TestJob): Promise<void>;
  /** Leaves the run `id` and its outbox rows out of the record. */
  leaveOut(id: string): void;
}

export interface VectorExtras {
  readonly steps?: Readonly<Record<string, (p: Playing) => Promise<void>>>;
  /** Runs once the tables are there, before the run starts. */
  readonly prepare?: (db: Db, wf: Workflows) => Promise<void>;
  /** Members of the record besides those of ledger.json. */
  readonly more?: (db: Db, runId: string) => Promise<Readonly<Record<string, Json>>>;
}

export async function record(adminUrl: string, def: KindDef, steps: readonly string[], extras: VectorExtras = {}): Promise<Json> {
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
    const { kind, builder } = def({ keys, wf });
    const registered = wf.register(builder);
    assert.ok(registered.ok, JSON.stringify(registered));
    await extras.prepare?.(iso.db, wf);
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
    const others: string[] = [];
    const deliver = async (job: TestJob): Promise<void> => {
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
      if (!d.ok) failures.push(`deliver: ${d.error.message}`);
      else if (!others.includes(job.run)) dispositions.push(`retryInMs=${d.value.retryInMs ?? 0}`);
    };
    const playing: Playing = { wf, db: iso.db, clock, platform, cx, inUseCase, deliver, everyJob: () => new WorkflowTestPlatform(wf, iso.db, clock).jobs(), leaveOut: (other) => void others.push(other) };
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
        await deliver(job);
      } else if (step === "lose-deadline-job") {
        // not a step of the vector: the deadline job is lost, so a later wake finds the run past it
        const dl = (await platform.jobs()).find((j) => j.deadline);
        assert.ok(dl !== undefined, "a deadline job");
        platform.dropJob(dl.id);
      } else {
        const own = extras.steps?.[step];
        if (own !== undefined) {
          await own(playing);
          continue;
        }
        throw new Error(`a step '${step}' this runner does not read`);
      }
    }

    const m = new Masker(id, Date.parse(T0));
    const [runRow] = await rows(iso.db, RUN_SQL, [id]);
    const outbox = ((await rows(iso.db, OUTBOX_SQL)) as unknown as readonly OutboxRow[]).filter((r) => !others.some((o) => r.payload.includes(o)));
    return {
      run: runRow === undefined ? {} : m.row(runRow),
      transitions: (await rows(iso.db, TRANSITIONS_SQL, [id])).map((r) => m.row(r)),
      ...outboxRecord(m, outbox),
      dispositions,
      externalKeys: keys.map((k) => m.text(k)),
      failures,
      ...(await extras.more?.(iso.db, id)),
    };
  } finally {
    await iso.drop();
  }
}
