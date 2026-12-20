import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  App,
  Secret,
  Setting,
  formatStartupError,
  memoryEnvironment,
  memoryFileSystem,
  memoryLogger,
  type Declarations,
  type Declaring,
  type LogRecord,
  type SettingHandle,
  type StartupError,
} from "../src/index.ts";

// Legacy keys: config-and-code contract section 8a. The module here is not the integration module:
// core knows nothing about which module uses the feature.

const SECRET = "s3cr3t-value-acme";

const application = Setting.string("svc.application", "The application.").legacy("old.application").optional();
const timeout = Setting.duration("svc.timeout", "A timeout.").legacy("old.timeout").default(30_000_000_000n);
const key = Setting.secret("svc.client-secret", "A secret.").legacy("old.client-secret").optional();
const two = Setting.string("svc.two", "Two legacy keys.").legacy("old.two", "older.two").optional();
const plain = Setting.string("svc.plain", "No legacy key.").optional();

let h!: {
  application: SettingHandle<string>;
  timeout: SettingHandle<bigint, "present">;
  key: SettingHandle<Secret>;
  two: SettingHandle<string>;
};

function declareSvc(d: Declarations): void {
  d.claimComponent("svc");
  d.claimLegacyComponent("old");
  h = {
    application: d.setting(application),
    timeout: d.setting(timeout),
    key: d.setting(key),
    two: d.setting(two),
  };
  d.setting(plain);
}

interface Run {
  readonly files?: Readonly<Record<string, string>>;
  readonly env?: Record<string, string>;
  readonly declare?: (app: Declaring) => void;
}

async function load(r: Run = {}) {
  const logs = memoryLogger();
  const files: Record<string, string> = {};
  for (const [name, text] of Object.entries(r.files ?? {})) files[`config/${name}`] = text;
  const app = App.declare({
    name: "t",
    fs: memoryFileSystem(files),
    env: memoryEnvironment({ APP_ENV: "test", ...(r.env ?? {}) }),
    logger: logs,
  });
  (r.declare ?? ((a: Declaring) => a.module({ id: "svc", declare: declareSvc })))(app);
  const res = await app.configure();
  return { app, res, logs };
}

const text = (e: StartupError): string => formatStartupError(e);
const warnings = (records: readonly LogRecord[]): readonly LogRecord[] => records.filter((x) => x.level === "warn");

async function ok(r: Run) {
  const out = await load(r);
  if (!out.res.ok) assert.fail(text(out.res.error));
  return { config: out.res.value.config, logs: out.logs };
}

async function failed(r: Run): Promise<StartupError> {
  const out = await load(r);
  assert.equal(out.res.ok, false, "start-up should have failed");
  if (out.res.ok) throw new Error("unreachable");
  assert.deepEqual(warnings(out.logs.records), [], "a start-up that fails writes no warnings");
  return out.res.error;
}

describe("legacy keys: declaration (item 2)", () => {
  const modules = (...decls: ((d: Declarations) => void)[]) => (app: Declaring) => {
    decls.forEach((fn, i) => app.module({ id: `m${i + 1}`, declare: fn }));
  };

  it("a legacy key that is the canonical key", async () => {
    const e = await failed({
      declare: modules((d) => void d.setting(Setting.string("a.b").legacy("a.b").optional())),
    });
    assert.match(text(e), /module 'm1': key 'a\.b': declares itself as its legacy key/);
  });

  it("a legacy key that is the key of another setting, declared before or after", async () => {
    const before = await failed({
      declare: modules(
        (d) => void d.setting(Setting.string("a.one").optional()),
        (d) => void d.setting(Setting.string("a.two").legacy("a.one").optional()),
      ),
    });
    assert.match(text(before), /module 'm2': key 'a\.two': legacy key 'a\.one' is the key of a setting declared by module 'm1'/);
    const after = await failed({
      declare: modules(
        (d) => void d.setting(Setting.string("a.two").legacy("a.one").optional()),
        (d) => void d.setting(Setting.string("a.one").optional()),
      ),
    });
    assert.match(text(after), /module 'm2': key 'a\.one': is a legacy key of 'a\.two' \(declared by module 'm1'\)/);
  });

  it("a legacy key of two settings, the same setting included, naming both modules", async () => {
    const other = await failed({
      declare: modules(
        (d) => void d.setting(Setting.string("a.one").legacy("old.x").optional()),
        (d) => void d.setting(Setting.string("a.two").legacy("old.x").optional()),
      ),
    });
    assert.match(text(other), /module 'm2': key 'a\.two': legacy key 'old\.x' is already a legacy key of 'a\.one' \(module 'm1'\)/);
    const same = await failed({
      declare: modules((d) => void d.setting(Setting.string("a.one").legacy("old.x", "old.x").optional())),
    });
    assert.match(text(same), /legacy key 'old\.x' is already a legacy key of 'a\.one'/);
  });

  it("a legacy environment variable that is another key's, or another legacy key's", async () => {
    const canonical = await failed({
      declare: modules(
        (d) => void d.setting(Setting.string("a.one-two").optional()),
        (d) => void d.setting(Setting.string("a.three").legacy("a.one_two").optional()),
      ),
    });
    assert.match(text(canonical), /key 'a\.one_two': reads environment variable A_ONE_TWO, which key 'a\.one-two'/);
    const legacy = await failed({
      declare: modules(
        (d) => void d.setting(Setting.string("a.one").legacy("old.x-y").optional()),
        (d) => void d.setting(Setting.string("a.two").legacy("old.x_y").optional()),
      ),
    });
    assert.match(text(legacy), /key 'old\.x_y': reads environment variable OLD_X_Y, which key 'old\.x-y' \(a legacy key of 'a\.one'/);
  });

  it("a legacy key that is not a key", async () => {
    const e = await failed({ declare: modules((d) => void d.setting(Setting.string("a.one").legacy("Not A Key").optional())) });
    assert.match(text(e), /legacy key 'Not A Key' is not a valid key/);
  });

  it("a legacy component that is claimed, claimed twice, or malformed", async () => {
    const e = await failed({
      declare: modules(
        (d) => {
          d.claimComponent("a");
          d.claimLegacyComponent("old");
        },
        (d) => {
          d.claimLegacyComponent("old");
          d.claimLegacyComponent("a");
          d.claimLegacyComponent("Bad Name");
        },
      ),
    });
    const t = text(e);
    assert.match(t, /module 'm2': key 'old': legacy component 'old' is already claimed by module 'm1'/);
    assert.match(t, /module 'm2': key 'a': legacy component 'a' is a component claimed by module 'm1'/);
    assert.match(t, /key 'Bad Name': a claimed legacy component must match/);
  });

  it("a declared legacy key is never a removed key, and a handle reads the canonical key", async () => {
    const { config } = await ok({ files: { "application.yaml": "old:\n  application: orders\n" } });
    assert.equal(config.get(h.application), "orders");
    assert.equal(config.getRaw("svc.application"), "orders");
    assert.equal(config.getRaw("old.application"), undefined);
    assert.equal(application.key, "svc.application");
  });
});

describe("legacy keys: resolution (items 4 to 8)", () => {
  it("canonical only: its value, no warning", async () => {
    const { config, logs } = await ok({ files: { "application.yaml": "svc:\n  application: a\n" } });
    assert.equal(config.get(h.application), "a");
    assert.deepEqual(warnings(logs.records), []);
    assert.equal(config.statuses().find((s) => s.key === "svc.application")?.fromLegacyKey, false);
  });

  it("legacy only, in a file: read, one warning naming the keys and the source but not the value", async () => {
    const { config, logs } = await ok({ files: { "application.yaml": "old:\n  application: legacy-orders\n" } });
    assert.equal(config.get(h.application), "legacy-orders");
    const w = warnings(logs.records);
    assert.equal(w.length, 1);
    assert.equal(w[0]!.fields["legacyKey"], "old.application");
    assert.equal(w[0]!.fields["key"], "svc.application");
    assert.equal(w[0]!.fields["source"], "config/application.yaml");
    assert.equal(JSON.stringify(w[0]).includes("legacy-orders"), false);
    const st = config.statuses().find((s) => s.key === "svc.application")!;
    assert.equal(st.fromLegacyKey, true);
    assert.equal(st.source, "config/application.yaml (legacy key old.application)");
    assert.deepEqual(st.legacyKeys, ["old.application"]);
  });

  it("legacy only, in the environment", async () => {
    const { config, logs } = await ok({ env: { OLD_APPLICATION: "from-env" } });
    assert.equal(config.get(h.application), "from-env");
    const w = warnings(logs.records);
    assert.deepEqual(w.map((r) => r.fields["source"]), ["environment variable OLD_APPLICATION"]);
    assert.equal(
      config.statuses().find((s) => s.key === "svc.application")?.source,
      "environment variable OLD_APPLICATION (legacy key old.application)",
    );
  });

  it("both spellings in one file is a problem, even when the values are equal", async () => {
    const e = await failed({ files: { "application.yaml": "svc:\n  application: x\nold:\n  application: x\n" } });
    assert.equal(e.problems.length, 1);
    const p = e.problems[0]!;
    assert.equal(p.key, "svc.application");
    assert.match(p.message, /\(from config\/application\.yaml\): given under more than one spelling: 'svc\.application' and 'old\.application'/);
  });

  it("two legacy spellings in one file is a problem naming both", async () => {
    const e = await failed({ files: { "application.yaml": "old:\n  two: a\nolder:\n  two: b\n" } });
    assert.equal(e.problems.length, 1);
    assert.match(e.problems[0]!.message, /'old\.two' and 'older\.two'/);
  });

  it("a null or empty mapping counts as absent in a file", async () => {
    const { config } = await ok({ files: { "application.yaml": "svc:\n  application:\nold:\n  application: legacy\n" } });
    assert.equal(config.get(h.application), "legacy");
    const empty = await ok({ files: { "application.yaml": "svc: {}\nold:\n  application: legacy\n" } });
    assert.equal(empty.config.get(h.application), "legacy");
  });

  it("a set but empty variable counts as given in the environment", async () => {
    const e = await failed({ env: { SVC_APPLICATION: "", OLD_APPLICATION: "x" } });
    assert.equal(e.problems.length, 1);
    assert.match(e.problems[0]!.message, /\(from environment\): given under more than one spelling: environment variables SVC_APPLICATION and OLD_APPLICATION/);
  });

  it("both spellings in the environment is a problem, even when the values are equal", async () => {
    const e = await failed({ env: { SVC_APPLICATION: "x", OLD_APPLICATION: "x" } });
    assert.equal(e.problems.length, 1);
    assert.equal(e.problems[0]!.key, "svc.application");
  });

  it("the legacy environment variable beats the canonical key in a file, and still warns", async () => {
    const { config, logs } = await ok({
      files: { "application.yaml": "svc:\n  application: from-file\n" },
      env: { OLD_APPLICATION: "from-env" },
    });
    assert.equal(config.get(h.application), "from-env");
    assert.deepEqual(warnings(logs.records).map((r) => r.fields["source"]), ["environment variable OLD_APPLICATION"]);
  });

  it("the canonical environment variable beats the legacy key in a file, and the stale file key still warns", async () => {
    const { config, logs } = await ok({
      files: { "application.yaml": "old:\n  application: from-file\n" },
      env: { SVC_APPLICATION: "from-env" },
    });
    assert.equal(config.get(h.application), "from-env");
    assert.deepEqual(warnings(logs.records).map((r) => r.fields["source"]), ["config/application.yaml"]);
  });

  it("a later file layer beats an earlier one, whichever spelling each uses", async () => {
    const a = await ok({
      files: { "application.yaml": "old:\n  application: first\n", "application-test.yaml": "svc:\n  application: second\n" },
    });
    assert.equal(a.config.get(h.application), "second");
    const b = await ok({
      files: { "application.yaml": "svc:\n  application: first\n", "application-test.yaml": "old:\n  application: second\n" },
    });
    assert.equal(b.config.get(h.application), "second");
    assert.deepEqual(warnings(b.logs.records).map((r) => r.fields["source"]), ["config/application-test.yaml"]);
  });

  it("each spelling in its own file layer is no problem", async () => {
    const { config } = await ok({
      files: { "application.yaml": "svc:\n  timeout: 10s\n", "secrets.local.yaml": "old:\n  timeout: 20s\n" },
    });
    assert.equal(config.get(h.timeout), 20_000_000_000n);
  });

  it("one warning per setting however many sources use a legacy spelling, naming the highest-precedence source", async () => {
    const { logs } = await ok({
      files: { "application.yaml": "old:\n  application: a\n", "application-test.yaml": "old:\n  application: b\n" },
      env: { OLD_APPLICATION: "c" },
    });
    const w = warnings(logs.records);
    assert.equal(w.length, 1);
    assert.equal(w[0]!.fields["source"], "environment variable OLD_APPLICATION");
    const files = await ok({
      files: { "application.yaml": "old:\n  application: a\n", "application-test.yaml": "old:\n  application: b\n" },
    });
    assert.deepEqual(warnings(files.logs.records).map((r) => r.fields["source"]), ["config/application-test.yaml"]);
  });

  it("several settings: one warning each, in declaration order; none when nothing is legacy", async () => {
    const { logs } = await ok({
      files: { "application.yaml": "old:\n  timeout: 1m\n  client-secret: x\n  application: orders\n" },
    });
    assert.deepEqual(warnings(logs.records).map((r) => r.fields["key"]), [
      "svc.application",
      "svc.timeout",
      "svc.client-secret",
    ]);
    const none = await ok({ files: { "application.yaml": "svc:\n  application: orders\n  timeout: 1m\n" } });
    assert.deepEqual(warnings(none.logs.records), []);
  });

  it("with several legacy keys, the warning names the one of the winning source", async () => {
    const { config, logs } = await ok({ env: { OLDER_TWO: "x" } });
    assert.equal(config.get(h.two), "x");
    assert.deepEqual(warnings(logs.records).map((r) => r.fields["legacyKey"]), ["older.two"]);
  });

  it("the warning is written after configuration loaded, through the framework logger, at WARN", async () => {
    const { logs } = await ok({ env: { OLD_APPLICATION: "x" } });
    assert.equal(logs.records.length, 1);
    assert.equal(logs.records[0]!.level, "warn");
  });

  it("a value out of range or not parseable under a legacy spelling is a problem under the canonical key, naming the legacy source", async () => {
    const range = await failed({ files: { "application.yaml": "old:\n  timeout: nonsense\n" } });
    assert.equal(range.problems[0]!.key, "svc.timeout");
    assert.match(range.problems[0]!.message, /\(from config\/application\.yaml \(legacy key old\.timeout\)\)/);
    const env = await failed({ env: { OLD_TIMEOUT: "nonsense" } });
    assert.match(env.problems[0]!.message, /key 'svc\.timeout' \(from environment variable OLD_TIMEOUT \(legacy key old\.timeout\)\)/);
  });
});

describe("legacy keys: components (items 9 and 10)", () => {
  it("an unknown key under the canonical component and under the legacy component fails", async () => {
    const canonical = await failed({ files: { "application.yaml": "svc:\n  nonsense: 1\n" } });
    assert.match(text(canonical), /key 'svc\.nonsense' .*unknown key: component 'svc'/);
    const legacy = await failed({ files: { "application.yaml": "old:\n  nonsense: 1\n" } });
    assert.equal(legacy.problems.length, 1);
    assert.equal(legacy.problems[0]!.key, "old.nonsense");
    assert.match(legacy.problems[0]!.message, /unknown key: legacy component 'old' belongs to module 'svc', which reads only old\./);
    assert.match(legacy.problems[0]!.message, /old\.application, old\.client-secret, old\.timeout, old\.two/);
  });

  it("a canonical key is not a legacy key: svc.* keys are not read under the legacy component", async () => {
    const e = await failed({ files: { "application.yaml": "old:\n  plain: 1\n" } });
    assert.equal(e.problems[0]!.key, "old.plain");
  });

  it("an unknown key beside a good legacy key is the only problem", async () => {
    const e = await failed({ files: { "application.yaml": "old:\n  application: orders\n  nonsense: 1\n" } });
    assert.equal(e.problems.length, 1);
    assert.equal(e.problems[0]!.key, "old.nonsense");
  });

  it("an empty mapping at the legacy component is not reported", async () => {
    const { config } = await ok({ files: { "application.yaml": "old: {}\n" } });
    assert.equal(config.get(h.application), undefined);
    const bare = await ok({ files: { "application.yaml": "old:\n" } });
    assert.equal(bare.config.get(h.application), undefined);
  });

  it("a legacy key under a component nobody claims is still read", async () => {
    const { config, logs } = await ok({
      files: { "application.yaml": "old:\n  application: orders\n" },
      declare: (app) =>
        app.module({
          id: "svc",
          declare(d) {
            h = { ...h, application: d.setting(application) };
          },
        }),
    });
    assert.equal(config.get(h.application), "orders");
    assert.equal(warnings(logs.records).length, 1);
  });
});

describe("legacy keys: secrets (item 13)", () => {
  it("a secret's legacy spelling is read as a secret and its value is in no report or warning", async () => {
    const { config, logs } = await ok({ files: { "secrets.local.yaml": `old:\n  client-secret: ${SECRET}\n` } });
    assert.equal((config.get(h.key)!).reveal(), SECRET);
    const st = config.statuses().find((s) => s.key === "svc.client-secret")!;
    assert.equal(st.withheld, true);
    assert.equal(st.fromLegacyKey, true);
    assert.equal(JSON.stringify(config.statuses()).includes(SECRET), false);
    assert.equal(JSON.stringify(logs.records).includes(SECRET), false);
  });

  it("a problem about a secret's legacy spelling never shows the value", async () => {
    const checked = Setting.secret("svc.checked", "A checked secret.")
      .legacy("old.checked")
      .checked((v) => ((v as Secret).reveal().length > 3 ? "too long" : undefined))
      .optional();
    const e = await failed({
      files: { "secrets.local.yaml": `old:\n  checked: ${SECRET}\n  application: x\nsvc:\n  application: y\n` },
      declare: (app) =>
        app.module({
          id: "svc",
          declare(d) {
            d.claimComponent("svc");
            d.setting(application);
            d.setting(checked);
          },
        }),
    });
    assert.equal(text(e).includes(SECRET), false);
  });
});

describe("legacy keys: the config-schema command (item 12)", () => {
  const run = async (app: Declaring, ...args: string[]): Promise<string> => {
    let out = "";
    const cmd = app.declarationCommand("config-schema")!;
    assert.equal(await cmd(args, { write: (t) => void (out += t) }), 0);
    return out;
  };
  const declared = (): Declaring => {
    const app = App.declare({ name: "t", fs: memoryFileSystem({}), env: memoryEnvironment({}) });
    app.module({ id: "svc", declare: declareSvc });
    return app;
  };

  it("lists legacyKeys and legacyEnvs, absent when there are none, and the ALSO READ AS column", async () => {
    const app = declared();
    const json = JSON.parse(await run(app, "--json")) as { settings: Record<string, unknown>[] };
    const by = (k: string) => json.settings.find((s) => s["key"] === k)!;
    assert.deepEqual(by("svc.application")["legacyKeys"], ["old.application"]);
    assert.deepEqual(by("svc.application")["legacyEnvs"], ["OLD_APPLICATION"]);
    assert.deepEqual(by("svc.two")["legacyKeys"], ["old.two", "older.two"]);
    assert.deepEqual(by("svc.two")["legacyEnvs"], ["OLD_TWO", "OLDER_TWO"]);
    assert.equal("legacyKeys" in by("svc.plain"), false);
    assert.equal("legacyEnvs" in by("svc.plain"), false);
    assert.equal("legacyKeys" in by("app.log.level"), false);
    const table = (await run(app)).split("\n");
    assert.match(table[0]!, /MODULE {2}ALSO READ AS$/);
    assert.match(table.find((l) => l.startsWith("svc.application"))!, /old\.application$/);
    assert.match(table.find((l) => l.startsWith("svc.two"))!, /old\.two,older\.two$/);
    assert.match(table.find((l) => l.startsWith("svc.plain"))!, / {2}-$/);
  });

  it("has no ALSO READ AS column when no setting has a legacy key", async () => {
    const app = App.declare({ name: "t", fs: memoryFileSystem({}), env: memoryEnvironment({}) });
    app.module({ id: "svc", declare: (d) => void d.setting(plain) });
    assert.equal((await run(app)).includes("ALSO READ AS"), false);
  });
});
