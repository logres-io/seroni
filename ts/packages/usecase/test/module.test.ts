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
import { runMigrations } from "@seroni/db";
import { createSqlClient } from "@seroni/runtime";
import { acquireTestPostgres, createIsolatedDatabase } from "@seroni/testing";
import { OutboxModule, type OutboxDeclared } from "@seroni/usecase";

let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
before(async () => {
  pg = await acquireTestPostgres();
});
after(() => pg.release());

async function configure(
  withModule = true,
): Promise<{ ok: true; configured: Configured; mod: OutboxDeclared } | { ok: false; text: string }> {
  const app = App.declare({
    name: "outboxtest",
    fs: memoryFileSystem({}),
    env: memoryEnvironment({ APP_ENV: "test" }),
    logger: noopLogger(),
  });
  const mod = withModule ? app.module(OutboxModule) : (undefined as never);
  const res = await app.configure();
  return res.ok ? { ok: true, configured: res.value, mod } : { ok: false, text: formatStartupError(res.error) };
}

describe("OutboxModule", () => {
  it("contributes the outbox migration set and builds a worker whose loops are registered", async () => {
    const iso = await createIsolatedDatabase(pg.baseUrl, createSqlClient);
    try {
      const c = await configure();
      if (!c.ok) return assert.fail(c.text);
      assert.equal(c.configured.boot.migrationSets.some((s) => s.module === "outbox"), true);
      const mig = await runMigrations(iso.db, c.configured.boot.migrationSets, c.configured.boot.crypto);
      assert.equal(mig.ok, true);
      const res = c.mod.buildWorker(c.configured.boot, iso.db, { batchSize: 4, retentionMs: 0 });
      assert.equal(res.ok, true);
      if (!res.ok) return;
      const delivered: string[] = [];
      res.value.onAudit(async (_c, a) => {
        delivered.push(a.operation);
      });
      const n = await res.value.processBatch();
      assert.equal(n, 0);
      const health = await c.configured.boot.health.check();
      const names = Object.keys(health.checks);
      assert.equal(names.some((x) => x.includes("outbox-worker")), true, names.join(","));
      assert.equal(names.some((x) => x.includes("outbox-worker-prune")), false, "retention 0 registers no prune loop");
    } finally {
      await iso.drop();
    }
  });

  it("refuses wrong tuning, all at once", async () => {
    const iso = await createIsolatedDatabase(pg.baseUrl, createSqlClient);
    try {
      const c = await configure();
      if (!c.ok) return assert.fail(c.text);
      const res = c.mod.buildWorker(c.configured.boot, iso.db, {
        batchSize: 0,
        concurrency: 1.5,
        leaseMs: -1,
        retentionMs: -5,
        baseBackoffMs: 10_000,
        maxBackoffMs: 1000,
      });
      assert.equal(res.ok, false);
      if (!res.ok) {
        const t = formatStartupError(res.error);
        assert.match(t, /batchSize must be a whole number/);
        assert.match(t, /concurrency must be a whole number/);
        assert.match(t, /leaseMs must be positive/);
        assert.match(t, /retentionMs must be 0/);
        assert.match(t, /maxBackoffMs is shorter than baseBackoffMs/);
        assert.equal(res.error.problems.length, 5);
      }
    } finally {
      await iso.drop();
    }
  });
});
