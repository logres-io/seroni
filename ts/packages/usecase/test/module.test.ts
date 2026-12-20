import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { App, formatStartupError, memoryEnvironment, memoryFileSystem, noopLogger } from "@seroni/core";
import { OUTBOX_MIGRATION_SET, OutboxModule } from "@seroni/usecase";

describe("OutboxModule", () => {
  it("contributes the outbox migration set and nothing else", async () => {
    const app = App.declare({
      name: "outboxtest",
      fs: memoryFileSystem({}),
      env: memoryEnvironment({ APP_ENV: "test" }),
      logger: noopLogger(),
    });
    app.module(OutboxModule);
    const res = await app.configure();
    if (!res.ok) return assert.fail(formatStartupError(res.error));
    const sets = res.value.boot.migrationSets.filter((s) => s.module === "outbox");
    assert.equal(sets.length, 1);
    assert.deepEqual(
      sets[0]!.migrations.map((m) => m.version),
      OUTBOX_MIGRATION_SET.migrations.map((m) => m.version),
    );
    const health = await res.value.boot.health.check();
    assert.deepEqual(Object.keys(health.checks).filter((n) => n.includes("outbox")), [], "no outbox loop is registered");
  });
});
