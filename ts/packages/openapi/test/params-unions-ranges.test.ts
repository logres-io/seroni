import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ok } from "@seroni/core";
import { TestClient, compileApp } from "@seroni/http";
import { decodeJson } from "@seroni/schema";
import {
  Arr,
  Bool,
  Check,
  DateTime,
  Enum,
  Int,
  Int64,
  OneOf,
  Opt,
  Rec,
  Str,
  bind,
  emitDocument,
  operation,
  serveOperations,
  type BoundOperation,
} from "../src/index.ts";

function clientOf(bound: readonly BoundOperation[]): TestClient {
  const routes = serveOperations(bound.map((b) => b.operation), bound);
  assert.ok(routes.ok, JSON.stringify(routes));
  const compiled = compileApp({ routes: routes.value });
  assert.ok(compiled.ok);
  return new TestClient(compiled.value);
}

const details = async (r: Response): Promise<Record<string, string> | undefined> =>
  ((await r.json()) as { details?: Record<string, string> }).details;

type Doc = { components: { schemas: Record<string, { properties: Record<string, unknown> }> }; paths: Record<string, Record<string, { parameters?: { name: string; schema: unknown }[] }>> };

function documentOf(bound: readonly BoundOperation[]): Doc {
  const text = emitDocument({ info: { title: "t", version: "1" }, operations: bound.map((b) => b.operation) });
  assert.ok(text.ok, JSON.stringify(text));
  return JSON.parse(text.value) as Doc;
}

describe("the rules of an enum or boolean parameter run, as on any other parameter", () => {
  const Colour = Enum(["RED", "GREEN", "BLUE"]);
  const NotBlue = Check(Colour, { code: "NOT_BLUE", message: "must not be blue", valid: (v) => v !== "BLUE" });
  const OnlyTrue = Check(Bool(), { code: "NOT_TRUE", message: "must be true", valid: (v) => v });
  const ran: unknown[] = [];
  const client = clientOf([
    bind(
      operation({
        id: "paintIt",
        method: "GET",
        path: "/paint/{colour}",
        params: { colour: NotBlue },
        query: { sure: Opt(OnlyTrue), also: Opt(NotBlue), many: Opt(Arr(NotBlue)) },
      }),
      ({ params, query }) => {
        ran.push([params.colour, query.sure, query.also, query.many]);
        return ok(undefined);
      },
    ),
  ]);

  it("a path enum whose Check fails is 400 INVALID before the handler", async () => {
    ran.length = 0;
    const r = await client.send({ method: "GET", path: "/paint/BLUE" });
    assert.deepEqual([r.status, await details(r)], [400, { colour: "INVALID: must not be blue" }]);
    assert.equal((await client.send({ method: "GET", path: "/paint/RED" })).status, 204);
    assert.deepEqual(ran, [["RED", undefined, undefined, []]]);
  });

  it("query enums and booleans, alone or in a list, run theirs too", async () => {
    ran.length = 0;
    for (const [query, key, detail] of [
      ["sure=false", "sure", "INVALID: must be true"],
      ["also=BLUE", "also", "INVALID: must not be blue"],
      ["many=RED&many=BLUE", "many", "INVALID: must not be blue"],
    ] as const) {
      const r = await client.send({ method: "GET", path: `/paint/RED?${query}` });
      assert.deepEqual([r.status, await details(r)], [400, { [key]: detail }], query);
    }
    assert.equal((await client.send({ method: "GET", path: "/paint/GREEN?sure=true&also=RED&many=GREEN" })).status, 204);
    assert.deepEqual(ran, [["GREEN", true, "RED", ["GREEN"]]]);
  });
});

describe("a union of scalars (Go's openapi.OneOf of bool and string)", () => {
  const FlagValue = OneOf("FlagValue", [Bool(), Str()]);
  const Body = Rec("UnionBody", { value: FlagValue, maybe: Opt(FlagValue) });

  it("is one component of inline variants, referenced where it is used", () => {
    const doc = documentOf([bind(operation({ id: "setIt", method: "POST", path: "/u", body: Body }), () => ok(undefined))]);
    assert.deepEqual(doc.components.schemas["FlagValue"], { oneOf: [{ type: "boolean" }, { type: "string" }] });
    assert.deepEqual(doc.components.schemas["UnionBody"]?.properties, {
      value: { $ref: "#/components/schemas/FlagValue" },
      maybe: { $ref: "#/components/schemas/FlagValue" },
    });
  });

  it("reads a boolean or a string; null or absent is null or no member; another type is INVALID_JSON", () => {
    assert.deepEqual(decodeJson(Body, '{"value":true,"maybe":"on"}').value, { value: true, maybe: "on" });
    assert.deepEqual(decodeJson(Body, '{"value":null,"maybe":null}').value, { value: null });
    assert.deepEqual(decodeJson(Body, "{}").value, { value: null });
    for (const bad of ["3", "{}", "[true]"]) {
      const d = decodeJson(Body, `{"value":${bad}}`);
      assert.deepEqual([d.stop?.path, d.stop?.code], ["value", "INVALID_JSON"], bad);
    }
  });
});

describe("Int's range in the document: what a request may carry", () => {
  const SAFE = { type: "integer", format: "int64", minimum: -9007199254740991, maximum: 9007199254740991 };
  const BARE = { type: "integer", format: "int64" };
  const Shared = Rec("RangeShared", { n: Int() });
  const Body = Rec("RangeBody", { n: Int(), floor: Int({ minimum: 0 }), price: Int({ minimum: 0, maximum: 100 }), big: Int64(), shared: Shared });
  const View = Rec("RangeView", { n: Int(), floor: Int({ minimum: 0 }), shared: Shared });
  const doc = documentOf([
    bind(operation({ id: "putRange", method: "PUT", path: "/r/{id}", params: { id: Int() }, query: { at: Opt(Int()) }, body: Body, response: View }), () =>
      ok({ n: 1, floor: 0, shared: { n: 1 } }),
    ),
  ]);
  const props = (name: string) => doc.components.schemas[name]?.properties;

  it("documents -(2^53 - 1) to 2^53 - 1 where a request reads an Int, inside a narrower declared bound", () => {
    assert.deepEqual(props("RangeBody"), {
      n: SAFE,
      floor: { ...SAFE, minimum: 0 },
      price: { ...BARE, minimum: 0, maximum: 100 },
      big: BARE,
      shared: { $ref: "#/components/schemas/RangeShared" },
    });
    assert.deepEqual(props("RangeShared"), { n: SAFE });
    const params = doc.paths["/r/{id}"]?.["put"]?.parameters?.map((p) => [p.name, p.schema]);
    assert.deepEqual(params, [["id", SAFE], ["at", SAFE]]);
  });

  it("keeps Go's bare int64 where only a response holds one", () => {
    assert.deepEqual(props("RangeView"), { n: BARE, floor: { ...BARE, minimum: 0 }, shared: { $ref: "#/components/schemas/RangeShared" } });
  });

  it("does not depend on the order of the operations", () => {
    const read = bind(operation({ id: "readRange", method: "GET", path: "/v", response: View }), () => ok({ n: 1, floor: 0, shared: { n: 1 } }));
    const write = bind(operation({ id: "writeRange", method: "POST", path: "/w", body: Shared }), () => ok(undefined));
    const a = emitDocument({ info: { title: "t", version: "1" }, operations: [read.operation, write.operation] });
    const b = emitDocument({ info: { title: "t", version: "1" }, operations: [write.operation, read.operation] });
    assert.ok(a.ok && b.ok);
    assert.equal(a.value, b.value);
    assert.deepEqual((JSON.parse(a.value) as Doc).components.schemas["RangeShared"]?.properties, { n: SAFE });
  });
});

describe("an instant in a body is read as Go's decoder reads a time.Time", () => {
  const At = Rec("InstantBody", { at: DateTime() });
  const failure = (at: string) => decodeJson(At, JSON.stringify({ at })).stop?.code;

  it("takes any number of fraction digits", () => {
    assert.equal(failure("2026-01-01T00:00:00.1234567891Z"), undefined);
    assert.equal(failure("0050-01-01T00:00:00Z"), undefined);
  });

  it("refuses a lower-case t or z, a comma, an empty fraction and an offset hour of 24", () => {
    for (const bad of ["2026-01-01t00:00:00Z", "2026-01-01T00:00:00z", "2026-01-01T00:00:00,5Z", "2026-01-01T00:00:00.Z", "2026-01-01T00:00:00+24:00"]) {
      assert.equal(failure(bad), "INVALID_JSON", bad);
    }
  });
});
