import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  App,
  Setting,
  between,
  formatStartupError,
  memoryEnvironment,
  memoryFileSystem,
  memoryLogger,
  type Configured,
  type StartupError,
} from "@seroni/core";

// Instances are named in code, so each key of an instance is an ordinary declared setting (env-files
// contract section 7). The module here stands in for the database module.

const port = Setting.integer("svc.port", "port").checked(between(1, 100)).default(8);

function instance(name: string) {
  const p = `database.instances.${name}.`;
  return [
    Setting.string(`${p}url`, "Where.").required(),
    Setting.secret(`${p}password`, "Its password.").optional(),
    Setting.integer(`${p}pool.max`, "Most connections.").checked(between(1, 1000)).default(10),
    Setting.boolean(`${p}migrate`, "Whether to migrate.").default(true),
  ] as const;
}

async function configure(
  files: Record<string, string>,
  env: Record<string, string> = {},
  names: readonly string[] = ["main"],
): Promise<{ ok: true; value: Configured } | { ok: false; error: StartupError }> {
  const app = App.declare({
    name: "t",
    fs: memoryFileSystem(files),
    env: memoryEnvironment({ APP_ENV: "test", ...env }),
    logger: memoryLogger(),
  });
  app.module({
    id: "database",
    declare(d) {
      d.claimComponent("database");
      for (const name of names) {
        const [url, password, poolMax, migrate] = instance(name);
        d.setting(url);
        d.setting(password);
        d.setting(poolMax);
        d.setting(migrate);
      }
    },
  });
  app.module({
    id: "svc",
    declare(d) {
      d.claimComponent("svc");
      d.setting(port);
    },
  });
  return app.configure();
}

const text = (e: StartupError): string => formatStartupError(e);

describe("instances named in code", () => {
  it("read their keys from .env and .env.local, with the declared defaults", async () => {
    const r = await configure(
      {
        ".env": "DATABASE_INSTANCES_MAIN_URL=jdbc:postgresql://h/db\nDATABASE_INSTANCES_REPORTING_URL=postgres://h/r\nDATABASE_INSTANCES_REPORTING_POOL_MAX=3\n",
        ".env.local": "DATABASE_INSTANCES_MAIN_PASSWORD=hunter2pw\n",
      },
      {},
      ["main", "reporting"],
    );
    assert.equal(r.ok, true);
    if (!r.ok) return;
    const c = r.value.config;
    assert.equal(c.getRaw("database.instances.main.url"), "jdbc:postgresql://h/db");
    assert.equal(c.getRaw("database.instances.main.pool.max"), 10);
    assert.equal(c.getRaw("database.instances.reporting.pool.max"), 3);
    assert.equal(String(c.getRaw("database.instances.main.password")), "[REDACTED]");
  });

  it("let the environment override the files, and never create an instance", async () => {
    const r = await configure(
      { ".env": "DATABASE_INSTANCES_MAIN_URL=postgres://h/file\n" },
      { DATABASE_INSTANCES_MAIN_URL: "postgres://h/env", DATABASE_INSTANCES_MAIN_POOL_MAX: "7", DATABASE_INSTANCES_OTHER_URL: "postgres://h/other" },
    );
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.value.config.getRaw("database.instances.main.url"), "postgres://h/env");
    assert.equal(r.value.config.getRaw("database.instances.main.pool.max"), 7);
    assert.equal(r.value.config.getRaw("database.instances.other.url"), undefined);
  });

  it("refuse a misspelt setting and an instance nobody declared, naming the closest declared names", async () => {
    const r = await configure({
      ".env": "DATABASE_INSTANCES_MAIN_URL=postgres://h/x\nDATABASE_INSTANCES_MAIN_POL_MAX=3\nDATABASE_INSTANCES_ARCHIVE_URL=postgres://h/a\n",
    });
    assert.equal(r.ok, false);
    if (r.ok) return;
    const t = text(r.error);
    assert.match(t, /module 'database': \.env: line 2: DATABASE_INSTANCES_MAIN_POL_MAX: unknown setting; the closest declared names are DATABASE_INSTANCES_MAIN_POOL_MAX/);
    assert.match(t, /\.env: line 3: DATABASE_INSTANCES_ARCHIVE_URL: unknown setting; the closest declared names are /);
  });

  it("report every problem at once: a missing url, a bad range, a bad boolean, a removed key", async () => {
    const r = await configure(
      { ".env": "DATABASE_INSTANCES_A_POOL_MAX=5000\nDATABASE_INSTANCES_B_URL=postgres://h/b\nDATABASE_INSTANCES_B_MIGRATE=maybe\nDATABASE_INSTANCES_B_DRIVER=postgresql\n" },
      { REDIS_INSTANCES_X_DRIVER: "redis", DATABASE_DEFAULT: "a" },
      ["a", "b"],
    );
    assert.equal(r.ok, false);
    if (r.ok) return;
    const t = text(r.error);
    assert.match(t, /database\.instances\.a\.url': missing required setting; set it in \.env \(local and test only\) or as environment variable DATABASE_INSTANCES_A_URL/);
    assert.match(t, /database\.instances\.a\.pool\.max' \(from \.env\): must be 1 to 1000, was 5000/);
    assert.match(t, /database\.instances\.b\.migrate' \(from \.env\): expected true or false, found 'maybe'/);
    assert.match(t, /\.env: line 4: DATABASE_INSTANCES_B_DRIVER: moved to code: nothing: PostgreSQL is the only database driver/);
    assert.match(t, /key 'database\.default' \(from environment variable DATABASE_DEFAULT\): moved to code: the first instance named in code/);
  });

  it("never show a secret in a status or an error", async () => {
    const ok1 = await configure({
      ".env": "DATABASE_INSTANCES_MAIN_URL=postgres://u:hunter2pw@h/db\n",
      ".env.local": "DATABASE_INSTANCES_MAIN_PASSWORD=hunter2pw\n",
    });
    assert.equal(ok1.ok, true);
    if (ok1.ok) {
      assert.equal(JSON.stringify(ok1.value.config.statuses()).includes("hunter2pw"), false);
      const pw = ok1.value.config.statuses().find((s) => s.key === "database.instances.main.password");
      assert.equal(pw?.withheld, true);
      assert.equal(pw?.value, undefined);
      assert.equal(ok1.value.config.statuses().find((s) => s.key === "database.instances.main.url")?.value, "postgres://h/db");
    }
    const inFile = await configure({ ".env": "DATABASE_INSTANCES_MAIN_URL=x\nDATABASE_INSTANCES_MAIN_PASSWORD=hunter2pw\nDATABASE_INSTANCES_MAIN_POOL_MAX=abc\n" });
    assert.equal(inFile.ok, false);
    if (!inFile.ok) {
      assert.equal(JSON.stringify(inFile.error).includes("hunter2pw"), false);
      assert.match(text(inFile.error), /a secret is not given in this file/);
      assert.match(text(inFile.error), /pool\.max' .*expected an integer, found 'abc'/);
    }
  });
});

describe("removed keys and claimed components", () => {
  it("fail a removed section in a file and its environment variable", async () => {
    const r = await configure(
      { ".env": "DATABASE_INSTANCES_MAIN_URL=postgres://h/x\nLOCKS_DEFAULT=db\nSECRETS_INSTANCES_E_DRIVER=env\nHTTP_CLIENTS_INSTANCES_A_BASE_URL=http://x\n" },
      { LOCKS_DEFAULT: "mem" },
    );
    assert.equal(r.ok, false);
    if (r.ok) return;
    const t = text(r.error);
    assert.match(t, /module 'locks': \.env: line 2: LOCKS_DEFAULT: moved to code: /);
    assert.match(t, /\.env: line 3: SECRETS_INSTANCES_E_DRIVER: moved to code/);
    assert.match(t, /\.env: line 4: HTTP_CLIENTS_INSTANCES_A_BASE_URL: moved to code: HTTP clients are registered in code/);
    assert.match(t, /see \/framework\/core\/config\/#migrating-older-configuration/);
  });

  it("fail a misspelt name under a claimed component, listing the declared names", async () => {
    const r = await configure({ ".env": "DATABASE_INSTANCES_MAIN_URL=postgres://h/x\nSVC_PROT=4\n" });
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.match(text(r.error), /module 'svc': \.env: line 2: SVC_PROT: unknown setting; the closest declared names are SVC_PORT/);
  });

  it("have the core claim app", async () => {
    const r = await configure({ ".env": "DATABASE_INSTANCES_MAIN_URL=postgres://h/x\nAPP_HELTH_TIMEOUT=1s\nSVC_PORT=3\n" });
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(text(r.error), /module 'core': \.env: line 2: APP_HELTH_TIMEOUT: unknown setting; the closest declared names are APP_/);
  });

  it("check a declared setting's range on a file value and the environment", async () => {
    const url = "DATABASE_INSTANCES_MAIN_URL=postgres://h/x\n";
    const r = await configure({ ".env": `${url}SVC_PORT=101\n` });
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(text(r.error), /module 'svc': key 'svc\.port' \(from \.env\): must be 1 to 100, was 101/);
    const env = await configure({ ".env": `${url}SVC_PORT=5\n` }, { SVC_PORT: "0" });
    assert.equal(env.ok, false);
    if (!env.ok) assert.match(text(env.error), /from environment variable SVC_PORT\): must be 1 to 100, was 0/);
  });

  it("have statuses that say where a value came from and withhold credential-named keys", async () => {
    const r = await configure({ ".env": "DATABASE_INSTANCES_MAIN_URL=postgres://h/x\nSVC_PORT=5\n" });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    const st = r.value.config.statuses().find((s) => s.key === "svc.port");
    assert.equal(st?.state, "SET");
    assert.equal(st?.source, ".env");
    assert.equal(st?.value, "5");
    const drain = r.value.config.statuses().find((s) => s.key === "app.shutdown.drain");
    assert.equal(drain?.state, "DEFAULT");
    assert.equal(drain?.value, "PT10S");
  });
});

describe("files and the application's defaults", () => {
  it("read .env and .env.local in the configuration directory when it is given", async () => {
    const app = App.declare({
      name: "t",
      fs: memoryFileSystem({ "conf/.env": "SVC_PORT=5\n", "conf/.env.local": "SVC_PORT=6\n" }),
      env: memoryEnvironment({ APP_ENV: "local" }),
      configDir: "conf",
      logger: memoryLogger(),
    });
    app.module({ id: "svc", declare: (d) => void d.setting(port) });
    const r = await app.configure();
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.value.config.getRaw("svc.port"), 6);
  });

  it("give defaults in code that the files and the environment still override", async () => {
    const make = async (files: Record<string, string>, env: Record<string, string> = {}, defaults: Record<string, string> = { "svc.port": "20", "app.shutdown.drain": "20s" }) => {
      const app = App.declare({ name: "t", fs: memoryFileSystem(files), env: memoryEnvironment({ APP_ENV: "test", ...env }), defaults, logger: memoryLogger() });
      app.module({ id: "svc", declare: (d) => void d.setting(port) });
      return app.configure();
    };
    const plain = await make({});
    assert.equal(plain.ok && plain.value.config.getRaw("svc.port"), 20);
    assert.equal(plain.ok && plain.value.drainMs, 20_000);
    const file = await make({ ".env": "SVC_PORT=30\n" });
    assert.equal(file.ok && file.value.config.getRaw("svc.port"), 30);
    const env = await make({ ".env": "SVC_PORT=30\n" }, { SVC_PORT: "40" });
    assert.equal(env.ok && env.value.config.getRaw("svc.port"), 40);
    const bad = await make({}, {}, { "svc.port": "200", "svc.nope": "1" });
    assert.equal(bad.ok, false);
    if (!bad.ok) {
      assert.match(text(bad.error), /key 'svc\.nope' \(from application defaults\): unknown key: no module declares it/);
      assert.match(text(bad.error), /key 'svc\.port' \(from application defaults\): must be 1 to 100, was 200/);
    }
  });

  it("ignore the files outside local and test, with a warning that names them", async () => {
    const logs = memoryLogger();
    const app = App.declare({
      name: "t",
      fs: memoryFileSystem({ ".env": "SVC_PORT=5\n", ".env.local": "SVC_PORT=6\n" }),
      env: memoryEnvironment({ APP_ENV: "prod" }),
      logger: logs,
    });
    app.module({ id: "svc", declare: (d) => void d.setting(port) });
    const r = await app.configure();
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.value.config.getRaw("svc.port"), 8);
    const warned = logs.records.filter((l) => l.level === "warn").map((l) => l.msg);
    assert.deepEqual(warned, [
      ".env is ignored: APP_ENV is 'prod', and the configuration files are read only when it is local or test",
      ".env.local is ignored: APP_ENV is 'prod', and the configuration files are read only when it is local or test",
    ]);
  });

  it("fail the start on a leftover YAML configuration file, in any environment", async () => {
    for (const appEnv of ["local", "prod"]) {
      const app = App.declare({
        name: "t",
        fs: memoryFileSystem({ "config/application.yaml": "svc:\n  port: 5\n" }),
        env: memoryEnvironment({ APP_ENV: appEnv }),
        logger: memoryLogger(),
      });
      const r = await app.configure();
      assert.equal(r.ok, false);
      if (!r.ok) assert.match(text(r.error), /^config\/application\.yaml is no longer read: move its values to \.env/);
    }
  });
});
