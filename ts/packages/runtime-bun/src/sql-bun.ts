import { isDeepStrictEqual } from "node:util";
import { err, ok, type Result } from "@seroni/core";
import {
  mapPostgresError,
  normalizePostgresUrl,
  type DbError,
  type PoolStats,
  type SqlClient,
  type SqlClientOptions,
  type SqlRow,
  type SqlRows,
  type SqlTx,
  type SqlValue,
} from "@seroni/db";
import { Places, numbered, postgresSqlClient } from "@seroni/runtime-node";
import {
  BUILT_IN_ARRAYS,
  CHECK_ROW,
  CHECK_SQL,
  INT8,
  TYPE_SQL,
  decoder,
  isNative,
  needsLookup,
  type Decode,
  type TypeInfo,
} from "./pg-values.ts";

interface BunColumn {
  readonly name: string;
  readonly type: number;
}

interface BunResult<Row> extends Array<Row> {
  readonly count?: number | null;
  readonly command?: string | null;
  readonly columns?: readonly BunColumn[];
}

interface BunQuery extends Promise<BunResult<Record<string, unknown>>> {
  /** Rows as arrays of column values, as PostgreSQL sent them. */
  raw(): Promise<BunResult<readonly (Buffer | null)[]>>;
}

/** How the rows of one statement are read. */
interface Reader {
  readonly names: readonly string[];
  readonly decoders: readonly Decode[];
}

/** An answer: its rows, and what PostgreSQL says it did. */
interface Answer {
  readonly rows: SqlRow[];
  readonly res: Pick<BunResult<unknown>, "count" | "command">;
}

interface BunSql {
  unsafe(sql: string, params?: unknown[]): BunQuery;
  close(opts?: { timeout?: number }): Promise<void>;
}

interface BunSqlOptions {
  readonly url: string;
  readonly max: number;
  readonly bigint: true;
  readonly connectionTimeout: number;
  readonly connection: Readonly<Record<string, string>>;
  readonly onclose: () => void;
}

type BunSqlConstructor = new (opts: BunSqlOptions) => BunSql;

/** An array as PostgreSQL's text: Bun would write a JavaScript array as JSON. */
function arrayText(items: readonly SqlValue[]): string {
  const item = (v: SqlValue): string => {
    if (v === null) return "NULL";
    if (v instanceof Uint8Array) return `"\\\\x${Buffer.from(v).toString("hex")}"`;
    if (Array.isArray(v)) return arrayText(v as readonly SqlValue[]);
    return `"${String(v).replace(/[\\"]/g, "\\$&")}"`;
  };
  return `{${items.map(item).join(",")}}`;
}

function bind(v: SqlValue): unknown {
  if (typeof v === "bigint") return v.toString();
  if (Array.isArray(v)) return arrayText(v as readonly SqlValue[]);
  return v;
}

/** The codes of a connection that failed or ended, which Bun has its own names for. */
const CONNECTION_CODE = /^ERR_POSTGRES_(CONNECTION_|IDLE_TIMEOUT|LIFETIME_TIMEOUT)|^(ECONN|ENOTFOUND|EHOST|ENET|ETIMEDOUT)/;

function dbError(e: unknown): DbError {
  const mapped = mapPostgresError(e);
  const { code, message } = e as { code?: unknown; message?: unknown };
  if (mapped.kind === "other" && typeof code === "string" && CONNECTION_CODE.test(code)) {
    return { kind: "connection", message: String(message) };
  }
  return mapped;
}

const CLOSED = Object.assign(new Error("the database ended the connection"), { code: "CONNECTION_CLOSED" });

/** What PostgreSQL itself answers a prepared statement whose columns changed. */
const COLUMNS_CHANGED = Object.assign(new Error("cached plan must not change result type"), { code: "0A000" });

/** How many statements a connection remembers as native; past it, it starts again. */
const MAX_NATIVE = 1000;

/** What the connections of one pool share. */
interface Shared {
  readonly Sql: BunSqlConstructor;
  readonly options: Omit<BunSqlOptions, "onclose">;
  readonly types: Map<number, TypeInfo>;
}

/**
 * One connection: a `Bun.SQL` of its own. In a pool of `Bun.SQL`'s own nothing says which connection ended, and a
 * transaction whose connection is gone must know. `Bun.SQL` connects again by itself, so an ended one is not reused.
 */
class Connection {
  readonly #sql: BunSql;
  readonly #types: Map<number, TypeInfo>;
  /** By the column list, which Bun keeps with the prepared statement. */
  readonly #readers = new WeakMap<readonly BunColumn[], Reader>();
  /** The `SELECT`s seen to have native columns only. Of this connection, as its prepared statements are. */
  readonly #native = new Set<string>();
  ended = false;
  /** Called once if the connection ends while it is open. */
  onEnd: (() => void) | undefined;

  constructor(shared: Shared) {
    this.#types = shared.types;
    this.#sql = new shared.Sql({
      ...shared.options,
      onclose: () => {
        if (this.ended) return;
        this.ended = true;
        this.onEnd?.();
      },
    });
  }

  /**
   * A statement runs raw, which also tells its columns. A `SELECT` with parameters whose columns are all native then
   * runs without it. One without parameters is not prepared, so nothing would say that its columns changed.
   */
  async run(sql: string, params: readonly SqlValue[]): Promise<Answer> {
    if (this.ended) throw CLOSED;
    if (this.#native.has(sql) && params.length > 0) return this.#runNative(sql, params);
    const binary = params.length > 0;
    const res = await (binary ? this.#sql.unsafe(sql, params.map(bind)) : this.#sql.unsafe(sql)).raw();
    const columns = res.columns;
    if (columns === undefined) return { rows: [], res };
    if (binary && /^\s*select\b/i.test(sql) && columns.every((c) => isNative(c.type))) {
      if (this.#native.size >= MAX_NATIVE) this.#native.clear();
      this.#native.add(sql);
    }
    if (res.length === 0) return { rows: [], res };
    const { names, decoders } = this.#readers.get(columns) ?? (await this.#learn(columns, binary));
    const width = names.length;
    const rows: SqlRow[] = new Array(res.length);
    for (let r = 0; r < res.length; r++) {
      const raw = res[r]!;
      const row: Record<string, unknown> = {};
      for (let c = 0; c < width; c++) {
        const bytes = raw[c];
        row[names[c]!] = bytes === null || bytes === undefined ? null : decoders[c]!(bytes);
      }
      rows[r] = row;
    }
    return { rows, res };
  }

  async #runNative(sql: string, params: readonly SqlValue[]): Promise<Answer> {
    const res = await this.#sql.unsafe(sql, params.map(bind));
    const columns = res.columns ?? [];
    // Bun prepares a statement again by itself when a migration changed its columns. These values may then have lost
    // something, so they are not given; the next run is raw.
    if (!columns.every((c) => isNative(c.type))) {
      this.#native.delete(sql);
      throw COLUMNS_CHANGED;
    }
    const wide = columns.filter((c) => c.type === INT8).map((c) => c.name);
    const rows = Array.from(res);
    for (const name of wide) for (const row of rows) if (row[name] !== null) row[name] = String(row[name]);
    return { rows, res };
  }

  /** Several statements at once, whose rows nobody reads. */
  async script(sql: string): Promise<void> {
    if (this.ended) throw CLOSED;
    await this.#sql.unsafe(sql);
  }

  async #learn(columns: readonly BunColumn[], binary: boolean): Promise<Reader> {
    for (const { type } of columns) {
      if (!needsLookup(type, binary, this.#types)) continue;
      const row = (await this.run(TYPE_SQL, [String(type)])).rows[0];
      this.#types.set(type, {
        element: row?.["is_array"] === "true" ? Number(row["element"]) : undefined,
        delimiter: String(row?.["delimiter"] ?? ","),
      });
    }
    const reader: Reader = {
      names: columns.map((c) => c.name),
      decoders: columns.map(({ type }) => decoder(type, binary, this.#types)),
    };
    this.#readers.set(columns, reader);
    return reader;
  }

  async close(): Promise<void> {
    this.ended = true;
    await this.#sql.close({ timeout: 0 }).catch(() => undefined);
  }
}

class BunSqlTx implements SqlTx {
  readonly #conn: Connection;
  readonly #release: () => void;
  #finished = false;

  constructor(conn: Connection, release: () => void) {
    this.#conn = conn;
    this.#release = release;
  }

  async query(sql: string, params: readonly SqlValue[] = []): Promise<Result<SqlRows, DbError>> {
    try {
      const { rows, res } = await this.#conn.run(numbered(sql, params), params);
      return ok({ rows, rowCount: res.count ?? rows.length });
    } catch (e: unknown) {
      return err(dbError(e));
    }
  }

  async execute(sql: string, params: readonly SqlValue[] = []): Promise<Result<number, DbError>> {
    const res = await this.query(sql, params);
    return res.ok ? ok(res.value.rowCount) : res;
  }

  async execSimple(sql: string): Promise<Result<void, DbError>> {
    try {
      await this.#conn.script(sql);
      return ok(undefined);
    } catch (e: unknown) {
      return err(dbError(e));
    }
  }

  async #finish(sql: "COMMIT" | "ROLLBACK"): Promise<Result<void, DbError>> {
    if (this.#finished) return ok(undefined);
    this.#finished = true;
    try {
      const { res } = await this.#conn.run(sql, []);
      // What PostgreSQL answers when a statement failed before: nothing was stored (pgx's text).
      if (sql === "COMMIT" && res.command === "ROLLBACK") {
        return err({ kind: "other", message: "commit unexpectedly resulted in rollback" });
      }
      return ok(undefined);
    } catch (e: unknown) {
      return err(dbError(e));
    } finally {
      this.#release();
    }
  }

  commit(): Promise<Result<void, DbError>> {
    return this.#finish("COMMIT");
  }

  rollback(): Promise<Result<void, DbError>> {
    return this.#finish("ROLLBACK");
  }
}

/** The parameters of the URL that are for the server, such as `application_name`; Bun reads the `ssl` ones itself. */
function startupParameters(url: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of new URL(url).searchParams) if (!/^ssl/i.test(k)) out[k] = v;
  // Every session is UTC, as on Node (runtime-node/src/sql-node.ts says why)
  return { ...out, TimeZone: "UTC" };
}

function same(row: SqlRow | undefined): boolean {
  if (row === undefined) return false;
  const y = row["y"];
  return isDeepStrictEqual({ ...row, y: y instanceof Uint8Array ? Buffer.from(y).toString("hex") : y }, CHECK_ROW);
}

/**
 * The PostgreSQL `SqlClient` on Bun, over the native `Bun.SQL`.
 *
 * One rule for both runtimes: a column comes back as the same JavaScript value whichever driver
 * reads it. Date and time columns (`timestamptz`, `timestamp`, `date`) are PostgreSQL's own text
 * (`2026-10-13 08:00:03.123456+00`), never a `Date`: a `Date` holds milliseconds and drops the
 * microseconds PostgreSQL keeps. `int8` and `numeric` are strings (a number cannot hold them),
 * `jsonb`/`json` are parsed values, `bytea` is a `Uint8Array`, arrays are arrays of these, `bool` is
 * a boolean and SQL NULL is `null`.
 *
 * `Bun.SQL` by itself makes each date and time a `Date`, so an answer with such a column is taken raw and `pg-values.ts`
 * reads the bytes. Answers whose columns need none of that are left to `Bun.SQL`, which is faster (`Connection.run`).
 * The first connection checks that against known values. Should a Bun answer in other formats, the pool warns and
 * uses `postgres.js`, which is right and slower.
 */
export async function bunSqlClient(opts: SqlClientOptions): Promise<SqlClient> {
  const Sql = (globalThis as unknown as { Bun?: { SQL?: BunSqlConstructor } }).Bun?.SQL;
  if (Sql === undefined) return postgresSqlClient(opts);

  const url = normalizePostgresUrl(opts);
  const max = opts.maxConnections ?? 16;
  const waitMs = opts.connectTimeoutMs ?? 5000;
  const shared: Shared = {
    Sql,
    options: {
      url,
      max: 1,
      bigint: true,
      connectionTimeout: Math.max(1, Math.ceil(waitMs / 1000)),
      connection: startupParameters(url),
    },
    types: new Map(BUILT_IN_ARRAYS),
  };
  const places = new Places(max, waitMs);
  const idle: Connection[] = [];
  let opened = 0;
  let closed = false;
  /** Set once the check has passed, or has chosen the other driver. */
  let checked = false;
  let checking: Promise<void> | undefined;
  let fallback: SqlClient | undefined;

  const discard = (conn: Connection): void => {
    const at = idle.indexOf(conn);
    if (at >= 0) idle.splice(at, 1);
    void conn.close();
  };

  /** An open connection. The caller has a place. */
  const connect = async (): Promise<Connection> => {
    const conn = new Connection(shared);
    try {
      await conn.run("SELECT 1", []);
    } catch (e: unknown) {
      void conn.close();
      throw e;
    }
    opened++;
    conn.onEnd = () => {
      opened--;
      discard(conn);
    };
    return conn;
  };

  const take = async (): Promise<Connection> => idle.pop() ?? connect();

  const give = (conn: Connection): void => {
    if (conn.ended) return;
    if (closed) {
      opened--;
      void conn.close();
    } else idle.push(conn);
  };

  const check = async (): Promise<void> => {
    const conn = await connect();
    let good = false;
    try {
      good = same((await conn.run(CHECK_SQL, [1])).rows[0]);
    } catch (e: unknown) {
      if (dbError(e).kind === "connection") throw e;
    }
    if (good) give(conn);
    else {
      process.emitWarning("Bun.SQL answers in formats this version does not know; using postgres.js, which is slower");
      fallback = await postgresSqlClient(opts);
      opened--;
      await conn.close();
    }
    checked = true;
  };

  /** Resolves at once after the first connection; a database that did not answer is asked again by the next caller. */
  const ready = (): Promise<void> | undefined => {
    if (checked) return undefined;
    checking ??= check().finally(() => (checking = undefined));
    return checking;
  };

  let warming = false;
  /** Opens what is missing from `minIdle` idle connections, after a statement that worked. */
  const keepIdle = async (): Promise<void> => {
    const missing = Math.min(opts.minIdle ?? 0, max - places.taken) - idle.length;
    if (closed || warming || missing <= 0) return;
    warming = true;
    await Promise.allSettled(Array.from({ length: missing }, async () => give(await connect())));
    warming = false;
  };

  /** Runs `use` with a connection of the pool, or `other` once the pool has chosen `postgres.js`. */
  const single = async <T>(use: (conn: Connection) => Promise<T>, other: (c: SqlClient) => Promise<Result<T, DbError>>): Promise<Result<T, DbError>> => {
    if (fallback !== undefined) return other(fallback);
    const waited = opts.onPoolWait?.();
    const refused = await places.enter();
    if (refused !== undefined) {
      waited?.();
      return err(refused);
    }
    let conn: Connection | undefined;
    try {
      const check = ready();
      if (check !== undefined) await check;
      if (fallback !== undefined) return await other(fallback);
      try {
        conn = await take();
      } finally {
        waited?.();
      }
      return ok(await use(conn));
    } catch (e: unknown) {
      return err(dbError(e));
    } finally {
      if (conn !== undefined) give(conn);
      places.leave();
      if (opts.minIdle !== undefined) void keepIdle();
    }
  };

  const sqlClient: SqlClient = {
    get engine(): string {
      return fallback?.engine ?? "Bun.SQL";
    },

    query(sql: string, params: readonly SqlValue[] = []): Promise<Result<SqlRows, DbError>> {
      return single(
        async (conn) => {
          const { rows, res } = await conn.run(numbered(sql, params), params);
          return { rows, rowCount: res.count ?? rows.length };
        },
        (c) => c.query(sql, params),
      );
    },

    async execute(sql: string, params: readonly SqlValue[] = []): Promise<Result<number, DbError>> {
      const res = await sqlClient.query(sql, params);
      return res.ok ? ok(res.value.rowCount) : res;
    },

    execSimple(sql: string): Promise<Result<void, DbError>> {
      return single(
        (conn) => conn.script(sql),
        (c) => c.execSimple(sql),
      );
    },

    async begin(isolation: "read committed" = "read committed"): Promise<Result<SqlTx, DbError>> {
      if (fallback !== undefined) return fallback.begin(isolation);
      const waited = opts.onPoolWait?.();
      const refused = await places.enter();
      if (refused !== undefined) {
        waited?.();
        return err(refused);
      }
      let conn: Connection;
      try {
        const check = ready();
        if (check !== undefined) await check;
        if (fallback !== undefined) {
          places.leave();
          return await (fallback as SqlClient).begin(isolation);
        }
        conn = await take();
      } catch (e: unknown) {
        places.leave();
        return err(dbError(e));
      } finally {
        waited?.();
      }
      let left = false;
      const release = (): void => {
        if (left) return;
        left = true;
        conn.onEnd = ended;
        give(conn);
        places.leave();
        if (opts.minIdle !== undefined) void keepIdle();
      };
      // An ended connection gives its place back at once, even if nobody finishes the transaction.
      const ended = conn.onEnd;
      conn.onEnd = () => {
        ended?.();
        release();
      };
      try {
        await conn.run(isolation === "read committed" ? "BEGIN ISOLATION LEVEL READ COMMITTED" : "BEGIN", []);
        return ok(new BunSqlTx(conn, release));
      } catch (e: unknown) {
        release();
        return err(dbError(e));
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
        return commitRes.ok ? res : commitRes;
      } catch (thrown: unknown) {
        await tx.rollback();
        return err(dbError(thrown));
      }
    },

    async ping(): Promise<Result<void, DbError>> {
      const res = await sqlClient.query("SELECT 1 AS ok");
      return res.ok ? ok(undefined) : res;
    },

    stats(): PoolStats {
      if (fallback !== undefined) return fallback.stats();
      const active = places.taken;
      const total = Math.max(opened, active);
      return { total, active, idle: total - active, waiting: places.waiting, max };
    },

    async close(): Promise<void> {
      closed = true;
      await places.close(5000);
      await Promise.all(idle.splice(0).map((conn) => conn.close()));
      await fallback?.close();
    },
  };
  return sqlClient;
}
