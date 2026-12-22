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
import { databaseModule, DatabaseModule, type DatabaseDeclared, type SqlClientFactory } from "@seroni/db";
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

/** `dotenv` is `.env.local`, where the password is allowed; `instances` names them in code (`main` when absent). */
async function configure(
  dotenv: string,
  env: Record<string, string> = {},
  instances?: readonly string[],
): Promise<
  | { ok: true; configured: Configured; db: DatabaseDeclared }
  | { ok: false; text: string; problems: number }
> {
  const app = App.declare({
    name: "dbtest",
    fs: memoryFileSystem({ ".env.local": dotenv }),
    env: memoryEnvironment({ APP_ENV: "test", ...env }),
    logger: noopLogger(),
  });
  const db = app.module(instances === undefined ? DatabaseModule : databaseModule({ instances }));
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
      const c = await configure(`DATABASE_INSTANCES_MAIN_URL=${jdbc(iso.url)}\n`);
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

  it("reads a full file (username, password, pool, two instances, the first named in code the default); migrate false skips the migration", async () => {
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
      const dotenv = [
        `DATABASE_INSTANCES_FIRST_URL=${bare(a.url)}`,
        `DATABASE_INSTANCES_FIRST_USERNAME=${user}`,
        `DATABASE_INSTANCES_FIRST_PASSWORD="${pass.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`,
        "DATABASE_INSTANCES_FIRST_POOL_MAX=4",
        "DATABASE_INSTANCES_FIRST_POOL_MIN_IDLE=0",
        "DATABASE_INSTANCES_FIRST_POOL_CONNECT_TIMEOUT=3s",
        `DATABASE_INSTANCES_SECOND_URL=${jdbc(b.url)}`,
        "DATABASE_INSTANCES_SECOND_MIGRATE=false",
        "",
      ].join("\n");
      const c = await configure(dotenv, {}, ["second", "first"]);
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

  it("lets the environment override the files", async () => {
    const iso = await createIsolatedDatabase(pg.baseUrl, createSqlClient);
    try {
      const c = await configure("DATABASE_INSTANCES_MAIN_URL=postgres://nobody@127.0.0.1:1/none\n", {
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
        "DATABASE_INSTANCES_A_URL=mysql://h/db",
        "DATABASE_INSTANCES_B_URL=postgres://h/db",
        "DATABASE_INSTANCES_B_POOL_MAX=0",
        "DATABASE_INSTANCES_C_URL=postgres://h/db",
        "DATABASE_INSTANCES_C_POOL_MAX=5",
        "DATABASE_INSTANCES_C_POOL_MIN_IDLE=6",
        "DATABASE_INSTANCES_D_URL=postgres://h/db",
        "DATABASE_INSTANCES_D_POOL_CONNECT_TIMEOUT=100ms",
        "DATABASE_INSTANCES_E_URL=postgres://h/db",
        "DATABASE_INSTANCES_E_POOL_CONNECT_TIMEOUT=6m",
        "DATABASE_INSTANCES_F_URL=postgres://h/db",
        "DATABASE_INSTANCES_F_POOL_MAX=1001",
        "",
      ].join("\n"),
      {},
      ["a", "b", "c", "d", "e", "f"],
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
        "DATABASE_INSTANCES_A_URL=mysql://h/db",
        "DATABASE_INSTANCES_C_URL=postgres://h/db",
        "DATABASE_INSTANCES_C_POOL_MAX=5",
        "DATABASE_INSTANCES_C_POOL_MIN_IDLE=6",
        "DATABASE_INSTANCES_G_URL=not a url",
        "",
      ].join("\n"),
      {},
      ["a", "c", "g"],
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

  it("refuses an unknown name, a leftover driver, a missing url and the removed default", async () => {
    const c = await configure(
      [
        "DATABASE_INSTANCES_A_URL=postgres://h/db",
        "DATABASE_INSTANCES_A_DRIVER=postgresql",
        "DATABASE_INSTANCES_A_POOLSIZE=3",
        "DATABASE_INSTANCES_B_USERNAME=u",
        "",
      ].join("\n"),
      { DATABASE_DEFAULT: "a" },
      ["a", "b"],
    );
    assert.equal(c.ok, false);
    if (c.ok) return;
    assert.match(c.text, /DATABASE_INSTANCES_A_DRIVER: moved to code: nothing: PostgreSQL is the only database driver/);
    assert.match(c.text, /DATABASE_INSTANCES_A_POOLSIZE: unknown setting; the closest declared names are DATABASE_INSTANCES_A_/);
    assert.match(c.text, /database\.instances\.b\.url': missing required setting/);
    assert.match(c.text, /database\.default' \(from environment variable DATABASE_DEFAULT\): moved to code: the first instance named in code/);
  });

  it("declares main when no instance is named, so its url is required", async () => {
    const c = await configure("");
    assert.equal(c.ok, false);
    if (!c.ok) assert.match(c.text, /database\.instances\.main\.url': missing required setting; set it in \.env \(local and test only\) or as environment variable DATABASE_INSTANCES_MAIN_URL/);
  });

  it("refuses an instance name that is not a configuration key segment, and one named twice", async () => {
    const c = await configure("DATABASE_INSTANCES_A_URL=postgres://h/db\n", {}, ["Main", "a", "a"]);
    assert.equal(c.ok, true);
    if (!c.ok) return;
    const res = await c.db.connect(c.configured.boot, never);
    assert.equal(res.ok, false);
    if (res.ok) return;
    const t = formatStartupError(res.error);
    assert.match(t, /database\.instances\.Main': an instance name is lower-case letters/);
    assert.match(t, /database\.instances\.a': named twice/);
  });

  it("says which instance cannot be reached and never prints the password", async () => {
    const c = await configure(
      "DATABASE_INSTANCES_MAIN_URL=postgres://app:hunter2pw@127.0.0.1:1/none\nDATABASE_INSTANCES_MAIN_PASSWORD=hunter2pw\nDATABASE_INSTANCES_MAIN_POOL_CONNECT_TIMEOUT=1s\n",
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

  it("fails with no instance declared", async () => {
    const c = await configure("", {}, []);
    assert.equal(c.ok, true);
    if (!c.ok) return;
    const res = await c.db.connect(c.configured.boot, never);
    assert.equal(res.ok, false);
    if (!res.ok) assert.match(formatStartupError(res.error), /database\.instances': no instance is declared/);
  });
});
