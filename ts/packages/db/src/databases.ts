import {
  err,
  ok,
  startupError,
  systemClock,
  type Boot,
  type Clock,
  type Result,
  type StartupError,
} from "@seroni/core";
import {
  extractSqlOperationName,
  type DbError,
  type PoolStats,
  type SqlClient,
  type SqlClientFactory,
  type SqlClientOptions,
  type SqlRows,
  type SqlTx,
  type SqlValue,
  type StatementTracer,
} from "./sql-client.ts";

/**
 * Public read/write database handle exposed to repositories and read queries.
 * Intentionally does NOT expose `begin()` — transactions are owned by `UseCaseRunner` or `withTransaction`.
 */
export interface Db {
  readonly name: string;
  query(sql: string, params?: readonly SqlValue[]): Promise<Result<SqlRows, DbError>>;
  execute(sql: string, params?: readonly SqlValue[]): Promise<Result<number, DbError>>;
  stats(): PoolStats;
  /** Internal handle for framework transaction owners (UseCaseRunner, migration runner, locks). */
  readonly _client: SqlClient;
  readonly _tracer: StatementTracer | undefined;
  readonly _clock: Clock;
}

/**
 * Active transaction handle, created and finished only by the framework.
 */
export interface Tx {
  readonly database: string;
  query(sql: string, params?: readonly SqlValue[]): Promise<Result<SqlRows, DbError>>;
  execute(sql: string, params?: readonly SqlValue[]): Promise<Result<number, DbError>>;
  execSimple(sql: string): Promise<Result<void, DbError>>;
}

function wrapTracedTx(
  database: string,
  rawTx: SqlTx,
  tracer: StatementTracer | undefined,
  clock: Clock,
): Tx {
  if (!tracer) {
    return {
      database,
      query: (sql, params) => rawTx.query(sql, params),
      execute: (sql, params) => rawTx.execute(sql, params),
      execSimple: (sql) => rawTx.execSimple(sql),
    };
  }
  return {
    database,
    async query(sql, params) {
      const t0 = clock.monotonicMs();
      const res = await rawTx.query(sql, params);
      tracer({
        database,
        sql,
        operation: extractSqlOperationName(sql),
        durationMs: clock.monotonicMs() - t0,
        ok: res.ok,
        ...(res.ok ? {} : { errorKind: res.error.kind }),
      });
      return res;
    },
    async execute(sql, params) {
      const t0 = clock.monotonicMs();
      const res = await rawTx.execute(sql, params);
      tracer({
        database,
        sql,
        operation: extractSqlOperationName(sql),
        durationMs: clock.monotonicMs() - t0,
        ok: res.ok,
        ...(res.ok ? {} : { errorKind: res.error.kind }),
      });
      return res;
    },
    async execSimple(sql) {
      const t0 = clock.monotonicMs();
      const res = await rawTx.execSimple(sql);
      tracer({
        database,
        sql,
        operation: extractSqlOperationName(sql),
        durationMs: clock.monotonicMs() - t0,
        ok: res.ok,
        ...(res.ok ? {} : { errorKind: res.error.kind }),
      });
      return res;
    },
  };
}

export function createDbHandle(
  name: string,
  client: SqlClient,
  opts?: { readonly tracer?: StatementTracer; readonly clock?: Clock },
): Db {
  const tracer = opts?.tracer;
  const clock = opts?.clock ?? systemClock();

  if (!tracer) {
    return {
      name,
      query: (sql, params) => client.query(sql, params),
      execute: (sql, params) => client.execute(sql, params),
      stats: () => client.stats(),
      _client: client,
      _tracer: undefined,
      _clock: clock,
    };
  }

  return {
    name,
    async query(sql, params) {
      const t0 = clock.monotonicMs();
      const res = await client.query(sql, params);
      tracer({
        database: name,
        sql,
        operation: extractSqlOperationName(sql),
        durationMs: clock.monotonicMs() - t0,
        ok: res.ok,
        ...(res.ok ? {} : { errorKind: res.error.kind }),
      });
      return res;
    },
    async execute(sql, params) {
      const t0 = clock.monotonicMs();
      const res = await client.execute(sql, params);
      tracer({
        database: name,
        sql,
        operation: extractSqlOperationName(sql),
        durationMs: clock.monotonicMs() - t0,
        ok: res.ok,
        ...(res.ok ? {} : { errorKind: res.error.kind }),
      });
      return res;
    },
    stats: () => client.stats(),
    _client: client,
    _tracer: tracer,
    _clock: clock,
  };
}

/**
 * Runs a callback inside a READ COMMITTED transaction on `db`.
 * Commits if the callback returns `ok`, rolls back on `err` or thrown error.
 */
export async function withTransaction<T, E>(
  db: Db,
  fn: (tx: Tx) => Promise<Result<T, E>>,
  mapBeginOrCommitErr: (dbErr: DbError) => E,
): Promise<Result<T, E>> {
  const txRes = await db._client.begin("read committed");
  if (!txRes.ok) {
    return err(mapBeginOrCommitErr(txRes.error));
  }
  const rawTx = txRes.value;
  const tx = wrapTracedTx(db.name, rawTx, db._tracer, db._clock);
  try {
    const res = await fn(tx);
    if (!res.ok) {
      await rawTx.rollback();
      return res;
    }
    const commitRes = await rawTx.commit();
    if (!commitRes.ok) {
      await rawTx.rollback();
      return err(mapBeginOrCommitErr(commitRes.error));
    }
    return res;
  } catch (thrown: unknown) {
    await rawTx.rollback();
    throw thrown;
  }
}

export interface DatabaseInstanceConfig {
  readonly name: string;
  readonly options: SqlClientOptions;
  readonly migrate?: boolean;
}

export class Databases {
  readonly #instances = new Map<string, { readonly db: Db; readonly migrate: boolean }>();
  readonly #defaultName: string;

  constructor(
    entries: readonly { readonly name: string; readonly db: Db; readonly migrate?: boolean }[],
    defaultName?: string,
  ) {
    if (entries.length === 0) {
      throw new Error("Databases requires at least one instance");
    }
    for (const e of entries) {
      this.#instances.set(e.name, { db: e.db, migrate: e.migrate ?? true });
    }
    this.#defaultName = defaultName ?? entries[0]!.name;
    if (!this.#instances.has(this.#defaultName)) {
      throw new Error(`Default database instance '${this.#defaultName}' does not exist`);
    }
  }

  static async connect(
    configs: readonly DatabaseInstanceConfig[],
    factory: SqlClientFactory,
    opts?: {
      readonly defaultName?: string;
      readonly boot?: Boot;
      readonly tracer?: StatementTracer;
    },
  ): Promise<Result<Databases, StartupError>> {
    if (configs.length === 0) {
      return err(startupError(["database: at least one database instance must be configured"]));
    }
    const connected: { name: string; db: Db; client: SqlClient; migrate: boolean }[] = [];
    const problems: string[] = [];

    for (const cfg of configs) {
      try {
        const client = await factory(cfg.options);
        const pingRes = await client.ping();
        if (!pingRes.ok) {
          await client.close();
          problems.push(
            `cannot connect to database instance '${cfg.name}': ${pingRes.error.message}`,
          );
          continue;
        }
        const db = createDbHandle(cfg.name, client, {
          ...(opts?.tracer !== undefined ? { tracer: opts.tracer } : {}),
          ...(opts?.boot?.clock !== undefined ? { clock: opts.boot.clock } : {}),
        });
        connected.push({ name: cfg.name, db, client, migrate: cfg.migrate ?? true });
      } catch (e: unknown) {
        problems.push(
          `cannot connect to database instance '${cfg.name}': ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }

    if (problems.length > 0) {
      for (const c of connected) {
        await c.client.close();
      }
      return err(startupError(problems));
    }

    const dbs = new Databases(
      connected.map((c) => ({ name: c.name, db: c.db, migrate: c.migrate })),
      opts?.defaultName,
    );

    if (opts?.boot) {
      for (const c of connected) {
        opts.boot.health.add(`database:${c.name}`, "critical", async () => {
          const p = await c.client.ping();
          return p.ok ? { status: "up" } : { status: "down", reason: p.error.kind };
        });
      }
      opts.boot.onShutdown("databases", async () => {
        await dbs.close();
      });
    }

    return ok(dbs);
  }

  get(name: string): Db | undefined {
    return this.#instances.get(name)?.db;
  }

  defaultDb(): Db {
    return this.#instances.get(this.#defaultName)!.db;
  }

  shouldMigrateDefault(): boolean {
    return this.#instances.get(this.#defaultName)!.migrate;
  }

  async close(): Promise<void> {
    for (const entry of this.#instances.values()) {
      await entry.db._client.close();
    }
  }
}
