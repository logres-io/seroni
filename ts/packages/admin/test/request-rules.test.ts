import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { OperationData } from "@seroni/openapi";
import { decodeJson, type SchemaBase } from "@seroni/schema";
import { flagsAdmin } from "../src/flags.ts";
import { partitionsAdmin } from "../src/partitions.ts";
import { platformConfigAdmin } from "../src/platform-config.ts";
import { code } from "./helpers.ts";

// What each admin body answers where Go's zero value is read (http contract section 7.1): Go's own
// rule where Go has one, else the zero value reaches the handler.

const app = code("orders-demo");

function bodyOf(operations: readonly OperationData[], id: string): SchemaBase<unknown> {
  const body = operations.find((o) => o.id === id)?.body;
  assert.ok(body !== undefined, id);
  return body;
}

/** The decode failure as [path, code], else every failed rule as path -> "CODE: message". */
function answer(schema: SchemaBase<unknown>, input: string): unknown {
  const d = decodeJson(schema, input);
  if (d.stop !== undefined) return [d.stop.path, d.stop.code];
  return Object.fromEntries(d.violations.map((v) => [v.path, `${v.code}: ${v.message}`]));
}

describe("the partitions ensure body (Go: validate.Custom NotNull on From and To)", () => {
  const ensure = bodyOf(partitionsAdmin(app).section.operations, "ensureAdminPartitions");

  it("refuses a missing, null or zero instant with Go's code and text", () => {
    assert.deepEqual(answer(ensure, '{"from":"2026-06-10T00:00:00Z"}'), { to: "NotNull: must be given" });
    assert.deepEqual(answer(ensure, '{"from":null,"to":"2026-06-10T00:00:00Z"}'), { from: "NotNull: must be given" });
    assert.deepEqual(answer(ensure, "{}"), { from: "NotNull: must be given", to: "NotNull: must be given" });
    assert.deepEqual(answer(ensure, '{"from":"0001-01-01T01:00:00+01:00","to":"2026-06-10T00:00:00Z"}'), {
      from: "NotNull: must be given",
    });
  });

  it("accepts any other instant, a nanosecond after the zero one too", () => {
    assert.deepEqual(answer(ensure, '{"from":"2026-06-10T00:00:00Z","to":"2026-06-20T00:00:00Z"}'), {});
    assert.deepEqual(answer(ensure, '{"from":"0001-01-01T00:00:00.000000001Z","to":"2026-06-20T00:00:00Z"}'), {});
    assert.deepEqual(answer(ensure, '{"from":"0050-01-01T00:00:00Z","to":"0099-12-31T23:59:59Z"}'), {});
  });

  // what Go's json/v2 decoder of a time.Time does (go1.27, probed 2026-12-17)
  it("reads the digits past nanoseconds and drops them: the zero instant stays zero", () => {
    assert.deepEqual(answer(ensure, '{"from":"0001-01-01T00:00:00.0000000009Z","to":"2026-06-20T00:00:00Z"}'), {
      from: "NotNull: must be given",
    });
    assert.deepEqual(answer(ensure, '{"from":"0001-01-01T00:00:00.0000000019Z","to":"2026-06-20T00:00:00Z"}'), {});
    assert.deepEqual(answer(ensure, '{"from":"0000-12-31T23:00:00-01:00","to":"2026-06-20T00:00:00Z"}'), {
      from: "NotNull: must be given",
    });
  });

  it("refuses a lower-case t or z, as Go's decoder does, before any rule", () => {
    for (const from of ["0001-01-01t00:00:00z", "0001-01-01T00:00:00z", "2026-06-10t00:00:00Z"]) {
      assert.deepEqual(answer(ensure, `{"from":"${from}","to":"2026-06-20T00:00:00Z"}`), ["from", "INVALID_JSON"], from);
    }
  });
});

describe("the platform config set body (no Go counterpart: Go's validate.OneOf for an enum)", () => {
  const set = bodyOf(platformConfigAdmin(app).section.operations, "setAdminPlatformConfig");

  it("refuses a missing value type before the handler", () => {
    assert.deepEqual(answer(set, '{"value":"x"}'), { valueType: "NOT_ONE_OF: must be one of: PLAIN, SECRET" });
    assert.deepEqual(answer(set, '{"value":"x","valueType":null}'), { valueType: "NOT_ONE_OF: must be one of: PLAIN, SECRET" });
    assert.deepEqual(answer(set, '{"value":"x","valueType":"SECRET"}'), {});
    assert.deepEqual(answer(set, '{"value":"x","valueType":""}'), ["valueType", "INVALID_JSON"]);
  });
});

describe("the flags bodies (Go's FlagValue: a boolean or a string)", () => {
  const ops = flagsAdmin(app).section.operations;
  const update = bodyOf(ops, "updateAdminFlag");
  const override = bodyOf(ops, "setAdminFlagClientOverride");

  it("reads a rule's missing or null value as no value, which the flag's own check refuses later", () => {
    for (const input of ['{"rules":[{"id":"r","clauses":[]}]}', '{"rules":[{"id":"r","clauses":[],"value":null}]}']) {
      const d = decodeJson(update, input);
      assert.deepEqual([d.stop, d.violations], [undefined, []], input);
      assert.equal((d.value as { rules: { value: unknown }[] }).rules[0]?.value, null, input);
    }
  });

  it("refuses another type as the decoder does in Go", () => {
    assert.deepEqual(answer(update, '{"rules":[{"id":"r","clauses":[],"value":3}]}'), ["rules[0].value", "INVALID_JSON"]);
    assert.deepEqual(answer(update, '{"defaultOverride":{}}'), ["defaultOverride", "INVALID_JSON"]);
    assert.deepEqual(answer(override, '{"value":[true]}'), ["value", "INVALID_JSON"]);
  });

  it("an optional value left out or null is no member; a boolean or a string is kept", () => {
    assert.deepEqual(decodeJson(override, '{"value":null}').value, {});
    assert.equal((decodeJson(override, '{"value":"on"}').value as { value: unknown }).value, "on");
    assert.equal((decodeJson(update, '{"defaultOverride":false}').value as { defaultOverride: unknown }).defaultOverride, false);
  });
});
