import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Secret } from "@seroni/core";
import { FakeClock, readConformanceJson } from "@seroni/testing";
import {
  ATTR_QUERY_TEXT,
  MemoryExporter,
  SpanKind,
  Tracer,
  attrStr,
  encodeOtlp,
  scrubSql,
  seededIdGenerator,
  sqlQueryName,
  sqlSpanName,
  startSpan,
  withSpan,
} from "../src/index.ts";

interface CanaryFile {
  readonly description: string;
  readonly canaries: Readonly<Record<string, string>>;
}

describe("SQL naming and scrubbing", () => {
  it("extracts SQL query names and span names matching contract §6.4", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["-- name: GetOrder :one\nSELECT id FROM orders WHERE id = $1", "db GetOrder"],
      ["\n  -- name: list_open_orders :many\nSELECT 1", "db list_open_orders"],
      ["-- name: Bad-Name :one\nSELECT 1", "db OTHER"],
      ["-- name: \nSELECT 1", "db OTHER"],
      ["select id from orders", "db SELECT"],
      ["  INSERT INTO orders (id) VALUES ($1)", "db INSERT"],
      ["begin", "db BEGIN"],
      ["commit", "db COMMIT"],
      ["WITH x AS (SELECT 1) SELECT * FROM x", "db WITH"],
      ["-- a comment first\nSELECT 1", "db OTHER"],
      ["frobnicate the table", "db OTHER"],
      ["", "db OTHER"],
    ];
    for (const [sql, want] of cases) {
      assert.equal(sqlSpanName(sql), want, `sql=${JSON.stringify(sql)}`);
    }
    assert.equal(sqlQueryName("-- name: FindOrder :one\nSELECT 1"), "FindOrder");
  });

  it("scrubs single-quoted, prefixed, dollar-quoted ($tag$), and numeric literals while preserving placeholders, identifiers, and comments", () => {
    const sql =
      "-- name: FindCustomer :one\n" +
      `SELECT "col1", t2.id, /* keep /* nested */ comment */ $1, $12 ` +
      `FROM customers WHERE email = 'alice''s@example.test' ` +
      `AND raw = E'escaped\\'secret' ` +
      `AND body = $tag$dollar secret$tag$ ` +
      `AND bare = $$another secret$$ ` +
      `AND hex = X'deadbeef' ` +
      `AND num = 987654321012 AND dec = 123.456 AND sci = 1.5e-4 AND hx = 0x1a_2b`;

    const scrubbed = scrubSql(sql);
    assert.ok(scrubbed.includes("-- name: FindCustomer :one"));
    assert.ok(scrubbed.includes('"col1"'));
    assert.ok(scrubbed.includes("t2.id"));
    assert.ok(scrubbed.includes("/* keep /* nested */ comment */"));
    assert.ok(scrubbed.includes("$1, $12"));
    assert.ok(!scrubbed.includes("alice"));
    assert.ok(!scrubbed.includes("escaped"));
    assert.ok(!scrubbed.includes("dollar secret"));
    assert.ok(!scrubbed.includes("another secret"));
    assert.ok(!scrubbed.includes("deadbeef"));
    assert.ok(!scrubbed.includes("987654321012"));
    assert.ok(!scrubbed.includes("123.456"));
    assert.ok(!scrubbed.includes("1.5e-4"));
    assert.ok(!scrubbed.includes("0x1a_2b"));

    // Unterminated dollar-quoted literal is completely scrubbed
    assert.equal(scrubSql("SELECT $secret$leaked value without close"), "SELECT ?");
  });
});

describe("conformance/trace/canaries.json planted canary leak assertions", () => {
  it("never lets any planted canary reach exported spans or OTLP JSON", async () => {
    const file = readConformanceJson<CanaryFile>("trace/canaries.json");
    const canaries = file.canaries;
    assert.ok(Object.keys(canaries).length >= 10);

    const clock = FakeClock.atIso("2026-12-12T07:00:00Z");
    const recorder = new MemoryExporter();
    const tracerRes = Tracer.create({
      clock,
      ids: seededIdGenerator(99),
      sink: recorder.sink(),
      sampleRatio: 1.0,
    });
    assert.ok(tracerRes.ok);
    const tracer = tracerRes.value;

    const sqlRaw =
      `-- name: FindCustomer :one\n` +
      `SELECT id FROM customers WHERE email = '${canaries["email"]}' ` +
      `AND tag = '${canaries["sqlStringLiteral"]}' ` +
      `AND note = $tag$${canaries["sqlDollarLiteral"]}$tag$ ` +
      `AND id_num = '${canaries["identityNumber"]}' ` +
      `AND seq = ${canaries["sqlNumberLiteral"]} AND id = $1`;
    const scrubbed = scrubSql(sqlRaw);
    assert.ok(scrubbed.includes("-- name: FindCustomer :one"));
    assert.ok(scrubbed.includes("$1"));

    const secret = Secret.of(canaries["secretToken"]!);
    const piiSecret = Secret.of(canaries["identityNumber"]!);

    const root = tracer.root(SpanKind.SERVER, "GET /customers/{id}");
    await withSpan(root, async () => {
      // 1. Scrubbed SQL span
      const dbSpan = startSpan("db FindCustomer", SpanKind.CLIENT, [
        attrStr(ATTR_QUERY_TEXT, scrubbed),
      ]);
      dbSpan.end();

      // 2. Secret formatting
      const secretSpan = startSpan("secret-format", SpanKind.INTERNAL, [
        attrStr("secret", String(secret)),
        attrStr("secret.json", JSON.stringify(secret)),
        attrStr("pii", String(piiSecret)),
      ]);
      secretSpan.end();

      // 3. JSON SyntaxError quoting JSON body fragment
      const jsonSpan = startSpan("decode-body", SpanKind.INTERNAL);
      try {
        JSON.parse(`{"bad": ${canaries["jsonBodyFragment"]}}`);
      } catch (e) {
        jsonSpan.failError(e);
      }
      jsonSpan.end();

      // 4. File path ENOENT error
      const fileSpan = startSpan("read-key", SpanKind.INTERNAL);
      const fileErr = Object.assign(
        new Error(`ENOENT: no such file or directory, open '${canaries["filePathSecret"]}'`),
        { code: "ENOENT", syscall: "open", path: canaries["filePathSecret"] },
      );
      fileSpan.failError(fileErr);
      fileSpan.end();

      // 5. DNS lookup error
      const dnsSpan = startSpan("dns-lookup", SpanKind.CLIENT);
      const dnsErr = Object.assign(
        new Error(`getaddrinfo ENOTFOUND ${canaries["dnsHostSecret"]}`),
        { code: "ENOTFOUND", syscall: "getaddrinfo", hostname: canaries["dnsHostSecret"] },
      );
      dnsSpan.failError(dnsErr);
      dnsSpan.end();

      // 6. URL / query param secret error
      const urlSpan = startSpan("parse-url", SpanKind.CLIENT);
      try {
        new URL(`http://[invalid?api_key=${canaries["queryParamSecret"]}`);
      } catch (e) {
        urlSpan.failError(e);
      }
      urlSpan.end();

      // 7. Secret passed directly to failError
      const secErrSpan = startSpan("secret-error", SpanKind.INTERNAL);
      secErrSpan.failError(secret);
      secErrSpan.end();
    });
    root.end();

    const spans = recorder.spans();
    assert.ok(spans.length >= 7);

    const otlp = encodeOtlp([attrStr("service.name", "canary-test")], spans);
    for (const [name, canary] of Object.entries(canaries)) {
      assert.equal(
        otlp.includes(canary),
        false,
        `canary ${name} (${canary}) leaked into exported OTLP JSON:\n${otlp}`,
      );
    }
  });
});
