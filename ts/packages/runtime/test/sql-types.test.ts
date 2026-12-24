import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createSqlClient } from "@seroni/runtime";
import { acquireTestPostgres, createIsolatedDatabase } from "@seroni/testing";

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

  it("a NULL in an array is null, the text 'NULL' is not, and an array need not start at 1", async () => {
    const pg = await acquireTestPostgres();
    const iso = await createIsolatedDatabase(pg.baseUrl);
    const client = await createSqlClient({ url: iso.url });
    try {
      // made while the client is open: the array type of an application's own enum
      assert.ok((await client.execSimple("CREATE TYPE mood AS ENUM ('sad', 'ok')")).ok);
      const fresh = await createSqlClient({ url: iso.url });
      try {
        const sql = `SELECT '{1,NULL}'::int4[] AS i, '{9007199254740993,NULL}'::int8[] AS l, '{0.5,NULL,NaN}'::float8[] AS f,
          '{t,NULL,f}'::bool[] AS b, '{a,NULL,"NULL","null",""}'::text[] AS t, '{{a,NULL},{NULL,"b,}"}}'::text[] AS n, '{NULL}'::uuid[] AS u,
          '{"2026-10-13 08:00:03.123456+00",NULL}'::timestamptz[] AS tz, ARRAY['{"a":null}', NULL, 'null']::jsonb[] AS j,
          '{sad,NULL}'::mood[] AS m, '[0:1]={5,NULL}'::int4[] AS o, '[-1:0][2:3]={{1,2},{NULL,4}}'::int4[] AS o2, '{}'::text[] AS e,
          '{(1,1),(0,0);NULL}'::box[] AS x, NULL::int4[] AS z`;
        const row = {
          i: [1, null], l: ["9007199254740993", null], f: [0.5, null, NaN], b: [true, null, false], t: ["a", null, "NULL", "null", ""],
          n: [["a", null], [null, "b,}"]], u: [null], tz: ["2026-10-13 08:00:03.123456+00", null], j: [{ a: null }, null, null],
          m: ["sad", null], o: [5, null], o2: [[1, 2], [null, 4]], e: [], x: ["(1,1),(0,0)", null], z: null,
        };
        assert.deepEqual(await fresh.query(sql), { ok: true, value: { rows: [row], rowCount: 1 } });
        assert.deepEqual(await fresh.query(`${sql} WHERE $1::int = 1`, [1]), { ok: true, value: { rows: [row], rowCount: 1 } });
        const read = await fresh.transaction((tx) => tx.query(sql));
        assert.deepEqual(read, { ok: true, value: { rows: [row], rowCount: 1 } });
        const bound = await fresh.query("SELECT $1::text[] AS t, $2::int4[] AS i, $3::mood[] AS m", [["a", null, "NULL"], [1, null], ["ok", null]]);
        assert.deepEqual(bound, { ok: true, value: { rows: [{ t: ["a", null, "NULL"], i: [1, null], m: ["ok", null] }], rowCount: 1 } });
      } finally {
        await fresh.close();
      }
    } finally {
      await client.close();
      await iso.drop();
      pg.release();
    }
  });

  // Go and Java decode timestamptz in binary (no zone), Rust's sqlx sets the session TimeZone to UTC: so does this
  // client, as a startup parameter (a RESET ALL or a pool's reset keeps it), whatever the server, the database or
  // the role says.
  it("a timestamptz is +00 whatever TimeZone the server, the database or the role has", async () => {
    const pg = await acquireTestPostgres();
    const iso = await createIsolatedDatabase(pg.baseUrl);
    try {
      const name = new URL(iso.url).pathname.slice(1);
      const set = await iso.db.query(`ALTER DATABASE "${name}" SET TimeZone = 'Europe/London'`);
      assert.ok(set.ok, JSON.stringify(set));
      const client = await createSqlClient({ url: iso.url });
      try {
        const zone = await client.query("SHOW TimeZone");
        assert.ok(zone.ok, JSON.stringify(zone));
        assert.equal(zone.value.rows[0]?.["TimeZone"], "UTC");
        // October: London is +01, so a zone-dependent client would answer 09:00:03.123456+01
        const res = await client.query(
          "SELECT '2026-10-13 08:00:03.123456+00'::timestamptz AS tstz, ARRAY['2026-10-13 08:00:03.123456+00'::timestamptz] AS tsa, now()::text AS n",
        );
        assert.ok(res.ok, JSON.stringify(res));
        const row = res.value.rows[0]!;
        assert.equal(row["tstz"], "2026-10-13 08:00:03.123456+00");
        assert.deepEqual(row["tsa"], ["2026-10-13 08:00:03.123456+00"]);
        assert.match(String(row["n"]), /\+00$/);
        // RESET ALL goes back to the session's start values, which include the startup parameter
        assert.ok((await client.query("RESET ALL")).ok);
        const again = await client.query("SELECT '2026-10-13 08:00:03.123456+00'::timestamptz AS tstz");
        assert.ok(again.ok && again.value.rows[0]?.["tstz"] === "2026-10-13 08:00:03.123456+00", JSON.stringify(again));
      } finally {
        await client.close();
      }
    } finally {
      await iso.drop();
      pg.release();
    }
  });
});
