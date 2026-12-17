import {
  App,
  ClientId,
  CorrelationId,
  PrincipalId,
  createContext,
  err,
  eventTypeCode,
  ok,
  useCaseName,
  type Boot,
  type Context,
  type Logger,
  type Result,
} from "@seroni/core";
import { createDbHandle, runMigrations, type Db } from "@seroni/db";
import { createSqlClient } from "@seroni/runtime";
import { PARTITIONS_MIGRATION_SET, buildPartitions } from "@seroni/partitions";
import { FakeClock, createIsolatedDatabase, type IsolatedDatabase } from "@seroni/testing";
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
  type UseCaseError,
} from "@seroni/usecase";
import {
  WORKFLOW_MIGRATION_SET,
  WorkflowTestPlatform,
  tables,
  workflowModule,
  type BuildWorkflowsOptions,
  type Workflows,
} from "../src/index.ts";

export const T0_ISO = "2026-12-04T12:00:00.000Z";
export const HOUR = 3_600_000;

export interface LogEntry {
  readonly level: string;
  readonly msg: string;
  readonly fields?: Readonly<Record<string, unknown>> | undefined;
}

export function captureLogger(): { readonly logger: Logger; readonly entries: LogEntry[]; text(): string } {
  const entries: LogEntry[] = [];
  const push = (level: string, msg: string, fields?: Readonly<Record<string, unknown>>): void => {
    entries.push({ level, msg, fields });
  };
  const logger: Logger = {
    debug: (m, f) => push("debug", m, f),
    info: (m, f) => push("info", m, f),
    warn: (m, f) => push("warn", m, f),
    error: (m, f) => push("error", m, f),
  };
  return { logger, entries, text: () => JSON.stringify(entries) };
}

export function makeCtx(client: string, principal = "usr_tester", corr = "corr-1"): Context {
  return createContext({
    client: ClientId.of(client),
    correlation: CorrelationId.of(corr),
    principal: { id: PrincipalId.of(principal), kind: "user", permissions: [] },
  });
}

export interface Rig {
  readonly iso: IsolatedDatabase;
  readonly db: Db;
  readonly clock: FakeClock;
  readonly boot: Boot;
  readonly workflows: Workflows;
  readonly platform: WorkflowTestPlatform;
  readonly runner: UseCaseRunner;
  readonly events: Events;
  readonly logs: ReturnType<typeof captureLogger>;
  /** Runs a use case whose plan the callback builds; the plan always carries an `app:test:thing:happened` event. */
  runPlan(ctx: Context, build: (cx: Context, ev: DomainEvent) => Result<Plan<DomainEvent>, UseCaseError>): Promise<Result<unknown, UseCaseError>>;
  count(sql: string, params?: readonly (string | number)[]): Promise<number>;
  rowsOf(sql: string, params?: readonly (string | number)[]): Promise<readonly Record<string, unknown>[]>;
  close(): Promise<void>;
}

export interface RigOptions {
  readonly env?: Readonly<Record<string, string>>;
  readonly build?: BuildWorkflowsOptions;
  readonly register?: (w: Workflows) => void;
  readonly skipDeliverTo?: boolean;
  readonly noPartitionTables?: boolean;
  /** A second process: its own module instance and its own connections over the other rig's database and clock. */
  readonly over?: Rig;
}

async function secondProcess(iso: IsolatedDatabase): Promise<IsolatedDatabase> {
  const client = await createSqlClient({ url: iso.url, maxConnections: 4 });
  return { ...iso, client, db: createDbHandle("test", client), drop: () => client.close() };
}

export const TARGET = "https://orders.test/fc/dispatch/workflows";

export async function buildRig(
  pgAdminUrl: string,
  opts: RigOptions = {},
): Promise<Result<Rig, { readonly problems: readonly { readonly message: string; readonly key?: string | undefined }[] }>> {
  const iso = opts.over === undefined ? await createIsolatedDatabase(pgAdminUrl) : await secondProcess(opts.over.iso);
  const clock = opts.over?.clock ?? FakeClock.atIso(T0_ISO);
  const logs = captureLogger();
  const envMap = new Map<string, string>([
    ["APP_ENV", "test"],
    ["WORKFLOW_REPAIR_INTERVAL", "0s"],
  ]);
  for (const [k, v] of Object.entries(opts.env ?? {})) envMap.set(k, v);

  const declaring = App.declare({
    name: "orders",
    clock,
    logger: logs.logger,
    env: { get: (k) => envMap.get(k) },
    fs: {
      readText: async () => ({ ok: false, error: "not-found" }),
      readBytes: async () => ({ ok: false, error: "not-found" }),
      listFiles: async () => ({ ok: false, error: "not-found" }),
      exists: async () => false,
    } as never,
  });
  const declared = declaring.module(workflowModule());
  const cfg = await declaring.configure();
  if (!cfg.ok) {
    await iso.drop();
    return err({ problems: cfg.error.problems });
  }
  const boot = cfg.value.boot;

  const mig = opts.over !== undefined ? ok(undefined) : await runMigrations(iso.db, [PARTITIONS_MIGRATION_SET, OUTBOX_MIGRATION_SET, WORKFLOW_MIGRATION_SET]);
  if (!mig.ok) {
    await iso.drop();
    return err({ problems: mig.error.problems });
  }
  if (opts.over === undefined) await iso.db.execute("CREATE TABLE test_notes (id SERIAL PRIMARY KEY, run_id TEXT, note TEXT)");

  const part = await buildPartitions({
    databases: iso.db,
    tables: opts.noPartitionTables === true ? [] : tables(),
    boot,
  });
  if (!part.ok) {
    await iso.drop();
    return err({ problems: part.error.problems });
  }

  const built = await declared.build(boot, { db: iso.db, partitions: part.value, ...(opts.build ?? {}) });
  if (!built.ok) {
    await iso.drop();
    return err({ problems: built.error.problems });
  }
  const workflows = built.value;
  try {
    opts.register?.(workflows);
  } catch (e) {
    await iso.drop();
    throw e;
  }
  if (opts.skipDeliverTo !== true && opts.build?.localDelivery !== true) {
    const bound = workflows.deliverTo("orders", TARGET);
    if (!bound.ok) throw new Error(bound.error);
  }

  const runner = new UseCaseRunner({ db: iso.db, clock, ids: boot.ids, metrics: boot.metrics, logger: boot.logger });
  const events = new Events(boot.ids, clock);
  const platform = new WorkflowTestPlatform(workflows, iso.db, clock);

  const rowsOf = async (sql: string, params: readonly (string | number)[] = []): Promise<readonly Record<string, unknown>[]> => {
    const r = await iso.db.query(sql, params);
    if (!r.ok) throw new Error(r.error.message);
    return r.value.rows;
  };

  return ok({
    iso,
    db: iso.db,
    clock,
    boot,
    workflows,
    platform,
    runner,
    events,
    logs,
    async runPlan(ctx, build) {
      const uc: UseCase<Record<string, never>, DomainEvent> = {
        name: useCaseName("workflow-test"),
        auditData: auditNone(),
        authorize: () => ok(Grant.public()),
        async execute(cx) {
          const ev = events.of(cx, eventTypeCode("orders:test:thing:happened"), "t1", {});
          const plan = build(cx, ev);
          return plan;
        },
      };
      const r = await runner.run(uc, ctx, {});
      return r;
    },
    async count(sql, params = []) {
      const r = await rowsOf(sql, params);
      return Number(r[0]?.["n"] ?? 0);
    },
    rowsOf,
    async close() {
      await iso.drop();
    },
  });
}

export { emit };
