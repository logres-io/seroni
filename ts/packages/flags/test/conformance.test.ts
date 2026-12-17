import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { readConformanceJson } from "@seroni/testing";
import {
  ClauseOp,
  FLAGS_V0001_SQL,
  Flags,
  Governance,
  IndexedSnapshot,
  Lifecycle,
  MemoryFlagStore,
  TRACING_CAPTURE_FLAG,
  TRACING_CAPTURE_KEY,
  ValueType,
  compareSemver,
  defineBoolFlag,
  defineEnumFlag,
  evaluateState,
  isValidEnumValue,
  isValidIsoDate,
  isValidKey,
  parseSemver,
  rolloutBucket,
  tracingCaptureDefinition,
  validateClause,
  validateFlagDefinition,
  validateRollout,
  validateRule,
  type EvalContext,
  type FlagDefinition,
  type FlagState,
  type Snapshot,
} from "../src/index.ts";

interface KeyCase {
  readonly key: string;
  readonly valid: boolean;
}

interface EnumValueCase {
  readonly value: string;
  readonly valid: boolean;
}

interface RawFlagDef {
  readonly key: string;
  readonly valueType: ValueType;
  readonly allowedValues?: readonly string[];
  readonly defaultValue: boolean | string;
  readonly exposeToClient?: boolean;
}

interface EvalCase {
  readonly name: string;
  readonly flag: RawFlagDef;
  readonly state: FlagState | null;
  readonly evalCtx: EvalContext;
  readonly expect: {
    readonly value: boolean | string;
    readonly reason: string;
    readonly ruleId: string;
  };
}

interface ExposedCase {
  readonly name: string;
  readonly flags: readonly RawFlagDef[];
  readonly snapshot: Snapshot;
  readonly evalCtx: EvalContext;
  readonly expect: Readonly<Record<string, boolean | string>>;
}

interface EvaluationConformanceFile {
  readonly keyCases: readonly KeyCase[];
  readonly enumValueCases: readonly EnumValueCase[];
  readonly evalCases: readonly EvalCase[];
  readonly exposedCases: readonly ExposedCase[];
}

function toDef(raw: RawFlagDef): FlagDefinition {
  return {
    key: raw.key,
    valueType: raw.valueType,
    allowedValues: raw.allowedValues ? [...raw.allowedValues] : [],
    defaultValue: raw.defaultValue,
    description: "",
    lifecycle: Lifecycle.RELEASE,
    governance: Governance.OPERATORS_ONLY,
    exposeToClient: raw.exposeToClient ?? false,
  };
}

const vectors = readConformanceJson<EvaluationConformanceFile>("flags/evaluation.json");

describe("conformance/flags/evaluation.json", () => {
  it("validates every keyCase vector", () => {
    assert.ok(vectors.keyCases.length > 0);
    for (const tc of vectors.keyCases) {
      assert.equal(
        isValidKey(tc.key),
        tc.valid,
        `isValidKey(${JSON.stringify(tc.key)}) expected ${tc.valid}`,
      );
    }
  });

  it("validates every enumValueCase vector", () => {
    assert.ok(vectors.enumValueCases.length > 0);
    for (const tc of vectors.enumValueCases) {
      assert.equal(
        isValidEnumValue(tc.value),
        tc.valid,
        `isValidEnumValue(${JSON.stringify(tc.value)}) expected ${tc.valid}`,
      );
    }
  });

  for (const tc of vectors.evalCases) {
    it(`evalCase: ${tc.name}`, () => {
      const def = toDef(tc.flag);
      const valid = validateFlagDefinition(def);
      assert.equal(valid.ok, true, `flag definition in vector ${tc.name} must be valid`);

      // 1. Direct pure state evaluation
      const direct = evaluateState(def, tc.state, tc.evalCtx);
      assert.equal(direct.value, tc.expect.value);
      assert.equal(direct.reason, tc.expect.reason);
      assert.equal(direct.ruleId, tc.expect.ruleId);

      // 2. Runtime Flags evaluator with IndexedSnapshot
      const flagsRes = Flags.create([def], new MemoryFlagStore());
      assert.equal(flagsRes.ok, true);
      if (tc.state !== null) {
        flagsRes.value.applySnapshot({
          revision: "1",
          flags: [tc.state],
        });
      }
      const runtime = flagsRes.value.evaluate(def.key, tc.evalCtx);
      assert.ok(runtime !== undefined);
      assert.equal(runtime.value, tc.expect.value);
      assert.equal(runtime.reason, tc.expect.reason);
      assert.equal(runtime.ruleId, tc.expect.ruleId);
    });
  }

  for (const tc of vectors.exposedCases) {
    it(`exposedCase: ${tc.name}`, () => {
      const defs = tc.flags.map(toDef);
      const idx = IndexedSnapshot.fromSnapshot(tc.snapshot);
      const res = idx.evaluateClientExposed(defs, tc.evalCtx);
      assert.equal(res.revision, tc.snapshot.revision);
      assert.deepEqual(res.flags, tc.expect);

      const flagsRes = Flags.create(defs, new MemoryFlagStore());
      assert.equal(flagsRes.ok, true);
      flagsRes.value.applySnapshot(tc.snapshot);
      const rt = flagsRes.value.evaluateClientExposed(tc.evalCtx);
      assert.equal(rt.revision, tc.snapshot.revision);
      assert.deepEqual(rt.flags, tc.expect);
    });
  }
});

describe("contract invariants: SQL migration, tracing-capture, semver, rollout, validation", () => {
  it("FLAGS_V0001_SQL matches go/flags/flagsdb/migrations/V0001__create_feature_flags.sql byte-for-byte", () => {
    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    const goMigrationPath = path.resolve(
      thisDir,
      "../../../../go/flags/flagsdb/migrations/V0001__create_feature_flags.sql",
    );
    const expected = readFileSync(goMigrationPath, "utf8");
    assert.equal(FLAGS_V0001_SQL, expected);
  });

  it("tracing-capture built-in flag matches docs/contracts/flags.md §2", () => {
    const def = tracingCaptureDefinition();
    assert.equal(def.key, TRACING_CAPTURE_KEY);
    assert.equal(def.key, "tracing-capture");
    assert.equal(isValidKey(def.key), true);
    assert.equal(def.valueType, ValueType.BOOL);
    assert.equal(def.defaultValue, false);
    assert.deepEqual(def.allowedValues, []);
    assert.equal(def.lifecycle, Lifecycle.PERMANENT);
    assert.equal(def.governance, Governance.OPERATORS_ONLY);
    assert.equal(def.exposeToClient, false);
    assert.equal(def.reviewAfter, undefined);
    assert.deepEqual(TRACING_CAPTURE_FLAG.definition, def);
  });

  it("rolloutBucket is deterministic and monotonic across percentage increases", () => {
    assert.equal(rolloutBucket("salt1", "rollout.test", "acme"), 7);
    assert.equal(rolloutBucket("salt1", "rollout.test", "prn_01A"), 96);
    assert.equal(rolloutBucket("salt1", "rollout.test", "jhb"), 83);
    assert.equal(rolloutBucket("", "rollout.test", "acme"), 45);

    for (let i = 0; i < 1000; i++) {
      const b = rolloutBucket("monotone", "my.flag", `clt_${i}`);
      assert.ok(b >= 0 && b < 100);
      if (b < 10) {
        assert.ok(b < 25, "bucket in [0, 10) must also be in [0, 25)");
      }
    }
  });

  it("semver parsing and comparison follow SemVer 2.0.0 §11", () => {
    const order = [
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-alpha.beta",
      "1.0.0-beta",
      "1.0.0-beta.2",
      "1.0.0-beta.11",
      "1.0.0-rc.1",
      "v1.0.0",
      "1.0.1",
      "1.1.0",
      "2.0.0",
    ];
    for (let i = 0; i < order.length - 1; i++) {
      const a = parseSemver(order[i]!);
      const b = parseSemver(order[i + 1]!);
      assert.ok(a && b, `expected valid semver: ${order[i]} and ${order[i + 1]}`);
      assert.equal(compareSemver(a, b), -1, `${order[i]} < ${order[i + 1]}`);
      assert.equal(compareSemver(b, a), 1, `${order[i + 1]} > ${order[i]}`);
    }

    const withBuild = parseSemver("1.4.0+build.123");
    const plain = parseSemver("v1.4.0");
    assert.ok(withBuild && plain);
    assert.equal(compareSemver(withBuild, plain), 0);

    for (const bad of ["", "1.0", "01.0.0", "1.0.0-", "1.0.0-a..b", "1.0.0.0", "-1.0.0"]) {
      assert.equal(parseSemver(bad), undefined, `expected invalid semver: ${bad}`);
    }
  });

  it("validates flag definitions, dates, clauses, rollouts, and rules", () => {
    assert.equal(isValidIsoDate("2026-12-31"), true);
    assert.equal(isValidIsoDate("2026-02-29"), false);
    assert.equal(isValidIsoDate("2024-02-29"), true);
    assert.equal(isValidIsoDate("not-a-date"), false);
    // every year Go's time.Parse(time.DateOnly) accepts, not the 1900s Date.UTC makes of 0 to 99
    assert.equal(isValidIsoDate("0050-01-01"), true);
    assert.equal(isValidIsoDate("0000-02-29"), true);
    assert.equal(isValidIsoDate("0001-02-29"), false);

    const boolOk = defineBoolFlag("my.bool", false, {
      description: "Test",
      reviewAfter: "2027-01-15",
    });
    assert.equal(boolOk.ok, true);

    const badDesc = defineBoolFlag("my.bool", false, { description: "x".repeat(501) });
    assert.equal(badDesc.ok, false);

    const badDate = defineBoolFlag("my.bool", false, { reviewAfter: "2026-02-30" });
    assert.equal(badDate.ok, false);

    const dupEnum = defineEnumFlag("my.enum", ["a", "a"], "a");
    assert.equal(dupEnum.ok, false);

    const badDefaultEnum = defineEnumFlag("my.enum", ["a", "b"], "c" as "a");
    assert.equal(badDefaultEnum.ok, false);

    const enumOk = defineEnumFlag("routing.solver", ["standard", "vroom"] as const, "standard");
    assert.equal(enumOk.ok, true);

    assert.equal(validateClause({ attribute: "unknown", op: ClauseOp.EQ, values: ["x"] }).ok, false);
    assert.equal(validateClause({ attribute: "tier", op: ClauseOp.EQ, values: [] }).ok, false);
    assert.equal(
      validateClause({ attribute: "attr.ver", op: ClauseOp.SEMVER_GTE, values: ["bad"] }).ok,
      false,
    );
    assert.equal(
      validateClause({ attribute: "attr.ver", op: ClauseOp.SEMVER_GTE, values: ["1.2.3"] }).ok,
      true,
    );

    assert.equal(validateRollout({ percent: -1 }).ok, false);
    assert.equal(validateRollout({ percent: 101 }).ok, false);
    assert.equal(validateRollout({ percent: 50, bucketBy: "tier" }).ok, false);
    assert.equal(validateRollout({ percent: 50, bucketBy: "attr.site" }).ok, true);

    if (enumOk.ok) {
      assert.equal(
        validateRule({ id: "r1", clauses: [], value: "unknown-variant" }, enumOk.value.definition).ok,
        false,
      );
      assert.equal(
        validateRule({ id: "r1", clauses: [], value: "vroom" }, enumOk.value.definition).ok,
        true,
      );
    }
  });
});
