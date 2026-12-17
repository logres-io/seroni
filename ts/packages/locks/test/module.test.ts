import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  App,
  LockKey,
  formatStartupError,
  memoryEnvironment,
  memoryFileSystem,
  memoryLogger,
  noopLogger,
  err,
  ok,
  type Configured,
  type Logger,
} from "@seroni/core";
import {
  LockStore,
  LocksModule,
  memoryLockStore,
  type LockDriver,
  type LocksDeclared,
} from "@seroni/locks";

async function configure(
  yaml = "",
  logger: Logger = noopLogger(),
): Promise<{ ok: true; configured: Configured; mod: LocksDeclared } | { ok: false; text: string }> {
  const app = App.declare({
    name: "lockstest",
    fs: memoryFileSystem({ "config/application.yaml": yaml }),
    env: memoryEnvironment({ APP_ENV: "test" }),
    logger,
  });
  const mod = app.module(LocksModule);
  const res = await app.configure();
  return res.ok ? { ok: true, configured: res.value, mod } : { ok: false, text: formatStartupError(res.error) };
}

describe("LocksModule", () => {
  it("builds the registry from named stores; the only store is the default, and it really locks", async () => {
    const c = await configure();
    assert.equal(c.ok, true);
    if (!c.ok) return;
    const mem = memoryLockStore();
    const res = c.mod.build(c.configured.boot, { stores: { mem: mem.store } });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.value.defaultStore(), mem.store);
    const key = LockKey.service("job");
    const a = await res.value.defaultStore().tryAcquire(key, 5000);
    assert.equal(a.ok && a.value.kind, "acquired");
    const b = await res.value.get("mem")!.tryAcquire(key, 5000);
    assert.equal(b.ok && b.value.kind, "busy");
  });

  it("logs failed refreshes, the loss they end in and a failed release, with the key", async () => {
    const logger = memoryLogger();
    const c = await configure("", logger);
    if (!c.ok) return assert.fail(c.text);
    const driver: LockDriver = {
      id: Symbol("broken"),
      tryAcquire: async () => ok({ acquired: true, fencingToken: 1n }),
      refresh: async () => err({ kind: "unavailable", message: "the store is away" }),
      release: async () => err({ kind: "unavailable", message: "the store is away" }),
    };
    const built = c.mod.build(c.configured.boot, { stores: { main: new LockStore(driver) } });
    assert.ok(built.ok);
    const store = built.value.defaultStore();
    const warnings = (): unknown[] =>
      logger.records.filter((r) => r.level === "warn").map((r) => [r.msg, r.fields["module"], r.fields["key"], r.fields["error"]]);
    const line = (msg: string): unknown[] => [msg, "locks", "svc:job", "the store is away"];

    const short = await store.withLock(LockKey.service("job"), 5000, 0, async () => "done");
    assert.deepEqual(short, { ok: true, value: { kind: "completed", value: "done" } });
    assert.deepEqual(warnings(), [line("could not release lock")]);

    logger.clear();
    const long = await store.withLock(
      LockKey.service("job"),
      100,
      0,
      (_lease, lost) => new Promise<void>((resolve) => lost.addEventListener("abort", () => resolve())),
    );
    assert.equal(long.ok && long.value.kind, "lost");
    const got = warnings();
    assert.ok(got.length >= 2, JSON.stringify(got));
    assert.deepEqual(got.pop(), line("lock lost: refresh kept failing until the lease deadline"));
    for (const w of got) assert.deepEqual(w, line("refreshing lock failed; will retry until its deadline"));
  });

  it("names the default among several stores", async () => {
    const c = await configure();
    if (!c.ok) return assert.fail(c.text);
    const a = memoryLockStore().store;
    const b = memoryLockStore().store;
    const res = c.mod.build(c.configured.boot, { stores: { first: a, second: b }, default: "second" });
    assert.equal(res.ok && res.value.defaultStore(), b);
  });

  it("refuses no store, a bad name, a missing default, an unknown default - all at once", async () => {
    const c = await configure();
    if (!c.ok) return assert.fail(c.text);
    const none = c.mod.build(c.configured.boot, { stores: {} });
    assert.equal(none.ok, false);
    const s = memoryLockStore().store;
    const many = c.mod.build(c.configured.boot, { stores: { Bad_Name: s, other: s } });
    assert.equal(many.ok, false);
    if (!many.ok) {
      const t = formatStartupError(many.error);
      assert.match(t, /lock store name 'Bad_Name' must match/);
      assert.match(t, /one must be named as the default/);
      assert.equal(many.error.problems.length, 2);
    }
    const unknown = c.mod.build(c.configured.boot, { stores: { a: s }, default: "zz" });
    assert.equal(unknown.ok, false);
    if (!unknown.ok) assert.match(formatStartupError(unknown.error), /default lock store 'zz' is not one of: a/);
  });

  it("a leftover locks: section fails start-up as moved to code", async () => {
    const c = await configure("locks:\n  default: db\n");
    assert.equal(c.ok, false);
    if (!c.ok) assert.match(c.text, /key 'locks\.default' .*moved to code/);
  });
});
