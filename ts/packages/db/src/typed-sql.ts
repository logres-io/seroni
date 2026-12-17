import { err, ok, type Result } from "@seroni/core";
import type { Db } from "./databases.ts";
import type { DbError, SqlRow, SqlValue } from "./sql-client.ts";

/**
 * Minimal database/transaction interface accepted by compiled queries from `defineQueries`.
 * Satisfied by `Db`, `Tx`, `SqlClient`, `SqlTx`, and `SqlExecutor`.
 */
export type Queryable = Pick<Db, "query" | "execute">;

export type QueryParamValue = SqlValue | readonly SqlValue[];
export type QueryParams = Readonly<Record<string, QueryParamValue>>;

export type QueryKind = "one" | "optional" | "many" | "exec" | "execRows";

export interface ParsedNamedSql {
  /** Static SQL chunks surrounding `:param` occurrences (`parts.length === paramNames.length + 1`). */
  readonly parts: readonly string[];
  /** Every `:param` occurrence in textual order (may contain duplicates). */
  readonly paramNames: readonly string[];
  /** Unique parameter names in order of first appearance. */
  readonly uniqueParams: readonly string[];
  /** Unique parameter names as a Set for O(1) lookup. */
  readonly uniqueParamSet: ReadonlySet<string>;
  /**
   * PostgreSQL `$1, $2, ...` SQL where each unique `:param` maps to a single positional
   * placeholder (repeated params reuse the same `$k`). Used for inspection and `PREPARE` checks.
   */
  readonly sql: string;
}

export interface BoundNamedSql {
  readonly sql: string;
  readonly values: readonly SqlValue[];
}

function isIdentStart(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function isIdentCont(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95;
}

/**
 * Matches a PostgreSQL dollar-quote delimiter at `pos` (`$$` or `$tag$`), returning
 * the full delimiter string or `undefined` if not a valid dollar-quote start.
 * Positional placeholders like `$1` are intentionally NOT matched.
 */
function matchDollarQuoteTag(sql: string, pos: number): string | undefined {
  if (sql[pos] !== "$") return undefined;
  const next = sql[pos + 1];
  if (next === "$") return "$$";
  if (!isIdentStart(next)) return undefined;
  let j = pos + 2;
  while (j < sql.length && isIdentCont(sql[j])) {
    j++;
  }
  if (sql[j] === "$") {
    return sql.slice(pos, j + 1);
  }
  return undefined;
}

/**
 * Parses a SQL query with `:param` named placeholders into PostgreSQL `$1, $2, ...`
 * positional form while safely ignoring:
 * - single-quoted string literals (`'hello :notparam'`, `'it''s :no'`, `E'esc \' :no'`)
 * - double-quoted identifiers (`":notparam"`, `"a""b:no"`)
 * - PostgreSQL dollar-quoted strings (`$$:notparam$$`, `$tag$:notparam$tag$`)
 * - PostgreSQL type casts (`id::bigint`, `created_at::timestamptz`)
 * - `--` line comments and nested `/* ... *\/` block comments.
 */
export function parseNamedSql(sql: string): ParsedNamedSql {
  const parts: string[] = [];
  const paramNames: string[] = [];
  const uniqueParams: string[] = [];
  const uniqueParamIndex = new Map<string, number>();

  let chunk = "";
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    // Single-quoted string literal (including PostgreSQL E'...' escape strings)
    if (ch === "'") {
      const prev = i > 0 ? sql[i - 1] : undefined;
      const prevPrev = i > 1 ? sql[i - 2] : undefined;
      const isEscapeString = (prev === "e" || prev === "E") && !isIdentCont(prevPrev);

      chunk += ch;
      i++;
      while (i < sql.length) {
        const c = sql[i]!;
        chunk += c;
        i++;
        if (isEscapeString && c === "\\" && i < sql.length) {
          chunk += sql[i]!;
          i++;
          continue;
        }
        if (c === "'") {
          if (sql[i] === "'") {
            chunk += "'";
            i++;
          } else {
            break;
          }
        }
      }
      continue;
    }

    // Double-quoted identifier
    if (ch === '"') {
      chunk += ch;
      i++;
      while (i < sql.length) {
        const c = sql[i]!;
        chunk += c;
        i++;
        if (c === '"') {
          if (sql[i] === '"') {
            chunk += '"';
            i++;
          } else {
            break;
          }
        }
      }
      continue;
    }

    // PostgreSQL dollar-quoted string (`$$...$$` or `$tag$...$tag$`)
    if (ch === "$") {
      const tag = matchDollarQuoteTag(sql, i);
      if (tag !== undefined) {
        const endIdx = sql.indexOf(tag, i + tag.length);
        if (endIdx === -1) {
          chunk += sql.slice(i);
          i = sql.length;
        } else {
          chunk += sql.slice(i, endIdx + tag.length);
          i = endIdx + tag.length;
        }
        continue;
      }
    }

    // Line comment (`-- ...`)
    if (ch === "-" && next === "-") {
      chunk += "--";
      i += 2;
      while (i < sql.length && sql[i] !== "\n") {
        chunk += sql[i]!;
        i++;
      }
      continue;
    }

    // Block comment (`/* ... */`, supporting PostgreSQL nesting)
    if (ch === "/" && next === "*") {
      chunk += "/*";
      i += 2;
      let depth = 1;
      while (i < sql.length && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          chunk += "/*";
          i += 2;
          depth++;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          chunk += "*/";
          i += 2;
          depth--;
        } else {
          chunk += sql[i]!;
          i++;
        }
      }
      continue;
    }

    // PostgreSQL type cast (`::type`)
    if (ch === ":" && next === ":") {
      chunk += "::";
      i += 2;
      continue;
    }

    // Named parameter (`:ident`)
    if (ch === ":" && isIdentStart(next)) {
      let j = i + 2;
      while (j < sql.length && isIdentCont(sql[j])) {
        j++;
      }
      const name = sql.slice(i + 1, j);
      parts.push(chunk);
      chunk = "";
      paramNames.push(name);
      if (!uniqueParamIndex.has(name)) {
        uniqueParams.push(name);
        uniqueParamIndex.set(name, uniqueParams.length);
      }
      i = j;
      continue;
    }

    chunk += ch;
    i++;
  }
  parts.push(chunk);

  // Build canonical PostgreSQL `$1, $2, ...` SQL (one placeholder per unique parameter)
  let pgSql = parts[0] ?? "";
  for (let p = 0; p < paramNames.length; p++) {
    const name = paramNames[p]!;
    const idx = uniqueParamIndex.get(name)!;
    pgSql += `$${idx}`;
    pgSql += parts[p + 1] ?? "";
  }

  return {
    parts,
    paramNames,
    uniqueParams,
    uniqueParamSet: new Set(uniqueParams),
    sql: pgSql,
  };
}

/**
 * Binds named parameter values to a `ParsedNamedSql`, producing PostgreSQL `$1, $2, ...`
 * SQL and a flat parameter value array.
 *
 * - Repeated parameters reuse the same `$k` placeholder(s) without duplicating bound values.
 * - Array values (e.g. `WHERE id IN (:ids)`) automatically expand to `$k, $k+1, ...`.
 * - Empty arrays, missing required parameters, and unexpected extra parameters return `Err<DbError>`.
 */
export function bindNamedSql(
  parsed: ParsedNamedSql,
  params: QueryParams = {},
): Result<BoundNamedSql, DbError> {
  for (const required of parsed.uniqueParams) {
    if (
      !Object.prototype.hasOwnProperty.call(params, required) ||
      params[required] === undefined
    ) {
      return err({
        kind: "other",
        message: `Missing required SQL parameter ":${required}"`,
      });
    }
  }
  for (const supplied of Object.keys(params)) {
    if (params[supplied] !== undefined && !parsed.uniqueParamSet.has(supplied)) {
      return err({
        kind: "other",
        message: `Unexpected SQL parameter ":${supplied}" not present in query`,
      });
    }
  }

  const values: SqlValue[] = [];
  const placeholderByName = new Map<string, string>();

  let sql = parsed.parts[0] ?? "";
  for (let i = 0; i < parsed.paramNames.length; i++) {
    const name = parsed.paramNames[i]!;
    let placeholder = placeholderByName.get(name);
    if (placeholder === undefined) {
      const val = params[name]!;
      if (Array.isArray(val)) {
        if (val.length === 0) {
          return err({
            kind: "other",
            message: `Array SQL parameter ":${name}" cannot be empty`,
          });
        }
        const slots: string[] = [];
        for (const item of val) {
          values.push(item as SqlValue);
          slots.push(`$${values.length}`);
        }
        placeholder = slots.join(", ");
      } else {
        values.push(val as SqlValue);
        placeholder = `$${values.length}`;
      }
      placeholderByName.set(name, placeholder);
    }
    sql += placeholder;
    sql += parsed.parts[i + 1] ?? "";
  }

  return ok({ sql, values });
}

export interface OneQuerySpec<P = QueryParams, R = SqlRow> {
  readonly kind: "one";
  readonly sql: string;
  readonly mapRow?: (row: SqlRow) => Result<R, DbError> | R;
  readonly _params?: P;
  readonly _row?: R;
}

export interface OptionalQuerySpec<P = QueryParams, R = SqlRow> {
  readonly kind: "optional";
  readonly sql: string;
  readonly mapRow?: (row: SqlRow) => Result<R, DbError> | R;
  readonly _params?: P;
  readonly _row?: R;
}

export interface ManyQuerySpec<P = QueryParams, R = SqlRow> {
  readonly kind: "many";
  readonly sql: string;
  readonly mapRow?: (row: SqlRow) => Result<R, DbError> | R;
  readonly _params?: P;
  readonly _row?: R;
}

export interface ExecQuerySpec<P = QueryParams> {
  readonly kind: "exec";
  readonly sql: string;
  readonly _params?: P;
}

export interface ExecRowsQuerySpec<P = QueryParams> {
  readonly kind: "execRows";
  readonly sql: string;
  readonly _params?: P;
}

export type QuerySpec =
  | {
      readonly kind: "one";
      readonly sql: string;
      readonly mapRow?: (row: SqlRow) => unknown;
      readonly _params?: unknown;
      readonly _row?: unknown;
    }
  | {
      readonly kind: "optional";
      readonly sql: string;
      readonly mapRow?: (row: SqlRow) => unknown;
      readonly _params?: unknown;
      readonly _row?: unknown;
    }
  | {
      readonly kind: "many";
      readonly sql: string;
      readonly mapRow?: (row: SqlRow) => unknown;
      readonly _params?: unknown;
      readonly _row?: unknown;
    }
  | {
      readonly kind: "exec";
      readonly sql: string;
      readonly _params?: unknown;
    }
  | {
      readonly kind: "execRows";
      readonly sql: string;
      readonly _params?: unknown;
    };

/**
 * Optional typed query spec builders for `defineQueries` when compile-time parameter
 * checking is desired in addition to plain object specs.
 */
export const sqlQuery = {
  one<P extends object = Record<string, never>, R = SqlRow>(
    sql: string,
    mapRow?: (row: SqlRow) => Result<R, DbError> | R,
  ): OneQuerySpec<P, R> {
    return mapRow !== undefined ? { kind: "one", sql, mapRow } : { kind: "one", sql };
  },
  optional<P extends object = Record<string, never>, R = SqlRow>(
    sql: string,
    mapRow?: (row: SqlRow) => Result<R, DbError> | R,
  ): OptionalQuerySpec<P, R> {
    return mapRow !== undefined ? { kind: "optional", sql, mapRow } : { kind: "optional", sql };
  },
  many<P extends object = Record<string, never>, R = SqlRow>(
    sql: string,
    mapRow?: (row: SqlRow) => Result<R, DbError> | R,
  ): ManyQuerySpec<P, R> {
    return mapRow !== undefined ? { kind: "many", sql, mapRow } : { kind: "many", sql };
  },
  exec<P extends object = Record<string, never>>(sql: string): ExecQuerySpec<P> {
    return { kind: "exec", sql };
  },
  execRows<P extends object = Record<string, never>>(sql: string): ExecRowsQuerySpec<P> {
    return { kind: "execRows", sql };
  },
} as const;

type InferFromMapRow<S> = S extends { readonly mapRow: (row: SqlRow) => infer Out }
  ? Out extends Result<infer T, DbError>
    ? T
    : Out
  : SqlRow;

type InferMappedRow<S> = S extends { readonly _row?: infer R }
  ? unknown extends R
    ? InferFromMapRow<S>
    : Exclude<R, undefined>
  : InferFromMapRow<S>;

type InferQueryParams<S> = S extends { readonly _params?: infer P }
  ? unknown extends P
    ? QueryParams
    : Exclude<P, undefined>
  : QueryParams;

type QueryReturn<S> = S extends { readonly kind: "one" }
  ? Promise<Result<InferMappedRow<S>, DbError>>
  : S extends { readonly kind: "optional" }
    ? Promise<Result<InferMappedRow<S> | undefined, DbError>>
    : S extends { readonly kind: "many" }
      ? Promise<Result<readonly InferMappedRow<S>[], DbError>>
      : S extends { readonly kind: "exec" }
        ? Promise<Result<void, DbError>>
        : S extends { readonly kind: "execRows" }
          ? Promise<Result<number, DbError>>
          : never;

export type BoundQueryFn<S> = {} extends InferQueryParams<S>
  ? (dbOrTx: Queryable, params?: InferQueryParams<S>) => QueryReturn<S>
  : (dbOrTx: Queryable, params: InferQueryParams<S>) => QueryReturn<S>;

export const DEFINED_QUERIES_META = Symbol.for("@seroni/db/defined-queries");

export interface RegisteredQueryMeta {
  readonly name: string;
  readonly kind: QueryKind;
  readonly rawSql: string;
  readonly parsed: ParsedNamedSql;
  /** Canonical `$1, $2, ...` SQL (trailing semicolons stripped) passed to `PREPARE`. */
  readonly checkSql: string;
}

export interface DefinedQueriesRegistry {
  readonly [DEFINED_QUERIES_META]: readonly RegisteredQueryMeta[];
}

export type DefinedQueries<T extends Record<string, QuerySpec> = Record<string, QuerySpec>> = {
  readonly [K in keyof T]: BoundQueryFn<T[K]>;
} & DefinedQueriesRegistry;

function isDbResult(value: unknown): value is Result<unknown, DbError> {
  if (typeof value !== "object" || value === null || !("ok" in value)) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  if (Object.keys(rec).length !== 2) {
    return false;
  }
  if (rec["ok"] === true && "value" in rec) {
    return true;
  }
  if (rec["ok"] === false && "error" in rec) {
    const e = rec["error"];
    return typeof e === "object" && e !== null && "kind" in e && "message" in e;
  }
  return false;
}

function applyRowMapper(
  queryName: string,
  row: SqlRow,
  mapRow: ((row: SqlRow) => unknown) | undefined,
): Result<unknown, DbError> {
  if (!mapRow) {
    return ok(row);
  }
  try {
    const mapped = mapRow(row);
    if (isDbResult(mapped)) {
      return mapped;
    }
    return ok(mapped);
  } catch (thrown: unknown) {
    return err({
      kind: "other",
      message: `Query "${queryName}" row mapper threw: ${thrown instanceof Error ? thrown.message : String(thrown)}`,
    });
  }
}

function stripTrailingSemicolon(sql: string): string {
  return sql.trim().replace(/;+\s*$/, "");
}

/**
 * Compiles a declarative registry of typed SQL queries.
 *
 * - Pre-parses `:param` templates once at definition time.
 * - Automatically prepends `-- name: <queryName>\n` so Seroni DB tracing/metrics label every query.
 * - Expands array parameters in `IN (:ids)` and validates required/extra parameters.
 * - Attaches query metadata so `checkQueries(db, registry)` can verify every query against
 *   a live migrated PostgreSQL database via `PREPARE` / `DEALLOCATE`.
 */
export function defineQueries<const T extends Record<string, QuerySpec>>(
  specs: T,
): DefinedQueries<T> {
  const compiled: Record<string, unknown> = {};
  const meta: RegisteredQueryMeta[] = [];

  for (const [name, spec] of Object.entries(specs)) {
    const trimmedSql = spec.sql.trim();
    const parsed = parseNamedSql(trimmedSql);
    const checkSql = stripTrailingSemicolon(parsed.sql);
    const header = `-- name: ${name}\n`;

    meta.push({
      name,
      kind: spec.kind,
      rawSql: trimmedSql,
      parsed,
      checkSql,
    });

    if (spec.kind === "exec") {
      compiled[name] = async (
        dbOrTx: Queryable,
        params: QueryParams = {},
      ): Promise<Result<void, DbError>> => {
        const bound = bindNamedSql(parsed, params);
        if (!bound.ok) return bound;
        const res = await dbOrTx.execute(header + bound.value.sql, bound.value.values);
        if (!res.ok) return res;
        return ok(undefined);
      };
      continue;
    }

    if (spec.kind === "execRows") {
      compiled[name] = async (
        dbOrTx: Queryable,
        params: QueryParams = {},
      ): Promise<Result<number, DbError>> => {
        const bound = bindNamedSql(parsed, params);
        if (!bound.ok) return bound;
        return dbOrTx.execute(header + bound.value.sql, bound.value.values);
      };
      continue;
    }

    const mapRow = spec.mapRow;

    if (spec.kind === "one") {
      compiled[name] = async (
        dbOrTx: Queryable,
        params: QueryParams = {},
      ): Promise<Result<unknown, DbError>> => {
        const bound = bindNamedSql(parsed, params);
        if (!bound.ok) return bound;
        const res = await dbOrTx.query(header + bound.value.sql, bound.value.values);
        if (!res.ok) return res;
        if (res.value.rows.length !== 1) {
          return err({
            kind: "other",
            message: `Query "${name}" expected 1 row, got ${res.value.rows.length}`,
          });
        }
        return applyRowMapper(name, res.value.rows[0]!, mapRow);
      };
      continue;
    }

    if (spec.kind === "optional") {
      compiled[name] = async (
        dbOrTx: Queryable,
        params: QueryParams = {},
      ): Promise<Result<unknown, DbError>> => {
        const bound = bindNamedSql(parsed, params);
        if (!bound.ok) return bound;
        const res = await dbOrTx.query(header + bound.value.sql, bound.value.values);
        if (!res.ok) return res;
        if (res.value.rows.length === 0) {
          return ok(undefined);
        }
        if (res.value.rows.length > 1) {
          return err({
            kind: "other",
            message: `Query "${name}" expected at most 1 row, got ${res.value.rows.length}`,
          });
        }
        return applyRowMapper(name, res.value.rows[0]!, mapRow);
      };
      continue;
    }

    // kind === "many"
    compiled[name] = async (
      dbOrTx: Queryable,
      params: QueryParams = {},
    ): Promise<Result<readonly unknown[], DbError>> => {
      const bound = bindNamedSql(parsed, params);
      if (!bound.ok) return bound;
      const res = await dbOrTx.query(header + bound.value.sql, bound.value.values);
      if (!res.ok) return res;
      if (!mapRow) {
        return ok(res.value.rows);
      }
      const mapped: unknown[] = [];
      for (const row of res.value.rows) {
        const m = applyRowMapper(name, row, mapRow);
        if (!m.ok) return m;
        mapped.push(m.value);
      }
      return ok(mapped);
    };
  }

  Object.defineProperty(compiled, DEFINED_QUERIES_META, {
    value: Object.freeze(meta),
    enumerable: false,
    writable: false,
    configurable: false,
  });

  return compiled as DefinedQueries<T>;
}

export interface QueryCheckError {
  readonly queryName: string;
  readonly sql: string;
  readonly error: DbError;
  readonly message: string;
}

export class QueryCheckFailedError extends Error {
  readonly failures: readonly QueryCheckError[];

  constructor(failures: readonly QueryCheckError[]) {
    const detail = failures.map((f) => `  - ${f.queryName}: ${f.message}`).join("\n");
    super(
      `SQL schema verification failed for ${failures.length} ${failures.length === 1 ? "query" : "queries"}:\n${detail}`,
    );
    this.name = "QueryCheckFailedError";
    this.failures = failures;
  }
}

/**
 * Verifies EVERY query in one or more `defineQueries` registries against a live migrated
 * PostgreSQL database using `PREPARE seroni_check_N AS <sql>` + `DEALLOCATE seroni_check_N`.
 *
 * Uses a single reserved connection with `SAVEPOINT` isolation per query so ALL failing
 * queries (bad column names, missing tables, type mismatches, syntax errors) are collected
 * and reported together.
 */
export async function checkQueries(
  db: Db,
  registry: DefinedQueriesRegistry | readonly DefinedQueriesRegistry[],
): Promise<Result<void, readonly QueryCheckError[]>> {
  const registries = Array.isArray(registry) ? registry : [registry];
  const queries: RegisteredQueryMeta[] = [];
  for (const reg of registries) {
    const items = reg[DEFINED_QUERIES_META];
    if (items) {
      queries.push(...items);
    }
  }
  if (queries.length === 0) {
    return ok(undefined);
  }

  const txRes = await db._client.begin("read committed");
  if (!txRes.ok) {
    return err([
      {
        queryName: "<connection>",
        sql: "",
        error: txRes.error,
        message: txRes.error.message,
      },
    ]);
  }
  const tx = txRes.value;
  const failures: QueryCheckError[] = [];

  try {
    for (let i = 0; i < queries.length; i++) {
      const q = queries[i]!;
      const stmtName = `seroni_check_${i}`;

      const spRes = await tx.execSimple("SAVEPOINT seroni_check_sp");
      if (!spRes.ok) {
        failures.push({
          queryName: q.name,
          sql: q.checkSql,
          error: spRes.error,
          message: spRes.error.message,
        });
        break;
      }

      const prepRes = await tx.execSimple(`PREPARE ${stmtName} AS\n${q.checkSql}`);
      if (!prepRes.ok) {
        failures.push({
          queryName: q.name,
          sql: q.checkSql,
          error: prepRes.error,
          message: prepRes.error.message,
        });
      }
      const tidied = await tx.execSimple(
        prepRes.ok ? `DEALLOCATE ${stmtName}; RELEASE SAVEPOINT seroni_check_sp` : "ROLLBACK TO SAVEPOINT seroni_check_sp; RELEASE SAVEPOINT seroni_check_sp",
      );
      // the next query would fail on the broken transaction and be blamed for it
      if (!tidied.ok) {
        failures.push({ queryName: q.name, sql: q.checkSql, error: tidied.error, message: tidied.error.message });
        break;
      }
    }
  } finally {
    await tx.rollback();
  }

  if (failures.length > 0) {
    return err(failures);
  }
  return ok(undefined);
}

/**
 * Test convenience helper around `checkQueries`: throws `QueryCheckFailedError`
 * listing every failing query name and PostgreSQL error message if any query fails `PREPARE`.
 */
export async function assertQueriesValid(
  db: Db,
  registry: DefinedQueriesRegistry | readonly DefinedQueriesRegistry[],
): Promise<void> {
  const res = await checkQueries(db, registry);
  if (!res.ok) {
    throw new QueryCheckFailedError(res.error);
  }
}
