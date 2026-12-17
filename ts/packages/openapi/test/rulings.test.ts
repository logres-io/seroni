import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ok } from "@seroni/core";
import { TestClient, compileApp, route, stringifyJson, text } from "@seroni/http";
import { Obj, decodeJson } from "@seroni/schema";
import {
  Arr,
  Bytes,
  Check,
  DateTime,
  Decimal,
  Disc,
  Int64,
  Lit,
  OneOf,
  Bool,
  Enum,
  Int,
  Int32,
  MapOf,
  Opt,
  Rec,
  Str,
  Text,
  bind,
  operation,
  serveOperations,
} from "../src/index.ts";

/*
 * The owner's rulings of 2026-12-17 (http contract section 7.1, openapi contract section 2): where
 * the contracts were silent, Go's answer is the rule. The keys below are what Go's encoding/json/v2
 * reported for the same documents against the same shape (struct Thing in a probe of the Go
 * decoder), written down here, not computed.
 */

const Item = Rec("RulingItem", { sku: Str(), qty: Int32() });
const Thing = Rec("RulingThing", {
  name: Str(),
  count: Int32(),
  items: Arr(Item),
  meta: MapOf(Int64()),
  flag: Bool(),
  opt: Opt(Str()),
});

/** The key of the one INVALID_JSON detail, as the HTTP layer writes it ("" is `body`). */
function failureKey(input: string | Uint8Array): string {
  const d = decodeJson(Thing, input);
  assert.ok(d.stop !== undefined, `no decode failure for ${String(input)}: ${JSON.stringify(d)}`);
  assert.equal(d.stop.code, "INVALID_JSON");
  return d.stop.path === "" ? "body" : d.stop.path;
}

const GO_KEYS: readonly (readonly [string, string])[] = [
  ['{"name":', "name"],
  ['{"name":"x",', "body"],
  ['{"name":"x","count":', "count"],
  ['{"na', "body"],
  ["{", "body"],
  ['{"name":"x"', "body"],
  ["[", "body"],
  ["[]", "body"],
  ['"s"', "body"],
  ["5", "body"],
  ["nul", "body"],
  ["", "body"],
  ["  ", "body"],
  ["garbage", "body"],
  ['{"name":5}', "name"],
  ['{"name":5,', "name"],
  ['{"name":5', "name"],
  ['{"name":5,"count":"a"}', "name"],
  ['{"count":"a","name":5}', "count"],
  ['{"x":1,"name":5}', "x"],
  ['{"name":5,"x":1}', "name"],
  ['{"name":"a","name":"b"}', "name"],
  ['{"name":"x","name":5}', "name"],
  ['{"name":5,"name":"x"}', "name"],
  ['{"x":1,"x":2}', "x"],
  ['{"name":"a","NAME":"b"}', "NAME"],
  ['{"count":1.5}', "count"],
  ['{"count":1.0}', "count"],
  ['{"count":1e2}', "count"],
  ['{"count":1E2}', "count"],
  ['{"count":-1.0e0}', "count"],
  ['{"meta":{"a":2.0}}', "meta.a"],
  ['{"meta":{"a":99999999999999999999}}', "meta.a"],
  ['{"count":3000000000}', "count"],
  ['{"count":2147483648}', "count"],
  ['{"count":"3"}', "count"],
  ['{"name":true}', "name"],
  ['{"name":"x","count":3} x', "body"],
  ['{"name":"x"}{}', "body"],
  ['{"items":[{"sku":1}]}', "items[0].sku"],
  ['{"items":[{"sku":"a"},{"qty":"b"}]}', "items[1].qty"],
  ['{"items":[{"sku":"a"},', "items"],
  ['{"items":[{"sku":"a"},{"sku":', "items[1].sku"],
  ['{"items":[', "items"],
  ['{"items":[1', "items[0]"],
  ['{"items":[{"sku":"a"}', "items"],
  ['{"items":[{"sku":"a"},{"zz":1}]}', "items[1].zz"],
  ['{"items":[{"sku":"a"},5]}', "items[1]"],
  ['{"items":[{"sku":"a","sku":"b"}]}', "items[0].sku"],
  ['{"meta":{"a":1,"b":"x"}}', "meta.b"],
  ['{"meta":{"a":1,"b":', "meta.b"],
  ['{"meta":{"a.b":"x"}}', "meta.a.b"],
  ['{"meta":{"a/b":"x"}}', "meta.a/b"],
  ['{"meta":{"a":1,"a":2}}', "meta.a"],
  ['{"meta":[]}', "meta"],
  ['{"flag":1}', "flag"],
  ['{"opt":5}', "opt"],
  ['{"name":"\\u00zz"}', "name"],
  ['{"name":"\\ud800"}', "name"],
  ['{"name":"tab\tin"}', "name"],
  ['{"name":"x"   ,   ', "body"],
  ['{"name":"x",}', "body"],
  ["{,}", "body"],
  ['{"name" "x"}', "name"],
  ['{"name":tru}', "name"],
  ['{"x":', "x"],
  ['{"x":{"y":', "x"],
  ['{"name":"x","x":5,"count":', "x"],
  ['{"name":"x","count":3,"items":[{"sku":"a","qty":1}],"x":', "x"],
  ['{"name":{"a":', "name.a"],
  ['{"name":[1,', "name"],
  ['{"name":{"a":1},', "name"],
  ['{"count":{"a":1}', "count"],
  ['{"count":{"a":', "count.a"],
  ['{"count":[1,', "count"],
  ['{"count":"abc', "count"],
  ['{"count":tru', "count"],
  ['{"count":true', "count"],
  ['{"count":12', "body"],
  ['{"count":1x}', "body"],
  ['{"count":01}', "body"],
  ['{"name":"abc', "name"],
  ['{"name":nul', "name"],
  ['{"flag":{"a":', "flag"],
  ['{"flag":"ab', "flag"],
  ['{"flag":5', "flag"],
  ['{"items":{"a":', "items"],
  ['{"items":{"a":1},"x":', "items"],
  ['{"items":"ab', "items"],
  ['{"items":5', "items"],
  ['{"items":tru', "items"],
  ['{"items":nul', "items"],
  ['{"items":{"a":1}', "items"],
  ['{"items":["ab', "items[0]"],
  ['{"items":[[1,', "items[0]"],
  ['{"items":[{"a":', "items[0].a"],
  ['{"items":[tru', "items[0]"],
  ['{"meta":[1,', "meta"],
  ['{"meta":"ab', "meta"],
  ['{"meta":5', "meta"],
  ['{"opt":{"a":', "opt.a"],
  ['{"opt":"ab', "opt"],
];

describe("the key of a decode failure (Go's answers)", () => {
  for (const [input, key] of GO_KEYS) {
    it(`${JSON.stringify(input)} fails at ${key}`, () => assert.equal(failureKey(input), key));
  }

  it("invalid UTF-8 fails at the member it is in, and a byte-order mark at the body", () => {
    const bytes = (...parts: (string | number[])[]): Uint8Array =>
      new Uint8Array(parts.flatMap((p) => (typeof p === "string" ? [...new TextEncoder().encode(p)] : p)));
    assert.equal(failureKey(bytes('{"name":"', [0xff], '"}')), "name");
    assert.equal(failureKey(bytes('{"name":"x"}', [0xc3])), "body");
    assert.equal(failureKey(bytes([0xef, 0xbb, 0xbf], '{"name":"x"}')), "body");
    // a well-formed character outside the BMP is read
    const d = decodeJson(Thing, bytes('{"name":"', [0xf0, 0x9f, 0x98, 0x80], '"}'));
    assert.equal(d.stop, undefined);
    assert.equal((d.value as { name: string }).name, "\u{1F600}");
  });

  it("never repeats the offending text", () => {
    const d = decodeJson(Thing, '{"name":"x","count":"secret-value"}');
    assert.doesNotMatch(JSON.stringify(d), /secret-value/);
  });

  it("reads what Go reads: null as absent, absent as the zero value, valid escapes", () => {
    const zero = { name: "", count: 0, items: [], meta: {}, flag: false };
    for (const input of ["null", "{}", '{"name":null,"count":null,"items":null,"meta":null,"flag":null,"opt":null}']) {
      const d = decodeJson(Thing, input);
      assert.deepEqual([d.stop, d.violations, d.value], [undefined, [], zero], input);
    }
    const d = decodeJson(Thing, '{"items":[null],"meta":{"a":null},"count":-0,"name":"a\\u0000b\\ud83d\\ude00"}  ');
    assert.equal(d.stop, undefined);
    assert.deepEqual(d.value, { name: "a\u0000b\u{1F600}", count: -0, items: [{ sku: "", qty: 0 }], meta: { a: 0n }, flag: false });
  });
});

describe("rules on what was read (http contract section 7.1)", () => {
  const Body = Rec("RulingBody", {
    name: Text({ notBlank: true, maxLength: 10 }),
    code: Text({ minLength: 2, pattern: "[A-Z]+" }),
    plain: Text(),
    count: Int32({ minimum: 1, maximum: 99 }),
    tags: Arr(Str(), { minItems: 1 }),
    colour: Enum(["RED", "GREEN"]),
    inner: Rec("RulingInner", { street: Text({ notBlank: true }) }),
    note: Opt(Text({ notBlank: true })),
  });
  const codes = (input: string): Record<string, string> => {
    const d = decodeJson(Body, input);
    assert.equal(d.stop, undefined, JSON.stringify(d.stop));
    const first: Record<string, string> = {};
    for (const v of d.violations) first[v.path] ??= v.code;
    return first;
  };
  const valid = { name: "widget", code: "AB", plain: "", count: 3, tags: ["a"], colour: "RED", inner: { street: "Main" } };
  const withOnly = (patch: Record<string, unknown>): string => JSON.stringify({ ...valid, ...patch });

  it("an absent or null member is read as its zero value and the rules decide; no rule, no refusal", () => {
    assert.deepEqual(codes("null"), {
      name: "NOT_BLANK",
      code: "TOO_SHORT",
      count: "OUT_OF_RANGE",
      tags: "SIZE",
      "inner.street": "NOT_BLANK",
    });
    assert.deepEqual(codes(withOnly({ name: null, plain: null })), { name: "NOT_BLANK" });
    const { plain: _p, ...noPlain } = valid;
    const d = decodeJson(Body, JSON.stringify(noPlain));
    assert.deepEqual([d.violations, (d.value as { plain: string }).plain], [[], ""]);
    assert.deepEqual(codes(withOnly({ note: null })), {});
    assert.deepEqual(codes(withOnly({ note: " " })), { note: "NOT_BLANK" });
  });

  it("bounds are inclusive and lengths are UTF-16 code units", () => {
    assert.deepEqual(codes(withOnly({ count: 1 })), {});
    assert.deepEqual(codes(withOnly({ count: 99 })), {});
    assert.deepEqual(codes(withOnly({ count: 0 })), { count: "OUT_OF_RANGE" });
    assert.deepEqual(codes(withOnly({ count: 100 })), { count: "OUT_OF_RANGE" });
    assert.deepEqual(codes(withOnly({ name: "x".repeat(10) })), {});
    assert.deepEqual(codes(withOnly({ name: "x".repeat(11) })), { name: "TOO_LONG" });
    // five characters outside the BMP are ten code units: the most that fits
    assert.deepEqual(codes(withOnly({ name: "\u{1F600}".repeat(5) })), {});
    assert.deepEqual(codes(withOnly({ name: `${"\u{1F600}".repeat(5)}x` })), { name: "TOO_LONG" });
    assert.deepEqual(codes(withOnly({ code: "A" })), { code: "TOO_SHORT" });
    assert.deepEqual(codes(withOnly({ code: "ab" })), { code: "PATTERN" });
  });

  it("a number or a boolean sent into a text field is refused by the decoder, as Java does", () => {
    for (const v of [5, 0, true, false, 1.5]) {
      const d = decodeJson(Body, withOnly({ plain: v }));
      assert.deepEqual(d.stop && [d.stop.path, d.stop.code], ["plain", "INVALID_JSON"], String(v));
    }
  });

  it("a value outside an enum is a decode failure", () => {
    const d = decodeJson(Body, withOnly({ colour: "BLUE" }));
    assert.deepEqual(d.stop && [d.stop.path, d.stop.code], ["colour", "INVALID_JSON"]);
  });
});

// ---- over HTTP -------------------------------------------------------------------------------------

const Done = Rec("RulingDone", { ok: Bool() });
const Small = Rec("RulingSmall", { name: Text({ notBlank: true }) });

function app(): { readonly client: TestClient; readonly ran: string[] } {
  const ran: string[] = [];
  const bound = [
    bind(operation({ id: "make", method: "POST", path: "/r/things", body: Small, response: Done }), () => {
      ran.push("make");
      return ok({ ok: true });
    }),
    bind(operation({ id: "small", method: "POST", path: "/r/small", body: Small, response: Done, maxBodyBytes: 16 }), () => {
      ran.push("small");
      return ok({ ok: true });
    }),
    bind(operation({ id: "get", method: "GET", path: "/r/things/{id}", params: { id: Int() }, response: Done }), ({ params }) => {
      ran.push(`get ${params.id}`);
      return ok({ ok: true });
    }),
    bind(operation({ id: "get32", method: "GET", path: "/r/small/{id}", params: { id: Int32() }, response: Done }), ({ params }) => {
      ran.push(`get32 ${params.id}`);
      return ok({ ok: true });
    }),
  ];
  const routes = serveOperations(bound.map((b) => b.operation), bound);
  assert.ok(routes.ok, JSON.stringify(routes));
  const plain = route({
    method: "GET",
    path: "/plain",
    query: Obj({ page: Str({ minLength: 2 }), q: Opt(Str()) }),
    handler: () => text(200, "ok"),
  });
  const compiled = compileApp({ routes: [...routes.value, plain] });
  assert.ok(compiled.ok);
  return { client: new TestClient(compiled.value), ran };
}

const details = async (r: Response): Promise<Record<string, string>> => ((await r.json()) as { details: Record<string, string> }).details;
const codeOf = (detail: string | undefined): string => (detail ?? "").split(":")[0] ?? "";

describe("over HTTP", () => {
  it("the JSON content type is its media type, in any letter case, with any parameters", async () => {
    const { client, ran } = app();
    const body = '{"name":"x"}';
    for (const ct of ["application/json", "Application/JSON", "APPLICATION/JSON; charset=UTF-8", "application/json ; foo=bar", " application/json"]) {
      const r = await client.send({ method: "POST", path: "/r/things", headers: [["Content-Type", ct]], body });
      assert.equal(r.status, 200, ct);
    }
    assert.equal(ran.length, 5);
    for (const ct of ["application/jsonx", "text/json", "application/problem+json", "text/plain; x=application/json"]) {
      const r = await client.send({ method: "POST", path: "/r/things", headers: [["Content-Type", ct]], body });
      assert.equal(r.status, 415, ct);
    }
  });

  it("a body over the limit is 413 before its content type is looked at", async () => {
    const { client, ran } = app();
    const big = '{"name":"xxxxxxxxxxxxxxxx"}';
    for (const headers of [[["Content-Type", "text/plain"]], [["Content-Type", "application/json"]], []] as [string, string][][]) {
      const r = await client.send({ method: "POST", path: "/r/small", headers, body: big });
      assert.equal(r.status, 413, JSON.stringify(headers));
    }
    assert.deepEqual(ran, []);
  });

  it("a decode failure over HTTP is one INVALID_JSON detail at the member being read", async () => {
    const { client } = app();
    const send = (body: string) => client.send({ method: "POST", path: "/r/things", headers: [["Content-Type", "application/json"]], body });
    assert.deepEqual(await details(await send('{"name":')), { name: "INVALID_JSON: unexpected end of input" });
    assert.deepEqual(await details(await send('{"name":"x",')), { body: "INVALID_JSON: unexpected end of input" });
    assert.deepEqual(await details(await send("null")), { name: "NOT_BLANK: must not be blank" });
    assert.deepEqual(await details(await send('{"name":7}')), { name: "INVALID_JSON: wrong type or format" });
  });

  it("a malformed percent-escape in the path is 400 INVALID_ENCODING at path, matched or not", async () => {
    const { client, ran } = app();
    for (const path of ["/r/things/%zz", "/r/things/%4", "/nowhere/%zz", "/r/%E0%A4%A"]) {
      const r = await client.send({ method: "GET", path });
      assert.equal(r.status, 400, path);
      const d = await details(r);
      assert.deepEqual(Object.keys(d), ["path"], path);
      assert.equal(codeOf(d["path"]), "INVALID_ENCODING");
    }
    assert.deepEqual(ran, []);
  });

  it("OPTIONS to a path that matches no route is 404", async () => {
    const { client } = app();
    for (const path of ["/nowhere", "/r", "/r/things/7/more"]) {
      const r = await client.send({ method: "OPTIONS", path });
      assert.equal(r.status, 404, path);
      assert.equal(((await r.json()) as { error: string }).error, "NOT_FOUND");
    }
    assert.equal((await client.send({ method: "OPTIONS", path: "/r/things/7" })).status, 204);
  });

  it("an integer path parameter is an optional sign and decimal digits that fit the type", async () => {
    const { client, ran } = app();
    for (const [p, n] of [["+7", 7], ["007", 7], ["-3", -3], ["0", 0], ["-0", 0], ["9007199254740991", 9007199254740991]] as const) {
      const r = await client.send({ method: "GET", path: `/r/things/${p}` });
      assert.equal(r.status, 200, p);
      assert.equal(ran.at(-1), `get ${n}`);
    }
    assert.equal((await client.send({ method: "GET", path: "/r/small/+2147483647" })).status, 200);
    for (const p of ["+-7", "7.0", "1e3", "0x10", "%207", "7%20", "", "+", "-", "99999999999999999999"]) {
      const r = await client.send({ method: "GET", path: `/r/things/${p}` });
      if (p === "") {
        assert.equal(r.status, 404);
        continue;
      }
      assert.equal(r.status, 400, p);
      assert.equal(codeOf((await details(r))["id"]), "INVALID", p);
    }
    const r = await client.send({ method: "GET", path: "/r/small/2147483648" });
    assert.equal(codeOf((await details(r))["id"]), "INVALID");
  });

  it("a route's own query schema: REQUIRED when missing, INVALID when bad, the rule's code otherwise", async () => {
    const { client } = app();
    assert.deepEqual(await details(await client.send({ method: "GET", path: "/plain" })), { page: "REQUIRED: is required" });
    assert.deepEqual(await details(await client.send({ method: "GET", path: "/plain?page=x" })), { page: "TOO_SHORT: must be at least 2 characters" });
    assert.equal(codeOf((await details(await client.send({ method: "GET", path: "/plain?page=xy&zz=1" })))["zz"]), "INVALID");
    assert.equal((await client.send({ method: "GET", path: "/plain?page=xy" })).status, 200);
  });
});

describe("64-bit integers (Go's int64)", () => {
  const Big = Rec("RulingBig", { big: Int64(), small: Int64({ minimum: 1, maximum: 10n }) });
  const read = (input: string) => decodeJson(Big, input);

  it("reads the whole range exactly, as a bigint", () => {
    for (const [text, want] of [
      ["9223372036854775807", 9223372036854775807n],
      ["-9223372036854775808", -9223372036854775808n],
      ["9007199254740993", 9007199254740993n],
      ["-0", 0n],
      ["7", 7n],
    ] as const) {
      const d = read(`{"big":${text},"small":1}`);
      assert.deepEqual([d.stop, d.violations, (d.value as { big: bigint }).big], [undefined, [], want], text);
    }
    assert.equal((read('{"small":1}').value as { big: bigint }).big, 0n);
    assert.equal((read('{"big":null,"small":1}').value as { big: bigint }).big, 0n);
  });

  it("refuses what Go refuses, at the member", () => {
    for (const text of ["9223372036854775808", "-9223372036854775809", "12345678901234567890123", "1.0", "1e2", '"5"', "true", "[]"]) {
      const d = read(`{"big":${text}}`);
      assert.deepEqual(d.stop && [d.stop.path, d.stop.code], ["big", "INVALID_JSON"], text);
    }
  });

  it("is documented as int64, with exact bounds", () => {
    assert.equal(
      stringifyJson(Int64({ minimum: -5, maximum: 2n ** 63n - 1n }).toJsonSchema()),
      '{"type":"integer","format":"int64","minimum":-5,"maximum":9223372036854775807}',
    );
  });

  it("its rules use exact bounds", () => {
    assert.deepEqual(read('{"small":11}').violations.map((v) => [v.path, v.code]), [["small", "OUT_OF_RANGE"]]);
    assert.deepEqual(read('{"small":0}').violations.map((v) => [v.path, v.code]), [["small", "OUT_OF_RANGE"]]);
    assert.deepEqual(read('{"small":10}').violations, []);
  });
});

describe("absent and null where a type has no obvious zero (Go's answers)", () => {
  const Kinds = Rec("RulingKinds", {
    colour: Enum(["RED", "GREEN"]),
    at: DateTime(),
    amount: Decimal(),
    data: Bytes(),
  });
  const zero = { colour: "", at: "0001-01-01T00:00:00Z", amount: "0", data: "" };

  it("an enum, a time, a decimal and bytes read Go's zero values", () => {
    for (const input of ["{}", "null", '{"colour":null,"at":null,"amount":null,"data":null}']) {
      const d = decodeJson(Kinds, input);
      assert.deepEqual([d.stop, d.violations, d.value], [undefined, [], zero], input);
    }
  });

  it("a sent value is checked as Go checks it", () => {
    const failure = (body: string) => {
      const d = decodeJson(Kinds, body);
      return d.stop && [d.stop.path, d.stop.code];
    };
    assert.deepEqual(failure('{"colour":""}'), ["colour", "INVALID_JSON"]);
    assert.deepEqual(failure('{"colour":"BLUE"}'), ["colour", "INVALID_JSON"]);
    assert.deepEqual(failure('{"at":"nope"}'), ["at", "INVALID_JSON"]);
    assert.deepEqual(failure('{"at":5}'), ["at", "INVALID_JSON"]);
    assert.deepEqual(failure('{"amount":1.5}'), ["amount", "INVALID_JSON"]);
    for (const bad of ["x", "1e5", "+1", ".5", "1.", "1,5", " 1"]) {
      assert.deepEqual(failure(JSON.stringify({ amount: bad })), ["amount", "DECIMAL_INVALID"], bad);
    }
    for (const good of ["1.50", "-0.1", "0", "123456789012345678901234567890"]) {
      assert.equal(failure(JSON.stringify({ amount: good })), undefined, good);
    }
    assert.deepEqual(failure('{"data":"!!"}'), ["data", "INVALID_JSON"]);
    assert.deepEqual(failure('{"data":5}'), ["data", "INVALID_JSON"]);
  });

  it("a union read absent or null is nil, accepted, as Go reads an interface member; a constant is itself", () => {
    const A = Rec("RulingA", { a: Str() });
    const B = Rec("RulingB", { b: Str() });
    const Holder = Rec("RulingHolder", {
      tagged: Disc("RulingTagged", "kind", { a: A, b: B }),
      either: OneOf("RulingEither", [A, B]),
      version: Lit("v1"),
    });
    for (const input of ["{}", '{"tagged":null,"either":null,"version":null}']) {
      const d = decodeJson(Holder, input);
      assert.deepEqual([d.stop, d.violations, d.value], [undefined, [], { tagged: null, either: null, version: "v1" }], input);
    }
  });
});

describe("over HTTP: Go's zero values and 64-bit integers are written back exactly", () => {
  const Echo = Rec("RulingEcho", { id: Int64(), colour: Enum(["RED", "GREEN"]), at: DateTime(), amount: Decimal() });
  const bound = [
    bind(operation({ id: "echo", method: "POST", path: "/echo", body: Echo, response: Echo }), ({ body }) => ok(body)),
    bind(operation({ id: "byId", method: "GET", path: "/echo/{id}", params: { id: Int64() }, response: Echo }), ({ params }) =>
      ok({ id: params.id, colour: "RED" as const, at: "2026-12-17T10:00:00Z", amount: "1" }),
    ),
  ];
  const routes = serveOperations(bound.map((b) => b.operation), bound);
  assert.ok(routes.ok, JSON.stringify(routes));
  const compiled = compileApp({ routes: routes.value });
  assert.ok(compiled.ok);
  const client = new TestClient(compiled.value);

  it("echoes a body with the full int64 and the zero values, as Go writes them", async () => {
    const r = await client.send({ method: "POST", path: "/echo", headers: [["Content-Type", "application/json"]], body: '{"id":9223372036854775807}' });
    assert.equal(r.status, 200);
    assert.equal(await r.text(), '{"id":9223372036854775807,"colour":"","at":"0001-01-01T00:00:00Z","amount":"0"}');
  });

  it("an int64 path parameter takes the whole range and no more", async () => {
    const r = await client.send({ method: "GET", path: "/echo/-9223372036854775808" });
    assert.equal(r.status, 200);
    assert.match(await r.text(), /^\{"id":-9223372036854775808,/);
    const over = await client.send({ method: "GET", path: "/echo/9223372036854775808" });
    assert.equal(over.status, 400);
    assert.equal((await details(over))["id"]?.split(":")[0], "INVALID");
  });
});

describe("Int: a JS number; an integer past 2^53 that int64 holds answers by range, never INVALID_JSON", () => {
  const Ints = Rec("RulingInts", { price: Int({ minimum: 0, maximum: 100_000_000 }), any: Int() });
  const read = (input: string) => decodeJson(Ints, input);
  const answer = (input: string) => {
    const d = read(input);
    return d.stop ? [d.stop.path, d.stop.code] : d.violations.map((v) => [v.path, `${v.code}: ${v.message}`]);
  };

  it("a declared bound refuses it as Go's validate does", () => {
    assert.deepEqual(answer('{"price":9007199254740993}'), [["price", "OUT_OF_RANGE: must be between 0 and 100000000"]]);
    assert.deepEqual(answer('{"price":-9223372036854775808}'), [["price", "OUT_OF_RANGE: must be between 0 and 100000000"]]);
  });

  it("with no bound that refuses it, Int's own range does: use Int64 for Go's whole range", () => {
    assert.deepEqual(answer('{"any":9007199254740993}'), [["any", "OUT_OF_RANGE: must be at most 9007199254740991"]]);
    assert.deepEqual(answer('{"any":-9007199254740993}'), [["any", "OUT_OF_RANGE: must be at least -9007199254740991"]]);
    assert.deepEqual(answer('{"any":9007199254740991,"price":1}'), []);
  });

  it("past int64 it is still a decode failure, as in Go", () => {
    assert.deepEqual(answer('{"any":9223372036854775808}'), ["any", "INVALID_JSON"]);
    assert.deepEqual(answer('{"price":99999999999999999999}'), ["price", "INVALID_JSON"]);
  });

  it("as a path parameter", async () => {
    const bound = [bind(operation({ id: "byNumber", method: "GET", path: "/n/{id}", params: { id: Int() } }), () => ok(undefined))];
    const routes = serveOperations(bound.map((b) => b.operation), bound);
    assert.ok(routes.ok);
    const compiled = compileApp({ routes: routes.value });
    assert.ok(compiled.ok);
    const client = new TestClient(compiled.value);
    const big = await client.send({ method: "GET", path: "/n/9007199254740993" });
    assert.deepEqual([big.status, (await details(big))["id"]], [400, "INVALID: must be at most 9007199254740991"]);
    const over = await client.send({ method: "GET", path: "/n/99999999999999999999" });
    assert.deepEqual([over.status, (await details(over))["id"]], [400, "INVALID: must be an integer"]);
  });
});

describe("an enum's \"\" (Go's zero value) reaches the handler unless a rule refuses it", () => {
  const Colour = Enum(["RED", "GREEN"]);
  const Paint = Rec("RulingPaint", {
    colour: Colour,
    given: Check(Colour, { code: "NOT_ONE_OF", message: "must be one of: GREEN, RED", valid: (v) => v !== "" }),
  });
  const seen: unknown[] = [];
  const bound = [
    bind(operation({ id: "paint", method: "POST", path: "/paint", body: Paint, query: { tint: Opt(Colour) } }), ({ body, query }) => {
      seen.push([body.colour, body.given, query.tint]);
      return ok(undefined);
    }),
  ];
  const routes = serveOperations(bound.map((b) => b.operation), bound);
  assert.ok(routes.ok, JSON.stringify(routes));
  const compiled = compileApp({ routes: routes.value });
  assert.ok(compiled.ok);
  const client = new TestClient(compiled.value);
  const post = (body: string, path = "/paint") =>
    client.send({ method: "POST", path, headers: [["Content-Type", "application/json"]], body });

  it("an enum with no rule is read as \"\" when absent; the rule refuses it before the handler", async () => {
    seen.length = 0;
    const ok1 = await post('{"given":"RED"}');
    assert.equal(ok1.status, 204);
    assert.deepEqual(seen, [["", "RED", undefined]]);
    const refused = await post('{"colour":"GREEN"}');
    assert.equal(refused.status, 400);
    assert.deepEqual(await details(refused), { given: "NOT_ONE_OF: must be one of: GREEN, RED" });
    assert.equal(seen.length, 1);
  });

  it("a query enum is one of its values or refused, never \"\"", async () => {
    seen.length = 0;
    const empty = await post('{"given":"RED"}', "/paint?tint=");
    assert.equal(empty.status, 400);
    assert.equal((await details(empty))["tint"]?.split(":")[0], "INVALID");
    assert.equal((await post('{"given":"RED"}', "/paint?tint=GREEN")).status, 204);
    assert.deepEqual(seen, [["", "RED", "GREEN"]]);
  });
});
