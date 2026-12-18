import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { formatStartupError } from "@seroni/core";
import {
  buildSqlClientContractCases,
  createDbHandle,
  createKysely,
  execKysely,
  MIGRATION_LOCK_KEY,
  normalizePostgresUrl,
  readSchemaHistory,
  runMigrations,
  withTransaction,
  type StatementTraceEvent,
} from "@seroni/db";
import { LOCKS_MIGRATION_SET } from "@seroni/locks";
import { RUNTIME_NAME, createSqlClient } from "@seroni/runtime";
import {
  acquireTestPostgres,
  createIsolatedDatabase,
  readConformanceJson,
} from "@seroni/testing";
import { OUTBOX_MIGRATION_SET } from "@seroni/usecase";
import { ORDERS_MIGRATION_SET } from "../../../examples/orders-demo/src/migrations.ts";

interface MigrationConformance {
  module: string;
  rows: { version: number; description: string; checksum: string }[];
}

interface WidgetDb {
  widgets: {
    id: string;
    code: string;
    qty: number;
  };
}

let pgHandle: Awaited<ReturnType<typeof acquireTestPostgres>>;

before(async () => {
  pgHandle = await acquireTestPostgres();
});

after(() => {
  pgHandle?.release();
});

describe(`@seroni/db SqlClient contract suite (${RUNTIME_NAME})`, () => {
  const cases = buildSqlClientContractCases({
    name: `${RUNTIME_NAME}-sql`,
    async createClient() {
      const iso = await createIsolatedDatabase(pgHandle.baseUrl, createSqlClient);
      // Attach drop handle via symbol so destroyClient drops the DB cleanly
      (iso.client as unknown as { __drop?: () => Promise<void> }).__drop = () => iso.drop();
      return iso.client;
    },
    async destroyClient(client) {
      const drop = (client as unknown as { __drop?: () => Promise<void> }).__drop;
      if (drop) await drop();
      else await client.close();
    },
  });

  for (const c of cases) {
    it(c.name, () => c.run());
  }
});

describe("@seroni/db migrations conformance & Kysely typed SQL", () => {
  it("reproduces exact fw_schema_history rows for outbox, orders, and locks-database", async () => {
    const iso = await createIsolatedDatabase(pgHandle.baseUrl, createSqlClient);
    try {
      const res = await runMigrations(iso.db, [
        OUTBOX_MIGRATION_SET,
        ORDERS_MIGRATION_SET,
        LOCKS_MIGRATION_SET,
      ]);
      assert.equal(res.ok, true, !res.ok ? res.error.problems.map((p) => p.message).join("; ") : "");

      const outboxVec = readConformanceJson<MigrationConformance>("migrations/outbox.json");
      const ordersVec = readConformanceJson<MigrationConformance>("migrations/orders.json");
      const locksVec = readConformanceJson<MigrationConformance>("migrations/locks-database.json");

      for (const vec of [outboxVec, ordersVec, locksVec]) {
        const hist = await readSchemaHistory(iso.db, vec.module);
        assert.equal(hist.ok, true);
        if (hist.ok) {
          assert.deepEqual(
            hist.value.map((r) => ({
              version: r.version,
              description: r.description,
              checksum: r.checksum,
            })),
            vec.rows,
            `migration history mismatch for module ${vec.module}`,
          );
        }
      }

      // Re-running is idempotent (0 newly applied)
      const second = await runMigrations(iso.db, [
        OUTBOX_MIGRATION_SET,
        ORDERS_MIGRATION_SET,
        LOCKS_MIGRATION_SET,
      ]);
      assert.equal(second.ok, true);
      if (second.ok) {
        assert.equal(second.value.length, 0);
      }

      // Changed checksum fails start-up
      const tampered = await runMigrations(iso.db, [
        {
          module: "orders",
          migrations: [{ version: 1, description: "create orders", sql: "SELECT 1;" }],
        },
      ]);
      assert.equal(tampered.ok, false);
      if (!tampered.ok) {
        assert.ok(tampered.error.problems[0]?.message.includes("checksum mismatch"));
      }
    } finally {
      await iso.drop();
    }
  });

  it("runs beside the Go and Java runners: their lock, their table, and a pool of one", async () => {
    const iso = await createIsolatedDatabase(pgHandle.baseUrl, createSqlClient);
    const single = await createSqlClient({ url: iso.url, maxConnections: 1 });
    try {
      const vec = readConformanceJson<MigrationConformance>("migrations/locks-database.json");
      assert.equal(Buffer.from(MIGRATION_LOCK_KEY.toString(16), "hex").toString("latin1"), "FW_MIGRA");
      // The table as Go and Java make it: `applied_at` has no default.
      const made = await iso.client.execSimple(
        "CREATE TABLE fw_schema_history (module text NOT NULL, version int NOT NULL, description text NOT NULL, " +
          "checksum text NOT NULL, applied_at timestamptz NOT NULL, PRIMARY KEY (module, version))",
      );
      assert.ok(made.ok);

      const other = await iso.client.begin();
      assert.ok(other.ok);
      const locked = await other.value.query(`SELECT pg_advisory_lock(${MIGRATION_LOCK_KEY})`);
      assert.ok(locked.ok);
      let done = false;
      const run = runMigrations(createDbHandle("main", single), [LOCKS_MIGRATION_SET]).then((r) => {
        done = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(done, false, "did not wait for the lock of another runner");
      const unlocked = await other.value.query(`SELECT pg_advisory_unlock(${MIGRATION_LOCK_KEY})`);
      assert.ok(unlocked.ok);
      await other.value.rollback();

      const res = await run;
      assert.ok(res.ok, res.ok ? "" : formatStartupError(res.error));
      assert.equal(res.value.length, vec.rows.length);
      const left = await iso.client.query(
        "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND database = " +
          "(SELECT oid FROM pg_database WHERE datname = current_database())",
      );
      assert.ok(left.ok);
      assert.equal(left.value.rows[0]?.["n"], 0);
    } finally {
      await single.close();
      await iso.drop();
    }
  });

  it("passes a username and password with a % to the driver unchanged", () => {
    const url = new URL(
      normalizePostgresUrl({ url: "jdbc:postgresql://db.example.test/app", username: "a%b", password: "p%41@/:" }),
    );
    assert.equal(decodeURIComponent(url.username), "a%b");
    assert.equal(decodeURIComponent(url.password), "p%41@/:");
  });

  it("supports Kysely typed SQL over Db and Tx with tracing and 23505 error mapping", async () => {
    const iso = await createIsolatedDatabase(pgHandle.baseUrl, createSqlClient);
    try {
      const traced: StatementTraceEvent[] = [];
      const db = createDbHandle("main", iso.client, {
        tracer: (ev) => traced.push(ev),
      });

      const ddl = await iso.client.execSimple(
        "CREATE TABLE widgets (id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, qty INTEGER NOT NULL);",
      );
      assert.equal(ddl.ok, true);

      // Typed insert inside withTransaction
      const txRes = await withTransaction(
        db,
        async (tx) => {
          const ktx = createKysely<WidgetDb>(tx);
          return execKysely(() =>
            ktx
              .insertInto("widgets")
              .values({ id: "w1", code: "W-01", qty: 5 })
              .returning(["id", "code", "qty"])
              .executeTakeFirstOrThrow(),
          );
        },
        (e) => e,
      );
      assert.equal(txRes.ok, true);
      if (txRes.ok) {
        assert.deepEqual(txRes.value, { id: "w1", code: "W-01", qty: 5 });
      }

      // Typed select on Db
      const kdb = createKysely<WidgetDb>(db);
      const found = await execKysely(() =>
        kdb.selectFrom("widgets").selectAll().where("id", "=", "w1").executeTakeFirst(),
      );
      assert.equal(found.ok, true);
      if (found.ok) {
        assert.equal(found.value?.code, "W-01");
      }

      // Unique violation through Kysely maps to DbError unique-violation
      const dup = await execKysely(() =>
        kdb.insertInto("widgets").values({ id: "w2", code: "W-01", qty: 1 }).execute(),
      );
      assert.equal(dup.ok, false);
      if (!dup.ok) {
        assert.equal(dup.error.kind, "unique-violation");
        assert.equal(dup.error.sqlState, "23505");
      }

      // Verify statement tracer recorded queries
      assert.ok(traced.length >= 3);
      assert.equal(traced[0]?.database, "main");
    } finally {
      await iso.drop();
    }
  });
});
