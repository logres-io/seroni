import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { err, ok } from "@seroni/core";
import {
  QueryCheckFailedError,
  assertQueriesValid,
  bindNamedSql,
  checkQueries,
  createDbHandle,
  defineQueries,
  parseNamedSql,
  sqlQuery,
  withTransaction,
  type StatementTraceEvent,
} from "@seroni/db";
import { RUNTIME_NAME, createSqlClient } from "@seroni/runtime";
import { acquireTestPostgres, createIsolatedDatabase } from "@seroni/testing";

describe("@seroni/db typed-sql parser & binder (unit)", () => {
  it("parses :param placeholders while skipping ::casts, quotes, dollar-quotes, and comments", () => {
    const raw = `
      -- leading comment with :ignored_line
      SELECT
        id::bigint,
        created_at::timestamptz,
        'literal :ignored_single and ''escaped :ignored_escaped''' AS s1,
        E'escaped \\' :ignored_e' AS s2,
        ":ignored_ident" AS "col""quote:ignored_ident2",
        $$dollar :ignored_dollar$$ AS s3,
        $tag$tagged :ignored_tag$tag$ AS s4,
        /* block comment :ignored_block /* nested :ignored_nested */ still :ignored_outer */
        arr[1:2] AS slice_val
      FROM items
      WHERE id = :id::bigint
        AND tenant = :tenant
        AND (note = :tenant OR code = :code)
    `;
    const parsed = parseNamedSql(raw);
    assert.deepEqual(parsed.paramNames, ["id", "tenant", "tenant", "code"]);
    assert.deepEqual(parsed.uniqueParams, ["id", "tenant", "code"]);
    assert.ok(parsed.sql.includes("id::bigint"));
    assert.ok(parsed.sql.includes("created_at::timestamptz"));
    assert.ok(parsed.sql.includes("'literal :ignored_single and ''escaped :ignored_escaped'''"));
    assert.ok(parsed.sql.includes('":ignored_ident"'));
    assert.ok(parsed.sql.includes("$$dollar :ignored_dollar$$"));
    assert.ok(parsed.sql.includes("$tag$tagged :ignored_tag$tag$"));
    assert.ok(parsed.sql.includes("arr[1:2]"));
    assert.ok(parsed.sql.includes("WHERE id = $1::bigint"));
    assert.ok(parsed.sql.includes("AND tenant = $2"));
    assert.ok(parsed.sql.includes("AND (note = $2 OR code = $3)"));
  });

  it("binds repeated params once and expands IN (:ids) arrays into positional placeholders", () => {
    const parsed = parseNamedSql(
      "SELECT id FROM items WHERE tenant = :tenant AND id IN (:ids) AND (owner = :tenant OR status = :status)",
    );
    const bound = bindNamedSql(parsed, {
      tenant: "acme",
      ids: ["i1", "i2", "i3"],
      status: "active",
    });
    assert.equal(bound.ok, true);
    if (!bound.ok) return;
    assert.equal(
      bound.value.sql,
      "SELECT id FROM items WHERE tenant = $1 AND id IN ($2, $3, $4) AND (owner = $1 OR status = $5)",
    );
    assert.deepEqual(bound.value.values, ["acme", "i1", "i2", "i3", "active"]);
  });

  it("allows null values and treats Uint8Array as a scalar, not an IN list", () => {
    const parsed = parseNamedSql("INSERT INTO blobs (note, data) VALUES (:note, :data)");
    const bytes = new Uint8Array([1, 2, 3]);
    const bound = bindNamedSql(parsed, { note: null, data: bytes });
    assert.equal(bound.ok, true);
    if (!bound.ok) return;
    assert.equal(bound.value.sql, "INSERT INTO blobs (note, data) VALUES ($1, $2)");
    assert.equal(bound.value.values.length, 2);
    assert.equal(bound.value.values[0], null);
    assert.equal(bound.value.values[1], bytes);
  });

  it("rejects missing params, unexpected params, and empty arrays cleanly", () => {
    const parsed = parseNamedSql("SELECT id FROM items WHERE tenant = :tenant AND id IN (:ids)");

    const missing = bindNamedSql(parsed, { tenant: "acme" });
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.match(missing.error.message, /Missing required SQL parameter ":ids"/);
    }

    const extra = bindNamedSql(parsed, { tenant: "acme", ids: ["a"], bogus: 123 });
    assert.equal(extra.ok, false);
    if (!extra.ok) {
      assert.match(extra.error.message, /Unexpected SQL parameter ":bogus"/);
    }

    const emptyArr = bindNamedSql(parsed, { tenant: "acme", ids: [] });
    assert.equal(emptyArr.ok, false);
    if (!emptyArr.ok) {
      assert.match(emptyArr.error.message, /Array SQL parameter ":ids" cannot be empty/);
    }
  });
});

let pgHandle: Awaited<ReturnType<typeof acquireTestPostgres>>;

before(async () => {
  pgHandle = await acquireTestPostgres();
});

after(() => {
  pgHandle?.release();
});

describe(`@seroni/db defineQueries & PG18 PREPARE checkQueries (${RUNTIME_NAME})`, () => {
  it("executes exec, execRows, one, optional, many, IN (:ids), tracing, and mapRow over Db and Tx", async () => {
    const iso = await createIsolatedDatabase(pgHandle.baseUrl, createSqlClient);
    try {
      const ddl = await iso.client.execSimple(`
        CREATE TABLE products (
          id TEXT PRIMARY KEY,
          sku TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          price_cents BIGINT NOT NULL
        );
      `);
      assert.equal(ddl.ok, true);

      const traced: StatementTraceEvent[] = [];
      const db = createDbHandle("main", iso.client, {
        tracer: (ev) => traced.push(ev),
      });

      interface Product {
        readonly id: string;
        readonly sku: string;
        readonly name: string;
        readonly priceCents: number;
      }

      const productQueries = defineQueries({
        insertProduct: {
          kind: "exec",
          sql: `
            INSERT INTO products (id, sku, name, price_cents)
            VALUES (:id, :sku, :name, :priceCents)
          `,
        },
        updatePrice: sqlQuery.execRows<{ readonly id: string; readonly priceCents: number }>(`
          UPDATE products
          SET price_cents = :priceCents
          WHERE id = :id
        `),
        getById: {
          kind: "one",
          sql: `
            SELECT id, sku, name, price_cents::bigint AS price_cents
            FROM products
            WHERE id = :id
          `,
          mapRow: (row): Product => ({
            id: String(row["id"]),
            sku: String(row["sku"]),
            name: String(row["name"]),
            priceCents: Number(row["price_cents"]),
          }),
        },
        findBySku: sqlQuery.optional<{ readonly sku: string }, Product>(
          `
            SELECT id, sku, name, price_cents
            FROM products
            WHERE sku = :sku
          `,
          (row) => {
            const cents = Number(row["price_cents"]);
            if (cents < 0) {
              return err({ kind: "other", message: "negative price" });
            }
            return ok({
              id: String(row["id"]),
              sku: String(row["sku"]),
              name: String(row["name"]),
              priceCents: cents,
            });
          },
        ),
        findByIds: sqlQuery.many<{ readonly ids: readonly string[] }, Product>(
          `
            SELECT id, sku, name, price_cents
            FROM products
            WHERE id IN (:ids)
            ORDER BY id ASC
          `,
          (row) => ({
            id: String(row["id"]),
            sku: String(row["sku"]),
            name: String(row["name"]),
            priceCents: Number(row["price_cents"]),
          }),
        ),
        searchByTerm: {
          kind: "many",
          sql: `
            SELECT id, sku, name, price_cents
            FROM products
            WHERE sku = :term OR name = :term
            ORDER BY id ASC
          `,
        },
        countAll: {
          kind: "one",
          sql: "SELECT COUNT(*)::int AS total FROM products",
          mapRow: (row) => Number(row["total"]),
        },
      });

      // Verify schema first via PG18 PREPARE!
      await assertQueriesValid(db, productQueries);

      // Insert inside a transaction (`Tx`)
      const txRes = await withTransaction(
        db,
        async (tx) => {
          const r1 = await productQueries.insertProduct(tx, {
            id: "p1",
            sku: "SKU-1",
            name: "Bolt",
            priceCents: 250,
          });
          if (!r1.ok) return r1;
          const r2 = await productQueries.insertProduct(tx, {
            id: "p2",
            sku: "SKU-2",
            name: "Nut",
            priceCents: 100,
          });
          if (!r2.ok) return r2;
          return productQueries.insertProduct(tx, {
            id: "p3",
            sku: "SKU-3",
            name: "Washer",
            priceCents: 50,
          });
        },
        (e) => e,
      );
      assert.equal(txRes.ok, true);

      // `one` without params
      const count = await productQueries.countAll(db);
      assert.equal(count.ok, true);
      if (count.ok) assert.equal(count.value, 3);

      // `one` with param & plain mapRow
      const one = await productQueries.getById(db, { id: "p1" });
      assert.equal(one.ok, true);
      if (one.ok) {
        assert.deepEqual(one.value, { id: "p1", sku: "SKU-1", name: "Bolt", priceCents: 250 });
      }

      // `one` errors on 0 rows
      const missingOne = await productQueries.getById(db, { id: "missing" });
      assert.equal(missingOne.ok, false);
      if (!missingOne.ok) {
        assert.match(missingOne.error.message, /expected 1 row, got 0/);
      }

      // `optional` returns undefined on 0 rows and mapped Result on 1 row
      const optMissing = await productQueries.findBySku(db, { sku: "NOPE" });
      assert.equal(optMissing.ok, true);
      if (optMissing.ok) assert.equal(optMissing.value, undefined);

      const optFound = await productQueries.findBySku(db, { sku: "SKU-2" });
      assert.equal(optFound.ok, true);
      if (optFound.ok) {
        assert.deepEqual(optFound.value, { id: "p2", sku: "SKU-2", name: "Nut", priceCents: 100 });
      }

      // `execRows` returns affected row count
      const upd = await productQueries.updatePrice(db, { id: "p2", priceCents: 150 });
      assert.equal(upd.ok, true);
      if (upd.ok) assert.equal(upd.value, 1);

      const updNone = await productQueries.updatePrice(db, { id: "p999", priceCents: 150 });
      assert.equal(updNone.ok, true);
      if (updNone.ok) assert.equal(updNone.value, 0);

      // `many` with `IN (:ids)` array expansion
      const byIds = await productQueries.findByIds(db, { ids: ["p1", "p3"] });
      assert.equal(byIds.ok, true);
      if (byIds.ok) {
        assert.deepEqual(
          byIds.value.map((p) => p.id),
          ["p1", "p3"],
        );
      }

      // `many` with repeated parameter
      const searched = await productQueries.searchByTerm(db, { term: "Nut" });
      assert.equal(searched.ok, true);
      if (searched.ok) {
        assert.equal(searched.value.length, 1);
        assert.equal(searched.value[0]?.["id"], "p2");
      }

      // `mapRow` returning `Err<DbError>` propagates cleanly
      const negUpd = await productQueries.updatePrice(db, { id: "p3", priceCents: -5 });
      assert.equal(negUpd.ok, true);
      const negFind = await productQueries.findBySku(db, { sku: "SKU-3" });
      assert.equal(negFind.ok, false);
      if (!negFind.ok) {
        assert.equal(negFind.error.message, "negative price");
      }

      // Verify `-- name: <queryName>` header labels every traced query cleanly
      const ops = new Set(traced.map((t) => t.operation));
      assert.ok(ops.has("insertProduct"));
      assert.ok(ops.has("countAll"));
      assert.ok(ops.has("getById"));
      assert.ok(ops.has("findBySku"));
      assert.ok(ops.has("updatePrice"));
      assert.ok(ops.has("findByIds"));
      assert.ok(ops.has("searchByTerm"));
    } finally {
      await iso.drop();
    }
  });

  it("checkQueries collects all schema errors (misspelled column, missing table, syntax) and leaves connection usable", async () => {
    const iso = await createIsolatedDatabase(pgHandle.baseUrl, createSqlClient);
    try {
      const ddl = await iso.client.execSimple(
        "CREATE TABLE accounts (id TEXT PRIMARY KEY, balance BIGINT NOT NULL);",
      );
      assert.equal(ddl.ok, true);

      const mixedQueries = defineQueries({
        validSelect: {
          kind: "optional",
          sql: "SELECT id, balance FROM accounts WHERE id = :id",
        },
        misspelledColumn: {
          kind: "optional",
          sql: "SELECT id, balancce FROM accounts WHERE id = :id",
        },
        missingTable: {
          kind: "many",
          sql: "SELECT id FROM nonexistent_accounts WHERE id IN (:ids)",
        },
        badSyntax: {
          kind: "exec",
          sql: "UPDAT accounts SET balance = :balance WHERE id = :id",
        },
        validAfterErrors: {
          kind: "many",
          sql: "SELECT id FROM accounts WHERE id IN (:ids) ORDER BY id ASC",
        },
      });

      const res = await checkQueries(iso.db, mixedQueries);
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.error.length, 3);
        const byName = new Map(res.error.map((e) => [e.queryName, e]));
        assert.ok(byName.has("misspelledColumn"));
        assert.match(byName.get("misspelledColumn")!.message, /balancce/i);
        assert.ok(byName.has("missingTable"));
        assert.match(byName.get("missingTable")!.message, /nonexistent_accounts/i);
        assert.ok(byName.has("badSyntax"));
        assert.match(byName.get("badSyntax")!.message, /syntax error/i);
      }

      // assertQueriesValid throws QueryCheckFailedError with all failing query names
      await assert.rejects(
        () => assertQueriesValid(iso.db, mixedQueries),
        (thrown: unknown) => {
          assert.ok(thrown instanceof QueryCheckFailedError);
          assert.equal(thrown.failures.length, 3);
          assert.match(thrown.message, /misspelledColumn/);
          assert.match(thrown.message, /missingTable/);
          assert.match(thrown.message, /badSyntax/);
          return true;
        },
      );

      // Connection pool remains completely healthy after failed PREPARE checks
      const sanity = await mixedQueries.validSelect(iso.db, { id: "a1" });
      assert.equal(sanity.ok, true);
      if (sanity.ok) assert.equal(sanity.value, undefined);
    } finally {
      await iso.drop();
    }
  });
});
