import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  App,
  formatStartupError,
  memoryEnvironment,
  memoryFileSystem,
  noopLogger,
  type Configured,
} from "@seroni/core";
import { RateLimitModule, type RateLimitDeclared } from "@seroni/ratelimit";

async function configure(
  yaml = "",
): Promise<{ ok: true; configured: Configured; mod: RateLimitDeclared } | { ok: false; text: string }> {
  const app = App.declare({
    name: "rltest",
    fs: memoryFileSystem({ "config/application.yaml": yaml }),
    env: memoryEnvironment({ APP_ENV: "test" }),
    logger: noopLogger(),
  });
  const mod = app.module(RateLimitModule);
  const res = await app.configure();
  return res.ok ? { ok: true, configured: res.value, mod } : { ok: false, text: formatStartupError(res.error) };
}

describe("RateLimitModule", () => {
  it("builds memory limiters that really limit", async () => {
    const c = await configure();
    if (!c.ok) return assert.fail(c.text);
    const res = await c.mod.build(c.configured.boot, [{ name: "login", limit: 2, periodMs: 60_000 }]);
    assert.equal(res.ok, true);
    if (!res.ok) return;
    const l = res.value[0]!;
    const d = [];
    for (let i = 0; i < 3; i++) {
      const r = await l.acquire("ip");
      d.push(r.ok && r.value.allowed);
    }
    assert.deepEqual(d, [true, true, false]);
  });

  it("builds a Redis limiter on the shared server under a random prefix", async () => {
    const url = process.env["FW_TEST_REDIS_URL"];
    assert.ok(url, "FW_TEST_REDIS_URL must name the test Redis");
    const { createRedisClient } = await import("@seroni/redis");
    const redis = createRedisClient({ url });
    try {
      const c = await configure();
      if (!c.ok) return assert.fail(c.text);
      const prefix = `seroni-rl-${crypto.randomUUID()}`;
      const res = await c.mod.build(c.configured.boot, [
        { name: "api", limit: 1, periodMs: 60_000, store: { redis, prefix } },
      ]);
      assert.equal(res.ok, true, res.ok ? "" : formatStartupError(res.error));
      if (!res.ok) return;
      const a = await res.value[0]!.acquire("k");
      const b = await res.value[0]!.acquire("k");
      assert.equal(a.ok && a.value.allowed, true);
      assert.equal(b.ok && b.value.allowed, false);
    } finally {
      await redis.close();
    }
  });

  it("refuses a bad name, a duplicate, a bad limit and a bad period, together", async () => {
    const c = await configure();
    if (!c.ok) return assert.fail(c.text);
    const res = await c.mod.build(c.configured.boot, [
      { name: "Bad Name", limit: 1, periodMs: 1000 },
      { name: "a", limit: 1, periodMs: 1000 },
      { name: "a", limit: 1, periodMs: 1000 },
      { name: "b", limit: 0, periodMs: 1000 },
      { name: "c", limit: 5, periodMs: 0 },
    ]);
    assert.equal(res.ok, false);
    if (!res.ok) {
      const t = formatStartupError(res.error);
      assert.match(t, /limiter name 'Bad Name' must match/);
      assert.match(t, /limiter 'a': the name is used twice/);
      assert.match(t, /limiter 'b': limit must be between/);
      assert.match(t, /limiter 'c': periodNanos must be between 1ms and 1 day/);
      assert.equal(res.error.problems.length, 4);
    }
  });

  it("a leftover rate-limits: section fails start-up as moved to code", async () => {
    const c = await configure("rate-limits:\n  instances:\n    x:\n      limit: 5\n");
    assert.equal(c.ok, false);
    if (!c.ok) assert.match(c.text, /rate-limits\.instances\.x\.limit' .*moved to code/);
  });
});
