import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
  App,
  formatStartupError,
  memoryEnvironment,
  memoryFileSystem,
  noopLogger,
  type Configured,
} from "@seroni/core";
import { DatabaseModule, type DatabaseDeclared, type SqlClientFactory } from "@seroni/db";
import { createSqlClient } from "@seroni/runtime";
import { acquireTestPostgres, createIsolatedDatabase } from "@seroni/testing";
import { OUTBOX_MIGRATION_SET } from "@seroni/usecase";

let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
before(async () => {
  pg = await acquireTestPostgres();
});
after(() => pg.release());

const never: SqlClientFactory = async () => {
  throw new Error("the factory must not be called");
};

async function configure(
  yaml: string,
  env: Record<string, string> = {},
): Promise<
  | { ok: true; configured: Configured; db: DatabaseDeclared }
  | { ok: false; text: string; problems: number }
> {
  const app = App.declare({
    name: "dbtest",
    fs: memoryFileSystem({ "config/application.yaml": yaml }),
    env: memoryEnvironment({ APP_ENV: "test", ...env }),
    logger: noopLogger(),
  });
  const db = app.module(DatabaseModule);
  app.module({
    id: "outbox",
    declare(d) {
      d.migrations(OUTBOX_MIGRATION_SET.migrations);
    },
  });
  const res = await app.configure();
  if (!res.ok) return { ok: false, text: formatStartupError(res.error), problems: res.error.problems.length };
  return { ok: true, configured: res.value, db };
}

/** `postgres://u:p@h:5432/d` of the test server as the jdbc form the other languages take. */
const jdbc = (url: string): string => `jdbc:postgresql://${url.replace(/^postgres(ql)?:\/\//, "")}`;

describe("DatabaseModule", () => {
  it("reads the defaults, takes the jdbc form, connects, runs a query, migrates the default instance, reports health, closes", async () => {
    const iso = await createIsolatedDatabase(pg.baseUrl, createSqlClient);
    try {
      const c = await configure(`database:\n  instances:\n    main:\n      url: ${jdbc(iso.url)}\n`);
      assert.equal(c.ok, true);
      if (!c.ok) return;
      const res = await c.db.build(c.configured.boot, createSqlClient);
      assert.equal(res.ok, true, JSON.stringify(res));
      if (!res.ok) return;
      const dbs = res.value;
      const q = await dbs.defaultDb().query("SELECT 41 + 1 AS answer");
      assert.equal(q.ok, true);
      if (q.ok) assert.equal(Number(q.value.rows[0]?.["answer"]), 42);
      const t = await dbs.defaultDb().query("SELECT to_regclass('outbox_messages') IS NOT NULL AS present");
      assert.equal(t.ok && t.value.rows[0]?.["present"], true);
      const health = await c.configured.boot.health.check();
      assert.equal(health.checks["database:main"]?.status, "UP");
      assert.equal(dbs.shouldMigrateDefault(), true);
      assert.equal(c.configured.shutdownHooks.some((h) => h.name === "databases"), true);
      for (const h of c.configured.shutdownHooks) await h.fn();
    } finally {
      await iso.drop();
    }
  });

  it("reads a full YAML (username, password, pool, two instances, a named default); migrate false skips the migration", async () => {
    const a = await createIsolatedDatabase(pg.baseUrl, createSqlClient);
    const b = await createIsolatedDatabase(pg.baseUrl, createSqlClient);
    try {
      const u = new URL(a.url);
      const user = decodeURIComponent(u.username);
      const pass = decodeURIComponent(u.password);
      const bare = (x: string): string => {
        const y = new URL(x);
        y.username = "";
        y.password = "";
        return y.toString();
      };
      const yaml = [
        "database:",
        "  default: second",
        "  instances:",
        "    first:",
        `      url: ${bare(a.url)}`,
        `      username: ${user}`,
        `      password: "${pass}"`,
        "      pool: { max: 4, min-idle: 0, connect-timeout: 3s }",
        "    second:",
        `      url: ${jdbc(b.url)}`,
        "      migrate: false",
        "",
      ].join("\n");
      const c = await configure(yaml);
      assert.equal(c.ok, true);
      if (!c.ok) return;
      const res = await c.db.build(c.configured.boot, createSqlClient);
      assert.equal(res.ok, true, JSON.stringify(res));
      if (!res.ok) return;
      assert.equal(res.value.defaultDb().name, "second");
      assert.equal(res.value.get("first")?.name, "first");
      const present = await res.value.defaultDb().query("SELECT to_regclass('outbox_messages') IS NOT NULL AS present");
      assert.equal(present.ok && present.value.rows[0]?.["present"], false);
      const first = await res.value.get("first")!.query("SELECT 1 AS one");
      assert.equal(first.ok, true);
      for (const h of c.configured.shutdownHooks) await h.fn();
    } finally {
      await a.drop();
      await b.drop();
    }
  });

  it("lets the environment override the file", async () => {
    const iso = await createIsolatedDatabase(pg.baseUrl, createSqlClient);
    try {
      const c = await configure("database:\n  instances:\n    main:\n      url: postgres://nobody@127.0.0.1:1/none\n", {
        DATABASE_INSTANCES_MAIN_URL: iso.url,
        DATABASE_INSTANCES_MAIN_MIGRATE: "false",
      });
      assert.equal(c.ok, true);
      if (!c.ok) return;
      const res = await c.db.connect(c.configured.boot, createSqlClient);
      assert.equal(res.ok, true, JSON.stringify(res));
      if (res.ok) {
        assert.equal(res.value.shouldMigrateDefault(), false);
        await res.value.close();
      }
    } finally {
      await iso.drop();
    }
  });

  it("refuses every wrong value at once, before any connection opens", async () => {
    const c = await configure(
      [
        "database:",
        "  instances:",
        "    a: { url: 'mysql://h/db' }",
        "    b: { url: 'postgres://h/db', pool: { max: 0 } }",
        "    c: { url: 'postgres://h/db', pool: { max: 5, min-idle: 6 } }",
        "    d: { url: 'postgres://h/db', pool: { connect-timeout: 100ms } }",
        "    e: { url: 'postgres://h/db', pool: { connect-timeout: 6m } }",
        "    f: { url: 'postgres://h/db', pool: { max: 1001 } }",
        "",
      ].join("\n"),
      { DATABASE_DEFAULT: "a" },
    );
    // range checks of max and connect-timeout fail at configure; the rest at connect
    assert.equal(c.ok, false);
    if (c.ok) return;
    assert.match(c.text, /database\.instances\.b\.pool\.max' .*must be 1 to 1000, was 0/);
    assert.match(c.text, /database\.instances\.d\.pool\.connect-timeout' .*must be 250ms to 5m, was 100ms/);
    assert.match(c.text, /database\.instances\.e\.pool\.connect-timeout' .*must be 250ms to 5m, was 6m/);
    assert.match(c.text, /database\.instances\.f\.pool\.max' .*must be 1 to 1000, was 1001/);
    assert.equal(c.problems >= 4, true);

    const c2 = await configure(
      [
        "database:",
        "  default: a",
        "  instances:",
        "    a: { url: 'mysql://h/db' }",
        "    c: { url: 'postgres://h/db', pool: { max: 5, min-idle: 6 } }",
        "    g: { url: 'not a url' }",
        "",
      ].join("\n"),
    );
    assert.equal(c2.ok, true);
    if (!c2.ok) return;
    const res = await c2.db.connect(c2.configured.boot, never);
    assert.equal(res.ok, false);
    if (res.ok) return;
    const text = formatStartupError(res.error);
    assert.match(text, /database\.instances\.a\.url': url must be jdbc:postgresql/);
    assert.match(text, /database\.instances\.c\.pool\.min-idle': must be 0 to pool\.max \(5\), was 6/);
    assert.match(text, /database\.instances\.g\.url': url must be jdbc:postgresql/);
    assert.equal(res.error.problems.length, 3);
    assert.equal(text.includes("not a url"), false);
  });

  it("refuses an unknown key, a leftover driver, a missing url and a missing default among several", async () => {
    const c = await configure(
      [
        "database:",
        "  instances:",
        "    a: { url: 'postgres://h/db', driver: postgresql, poolsize: 3 }",
        "    b: { username: u }",
        "",
      ].join("\n"),
    );
    assert.equal(c.ok, false);
    if (c.ok) return;
    assert.match(c.text, /database\.instances\.a\.driver'.*moved to code: nothing: PostgreSQL is the only database driver/);
    assert.match(c.text, /database\.instances\.a\.poolsize'.*unknown key for database instance 'a'/);
    assert.match(c.text, /database\.instances\.b\.url': missing required key/);
    assert.match(c.text, /database\.default': missing; several instances are configured/);
  });

  it("says which instance cannot be reached and never prints the password", async () => {
    const c = await configure(
      "database:\n  instances:\n    main:\n      url: postgres://app:hunter2pw@127.0.0.1:1/none\n      password: hunter2pw\n      pool: { connect-timeout: 1s }\n",
    );
    assert.equal(c.ok, true);
    if (!c.ok) return;
    const res = await c.db.build(c.configured.boot, createSqlClient);
    assert.equal(res.ok, false);
    if (res.ok) return;
    const text = formatStartupError(res.error);
    assert.match(text, /cannot connect to database instance 'main'/);
    assert.equal(text.includes("hunter2pw"), false);
    const st = JSON.stringify(c.configured.config.statuses());
    assert.equal(st.includes("hunter2pw"), false);
  });

  it("fails with no instance configured", async () => {
    const c = await configure("app:\n  shutdown:\n    drain: 1s\n");
    assert.equal(c.ok, true);
    if (!c.ok) return;
    const res = await c.db.connect(c.configured.boot, never);
    assert.equal(res.ok, false);
    if (!res.ok) assert.match(formatStartupError(res.error), /database\.instances': no instance is configured/);
  });
});
