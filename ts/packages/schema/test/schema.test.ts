import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  Arr,
  Bool,
  Int,
  Lit,
  Num,
  Obj,
  Opt,
  Str,
  Union,
  parseWithSchema,
  validateSchema,
  type SchemaBase,
  toStandardSchema,
  type Static,
} from "@seroni/schema";

describe("@seroni/schema", () => {
  const OrderDto = Obj({
    customer: Str({ minLength: 1, maxLength: 100 }),
    priority: Opt(Union([Lit("low"), Lit("high")])),
    express: Bool(),
    discount: Opt(Num({ minimum: 0, maximum: 1 })),
    lines: Arr(
      Obj({
        sku: Str({ pattern: /^[A-Z0-9-]+$/ }),
        quantity: Int({ minimum: 1 }),
      }),
      { minItems: 1 },
    ),
  });

  it("validates valid objects and emits closed JSON Schema", () => {
    const valid: Static<typeof OrderDto> = {
      customer: "Acme",
      express: true,
      lines: [{ sku: "A-1", quantity: 2 }],
    };
    const res = parseWithSchema(OrderDto, valid);
    assert.equal(res.ok, true);

    const js = OrderDto.toJsonSchema();
    assert.equal(js["type"], "object");
    assert.equal(js["additionalProperties"], false);
    assert.deepEqual(js["required"], ["customer", "express", "lines"]);
  });

  it("refuses unknown properties by default and collects all Violations", () => {
    const res = parseWithSchema(OrderDto, {
      customer: "",
      express: "yes",
      extraField: 123,
      lines: [{ sku: "bad sku", quantity: 0 }],
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(res.error["customer"]?.startsWith("MIN_LENGTH:"));
      assert.ok(res.error["express"]?.startsWith("INVALID_TYPE:"));
      assert.ok(res.error["extraField"]?.startsWith("UNKNOWN_PROPERTY:"));
      assert.ok(res.error["lines[0].sku"]?.startsWith("PATTERN:"));
      assert.ok(res.error["lines[0].quantity"]?.startsWith("MINIMUM:"));
    }
  });

  it("exposes Standard Schema v1 adapter", () => {
    const std = toStandardSchema(Obj({ name: Str({ minLength: 2 }) }));
    assert.equal(std["~standard"].version, 1);
    assert.equal(std["~standard"].vendor, "seroni");

    const okRes = std["~standard"].validate({ name: "Ada" });
    assert.equal("value" in okRes, true);

    const badRes = std["~standard"].validate({ name: "A" });
    assert.equal("issues" in badRes && badRes.issues !== undefined, true);
    if (badRes.issues) {
      assert.deepEqual(badRes.issues[0]?.path, ["name"]);
      assert.ok(badRes.issues[0]?.message.startsWith("MIN_LENGTH:"));
    }
  });
});

describe("custom kind check hook", () => {
  const Even: SchemaBase<number> = {
    kind: "even",
    toJsonSchema: () => ({ type: "integer" }),
    check(value, path, issues) {
      if (typeof value !== "number" || value % 2 !== 0) {
        issues.push({ path, code: "NOT_EVEN", message: "must be even" });
      }
    },
  };

  it("runs inside objects, arrays and optionals", () => {
    const s = Obj({ a: Even, b: Arr(Even), c: Opt(Even) });
    assert.equal(validateSchema(s, { a: 2, b: [2, 4] }).ok, true);
    const bad = validateSchema(s, { a: 3, b: [2, 5], c: 1 });
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.deepEqual(bad.error.map((i) => i.path), ["a", "b[1]", "c"]);
  });

  it("a kind with no check still passes", () => {
    const Plain: SchemaBase<unknown> = { kind: "plain", toJsonSchema: () => ({}) };
    assert.equal(validateSchema(Obj({ a: Plain }), { a: 1 }).ok, true);
  });
});
