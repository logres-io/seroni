import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  App,
  ClientId,
  formatStartupError,
  memoryEnvironment,
  memoryFileSystem,
  noopLogger,
  type Configured,
} from "@seroni/core";
import { SecretsModule, memorySecretStore, type SecretsDeclared } from "@seroni/secrets";

async function configure(
  yaml = "",
): Promise<{ ok: true; configured: Configured; mod: SecretsDeclared } | { ok: false; text: string }> {
  const app = App.declare({
    name: "secretstest",
    fs: memoryFileSystem({ "config/application.yaml": yaml }),
    env: memoryEnvironment({ APP_ENV: "test" }),
    logger: noopLogger(),
  });
  const mod = app.module(SecretsModule);
  const res = await app.configure();
  return res.ok ? { ok: true, configured: res.value, mod } : { ok: false, text: formatStartupError(res.error) };
}

describe("SecretsModule", () => {
  it("builds a resolver over named stores with a cache; a secret resolves and never prints", async () => {
    const c = await configure();
    if (!c.ok) return assert.fail(c.text);
    const mem = memorySecretStore({ name: "local" });
    mem.set(ClientId.of("acme"), "api-key", "hunter2pw");
    const res = c.mod.build(c.configured.boot, { stores: { local: mem } });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    const got = await res.value.require(ClientId.of("acme"), "api-key");
    assert.equal(got.ok && got.value.reveal(), "hunter2pw");
    assert.equal(got.ok && String(got.value).includes("hunter2pw"), false);
    const miss = await res.value.require(ClientId.of("acme"), "nope");
    assert.equal(miss.ok, false);
    if (!miss.ok) assert.equal(miss.error.message.includes("hunter2pw"), false);
  });

  it("refuses a bad name, a missing or unknown default and bad cache bounds, all at once", async () => {
    const c = await configure();
    if (!c.ok) return assert.fail(c.text);
    const s = memorySecretStore();
    const res = c.mod.build(c.configured.boot, {
      stores: { Bad: s, ok: s },
      cache: { ttlMs: 86_400_001, maxEntries: 0 },
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      const t = formatStartupError(res.error);
      assert.match(t, /secret store name 'Bad' must match/);
      assert.match(t, /one must be named as the default/);
      assert.match(t, /cache ttl must be 0 to 24h/);
      assert.match(t, /cache size must be 1 to 1000000/);
      assert.equal(res.error.problems.length, 4);
    }
    const unk = c.mod.build(c.configured.boot, { stores: { a: s }, default: "b" });
    assert.equal(unk.ok, false);
  });

  it("a leftover secrets: section fails start-up as moved to code", async () => {
    const c = await configure("secrets:\n  instances:\n    e:\n      driver: env\n");
    assert.equal(c.ok, false);
    if (!c.ok) assert.match(c.text, /key 'secrets\.instances\.e\.driver' .*moved to code/);
  });

  it("refuses a memory store outside local and test, with Go's message", async () => {
    const app = App.declare({
      name: "secretstest",
      fs: memoryFileSystem({ "config/application.yaml": "" }),
      env: memoryEnvironment({ APP_ENV: "prod" }),
      logger: noopLogger(),
    });
    const mod = app.module(SecretsModule);
    const c = await app.configure();
    assert.ok(c.ok);
    const res = mod.build(c.value.boot, { stores: { local: memorySecretStore({ name: "local" }) } });
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.match(
      res.error.problems.map((p) => p.message).join("\n"),
      /the memory secret store is for tests and local development: APP_ENV is 'prod', not local or test/,
    );
  });
});
