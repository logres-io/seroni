import { err, ok, type Result } from "@seroni/core";
import { withTransaction, type Db, type DbError, type MigrationSet, type Tx } from "@seroni/db";

const HANDLER_NAME_RE = /^[A-Za-z0-9._:-]{1,200}$/;
const PURGE_BATCH = 5_000;
const PURGE_MAX_BATCHES = 200;

export const LOGRES_MIGRATION_SET: MigrationSet = {
  module: "flowcatalyst",
  migrations: [
    {
      version: 1,
      description: "create_dispatch_once",
      sql: `-- DispatchDelivery.once: one row per (handler, dispatch job) whose work has committed.
CREATE TABLE fw_dispatch_once (
    handler      text        NOT NULL,
    job_id       text        NOT NULL,
    processed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (handler, job_id)
);
`,
    },
  ],
};

export type OnceResult<T> =
  | { readonly kind: "ran"; readonly value: T }
  | { readonly kind: "already-done" };

/**
 * Executes `work` at most once per `(handlerName, jobId)` inside a single PostgreSQL
 * `READ COMMITTED` transaction on `fw_dispatch_once`.
 * Inserts the sentinel row FIRST (`ON CONFLICT DO NOTHING`) so concurrent repeats block
 * on the primary key until the first transaction commits (and then skip) or rolls back (and then run).
 */
export async function runDispatchOnce<T>(
  db: Db,
  handlerName: string,
  jobId: string,
  work: (tx: Tx) => Promise<T>,
): Promise<Result<OnceResult<T>, DbError>> {
  if (!HANDLER_NAME_RE.test(handlerName)) {
    throw new Error(`Invalid dispatch once handler name '${handlerName}'`);
  }
  if (!jobId || jobId.length > 128) {
    throw new Error("Invalid dispatch jobId");
  }

  let outcome: OnceResult<T> = { kind: "already-done" };
  let workError: unknown;
  let hadWorkError = false;

  const txRes = await withTransaction<OnceResult<T>, DbError>(
    db,
    async (tx) => {
      const ins = await tx.execute(
        `INSERT INTO fw_dispatch_once (handler, job_id) VALUES ($1, $2) ON CONFLICT (handler, job_id) DO NOTHING`,
        [handlerName, jobId],
      );
      if (!ins.ok) return ins;
      if (ins.value === 0) {
        outcome = { kind: "already-done" };
        return ok(outcome);
      }
      try {
        const value = await work(tx);
        outcome = { kind: "ran", value };
        return ok(outcome);
      } catch (e: unknown) {
        hadWorkError = true;
        workError = e;
        return err({ kind: "other", message: "dispatch once work threw" });
      }
    },
    (e) => e,
  );

  if (hadWorkError) {
    throw workError;
  }
  return txRes;
}

/**
 * Deletes `fw_dispatch_once` rows older than `olderThanIso` (RFC 3339 timestamp), a batch per
 * statement and at most 200 batches; returns how many.
 */
export async function purgeDispatchOnce(
  db: Db,
  olderThanIso: string,
  batchSize = PURGE_BATCH,
): Promise<Result<number, DbError>> {
  let total = 0;
  for (let i = 0; i < PURGE_MAX_BATCHES; i++) {
    const res = await db.execute(
      `DELETE FROM fw_dispatch_once WHERE ctid IN
         (SELECT ctid FROM fw_dispatch_once WHERE processed_at < $1::timestamptz LIMIT $2)`,
      [olderThanIso, batchSize],
    );
    if (!res.ok) return res;
    total += res.value;
    if (res.value < batchSize) break;
  }
  return ok(total);
}
