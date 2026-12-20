import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import {
  App,
  Secret,
  formatStartupError,
  memoryEnvironment,
  memoryFileSystem,
  memoryLogger,
  type Declaring,
  type SettingSpec,
} from "@seroni/core";
import { FlowCatalystModule, flowcatalystSettings } from "@seroni/logres";
import { readConformanceJson } from "@seroni/testing";

// conformance/config/logres-keys.json (config-and-code contract sections 3.5 and 8a), run the way its
// howToRun says: the real loader with the framework's key rules, the module's own declarations.

interface VectorKey {
  readonly key: string;
  readonly legacyKey: string;
  readonly env: string;
  readonly legacyEnv: string;
  readonly type: string;
  readonly default?: string;
  readonly secret: boolean;
}

interface VectorCase {
  readonly name: string;
  readonly files?: readonly { readonly name: string; readonly keys: Readonly<Record<string, string>> }[];
  readonly environment: Readonly<Record<string, string>>;
  readonly expect: {
    readonly values?: Readonly<Record<string, string>>;
    readonly unset?: readonly string[];
    readonly secrets?: readonly string[];
    readonly warnings?: readonly { readonly legacyKey: string; readonly key: string; readonly source: string }[];
    readonly problems?: readonly { readonly keys: readonly string[] }[];
  };
}

interface Vector {
  readonly component: string;
  readonly legacyComponent: string;
  readonly moduleId: string;
  readonly keys: readonly VectorKey[];
  readonly cases: readonly VectorCase[];
}

const vector = readConformanceJson<Vector>("config/logres-keys.json");
const settings = Object.values(flowcatalystSettings) as unknown as readonly SettingSpec<unknown>[];

function declared(): Declaring {
  const app = App.declare({ name: "orders", fs: memoryFileSystem({}), env: memoryEnvironment({}) });
  app.module(FlowCatalystModule);
  return app;
}

/** The text of a resolved value, in the form of the vector's `keys` (a duration as nanoseconds). */
function asText(value: unknown): string {
  return value instanceof Secret ? value.reveal() : String(value);
}

function typeOf(spec: SettingSpec<unknown>): string {
  return spec.format === "uri" ? "uri" : spec.type;
}

/** `{"a.b.c": "v"}` as nested YAML, one double-quoted scalar each. */
function yamlOf(keys: Readonly<Record<string, string>>): string {
  const tree: Record<string, unknown> = {};
  for (const [dotted, value] of Object.entries(keys)) {
    const parts = dotted.split(".");
    let at = tree;
    for (const part of parts.slice(0, -1)) at = (at[part] ??= {}) as Record<string, unknown>;
    at[parts[parts.length - 1]!] = value;
  }
  const lines: string[] = [];
  const write = (node: Record<string, unknown>, indent: string): void => {
    for (const [k, v] of Object.entries(node)) {
      if (typeof v === "string") lines.push(`${indent}${k}: ${JSON.stringify(v)}`);
      else {
        lines.push(`${indent}${k}:`);
        write(v as Record<string, unknown>, `${indent}  `);
      }
    }
  };
  write(tree, "");
  return `${lines.join("\n")}\n`;
}

/** A source as the vector names it: a file's name, or the word environment. */
function vectorSource(source: string): string {
  return source.startsWith("environment variable ") ? "environment" : path.basename(source);
}

describe("conformance/config/logres-keys.json", () => {
  it("the module declares exactly the vector's keys, with their derived environment names", async () => {
    assert.equal(FlowCatalystModule.id, vector.moduleId);
    assert.equal(vector.keys.length, 24);
    assert.deepEqual(
      settings.map((s) => s.key),
      vector.keys.map((k) => k.key),
      "declared keys, in the vector's order",
    );
    let out = "";
    await declared().declarationCommand("config-schema")!([ "--json" ], { write: (t) => void (out += t) });
    const schema = (JSON.parse(out) as { settings: { key: string; env: string; legacyKeys?: string[]; legacyEnvs?: string[] }[] }).settings;
    for (const want of vector.keys) {
      const spec = settings.find((s) => s.key === want.key);
      assert.ok(spec, `${want.key} is declared`);
      assert.deepEqual(spec.legacyKeys, [want.legacyKey], `${want.key}: legacy key`);
      assert.equal(typeOf(spec), want.type, `${want.key}: type`);
      assert.equal(spec.type === "secret", want.secret, `${want.key}: secret`);
      assert.equal(spec.hasDefault ? asText(spec.defaultValue) : undefined, want.default, `${want.key}: default`);
      const row = schema.find((s) => s.key === want.key);
      assert.ok(row, `${want.key} is in config-schema`);
      assert.equal(row.env, want.env, `${want.key}: env`);
      assert.deepEqual(row.legacyKeys, [want.legacyKey]);
      assert.deepEqual(row.legacyEnvs, [want.legacyEnv], `${want.key}: legacy env`);
    }
    assert.equal(schema.filter((s) => s.key.startsWith(`${vector.component}.`)).length, vector.keys.length);
  });

  it(`runs ${vector.cases.length} cases through the real loader`, () => {
    assert.equal(vector.cases.length, 23);
  });

  for (const c of vector.cases) {
    it(c.name, async () => {
      const files: Record<string, string> = {};
      for (const f of c.files ?? []) files[`config/${f.name}`] = yamlOf(f.keys);
      const logs = memoryLogger();
      const app = App.declare({
        name: "orders",
        fs: memoryFileSystem(files),
        env: memoryEnvironment({ APP_ENV: "test", ...c.environment }),
        logger: logs,
      });
      app.module(FlowCatalystModule);
      const res = await app.configure();
      const warned = logs.records.filter((r) => r.level === "warn");

      if (c.expect.problems !== undefined) {
        assert.equal(res.ok, false, "load should fail");
        if (res.ok) return;
        assert.deepEqual(warned, [], "a start-up that fails writes no warnings");
        const want = c.expect.problems.map((p) => p.keys[0]!).sort();
        const got = res.error.problems.map((p) => p.key ?? "").sort();
        assert.deepEqual(got, want, formatStartupError(res.error));
        for (const p of c.expect.problems) {
          const found = res.error.problems.find((x) => x.key === p.keys[0])!;
          for (const k of p.keys.slice(1)) assert.ok(found.message.includes(k), `${found.message} names ${k}`);
        }
        return;
      }

      assert.equal(res.ok, true, res.ok ? "" : formatStartupError(res.error));
      if (!res.ok) return;
      const config = res.value.config;
      for (const [k, want] of Object.entries(c.expect.values ?? {})) {
        assert.equal(asText(config.getRaw(k)), want, k);
      }
      for (const k of c.expect.unset ?? []) assert.equal(config.getRaw(k), undefined, `${k} is unset`);
      assert.deepEqual(
        warned.map((r) => [r.fields["legacyKey"], r.fields["key"], vectorSource(String(r.fields["source"]))]),
        (c.expect.warnings ?? []).map((w) => [w.legacyKey, w.key, w.source]),
      );
      const everything = JSON.stringify([logs.records, config.statuses()]);
      for (const k of c.expect.secrets ?? []) {
        const v = config.getRaw(k);
        assert.ok(v instanceof Secret, `${k} is a secret`);
        assert.equal(everything.includes(v.reveal()), false, `${k}: the value is in no warning or report`);
      }
    });
  }
});
