import assert from "node:assert/strict";
import { ok } from "@seroni/core";
import type { SqlClient } from "./sql-client.ts";

export interface SqlClientSuiteHarness {
  readonly name: string;
  createClient(): Promise<SqlClient>;
  destroyClient(client: SqlClient): Promise<void>;
}

export interface SqlClientContractCase {
  readonly name: string;
  run(): Promise<void>;
}

/**
 * Reusable contract test suite verifying any `SqlClient` adapter (`Bun.SQL`, `postgres.js`, etc.)
 * against Seroni's PostgreSQL guarantees:
 * - ping & pool stats
 * - parameterized query & execute
 * - READ COMMITTED transactions (commit & rollback)
 * - SQLSTATE 23505 unique-violation mapping
 * - multi-statement execSimple (migrations)
 * - int8, numeric, timestamptz fidelity
 */
export function buildSqlClientContractCases(
  harness: SqlClientSuiteHarness,
): readonly SqlClientContractCase[] {
  const withClient = async (fn: (client: SqlClient) => Promise<void>): Promise<void> => {
    const client = await harness.createClient();
    try {
      await fn(client);
    } finally {
      await harness.destroyClient(client);
    }
  };

  return [
    {
      name: `${harness.name}: ping and O(1) pool stats`,
      async run() {
        await withClient(async (client) => {
          const ping = await client.ping();
          assert.equal(ping.ok, true);
          const stats = client.stats();
          assert.ok(stats.max >= 1);
          assert.ok(stats.total >= 0);
          assert.ok(stats.active >= 0);
          assert.ok(stats.idle >= 0);
          assert.ok(stats.waiting >= 0);
        });
      },
    },
    {
      name: `${harness.name}: multi-statement execSimple, parameterized query and execute`,
      async run() {
        await withClient(async (client) => {
          const ddl = await client.execSimple(`
            CREATE TABLE sql_suite_items (
              id TEXT PRIMARY KEY,
              code TEXT NOT NULL UNIQUE,
              qty BIGINT NOT NULL,
              price NUMERIC(12, 2) NOT NULL,
              created_at TIMESTAMPTZ NOT NULL
            );
            CREATE INDEX idx_sql_suite_code ON sql_suite_items(code);
          `);
          assert.equal(ddl.ok, true);

          const ins = await client.execute(
            "INSERT INTO sql_suite_items (id, code, qty, price, created_at) VALUES ($1, $2, $3, $4, $5)",
            ["i1", "A-1", "9007199254740993", "1234.56", "2026-10-08T10:15:30.123456Z"],
          );
          assert.equal(ins.ok, true);
          if (ins.ok) assert.equal(ins.value, 1);

          const sel = await client.query(
            "SELECT id, code, qty, price, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS ts FROM sql_suite_items WHERE id = $1",
            ["i1"],
          );
          assert.equal(sel.ok, true);
          if (sel.ok) {
            assert.equal(sel.value.rows.length, 1);
            const row = sel.value.rows[0]!;
            assert.equal(row["id"], "i1");
            assert.equal(row["code"], "A-1");
            assert.equal(String(row["qty"]), "9007199254740993");
            assert.equal(String(row["price"]), "1234.56");
            assert.equal(row["ts"], "2026-10-08T10:15:30.123456Z");
          }

          const upd0 = await client.execute(
            "UPDATE sql_suite_items SET qty = $1 WHERE id = $2",
            ["42", "missing"],
          );
          assert.equal(upd0.ok, true);
          if (upd0.ok) assert.equal(upd0.value, 0);
        });
      },
    },
    {
      name: `${harness.name}: READ COMMITTED transaction commit and rollback`,
      async run() {
        await withClient(async (client) => {
          const ddl = await client.execSimple(
            "CREATE TABLE sql_suite_tx (id TEXT PRIMARY KEY, val TEXT NOT NULL);",
          );
          assert.equal(ddl.ok, true);

          // Committed tx
          const tx1 = await client.transaction(async (tx) => {
            const iso = await tx.query("SHOW transaction_isolation");
            assert.equal(iso.ok, true);
            if (iso.ok) {
              assert.equal(
                String(iso.value.rows[0]?.["transaction_isolation"]).toLowerCase(),
                "read committed",
              );
            }
            const r = await tx.execute("INSERT INTO sql_suite_tx (id, val) VALUES ($1, $2)", [
              "k1",
              "committed",
            ]);
            if (!r.ok) return r;
            return ok(r.value);
          }, "read committed");
          assert.equal(tx1.ok, true);

          // Rolled back tx
          const tx2Res = await client.begin("read committed");
          assert.equal(tx2Res.ok, true);
          if (tx2Res.ok) {
            const r = await tx2Res.value.execute(
              "INSERT INTO sql_suite_tx (id, val) VALUES ($1, $2)",
              ["k2", "rolled-back"],
            );
            assert.equal(r.ok, true);
            const rb = await tx2Res.value.rollback();
            assert.equal(rb.ok, true);
          }

          const rows = await client.query("SELECT id, val FROM sql_suite_tx ORDER BY id");
          assert.equal(rows.ok, true);
          if (rows.ok) {
            assert.deepEqual(rows.value.rows, [{ id: "k1", val: "committed" }]);
          }
        });
      },
    },
    {
      name: `${harness.name}: SQLSTATE 23505 maps to unique-violation`,
      async run() {
        await withClient(async (client) => {
          const ddl = await client.execSimple(
            "CREATE TABLE sql_suite_uniq (id TEXT PRIMARY KEY, code TEXT NOT NULL CONSTRAINT uq_sql_suite_code UNIQUE);",
          );
          assert.equal(ddl.ok, true);

          const first = await client.execute(
            "INSERT INTO sql_suite_uniq (id, code) VALUES ($1, $2)",
            ["1", "DUP"],
          );
          assert.equal(first.ok, true);

          const second = await client.execute(
            "INSERT INTO sql_suite_uniq (id, code) VALUES ($1, $2)",
            ["2", "DUP"],
          );
          assert.equal(second.ok, false);
          if (!second.ok) {
            assert.equal(second.error.kind, "unique-violation");
            assert.equal(second.error.sqlState, "23505");
          }
        });
      },
    },
  ];
}
