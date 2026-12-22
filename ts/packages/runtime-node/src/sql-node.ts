import postgres from "postgres";
import { err, ok, type Result } from "@seroni/core";
import {
  mapPostgresError,
  normalizePostgresUrl,
  translateQuestionPlaceholders,
  type DbError,
  type PoolStats,
  type SqlClient,
  type SqlClientOptions,
  type SqlRow,
  type SqlRows,
  type SqlTx,
  type SqlValue,
} from "@seroni/db";

type PostgresJsResult = Array<Record<string, unknown>> & { count?: number; command?: string };

/** The part of a postgres.js connection used here: it calls `onclose` when the connection has ended. */
interface PostgresJsConnection {
  onclose?: (() => void) | null;
}

interface PostgresJsReserved {
  unsafe(
    sql: string,
    params?: unknown[],
    opts?: { simple?: boolean; onexecute?: (connection: PostgresJsConnection) => boolean },
  ): Promise<PostgresJsResult>;
  release(): void;
}

interface PostgresJsClient {
  unsafe(sql: string, params?: unknown[], opts?: { simple?: boolean }): Promise<PostgresJsResult>;
  reserve(): Promise<PostgresJsReserved>;
  end(opts?: { timeout?: number }): Promise<void>;
}

function normalizeParam(v: SqlValue): unknown {
  if (typeof v === "bigint") return v.toString();
  if (Array.isArray(v)) return v.map((item) => normalizeParam(item));
  return v;
}

function normalizeRow(row: Record<string, unknown>): SqlRow {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (typeof v === "bigint") {
      out[k] = v.toString();
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * A reserved connection and whether the server has ended it. postgres.js has then already put the
 * connection back with the closed ones: a statement sent on it would never be answered, and
 * `release` would hand the dead connection to the next caller, so neither may happen. `onDone` is
 * called once, at the release or at that end, whichever comes first.
 */
class Reserved {
  readonly #conn: PostgresJsReserved;
  readonly #onDone: () => void;
  #ended = false;
  #released = false;

  constructor(conn: PostgresJsReserved, onDone: () => void) {
    this.#conn = conn;
    this.#onDone = onDone;
  }

  /** The first statement; it also starts watching for the end of the connection. */
  begin(sql: string): Promise<PostgresJsResult> {
    return this.#conn.unsafe(sql, [], {
      onexecute: (connection) => {
        connection.onclose = () => {
          if (this.#ended || this.#released) return;
          this.#ended = true;
          this.#onDone();
        };
        return true;
      },
    });
  }

  unsafe(sql: string, params?: unknown[], opts?: { simple?: boolean }): Promise<PostgresJsResult> {
    if (this.#ended) {
      return Promise.reject(
        Object.assign(new Error("the database ended the connection"), { code: "CONNECTION_CLOSED" }),
      );
    }
    return this.#conn.unsafe(sql, params, opts);
  }

  release(): void {
    if (this.#ended || this.#released) return;
    this.#released = true;
    this.#conn.release();
    this.#onDone();
  }
}

/** The statement for the driver. One without parameters has no placeholder, so its `?` is an operator. */
function numbered(sql: string, params: readonly SqlValue[]): string {
  return params.length === 0 ? sql : translateQuestionPlaceholders(sql);
}

class PostgresJsTx implements SqlTx {
  readonly #conn: Reserved;
  #finished = false;

  constructor(conn: Reserved) {
    this.#conn = conn;
  }

  async query(sql: string, params: readonly SqlValue[] = []): Promise<Result<SqlRows, DbError>> {
    try {
      const pgSql = numbered(sql, params);
      const bound = params.map(normalizeParam);
      const res = await this.#conn.unsafe(pgSql, bound);
      const rows = Array.from(res, normalizeRow);
      return ok({ rows, rowCount: res.count ?? rows.length });
    } catch (e: unknown) {
      return err(mapPostgresError(e));
    }
  }

  async execute(sql: string, params: readonly SqlValue[] = []): Promise<Result<number, DbError>> {
    const res = await this.query(sql, params);
    if (!res.ok) return res;
    return ok(res.value.rowCount);
  }

  async execSimple(sql: string): Promise<Result<void, DbError>> {
    try {
      await this.#conn.unsafe(sql, [], { simple: true });
      return ok(undefined);
    } catch (e: unknown) {
      return err(mapPostgresError(e));
    }
  }

  async commit(): Promise<Result<void, DbError>> {
    if (this.#finished) return ok(undefined);
    this.#finished = true;
    try {
      const res = await this.#conn.unsafe("COMMIT");
      // What PostgreSQL answers when a statement failed before: nothing was stored (pgx's text).
      if (res.command === "ROLLBACK") {
        return err({ kind: "other", message: "commit unexpectedly resulted in rollback" });
      }
      return ok(undefined);
    } catch (e: unknown) {
      return err(mapPostgresError(e));
    } finally {
      this.#conn.release();
    }
  }

  async rollback(): Promise<Result<void, DbError>> {
    if (this.#finished) return ok(undefined);
    this.#finished = true;
    try {
      await this.#conn.unsafe("ROLLBACK");
      return ok(undefined);
    } catch (e: unknown) {
      return err(mapPostgresError(e));
    } finally {
      this.#conn.release();
    }
  }
}

/**
 * The places of the pool: each statement and each transaction has a connection to itself. Without
 * this, postgres.js sends a statement that finds no free connection behind another one's, where it
 * waits for that one however long it takes, and nobody can tell how long it waited.
 */
class Places {
  readonly #max: number;
  readonly #waitMs: number;
  readonly #waiting: ((error: DbError | undefined) => void)[] = [];
  #taken = 0;
  #closed = false;
  #onEmpty: (() => void) | undefined;

  constructor(max: number, waitMs: number) {
    this.#max = max;
    this.#waitMs = waitMs;
  }

  get taken(): number {
    return this.#taken;
  }

  get waiting(): number {
    return this.#waiting.length;
  }

  /** The error when no place became free in time; otherwise the caller must `leave`. */
  async enter(): Promise<DbError | undefined> {
    if (this.#closed) return { kind: "connection", message: "the database pool is closed" };
    if (this.#taken < this.#max) {
      this.#taken++;
      return undefined;
    }
    return new Promise((resolve) => {
      const settle = (error: DbError | undefined): void => {
        clearTimeout(timer);
        resolve(error);
      };
      const timer = setTimeout(() => {
        this.#waiting.splice(this.#waiting.indexOf(settle), 1);
        resolve({
          kind: "connection",
          message: `no database connection was free within ${this.#waitMs}ms (pool.connect-timeout; pool.max is ${this.#max})`,
        });
      }, this.#waitMs);
      this.#waiting.push(settle);
    });
  }

  leave(): void {
    const next = this.#waiting.shift();
    if (next !== undefined) next(undefined);
    else if (--this.#taken === 0) this.#onEmpty?.();
  }

  /** Refuses new and waiting callers, then waits at most `ms` for those that have a connection. */
  async close(ms: number): Promise<void> {
    this.#closed = true;
    for (const settle of this.#waiting.splice(0)) {
      settle({ kind: "connection", message: "the database pool is closed" });
    }
    if (this.#taken === 0) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.#onEmpty = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
}

/**
 * Node.js PostgreSQL `SqlClient` adapter powered by `postgres` (`postgres.js`).
 */
export async function postgresSqlClient(opts: SqlClientOptions): Promise<SqlClient> {
  const url = normalizePostgresUrl(opts);
  const max = opts.maxConnections ?? 16;
  const connectTimeoutMs = opts.connectTimeoutMs ?? 5000;
  const connectTimeoutSec = Math.max(1, Math.ceil(connectTimeoutMs / 1000));
  const places = new Places(max, connectTimeoutMs);
  // postgres.js does not say how many connections are open. It opens one only when a statement
  // finds none idle, so it is the most that were in use at once, less those that ended since.
  let opened = 0;

  const client = postgres(url, {
    max,
    connect_timeout: connectTimeoutSec,
    onnotice: () => {},
    // Every session is UTC, whatever the server, database or role says: date and time columns are returned as
    // PostgreSQL's text, and that text carries the session's zone. Go and Java decode timestamptz in binary (no
    // zone) and Rust's sqlx sets UTC, so a value is the same bytes in every language. A startup parameter, not a
    // SET after connecting: RESET ALL and a pool's reset go back to it.
    connection: { TimeZone: "UTC" },
    onclose: () => {
      opened = Math.max(0, opened - 1);
    },
    types: {
      // Preserve microsecond precision on timestamptz/timestamp/date without JS Date truncation
      date: {
        to: 1184,
        from: [1082, 1114, 1184],
        serialize: (x: unknown) => (x instanceof Date ? x.toISOString() : String(x)),
        parse: (x: string) => x,
      },
    },
  }) as unknown as PostgresJsClient;

  const minIdle = Math.min(opts.minIdle ?? 0, max);
  let warming = false;
  let closed = false;

  /**
   * Opens what is missing from `minIdle` idle connections, after a statement that worked: a
   * database that does not answer is not asked again and again. postgres.js keeps what it has open.
   */
  const keepIdle = async (): Promise<void> => {
    const want = Math.min(minIdle, max - places.taken);
    if (closed || warming || opened - places.taken >= want) return;
    warming = true;
    // Held together, or the one connection that is idle would be taken for each of them.
    const held = await Promise.allSettled(
      Array.from({ length: want }, async () => {
        const conn = new Reserved(await client.reserve(), () => {});
        await conn.begin("SELECT 1");
        return conn;
      }),
    );
    opened = Math.max(opened, places.taken + held.filter((h) => h.status === "fulfilled").length);
    for (const h of held) if (h.status === "fulfilled") h.value.release();
    warming = false;
  };

  const single = async (run: () => Promise<PostgresJsResult>): Promise<Result<SqlRows, DbError>> => {
    const waited = opts.onPoolWait?.();
    const refused = await places.enter();
    waited?.();
    if (refused !== undefined) return err(refused);
    let res: PostgresJsResult;
    try {
      res = await run();
      opened = Math.max(opened, places.taken);
    } catch (e: unknown) {
      return err(mapPostgresError(e));
    } finally {
      places.leave();
    }
    void keepIdle();
    const rows = Array.from(res, normalizeRow);
    return ok({ rows, rowCount: res.count ?? rows.length });
  };

  const sqlClient: SqlClient = {
    engine: "postgres.js",

    query(sql: string, params: readonly SqlValue[] = []): Promise<Result<SqlRows, DbError>> {
      return single(async () =>
        client.unsafe(numbered(sql, params), params.map(normalizeParam)),
      );
    },

    async execute(sql: string, params: readonly SqlValue[] = []): Promise<Result<number, DbError>> {
      const res = await sqlClient.query(sql, params);
      if (!res.ok) return res;
      return ok(res.value.rowCount);
    },

    async execSimple(sql: string): Promise<Result<void, DbError>> {
      const res = await single(async () => client.unsafe(sql, [], { simple: true }));
      return res.ok ? ok(undefined) : res;
    },

    async begin(isolation: "read committed" = "read committed"): Promise<Result<SqlTx, DbError>> {
      const waited = opts.onPoolWait?.();
      const refused = await places.enter();
      if (refused !== undefined) {
        waited?.();
        return err(refused);
      }
      let conn: Reserved;
      try {
        conn = new Reserved(await client.reserve(), () => {
          places.leave();
          void keepIdle();
        });
        opened = Math.max(opened, places.taken);
      } catch (e: unknown) {
        places.leave();
        return err(mapPostgresError(e));
      } finally {
        waited?.();
      }
      try {
        await conn.begin(
          isolation === "read committed" ? "BEGIN ISOLATION LEVEL READ COMMITTED" : "BEGIN",
        );
        return ok(new PostgresJsTx(conn));
      } catch (e: unknown) {
        conn.release();
        return err(mapPostgresError(e));
      }
    },

    async transaction<T>(
      fn: (tx: SqlTx) => Promise<Result<T, DbError>>,
      isolation: "read committed" = "read committed",
    ): Promise<Result<T, DbError>> {
      const txRes = await sqlClient.begin(isolation);
      if (!txRes.ok) return txRes;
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
          return commitRes;
        }
        return res;
      } catch (thrown: unknown) {
        await tx.rollback();
        return err(mapPostgresError(thrown));
      }
    },

    async ping(): Promise<Result<void, DbError>> {
      const res = await sqlClient.query("SELECT 1 AS ok");
      if (!res.ok) return res;
      return ok(undefined);
    },

    stats(): PoolStats {
      const active = places.taken;
      const total = Math.max(opened, active);
      return { total, active, idle: total - active, waiting: places.waiting, max };
    },

    async close(): Promise<void> {
      closed = true;
      await places.close(5000);
      await client.end({ timeout: places.taken === 0 ? 5 : 0 });
    },
  };
  return sqlClient;
}
