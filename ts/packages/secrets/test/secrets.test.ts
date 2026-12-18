import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ClientId,
  err,
  ok,
  Secret,
  type Logger,
} from "@seroni/core";
import { FakeClock } from "@seroni/testing";
import {
  parseSecretRef,
  envSecretStore,
  fileSecretStore,
  openFileSecretStore,
  memorySecretStore,
  cachedSecretStore,
  SecretResolver,
  type SecretStore,
} from "../src/index.ts";

interface LogEntry {
  readonly timestamp: string;
  readonly level: "debug" | "info" | "warn" | "error";
  readonly message: string;
  readonly fields: Readonly<Record<string, unknown>>;
}

function captureLogger(): { logger: Logger; entries: LogEntry[] } {
  const entries: LogEntry[] = [];
  const log = (level: LogEntry["level"], msg: string, fields?: Readonly<Record<string, unknown>>) => {
    entries.push({ timestamp: "", level, message: msg, fields: fields ?? {} });
  };
  const logger: Logger = {
    debug: (m, f) => log("debug", m, f),
    info: (m, f) => log("info", m, f),
    warn: (m, f) => log("warn", m, f),
    error: (m, f) => log("error", m, f),
  };
  return { logger, entries };
}

describe("@seroni/secrets — SecretRef parsing", () => {
  it("parses valid default and store-qualified references", () => {
    const r1 = parseSecretRef("sftp-password");
    assert.equal(r1.ok, true);
    if (r1.ok) assert.deepEqual(r1.value, { store: null, name: "sftp-password" });

    const r2 = parseSecretRef("files:api-key-2");
    assert.equal(r2.ok, true);
    if (r2.ok) assert.deepEqual(r2.value, { store: "files", name: "api-key-2" });
  });

  it("refuses traversal, separators, uppercase, empty, >100 chars, and redacts >200 char input", () => {
    const bad = [
      "",
      "../etc/passwd",
      "a/b",
      "A_B",
      "files:a:b",
      "Files:key",
      "-leading",
      "trailing-",
      "double--dash",
      "a".repeat(101),
    ];
    for (const s of bad) {
      const r = parseSecretRef(s);
      assert.equal(r.ok, false, `expected '${s}' to be rejected`);
    }
    const longBad = "SECRET_VALUE_" + "x".repeat(250);
    const longRes = parseSecretRef(longBad);
    assert.equal(longRes.ok, false);
    if (!longRes.ok) {
      assert.equal(longRes.error.includes("SECRET_VALUE_"), false);
    }
  });
});

describe("@seroni/secrets — env driver", () => {
  it("resolves secrets via injective encoding and isolates clients", async () => {
    const store = envSecretStore({
      prefix: "CLIENT_SECRET_",
      env: {
        CLIENT_SECRET_ACME_CORP__SFTP_PASSWORD: "top-secret-value",
        CLIENT_SECRET_OTHER_CO__SFTP_PASSWORD: "other-value",
        CLIENT_SECRET_EMPTY_CO__SFTP_PASSWORD: "",
      },
    });

    const acme = ClientId.of("acme-corp");
    const other = ClientId.of("other-co");
    const empty = ClientId.of("empty-co");

    const r1 = await store.find(acme, "sftp-password");
    assert.equal(r1.ok, true);
    if (r1.ok) {
      assert.equal(r1.value.kind, "found");
      if (r1.value.kind === "found") {
        assert.equal(r1.value.value.matches("top-secret-value"), true);
        assert.equal(r1.value.value.toString(), "[REDACTED]");
      }
    }

    const r2 = await store.find(other, "sftp-password");
    assert.equal(r2.ok, true);
    if (r2.ok && r2.value.kind === "found") {
      assert.equal(r2.value.value.matches("other-value"), true);
    }

    // Empty env var -> not-found
    const r3 = await store.find(empty, "sftp-password");
    assert.equal(r3.ok, true);
    if (r3.ok) assert.equal(r3.value.kind, "not-found");

    // Client id that cannot be injectively encoded -> refused
    const badClient = ClientId.of("ACME_CORP");
    const r4 = await store.find(badClient, "sftp-password");
    assert.equal(r4.ok, true);
    if (r4.ok) assert.equal(r4.value.kind, "refused");
  });

  it("refuses reserved framework prefixes and malformed prefixes", () => {
    for (const p of [
      "APP_",
      "HTTP_CLIENT_",
      "DATABASE_MAIN_",
      "REDIS_A_",
      "LOCKS_A_",
      "FLOWCATALYST_A_",
      "SECRETS_A_",
      "AB_",
      "lower_",
      "NO_TRAILING",
    ]) {
      assert.throws(() => envSecretStore({ prefix: p }), `prefix '${p}' should be rejected`);
    }
  });
});

describe("@seroni/secrets — file driver", () => {
  it("reads regular files, strips one trailing newline, enforces maxBytes/UTF-8, and blocks symlink escape & case aliasing", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "seroni-secrets-test-"));
    const outside = mkdtempSync(path.join(tmpdir(), "seroni-secrets-outside-"));
    try {
      mkdirSync(path.join(root, "acme"));
      writeFileSync(path.join(root, "acme", "api-key"), "my-secret\r\n", { mode: 0o600 });
      writeFileSync(path.join(root, "acme", "empty"), "\n", { mode: 0o600 });
      writeFileSync(path.join(root, "acme", "too-big"), "x".repeat(200), { mode: 0o600 });
      writeFileSync(path.join(root, "acme", "with-bom"), "\ufeffp4ss", { mode: 0o600 });
      writeFileSync(path.join(root, "acme", "bad-utf8"), Buffer.from([0xff, 0xfe, 0x80]), { mode: 0o600 });
      writeFileSync(path.join(root, "acme", "world-read"), "public-ish", { mode: 0o644 });
      chmodSync(path.join(root, "acme", "world-read"), 0o644);

      // Symlink escaping root
      writeFileSync(path.join(outside, "stolen"), "outside-secret", { mode: 0o600 });
      symlinkSync(path.join(outside, "stolen"), path.join(root, "acme", "escape"));

      // Valid Kubernetes-style internal symlink staying inside root with matching tail
      mkdirSync(path.join(root, "..data", "acme"), { recursive: true });
      writeFileSync(path.join(root, "..data", "acme", "k8s-secret"), "k8s-val\n", { mode: 0o600 });
      symlinkSync(path.join(root, "..data", "acme", "k8s-secret"), path.join(root, "acme", "k8s-secret"));

      const { logger, entries } = captureLogger();
      const store = fileSecretStore({ directory: root, maxBytes: 128, logger });
      const acme = ClientId.of("acme");

      // Normal read with \r\n stripped
      const ok1 = await store.find(acme, "api-key");
      assert.equal(ok1.ok, true);
      if (ok1.ok && ok1.value.kind === "found") {
        assert.equal(ok1.value.value.matches("my-secret"), true);
      }

      // K8s internal symlink works
      const k8s = await store.find(acme, "k8s-secret");
      assert.equal(k8s.ok, true);
      if (k8s.ok && k8s.value.kind === "found") {
        assert.equal(k8s.value.value.matches("k8s-val"), true);
      }

      // Empty after stripping newline -> not-found
      const emp = await store.find(acme, "empty");
      assert.equal(emp.ok, true);
      if (emp.ok) assert.equal(emp.value.kind, "not-found");

      // Too large -> error without leaking content
      const big = await store.find(acme, "too-big");
      assert.equal(big.ok, false);
      if (!big.ok) {
        assert.equal(big.error.kind, "too-large");
        assert.equal(big.error.message.includes("xxxx"), false);
      }

      // A byte order mark is part of the value, as Go reads it
      const bom = await store.find(acme, "with-bom");
      assert.ok(bom.ok && bom.value.kind === "found");
      assert.equal(bom.value.value.matches("\ufeffp4ss"), true);

      // Invalid UTF-8 -> error
      const badUtf8 = await store.find(acme, "bad-utf8");
      assert.equal(badUtf8.ok, false);
      if (!badUtf8.ok) assert.equal(badUtf8.error.kind, "invalid-utf8");

      // Escaping symlink -> not-found + WARN without target path
      const esc = await store.find(acme, "escape");
      assert.equal(esc.ok, true);
      if (esc.ok) assert.equal(esc.value.kind, "not-found");
      const escWarn = entries.find((e) => e.level === "warn" && e.message.includes("escapes"));
      assert.ok(escWarn);
      assert.equal(JSON.stringify(escWarn).includes("outside"), false);

      // Case mismatch on macOS case-insensitive FS must NOT read acme's secret as ACME!
      const upper = await store.find(ClientId.of("ACME"), "api-key");
      assert.equal(upper.ok, true);
      if (upper.ok) assert.equal(upper.value.kind, "not-found");

      // Leading dot client refused
      const dotClient = await store.find(ClientId.of(".hidden"), "api-key");
      assert.equal(dotClient.ok, true);
      if (dotClient.ok) assert.equal(dotClient.value.kind, "refused");

      // World-readable warned once only
      const wr1 = await store.find(acme, "world-read");
      const wr2 = await store.find(acme, "world-read");
      assert.equal(wr1.ok, true);
      assert.equal(wr2.ok, true);
      const wrWarns = entries.filter((e) => e.message.includes("world-readable"));
      assert.equal(wrWarns.length, 1);

      // Secret values NEVER appear in logs
      assert.equal(JSON.stringify(entries).includes("my-secret"), false);
      assert.equal(JSON.stringify(entries).includes("public-ish"), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("openFileSecretStore returns StartupError instead of throwing on invalid directory or options", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "seroni-open-secrets-test-"));
    try {
      const filePath = path.join(root, "not-a-dir");
      writeFileSync(filePath, "hello");

      const relRes = openFileSecretStore({ directory: "relative/path" });
      assert.equal(relRes.ok, false);
      if (!relRes.ok) assert.equal(relRes.error.kind, "startup-error");

      const missingRes = openFileSecretStore({ directory: path.join(root, "missing") });
      assert.equal(missingRes.ok, false);
      if (!missingRes.ok) assert.equal(missingRes.error.kind, "startup-error");

      const notDirRes = openFileSecretStore({ directory: filePath });
      assert.equal(notDirRes.ok, false);
      if (!notDirRes.ok) assert.equal(notDirRes.error.kind, "startup-error");

      const badMaxRes = openFileSecretStore({ directory: root, maxBytes: 0 });
      assert.equal(badMaxRes.ok, false);
      if (!badMaxRes.ok) assert.equal(badMaxRes.error.kind, "startup-error");

      const validRes = openFileSecretStore({ directory: root });
      assert.equal(validRes.ok, true);
      if (validRes.ok) {
        const res = await validRes.value.find(ClientId.of("acme"), "missing");
        assert.equal(res.ok && res.value.kind === "not-found", true);
      }

      assert.throws(() => fileSecretStore({ directory: path.join(root, "missing") }));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("@seroni/secrets — cache, memory store, and SecretResolver", () => {
  it("caches found values with TTL & LRU, never caches not-found, evicts on put", async () => {
    const clock = new FakeClock();
    const mem = memorySecretStore();
    let reads = 0;
    const countingStore: SecretStore = {
      name: "counting",
      writable: true,
      async find(c, n) {
        reads++;
        return mem.find(c, n);
      },
      async put(c, n, v) {
        return mem.put!(c, n, v);
      },
    };
    const cached = cachedSecretStore(countingStore, { ttlMs: 10_000, maxEntries: 2, clock });
    const resolver = new SecretResolver({ stores: { main: cached }, defaultStore: "main" });

    const c1 = ClientId.of("c1");
    // Missing -> not cached
    const m1 = await resolver.resolve(c1, "k1");
    const m2 = await resolver.resolve(c1, "k1");
    assert.equal(m1.ok && m1.value.kind === "not-found", true);
    assert.equal(m2.ok && m2.value.kind === "not-found", true);
    assert.equal(reads, 2);

    // Put and read -> cached
    assert.equal(resolver.writable("main:k1"), true);
    const p1 = await resolver.put(c1, "k1", Secret.of("v1"));
    assert.equal(p1.ok, true);
    const f1 = await resolver.require(c1, "k1");
    const f2 = await resolver.require(c1, "k1");
    assert.equal(f1.ok && f1.value.matches("v1"), true);
    assert.equal(f2.ok && f2.value.matches("v1"), true);
    assert.equal(reads, 3);

    // Update via put evicts cache immediately
    await resolver.put(c1, "k1", Secret.of("v2"));
    const f3 = await resolver.require(c1, "k1");
    assert.equal(f3.ok && f3.value.matches("v2"), true);
    assert.equal(reads, 4);

    // Advance past TTL -> re-reads
    clock.advanceMs(10_001);
    await resolver.require(c1, "k1");
    assert.equal(reads, 5);

    // LRU eviction (maxEntries = 2)
    await resolver.put(c1, "k2", Secret.of("v2"));
    await resolver.put(c1, "k3", Secret.of("v3"));
    await resolver.require(c1, "k2"); // cache: [k1, k2]
    await resolver.require(c1, "k1"); // k1 refreshed: [k2, k1]
    await resolver.require(c1, "k3"); // k2 evicted: [k1, k3]
    const readsBefore = reads;
    await resolver.require(c1, "k1"); // hit
    assert.equal(reads, readsBefore);
    await resolver.require(c1, "k2"); // miss
    assert.equal(reads, readsBefore + 1);
  });

  function scripted() {
    const state = {
      calls: 0,
      value: "v1",
      fail: false,
      during: undefined as undefined | (() => void | Promise<void>),
    };
    const store: SecretStore = {
      name: "scripted",
      canonical: (c) => (c === "acme" ? ClientId.of("clt_0ACME") : c),
      async find() {
        state.calls++;
        const answer = state.value;
        const failing = state.fail;
        await state.during?.();
        return failing
          ? err({ kind: "io", store: "scripted", message: "secret store 'scripted' could not be read" })
          : ok({ kind: "found", value: Secret.of(answer) });
      },
    };
    return { state, store };
  }
  const acme = ClientId.of("acme");
  const stored = ClientId.of("clt_0ACME");
  const revealed = (r: Awaited<ReturnType<SecretStore["find"]>>): string =>
    r.ok && r.value.kind === "found" ? r.value.value.reveal() : "none";

  it("serves the last value while the store fails, only within the window", async () => {
    const { state, store } = scripted();
    const clock = new FakeClock();
    const { logger, entries } = captureLogger();
    const cached = cachedSecretStore(store, { ttlMs: 60_000, staleIfErrorMs: 300_000, clock, logger });
    assert.equal(revealed(await cached.find(acme, "k")), "v1");
    state.fail = true;
    clock.advanceMs(120_000);
    assert.equal(revealed(await cached.find(acme, "k")), "v1");
    assert.equal(state.calls, 2);
    assert.equal(entries.filter((e) => e.level === "warn").length, 1);
    assert.equal(JSON.stringify(entries).includes("v1"), false);
    state.during = () => clock.advanceMs(300_000);
    assert.equal((await cached.find(acme, "k")).ok, false);
  });

  it("makes one call for concurrent misses, and keeps an answer older than an evict out", async () => {
    const { state, store } = scripted();
    const cached = cachedSecretStore(store, { clock: new FakeClock() });
    let open = (): void => {};
    const gate = new Promise<void>((resolve) => (open = resolve));
    state.during = () => gate;
    const waiting = [cached.find(acme, "k"), cached.find(stored, "k"), cached.find(acme, "k")];
    cached.evict?.(acme, "k");
    state.value = "v2";
    open();
    assert.deepEqual((await Promise.all(waiting)).map(revealed), ["v1", "v1", "v1"]);
    assert.equal(state.calls, 1);
    assert.equal(revealed(await cached.find(acme, "k")), "v2");
    assert.equal(state.calls, 2);
  });

  it("shares one entry between an alias and the stored client id, evicted under either", async () => {
    const { state, store } = scripted();
    const cached = cachedSecretStore(store, { clock: new FakeClock() });
    for (const c of [acme, stored]) assert.equal(revealed(await cached.find(c, "k")), "v1");
    assert.equal(state.calls, 1);
    for (const c of [acme, stored]) {
      state.value = `rotated-${c}`;
      cached.evict?.(c, "k");
      for (const reader of [acme, stored]) assert.equal(revealed(await cached.find(reader, "k")), `rotated-${c}`);
    }
  });

  it("refuses writes on read-only stores and empty values", async () => {
    const envStore = envSecretStore({ prefix: "MY_APP_", env: {} });
    const resolver = new SecretResolver({ stores: { env: envStore }, defaultStore: "env" });
    assert.equal(resolver.writable("env:k1"), false);
    const r = await resolver.put(ClientId.of("c1"), "env:k1", Secret.of("val"));
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.error.kind, "read-only");

    const memResolver = new SecretResolver({ stores: { mem: memorySecretStore() }, defaultStore: "mem" });
    const emptyWrite = await memResolver.put(ClientId.of("c1"), "mem:k1", Secret.of(""));
    assert.equal(emptyWrite.ok, false);
    if (!emptyWrite.ok) assert.equal(emptyWrite.error.kind, "invalid-value");
  });
});
