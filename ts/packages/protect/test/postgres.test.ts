import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import {
  ClientId,
  CorrelationId,
  MemoryMetrics,
  Secret,
  createContext,
  formatRfc3339,
} from "@seroni/core";
import { runMigrations } from "@seroni/db";
import { SecretResolver, cachedSecretStore } from "@seroni/secrets";
import {
  FakeClock,
  acquireTestPostgres,
  createIsolatedDatabase,
  type IsolatedDatabase,
} from "@seroni/testing";
import {
  DEFAULT_KEY_NAME,
  ENVELOPE_PREFIX,
  KeyRing,
  PROTECT_MIGRATION_SET,
  ProtectedField,
  ProtectedValue,
  createProtector,
  postgresKeyStore,
  postgresProtectLock,
  unwrapEnvelope,
  wrapEnvelope,
} from "../src/index.ts";

function makeCtx(client: string) {
  return createContext({
    client: ClientId.of(client),
    correlation: CorrelationId.of("corr-pg"),
  });
}

describe("PostgreSQL 18 key store, envelope encryption, migrations, and advisory lock", () => {
  let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
  let iso: IsolatedDatabase;

  before(async () => {
    pg = await acquireTestPostgres();
    iso = await createIsolatedDatabase(pg.baseUrl);
    const mig = await runMigrations(iso.db, [PROTECT_MIGRATION_SET]);
    assert.equal(mig.ok, true, mig.ok ? "" : mig.error.problems.map((p) => p.message).join("; "));
    assert.equal(mig.value.length, 1);

    // Re-running migrations must be idempotent
    const mig2 = await runMigrations(iso.db, [PROTECT_MIGRATION_SET]);
    assert.equal(mig2.ok, true);
    assert.equal(mig2.value.length, 0);
  });

  after(async () => {
    if (iso) await iso.drop();
    if (pg) pg.release();
  });

  it("envelope-encrypts key rings at rest with masterKey and runs full seal/open/rotate/erase lifecycle", async () => {
    const masterKey = new Uint8Array(randomBytes(32));
    const store = postgresKeyStore(iso.db, { name: "pg", masterKey });
    const clock = FakeClock.atIso("2026-12-03T12:00:00Z");
    const resolver = new SecretResolver({
      stores: { pg: cachedSecretStore(store, { ttlMs: 5 * 60 * 1000, clock }) },
      defaultStore: "pg",
    });
    const metrics = new MemoryMetrics();

    const idField = ProtectedField.of("customer.identity-number");
    const emailField = ProtectedField.of("customer.email", (s) => s.trim().toLowerCase());

    const built = createProtector({
      resolver,
      fields: [idField, emailField],
      lock: postgresProtectLock(iso.db, clock),
      clock,
      metrics,
    });
    assert.equal(built.ok, true);
    const protector = built.value;

    const acme = ClientId.of("acme");
    const ctx = makeCtx("acme");

    // 1. Concurrent first-write auto-provisioning under PostgreSQL advisory lock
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

    // 2. Verify database row is envelope-encrypted at rest (fwpw1.<data>, wrapped=true, no plaintext kid/key)
    const rawRow = await iso.db.query(
      "SELECT secret_data, wrapped FROM fw_protect_keys WHERE client_id = $1 AND secret_name = $2",
      [acme, DEFAULT_KEY_NAME],
    );
    assert.equal(rawRow.ok, true);
    assert.equal(rawRow.value.rows.length, 1);
    const secretData = String(rawRow.value.rows[0]!["secret_data"]);
    const wrapped = rawRow.value.rows[0]!["wrapped"];
    assert.equal(wrapped, true);
    assert.equal(secretData.startsWith(`${ENVELOPE_PREFIX}.`), true);
    assert.equal(secretData.includes(firstKid), false, "envelope ciphertext must not expose kid");

    // Verify unwrapEnvelope works with the right masterKey and rejects wrong key/client
    const unwrapped = unwrapEnvelope(masterKey, acme, DEFAULT_KEY_NAME, secretData);
    assert.ok(unwrapped !== null);
    assert.equal(unwrapped.startsWith(`${firstKid}:`), true);
    assert.equal(unwrapEnvelope(new Uint8Array(randomBytes(32)), acme, DEFAULT_KEY_NAME, secretData), null);
    assert.equal(unwrapEnvelope(masterKey, "other-client", DEFAULT_KEY_NAME, secretData), null);

    // 3. Blind index before rotation
    const idxOld = await protector.index(ctx, emailField, ProtectedValue.of("  Zoe@Example.COM "));
    assert.equal(idxOld.ok, true);
    assert.equal(idxOld.value.startsWith(`${firstKid}.`), true);

    // 4. Key rotation via postgresKeyStore.rotateKey (transactional SELECT FOR UPDATE)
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

    // 5. Retire firstKid: oldSealed reads as erased, resealed still opens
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

    // 6. Cryptographic erasure via destroy()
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

    // 7. Operator deletes marker to re-onboard client under a brand-new random kid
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

  it("supports atomic putIfAbsent and rejects wrong masterKey as unavailable", async () => {
    const masterKeyHex = randomBytes(32).toString("hex");
    const store = postgresKeyStore(iso.db, {
      name: "pg-hex",
      masterKey: Secret.of(masterKeyHex),
    });
    const client = ClientId.of("globex");

    const ring1 = KeyRing.generate();
    const ring2 = KeyRing.generate();

    const first = await store.putIfAbsent(client, DEFAULT_KEY_NAME, Secret.of(ring1.encode()));
    assert.equal(first.ok, true);
    assert.equal(first.value.created, true);

    const second = await store.putIfAbsent(client, DEFAULT_KEY_NAME, Secret.of(ring2.encode()));
    assert.equal(second.ok, true);
    assert.equal(second.value.created, false);

    // First key won and was never overwritten
    const found = await store.find(client, DEFAULT_KEY_NAME);
    assert.equal(found.ok, true);
    assert.equal(found.value.kind, "found");
    assert.equal(found.value.value.reveal(), ring1.encode());

    // Wrong masterKey makes Protector return unavailable (never leaks or overwrites)
    const wrongStore = postgresKeyStore(iso.db, {
      name: "pg-wrong",
      masterKey: new Uint8Array(randomBytes(32)),
    });
    const field = ProtectedField.of("customer.name");
    const built = createProtector({
      keyStore: wrongStore,
      fields: [field],
      lock: postgresProtectLock(iso.db),
    });
    assert.equal(built.ok, true);
    const openFail = await built.value.seal(makeCtx("globex"), field, ProtectedValue.of("alice"));
    assert.equal(openFail.ok, false);
    assert.equal(openFail.error.kind, "unavailable");

    // Envelope helper round-trip sanity check
    const mk = new Uint8Array(Buffer.from(masterKeyHex, "hex"));
    const env = wrapEnvelope(mk, "globex", DEFAULT_KEY_NAME, "hello");
    assert.equal(unwrapEnvelope(mk, "globex", DEFAULT_KEY_NAME, env), "hello");
  });
});
