import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { isNoTransaction, MIGRATION_LOCK_KEY, NO_TRANSACTION_MARKER, runMigrations, type MigrationSet, type SqlClient } from "@seroni/db";
import { createSqlClient } from "@seroni/runtime";
import { acquireTestPostgres, createIsolatedDatabase } from "@seroni/testing";
import { OUTBOX_MIGRATION_SET } from "@seroni/usecase";

// Database contract section 2 (amended 2026-12-18), as Go's go/database/notransaction_test.go: a file whose first
// line is the no-transaction marker runs outside a transaction, an INVALID index it leaves is reported and the
// file not recorded, and a runner waiting for the advisory lock does not hold up a concurrent index build.

let pgHandle: Awaited<ReturnType<typeof acquireTestPostgres>>;
before(async () => {
  pgHandle = await acquireTestPostgres();
});
after(() => {
  pgHandle?.release();
});

type Iso = Awaited<ReturnType<typeof createIsolatedDatabase>>;

async function withDb(fn: (iso: Iso) => Promise<void>): Promise<void> {
  const iso = await createIsolatedDatabase(pgHandle.baseUrl, createSqlClient);
  try {
    await fn(iso);
  } finally {
    await iso.drop();
  }
}

async function rows(client: SqlClient, sql: string, params: readonly (string | number)[] = []): Promise<Record<string, unknown>[]> {
  const res = await client.query(sql, params);
  assert.ok(res.ok, res.ok ? "" : res.error.message);
  return [...res.value.rows];
}

async function historyVersions(client: SqlClient, module: string): Promise<number[]> {
  return (await rows(client, "SELECT version FROM fw_schema_history WHERE module = $1 ORDER BY version", [module])).map((r) => Number(r["version"]));
}

async function indexState(client: SqlClient, name: string): Promise<{ exists: boolean; valid: boolean }> {
  const [r] = await rows(client, "SELECT count(*) > 0 AS e, coalesce(bool_and(indisvalid), false) AS v FROM pg_index WHERE indexrelid = to_regclass($1)", [name]);
  return { exists: r?.["e"] === true, valid: r?.["v"] === true };
}

/** The start-up problems of a run, "" when it succeeded. */
function why(res: Awaited<ReturnType<typeof runMigrations>>): string {
  return res.ok ? "" : res.error.problems.map((p) => p.message).join("\n");
}

/** The problems of a run that must have failed. */
function problems(res: Awaited<ReturnType<typeof runMigrations>>): string {
  assert.equal(res.ok, false, "start-up should have failed");
  return why(res);
}

const CREATE_T = "CREATE TABLE t (id int); INSERT INTO t SELECT generate_series(1, 100);";

function set(files: Readonly<Record<number, string>>): MigrationSet[] {
  return [{ module: "m", migrations: Object.entries(files).map(([v, sql]) => ({ version: Number(v), description: `file ${v}`, sql })) }];
}

describe("@seroni/db migrations: a file outside a transaction", () => {
  it("reads the marker only as the whole first line, trailing blanks and a CR allowed", () => {
    assert.equal(isNoTransaction(`${NO_TRANSACTION_MARKER}\nCREATE INDEX x`), true);
    assert.equal(isNoTransaction(`${NO_TRANSACTION_MARKER} \t\r\n-- x\r\n`), true);
    assert.equal(isNoTransaction(NO_TRANSACTION_MARKER), true);
    assert.equal(isNoTransaction(`-- the index\n${NO_TRANSACTION_MARKER}\n`), false);
    assert.equal(isNoTransaction("--no-transaction\n"), false);
    assert.equal(isNoTransaction(` ${NO_TRANSACTION_MARKER}\n`), false);
    assert.equal(isNoTransaction(`${NO_TRANSACTION_MARKER}s\n`), false);
  });

  it("runs a file marked no-transaction outside one, once", () =>
    withDb(async (iso) => {
      const sets = set({
        1: CREATE_T,
        // CRLF line ends and trailing blanks on the marker line are allowed
        2: `${NO_TRANSACTION_MARKER} \r\n-- built while t is written\r\nCREATE INDEX CONCURRENTLY IF NOT EXISTS t_id ON t (id);\r\n`,
      });
      for (const run of [1, 2]) {
        const res = await runMigrations(iso.db, sets);
        assert.ok(res.ok, `run ${run}: ${why(res)}`);
        assert.equal(res.value.length, run === 1 ? 2 : 0, `run ${run} applied`);
      }
      assert.deepEqual(await indexState(iso.client, "t_id"), { exists: true, valid: true });
      assert.deepEqual(await historyVersions(iso.client, "m"), [1, 2]);
    }));

  for (const [name, body] of [
    ["no marker", "CREATE INDEX CONCURRENTLY t_id ON t (id)"],
    ["marker on line two", `-- the index\n${NO_TRANSACTION_MARKER}\nCREATE INDEX CONCURRENTLY t_id ON t (id)`],
    ["marker without a space", "--no-transaction\nCREATE INDEX CONCURRENTLY t_id ON t (id)"],
  ] as const) {
    it(`runs a file in a transaction without the marker on its first line: ${name}`, () =>
      withDb(async (iso) => {
        const text = problems(await runMigrations(iso.db, set({ 1: CREATE_T, 2: body })));
        assert.match(text, /V2 \(file 2\) failed: /);
        assert.match(text, /cannot run inside a transaction block/);
        assert.deepEqual(await historyVersions(iso.client, "m"), [1]);
      }));
  }

  // A concurrent build that fails leaves an INVALID index, and IF NOT EXISTS passes over it on the next run: the
  // runner names it and does not record the file until it is dropped.
  it("reports an INVALID index and does not record the file", () =>
    withDb(async (iso) => {
      const sets = set({
        1: `${CREATE_T} INSERT INTO t VALUES (7);`, // 7 twice: the unique build fails
        2: `${NO_TRANSACTION_MARKER}\nCREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS t_unique ON t (id)`,
      });
      const first = problems(await runMigrations(iso.db, sets));
      assert.ok(first.includes("V2 (file 2): migration failed; it ran outside a transaction, so nothing was rolled back: "), first);
      assert.deepEqual(await indexState(iso.client, "t_unique"), { exists: true, valid: false });

      const second = problems(await runMigrations(iso.db, sets));
      const want =
        "V2 (file 2): INVALID index t_unique: a CREATE INDEX CONCURRENTLY that failed or was cancelled leaves one, " +
        "and IF NOT EXISTS passes over it. The file is not recorded as applied; run DROP INDEX CONCURRENTLY t_unique; and start again";
      assert.ok(second.includes(want), `${second}\nwant ${want}`);
      assert.deepEqual(await historyVersions(iso.client, "m"), [1]);

      // the operator's fix: drop the index (and here, the duplicate), then start again
      assert.ok((await iso.client.execSimple("DROP INDEX CONCURRENTLY t_unique")).ok);
      assert.ok((await iso.client.execute("DELETE FROM t WHERE ctid = (SELECT max(ctid) FROM t WHERE id = 7)")).ok);
      const fixed = await runMigrations(iso.db, sets);
      assert.ok(fixed.ok, why(fixed));
      assert.deepEqual(await indexState(iso.client, "t_unique"), { exists: true, valid: true });
      assert.deepEqual(await historyVersions(iso.client, "m"), [1, 2]);
    }));

  // A runner that waits for the advisory lock holds no snapshot while it waits, so a concurrent index build of the
  // lock's holder does not wait for it. Waiting in pg_advisory_lock would: the deadlock detector then ends the build
  // or the waiting runner.
  it("waits for the lock without holding up a concurrent index build", () =>
    withDb(async (iso) => {
      const holderClient = await createSqlClient({ url: iso.url, maxConnections: 1 });
      const pinned = await holderClient.begin("read committed");
      assert.ok(pinned.ok);
      const holder = pinned.value;
      try {
        assert.ok((await holder.execSimple(`COMMIT; ${CREATE_T} SET statement_timeout = '20s'`)).ok);
        assert.ok((await holder.execSimple(`SELECT pg_advisory_lock(${MIGRATION_LOCK_KEY})`)).ok);

        let settled = false;
        const running = runMigrations(iso.db, set({ 1: "CREATE TABLE u (id int)" })).finally(() => {
          settled = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 500)); // the runner is waiting for the lock

        const build = await holder.execSimple("CREATE INDEX CONCURRENTLY t_id ON t (id)");
        assert.ok(build.ok, `the concurrent build while a runner waits: ${build.ok ? "" : build.error.message}`);
        assert.equal(settled, false, "the runner did not wait for the lock");
        assert.ok((await holder.execSimple(`SELECT pg_advisory_unlock(${MIGRATION_LOCK_KEY})`)).ok);
        const res = await running;
        assert.ok(res.ok, `the runner after the lock was released: ${why(res)}`);
        assert.deepEqual(await indexState(iso.client, "t_id"), { exists: true, valid: true });
      } finally {
        await holder.rollback();
        await holderClient.close();
      }
    }));
});

// As Go's usecase/outbox_migrations_test.go: V0005 builds the index the Logres outbox poller looks for,
// (created_at, id) WHERE status = 0, concurrently and outside a transaction; it is valid, and a second run changes
// nothing.
describe("@seroni/db migrations: the outbox's pending-age index", () => {
  it("is built valid by V0005, and a second run changes nothing", () =>
    withDb(async (iso) => {
      for (const run of [1, 2]) {
        const res = await runMigrations(iso.db, [OUTBOX_MIGRATION_SET]);
        assert.ok(res.ok, `run ${run}: ${why(res)}`);
        const [r] = await rows(
          iso.client,
          `SELECT pg_get_indexdef(i.indexrelid) AS def, i.indisvalid AS valid,
             (SELECT count(*)::int FROM pg_indexes WHERE tablename = 'outbox_messages') AS indexes,
             (SELECT count(*)::int FROM fw_schema_history WHERE module = 'outbox') AS versions
           FROM pg_index i WHERE i.indexrelid = 'idx_outbox_messages_pending_age'::regclass`,
        );
        assert.equal(r?.["def"], "CREATE INDEX idx_outbox_messages_pending_age ON public.outbox_messages USING btree (created_at, id) WHERE (status = 0)");
        assert.equal(r?.["valid"], true);
        // the primary key, the three indexes of V0001 and this one; five files applied
        assert.equal(r?.["indexes"], 5, `run ${run}: indexes on outbox_messages`);
        assert.equal(r?.["versions"], 5, `run ${run}: outbox history rows`);
      }
    }));
});
