import assert from "node:assert/strict";
import {
  App,
  ClientId,
  CorrelationId,
  PrincipalId,
  createContext,
  eventTypeCode,
  ok,
  permission,
  useCaseName,
  type Boot,
  type Context,
  type Logger,
  type Result,
} from "@seroni/core";
import { runMigrations, withTransaction, type Db, type SqlRow, type Tx } from "@seroni/db";
import { TestClient, compileApp, type ContextResolver } from "@seroni/http";
import { ObjectStores, ObjectStoresModule, memoryStore } from "@seroni/objectstore";
import { PARTITIONS_MIGRATION_SET, buildPartitions, dropAfter, type Partitions } from "@seroni/partitions";
import { FakeClock, createIsolatedDatabase, type IsolatedDatabase } from "@seroni/testing";
import {
  Events,
  Grant,
  OUTBOX_MIGRATION_SET,
  UseCaseRunner,
  auditNone,
  emit,
  type DomainEvent,
  type UseCase,
  type UseCaseError,
} from "@seroni/usecase";
import {
  LONGRUN_MIGRATION_SET,
  LongRunTestPlatform,
  defineKind,
  longRunModule,
  table,
  type BuildRunsOptions,
  type Kind,
  type RunPush,
  type RunPushes,
  type Run,
  type Runs,
  type Step,
  type StepFunction,
} from "../src/index.ts";

export const T0_ISO = "2026-12-04T12:00:00.000Z";
export const READ_ALL = permission("orders:long-runs:read-all");
export const CANCEL_ALL = permission("orders:long-runs:cancel-all");

export interface ExportParams {
  readonly pages: number;
}
export interface ExportCheckpoint {
  readonly page: number;
}
export interface ExportResult {
  readonly rows: number;
}

export const exportKind: Kind<ExportParams, ExportCheckpoint, ExportResult> = defineKind(
  "orders-export",
  { initialCheckpoint: () => ({ page: 0 }), maxActive: 2, stepAttempts: 3 },
);

export type ExportStep = Step<ExportParams, ExportCheckpoint, ExportResult>;

export function ctxOf(
  client: string,
  principal: string | undefined,
  permissions: readonly string[] = [],
  corr = "corr-1",
): Context {
  return createContext({
    client: ClientId.of(client),
    correlation: CorrelationId.of(corr),
    ...(principal !== undefined
      ? { principal: { id: PrincipalId.of(principal), kind: "user" as const, permissions: permissions as never } }
      : {}),
  });
}

export const acmeAnn = (): Context => ctxOf("acme", "usr_ann");
export const acmeBob = (): Context => ctxOf("acme", "usr_bob");
export const acmeAdmin = (): Context =>
  ctxOf("acme", "usr_admin", [READ_ALL as string, CANCEL_ALL as string]);
export const globexAnn = (): Context => ctxOf("globex", "usr_ann");

export interface LogLine {
  readonly level: string;
  readonly msg: string;
  readonly fields: unknown;
}

/** Writes each push as a `test_pushes` row in the caller's transaction, as the push module writes its `PUSH` row. */
export class FakePushes implements RunPushes {
  readonly application = "orders";
  readonly pushes: RunPush[] = [];
  failNext = false;

  async publish(tx: Tx, _ctx: Context, push: RunPush): Promise<Result<void, { message: string }>> {
    if (this.failNext) {
      this.failNext = false;
      return { ok: false, error: { message: "the push store is down" } };
    }
    const wrote = await tx.execute("INSERT INTO test_pushes (topic, type) VALUES ($1, $2)", [push.topic, push.type]);
    if (!wrote.ok) return { ok: false, error: { message: wrote.error.message } };
    this.pushes.push(push);
    return ok(undefined);
  }
}

export interface RigOptions {
  readonly env?: Readonly<Record<string, string>>;
  readonly local?: boolean;
  readonly pushes?: boolean;
  readonly stores?: boolean;
  readonly signed?: boolean;
  readonly build?: Partial<BuildRunsOptions>;
  readonly noTable?: boolean;
  readonly noHandler?: boolean;
  readonly kind?: Kind<ExportParams, ExportCheckpoint, ExportResult>;
  readonly module?: Parameters<typeof longRunModule>[0];
  readonly skipTarget?: boolean;
}

export interface Rig {
  readonly iso: IsolatedDatabase;
  readonly db: Db;
  readonly clock: FakeClock;
  readonly boot: Boot;
  readonly runs: Runs;
  readonly runner: UseCaseRunner;
  readonly events: Events;
  readonly platform: LongRunTestPlatform;
  readonly pushes: FakePushes;
  readonly stores: ObjectStores | undefined;
  readonly partitions: Partitions;
  readonly kind: Kind<ExportParams, ExportCheckpoint, ExportResult>;
  readonly logs: LogLine[];
  stepFn: StepFunction<ExportParams, ExportCheckpoint, ExportResult>;
  /** Starts an export for `ctx` the way a use case does: the start is one step of the plan. */
  startExport(ctx: Context, pages: number): Promise<Result<string, UseCaseError>>;
  rows(sql: string, args?: readonly unknown[]): Promise<readonly SqlRow[]>;
  count(sql: string, args?: readonly unknown[]): Promise<number>;
  endEvents(id?: string): Promise<readonly { type: string; payload: Record<string, unknown> }[]>;
  close(): Promise<void>;
  /** The run as the application reads it. */
  run(ctx: Context, id: string): Promise<Run>;
  logText(): string;
}

/** A page-by-page export: each step reads one page, writes a row, and continues until `pages`. */
export function exportStep(rig: () => Rig): StepFunction<ExportParams, ExportCheckpoint, ExportResult> {
  return async (_ctx, s) => {
    const next = s.checkpoint.page + 1;
    const wrote = await s.tx.execute("INSERT INTO export_pages (run, page) VALUES ($1, $2)", [s.run, next]);
    if (!wrote.ok) throw new Error(wrote.error.message);
    void rig;
    if (next >= s.params.pages) return s.done({ rows: next * 100 });
    return s.continue({ page: next }, { done: next, total: s.params.pages });
  };
}

let adminUrl = "";
export function setAdminUrl(u: string): void {
  adminUrl = u;
}

export async function buildRig(opts: RigOptions = {}): Promise<Rig> {
  const iso = await createIsolatedDatabase(adminUrl);
  const clock = FakeClock.atIso(T0_ISO);
  const logs: LogLine[] = [];
  const logger: Logger = {
    debug: (m, f) => logs.push({ level: "debug", msg: m, fields: f }),
    info: (m, f) => logs.push({ level: "info", msg: m, fields: f }),
    warn: (m, f) => logs.push({ level: "warn", msg: m, fields: f }),
    error: (m, f) => logs.push({ level: "error", msg: m, fields: f }),
  };
  const env = new Map<string, string>([["APP_ENV", "test"]]);
  for (const [k, v] of Object.entries(opts.env ?? {})) env.set(k, v);
  const declaring = App.declare({
    name: "orders",
    clock,
    logger,
    env: { get: (k) => env.get(k) },
    fs: {
      readText: async () => ({ ok: false, error: "not-found" }),
      readBytes: async () => ({ ok: false, error: "not-found" }),
      exists: async () => false,
      listFiles: async () => ({ ok: false, error: "not-found" }),
    },
  });
  const objDeclared = opts.stores ? declaring.module(ObjectStoresModule) : undefined;
  const declared = declaring.module(
    longRunModule({ readAll: READ_ALL, cancelAll: CANCEL_ALL, ...(opts.module ?? {}) }),
  );
  const cfg = await declaring.configure();
  if (!cfg.ok) {
    await iso.drop();
    throw new Error(`configure: ${JSON.stringify(cfg.error.problems)}`);
  }
  const boot = cfg.value.boot;
  const mig = await runMigrations(iso.db, [PARTITIONS_MIGRATION_SET, OUTBOX_MIGRATION_SET, LONGRUN_MIGRATION_SET]);
  assert.ok(mig.ok, mig.ok ? "" : JSON.stringify(mig.error));
  const ddl = await withTransaction(iso.db, async (tx) =>
    tx.execSimple(
      "CREATE TABLE export_pages (run text NOT NULL, page int NOT NULL, PRIMARY KEY (run, page)); " +
        "CREATE TABLE test_pushes (topic text NOT NULL, type text NOT NULL)",
    ),
    (e) => e,
  );
  assert.ok(ddl.ok);
  const part = await buildPartitions({
    databases: iso.db,
    tables: opts.noTable ? [] : [table(dropAfter(30 * 24 * 3_600_000))],
    boot,
  });
  assert.ok(part.ok, part.ok ? "" : JSON.stringify(part.error));
  let stores: ObjectStores | undefined;
  if (opts.stores && objDeclared !== undefined) {
    const b = await ObjectStores.builder()
      .declared(objDeclared)
      .store("results", memoryStore({ clock }))
      .defaultStore("results")
      .build(boot);
    assert.ok(b.ok, b.ok ? "" : JSON.stringify(b.error));
    stores = b.value;
  }
  const pushes = new FakePushes();
  const built = await declared.build(boot, {
    db: iso.db,
    partitions: part.value,
    ...(opts.pushes ? { pushes } : {}),
    ...(stores !== undefined ? { stores } : {}),
    ...(opts.signed ? { signedResults: true } : {}),
    ...(opts.local ? { localDelivery: true } : {}),
    ...(opts.build ?? {}),
  });
  if (!built.ok) {
    await iso.drop();
    throw new Error(`build: ${JSON.stringify(built.error.problems)}`);
  }
  const runs = built.value;
  const kind = opts.kind ?? exportKind;
  let rigRef: Rig | undefined;
  const step = exportStep(() => rigRef!);
  if (!opts.noHandler) {
    const h = runs.handle(kind, (c, s) => rigRef!.stepFn(c, s));
    assert.ok(h.ok, h.ok ? "" : JSON.stringify(h.error));
  }
  if (!opts.local && !opts.skipTarget) {
    const t = runs.deliverTo("orders", "https://orders.example.test/fc/dispatch/long-runs");
    assert.ok(t.ok, t.ok ? "" : t.error);
  }
  const runner = new UseCaseRunner({ db: iso.db, clock, ids: boot.ids, metrics: boot.metrics, logger });
  const rows = async (sql: string, args: readonly unknown[] = []): Promise<readonly SqlRow[]> => {
    const res = await iso.db.query(sql, args as never);
    assert.ok(res.ok, res.ok ? "" : res.error.message);
    return res.value.rows;
  };
  const events = new Events(boot.ids, clock);
  const rig: Rig = {
    iso,
    db: iso.db,
    clock,
    boot,
    runs,
    runner,
    events,
    platform: new LongRunTestPlatform(runs, iso.db),
    pushes,
    stores,
    partitions: part.value,
    kind,
    logs,
    stepFn: step,
    async startExport(ctx, pages) {
      let id = "";
      const uc: UseCase<{ pages: number }, DomainEvent> = {
        name: useCaseName("request-export"),
        auditData: auditNone(),
        authorize: () => ok(Grant.public()),
        async execute(cx) {
          const started = runs.start(cx, kind, { pages });
          if (!started.ok) return started;
          id = started.value.id;
          const ev = events.of(cx, eventTypeCode("orders:export:export:requested"), id, { run: id });
          return ok(started.value.addTo(emit(ev)));
        },
      };
      const res = await runner.run(uc, ctx, { pages });
      return res.ok ? ok(id) : res;
    },
    rows,
    async count(sql, args = []) {
      const r = await rows(sql, args);
      return Number(r[0]?.["n"] ?? 0);
    },
    async endEvents(id) {
      const r = await rows("SELECT payload::text AS p FROM outbox_messages WHERE type = 'EVENT' ORDER BY id");
      return r
        .map((x) => JSON.parse(String(x["p"])) as Record<string, unknown>)
        .filter((p) => String(p["type"]).endsWith(":long-run:run:ended"))
        .filter((p) => id === undefined || p["subject"] === `long-run.run.${id}`)
        .map((p) => ({ type: String(p["type"]), payload: p }));
    },
    async close() {
      await boot.background.stopAll(1000);
      await stores?.close();
      await iso.drop();
    },
    async run(ctx, id) {
      const r = await runs.read(ctx, id);
      assert.ok(r.ok);
      assert.ok(r.value !== undefined, `run ${id} not found`);
      return r.value;
    },
    logText() {
      return logs.map((l) => `${l.level} ${l.msg} ${JSON.stringify(l.fields)}`).join("\n");
    },
  };
  rigRef = rig;
  return rig;
}

export const resolver: ContextResolver = {
  async resolve(req) {
    const who = req.headers.get("x-test-user");
    const client = req.headers.get("x-test-client") ?? "acme";
    const perms = (req.headers.get("x-test-perms") ?? "").split(",").filter((p) => p !== "");
    return ok(ctxOf(client, who ?? undefined, perms));
  },
};

export function httpClient(rig: Rig): TestClient {
  const app = compileApp({
    routes: rig.runs.routes(),
    resolver,
    clock: rig.clock,
    ids: rig.boot.ids,
    metrics: rig.boot.metrics,
    logger: rig.boot.logger,
  });
  assert.ok(app.ok, app.ok ? "" : JSON.stringify(app.error));
  return new TestClient(app.value.handler);
}
