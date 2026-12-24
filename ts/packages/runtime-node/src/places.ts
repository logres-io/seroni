import { translateQuestionPlaceholders, type DbError, type SqlValue } from "@seroni/db";

/** The statement for a driver. One without parameters has no placeholder, so its `?` is an operator. */
export function numbered(sql: string, params: readonly SqlValue[]): string {
  return params.length === 0 ? sql : translateQuestionPlaceholders(sql);
}

/**
 * The places of the pool: each statement and each transaction has a connection to itself. Without
 * this, postgres.js sends a statement that finds no free connection behind another one's, where it
 * waits for that one however long it takes, and nobody can tell how long it waited.
 */
export class Places {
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
