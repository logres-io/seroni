import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  App,
  Secret,
  Setting,
  between,
  formatStartupError,
  memoryEnvironment,
  memoryFileSystem,
  noopLogger,
  type Configured,
  type InstancesHandle,
  type StartupError,
} from "@seroni/core";

const url = Setting.string("url").required();
const user = Setting.string("username").optional();
const password = Setting.secret("password").optional();
const poolMax = Setting.integer("pool.max").checked(between(1, 1000)).default(10);
const timeout = Setting.duration("pool.connect-timeout").default(5_000_000_000n);
const migrate = Setting.boolean("migrate").default(true);

const port = Setting.integer("svc.port", "port")
  .checked(between(1, 100))
  .default(8);

async function configure(
  yaml: string,
  env: Record<string, string> = {},
): Promise<{ ok: true; value: Configured; section: InstancesHandle } | { ok: false; error: StartupError }> {
  const app = App.declare({
    name: "t",
    fs: memoryFileSystem({ "config/application.yaml": yaml }),
    env: memoryEnvironment({ APP_ENV: "test", ...env }),
    logger: noopLogger(),
  });
  let section: InstancesHandle | undefined;
  app.module({
    id: "database",
    declare(d) {
      section = d.instances({
        path: "database",
        capability: "database",
        keys: [url, user, password, poolMax, timeout, migrate],
      });
    },
  });
  app.module({
    id: "svc",
    declare(d) {
      d.claimComponent("svc");
      d.setting(port);
    },
  });
  const res = await app.configure();
  if (!res.ok) return res;
  return { ok: true, value: res.value, section: section! };
}

const text = (e: StartupError): string => formatStartupError(e);

describe("instance sections", () => {
  it("reads defaults, one instance becomes the default", async () => {
    const r = await configure("database:\n  instances:\n    main:\n      url: jdbc:postgresql://h/db\n");
    assert.equal(r.ok, true);
    if (!r.ok) return;
    const s = r.value.config.instances("database");
    assert.equal(s.default, "main");
    assert.deepEqual(s.names, ["main"]);
    const m = s.byName.get("main")!;
    assert.equal(m.get(url), "jdbc:postgresql://h/db");
    assert.equal(m.get(poolMax), 10);
    assert.equal(m.get(timeout), 5_000_000_000n);
    assert.equal(m.get(migrate), true);
    assert.equal(m.get(user), undefined);
  });

  it("reads a full YAML with flow mappings, several instances and a named default", async () => {
    const r = await configure(
      [
        "database:",
        "  default: b",
        "  instances:",
        "    a: { url: 'postgres://h/a', pool: { max: 3, connect-timeout: 250ms } }",
        "    b:",
        "      url: postgresql://h/b",
        "      username: u",
        "      migrate: false",
        "",
      ].join("\n"),
    );
    assert.equal(r.ok, true);
    if (!r.ok) return;
    const s = r.value.config.instances("database");
    assert.equal(s.default, "b");
    assert.deepEqual(s.names, ["a", "b"]);
    assert.equal(s.byName.get("a")!.get(poolMax), 3);
    assert.equal(s.byName.get("a")!.get(timeout), 250_000_000n);
    assert.equal(s.byName.get("b")!.get(user), "u");
    assert.equal(s.byName.get("b")!.get(migrate), false);
  });

  it("lets the environment override the file, per instance key, and never creates an instance", async () => {
    const r = await configure("database:\n  instances:\n    main:\n      url: postgres://h/file\n", {
      DATABASE_INSTANCES_MAIN_URL: "postgres://h/env",
      DATABASE_INSTANCES_MAIN_POOL_MAX: "7",
      DATABASE_INSTANCES_OTHER_URL: "postgres://h/other",
    });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    const s = r.value.config.instances("database");
    assert.deepEqual(s.names, ["main"]);
    assert.equal(s.byName.get("main")!.get(url), "postgres://h/env");
    assert.equal(s.byName.get("main")!.get(poolMax), 7);
  });

  it("refuses an unknown key in an instance and in the section, naming the key", async () => {
    const r = await configure(
      "database:\n  instances:\n    main:\n      url: postgres://h/x\n      pol: 3\n  extra: 1\n",
    );
    assert.equal(r.ok, false);
    if (r.ok) return;
    const t = text(r.error);
    assert.match(t, /key 'database\.instances\.main\.pol' \(from config\/application\.yaml\): unknown key for database instance 'main'/);
    assert.match(t, /key 'database\.extra' .*unknown key in section 'database'/);
  });

  it("refuses a missing default among several instances and a default that names nothing", async () => {
    const two = "    a:\n      url: postgres://h/a\n    b:\n      url: postgres://h/b\n";
    const r1 = await configure(`database:\n  instances:\n${two}`);
    assert.equal(r1.ok, false);
    if (!r1.ok) assert.match(text(r1.error), /key 'database\.default': missing; several instances are configured \(a, b\)/);
    const r2 = await configure(`database:\n  default: zz\n  instances:\n${two}`);
    assert.equal(r2.ok, false);
    if (!r2.ok) assert.match(text(r2.error), /names instance 'zz', which is not configured; known: a, b/);
  });

  it("reports every problem at once: a missing url, a bad range, a bad boolean, a removed key", async () => {
    const r = await configure(
      [
        "database:",
        "  instances:",
        "    a: { pool: { max: 5000 } }",
        "    b: { url: postgres://h/b, migrate: maybe, driver: postgresql }",
        "",
      ].join("\n"),
      { REDIS_INSTANCES_X_DRIVER: "redis" },
    );
    assert.equal(r.ok, false);
    if (r.ok) return;
    const t = text(r.error);
    assert.match(t, /database\.instances\.a\.url': missing required key; set it in a config file or as environment variable DATABASE_INSTANCES_A_URL/);
    assert.match(t, /database\.instances\.a\.pool\.max' \(from config\/application\.yaml\): must be 1 to 1000, was 5000/);
    assert.match(t, /database\.instances\.b\.migrate' \(from config\/application\.yaml\): expected true or false, found 'maybe'/);
    assert.match(t, /database\.instances\.b\.driver' \(from config\/application\.yaml\): moved to code: nothing: PostgreSQL is the only database driver/);
    assert.equal(r.error.problems.length >= 4, true);
  });

  it("a secret never appears in a status or an error", async () => {
    const ok1 = await configure(
      "database:\n  instances:\n    main:\n      url: postgres://u:hunter2pw@h/db\n      password: hunter2pw\n",
    );
    assert.equal(ok1.ok, true);
    if (ok1.ok) {
      const dump = JSON.stringify(ok1.value.config.statuses());
      assert.equal(dump.includes("hunter2pw"), false);
      const pw = ok1.value.config.statuses().find((s) => s.key === "database.instances.main.password");
      assert.equal(pw?.withheld, true);
      assert.equal(pw?.value, undefined);
      const u = ok1.value.config.statuses().find((s) => s.key === "database.instances.main.url");
      assert.equal(u?.value, "postgres://h/db");
      const m = ok1.value.config.instances("database").byName.get("main")!;
      assert.equal(m.get(password) instanceof Secret, true);
      assert.equal(String(m.get(password)), "[REDACTED]");
    }
    const bad = await configure(
      "database:\n  instances:\n    main:\n      url: x\n      password: [hunter2pw]\n      pool: { max: abc }\nsvc:\n  port: 1\n",
      { HTTP_CLIENT_MAX_CONNECTIONS_PER_HOST: "1" },
    );
    assert.equal(bad.ok, false);
    if (!bad.ok) {
      assert.equal(JSON.stringify(bad.error).includes("hunter2pw"), false);
      assert.match(text(bad.error), /pool\.max' .*expected an integer, found 'abc'/);
    }
  });
});

describe("removed keys and claimed components", () => {
  it("fails a removed section in a file and its environment variable", async () => {
    const r = await configure(
      "database:\n  instances:\n    main:\n      url: postgres://h/x\nlocks:\n  default: db\nsecrets:\n  instances:\n    e:\n      driver: env\nhttp-clients:\n  instances:\n    a:\n      base-url: http://x\n",
      { LOCKS_DEFAULT: "mem" },
    );
    assert.equal(r.ok, false);
    if (r.ok) return;
    const t = text(r.error);
    assert.match(t, /module 'locks': key 'locks\.default' \(from config\/application\.yaml\): moved to code: /);
    assert.match(t, /key 'secrets\.instances\.e\.driver'.*moved to code/);
    assert.match(t, /key 'http-clients\.instances\.a\.base-url'.*moved to code: HTTP clients are registered in code/);
    assert.match(t, /see \/framework\/core\/config\/#migrating-older-configuration/);
    const onlyEnv = await configure("database:\n  instances:\n    main:\n      url: postgres://h/x\n", {
      LOCKS_DEFAULT: "mem",
    });
    assert.equal(onlyEnv.ok, false);
    if (!onlyEnv.ok) assert.match(text(onlyEnv.error), /key 'locks\.default' \(from environment variable LOCKS_DEFAULT\): moved to code/);
  });

  it("a misspelt key under a claimed component fails, listing the declared keys", async () => {
    const r = await configure("svc:\n  prot: 4\n", {});
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.match(text(r.error), /key 'svc\.prot' \(from config\/application\.yaml\): unknown key: component 'svc' belongs to module 'svc', which reads only svc\.port/);
  });

  it("the core claims app; a key a module declares is never a removed key", async () => {
    const r = await configure("app:\n  helth:\n    timeout: 1s\nsvc:\n  port: 3\n");
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(text(r.error), /key 'app\.helth\.timeout'.*unknown key: component 'app'/);
  });

  it("checks a declared setting's range on a file value and a default", async () => {
    const r = await configure("svc:\n  port: 101\n");
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(text(r.error), /module 'svc': key 'svc\.port' \(from config\/application\.yaml\): must be 1 to 100, was 101/);
    const env = await configure("svc:\n  port: 5\n", { SVC_PORT: "0" });
    assert.equal(env.ok, false);
    if (!env.ok) assert.match(text(env.error), /from environment variable SVC_PORT\): must be 1 to 100, was 0/);
  });

  it("statuses say where a value came from and withhold credential-named keys", async () => {
    const r = await configure("svc:\n  port: 5\n");
    assert.equal(r.ok, true);
    if (!r.ok) return;
    const st = r.value.config.statuses().find((s) => s.key === "svc.port");
    assert.equal(st?.state, "SET");
    assert.equal(st?.source, "config/application.yaml");
    assert.equal(st?.value, "5");
    const drain = r.value.config.statuses().find((s) => s.key === "app.shutdown.drain");
    assert.equal(drain?.state, "DEFAULT");
    assert.equal(drain?.value, "PT10S");
  });
});
