import {
  err,
  ok,
  startupError,
  systemClock,
  type Boot,
  type Clock,
  type Metrics,
  type Result,
  type SpanControl,
  type StartupError,
} from "@seroni/core";
import { connectionTarget, dbPoolGauge, dbPoolWait, dbStatementMetrics, observeStatement, type DbInstrumentation } from "./observe.ts";
import {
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
  /** Timing, spans and the statement tracer of this handle (set by `createDbHandle`). */
  readonly _obs?: DbInstrumentation;
}

/**
 * Active transaction handle, created and finished only by the framework.
 *
 * Every transaction a framework helper hands to application code (`withTransaction`, the use case
 * runner, the workflow engine, a dispatch `once`) is made by `openTx`, and carries `_afterCommit`.
 * A hand-made object with the three statement methods is a `Tx` to the compiler but cannot take
 * part in a joined run (`UseCaseRunner.runJoined`): the runner refuses it.
 */
export interface Tx {
  readonly database: string;
  query(sql: string, params?: readonly SqlValue[]): Promise<Result<SqlRows, DbError>>;
  execute(sql: string, params?: readonly SqlValue[]): Promise<Result<number, DbError>>;
  execSimple(sql: string): Promise<Result<void, DbError>>;
  /**
   * For the framework only; an application never calls it. Hands `fn` to the transaction's owner,
   * which runs it once, in the order queued, after the owner's commit succeeded, and drops it when
   * the owner rolls back or the commit fails. The use case runner queues the after-commit
   * functions of a joined run here. Absent on a transaction whose owner cannot run them.
   * `fn` should not throw: the owner cannot log it (the runner's own functions catch and log).
   */
  readonly _afterCommit?: (fn: () => void | Promise<void>) => void;
}

function instrumentTx(obs: DbInstrumentation, rawTx: SqlTx): Tx {
  return {
    database: obs.database,
    query: (sql, params) => observeStatement(obs, sql, true, () => rawTx.query(sql, params)),
    execute: (sql, params) => observeStatement(obs, sql, true, () => rawTx.execute(sql, params)),
    execSimple: (sql) => observeStatement(obs, sql, true, () => rawTx.execSimple(sql)),
  };
}

/**
 * A transaction a framework owner (the runner, `withTransaction`) opened: statements, then `commit`
 * or `rollback`. It always carries `_afterCommit`: `commit()` runs the queued functions after the
 * database commit succeeded (a function that throws does not stop the rest), and `rollback()` or a
 * failed commit drops them.
 */
export interface OwnedTx extends Tx {
  readonly _afterCommit: (fn: () => void | Promise<void>) => void;
  commit(): Promise<Result<void, DbError>>;
  rollback(): Promise<Result<void, DbError>>;
}

/**
 * Begins a READ COMMITTED transaction whose statements, `BEGIN`, `COMMIT` and `ROLLBACK` are spans
 * and timings like any other (tracing contract section 6.1). For framework transaction owners only.
 *
 * The transaction keeps the queue of after-commit functions that joined runs hand it (see
 * `Tx._afterCommit`): they run, awaited one after another, inside `commit()` once the database has
 * committed, so `commit()` resolves after them.
 */
export async function openTx(db: Db): Promise<Result<OwnedTx, DbError>> {
  const obs = db._obs ?? { database: db.name, clock: db._clock ?? systemClock(), ...(db._tracer !== undefined ? { tracer: db._tracer } : {}) };
  const begun = await observeStatement(obs, "BEGIN", false, () => db._client.begin("read committed"));
  if (!begun.ok) return begun;
  const rawTx = begun.value;
  let queue: (() => void | Promise<void>)[] = [];
  let finished = false;
  return ok({
    ...instrumentTx(obs, rawTx),
    _afterCommit: (fn) => {
      if (!finished) queue.push(fn);
    },
    commit: async () => {
      const res = await observeStatement(obs, "COMMIT", false, () => rawTx.commit());
      const queued = queue;
      queue = [];
      finished = true;
      if (!res.ok) return res;
      for (const fn of queued) {
        try {
          await fn();
        } catch {
          // the owner has no logger; the runner's own functions catch and log before this
        }
      }
      return res;
    },
    rollback: () => {
      queue = [];
      finished = true;
      return observeStatement(obs, "ROLLBACK", false, () => rawTx.rollback());
    },
  });
}

export interface DbHandleOptions {
  readonly tracer?: StatementTracer;
  readonly clock?: Clock;
  /** Registers `fw_db_query_duration_seconds` and `fw_db_query_errors_total`. */
  readonly metrics?: Metrics;
  /** `tracing.database` and friends; without it a statement under an active span is a span. */
  readonly spans?: SpanControl;
  /** The connection URL: its database and host become `db.namespace` and `server.address` on spans. */
  readonly url?: string;
}

export function createDbHandle(name: string, client: SqlClient, opts?: DbHandleOptions): Db {
  const tracer = opts?.tracer;
  const clock = opts?.clock ?? systemClock();
  const stmt = opts?.metrics !== undefined ? dbStatementMetrics(opts.metrics) : undefined;
  const target = opts?.url !== undefined ? connectionTarget(opts.url) : {};
  const obs: DbInstrumentation = {
    database: name,
    clock,
    ...target,
    ...(opts?.metrics !== undefined
      ? { pool: { connections: dbPoolGauge(opts.metrics), stats: () => client.stats() } }
      : {}),
    ...(tracer !== undefined ? { tracer } : {}),
    ...(opts?.spans !== undefined ? { spans: opts.spans } : {}),
    ...(stmt !== undefined ? { durations: stmt.durations, failures: stmt.failures } : {}),
  };
  return {
    name,
    query: (sql, params) => observeStatement(obs, sql, true, () => client.query(sql, params)),
    execute: (sql, params) => observeStatement(obs, sql, true, () => client.execute(sql, params)),
    stats: () => client.stats(),
    _client: client,
    _tracer: tracer,
    _clock: clock,
    _obs: obs,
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
  const txRes = await openTx(db);
  if (!txRes.ok) {
    return err(mapBeginOrCommitErr(txRes.error));
  }
  const tx = txRes.value;
  try {
    const res = await fn(tx);
    if (!res.ok) {
      await tx.rollback();
      return res;
    }
    const commitRes = await tx.commit();
    if (!commitRes.ok) {
      await tx.rollback();
      return err(mapBeginOrCommitErr(commitRes.error));
    }
    return res;
  } catch (thrown: unknown) {
    await tx.rollback();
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
        const client = await factory({
          ...(opts?.boot !== undefined
            ? { onPoolWait: dbPoolWait(opts.boot.metrics, opts.boot.clock, cfg.name) }
            : {}),
          ...cfg.options,
        });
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
          ...(opts?.boot !== undefined ? { metrics: opts.boot.metrics } : {}),
          ...(opts?.boot?.spans !== undefined ? { spans: opts.boot.spans } : {}),
          url: cfg.options.url,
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

/** Whether a table (or other relation), optionally schema-qualified, exists. */
export async function tableExists(db: Db, qualifiedName: string): Promise<Result<boolean, DbError>> {
  const res = await db.query("SELECT to_regclass($1) IS NOT NULL AS found", [qualifiedName]);
  if (!res.ok) return res;
  return ok(res.value.rows[0]?.["found"] === true);
}

/**
 * Fails unless a table exists: for a capability that needs a table on an instance other than the
 * default one, where migrations do not run (database contract section 2). `needer` says who needs
 * it, for the message.
 */
export async function requireTable(
  db: Db,
  qualifiedName: string,
  needer: string,
): Promise<Result<void, StartupError>> {
  const found = await tableExists(db, qualifiedName);
  if (!found.ok) {
    return err(
      startupError([
        {
          module: "database",
          message: `cannot check for table '${qualifiedName}' in database instance '${db.name}': ${found.error.message}`,
        },
      ]),
    );
  }
  if (!found.value) {
    return err(
      startupError([
        {
          module: "database",
          message:
            `${needer} needs table '${qualifiedName}' in database instance '${db.name}', but it does not exist; ` +
            "migrations do not run on this instance, so create the table yourself or use the default database instance",
        },
      ]),
    );
  }
  return ok(undefined);
}
