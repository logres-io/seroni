import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
  ClientId,
  CorrelationId,
  MemoryMetrics,
  createContext,
  formatRfc3339,
} from "@seroni/core";
import { runMigrations } from "@seroni/db";
import { LOCKS_MIGRATION_SET, databaseLockStore } from "@seroni/locks";
import { SecretResolver, cachedSecretStore } from "@seroni/secrets";
import {
  FakeClock,
  acquireTestPostgres,
  createIsolatedDatabase,
  type IsolatedDatabase,
} from "@seroni/testing";
import {
  DEFAULT_KEY_NAME,
  ProtectedField,
  ProtectedValue,
  createProtector,
  memoryKeyStore,
} from "../src/index.ts";

function makeCtx(client: string) {
  return createContext({
    client: ClientId.of(client),
    correlation: CorrelationId.of("corr-pg"),
  });
}

describe("protector over the shared database lock", () => {
  let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
  let iso: IsolatedDatabase;

  before(async () => {
    pg = await acquireTestPostgres();
    iso = await createIsolatedDatabase(pg.baseUrl);
    const mig = await runMigrations(iso.db, [LOCKS_MIGRATION_SET]);
    assert.equal(mig.ok, true, mig.ok ? "" : mig.error.problems.map((p) => p.message).join("; "));
  });

  after(async () => {
    if (iso) await iso.drop();
    if (pg) pg.release();
  });

  it("runs the full seal, open, rotate and erase lifecycle", async () => {
    const store = memoryKeyStore({ name: "mem" });
    const clock = FakeClock.atIso("2026-12-03T12:00:00Z");
    const resolver = new SecretResolver({
      stores: { mem: cachedSecretStore(store, { ttlMs: 5 * 60 * 1000, clock }) },
      defaultStore: "mem",
    });
    const metrics = new MemoryMetrics();

    const idField = ProtectedField.of("customer.identity-number");
    const emailField = ProtectedField.of("customer.email", (s) => s.trim().toLowerCase());

    const built = createProtector({
      resolver,
      fields: [idField, emailField],
      lock: databaseLockStore(iso.db),
      clock,
      metrics,
    });
    assert.equal(built.ok, true);
    const protector = built.value;

    const acme = ClientId.of("acme");
    const ctx = makeCtx("acme");

    // 1. Concurrent first-write auto-provisioning under the lock
    const concurrent = await Promise.all(
      Array.from({ length: 6 }, async (_, i) => {
        const plain = `800101500908${i}`;
        const sealed = await protector.seal(ctx, idField, ProtectedValue.of(plain));
        assert.equal(sealed.ok, true, sealed.ok ? "" : sealed.error.message);
        return { plain, sealed: sealed.value };
      }),
    );

    // Every sealed value opens cleanly and uses the exact same provisioned kid
    const kids = new Set(concurrent.map((c) => c.sealed.split(".")[1]));
    assert.equal(kids.size, 1);
    const firstKid = [...kids][0]!;

    for (const item of concurrent) {
      const opened = await protector.open(ctx, idField, item.sealed);
      assert.equal(opened.ok, true);
      assert.equal(opened.value.kind, "opened");
      assert.equal(opened.value.value.reveal(), item.plain);
    }

    // 2. Blind index before rotation
    const idxOld = await protector.index(ctx, emailField, ProtectedValue.of("  Zoe@Example.COM "));
    assert.equal(idxOld.ok, true);
    assert.equal(idxOld.value.startsWith(`${firstKid}.`), true);

    // 3. Key rotation in the key store
    const rotated = await store.rotateKey(acme);
    assert.equal(rotated.ok, true, rotated.ok ? "" : rotated.error.message);
    const secondKid = rotated.value.keyId;
    assert.notEqual(secondKid, firstKid);
    assert.deepEqual(rotated.value.ring.kids, [secondKid, firstKid]);

    // Advance past cache TTL so replica sees rotated ring
    clock.advanceMs(6 * 60 * 1000);

    // Search values cover both new and old key
    const searchBoth = await protector.searchValues(
      ctx,
      emailField,
      ProtectedValue.of("zoe@example.com"),
    );
    assert.equal(searchBoth.ok, true);
    assert.equal(searchBoth.value.length, 2);
    assert.equal(searchBoth.value[0]!.startsWith(`${secondKid}.`), true);
    assert.equal(searchBoth.value[1], idxOld.value);

    // Needs reseal & reSeal moves ciphertext to secondKid
    const oldSealed = concurrent[0]!.sealed;
    const needs = await protector.needsReseal(ctx, oldSealed);
    assert.equal(needs.ok, true);
    assert.equal(needs.value, true);

    const resealed = await protector.reSeal(ctx, idField, oldSealed);
    assert.equal(resealed.ok, true);
    assert.ok(resealed.value !== null);
    assert.equal(resealed.value.startsWith(`fwp1.${secondKid}.`), true);

    // 4. Retire firstKid: oldSealed reads as erased, resealed still opens
    const retired = await store.retireKey(acme, firstKid);
    assert.equal(retired.ok, true);
    assert.deepEqual(retired.value.kids, [secondKid]);
    clock.advanceMs(6 * 60 * 1000);

    const openOldAfterRetire = await protector.open(ctx, idField, oldSealed);
    assert.equal(openOldAfterRetire.ok, true);
    assert.equal(openOldAfterRetire.value.kind, "erased");

    const openNewAfterRetire = await protector.open(ctx, idField, resealed.value);
    assert.equal(openNewAfterRetire.ok, true);
    assert.equal(openNewAfterRetire.value.kind, "opened");
    assert.equal(openNewAfterRetire.value.value.reveal(), concurrent[0]!.plain);

    // 5. Cryptographic erasure via destroy()
    const erased = await protector.destroy(ctx);
    assert.equal(erased.ok, true);
    assert.equal(erased.value.already, false);
    assert.equal(formatRfc3339(erased.value.at!), "2026-12-03T12:12:00Z");

    const openAfterDestroy = await protector.open(ctx, idField, resealed.value);
    assert.equal(openAfterDestroy.ok, true);
    assert.equal(openAfterDestroy.value.kind, "erased");
    assert.equal(openAfterDestroy.value.erasure.at, erased.value.at);

    // Writes refused after destroy
    const writeAfterDestroy = await protector.seal(ctx, idField, ProtectedValue.of("blocked"));
    assert.equal(writeAfterDestroy.ok, false);
    assert.equal(writeAfterDestroy.error.kind, "erased");

    // 6. Operator deletes marker to re-onboard client under a brand-new random kid
    const deleted = await store.delete(acme);
    assert.equal(deleted.ok, true);
    assert.equal(deleted.value, true);
    resolver.evict(acme, DEFAULT_KEY_NAME);

    const newSealed = await protector.seal(ctx, idField, ProtectedValue.of("re-onboarded"));
    assert.equal(newSealed.ok, true);
    const thirdKid = newSealed.value.split(".")[1]!;
    assert.notEqual(thirdKid, firstKid);
    assert.notEqual(thirdKid, secondKid);

    // Old erased ciphertext STILL reads as erased (different kid), new ciphertext opens
    const oldStillErased = await protector.open(ctx, idField, resealed.value);
    assert.equal(oldStillErased.ok, true);
    assert.equal(oldStillErased.value.kind, "erased");

    const newOpens = await protector.open(ctx, idField, newSealed.value);
    assert.equal(newOpens.ok, true);
    assert.equal(newOpens.value.kind, "opened");
    assert.equal(newOpens.value.value.reveal(), "re-onboarded");
  });
});
