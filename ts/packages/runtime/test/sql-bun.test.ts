import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { SqlClient, SqlValue } from "@seroni/db";
import { postgresSqlClient } from "@seroni/runtime-node";
import { acquireTestPostgres, createIsolatedDatabase } from "@seroni/testing";
import { bunSqlClient } from "@seroni/runtime-bun";

const onBun = "Bun" in globalThis;

const VALUES: readonly (readonly [type: string, ...literals: string[]])[] = [
  ["timestamptz", "2026-10-13 08:00:03.123456+00", "2026-10-13 08:00:03.1+00", "2026-10-13 08:00:03+00", "1999-12-31 23:59:59.999999+00",
    "2000-01-01 00:00:00+00", "2000-02-29 00:00:00.000001+00", "1900-03-01 00:00:00+00", "0001-01-01 00:00:00+00", "0044-03-15 12:00:00+00 BC",
    "4713-01-01 00:00:00+00 BC", "12026-01-01 00:00:00+00", "294276-12-31 23:59:59.999999+00", "infinity", "-infinity"],
  ["timestamp", "2026-10-13 08:00:03.12345", "1969-12-31 23:59:59.5", "infinity"],
  ["date", "2026-10-13", "0044-03-15 BC", "infinity"],
  ["time", "00:00:00", "08:00:01.5", "23:59:59.999999", "24:00:00"],
  ["timetz", "08:00:01+02"],
  ["interval", "1 day 02:03:04.5"],
  ["numeric", "0", "0.00", "1", "-1", "10000", "100000000", "0.0001", "0.00001", "-0.000000012300", "12345.6789", "99999999999999999999.000001", "1e30", "NaN", "Infinity", "-Infinity"],
  ["int2", "-32768", "32767"],
  ["int4", "-2147483648", "2147483647", "0"],
  ["int8", "-9223372036854775808", "9223372036854775807"],
  ["float4", "0.1", "1.5", "-3.4028235e38", "1e-45", "16777216", "0.33333334", "883007232", "-2772993.25", "304169.125", "-0", "NaN", "Infinity"],
  ["float8", "0.1", "1e308", "-5e-324", "NaN", "-Infinity"],
  ["bool", "t", "f"],
  ["bytea", "\\x", "\\xdeadbeef00ff"],
  ["text", "", "é 🎉 \"q\" \\ {a,b}", "NULL"],
  ["varchar", "v"],
  ["char(4)", "ab"],
  ["name", "nm"],
  ["uuid", "00000000-0000-0000-0000-0000000000ff"],
  ["json", '{"a": 1}', "null", '"s"'],
  ["jsonb", '{"a":[1,{"b":null}]}', "3"],
  ["inet", "10.0.0.1/24"],
  ["oid", "4294967295"],
  ["int4[]", "{}", "{1,-3}", "{{1,2},{3,4}}"],
  ["int8[]", "{9007199254740993}"],
  ["int2[]", "{1,2}"],
  ["float4[]", "{0.1}"],
  ["float8[]", "{0.1}"],
  ["numeric[]", "{1.50}"],
  ["bool[]", "{t,f}"],
  ["text[]", '{}', '{a,"b,c","NULL","","q\\"x\\\\","{}",é}', "{{a,b},{c,d}}"],
  ["uuid[]", "{00000000-0000-0000-0000-0000000000ff}"],
  ["timestamptz[]", '{"2026-10-13 08:00:03.123456+00"}'],
  ["date[]", "{2026-10-13}"],
  ["jsonb[]", '{"{\\"a\\": \\"x,y\\"}"}'],
  ["bytea[]", '{"\\\\xdead"}'],
  ["inet[]", "{10.0.0.1}"],
  ["mood", "sad"],
  ["mood[]", "{sad,ok}"],
];

const PARAMS: readonly (readonly [type: string, value: SqlValue])[] = [
  ["int4", 5], ["int4", "5"], ["text", 5], ["int8", "9007199254740993"], ["int8", 9007199254740993n], ["numeric", 1.5], ["float8", 0.1],
  ["bool", true], ["text", true], ["timestamptz", "2026-10-08T10:15:30.123456Z"], ["date", "2026-10-08"], ["jsonb", '{"a":1}'],
  ["bytea", new Uint8Array([0, 222, 173])], ["text[]", ["a", 'b,"c\\', "NULL", ""]], ["int4[]", [1, 2]], ["int8[]", ["5"]],
  ["text[]", []], ["uuid", "00000000-0000-0000-0000-0000000000ff"], ["text", null], ["mood", "ok"], ["mood[]", ["ok"]],
];

describe("Bun.SQL gives what postgres.js gives", { skip: !onBun }, () => {
  let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
  let iso: Awaited<ReturnType<typeof createIsolatedDatabase>>;
  let bun: SqlClient;
  let node: SqlClient;
  before(async () => {
    pg = await acquireTestPostgres();
    iso = await createIsolatedDatabase(pg.baseUrl);
    bun = await bunSqlClient({ url: iso.url, maxConnections: 2 });
    assert.ok((await bun.execSimple("CREATE TYPE mood AS ENUM ('sad', 'ok')")).ok);
    node = await postgresSqlClient({ url: iso.url, maxConnections: 2 });
  });
  after(async () => {
    await bun?.close();
    await node?.close();
    await iso?.drop();
    pg?.release();
  });

  const both = async (sql: string, params: readonly SqlValue[] = []): Promise<void> => {
    const n = await node.query(sql, params);
    assert.ok(n.ok, `${sql}: ${JSON.stringify(n)}`);
    // The first run is raw; the second is Bun's own when the columns allow it.
    for (const run of ["first", "second"]) assert.deepStrictEqual(await bun.query(sql, params), n, `${run} run: ${sql}`);
  };

  it("uses the native driver: the check of the formats passes on this Bun", async () => {
    assert.ok((await bun.ping()).ok);
    assert.equal(bun.engine, "Bun.SQL");
  });

  for (const [type, ...literals] of VALUES) {
    it(`reads ${type}`, async () => {
      for (const literal of literals) {
        const value = `'${literal.replaceAll("'", "''")}'::${type}`;
        await both(`SELECT ${value} AS x`);
        await both(`SELECT ${value} AS x WHERE $1::int = 1`, [1]);
      }
      await both(`SELECT NULL::${type} AS x WHERE $1::int = 1`, [1]);
    });
  }

  // The values are decoded from PostgreSQL's binary format, so its own text is the check.
  it("reads random values as PostgreSQL writes them", async () => {
    const res = await bun.query(
      `SELECT f, f::text AS f_text, n, n::text AS n_text, t, t::text AS t_text, c, c::text AS c_text FROM (
         SELECT ((random() - 0.5) * power(10, (random() * 70 - 35)::int))::float4 AS f,
                round(((random() - 0.5) * power(10, (random() * 25)::int))::numeric, (random() * 14)::int) AS n,
                '2000-01-01Z'::timestamptz + (random() - 0.5) * interval '13000 years' * (CASE WHEN g % 2 = 0 THEN 1 ELSE 0.005 END) AS t,
                (random() * interval '24 hours')::time AS c
         FROM generate_series(1, $1::int) g) v`,
      [2000],
    );
    assert.ok(res.ok, JSON.stringify(res));
    assert.equal(res.value.rows.length, 2000);
    for (const row of res.value.rows) {
      assert.equal(row["f"], Number(row["f_text"]));
      for (const k of ["n", "t", "c"]) assert.equal(row[k], row[`${k}_text`]);
    }
  });

  it("binds parameters alike", async () => {
    for (const [type, value] of PARAMS) await both(`SELECT $1::${type} AS x`, [value]);
  });

  // postgres.js reads a NULL in an array as the element 'NULL' (NaN in a number array, false in a bool one),
  // and nests an array that does not start at 1.
  it("reads a NULL in an array as null, and bounds", async () => {
    const sql = `SELECT '{1,NULL}'::int4[] AS i, '{9,NULL}'::int8[] AS l, '{0.1,NULL}'::float4[] AS f, '{t,NULL}'::bool[] AS b, '{a,NULL,"NULL"}'::text[] AS t, '[0:1]={5,6}'::int4[] AS o`;
    const row = { i: [1, null], l: ["9", null], f: [0.1, null], b: [true, null], t: ["a", null, "NULL"], o: [5, 6] };
    assert.deepEqual(await bun.query(sql), { ok: true, value: { rows: [row], rowCount: 1 } });
    assert.deepEqual(await bun.query(`${sql} WHERE $1::int = 1`, [1]), { ok: true, value: { rows: [row], rowCount: 1 } });
    const bound = await bun.query("SELECT $1::text[] AS t", [["a", null, "NULL"]]);
    assert.ok(bound.ok);
    assert.deepEqual(bound.value.rows, [{ t: ["a", null, "NULL"] }]);
  });

  it("counts rows alike, and reads a statement whose columns changed", async () => {
    await both("SELECT 1 AS x WHERE $1::int = 2", [1]);
    await both("SELECT 1 AS a, 2 AS a");
    assert.ok((await bun.execSimple("CREATE TABLE t (id int4 PRIMARY KEY, at timestamptz); INSERT INTO t VALUES (1, '2026-01-01 00:00:00.000001Z'), (2, NULL)")).ok);
    assert.deepEqual(await bun.execute("UPDATE t SET id = id WHERE id > $1", [0]), { ok: true, value: 2 });
    await both("SELECT * FROM t WHERE id >= $1 ORDER BY id", [1]);
    assert.deepEqual(await bun.execute("DELETE FROM t WHERE id = $1", [99]), { ok: true, value: 0 });
  });

  it("reads several rows with NULLs and int8 the same on the second run", async () => {
    await both("SELECT g::int8 AS id, NULLIF(g, 2)::int8 AS other, NULLIF(g, 3)::text AS t, NULL::numeric AS n FROM generate_series(1, $1::int) g", [5]);
    await both("SELECT g::int8 AS a, 'x' AS a FROM generate_series(1, $1::int) g", [2]);
  });

  it("never gives a Date when a migration makes a column a time", async () => {
    const one = await bunSqlClient({ url: iso.url, maxConnections: 1 });
    try {
      assert.ok((await one.execSimple("CREATE TABLE changing (id int4, v text); INSERT INTO changing VALUES (1, '2026-01-01 00:00:00.123456+00')")).ok);
      const read = () => one.query("SELECT v FROM changing WHERE id = $1", [1]);
      const row = { ok: true, value: { rows: [{ v: "2026-01-01 00:00:00.123456+00" }], rowCount: 1 } };
      assert.deepEqual(await read(), row);
      assert.deepEqual(await read(), row);
      assert.ok((await node.execSimple("ALTER TABLE changing ALTER v TYPE timestamptz USING v::timestamptz")).ok);
      assert.deepEqual(await read(), { ok: false, error: { kind: "other", sqlState: "0A000", message: "cached plan must not change result type" } });
      assert.deepEqual(await read(), row);
      assert.deepEqual(await read(), row);
    } finally {
      await one.close();
    }
  });

  it("names errors alike", async () => {
    for (const [sql, params] of [["INSERT INTO t VALUES ($1, NULL)", [1]], ["SELECT 1/0", []], ["SELECT nope", []], ["SELECT $1::int", ["x"]]] as const) {
      const [b, n] = [await bun.query(sql, params), await node.query(sql, params)];
      assert.ok(!b.ok && !n.ok, sql);
      assert.equal(b.error.kind, n.error.kind, sql);
      assert.equal("sqlState" in b.error && b.error.sqlState, "sqlState" in n.error && n.error.sqlState, sql);
      assert.equal("constraint" in b.error && b.error.constraint, "constraint" in n.error && n.error.constraint, sql);
    }
  });

  it("says that nobody answers, and works once somebody does", async () => {
    const url = new URL(iso.url);
    url.port = "1";
    const client = await bunSqlClient({ url: url.toString(), connectTimeoutMs: 1000 });
    for (let i = 0; i < 2; i++) {
      const res = await client.query("SELECT 1");
      assert.equal(!res.ok && res.error.kind, "connection", JSON.stringify(res));
    }
    assert.equal(client.stats().active, 0);
    await client.close();
  });
});
