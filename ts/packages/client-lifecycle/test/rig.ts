import assert from "node:assert/strict";
import {
  App,
  ClientId,
  CorrelationId,
  PrincipalId,
  createContext,
  err,
  instantFromMillis,
  permission,
  type Boot,
  type Context,
  type EnvironmentPort,
  type FileSystemPort,
} from "@seroni/core";
import { runMigrations, type Db, type SqlRow } from "@seroni/db";
import { LONGRUN_MIGRATION_SET, longRunModule, table, type Runs } from "@seroni/longrun";
import type { ObjectStores } from "@seroni/objectstore";
import { PARTITIONS_MIGRATION_SET, buildPartitions, dropAfter } from "@seroni/partitions";
import { FakeClock, createIsolatedDatabase, type IsolatedDatabase } from "@seroni/testing";
import { OUTBOX_MIGRATION_SET, UseCaseRunner } from "@seroni/usecase";
import {
  CLIENT_LIFECYCLE_MIGRATION_SET,
  ClientLifecycleModule,
  ClientLifecycleTestPlatform,
  ClientRegistry,
  withOperatorTier,
  type Client,
  type ClientLifecycleDeclared,
  type ClientRegistryBuilder,
} from "../src/index.ts";

export const DAY_MS = 24 * 3600 * 1000;

export const EMPTY_FS: FileSystemPort = {
  readText: async () => err("not-found"),
  readBytes: async () => err("not-found"),
  exists: async () => false,
  listFiles: async () => err("not-found"),
};

export function envPort(vars: Record<string, string>): EnvironmentPort {
  return { get: (name: string) => vars[name] };
}

export function userContext(client: ClientId, perms: readonly string[] = []): Context {
  return createContext({
    client,
    correlation: CorrelationId.of("cor_test_user"),
    principal: { id: PrincipalId.of("usr_1"), kind: "user", permissions: perms.map(permission) },
  });
}

export function operatorContext(client: ClientId, perms: readonly string[] = []): Context {
  return withOperatorTier(
    createContext({
      client,
      correlation: CorrelationId.of("cor_test_op"),
      principal: { id: PrincipalId.of("op_admin"), kind: "user", permissions: perms.map(permission) },
    }),
  );
}

export async function freshDatabase(baseUrl: string): Promise<IsolatedDatabase> {
  const isolated = await createIsolatedDatabase(baseUrl);
  const migrated = await runMigrations(isolated.db, [
    PARTITIONS_MIGRATION_SET,
    OUTBOX_MIGRATION_SET,
    LONGRUN_MIGRATION_SET,
    CLIENT_LIFECYCLE_MIGRATION_SET,
  ]);
  assert.ok(migrated.ok, JSON.stringify(migrated));
  return isolated;
}

/** What a process of the application builds before its registry: over one database, as often as there are processes. */
export interface Process {
  readonly boot: Boot;
  readonly declared: ClientLifecycleDeclared;
  readonly clock: FakeClock;
  readonly db: Db;
  readonly runs: Runs;
  readonly runner: UseCaseRunner;
  /** A builder with the database, the runner and the long-run module given. */
  registry(): ClientRegistryBuilder;
  /** Moves the clock and makes the partitions that the maintenance loop would have made meanwhile. */
  advance(ms: number): Promise<void>;
}

export async function bootApp(
  db: Db,
  opts: {
    readonly env?: Record<string, string>;
    readonly clock?: FakeClock;
    readonly runStores?: ObjectStores;
  } = {},
): Promise<Process> {
  const clock = opts.clock ?? FakeClock.atIso("2026-12-04T09:00:00Z");
  const declaring = App.declare({
    name: "orders",
    fs: EMPTY_FS,
    env: envPort({ APP_ENV: "test", LONGRUN_REPAIR_INTERVAL: "0s", ...(opts.env ?? {}) }),
    clock,
  });
  const declared = declaring.module(ClientLifecycleModule);
  const longRuns = declaring.module(longRunModule());
  const configured = await declaring.configure();
  assert.ok(configured.ok, JSON.stringify(configured));
  const { boot } = configured.value;
  const partitions = await buildPartitions({ databases: db, tables: [table(dropAfter(90 * DAY_MS))], boot });
  assert.ok(partitions.ok, JSON.stringify(partitions));
  const runs = await longRuns.build(boot, {
    db,
    partitions: partitions.value,
    ...(opts.runStores !== undefined ? { stores: opts.runStores } : {}),
  });
  assert.ok(runs.ok, JSON.stringify(runs));
  const runner = new UseCaseRunner({ db, clock, ids: boot.ids, metrics: boot.metrics, logger: boot.logger });
  return {
    boot,
    declared,
    clock,
    db,
    runs: runs.value,
    runner,
    registry: () => ClientRegistry.builder().declared(declared).db(db).longRuns(runs.value).runner(runner),
    async advance(ms) {
      clock.advanceMs(ms);
      const pass = await partitions.value.pass();
      assert.ok(pass.ok, JSON.stringify(pass));
    },
  };
}

export async function buildRegistry(builder: ClientRegistryBuilder, boot: Boot): Promise<ClientRegistry> {
  const built = await builder.build(boot);
  assert.ok(built.ok, JSON.stringify(built));
  return built.value;
}

export function platformOf(p: Process, registry: ClientRegistry): ClientLifecycleTestPlatform {
  const made = ClientLifecycleTestPlatform.create({ registry, db: p.db, clock: p.clock, application: "orders" });
  assert.ok(made.ok, JSON.stringify(made));
  return made.value;
}

/** Delivers until nothing is due; fails the test on an error. */
export async function settle(platform: ClientLifecycleTestPlatform): Promise<number> {
  const ran = await platform.run();
  assert.ok(ran.ok, JSON.stringify(ran));
  return ran.value;
}

export async function stateOf(registry: ClientRegistry, client: ClientId): Promise<Client> {
  registry.forget(client);
  const row = await registry.state(client);
  assert.ok(row.ok && row.value !== undefined, JSON.stringify(row));
  return row.value;
}

export function inDays(clock: FakeClock, days: number): ReturnType<typeof instantFromMillis> {
  return instantFromMillis(clock.now() + days * DAY_MS);
}

export async function rows(db: Db, sql: string, args: readonly string[] = []): Promise<readonly SqlRow[]> {
  const res = await db.query(sql, args);
  assert.ok(res.ok, JSON.stringify(res));
  return res.value.rows;
}

export async function count(db: Db, from: string, args: readonly string[] = []): Promise<number> {
  return Number((await rows(db, `SELECT count(*)::int AS n FROM ${from}`, args))[0]?.["n"]);
}
