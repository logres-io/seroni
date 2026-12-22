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
import { redisModule, RedisModule, type RedisDeclared } from "../src/index.ts";

const REDIS_URL = process.env["FW_TEST_REDIS_URL"] ?? "";

/** `dotenv` is `.env.local`, where the password is allowed; `instances` names them in code (`main` when absent). */
async function configure(
  dotenv: string,
  env: Record<string, string> = {},
  instances?: readonly string[],
): Promise<{ ok: true; configured: Configured; redis: RedisDeclared } | { ok: false; text: string; problems: number }> {
  const app = App.declare({
    name: "redistest",
    fs: memoryFileSystem({ ".env.local": dotenv }),
    env: memoryEnvironment({ APP_ENV: "test", ...env }),
    logger: noopLogger(),
  });
  const redis = app.module(instances === undefined ? RedisModule : redisModule({ instances }));
  const res = await app.configure();
  if (!res.ok) return { ok: false, text: formatStartupError(res.error), problems: res.error.problems.length };
  return { ok: true, configured: res.value, redis };
}

describe("RedisModule", () => {
  it("reads defaults, connects, runs commands under a random prefix, reports health, closes", async () => {
    assert.notEqual(REDIS_URL, "", "FW_TEST_REDIS_URL must name the test Redis");
    const c = await configure(`REDIS_INSTANCES_CACHE_URL=${REDIS_URL}\n`, {}, ["cache"]);
    assert.equal(c.ok, true);
    if (!c.ok) return;
    const conns = await c.redis.connect(c.configured.boot);
    assert.equal(conns.ok, true, JSON.stringify(conns));
    if (!conns.ok) return;
    const r = conns.value.defaultInstance();
    const key = `seroni-mod-${crypto.randomUUID()}:k`;
    const set = await r.set(key, "v1");
    assert.equal(set.ok, true);
    const got = await r.get(key);
    assert.equal(got.ok && got.value, "v1");
    await r.del(key);
    const health = await c.configured.boot.health.check();
    assert.equal(health.checks["redis:cache"]?.status, "UP");
    for (const h of c.configured.shutdownHooks) await h.fn();
  });

  it("takes the full file: password, timeout, pool, two instances, the first named in code the default, env over the file", async () => {
    assert.notEqual(REDIS_URL, "");
    const c = await configure(
      [
        "REDIS_INSTANCES_A_URL=redis://127.0.0.1:1",
        "REDIS_INSTANCES_A_TIMEOUT=250ms",
        "REDIS_INSTANCES_A_POOL_MAX=2",
        "REDIS_INSTANCES_B_URL=redis://127.0.0.1:1",
        'REDIS_INSTANCES_B_PASSWORD="pw-not-needed"',
        "",
      ].join("\n"),
      { REDIS_INSTANCES_A_URL: REDIS_URL, REDIS_INSTANCES_B_URL: REDIS_URL },
      ["b", "a"],
    );
    assert.equal(c.ok, true);
    if (!c.ok) return;
    assert.deepEqual(c.redis.names, ["b", "a"]);
    const st = c.configured.config.statuses();
    assert.equal(st.find((s) => s.key === "redis.instances.a.url")?.source, "environment variable REDIS_INSTANCES_A_URL");
    assert.equal(st.find((s) => s.key === "redis.instances.a.pool.max")?.value, "2");
    assert.equal(JSON.stringify(st).includes("pw-not-needed"), false);
    // the server has no password set; a password sent to it is refused, and the message never shows it
    const conns = await c.redis.connect(c.configured.boot);
    if (!conns.ok) assert.equal(formatStartupError(conns.error).includes("pw-not-needed"), false);
    else {
      assert.equal(conns.value.defaultInstance(), conns.value.get("b"));
      await conns.value.close();
    }
  });

  it("applies pool.max: commands sent at the same time share that many connections", async () => {
    const c = await configure(`REDIS_INSTANCES_MAIN_URL=${REDIS_URL}\nREDIS_INSTANCES_MAIN_POOL_MAX=2\n`);
    assert.ok(c.ok);
    const conns = await c.redis.connect(c.configured.boot);
    assert.ok(conns.ok);
    const redis = conns.value.defaultInstance();
    const ids = await Promise.all(Array.from({ length: 6 }, () => redis.command("CLIENT", "ID")));
    assert.equal(new Set(ids.map((r) => (r.ok ? r.value : r.error.message))).size, 2);
    await conns.value.close();
  });

  it("times each command by instance and name, and counts the failures but not a missing key", async () => {
    const c = await configure(`REDIS_INSTANCES_MAIN_URL=${REDIS_URL}\n`);
    assert.ok(c.ok);
    const conns = await c.redis.connect(c.configured.boot);
    assert.ok(conns.ok);
    const redis = conns.value.defaultInstance();
    const key = `seroni-mod-${crypto.randomUUID()}:k`;
    assert.deepEqual(await redis.get(key), { ok: true, value: null });
    assert.ok((await redis.command("set", key, "text")).ok);
    assert.ok(!(await redis.command("INCR", key)).ok);
    await redis.del(key);
    await conns.value.close();
    assert.ok(!(await redis.get(key)).ok);

    const { families } = c.configured.boot.metrics.snapshot();
    const of = (name: string) => families.find((f) => f.name === name)?.series ?? [];
    const series = (name: string) =>
      of(name)
        .map((s) => [s.labels["instance"], s.labels["command"], s.kind === "histogram" ? s.count : s.value])
        .sort();
    assert.deepEqual(series("fw_redis_command_duration_seconds"), [
      ["main", "DEL", 1],
      ["main", "GET", 2],
      ["main", "INCR", 1],
      ["main", "PING", 1],
      ["main", "SET", 1],
    ]);
    assert.deepEqual(series("fw_redis_command_errors_total"), [
      ["main", "GET", 1],
      ["main", "INCR", 1],
    ]);
    const ping = of("fw_redis_command_duration_seconds").find((s) => s.labels["command"] === "PING");
    assert.ok(ping?.kind === "histogram");
    assert.deepEqual(
      ping.buckets.map((b) => b.le),
      [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    );
    assert.ok(!JSON.stringify(families).includes(key));
  });

  it("refuses each wrong value and reports them together", async () => {
    const c = await configure(
      [
        "REDIS_INSTANCES_A_URL=http://h",
        "REDIS_INSTANCES_B_URL=redis://h/notanumber",
        "REDIS_INSTANCES_C_URL=redis://h",
        "REDIS_INSTANCES_C_TIMEOUT=0s",
        "REDIS_INSTANCES_D_URL=redis://h",
        "REDIS_INSTANCES_D_TIMEOUT=6m",
        "REDIS_INSTANCES_E_URL=redis://h",
        "REDIS_INSTANCES_E_POOL_MAX=0",
        "REDIS_INSTANCES_F_URL=redis://h",
        "REDIS_INSTANCES_F_POOL_MAX=1001",
        "",
      ].join("\n"),
      {},
      ["a", "b", "c", "d", "e", "f"],
    );
    assert.equal(c.ok, false);
    if (c.ok) return;
    assert.match(c.text, /redis\.instances\.c\.timeout' .*must be 1ns to 5m, was 0/);
    assert.match(c.text, /redis\.instances\.d\.timeout' .*must be 1ns to 5m/);
    assert.match(c.text, /redis\.instances\.e\.pool\.max' .*must be 1 to 1000, was 0/);
    assert.match(c.text, /redis\.instances\.f\.pool\.max' .*must be 1 to 1000, was 1001/);
    assert.equal(c.problems >= 4, true);

    const c2 = await configure(
      "REDIS_INSTANCES_A_URL=http://h:secretpw@h\nREDIS_INSTANCES_B_URL=redis://h/notanumber\nREDIS_INSTANCES_G_URL=nonsense\n",
      {},
      ["a", "b", "g"],
    );
    assert.equal(c2.ok, true);
    if (!c2.ok) return;
    const res = await c2.redis.connect(c2.configured.boot);
    assert.equal(res.ok, false);
    if (res.ok) return;
    const t = formatStartupError(res.error);
    assert.equal(res.error.problems.length, 3);
    assert.match(t, /redis\.instances\.a\.url': url must start with redis:\/\/ or rediss:\/\//);
    assert.match(t, /redis\.instances\.b\.url': the url path must be a database number/);
    assert.equal(t.includes("secretpw"), false);
  });

  it("refuses an unknown name, a leftover driver, a missing url and the removed default", async () => {
    const c = await configure(
      "REDIS_INSTANCES_A_URL=redis://h\nREDIS_INSTANCES_A_DRIVER=redis\nREDIS_INSTANCES_A_TLS=true\nREDIS_INSTANCES_B_TIMEOUT=1s\n",
      { REDIS_DEFAULT: "a" },
      ["a", "b"],
    );
    assert.equal(c.ok, false);
    if (c.ok) return;
    assert.match(c.text, /REDIS_INSTANCES_A_DRIVER: moved to code/);
    assert.match(c.text, /REDIS_INSTANCES_A_TLS: unknown setting; the closest declared names are REDIS_INSTANCES_A_/);
    assert.match(c.text, /redis\.instances\.b\.url': missing required setting/);
    assert.match(c.text, /redis\.default' \(from environment variable REDIS_DEFAULT\): moved to code: the first instance named in code/);
  });

  it("declares main when no instance is named, so its url is required", async () => {
    const c = await configure("");
    assert.equal(c.ok, false);
    if (!c.ok) assert.match(c.text, /redis\.instances\.main\.url': missing required setting; set it in \.env \(local and test only\) or as environment variable REDIS_INSTANCES_MAIN_URL/);
  });

  it("an instance that cannot be reached fails start-up naming it, without the password", async () => {
    const c = await configure(
      "REDIS_INSTANCES_MAIN_URL=redis://127.0.0.1:1\nREDIS_INSTANCES_MAIN_PASSWORD=hunter2pw\nREDIS_INSTANCES_MAIN_TIMEOUT=300ms\n",
    );
    assert.equal(c.ok, true);
    if (!c.ok) return;
    const res = await c.redis.connect(c.configured.boot);
    assert.equal(res.ok, false);
    if (res.ok) return;
    const t = formatStartupError(res.error);
    assert.match(t, /main/);
    assert.equal(t.includes("hunter2pw"), false);
  });
});
