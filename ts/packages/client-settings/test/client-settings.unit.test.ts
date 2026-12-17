import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { App, ClientId } from "@seroni/core";
import { migrationChecksum } from "@seroni/db";
import { readConformanceJson } from "@seroni/testing";
import {
  CLIENT_SETTINGS_MIGRATION_SET,
  CLIENT_SETTINGS_MODULE_ID,
  CLIENT_SETTINGS_V0001_SQL,
  ClientSettings,
  ClientSettingsModule,
  SettingCodecs,
  assembleJsonObject,
  clientSettingsMigrationSet,
  defineSetting,
  isClientSettingsError,
  isDecodeError,
  isRuleRefusedError,
  isValidSettingKey,
  mustDefineSetting,
  parseJsonIntegral,
  splitJsonArray,
  splitJsonObject,
  validateRawJson,
} from "../src/index.ts";

interface SettingsVectorKeys {
  readonly keys: readonly { readonly key: string; readonly accepted: boolean }[];
}

interface MigrationVector {
  readonly module: string;
  readonly rows: readonly {
    readonly version: number;
    readonly description: string;
    readonly checksum: string;
  }[];
}

describe("@seroni/client-settings unit tests", () => {
  it("validates every setting key vector from conformance/settings/client-settings.json", () => {
    const vector = readConformanceJson<SettingsVectorKeys>("settings/client-settings.json");
    assert.ok(vector.keys.length > 0, "expected key conformance vectors");

    for (const tc of vector.keys) {
      assert.equal(
        isValidSettingKey(tc.key),
        tc.accepted,
        `isValidSettingKey(${JSON.stringify(tc.key)})`,
      );
      const res = defineSetting(tc.key, SettingCodecs.int32(), 0);
      assert.equal(
        res.ok,
        tc.accepted,
        `defineSetting(${JSON.stringify(tc.key)}) ok=${res.ok}, want ${tc.accepted}`,
      );
      if (!res.ok) {
        assert.equal(res.error.kind, "invalid-key");
        assert.equal(res.error.key, tc.key);
        assert.ok(isClientSettingsError(res.error));
      }
    }
  });

  it("matches conformance/migrations/client-settings.json SHA-256 byte-for-byte", () => {
    const vector = readConformanceJson<MigrationVector>("migrations/client-settings.json");
    const set = clientSettingsMigrationSet();
    assert.equal(set, CLIENT_SETTINGS_MIGRATION_SET);
    assert.equal(set.module, vector.module);
    assert.equal(set.module, CLIENT_SETTINGS_MODULE_ID);
    assert.equal(set.migrations.length, vector.rows.length);

    const mig = set.migrations[0]!;
    const expected = vector.rows[0]!;
    assert.equal(mig.version, expected.version);
    assert.equal(mig.description, expected.description);
    assert.equal(migrationChecksum(mig.sql), expected.checksum);
    assert.equal(migrationChecksum(CLIENT_SETTINGS_V0001_SQL), expected.checksum);
  });

  it("registers migrations via ClientSettingsModule on App.declare", async () => {
    const declaring = App.declare({
      name: "settings-unit-app",
      env: { get: (k) => (k === "APP_ENV" ? "test" : undefined), all: () => ({ APP_ENV: "test" }) },
      fs: {
        readText: async () => ({ ok: false as const, error: "not-found" as const }),
        readBytes: async () => ({ ok: false as const, error: "not-found" as const }),
        exists: async () => false,
        listFiles: async () => ({ ok: true as const, value: [] }),
      },
    });
    const handles = declaring.module(ClientSettingsModule);
    assert.equal(handles.moduleId, "client-settings");
    assert.equal(handles.migrationSet.module, "client-settings");

    const configured = await declaring.configure();
    assert.ok(configured.ok, configured.ok ? "" : configured.error.problems.map((p) => p.message).join("; "));
    const registered = configured.value.boot.migrationSets.find((m) => m.module === "client-settings");
    assert.ok(registered !== undefined);
    assert.equal(registered.migrations.length, 1);
    assert.equal(registered.migrations[0]!.version, 1);
  });

  it("rejects null/undefined defaults, non-encodable defaults, and defaults breaking their rule", () => {
    const nullDef = defineSetting("a.b", SettingCodecs.string(), null as unknown as string);
    assert.ok(!nullDef.ok && nullDef.error.kind === "invalid-default");

    const nanDef = defineSetting("a.b", SettingCodecs.number(), Number.NaN);
    assert.ok(!nanDef.ok && nanDef.error.kind === "invalid-default");

    const s = mustDefineSetting("a", SettingCodecs.int32(), 5);
    const badRule = s.withRule((v) => (v > 3 ? "too big" : undefined));
    assert.ok(!badRule.ok);
    assert.equal(badRule.error.kind, "invalid-default");
    assert.ok(badRule.error.message.includes("too big"));

    const badInline = defineSetting("a", SettingCodecs.int32(), 5, (v) =>
      v > 3 ? "too big" : undefined,
    );
    assert.ok(!badInline.ok && badInline.error.kind === "invalid-default");

    assert.throws(() => mustDefineSetting("BadKey", SettingCodecs.int32(), 0));
    assert.throws(() => s.mustWithRule((v) => (v > 3 ? "too big" : undefined)));
  });

  it("decodes and encodes all codecs including exact 64-bit integers and zero-fraction floats", () => {
    // int32
    const i32 = SettingCodecs.int32();
    assert.deepEqual(i32.decode("12"), { ok: true, value: 12 });
    assert.deepEqual(i32.decode("12.0"), { ok: true, value: 12 });
    assert.deepEqual(i32.decode("1.2e1"), { ok: true, value: 12 });
    assert.deepEqual(i32.decode("120e-1"), { ok: true, value: 12 });
    assert.deepEqual(i32.decode("0.0"), { ok: true, value: 0 });
    assert.deepEqual(i32.decode("-0.0"), { ok: true, value: 0 });
    assert.deepEqual(i32.decode("0e999999999"), { ok: true, value: 0 });
    assert.deepEqual(i32.decode("2147483647"), { ok: true, value: 2147483647 });
    assert.deepEqual(i32.decode("-2147483648"), { ok: true, value: -2147483648 });
    assert.equal(i32.decode('"12"').ok, false);
    assert.equal(i32.decode("12.5").ok, false);
    assert.equal(i32.decode("2147483648").ok, false);
    assert.equal(i32.decode("1e1000").ok, false);
    assert.deepEqual(i32.encode(-0), { ok: true, value: "0" });
    assert.equal(i32.encode(1.5).ok, false);

    // int64 exact precision beyond Number.MAX_SAFE_INTEGER (2^53 + 1 = 9007199254740993)
    const i64 = SettingCodecs.int64();
    assert.deepEqual(i64.decode("9007199254740993"), { ok: true, value: 9007199254740993n });
    assert.deepEqual(i64.encode(9007199254740993n), { ok: true, value: "9007199254740993" });
    assert.deepEqual(i64.decode("9223372036854775807"), { ok: true, value: 9223372036854775807n });
    assert.deepEqual(i64.decode("-9223372036854775808"), { ok: true, value: -9223372036854775808n });
    assert.deepEqual(i64.decode("12.0"), { ok: true, value: 12n });
    assert.equal(i64.decode("9223372036854775808").ok, false);
    assert.equal(i64.decode("-9223372036854775809").ok, false);
    assert.equal(i64.decode("true").ok, false);
    assert.equal(i64.encode(9223372036854775808n).ok, false);

    // number / float64
    const num = SettingCodecs.number();
    assert.deepEqual(num.decode("1"), { ok: true, value: 1 });
    assert.deepEqual(num.decode("1.5e10"), { ok: true, value: 1.5e10 });
    assert.deepEqual(num.decode("1e-6"), { ok: true, value: 1e-6 });
    assert.deepEqual(num.encode(-0.0), { ok: true, value: "0" });
    assert.equal(num.encode(Number.POSITIVE_INFINITY).ok, false);
    assert.equal(num.decode('"0.1"').ok, false);

    // boolean
    const bool = SettingCodecs.boolean();
    assert.deepEqual(bool.decode("true"), { ok: true, value: true });
    assert.deepEqual(bool.decode("false"), { ok: true, value: false });
    assert.equal(bool.decode('"yes"').ok, false);
    assert.equal(bool.decode("1").ok, false);

    // enum
    const mode = SettingCodecs.enumValues(["MANUAL", "AUTO"] as const, "Mode");
    assert.deepEqual(mode.decode('"AUTO"'), { ok: true, value: "AUTO" });
    assert.equal(mode.decode('"SOMETIMES"').ok, false);

    // array of int64 (preserves precision)
    const bigList = SettingCodecs.array(SettingCodecs.int64());
    const bigListEnc = bigList.encode([1n, 9007199254740993n]);
    assert.deepEqual(bigListEnc, { ok: true, value: "[1,9007199254740993]" });
    assert.deepEqual(bigList.decode("[1, 9007199254740993]"), {
      ok: true,
      value: [1n, 9007199254740993n],
    });
    assert.equal(bigList.decode("{}").ok, false);

    // object with missingDefault and ignoreUnknown
    const rec = SettingCodecs.object(
      {
        low: SettingCodecs.withDefault(SettingCodecs.int32(), 0),
        normal: SettingCodecs.withDefault(SettingCodecs.int32(), 0),
      },
      { name: "Pair" },
    );
    assert.deepEqual(rec.decode('{"low":5,"extra":true}'), {
      ok: true,
      value: { low: 5, normal: 0 },
    });
    assert.equal(rec.decode("[1, 2]").ok, false);

    const strictRec = SettingCodecs.object(
      { a: SettingCodecs.int32() },
      { name: "Strict", ignoreUnknown: false },
    );
    assert.equal(strictRec.decode('{"a":1,"extra":2}').ok, false);
    assert.equal(strictRec.decode("{}").ok, false);

    // parseJsonIntegral direct guard
    assert.equal(parseJsonIntegral("1e100000", -100n, 100n).ok, false);
  });

  it("enforces aggregate immutability, default cloning, rule refusal, and decode errors", () => {
    const acme = ClientId.of("acme");
    const tags = mustDefineSetting(
      "ticket.tags",
      SettingCodecs.array(SettingCodecs.string()),
      ["default"],
    );
    const limit = mustDefineSetting("api.limit", SettingCodecs.int32(), 100, (v) =>
      v >= 1 ? undefined : "must be positive",
    );

    const empty = ClientSettings.empty(acme);
    assert.equal(empty.client, acme);
    assert.equal(empty.id, "acme");
    assert.equal(empty.isSet(tags), false);

    // Mutating returned default array must not mutate the setting's default
    const read1 = empty.get(tags);
    assert.ok(read1.ok);
    (read1.value as string[]).push("mutated");
    const read2 = empty.get(tags);
    assert.ok(read2.ok);
    assert.deepEqual(read2.value, ["default"]);

    // Immutable with / without
    const updatedRes = empty.with(limit, 250);
    assert.ok(updatedRes.ok);
    assert.equal(empty.isSet(limit), false);
    assert.equal(updatedRes.value.isSet(limit), true);
    assert.deepEqual(updatedRes.value.keys(), ["api.limit"]);
    assert.deepEqual(updatedRes.value.get(limit), { ok: true, value: 250 });

    const cleared = updatedRes.value.without(limit);
    assert.equal(cleared.isSet(limit), false);
    assert.deepEqual(cleared.get(limit), { ok: true, value: 100 });
    assert.equal(updatedRes.value.isSet(limit), true);

    // Rule refusal carries exact contract format
    const refused = empty.with(limit, 0);
    assert.ok(!refused.ok);
    assert.ok(isRuleRefusedError(refused.error));
    assert.equal(refused.error.key, "api.limit");
    assert.equal(refused.error.problem, "must be positive");
    assert.equal(refused.error.message, "client setting api.limit: must be positive");
    assert.equal(limit.check(0), "must be positive");
    assert.equal(limit.check(10), undefined);

    // Decode error names both key and client; stored null returns default
    const corrupt = ClientSettings.fromRawMap(
      acme,
      new Map([
        ["api.limit", '"not-a-number"'],
        ["ticket.tags", "null"],
      ]),
    );
    const badRead = corrupt.get(limit);
    assert.ok(!badRead.ok);
    assert.ok(isDecodeError(badRead.error));
    assert.ok(badRead.error.message.includes("api.limit"));
    assert.ok(badRead.error.message.includes("acme"));

    const nullRead = corrupt.get(tags);
    assert.deepEqual(nullRead, { ok: true, value: ["default"] });
  });

  it("handles raw JSON scanner edge cases safely", () => {
    const obj = splitJsonObject('{"b": [1, "x\\"y\\\\z\\n\\u0041"], "a": 9007199254740993}');
    assert.ok(obj.ok);
    assert.equal(obj.value.get("a"), "9007199254740993");
    assert.equal(obj.value.get("b"), '[1, "x\\"y\\\\z\\n\\u0041"]');
    assert.equal(
      assembleJsonObject(obj.value),
      '{"a":9007199254740993,"b":[1, "x\\"y\\\\z\\n\\u0041"]}',
    );

    const arr = splitJsonArray('[true, false, null, -12.34e+5, {"k":"v"}]');
    assert.ok(arr.ok);
    assert.deepEqual(arr.value, ["true", "false", "null", "-12.34e+5", '{"k":"v"}']);

    assert.equal(validateRawJson("123 trailing").ok, false);
    assert.equal(splitJsonObject("[]").ok, false);
    assert.equal(splitJsonArray("{}").ok, false);
    assert.equal(validateRawJson('{"a": "\x01"}').ok, false);
    assert.equal(validateRawJson("[".repeat(200) + "]".repeat(200)).ok, false);
  });
});
