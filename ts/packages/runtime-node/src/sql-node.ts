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

type PostgresJsResult = Array<Record<string, unknown>> & { count?: number };

interface PostgresJsReserved {
  unsafe(sql: string, params?: unknown[], opts?: { simple?: boolean }): Promise<PostgresJsResult>;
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

class PostgresJsTx implements SqlTx {
  readonly #conn: PostgresJsReserved;
  readonly #onRelease: () => void;
  #finished = false;

  constructor(conn: PostgresJsReserved, onRelease: () => void) {
    this.#conn = conn;
    this.#onRelease = onRelease;
  }

  async query(sql: string, params: readonly SqlValue[] = []): Promise<Result<SqlRows, DbError>> {
    try {
      const pgSql = translateQuestionPlaceholders(sql);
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
      await this.#conn.unsafe("COMMIT");
      return ok(undefined);
    } catch (e: unknown) {
      return err(mapPostgresError(e));
    } finally {
      this.#conn.release();
      this.#onRelease();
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
      this.#onRelease();
    }
  }
}

/**
 * Node.js PostgreSQL `SqlClient` adapter powered by `postgres` (`postgres.js`).
 */
export async function postgresSqlClient(opts: SqlClientOptions): Promise<SqlClient> {
  const url = normalizePostgresUrl(opts);
  const max = opts.maxConnections ?? 16;
  const connectTimeoutSec = Math.max(1, Math.ceil((opts.connectTimeoutMs ?? 5000) / 1000));

  const client = postgres(url, {
    max,
    connect_timeout: connectTimeoutSec,
    onnotice: () => {},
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

  let active = 0;

  const sqlClient: SqlClient = {
    engine: "postgres.js",

    async query(sql: string, params: readonly SqlValue[] = []): Promise<Result<SqlRows, DbError>> {
      active++;
      try {
        const pgSql = translateQuestionPlaceholders(sql);
        const bound = params.map(normalizeParam);
        const res = await client.unsafe(pgSql, bound);
        const rows = Array.from(res, normalizeRow);
        return ok({ rows, rowCount: res.count ?? rows.length });
      } catch (e: unknown) {
        return err(mapPostgresError(e));
      } finally {
        active--;
      }
    },

    async execute(sql: string, params: readonly SqlValue[] = []): Promise<Result<number, DbError>> {
      const res = await sqlClient.query(sql, params);
      if (!res.ok) return res;
      return ok(res.value.rowCount);
    },

    async execSimple(sql: string): Promise<Result<void, DbError>> {
      active++;
      try {
        await client.unsafe(sql, [], { simple: true });
        return ok(undefined);
      } catch (e: unknown) {
        return err(mapPostgresError(e));
      } finally {
        active--;
      }
    },

    async begin(isolation: "read committed" = "read committed"): Promise<Result<SqlTx, DbError>> {
      active++;
      let conn: PostgresJsReserved;
      try {
        conn = await client.reserve();
      } catch (e: unknown) {
        active--;
        return err(mapPostgresError(e));
      }
      try {
        const isoSql =
          isolation === "read committed"
            ? "BEGIN ISOLATION LEVEL READ COMMITTED"
            : "BEGIN";
        await conn.unsafe(isoSql);
        return ok(
          new PostgresJsTx(conn, () => {
            active--;
          }),
        );
      } catch (e: unknown) {
        conn.release();
        active--;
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
      return {
        total: Math.max(active, 1),
        active,
        idle: Math.max(0, max - active),
        waiting: 0,
        max,
      };
    },

    async close(): Promise<void> {
      await client.end({ timeout: 5 });
    },
  };
  return sqlClient;
}
