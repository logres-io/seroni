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
import { err, ok, type Result } from "@seroni/core";
import type { Db, Tx } from "./databases.ts";
import type { DbError, SqlValue } from "./sql-client.ts";

/**
 * Thrown internally by the Kysely driver adapter when the underlying Seroni `Db`/`Tx`
 * returns a `DbError`. Use `execKysely` to catch it cleanly back into `Result<T, DbError>`.
 */
export class SeroniKyselyDbError extends Error {
  readonly dbError: DbError;

  constructor(dbError: DbError) {
    super(dbError.message);
    this.name = "SeroniKyselyDbError";
    this.dbError = dbError;
  }
}

class SeroniKyselyConnection implements DatabaseConnection {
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
      throw new SeroniKyselyDbError(res.error);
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

class SeroniKyselyDriver implements Driver {
  readonly #conn: SeroniKyselyConnection;

  constructor(target: Db | Tx) {
    this.#conn = new SeroniKyselyConnection(target);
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
      "Transactions must be managed by Seroni UseCaseRunner or withTransaction(), not Kysely.transaction()",
    );
  }

  async commitTransaction(_connection: DatabaseConnection): Promise<void> {
    throw new Error("Transactions must be managed by Seroni");
  }

  async rollbackTransaction(_connection: DatabaseConnection): Promise<void> {
    throw new Error("Transactions must be managed by Seroni");
  }

  async releaseConnection(_connection: DatabaseConnection): Promise<void> {}

  async destroy(): Promise<void> {}
}

/**
 * Lightweight Kysely PostgreSQL dialect wrapping a Seroni `Db` or `Tx`.
 * Works identically on both `Bun.SQL` (Bun) and `postgres.js` (Node) with zero codegen.
 */
export class SeroniKyselyDialect implements Dialect {
  readonly #target: Db | Tx;

  constructor(target: Db | Tx) {
    this.#target = target;
  }

  createAdapter(): PostgresAdapter {
    return new PostgresAdapter();
  }

  createDriver(): Driver {
    return new SeroniKyselyDriver(this.#target);
  }

  createIntrospector(db: Kysely<unknown>): PostgresIntrospector {
    return new PostgresIntrospector(db);
  }

  createQueryCompiler(): PostgresQueryCompiler {
    return new PostgresQueryCompiler();
  }
}

/**
 * Creates a compile-time typed Kysely query builder backed by a Seroni `Db` or `Tx`.
 * All queries go through Seroni's `SqlClient` port and statement tracer.
 */
export function createKysely<DB>(dbOrTx: Db | Tx): Kysely<DB> {
  return new Kysely<DB>({
    dialect: new SeroniKyselyDialect(dbOrTx),
  });
}

/**
 * Runs a Kysely query operation and converts any underlying `SeroniKyselyDbError`
 * back into Seroni's `Result<T, DbError>` value.
 */
export async function execKysely<T>(fn: () => Promise<T>): Promise<Result<T, DbError>> {
  try {
    return ok(await fn());
  } catch (thrown: unknown) {
    if (thrown instanceof SeroniKyselyDbError) {
      return err(thrown.dbError);
    }
    return err({
      kind: "other",
      message: thrown instanceof Error ? thrown.message : String(thrown),
    });
  }
}
