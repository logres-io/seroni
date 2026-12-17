import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createSqlClient } from "@seroni/runtime";
import { acquireTestPostgres } from "@seroni/testing";

// The rule (runtime-bun/src/sql-bun.ts): both runtimes return the same JavaScript value per column type.
describe("createSqlClient returns the same values on every runtime", () => {
  it("date and time columns are PostgreSQL's text with microseconds; int8 and numeric are strings", async () => {
    const pg = await acquireTestPostgres();
    const client = await createSqlClient({ url: pg.baseUrl });
    try {
      const res = await client.query(
        `SELECT '2026-10-13 08:00:03.123456+00'::timestamptz AS tstz,
                '2026-10-13 08:00:03.123456'::timestamp AS ts,
                '2026-10-13'::date AS d,
                '12345.6789'::numeric AS num,
                9007199254740993::int8 AS i8,
                7::int4 AS i4,
                '{"a":[1,2],"b":null}'::jsonb AS jb,
                '\\xdeadbeef'::bytea AS by,
                ARRAY[1,2,3] AS ia,
                ARRAY['a','b'] AS ta,
                ARRAY['2026-10-13 08:00:03.123456+00'::timestamptz] AS tsa,
                ARRAY[9007199254740993::int8] AS i8a,
                true AS b,
                NULL::text AS n`,
      );
      assert.ok(res.ok, JSON.stringify(res));
      const row = res.value.rows[0]!;
      assert.equal(row["tstz"], "2026-10-13 08:00:03.123456+00");
      assert.equal(row["ts"], "2026-10-13 08:00:03.123456");
      assert.equal(row["d"], "2026-10-13");
      assert.equal(row["num"], "12345.6789");
      assert.equal(row["i8"], "9007199254740993");
      assert.equal(row["i4"], 7);
      assert.deepEqual(row["jb"], { a: [1, 2], b: null });
      assert.ok(row["by"] instanceof Uint8Array);
      assert.deepEqual([...(row["by"] as Uint8Array)], [0xde, 0xad, 0xbe, 0xef]);
      assert.deepEqual(row["ia"], [1, 2, 3]);
      assert.deepEqual(row["ta"], ["a", "b"]);
      assert.deepEqual(row["tsa"], ["2026-10-13 08:00:03.123456+00"]);
      assert.deepEqual(row["i8a"], ["9007199254740993"]);
      assert.equal(row["b"], true);
      assert.equal(row["n"], null);
    } finally {
      await client.close();
      pg.release();
    }
  });
});
