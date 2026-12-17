import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ClientId,
  CorrelationId,
  MemoryMetrics,
  Secret,
  createContext,
  err,
  formatRfc3339,
  memoryLogger,
  ok,
  parseRfc3339,
  type Result,
} from "@seroni/core";
import {
  SecretResolver,
  cachedSecretStore,
  envSecretStore,
  type SecretResult,
  type SecretStore,
  type SecretStoreError,
} from "@seroni/secrets";
import { FakeClock } from "@seroni/testing";
import {
  DEFAULT_KEY_NAME,
  ERASURE_WAIT_MS,
  KeyRing,
  ProtectedField,
  ProtectedValue,
  createProtector,
  formatErasureMarker,
  memoryKeyStore,
  memoryProtectLock,
  type MemoryKeyStore,
  type ProtectLock,
  type Protector,
} from "../src/index.ts";
import { sealBytes } from "../src/crypto.ts";

function makeCtx(client: string) {
  return createContext({
    client: ClientId.of(client),
    correlation: CorrelationId.of("corr-test"),
  });
}

function metricCount(metrics: MemoryMetrics, op: string, outcome: string): number {
  const snap = metrics.snapshot();
  for (const fam of snap.families) {
    if (fam.name === "fw_protect_operations_total") {
      for (const s of fam.series) {
        if (s.kind === "counter" && s.labels["op"] === op && s.labels["outcome"] === outcome) {
          return s.value;
        }
      }
    }
  }
  return 0;
}

function makeRig(fields: readonly ProtectedField[]) {
  const store = memoryKeyStore({ name: "mem" });
  const clock = FakeClock.atIso("2026-12-03T10:15:30.789Z");
  const cached = cachedSecretStore(store, { ttlMs: 5 * 60 * 1000, clock });
  const resolver = new SecretResolver({ stores: { mem: cached }, defaultStore: "mem" });
  const metrics = new MemoryMetrics();
  const logger = memoryLogger(clock);
  const built = createProtector({
    resolver,
    fields,
    lock: memoryProtectLock(clock),
    isMemoryLock: true,
    appEnv: "test",
    clock,
    metrics,
    logger,
  });
  assert.equal(built.ok, true, built.ok ? "" : built.error.problems.map((p) => p.message).join("; "));
  return {
    protector: built.value,
    store,
    resolver,
    clock,
    metrics,
    logger,
  };
}

describe("Protector lifecycle, blind indexing, metrics, and logs", () => {
  it("auto-provisions on first seal, preserves exact plaintext on open, and normalises for index", async () => {
    const idField = ProtectedField.of("customer.identity-number");
    const emailField = ProtectedField.of("customer.email", (s) => s.trim().toLowerCase());
    const rig = makeRig([idField, emailField]);
    const acme = ClientId.of("acme");
    const ctx = makeCtx("acme");

    assert.equal(rig.store.rawEntry(acme, DEFAULT_KEY_NAME), undefined);

    const s1 = await rig.protector.seal(ctx, idField, ProtectedValue.of("8001015009087"));
    const s2 = await rig.protector.seal(ctx, idField, ProtectedValue.of("8001015009087"));
    assert.equal(s1.ok, true);
    assert.equal(s2.ok, true);
    // Random 96-bit nonces produce distinct ciphertexts for identical plaintext.
    assert.notEqual(s1.value, s2.value);

    const stored = rig.store.rawEntry(acme, DEFAULT_KEY_NAME);
    assert.ok(stored !== undefined);
    const parsedRing = KeyRing.parse(stored.data);
    assert.equal(parsedRing.ok, true);
    assert.equal(parsedRing.value.size, 1);
    assert.equal(parsedRing.value.currentKid.length, 12);

    const opened = await rig.protector.open(ctx, idField, s1.value);
    assert.equal(opened.ok, true);
    assert.equal(opened.value.kind, "opened");
    assert.equal(opened.value.value.reveal(), "8001015009087");

    // Normalisation affects index/searchValues ONLY, never seal/open.
    const rawEmail = "  Zoe@Example.COM ";
    const sealedEmail = await rig.protector.seal(ctx, emailField, ProtectedValue.of(rawEmail));
    assert.equal(sealedEmail.ok, true);
    const openedEmail = await rig.protector.open(ctx, emailField, sealedEmail.value);
    assert.equal(openedEmail.ok, true);
    assert.equal(openedEmail.value.kind, "opened");
    assert.equal(openedEmail.value.value.reveal(), rawEmail);

    const idxRaw = await rig.protector.index(ctx, emailField, ProtectedValue.of(rawEmail));
    const idxClean = await rig.protector.index(
      ctx,
      emailField,
      ProtectedValue.of("zoe@example.com"),
    );
    assert.equal(idxRaw.ok, true);
    assert.equal(idxClean.ok, true);
    assert.equal(idxRaw.value, idxClean.value);

    const search = await rig.protector.searchValues(
      ctx,
      emailField,
      ProtectedValue.of("ZOE@EXAMPLE.COM"),
    );
    assert.equal(search.ok, true);
    assert.deepEqual(search.value, [idxRaw.value]);

    // Explicit provision reports created=false when key already exists.
    const prov = await rig.protector.provision(ctx);
    assert.equal(prov.ok, true);
    assert.equal(prov.value.created, false);
    assert.equal(prov.value.keyId, parsedRing.value.currentKid);

    // Metrics
    assert.equal(metricCount(rig.metrics, "seal", "ok"), 3);
    assert.equal(metricCount(rig.metrics, "open", "ok"), 2);
    assert.equal(metricCount(rig.metrics, "index", "ok"), 3);

    // Logs recorded provisioning without any key material or plaintext
    const logBlob = JSON.stringify(rig.logger.records);
    assert.equal(logBlob.includes("created the data key"), true);
    assert.equal(logBlob.includes("8001015009087"), false);
    assert.equal(logBlob.includes("Zoe@Example.COM"), false);
    assert.equal(logBlob.includes(stored.data.split(":")[1]!), false);
  });

  it("auto-provisions on first index call as well", async () => {
    const emailField = ProtectedField.of("customer.email", (s) => s.trim().toLowerCase());
    const rig = makeRig([emailField]);
    const ctx = makeCtx("globex");

    const idx = await rig.protector.index(ctx, emailField, ProtectedValue.of("a@b.com"));
    assert.equal(idx.ok, true);
    const search = await rig.protector.searchValues(ctx, emailField, ProtectedValue.of("A@B.COM"));
    assert.equal(search.ok, true);
    assert.deepEqual(search.value, [idx.value]);
  });

  it("serializes concurrent first-write provisioning under lock so only one key is created", async () => {
    const field = ProtectedField.of("customer.identity-number");
    const inner = memoryKeyStore();
    let putCount = 0;

    const slowStore: SecretStore = {
      name: "counting",
      writable: true,
      find: (client, name) => inner.find(client, name),
      async put(client, name, value) {
        await new Promise((r) => setTimeout(r, 15));
        putCount += 1;
        return inner.put(client, name, value);
      },
    };

    const built = createProtector({
      resolver: new SecretResolver({ stores: { counting: slowStore }, defaultStore: "counting" }),
      fields: [field],
      lock: memoryProtectLock(),
    });
    assert.equal(built.ok, true);
    const protector = built.value;
    const ctx = makeCtx("acme");

    const results = await Promise.all(
      Array.from({ length: 8 }, async (_, i) => {
        const plain = `secret-${i}`;
        const sealed = await protector.seal(ctx, field, ProtectedValue.of(plain));
        assert.equal(sealed.ok, true, sealed.ok ? "" : sealed.error.message);
        return { plain, sealed: sealed.value };
      }),
    );

    assert.equal(putCount, 1);

    for (const { plain, sealed } of results) {
      const opened = await protector.open(ctx, field, sealed);
      assert.equal(opened.ok, true);
      assert.equal(opened.value.kind, "opened");
      assert.equal(opened.value.value.reveal(), plain);
    }
  });
});

describe("Protector key rotation, re-sealing, and key retirement", () => {
  it("supports rotation, search across all ring keys, needsReseal, reSeal, and retirement", async () => {
    const field = ProtectedField.of("customer.identity-number");
    const rig = makeRig([field]);
    const acme = ClientId.of("acme");
    const ctx = makeCtx("acme");

    const k1 = "k1:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
    const k2 = "k2:QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8";

    rig.store.set(acme, DEFAULT_KEY_NAME, k1);
    const sealedK1Res = await rig.protector.seal(ctx, field, ProtectedValue.of("8001015009087"));
    assert.equal(sealedK1Res.ok, true);
    const sealedK1 = sealedK1Res.value;
    assert.equal(sealedK1.startsWith("fwp1.k1."), true);

    const idxK1Res = await rig.protector.index(ctx, field, ProtectedValue.of("8001015009087"));
    assert.equal(idxK1Res.ok, true);
    const idxK1 = idxK1Res.value;

    // Already current
    const needs1 = await rig.protector.needsReseal(ctx, sealedK1);
    assert.equal(needs1.ok, true);
    assert.equal(needs1.value, false);
    const reseal1 = await rig.protector.reSeal(ctx, field, sealedK1);
    assert.equal(reseal1.ok, true);
    assert.equal(reseal1.value, null);

    // Rotate: prepend k2, advance clock past 5m cache TTL
    rig.store.set(acme, DEFAULT_KEY_NAME, `${k2},${k1}`);
    rig.clock.advanceMs(6 * 60 * 1000);

    // Old ciphertext still opens
    const openOld = await rig.protector.open(ctx, field, sealedK1);
    assert.equal(openOld.ok, true);
    assert.equal(openOld.value.kind, "opened");
    assert.equal(openOld.value.value.reveal(), "8001015009087");

    // Search returns both k2 (first) and k1 (second)
    const search = await rig.protector.searchValues(ctx, field, ProtectedValue.of("8001015009087"));
    assert.equal(search.ok, true);
    assert.equal(search.value.length, 2);
    assert.equal(search.value[0]!.startsWith("k2."), true);
    assert.equal(search.value[1], idxK1);

    // Rotation sweep detects old ciphertext and re-seals under k2
    const needs2 = await rig.protector.needsReseal(ctx, sealedK1);
    assert.equal(needs2.ok, true);
    assert.equal(needs2.value, true);

    const reseal2 = await rig.protector.reSeal(ctx, field, sealedK1);
    assert.equal(reseal2.ok, true);
    assert.ok(reseal2.value !== null);
    const resealed = reseal2.value;
    assert.equal(resealed.startsWith("fwp1.k2."), true);

    const needs3 = await rig.protector.needsReseal(ctx, resealed);
    assert.equal(needs3.ok, true);
    assert.equal(needs3.value, false);
    const reseal3 = await rig.protector.reSeal(ctx, field, resealed);
    assert.equal(reseal3.ok, true);
    assert.equal(reseal3.value, null);

    // Retire k1: k1 ciphertext reads as erased, k2 ciphertext still opens
    rig.store.set(acme, DEFAULT_KEY_NAME, k2);
    rig.clock.advanceMs(6 * 60 * 1000);

    const openRetired = await rig.protector.open(ctx, field, sealedK1);
    assert.equal(openRetired.ok, true);
    assert.equal(openRetired.value.kind, "erased");
    assert.equal(openRetired.value.erasure.at, null);

    const needsRetired = await rig.protector.needsReseal(ctx, sealedK1);
    assert.equal(needsRetired.ok, true);
    assert.equal(needsRetired.value, false);

    const resealRetired = await rig.protector.reSeal(ctx, field, sealedK1);
    assert.equal(resealRetired.ok, true);
    assert.equal(resealRetired.value, null);

    const openCurrent = await rig.protector.open(ctx, field, resealed);
    assert.equal(openCurrent.ok, true);
    assert.equal(openCurrent.value.kind, "opened");
    assert.equal(openCurrent.value.value.reveal(), "8001015009087");
  });
});

describe("Protector cryptographic erasure (destroy)", () => {
  it("destroys key, evicts cache, refuses writes, is idempotent, and handles missing/manual markers", async () => {
    const field = ProtectedField.of("customer.identity-number");
    const rig = makeRig([field]);
    const acme = ClientId.of("acme");
    const ctx = makeCtx("acme");

    const sealedRes = await rig.protector.seal(ctx, field, ProtectedValue.of("8001015009087"));
    assert.equal(sealedRes.ok, true);
    const sealed = sealedRes.value;

    const destroyed = await rig.protector.destroy(ctx);
    assert.equal(destroyed.ok, true);
    const expectedAt = parseRfc3339("2026-12-03T10:15:30Z");
    assert.equal(expectedAt.ok, true);
    assert.equal(destroyed.value.at, expectedAt.value);
    assert.equal(destroyed.value.completeAfter, expectedAt.value + ERASURE_WAIT_MS);
    assert.equal(destroyed.value.already, false);

    // Marker persisted in exact UTC whole-second form
    assert.equal(rig.store.rawEntry(acme, DEFAULT_KEY_NAME)?.data, "erased:2026-12-03T10:15:30Z");
    assert.equal(formatErasureMarker(expectedAt.value), "erased:2026-12-03T10:15:30Z");

    // Open immediately returns erased with timestamps (cache evicted on destroy)
    const opened = await rig.protector.open(ctx, field, sealed);
    assert.equal(opened.ok, true);
    assert.equal(opened.value.kind, "erased");
    assert.equal(opened.value.erasure.at, expectedAt.value);
    assert.equal(opened.value.erasure.completeAfter, expectedAt.value + ERASURE_WAIT_MS);
    assert.equal(opened.value.erasure.already, false);

    // Seal, index, provision all refuse with ERASED
    const sAfter = await rig.protector.seal(ctx, field, ProtectedValue.of("new"));
    assert.equal(sAfter.ok, false);
    assert.equal(sAfter.error.kind, "erased");

    const iAfter = await rig.protector.index(ctx, field, ProtectedValue.of("new"));
    assert.equal(iAfter.ok, false);
    assert.equal(iAfter.error.kind, "erased");

    const pAfter = await rig.protector.provision(ctx);
    assert.equal(pAfter.ok, false);
    assert.equal(pAfter.error.kind, "erased");

    // Search returns empty list and increments index/erased metric
    const searchAfter = await rig.protector.searchValues(
      ctx,
      field,
      ProtectedValue.of("8001015009087"),
    );
    assert.equal(searchAfter.ok, true);
    assert.deepEqual(searchAfter.value, []);
    assert.equal(metricCount(rig.metrics, "index", "erased"), 2); // 1 from index() + 1 from searchValues()

    // Calling destroy again later is idempotent and keeps first instant
    rig.clock.advanceMs(48 * 60 * 60 * 1000);
    const again = await rig.protector.destroy(ctx);
    assert.equal(again.ok, true);
    assert.equal(again.value.at, expectedAt.value);
    assert.equal(again.value.completeAfter, expectedAt.value + ERASURE_WAIT_MS);
    assert.equal(again.value.already, true);

    // Client that never had a key gets marked on destroy (with explicit completeAfter)
    const neverCtx = makeCtx("never-written");
    const customDone = parseRfc3339("2027-02-01T00:00:00Z");
    assert.equal(customDone.ok, true);
    const neverRes = await rig.protector.destroy(neverCtx, { completeAfter: customDone.value });
    assert.equal(neverRes.ok, true);
    assert.equal(formatRfc3339(neverRes.value.at!), "2026-12-05T10:15:30Z");
    assert.equal(neverRes.value.completeAfter, customDone.value);
    assert.equal(neverRes.value.already, false);

    // Hand-written marker without instant gets stamped on destroy
    const manualClient = ClientId.of("manual-erased");
    rig.store.set(manualClient, DEFAULT_KEY_NAME, "erased:");
    const stamped = await rig.protector.destroy(makeCtx("manual-erased"));
    assert.equal(stamped.ok, true);
    assert.equal(stamped.value.already, false);
    assert.equal(formatRfc3339(stamped.value.at!), "2026-12-05T10:15:30Z");
  });
});

describe("Protector tampering, isolation, programming errors, and failure modes", () => {
  it("isolates clients & fields via AAD, detects tampering & bad UTF-8, rejects unknown fields & surrogates", async () => {
    const idField = ProtectedField.of("customer.identity-number");
    const nameField = ProtectedField.of("customer.name");
    const undeclared = ProtectedField.of("customer.secret");
    const duplicateInstance = ProtectedField.of("customer.identity-number");

    const rig = makeRig([idField, nameField]);
    const acme = ClientId.of("acme");
    const globex = ClientId.of("globex");
    const acmeCtx = makeCtx("acme");
    const globexCtx = makeCtx("globex");

    // Give both clients the exact same ring to prove AAD isolates clients
    const sharedRing = "k1:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
    rig.store.set(acme, DEFAULT_KEY_NAME, sharedRing);
    rig.store.set(globex, DEFAULT_KEY_NAME, sharedRing);

    const sealedRes = await rig.protector.seal(acmeCtx, idField, ProtectedValue.of("8001015009087"));
    assert.equal(sealedRes.ok, true);
    const sealed = sealedRes.value;

    // Cross-client -> malformed
    const crossClient = await rig.protector.open(globexCtx, idField, sealed);
    assert.equal(crossClient.ok, false);
    assert.equal(crossClient.error.kind, "malformed");

    // Cross-field -> malformed
    const crossField = await rig.protector.open(acmeCtx, nameField, sealed);
    assert.equal(crossField.ok, false);
    assert.equal(crossField.error.kind, "malformed");

    // Non-UTF-8 decrypted bytes -> malformed
    const ring = KeyRing.parse(sharedRing);
    assert.equal(ring.ok, true);
    const badUtf8Sealed = sealBytes(
      ring.value._current()!,
      "acme",
      "customer.name",
      new Uint8Array(12).fill(1),
      new Uint8Array([0xff, 0xfe, 0x80]),
    );
    const badUtf8Open = await rig.protector.open(acmeCtx, nameField, badUtf8Sealed);
    assert.equal(badUtf8Open.ok, false);
    assert.equal(badUtf8Open.error.kind, "malformed");

    // Unknown field & different instance with same label -> unknown-field (not counted!)
    const u1 = await rig.protector.seal(acmeCtx, undeclared, ProtectedValue.of("x"));
    assert.equal(u1.ok, false);
    assert.equal(u1.error.kind, "unknown-field");

    const u2 = await rig.protector.open(acmeCtx, duplicateInstance, sealed);
    assert.equal(u2.ok, false);
    assert.equal(u2.error.kind, "unknown-field");

    // Lone surrogate -> not-text (not counted!)
    const badText = await rig.protector.seal(acmeCtx, idField, ProtectedValue.of("bad-\ud800"));
    assert.equal(badText.ok, false);
    assert.equal(badText.error.kind, "not-text");

    assert.equal(metricCount(rig.metrics, "open", "malformed"), 3);
    assert.equal(metricCount(rig.metrics, "seal", "unavailable"), 0);

    // Logs must never include the ciphertext or plaintext
    const logBlob = JSON.stringify(rig.logger.records);
    assert.equal(logBlob.includes(sealed), false);
    assert.equal(logBlob.includes("8001015009087"), false);
  });

  it("handles read-only env secret store without requiring a lock", async () => {
    const field = ProtectedField.of("customer.identity-number");
    const envStore = envSecretStore({
      prefix: "PROTECT_TEST_",
      env: {},
    });
    const built = createProtector({
      resolver: new SecretResolver({ stores: { env: envStore }, defaultStore: "env" }),
      fields: [field],
    });
    assert.equal(built.ok, true);
    const protector = built.value;
    const ctx = makeCtx("acme");

    const sealed = await protector.seal(ctx, field, ProtectedValue.of("123"));
    assert.equal(sealed.ok, false);
    assert.equal(sealed.error.kind, "no-key");

    const destroyed = await protector.destroy(ctx);
    assert.equal(destroyed.ok, false);
    assert.equal(destroyed.error.kind, "read-only");
  });

  it("returns unavailable on store refusal, store error, lock contention, and broken key ring", async () => {
    const field = ProtectedField.of("customer.email");
    let mode: "refuse" | "fail" | "not-found" = "refuse";

    const flakyStore: SecretStore = {
      name: "flaky",
      writable: true,
      async find(): Promise<Result<SecretResult, SecretStoreError>> {
        if (mode === "fail") {
          return err({ kind: "io", message: "upstream 503" });
        }
        if (mode === "refuse") {
          return ok({ kind: "refused", reason: "client disallowed" });
        }
        return ok({ kind: "not-found" });
      },
      async put(): Promise<Result<void, SecretStoreError>> {
        return ok(undefined);
      },
    };

    const busyLock: ProtectLock = {
      async withLock() {
        return ok({ kind: "not-acquired" as const });
      },
    };

    const built = createProtector({
      resolver: new SecretResolver({ stores: { flaky: flakyStore }, defaultStore: "flaky" }),
      fields: [field],
      lock: busyLock,
      lockWaitMs: 25,
    });
    assert.equal(built.ok, true);
    const protector = built.value;
    const ctx = makeCtx("acme");

    // Refused -> unavailable
    const r1 = await protector.seal(ctx, field, ProtectedValue.of("a@b.c"));
    assert.equal(r1.ok, false);
    assert.equal(r1.error.kind, "unavailable");

    // Store error -> unavailable
    mode = "fail";
    const r2 = await protector.open(
      ctx,
      field,
      "fwp1.k1.AAECAwQFBgcICQoL3reHTlwoMIqY_r16WuJrU_e7D-GkJObhKeE1xvY",
    );
    assert.equal(r2.ok, false);
    assert.equal(r2.error.kind, "unavailable");

    // Lock contention -> unavailable
    mode = "not-found";
    const r3 = await protector.provision(ctx);
    assert.equal(r3.ok, false);
    assert.equal(r3.error.kind, "unavailable");

    // Corrupt ring -> unavailable, never overwritten by seal, CAN be overwritten by destroy
    const rig = makeRig([field]);
    const acme = ClientId.of("acme");
    rig.store.set(acme, DEFAULT_KEY_NAME, "not-a-valid-ring");

    const brokenSeal = await rig.protector.seal(ctx, field, ProtectedValue.of("a@b.c"));
    assert.equal(brokenSeal.ok, false);
    assert.equal(brokenSeal.error.kind, "unavailable");
    assert.equal(rig.store.rawEntry(acme, DEFAULT_KEY_NAME)?.data, "not-a-valid-ring");

    const brokenDestroy = await rig.protector.destroy(ctx);
    assert.equal(brokenDestroy.ok, true);
    assert.notEqual(brokenDestroy.value.at, null);
  });

  it("collects all startup validation problems together and refuses memory lock outside local/test", () => {
    const store: MemoryKeyStore = memoryKeyStore();
    const res = createProtector({
      resolver: new SecretResolver({ stores: { mem: store }, defaultStore: "mem" }),
      fields: [
        ProtectedField.of("BadLabel"),
        ProtectedField.of("customer.email"),
        ProtectedField.of("customer.email"),
      ],
      lockLeaseMs: 10, // below min 100ms
      lockWaitMs: -1,
    });
    assert.equal(res.ok, false);
    const combined = res.error.problems.map((p) => p.message).join("\n");
    assert.match(combined, /BadLabel/);
    assert.match(combined, /two protected fields/);
    assert.match(combined, /needs a lock/);
    assert.match(combined, /lockLeaseMs/);
    assert.match(combined, /lockWaitMs/);

    // Memory lock refused in prod
    const prodRes = createProtector({
      keyStore: store,
      fields: [ProtectedField.of("customer.email")],
      lock: memoryProtectLock(),
      isMemoryLock: true,
      appEnv: "prod",
    });
    assert.equal(prodRes.ok, false);
    assert.match(
      prodRes.error.problems.map((p) => p.message).join("\n"),
      /APP_ENV is 'prod'/,
    );
  });
});
