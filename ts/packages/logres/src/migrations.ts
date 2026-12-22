import { ok, type Result } from "@seroni/core";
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
 *
 * The record commits only with work that succeeded: an `err` rolls everything back, record included, and is
 * the result; a throw rolls back and is thrown on. Either way a redelivery runs the work again.
 */
export async function runDispatchOnce<T, E>(
  db: Db,
  handlerName: string,
  jobId: string,
  work: (tx: Tx) => Promise<Result<T, E>>,
): Promise<Result<OnceResult<T>, E | DbError>> {
  if (!HANDLER_NAME_RE.test(handlerName)) {
    throw new Error(`Invalid dispatch once handler name '${handlerName}'`);
  }
  if (!jobId || jobId.length > 128) {
    throw new Error("Invalid dispatch jobId");
  }

  return withTransaction<OnceResult<T>, E | DbError>(
    db,
    async (tx) => {
      const ins = await tx.execute(
        `INSERT INTO fw_dispatch_once (handler, job_id) VALUES ($1, $2) ON CONFLICT (handler, job_id) DO NOTHING`,
        [handlerName, jobId],
      );
      if (!ins.ok) return ins;
      if (ins.value === 0) return ok({ kind: "already-done" });
      const done = await work(tx);
      return done.ok ? ok({ kind: "ran", value: done.value }) : done;
    },
    (e) => e,
  );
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
