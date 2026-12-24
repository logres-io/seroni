import assert from "node:assert/strict";
import net from "node:net";
import { after, before, describe, it } from "node:test";
import { App, MemoryMetrics, memoryEnvironment, memoryFileSystem, noopLogger } from "@seroni/core";
import { DatabaseModule, type Databases, type SqlClient, type SqlClientOptions } from "@seroni/db";
import { RUNTIME_NAME, createSqlClient } from "@seroni/runtime";
import { acquireTestPostgres } from "@seroni/testing";

let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
before(async () => {
  pg = await acquireTestPostgres();
});
after(() => pg?.release());

async function withClient(opts: Partial<SqlClientOptions>, run: (client: SqlClient) => Promise<void>): Promise<void> {
  const client = await createSqlClient({ url: pg.baseUrl, ...opts });
  try {
    await run(client);
  } finally {
    await client.close();
  }
}

async function pidOf(executor: Pick<SqlClient, "query">): Promise<number> {
  const res = await executor.query("SELECT pg_backend_pid() AS pid");
  assert.ok(res.ok, JSON.stringify(res));
  return Number(res.value.rows[0]!["pid"]);
}

/** Ends a connection as a failover or an administrator does, and waits until the client has seen it. */
async function terminate(pid: number): Promise<void> {
  await withClient({ maxConnections: 1 }, async (admin) => {
    assert.ok((await admin.query("SELECT pg_terminate_backend($1::int)", [pid])).ok);
  });
  await new Promise((r) => setTimeout(r, 100));
}

describe(`database pool (${RUNTIME_NAME})`, () => {
  it("gives each statement a connection of its own: a quick one does not wait for a slow one", async () => {
    await withClient({ maxConnections: 2 }, async (client) => {
      const done: string[] = [];
      const slow = client.query("SELECT pg_sleep(0.4)").then(() => done.push("slow"));
      const quick = Array.from({ length: 6 }, () =>
        client.query("SELECT pg_sleep(0.01)").then(() => done.push("quick")),
      );
      assert.deepEqual(client.stats(), { total: 2, active: 2, idle: 0, waiting: 5, max: 2 });
      await Promise.all([slow, ...quick]);
      assert.equal(done[6], "slow");
      assert.deepEqual(client.stats(), { total: 2, active: 0, idle: 2, waiting: 0, max: 2 });
    });
  });

  it("fails a caller that waited connectTimeoutMs, and gives the place to the next one", async () => {
    await withClient({ maxConnections: 1, connectTimeoutMs: 100 }, async (client) => {
      const tx = await client.begin();
      assert.ok(tx.ok);
      const refused = await client.query("SELECT 1");
      assert.deepEqual(refused, {
        ok: false,
        error: {
          kind: "connection",
          message: "no database connection was free within 100ms (pool.connect-timeout; pool.max is 1)",
        },
      });
      const next = client.query("SELECT 1 AS one");
      assert.ok((await tx.value.rollback()).ok);
      assert.ok((await next).ok);
    });
  });

  it("survives the end of a connection inside a transaction", async () => {
    await withClient({ maxConnections: 1 }, async (client) => {
      const tx = await client.begin();
      assert.ok(tx.ok);
      const pid = await pidOf(tx.value);
      await terminate(pid);
      // The connection is gone, so its place is free although nobody finished the transaction.
      assert.equal(client.stats().active, 0);
      const statement = await tx.value.query("SELECT 1");
      assert.equal(!statement.ok && statement.error.kind, "connection");
      const commit = await tx.value.commit();
      assert.equal(!commit.ok && commit.error.kind, "connection");
      assert.notEqual(await pidOf(client), pid);
      const again = await client.begin();
      assert.ok(again.ok);
      assert.ok((await again.value.commit()).ok);
    });
  });

  it("does not report a commit that PostgreSQL turned into a rollback as done", async () => {
    await withClient({ maxConnections: 1 }, async (client) => {
      const tx = await client.begin();
      assert.ok(tx.ok);
      assert.equal((await tx.value.query("SELECT 1/0")).ok, false);
      assert.deepEqual(await tx.value.commit(), {
        ok: false,
        error: { kind: "other", message: "commit unexpectedly resulted in rollback" },
      });
      assert.ok((await client.query("SELECT 1")).ok);
    });
  });

  it("fails waiting callers when the pool is closed", async () => {
    const client = await createSqlClient({ url: pg.baseUrl, maxConnections: 1 });
    const running = client.query("SELECT pg_sleep(0.1)");
    const waiting = client.query("SELECT 1");
    await client.close();
    assert.ok((await running).ok);
    for (const res of [await waiting, await client.query("SELECT 1")]) {
      assert.deepEqual(res, { ok: false, error: { kind: "connection", message: "the database pool is closed" } });
    }
  });

  it("keeps minIdle connections open, again after they were ended", async () => {
    const name = `fw-pool-${crypto.randomUUID()}`;
    const url = new URL(pg.baseUrl);
    url.searchParams.set("application_name", name);
    await withClient({ maxConnections: 1 }, async (admin) => {
      const pids = async (): Promise<number[]> => {
        const res = await admin.query("SELECT pid FROM pg_stat_activity WHERE application_name = $1", [name]);
        assert.ok(res.ok);
        return res.value.rows.map((r) => Number(r["pid"]));
      };
      await withClient({ url: url.toString(), maxConnections: 5, minIdle: 3 }, async (client) => {
        assert.ok((await client.query("SELECT 1")).ok);
        await new Promise((r) => setTimeout(r, 200));
        const first = await pids();
        assert.equal(first.length, 3);
        assert.equal(client.stats().idle, 3);
        for (const pid of first) await terminate(pid);
        assert.ok((await client.query("SELECT 1")).ok);
        await new Promise((r) => setTimeout(r, 200));
        assert.equal((await pids()).length, 3);
      });
    });
  });
});

describe(`fw_db_pool_wait_duration_seconds (${RUNTIME_NAME})`, () => {
  async function connect(dotenv: string): Promise<{ dbs: Databases; metrics: MemoryMetrics }> {
    const app = App.declare({
      name: "pooltest",
      fs: memoryFileSystem({ ".env": dotenv }),
      env: memoryEnvironment({ APP_ENV: "test" }),
      logger: noopLogger(),
    });
    const db = app.module(DatabaseModule);
    const configured = await app.configure();
    assert.ok(configured.ok, JSON.stringify(configured));
    const dbs = await db.connect(configured.value.boot, createSqlClient);
    assert.ok(dbs.ok, JSON.stringify(dbs));
    const { metrics } = configured.value.boot;
    assert.ok(metrics instanceof MemoryMetrics);
    return { dbs: dbs.value, metrics };
  }

  function waits(metrics: MemoryMetrics): { count: number; sum: number } {
    const family = metrics.snapshot().families.find((f) => f.name === "fw_db_pool_wait_duration_seconds");
    assert.ok(family);
    assert.equal(family.help, "Time a caller waited for a connection from the pool.");
    assert.equal(family.series.length, 1);
    const series = family.series[0]!;
    assert.deepEqual(series.labels, { database: "main" });
    assert.ok(series.kind === "histogram");
    return { count: series.count, sum: series.sum };
  }

  it("times each statement's and each transaction's wait, a refused one included", async () => {
    const { dbs, metrics } = await connect(
      `DATABASE_INSTANCES_MAIN_URL=${pg.baseUrl}\nDATABASE_INSTANCES_MAIN_POOL_MAX=1\nDATABASE_INSTANCES_MAIN_POOL_MIN_IDLE=0\nDATABASE_INSTANCES_MAIN_POOL_CONNECT_TIMEOUT=250ms\n`,
    );
    const db = dbs.defaultDb();
    const start = waits(metrics);
    assert.ok((await db.query("SELECT 1")).ok);
    const free = waits(metrics);
    assert.equal(free.count, start.count + 1);

    const tx = await db._client.begin();
    assert.ok(tx.ok);
    const held = waits(metrics);
    assert.equal(held.count, free.count + 1);
    assert.equal((await db.query("SELECT 1")).ok, false);
    const refused = waits(metrics);
    assert.equal(refused.count, held.count + 1);
    assert.ok(refused.sum - held.sum >= 0.2, `${refused.sum - held.sum}`);
    assert.ok((await tx.value.commit()).ok);
    await dbs.close();
  });

  it("counts the time a transaction waits for a new connection to open", async () => {
    const target = new URL(pg.baseUrl);
    const real = { port: Number(target.port), host: target.hostname };
    const proxy = net.createServer((near) => {
      near.on("error", () => {});
      setTimeout(() => {
        const far = net.connect(real);
        far.on("error", () => {});
        near.pipe(far).pipe(near);
      }, 150);
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const at = proxy.address();
    assert.ok(at && typeof at === "object");
    target.hostname = "127.0.0.1";
    target.port = String(at.port);
    const { dbs, metrics } = await connect(
      `DATABASE_INSTANCES_MAIN_URL=${target.toString()}\nDATABASE_INSTANCES_MAIN_POOL_MAX=2\nDATABASE_INSTANCES_MAIN_POOL_MIN_IDLE=0\n`,
    );
    const first = await dbs.defaultDb()._client.begin();
    const before = waits(metrics).sum;
    const second = await dbs.defaultDb()._client.begin();
    assert.ok(first.ok && second.ok);
    assert.ok(waits(metrics).sum - before >= 0.14);
    await first.value.rollback();
    await second.value.rollback();
    await dbs.close();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  });
});
