import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Background, HealthRegistry, LockKey, MemoryMetrics, err } from "@seroni/core";
import { runMigrations } from "@seroni/db";
import {
  LOCKS_MIGRATION_SET,
  LUA_LOCK_ACQUIRE,
  LUA_LOCK_REFRESH,
  LUA_LOCK_RELEASE,
  SQL_LOCK_ACQUIRE,
  SQL_LOCK_REFRESH,
  SQL_LOCK_RELEASE,
  LockStore,
  buildLockContractCases,
  databaseLockStore,
  lockGate,
  memoryLockStore,
  redisLockStore,
  type LockDriver,
} from "@seroni/locks";
import { createSqlClient } from "@seroni/runtime";
import {
  acquireTestPostgres,
  acquireTestRedis,
  createIsolatedDatabase,
  readConformanceText,
} from "@seroni/testing";

let pgHandle: Awaited<ReturnType<typeof acquireTestPostgres>>;
let redisHandle: Awaited<ReturnType<typeof acquireTestRedis>>;

before(async () => {
  [pgHandle, redisHandle] = await Promise.all([acquireTestPostgres(), acquireTestRedis()]);
});

after(() => {
  pgHandle?.release();
  redisHandle?.release();
});

describe("@seroni/locks shared SQL and Lua conformance", () => {
  it("matches conformance/sql/locks/*.sql byte for byte", () => {
    assert.equal(SQL_LOCK_ACQUIRE, readConformanceText("sql/locks/acquire.sql"));
    assert.equal(SQL_LOCK_REFRESH, readConformanceText("sql/locks/refresh.sql"));
    assert.equal(SQL_LOCK_RELEASE, readConformanceText("sql/locks/release.sql"));
  });

  it("matches conformance/lua/locks/*.lua byte for byte", () => {
    assert.equal(LUA_LOCK_ACQUIRE, readConformanceText("lua/locks/acquire.lua"));
    assert.equal(LUA_LOCK_REFRESH, readConformanceText("lua/locks/refresh.lua"));
    assert.equal(LUA_LOCK_RELEASE, readConformanceText("lua/locks/release.lua"));
  });
});

describe("@seroni/locks contract suite: memory driver", () => {
  const cases = buildLockContractCases({
    name: "memory",
    async createStore() {
      const mem = memoryLockStore();
      return {
        store: mem.store,
        async expireLease(key) {
          mem.expireNow(key.stored);
        },
        async advancePastLease(ms) {
          await new Promise((r) => setTimeout(r, ms + 20));
        },
        async cleanup() {},
      };
    },
  });
  for (const c of cases) {
    it(c.name, () => c.run());
  }
});

describe("@seroni/locks contract suite: database driver (PostgreSQL 18)", () => {
  const cases = buildLockContractCases({
    name: "database",
    async createStore() {
      const iso = await createIsolatedDatabase(pgHandle.baseUrl, createSqlClient);
      const mig = await runMigrations(iso.db, [LOCKS_MIGRATION_SET]);
      assert.equal(mig.ok, true);
      const store = databaseLockStore(iso.db);
      return {
        store,
        async expireLease(key) {
          await iso.db.execute(
            "UPDATE fw_lock SET expires_at = clock_timestamp() - interval '1 second' WHERE lock_key = $1",
            [key.stored],
          );
        },
        async advancePastLease(ms) {
          await new Promise((r) => setTimeout(r, ms + 30));
        },
        async cleanup() {
          await iso.drop();
        },
      };
    },
  });
  for (const c of cases) {
    it(c.name, () => c.run());
  }
});

describe("@seroni/locks contract suite: redis driver (RESP2 TCP)", () => {
  let prefixSeq = 0;
  const cases = buildLockContractCases({
    name: "redis",
    async createStore() {
      const redis = redisHandle.connect();
      const prefix = `fw:testlock:${Date.now()}:${++prefixSeq}:`;
      const store = redisLockStore(redis, { prefix });
      return {
        store,
        async expireLease(key) {
          await redis.del(`${prefix}${key.stored}`);
        },
        async advancePastLease(ms) {
          await new Promise((r) => setTimeout(r, ms + 30));
        },
        async cleanup() {
          await redis.close();
        },
      };
    },
  });
  for (const c of cases) {
    it(c.name, () => c.run());
  }
});

describe("@seroni/locks redis prefix", () => {
  it("refuses a blank prefix and one over 100 characters", async () => {
    const redis = redisHandle.connect();
    try {
      assert.throws(() => redisLockStore(redis, { prefix: " " }), RangeError);
      assert.throws(() => redisLockStore(redis, { prefix: "x".repeat(101) }), RangeError);
      redisLockStore(redis, { prefix: "x".repeat(100) });
    } finally {
      await redis.close();
    }
  });
});

describe("@seroni/locks lockGate with Background loop", () => {
  it("skips a gated loop when another replica holds the lock", async () => {
    const mem = memoryLockStore();
    const key = LockKey.service("leader-job");
    const held = await mem.store.tryAcquire(key, 5000);
    assert.equal(held.ok && held.value.kind, "acquired");

    const health = new HealthRegistry();
    const metrics = new MemoryMetrics();
    const bg = new Background({ health, metrics });
    let ran = 0;
    bg.loop(
      "leader-job",
      { intervalMs: 15, gate: lockGate(mem.store, key, 1000) },
      async () => {
        ran++;
      },
    );
    bg.startAll();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(ran, 0);

    // Release -> loop starts executing
    if (held.ok && held.value.kind === "acquired") {
      await mem.store.release(held.value.lease);
    }
    await new Promise((r) => setTimeout(r, 60));
    await bg.stopAll(1000);
    assert.ok(ran >= 1);
  });

  it("returns failed outcome instead of throwing when LockStore is unavailable", async () => {
    const failingDriver: LockDriver = {
      id: Symbol("failing-lock-driver"),
      async tryAcquire() {
        return err({ kind: "unavailable", message: "backend offline" });
      },
      async refresh() {
        return err({ kind: "unavailable", message: "backend offline" });
      },
      async release() {
        return err({ kind: "unavailable", message: "backend offline" });
      },
    };
    const store = new LockStore(failingDriver);
    const key = LockKey.service("outage-job");
    const gate = lockGate(store, key, 1000);

    // Direct gate call returns failed outcome rather than throwing
    const outcome = await gate.run(new AbortController().signal, async () => {});
    assert.deepEqual(outcome, {
      kind: "failed",
      reason: "LockStore unavailable: backend offline",
    });

    // Wired into Background loop: records failures and marks health DOWN after downAfterFailures
    const health = new HealthRegistry();
    const metrics = new MemoryMetrics();
    const bg = new Background({ health, metrics });
    let ran = 0;
    bg.loop(
      "outage-job",
      { intervalMs: 15, downAfterFailures: 2, critical: true, gate },
      async () => {
        ran++;
      },
    );
    bg.startAll();
    await new Promise((r) => setTimeout(r, 70));
    const report = await health.check();
    await bg.stopAll(1000);

    assert.equal(ran, 0);
    assert.equal(report.status, "DOWN");
    assert.equal(report.checks["background:outage-job"]?.status, "DOWN");
    assert.ok(report.checks["background:outage-job"]?.reason?.includes("GateFailed"));
  });
});
