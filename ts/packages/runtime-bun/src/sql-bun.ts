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

interface BunSqlResult extends Array<SqlRow> {
  readonly count?: number;
  readonly affectedRows?: number;
}

interface BunSqlConnection {
  unsafe(sql: string, params?: unknown[]): Promise<BunSqlResult>;
  release?(): void;
}

interface BunSqlNativeClient extends BunSqlConnection {
  reserve(): Promise<BunSqlConnection>;
  close(): Promise<void>;
}

function normalizeParam(v: SqlValue): unknown {
  if (typeof v === "bigint") return v.toString();
  if (Array.isArray(v)) return v.map((item) => normalizeParam(item));
  return v;
}

function normalizeRow(row: SqlRow): SqlRow {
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

function extractRowCount(res: BunSqlResult): number {
  if (typeof res.count === "number") return res.count;
  if (typeof res.affectedRows === "number") return res.affectedRows;
  return res.length;
}

class BunSqlTx implements SqlTx {
  readonly #conn: BunSqlConnection;
  readonly #onRelease: () => void;
  #finished = false;

  constructor(conn: BunSqlConnection, onRelease: () => void) {
    this.#conn = conn;
    this.#onRelease = onRelease;
  }

  async query(sql: string, params: readonly SqlValue[] = []): Promise<Result<SqlRows, DbError>> {
    try {
      const pgSql = translateQuestionPlaceholders(sql);
      const bound = params.map(normalizeParam);
      const res =
        bound.length > 0 ? await this.#conn.unsafe(pgSql, bound) : await this.#conn.unsafe(pgSql);
      const rows = Array.from(res, normalizeRow);
      return ok({ rows, rowCount: extractRowCount(res) });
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
      await this.#conn.unsafe(sql);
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
      this.#conn.release?.();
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
      this.#conn.release?.();
      this.#onRelease();
    }
  }
}

/**
 * Native Bun PostgreSQL `SqlClient` adapter powered by `Bun.SQL`.
 */
export async function bunSqlClient(opts: SqlClientOptions): Promise<SqlClient> {
  const bunGlobal = (
    globalThis as unknown as {
      Bun?: {
        SQL?: new (cfg: {
          url: string;
          max?: number;
          connectionTimeout?: number;
          bigint?: boolean;
        }) => BunSqlNativeClient;
      };
    }
  ).Bun;

  if (!bunGlobal?.SQL) {
    throw new Error("Bun.SQL is not available in this runtime");
  }

  const url = normalizePostgresUrl(opts);
  const max = opts.maxConnections ?? 16;
  const connectionTimeout = Math.max(1, Math.ceil((opts.connectTimeoutMs ?? 5000) / 1000));
  const native = new bunGlobal.SQL({
    url,
    max,
    connectionTimeout,
    bigint: true,
  });

  let active = 0;

  const sqlClient: SqlClient = {
    engine: "Bun.SQL",

    async query(sql: string, params: readonly SqlValue[] = []): Promise<Result<SqlRows, DbError>> {
      active++;
      try {
        const pgSql = translateQuestionPlaceholders(sql);
        const bound = params.map(normalizeParam);
        const res = bound.length > 0 ? await native.unsafe(pgSql, bound) : await native.unsafe(pgSql);
        const rows = Array.from(res, normalizeRow);
        return ok({ rows, rowCount: extractRowCount(res) });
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
        await native.unsafe(sql);
        return ok(undefined);
      } catch (e: unknown) {
        return err(mapPostgresError(e));
      } finally {
        active--;
      }
    },

    async begin(isolation: "read committed" = "read committed"): Promise<Result<SqlTx, DbError>> {
      active++;
      let conn: BunSqlConnection;
      try {
        conn = await native.reserve();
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
          new BunSqlTx(conn, () => {
            active--;
          }),
        );
      } catch (e: unknown) {
        conn.release?.();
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
      await native.close();
    },
  };
  return sqlClient;
}
