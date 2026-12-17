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
import { RedisModule, type RedisDeclared } from "../src/index.ts";

const REDIS_URL = process.env["FW_TEST_REDIS_URL"] ?? "";

async function configure(
  yaml: string,
  env: Record<string, string> = {},
): Promise<{ ok: true; configured: Configured; redis: RedisDeclared } | { ok: false; text: string; problems: number }> {
  const app = App.declare({
    name: "redistest",
    fs: memoryFileSystem({ "config/application.yaml": yaml }),
    env: memoryEnvironment({ APP_ENV: "test", ...env }),
    logger: noopLogger(),
  });
  const redis = app.module(RedisModule);
  const res = await app.configure();
  if (!res.ok) return { ok: false, text: formatStartupError(res.error), problems: res.error.problems.length };
  return { ok: true, configured: res.value, redis };
}

describe("RedisModule", () => {
  it("reads defaults, connects, runs commands under a random prefix, reports health, closes", async () => {
    assert.notEqual(REDIS_URL, "", "FW_TEST_REDIS_URL must name the test Redis");
    const c = await configure(`redis:\n  instances:\n    cache:\n      url: ${REDIS_URL}\n`);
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

  it("takes the full YAML: password, timeout, pool, two instances, a named default, env over YAML", async () => {
    assert.notEqual(REDIS_URL, "");
    const c = await configure(
      [
        "redis:",
        "  default: b",
        "  instances:",
        "    a: { url: 'redis://127.0.0.1:1', timeout: 250ms, pool: { max: 2 } }",
        "    b:",
        "      url: 'redis://127.0.0.1:1'",
        '      password: "pw-not-needed"',
        "",
      ].join("\n"),
      { REDIS_INSTANCES_A_URL: REDIS_URL, REDIS_INSTANCES_B_URL: REDIS_URL },
    );
    assert.equal(c.ok, true);
    if (!c.ok) return;
    const section = c.configured.config.instances("redis");
    assert.equal(section.default, "b");
    assert.deepEqual(section.names, ["a", "b"]);
    const st = c.configured.config.statuses();
    assert.equal(st.find((s) => s.key === "redis.instances.a.url")?.source, "environment variable REDIS_INSTANCES_A_URL");
    assert.equal(JSON.stringify(st).includes("pw-not-needed"), false);
    // the server has no password set; a password sent to it is refused, and the message never shows it
    const conns = await c.redis.connect(c.configured.boot);
    if (!conns.ok) assert.equal(formatStartupError(conns.error).includes("pw-not-needed"), false);
    else await conns.value.close();
  });

  it("applies pool.max: commands sent at the same time share that many connections", async () => {
    const c = await configure(`redis:\n  instances:\n    main: { url: '${REDIS_URL}', pool: { max: 2 } }\n`);
    assert.ok(c.ok);
    const conns = await c.redis.connect(c.configured.boot);
    assert.ok(conns.ok);
    const redis = conns.value.defaultInstance();
    const ids = await Promise.all(Array.from({ length: 6 }, () => redis.command("CLIENT", "ID")));
    assert.equal(new Set(ids.map((r) => (r.ok ? r.value : r.error.message))).size, 2);
    await conns.value.close();
  });

  it("times each command by instance and name, and counts the failures but not a missing key", async () => {
    const c = await configure(`redis:\n  instances:\n    main: { url: '${REDIS_URL}' }\n`);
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
        "redis:",
        "  instances:",
        "    a: { url: 'http://h' }",
        "    b: { url: 'redis://h/notanumber' }",
        "    c: { url: 'redis://h', timeout: 0s }",
        "    d: { url: 'redis://h', timeout: 6m }",
        "    e: { url: 'redis://h', pool: { max: 0 } }",
        "    f: { url: 'redis://h', pool: { max: 1001 } }",
        "",
      ].join("\n"),
    );
    assert.equal(c.ok, false);
    if (c.ok) return;
    assert.match(c.text, /redis\.instances\.c\.timeout' .*must be 1ns to 5m, was 0/);
    assert.match(c.text, /redis\.instances\.d\.timeout' .*must be 1ns to 5m/);
    assert.match(c.text, /redis\.instances\.e\.pool\.max' .*must be 1 to 1000, was 0/);
    assert.match(c.text, /redis\.instances\.f\.pool\.max' .*must be 1 to 1000, was 1001/);
    assert.equal(c.problems >= 4, true);

    const c2 = await configure(
      "redis:\n  default: a\n  instances:\n    a: { url: 'http://h:secretpw@h' }\n    b: { url: 'redis://h/notanumber' }\n    g: { url: 'nonsense' }\n",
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

  it("refuses an unknown key, a leftover driver and a missing url", async () => {
    const c = await configure(
      "redis:\n  instances:\n    a: { url: 'redis://h', driver: redis, tls: true }\n    b: { timeout: 1s }\n",
    );
    assert.equal(c.ok, false);
    if (c.ok) return;
    assert.match(c.text, /redis\.instances\.a\.driver'.*moved to code/);
    assert.match(c.text, /redis\.instances\.a\.tls'.*unknown key for Redis instance 'a'/);
    assert.match(c.text, /redis\.instances\.b\.url': missing required key/);
  });

  it("an instance that cannot be reached fails start-up naming it, without the password", async () => {
    const c = await configure(
      "redis:\n  instances:\n    main:\n      url: redis://127.0.0.1:1\n      password: hunter2pw\n      timeout: 300ms\n",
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
