import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Dialect,
  type Driver,
  type QueryResult,
  type TransactionSettings,
} from "kysely";
import { err, ok, type Result } from "@tarva/core";
import type { Db, Tx } from "./databases.ts";
import type { DbError, SqlValue } from "./sql-client.ts";

/**
 * Thrown internally by the Kysely driver adapter when the underlying Tarva `Db`/`Tx`
 * returns a `DbError`. Use `execKysely` to catch it cleanly back into `Result<T, DbError>`.
 */
export class TarvaKyselyDbError extends Error {
  readonly dbError: DbError;

  constructor(dbError: DbError) {
    super(dbError.message);
    this.name = "TarvaKyselyDbError";
    this.dbError = dbError;
  }
}

class TarvaKyselyConnection implements DatabaseConnection {
  readonly #target: Db | Tx;

  constructor(target: Db | Tx) {
    this.#target = target;
  }

  async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
    const res = await this.#target.query(
      compiledQuery.sql,
      compiledQuery.parameters as readonly SqlValue[],
    );
    if (!res.ok) {
      throw new TarvaKyselyDbError(res.error);
    }
    return {
      rows: res.value.rows as R[],
      numAffectedRows: BigInt(res.value.rowCount),
    };
  }

  async *streamQuery<R>(
    compiledQuery: CompiledQuery,
    _chunkSize?: number,
  ): AsyncIterableIterator<QueryResult<R>> {
    yield await this.executeQuery<R>(compiledQuery);
  }
}

class TarvaKyselyDriver implements Driver {
  readonly #conn: TarvaKyselyConnection;

  constructor(target: Db | Tx) {
    this.#conn = new TarvaKyselyConnection(target);
  }

  async init(): Promise<void> {}

  async acquireConnection(): Promise<DatabaseConnection> {
    return this.#conn;
  }

  async beginTransaction(
    _connection: DatabaseConnection,
    _settings: TransactionSettings,
  ): Promise<void> {
    throw new Error(
      "Transactions must be managed by Tarva UseCaseRunner or withTransaction(), not Kysely.transaction()",
    );
  }

  async commitTransaction(_connection: DatabaseConnection): Promise<void> {
    throw new Error("Transactions must be managed by Tarva");
  }

  async rollbackTransaction(_connection: DatabaseConnection): Promise<void> {
    throw new Error("Transactions must be managed by Tarva");
  }

  async releaseConnection(_connection: DatabaseConnection): Promise<void> {}

  async destroy(): Promise<void> {}
}

/**
 * Lightweight Kysely PostgreSQL dialect wrapping a Tarva `Db` or `Tx`.
 * Works identically on both `Bun.SQL` (Bun) and `postgres.js` (Node) with zero codegen.
 */
export class TarvaKyselyDialect implements Dialect {
  readonly #target: Db | Tx;

  constructor(target: Db | Tx) {
    this.#target = target;
  }

  createAdapter(): PostgresAdapter {
    return new PostgresAdapter();
  }

  createDriver(): Driver {
    return new TarvaKyselyDriver(this.#target);
  }

  createIntrospector(db: Kysely<unknown>): PostgresIntrospector {
    return new PostgresIntrospector(db);
  }

  createQueryCompiler(): PostgresQueryCompiler {
    return new PostgresQueryCompiler();
  }
}

/**
 * Creates a compile-time typed Kysely query builder backed by a Tarva `Db` or `Tx`.
 * All queries go through Tarva's `SqlClient` port and statement tracer.
 */
export function createKysely<DB>(dbOrTx: Db | Tx): Kysely<DB> {
  return new Kysely<DB>({
    dialect: new TarvaKyselyDialect(dbOrTx),
  });
}

/**
 * Runs a Kysely query operation and converts any underlying `TarvaKyselyDbError`
 * back into Tarva's `Result<T, DbError>` value.
 */
export async function execKysely<T>(fn: () => Promise<T>): Promise<Result<T, DbError>> {
  try {
    return ok(await fn());
  } catch (thrown: unknown) {
    if (thrown instanceof TarvaKyselyDbError) {
      return err(thrown.dbError);
    }
    return err({
      kind: "other",
      message: thrown instanceof Error ? thrown.message : String(thrown),
    });
  }
}
