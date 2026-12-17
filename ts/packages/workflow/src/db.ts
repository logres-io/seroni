import { formatRfc3339, instantFromMillis, type Instant } from "@seroni/core";
import { openTx, type Db, type DbError, type OwnedTx, type SqlRow, type SqlValue, type Tx } from "@seroni/db";

/** A database failure carried through engine code; turned into a `Result` at every public boundary. */
export class DbFailure extends Error {
  readonly dbError: DbError;

  constructor(dbError: DbError) {
    super(dbError.message);
    this.name = "DbFailure";
    this.dbError = dbError;
  }
}

type Queryable = Pick<Tx, "query" | "execute">;

/** Runs a query; a failure throws a `DbFailure`. */
export async function rows(
  q: Queryable,
  sql: string,
  params: readonly SqlValue[] = [],
): Promise<readonly SqlRow[]> {
  const res = await q.query(sql, params);
  if (!res.ok) throw new DbFailure(res.error);
  return res.value.rows;
}

/** Runs a statement and answers the number of rows it changed; a failure throws a `DbFailure`. */
export async function exec(q: Queryable, sql: string, params: readonly SqlValue[] = []): Promise<number> {
  const res = await q.execute(sql, params);
  if (!res.ok) throw new DbFailure(res.error);
  return res.value;
}

/** A transaction with an explicit commit; whatever is not committed is rolled back by `close`. */
export class Txn {
  readonly #tx: OwnedTx;
  readonly #after: (() => void)[] = [];
  #open = true;

  private constructor(tx: OwnedTx) {
    this.#tx = tx;
  }

  static async begin(db: Db): Promise<Txn> {
    const res = await openTx(db);
    if (!res.ok) throw new DbFailure(res.error);
    return new Txn(res.value);
  }

  get tx(): Tx {
    return this.#tx;
  }

  async commit(): Promise<void> {
    if (!this.#open) return;
    this.#open = false;
    const res = await this.#tx.commit();
    if (!res.ok) {
      await this.#tx.rollback();
      throw new DbFailure(res.error);
    }
    for (const fn of this.#after) fn();
  }

  /** Runs `fn` once this transaction has committed; never when it is rolled back. `fn` must not throw. */
  afterCommit(fn: () => void): void {
    this.#after.push(fn);
  }

  /** Rolls back unless committed; safe to call twice and never throws. */
  async close(): Promise<void> {
    if (!this.#open) return;
    this.#open = false;
    try {
      await this.#tx.rollback();
    } catch {
      // the connection is gone; there is nothing left to roll back
    }
  }
}

/** Runs `fn` in a transaction that `fn` commits itself; rolled back when it does not or throws. */
export async function inTxn<T>(db: Db, fn: (t: Txn) => Promise<T>): Promise<T> {
  const t = await Txn.begin(db);
  try {
    return await fn(t);
  } finally {
    await t.close();
  }
}

/** `ms(col, alias)`: a timestamptz column as epoch milliseconds. */
export function ms(col: string, alias: string = col): string {
  return `(FLOOR(EXTRACT(EPOCH FROM ${col}) * 1000))::bigint AS ${alias}`;
}

export function ts(i: Instant | number): string {
  return formatRfc3339(instantFromMillis(i));
}

export function str(v: unknown): string {
  return v === null || v === undefined ? "" : String(v);
}

export function optStr(v: unknown): string | undefined {
  if (v === null || v === undefined) return undefined;
  const s = String(v);
  return s === "" ? undefined : s;
}

export function num(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "bigint") return Number(v);
  if (typeof v === "string") return Number(v);
  return 0;
}

export function optNum(v: unknown): number | undefined {
  return v === null || v === undefined ? undefined : num(v);
}

export function bool(v: unknown): boolean {
  return v === true || v === "t" || v === "true";
}

export function instantOf(v: number): Instant {
  return instantFromMillis(v);
}
