import type { Result } from "@seroni/core";

export type SqlValue =
  | string
  | number
  | bigint
  | boolean
  | null
  | Uint8Array
  | readonly SqlValue[];

export type SqlRow = Readonly<Record<string, unknown>>;

export interface SqlRows {
  readonly rows: readonly SqlRow[];
  readonly rowCount: number;
}

export type DbError =
  | { readonly kind: "unique-violation"; readonly constraint: string; readonly sqlState: "23505"; readonly message: string }
  | { readonly kind: "serialization"; readonly sqlState: "40001"; readonly message: string }
  | { readonly kind: "deadlock"; readonly sqlState: "40P01"; readonly message: string }
  | { readonly kind: "connection"; readonly message: string }
  | { readonly kind: "other"; readonly sqlState?: string; readonly message: string };

export interface PoolStats {
  readonly total: number;
  readonly active: number;
  readonly idle: number;
  readonly waiting: number;
  readonly max: number;
}

export interface StatementTraceEvent {
  readonly database: string;
  readonly sql: string;
  readonly operation: string;
  readonly durationMs: number;
  readonly ok: boolean;
  readonly errorKind?: DbError["kind"];
}

export type StatementTracer = (event: StatementTraceEvent) => void;

export interface SqlExecutor {
  query(sql: string, params?: readonly SqlValue[]): Promise<Result<SqlRows, DbError>>;
  execute(sql: string, params?: readonly SqlValue[]): Promise<Result<number, DbError>>;
  /**
   * Executes a potentially multi-statement SQL script (simple query protocol).
   * Used by the migration runner.
   */
  execSimple(sql: string): Promise<Result<void, DbError>>;
}

export interface SqlTx extends SqlExecutor {
  commit(): Promise<Result<void, DbError>>;
  rollback(): Promise<Result<void, DbError>>;
}

export interface SqlClientOptions {
  readonly url: string;
  readonly username?: string;
  readonly password?: string;
  readonly maxConnections?: number;
  readonly minIdle?: number;
  /** How long a caller waits for a connection, and the limit of one attempt to connect. */
  readonly connectTimeoutMs?: number;
  /**
   * Called when a caller asks the pool for a connection; what it returns is called when the caller
   * has one or failed to get one (`fw_db_pool_wait_duration_seconds`).
   */
  readonly onPoolWait?: () => () => void;
}

export interface SqlClient extends SqlExecutor {
  readonly engine: string;
  begin(isolation?: "read committed"): Promise<Result<SqlTx, DbError>>;
  transaction<T>(
    fn: (tx: SqlTx) => Promise<Result<T, DbError>>,
    isolation?: "read committed",
  ): Promise<Result<T, DbError>>;
  ping(): Promise<Result<void, DbError>>;
  stats(): PoolStats;
  close(): Promise<void>;
}

export type SqlClientFactory = (opts: SqlClientOptions) => Promise<SqlClient>;

/**
 * Normalizes a database URL, stripping any `jdbc:` prefix (Java compatibility)
 * and applying optional explicit username/password overrides.
 */
export function normalizePostgresUrl(opts: SqlClientOptions): string {
  let raw = opts.url.trim();
  if (raw.startsWith("jdbc:")) {
    raw = raw.slice("jdbc:".length);
  }
  if (opts.username === undefined && opts.password === undefined) {
    return raw;
  }
  const u = new URL(raw);
  if (opts.username !== undefined) {
    u.username = encodeURIComponent(opts.username); // the setter leaves a "%" as it is
  }
  if (opts.password !== undefined) {
    u.password = encodeURIComponent(opts.password);
  }
  return u.toString();
}

/**
 * Translates JDBC-style `?` placeholders outside quotes/comments into PostgreSQL `$1, $2, ...`: the SQL that
 * the languages share has them (`conformance/sql`). SQL that has a `$1` of its own comes back as it is: a `?`
 * in it is one of PostgreSQL's `jsonb` operators.
 */
export function translateQuestionPlaceholders(sql: string): string {
  if (!sql.includes("?")) return sql;
  let out = "";
  let idx = 1;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    if (inLineComment) {
      out += ch;
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      out += ch;
      if (ch === "*" && next === "/") {
        out += "/";
        i++;
        inBlockComment = false;
      }
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "-" && next === "-") {
        out += "--";
        i++;
        inLineComment = true;
        continue;
      }
      if (ch === "/" && next === "*") {
        out += "/*";
        i++;
        inBlockComment = true;
        continue;
      }
    }
    if (ch === "'" && !inDouble) {
      out += ch;
      if (inSingle && next === "'") {
        out += "'";
        i++;
      } else {
        inSingle = !inSingle;
      }
      continue;
    }
    if (ch === '"' && !inSingle) {
      out += ch;
      inDouble = !inDouble;
      continue;
    }
    if (ch === "$" && !inSingle && !inDouble && next !== undefined && next >= "0" && next <= "9") return sql;
    if (ch === "?" && !inSingle && !inDouble) {
      out += `$${idx++}`;
      continue;
    }
    out += ch;
  }
  return out;
}

const SQLSTATE_RE = /^(?!EPIPE$)[0-9A-Z]{5}$/;

/**
 * Extracts the PostgreSQL SQLSTATE code and maps it to Seroni's standardized DbError union.
 * Handles both `postgres.js` (`err.code === "23505"`) and `Bun.SQL` (`err.code === "ERR_POSTGRES_SERVER_ERROR"`, `err.errno === "23505"`).
 */
export function mapPostgresError(thrown: unknown): DbError {
  const errObj = thrown as {
    code?: unknown;
    errno?: unknown;
    sqlState?: unknown;
    constraint?: unknown;
    constraint_name?: unknown;
    message?: unknown;
    cause?: {
      code?: unknown;
      errno?: unknown;
      sqlState?: unknown;
      constraint?: unknown;
      constraint_name?: unknown;
      message?: unknown;
    };
  };

  const candidates = [
    errObj?.sqlState,
    errObj?.errno,
    errObj?.code,
    errObj?.cause?.sqlState,
    errObj?.cause?.errno,
    errObj?.cause?.code,
  ];
  let sqlState: string | undefined;
  for (const c of candidates) {
    if (typeof c === "string" && SQLSTATE_RE.test(c)) {
      sqlState = c;
      break;
    }
  }
  const code =
    sqlState ??
    (typeof errObj?.code === "string"
      ? errObj.code
      : typeof errObj?.errno === "string"
        ? errObj.errno
        : typeof errObj?.cause?.code === "string"
          ? errObj.cause.code
          : undefined);
  const message =
    typeof errObj?.message === "string"
      ? errObj.message
      : thrown instanceof Error
        ? thrown.message
        : String(thrown);
  let constraint =
    typeof errObj?.constraint === "string"
      ? errObj.constraint
      : typeof errObj?.constraint_name === "string"
        ? errObj.constraint_name
        : typeof errObj?.cause?.constraint === "string"
          ? errObj.cause.constraint
          : typeof errObj?.cause?.constraint_name === "string"
            ? errObj.cause.constraint_name
            : "";

  // Bun.SQL sometimes includes the constraint name only in the message ("unique constraint \"...\"")
  if (constraint.length === 0 && code === "23505") {
    const m = /unique constraint "([^"]+)"/i.exec(message);
    if (m?.[1]) constraint = m[1];
  }

  if (code === "23505") {
    return { kind: "unique-violation", constraint, sqlState: "23505", message };
  }
  if (code === "40001") {
    return { kind: "serialization", sqlState: "40001", message };
  }
  if (code === "40P01") {
    return { kind: "deadlock", sqlState: "40P01", message };
  }
  if (
    code === "ECONNREFUSED" ||
    code === "ECONNRESET" ||
    code === "EPIPE" ||
    code === "ETIMEDOUT" ||
    code === "57P01" ||
    code === "08000" ||
    code === "08003" ||
    code === "08006" ||
    code === "CONNECTION_CLOSED" ||
    code === "CONNECTION_ENDED"
  ) {
    return { kind: "connection", message };
  }
  return {
    kind: "other",
    ...(code !== undefined ? { sqlState: code } : {}),
    message,
  };
}

/**
 * Extracts a query operation name from a SQL string:
 * `-- name: FindOrder :one` -> `FindOrder`, otherwise first SQL keyword (`SELECT`, `INSERT`, etc.).
 */
export function extractSqlOperationName(sql: string): string {
  const trimmed = sql.trimStart();
  const nameMatch = /^--\s*name:\s*([A-Za-z0-9_.-]+)/.exec(trimmed);
  if (nameMatch?.[1]) {
    return nameMatch[1];
  }
  const kwMatch = /^([A-Za-z]+)/.exec(trimmed);
  return kwMatch?.[1]?.toUpperCase() ?? "SQL";
}
