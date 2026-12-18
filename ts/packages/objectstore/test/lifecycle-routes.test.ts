import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  App,
  Setting,
  err,
  memoryEnvironment,
  memoryFileSystem,
  ok,
  type LogLevel,
  type Logger,
} from "@seroni/core";
import { TestClient, compileApp } from "@seroni/http";
import { FakeClock } from "@seroni/testing";
import {
  ObjectStores,
  ObjectStoresModule,
  abortUpload,
  abortUploadsBefore,
  completeUpload,
  folderStore,
  listObjects,
  memoryStore,
  objectStoreRoutes,
  openStream,
  partUrl,
  readUrl,
  s3Store,
  startUpload,
  storeFailureError,
  writePart,
  writeStream,
  writeUrl,
  type ObjectStore,
} from "../src/index.ts";

const TEST_KEY_BYTES = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const OTHER_KEY_BYTES = "ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8";
const TEST_KEY = `k1:${TEST_KEY_BYTES}`;

function captureLogger(): { logger: Logger; entries: Array<{ level: LogLevel; msg: string; fields?: unknown }> } {
  const entries: Array<{ level: LogLevel; msg: string; fields?: unknown }> = [];
  const log = (level: LogLevel, msg: string, fields?: Readonly<Record<string, unknown>>) => {
    entries.push({ level, msg, fields });
  };
  return {
    entries,
    logger: {
      debug: (m, f) => log("debug", m, f),
      info: (m, f) => log("info", m, f),
      warn: (m, f) => log("warn", m, f),
      error: (m, f) => log("error", m, f),
    },
  };
}

async function bootApp(
  envVars: Readonly<Record<string, string>>,
  opts?: {
    clock?: FakeClock;
    declareAuthPublicBaseUrl?: boolean;
    logger?: Logger;
  },
) {
  const app = App.declare({
    name: "objectstore-lifecycle-test",
    fs: memoryFileSystem({}),
    env: memoryEnvironment({ APP_ENV: "test", ...envVars }),
    ...(opts?.clock ? { clock: opts.clock } : {}),
    ...(opts?.logger ? { logger: opts.logger } : {}),
  });
  if (opts?.declareAuthPublicBaseUrl) {
    app.module({
      id: "auth",
      declare(d) {
        return d.setting(Setting.string("auth.public-base-url").optional());
      },
    });
  }
  const declared = app.module(ObjectStoresModule);
  const cfg = await app.configure();
  assert.equal(cfg.ok, true);
  if (!cfg.ok) throw new Error("configure failed");
  return { boot: cfg.value.boot, declared };
}

describe("ObjectStores lifecycle, settings, and owner rulings", () => {
  it("validates store names, default selection, and closes earlier stores on build failure", async () => {
    let closedFirst = false;
    const { boot } = await bootApp({});

    const badRes = await ObjectStores.builder()
      .store("first", () =>
        ok({
          name: "first",
          put: async () => ok(undefined),
          putObject: async () => ok(undefined),
          get: async () => ok(undefined),
          getObject: async () => ok(undefined),
          delete: async () => ok(undefined),
          close: async () => {
            closedFirst = true;
          },
        }),
      )
      .store("second", () => err("boom"))
      .defaultStore("first")
      .build(boot);

    assert.equal(badRes.ok, false);
    assert.equal(closedFirst, true);

    // Invalid name, duplicate name, missing default with 2 stores
    const { boot: boot2 } = await bootApp({});
    const dupRes = await ObjectStores.builder()
      .store("BadName", memoryStore())
      .store("a", memoryStore())
      .store("a", memoryStore())
      .store("b", memoryStore())
      .build(boot2);
    assert.equal(dupRes.ok, false);
  });

  it("defaults public-base-url to auth.public-base-url and refuses signing without one", async () => {
    const { boot, declared } = await bootApp({});
    const noBase = await ObjectStores.builder()
      .declared(declared)
      .store("docs", memoryStore())
      .build(boot);
    assert.equal(noBase.ok, true);
    if (noBase.ok) {
      const r = await readUrl(noBase.value.defaultStore()!, "a");
      assert.equal(!r.ok && r.error.kind, "unsupported");
      assert.ok(!r.ok && r.error.message.includes("object-stores.signed-urls.public-base-url"));
    }

    const { boot: bootAuth, declared: decAuth } = await bootApp(
      { AUTH_PUBLIC_BASE_URL: "https://orders.example.test/" },
      { declareAuthPublicBaseUrl: true },
    );
    const withAuth = await ObjectStores.builder()
      .declared(decAuth)
      .store("docs", memoryStore())
      .build(bootAuth);
    assert.equal(withAuth.ok, true);
    if (withAuth.ok) {
      const u = await readUrl(withAuth.value.defaultStore()!, "a");
      assert.equal(u.ok, true);
      assert.ok(u.ok && u.value.url.startsWith("https://orders.example.test/object-stores/docs?v=1&key=a&exp="));
    }
  });

  it("enforces all setting rules and owner ruling (signing key required outside local/test) without leaking key material", async () => {
    const badCases: Array<{ env: Record<string, string>; want: string }> = [
      { env: { OBJECT_STORES_SIGNED_URLS_KEY: `no-colon-${TEST_KEY_BYTES}` }, want: "object-stores.signed-urls.key" },
      { env: { OBJECT_STORES_SIGNED_URLS_KEY: "k1:c2hvcnQ" }, want: "32 to 64 bytes" },
      { env: { OBJECT_STORES_SIGNED_URLS_KEY: `${TEST_KEY},k1:${OTHER_KEY_BYTES}` }, want: "given twice" },
      { env: { OBJECT_STORES_SIGNED_URLS_KEY: `${TEST_KEY},k2:${OTHER_KEY_BYTES},k3:${OTHER_KEY_BYTES}` }, want: "at most two" },
      { env: { OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL: "orders.example.test" }, want: "absolute URL" },
      { env: { OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL: "https://orders.example.test/?x=1" }, want: "absolute URL" },
      { env: { APP_ENV: "production", OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL: "http://orders.example.test" }, want: "must be https" },
      { env: { APP_ENV: "production", OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL: "https://orders.example.test" }, want: "object-stores.signed-urls.key: required" },
      { env: { OBJECT_STORES_SIGNED_URLS_PATH: "files/" }, want: "object-stores.signed-urls.path" },
      { env: { OBJECT_STORES_SIGNED_URLS_PATH: "/files/{store}" }, want: "object-stores.signed-urls.path" },
      { env: { OBJECT_STORES_UPLOADS_MAX_AGE: "5m" }, want: "object-stores.uploads.max-age" },
      { env: { OBJECT_STORES_UPLOADS_CLEANUP_INTERVAL: "1s" }, want: "object-stores.uploads.cleanup-interval" },
    ];

    for (const tc of badCases) {
      const { boot, declared } = await bootApp(tc.env);
      const res = await ObjectStores.builder()
        .declared(declared)
        .store("docs", memoryStore())
        .build(boot);
      assert.equal(res.ok, false, `expected failure for ${JSON.stringify(tc.env)}`);
      if (!res.ok) {
        const msg = res.error.problems.map((p) => p.message).join("\n");
        assert.ok(msg.includes(tc.want), `expected '${tc.want}' in '${msg}'`);
        assert.equal(msg.includes(TEST_KEY_BYTES), false, "key material leaked!");
        assert.equal(msg.includes(OTHER_KEY_BYTES), false, "key material leaked!");
      }
    }

    // Production WITH key succeeds; production WITHOUT public base URL also succeeds
    const envs: Record<string, string>[] = [
      { APP_ENV: "production", OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL: "https://orders.example.test", OBJECT_STORES_SIGNED_URLS_KEY: TEST_KEY },
      { APP_ENV: "production" },
    ];
    for (const env of envs) {
      const { boot, declared } = await bootApp(env);
      const res = await ObjectStores.builder().declared(declared).store("docs", memoryStore()).build(boot);
      assert.equal(res.ok, true);
    }
  });

  it("supports signing key rotation (k2,k1) and process-local random key in local/test", async () => {
    const cap = captureLogger();
    const { boot: bootProc, declared: decProc } = await bootApp(
      { OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL: "http://localhost" },
      { logger: cap.logger },
    );
    const procStores = await ObjectStores.builder().declared(decProc).store("t", memoryStore()).build(bootProc);
    assert.equal(procStores.ok, true);
    if (!procStores.ok) return;
    const procUrl = await readUrl(procStores.value.defaultStore()!, "a");
    assert.equal(procUrl.ok, true);
    assert.ok(procUrl.ok && procUrl.value.url.includes("&kid=process&"));
    assert.ok(cap.entries.some((e) => e.level === "info" && e.msg.includes("object-stores.signed-urls.key is not set")));

    // Rotation: older (k1) vs newer (k2,k1)
    const clock = FakeClock.atIso("2026-12-03T10:00:00Z");
    const { boot: bootOld, declared: decOld } = await bootApp(
      { OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL: "http://localhost", OBJECT_STORES_SIGNED_URLS_KEY: TEST_KEY },
      { clock },
    );
    const { boot: bootNew, declared: decNew } = await bootApp(
      { OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL: "http://localhost", OBJECT_STORES_SIGNED_URLS_KEY: `k2:${OTHER_KEY_BYTES},${TEST_KEY}` },
      { clock },
    );
    const oldStores = await ObjectStores.builder().declared(decOld).store("t", memoryStore()).build(bootOld);
    const newStores = await ObjectStores.builder().declared(decNew).store("t", memoryStore()).build(bootNew);
    assert.equal(oldStores.ok && newStores.ok, true);
    if (!oldStores.ok || !newStores.ok) return;

    const uOld = await readUrl(oldStores.value.defaultStore()!, "a");
    const uNew = await readUrl(newStores.value.defaultStore()!, "a");
    assert.equal(uOld.ok && uNew.ok, true);
    if (!uOld.ok || !uNew.ok) return;
    assert.ok(uOld.value.url.includes("&kid=k1&"));
    assert.ok(uNew.value.url.includes("&kid=k2&"));

    const oldQuery = uOld.value.url.split("?")[1]!;
    const newQuery = uNew.value.url.split("?")[1]!;

    // Newer verifies both k1 and k2; older rejects k2
    assert.equal(newStores.value.verifySignedRequest("GET", "t", oldQuery).ok, true);
    assert.equal(newStores.value.verifySignedRequest("GET", "t", newQuery).ok, true);
    assert.equal(oldStores.value.verifySignedRequest("GET", "t", newQuery).ok, false);
  });
});

describe("Signed HTTP routes tamper matrix, health checks, metrics, bare store, and cleanup loop", () => {
  it("refuses every tampered URL with 403 SIGNED_URL_INVALID without leaking why, honors unknown params & custom path", async () => {
    const clock = FakeClock.atIso("2026-12-03T10:00:00Z");
    const { boot, declared } = await bootApp(
      {
        OBJECT_STORES_SIGNED_URLS_KEY: TEST_KEY,
        OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL: "http://localhost",
        OBJECT_STORES_SIGNED_URLS_PATH: "/files/v1",
      },
      { clock },
    );

    const storesRes = await ObjectStores.builder()
      .declared(declared)
      .store("t", memoryStore({ maxStreamBytes: 1000 }))
      .store("s3", s3Store("acme-bucket", { region: "us-east-1", credentials: { accessKeyId: "a", secretAccessKey: "b" }, verifyAtStartup: false }))
      .defaultStore("t")
      .build(boot);
    assert.equal(storesRes.ok, true);
    if (!storesRes.ok) return;
    const stores = storesRes.value;
    const store = stores.get("t")!;
    await store.putObject("docs/page.html", new TextEncoder().encode("hello"), "text/html");

    const compiled = compileApp({ routes: objectStoreRoutes(stores), clock });
    assert.equal(compiled.ok, true);
    if (!compiled.ok) return;
    const client = new TestClient(compiled.value);

    const rRes = await readUrl(store, "docs/page.html");
    assert.equal(rRes.ok, true);
    if (!rRes.ok) return;
    const relPath = rRes.value.url.replace("http://localhost", "");
    assert.ok(relPath.startsWith("/files/v1/t?"));

    // Unknown param + ignored session cookie / auth header -> 200
    const good = await client.get(`${relPath}&utm_source=mail`, {
      Cookie: "__Host-session=abc",
      Authorization: "Bearer ignored",
    });
    assert.equal(good.status, 200);
    assert.equal(await good.text(), "hello");

    // Tamper matrix
    const u = new URL(rRes.value.url);
    const sig = u.searchParams.get("sig")!;
    const flipped = (sig[0] === "A" ? "B" : "A") + sig.slice(1);
    const mutate = (fn: (sp: URLSearchParams) => void): string => {
      const c = new URL(rRes.value.url);
      fn(c.searchParams);
      return `${c.pathname}${c.search}`;
    };

    const badTargets = [
      mutate((sp) => sp.set("sig", flipped)),
      mutate((sp) => sp.set("sig", sig.slice(0, 20))),
      mutate((sp) => sp.set("sig", "!!!")),
      mutate((sp) => sp.delete("sig")),
      mutate((sp) => sp.delete("kid")),
      mutate((sp) => sp.set("kid", "k9")),
      mutate((sp) => sp.set("v", "2")),
      mutate((sp) => sp.delete("v")),
      mutate((sp) => sp.set("exp", "1999999999")),
      mutate((sp) => sp.set("exp", `0${sp.get("exp")}`)),
      mutate((sp) => sp.set("key", "docs/other.html")),
      `${relPath}&key=docs%2Fother.html`,
      `${relPath}&sig=${sig}`,
      mutate((sp) => sp.set("dl", "x.html")),
      mutate((sp) => sp.set("ct", "text/plain")),
      mutate((sp) => sp.set("len", "5")),
      mutate((sp) => {
        sp.set("upload", "abc");
        sp.set("part", "1");
      }),
      relPath.replace("/files/v1/t?", "/files/v1/s3?"), // S3 store never served by routes
      `${relPath}&x=%zz`,
    ];

    for (const target of badTargets) {
      const resp = await client.get(target);
      const body = await resp.text();
      assert.equal(resp.status, 403, `expected 403 for ${target}, got ${resp.status}: ${body}`);
      assert.ok(body.includes("SIGNED_URL_INVALID"), `expected SIGNED_URL_INVALID for ${target}`);
      assert.equal(body.includes("signature does not"), false);
      assert.equal(body.includes("kid"), false);
    }

    // PUT on read URL -> 403; DELETE -> 405
    assert.equal((await client.send({ method: "PUT", path: relPath, body: "x" })).status, 403);
    assert.equal((await client.send({ method: "DELETE", path: relPath })).status, 405);

    // PUT checks: missing Content-Length -> 411, over route maxBody -> 413, trimmed Content-Type -> 200
    const wRes = await writeUrl(store, "up/a.txt", { contentType: "text/plain", size: 5 });
    assert.equal(wRes.ok, true);
    if (!wRes.ok) return;
    const wPath = wRes.value.url.replace("http://localhost", "");

    const noCl = await client.send({
      method: "PUT",
      path: wPath,
      headers: { "Content-Type": "text/plain" },
      body: new Blob(["12345"]).stream(), // a body of unknown length is sent without the header
    });
    assert.equal(noCl.status, 411);
    assert.ok((await noCl.text()).includes("LENGTH_REQUIRED"));

    const tooLarge = await client.send({
      method: "PUT",
      path: wPath,
      headers: { "Content-Type": "text/plain", "Content-Length": "1001" },
      body: new Uint8Array(1001),
    });
    assert.equal(tooLarge.status, 413);
    assert.deepEqual(await tooLarge.json(), { error: "PAYLOAD_TOO_LARGE", message: "request body is too large" });

    const trimmedCt = await client.send({
      method: "PUT",
      path: wPath,
      headers: { "Content-Type": " text/plain ", "Content-Length": "5" },
      body: "12345",
    });
    assert.equal(trimmedCt.status, 200);

    // Forged expired URL -> SIGNED_URL_INVALID (not EXPIRED)
    clock.advanceMs(15 * 60 * 1000);
    const expired = await client.get(relPath);
    assert.equal(expired.status, 403);
    assert.ok((await expired.text()).includes("SIGNED_URL_EXPIRED"));

    const forgedExpired = await client.get(mutate((sp) => sp.set("sig", flipped)));
    assert.equal(forgedExpired.status, 403);
    assert.ok((await forgedExpired.text()).includes("SIGNED_URL_INVALID"));
  });

  it("reports health checks and records operation duration and error metrics accurately", async () => {
    const clock = FakeClock.atIso("2026-12-03T10:00:00Z");
    const { boot } = await bootApp({}, { clock });

    let failPing = false;
    const storesRes = await ObjectStores.builder()
      .store("mem", memoryStore({ maxBytes: 8 }))
      .store("flaky", () =>
        ok({
          name: "flaky",
          put: async () => err(storeFailureError("flaky", "disk full")),
          putObject: async () => err(storeFailureError("flaky", "disk full")),
          get: async () => ok(undefined),
          getObject: async () => ok(undefined),
          delete: async () => ok(undefined),
          ping: async () => (failPing ? err(storeFailureError("flaky", "unreachable")) : ok(undefined)),
        }),
      )
      .defaultStore("mem")
      .build(boot);
    assert.equal(storesRes.ok, true);
    if (!storesRes.ok) return;

    // Health checks UP initially
    const h1 = await boot.health.check();
    assert.equal(h1.checks["object-stores:mem"]?.status, "UP");
    assert.equal(h1.checks["object-stores:flaky"]?.status, "UP");

    // Health check reports DOWN when ping fails
    failPing = true;
    const h2 = await boot.health.check();
    assert.equal(h2.checks["object-stores:flaky"]?.status, "DOWN");

    // Metrics: valid put, invalid-argument put (NOT counted as error), store-failure put (COUNTED as error)
    const mem = storesRes.value.get("mem")!;
    const flaky = storesRes.value.get("flaky")!;
    await mem.put("a", new Uint8Array([1, 2]));
    await mem.put("../bad", new Uint8Array([1])); // invalid-argument
    await flaky.put("a", new Uint8Array([1])); // store-failure

    const snap = boot.metrics.snapshot();
    const durFamily = snap.families.find((f) => f.name === "fw_objectstore_operation_duration_seconds");
    const errFamily = snap.families.find((f) => f.name === "fw_objectstore_operation_errors_total");
    assert.ok(durFamily);
    assert.ok(errFamily);
    assert.equal(
      errFamily.series.some((s) => s.kind === "counter" && s.labels["store"] === "mem"),
      false,
      "invalid-argument should not increment errors counter",
    );
    assert.equal(
      errFamily.series.some(
        (s) => s.kind === "counter" && s.labels["store"] === "flaky" && s.labels["operation"] === "put" && s.value === 1,
      ),
      true,
    );
  });

  it("answers unsupported for every capability on a bare whole-value-only ObjectStore", async () => {
    const bare: ObjectStore = {
      name: "bare",
      put: async () => ok(undefined),
      putObject: async () => ok(undefined),
      get: async () => ok(undefined),
      getObject: async () => ok(undefined),
      delete: async () => ok(undefined),
    };
    const up = { key: "a", id: "1" };
    const results = await Promise.all([
      readUrl(bare, "a"),
      writeUrl(bare, "a", { size: 1 }),
      openStream(bare, "a"),
      writeStream(bare, "a", new Uint8Array([1])),
      listObjects(bare),
      startUpload(bare, "a"),
      partUrl(bare, up, 1, { size: 1 }),
      writePart(bare, up, 1, new Uint8Array([1]), 1),
      completeUpload(bare, up, [{ number: 1, etag: "x" }]),
      abortUpload(bare, up),
      abortUploadsBefore(bare, FakeClock.atIso("2026-12-03T10:00:00Z").now()),
    ]);
    for (const r of results) {
      assert.equal(!r.ok && r.error.kind, "unsupported");
      assert.ok(!r.ok && r.error.message.includes("object store 'bare'"));
    }
    assert.equal((await bare.put("a", new Uint8Array([1]))).ok, true);
  });

  it("background cleanup loop aborts abandoned multipart uploads older than max-age and keeps younger ones", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "seroni-obj-cleanup-"));
    try {
      const startClock = FakeClock.atIso("2026-12-01T08:00:00Z");
      const { boot: b1, declared: d1 } = await bootApp({}, { clock: startClock });
      const s1 = await ObjectStores.builder().declared(d1).store("f", folderStore(dir)).build(b1);
      assert.equal(s1.ok, true);
      if (!s1.ok) return;
      const abandoned = await startUpload(s1.value.defaultStore()!, "a/old.bin");
      assert.equal(abandoned.ok, true);
      if (!abandoned.ok) return;

      // Start a younger upload 1 hour later
      const youngClock = FakeClock.atIso("2026-12-01T09:00:00Z");
      const { boot: b2, declared: d2 } = await bootApp({}, { clock: youngClock });
      const s2 = await ObjectStores.builder().declared(d2).store("f", folderStore(dir)).build(b2);
      assert.equal(s2.ok, true);
      if (!s2.ok) return;
      const kept = await startUpload(s2.value.defaultStore()!, "a/young.bin");
      assert.equal(kept.ok, true);
      if (!kept.ok) return;

      // Start a new instance 24h + 1m after startClock and start background loops
      const laterClock = FakeClock.atIso("2026-12-02T08:01:00Z");
      const cap = captureLogger();
      const { boot: b3, declared: d3 } = await bootApp({}, { clock: laterClock, logger: cap.logger });
      const s3 = await ObjectStores.builder().declared(d3).store("f", folderStore(dir)).build(b3);
      assert.equal(s3.ok, true);
      if (!s3.ok) return;

      b3.background.startAll();
      // Poll briefly until initial cleanup tick completes
      const deadline = Date.now() + 5000;
      let cleaned = false;
      while (Date.now() < deadline) {
        const probe = await writePart(s3.value.defaultStore()!, abandoned.value, 1, new Uint8Array([1]), 1);
        if (!probe.ok && probe.error.kind === "upload-not-found") {
          cleaned = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      await b3.background.stopAll(2000);

      assert.equal(cleaned, true, "abandoned upload should have been aborted by cleanup loop");
      const youngCheck = await writePart(s3.value.defaultStore()!, kept.value, 1, new Uint8Array([1]), 1);
      assert.equal(youngCheck.ok, true, "young upload should have been preserved");
      assert.ok(cap.entries.some((e) => e.msg.includes("aborted abandoned multipart uploads")));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
