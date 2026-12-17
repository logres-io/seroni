import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  App,
  ClientId,
  CorrelationId,
  createContext,
  formatStartupError,
  memoryEnvironment,
  memoryFileSystem,
  noopLogger,
  type Boot,
} from "@seroni/core";
import { LocksModule, memoryLockStore } from "@seroni/locks";
import { SecretResolver } from "@seroni/secrets";
import { ProtectModule, ProtectedField, ProtectedValue, memoryKeyStore } from "../src/index.ts";

async function bootIn(appEnv: string): Promise<{ boot: Boot; mod: ReturnType<typeof ProtectModule.declare> }> {
  const app = App.declare({
    name: "protecttest",
    fs: memoryFileSystem({ "config/application.yaml": "" }),
    env: memoryEnvironment({ APP_ENV: appEnv }),
    logger: noopLogger(),
  });
  const mod = app.module(ProtectModule);
  const res = await app.configure();
  if (!res.ok) throw new Error(formatStartupError(res.error));
  return { boot: res.value.boot, mod };
}

const field = ProtectedField.of("customer.email");

describe("ProtectModule", () => {
  it("builds over a shared lock; two replicas racing a first write end with one key", async () => {
    const { boot, mod } = await bootIn("test");
    const keys = memoryKeyStore({ name: "mem" });
    const locks = memoryLockStore().store;
    const resolver = (): SecretResolver => new SecretResolver({ stores: { mem: keys }, defaultStore: "mem" });
    const a = mod.build(boot, { fields: [field], resolver: resolver(), locks });
    const b = mod.build(boot, { fields: [field], resolver: resolver(), locks });
    assert.ok(a.ok && b.ok, JSON.stringify([a, b]));
    const ctx = createContext({ client: ClientId.of("acme"), correlation: CorrelationId.of("c1") });
    const [sa, sb] = await Promise.all([
      a.value.seal(ctx, field, ProtectedValue.of("x@y.z")),
      b.value.seal(ctx, field, ProtectedValue.of("x@y.z")),
    ]);
    assert.ok(sa.ok && sb.ok, JSON.stringify([sa, sb]));
    const opened = await b.value.open(ctx, field, sa.value);
    assert.ok(opened.ok && opened.value.kind === "opened" && opened.value.value.reveal() === "x@y.z");
  });

  it("accepts a Locks collection: its default store is the lock", async () => {
    const { boot, mod } = await bootIn("test");
    const app = App.declare({
      name: "p2",
      fs: memoryFileSystem({ "config/application.yaml": "" }),
      env: memoryEnvironment({ APP_ENV: "test" }),
      logger: noopLogger(),
    });
    const lm = app.module(LocksModule);
    const c = await app.configure();
    assert.ok(c.ok);
    const locks = lm.build(c.value.boot, { stores: { mem: memoryLockStore().store } });
    assert.ok(locks.ok);
    const r = mod.build(boot, { fields: [field], keyStore: memoryKeyStore(), locks: locks.value });
    assert.ok(r.ok, JSON.stringify(r));
  });

  it("refuses the memory key store and the memory lock outside local and test, all at once", async () => {
    const { boot, mod } = await bootIn("prod");
    const r = mod.build(boot, { fields: [field], keyStore: memoryKeyStore(), locks: memoryLockStore().store });
    assert.equal(r.ok, false);
    if (r.ok) return;
    const text = r.error.problems.map((p) => p.message).join("\n");
    assert.match(text, /the memory secret store is for tests and local development: APP_ENV is 'prod', not local or test/);
    assert.match(text, /a memory lock store is for tests and local development: APP_ENV is 'prod'/);
  });

  it("a writable store without a lock is a start-up problem", async () => {
    const { boot, mod } = await bootIn("test");
    const r = mod.build(boot, { fields: [field], keyStore: memoryKeyStore() });
    assert.equal(r.ok, false);
  });
});
