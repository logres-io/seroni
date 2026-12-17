import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  App,
  ClientId,
  CorrelationId,
  createContext,
  instantFromMillis,
  instantToMillis,
  memoryEnvironment,
  memoryFileSystem,
  noopLogger,
} from "@seroni/core";
import { compileApp, type AppHandler } from "@seroni/http";
import { FakeClock } from "@seroni/testing";
import {
  DEFAULT_CONTENT_TYPE,
  FolderObjectStore,
  MAX_KEY_LENGTH,
  MAX_LIST_LIMIT,
  MAX_PARTS,
  MAX_URL_EXPIRY_MS,
  MIN_PART_BYTES,
  ObjectStores,
  ObjectStoresModule,
  abortUpload,
  abortUploadsBefore,
  clientScopedStore,
  completeUpload,
  folderStore,
  headObject,
  listObjects,
  memoryStore,
  objectStoreRoutes,
  openStream,
  partUrl,
  readUrl,
  startUpload,
  writePart,
  writeStream,
  writeUrl,
  type ObjectStore,
  type StoreFactory,
} from "../src/index.ts";

const TEST_KEY = "k1:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const LIMIT_BYTES = 2048;
const STREAM_LIMIT_BYTES = 12 * 1024 * 1024; // 12 MiB for multipart tests

function pattern(n: number, seed: number): Uint8Array {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    b[i] = ((i * 7 + Math.floor(i / 251) + seed) & 0xff);
  }
  return b;
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

async function* chunkedIterable(data: Uint8Array, chunkSize = 1000): AsyncGenerator<Uint8Array> {
  for (let i = 0; i < data.byteLength; i += chunkSize) {
    yield data.subarray(i, Math.min(i + chunkSize, data.byteLength));
  }
}

interface ServedHarness {
  readonly store: ObjectStore;
  readonly stores: ObjectStores;
  readonly clock: FakeClock;
  readonly baseUrl: string;
  close(): Promise<void>;
}

async function startNodeServer(handler: AppHandler): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(async (req, res) => {
    try {
      const host = req.headers.host ?? "127.0.0.1";
      const rawTarget = req.url ?? "/";
      const fullUrl = `http://${host}${rawTarget}`;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) {
          for (const item of v) headers.append(k, item);
        } else {
          headers.set(k, v);
        }
      }
      const method = (req.method ?? "GET").toUpperCase();
      let body: Uint8Array | null = null;
      if (method !== "GET" && method !== "HEAD") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        body = new Uint8Array(Buffer.concat(chunks));
      }
      const webReq = new Request(fullUrl, {
        method,
        headers,
        ...(body !== null ? { body } : {}),
      });
      const webRes = await handler(webReq, { rawTarget });
      res.statusCode = webRes.status;
      webRes.headers.forEach((v, k) => {
        res.setHeader(k, v);
      });
      if (webRes.body && method !== "HEAD") {
        const buf = new Uint8Array(await webRes.arrayBuffer());
        res.end(buf);
      } else {
        res.end();
      }
    } catch {
      res.statusCode = 500;
      res.end();
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((e) => (e ? reject(e) : resolve()));
      }),
  };
}

async function createServedHarness(factory: StoreFactory): Promise<ServedHarness> {
  const clock = FakeClock.atIso("2026-12-03T10:00:00Z");
  let activeHandler: AppHandler = async () => new Response("not ready", { status: 503 });
  const srv = await startNodeServer((req, info) => activeHandler(req, info));

  const app = App.declare({
    name: "objectstore-driver-test",
    fs: memoryFileSystem({}),
    env: memoryEnvironment({
      APP_ENV: "test",
      OBJECT_STORES_SIGNED_URLS_KEY: TEST_KEY,
      OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL: srv.url,
    }),
    clock,
    logger: noopLogger(),
  });
  const declared = app.module(ObjectStoresModule);
  const cfg = await app.configure();
  assert.equal(cfg.ok, true);
  if (!cfg.ok) throw new Error("configure failed");

  const storesRes = await ObjectStores.builder()
    .declared(declared)
    .store("t", factory)
    .build(cfg.value.boot);
  assert.equal(storesRes.ok, true);
  if (!storesRes.ok) throw new Error("build failed");

  const compiled = compileApp({
    routes: objectStoreRoutes(storesRes.value),
    clock,
  });
  assert.equal(compiled.ok, true);
  if (!compiled.ok) throw new Error("compileApp failed");
  activeHandler = compiled.value.handler;

  const store = storesRes.value.defaultStore()!;
  return {
    store,
    stores: storesRes.value,
    clock,
    baseUrl: srv.url,
    async close() {
      await srv.close();
      await storesRes.value.close();
    },
  };
}

function runDriverContractSuite(label: string, makeFactory: () => Promise<{ factory: StoreFactory; cleanup?: () => Promise<void> }>) {
  describe(`driver contract suite: ${label}`, () => {
    let harness: ServedHarness;
    let extraCleanup: (() => Promise<void>) | undefined;
    let seq = 0;
    const uniqueKey = (tail: string): string => `suite-${++seq}/${tail}`;

    before(async () => {
      const made = await makeFactory();
      extraCleanup = made.cleanup;
      harness = await createServedHarness(made.factory);
    });

    after(async () => {
      await harness.close();
      if (extraCleanup) await extraCleanup();
    });

    it("put/get/delete, empty values, binary bytes, no aliasing, head metadata", async () => {
      const s = harness.store;
      const k = uniqueKey("data.bin");

      // Missing key
      const missing = await s.get(k);
      assert.equal(missing.ok, true);
      assert.equal(missing.ok && missing.value, undefined);

      // All 256 byte values (including NUL and invalid UTF-8)
      const allBytes = new Uint8Array(256);
      for (let i = 0; i < 256; i++) allBytes[i] = i;
      assert.equal((await s.put(k, allBytes)).ok, true);
      // Mutating caller buffer does not affect stored bytes
      allBytes[0] = 99;
      const got = await s.get(k);
      assert.equal(got.ok, true);
      assert.equal(got.ok && got.value?.[0], 0);
      assert.equal(got.ok && got.value?.byteLength, 256);
      if (got.ok && got.value) {
        got.value[1] = 200;
        const again = await s.get(k);
        assert.equal(again.ok && again.value?.[1], 1);
      }

      // Head metadata
      const meta = await headObject(s, k);
      assert.equal(meta.ok, true);
      assert.equal(meta.ok && meta.value?.size, 256);
      assert.equal(meta.ok && meta.value?.contentType, DEFAULT_CONTENT_TYPE);

      // Replace with empty value
      assert.equal((await s.put(k, new Uint8Array(0))).ok, true);
      const emptyGot = await s.getObject(k);
      assert.equal(emptyGot.ok, true);
      assert.equal(emptyGot.ok && emptyGot.value?.content.byteLength, 0);
      assert.equal(emptyGot.ok && emptyGot.value?.contentType, DEFAULT_CONTENT_TYPE);

      // Content type stored, replaced, and cleared on delete
      assert.equal(
        (await s.putObject(k, new TextEncoder().encode("hello"), "text/plain; charset=utf-8")).ok,
        true,
      );
      const typed = await s.getObject(k);
      assert.equal(typed.ok && typed.value?.contentType, "text/plain; charset=utf-8");

      // Delete is idempotent
      assert.equal((await s.delete(k)).ok, true);
      assert.equal((await s.delete(k)).ok, true);
      const afterDel = await s.getObject(k);
      assert.equal(afterDel.ok && afterDel.value, undefined);
      assert.equal((await s.put(k, new Uint8Array([7]))).ok, true);
      const rePut = await s.getObject(k);
      assert.equal(rePut.ok && rePut.value?.contentType, DEFAULT_CONTENT_TYPE);
    });

    it("refuses bad keys, bad content types, and values over maxBytes", async () => {
      const s = harness.store;
      const k = uniqueKey("limits");
      for (const bad of ["", "/abs", "a//b", "a/", "../x", ".hidden", "a b", "a".repeat(MAX_KEY_LENGTH + 1)]) {
        const p = await s.put(bad, new Uint8Array([1]));
        assert.equal(!p.ok && p.error.kind, "invalid-argument");
        const g = await s.get(bad);
        assert.equal(!g.ok && g.error.kind, "invalid-argument");
        const d = await s.delete(bad);
        assert.equal(!d.ok && d.error.kind, "invalid-argument");
      }

      const badCt = await s.putObject(k, new Uint8Array([1]), "text/plain\r\nX-Bad: 1");
      assert.equal(!badCt.ok && badCt.error.kind, "invalid-argument");

      const tooBig = await s.put(k, new Uint8Array(LIMIT_BYTES + 1));
      assert.equal(!tooBig.ok && tooBig.error.kind, "invalid-argument");
      assert.equal((await s.get(k)).ok && (await s.get(k) as { ok: true; value: unknown }).value, undefined);

      // Exactly at limit succeeds
      assert.equal((await s.put(k, new Uint8Array(LIMIT_BYTES))).ok, true);
    });

    it("concurrent puts to one key leave one whole value", async () => {
      const s = harness.store;
      const k = uniqueKey("race");
      await Promise.all(
        Array.from({ length: 8 }, async (_, idx) => {
          const val = new Uint8Array(512).fill(idx + 1);
          for (let i = 0; i < 10; i++) {
            const res = await s.put(k, val);
            assert.equal(res.ok, true);
          }
        }),
      );
      const got = await s.get(k);
      assert.equal(got.ok && got.value?.byteLength, 512);
      if (got.ok && got.value) {
        const first = got.value[0];
        assert.equal(got.value.every((b) => b === first), true);
      }
    });

    it("signed read and write URLs work end-to-end over HTTP with security headers and expiry", async () => {
      const s = harness.store;
      const k = uniqueKey("report.html");
      const html = new TextEncoder().encode("<script>alert(1)</script>");
      assert.equal((await s.putObject(k, html, "text/html")).ok, true);

      const rRes = await readUrl(s, k, { expiresMs: 60_000, downloadAs: "report.html" });
      assert.equal(rRes.ok, true);
      if (!rRes.ok) return;

      const getResp = await fetch(rRes.value.url);
      assert.equal(getResp.status, 200);
      assert.equal(getResp.headers.get("content-type"), "text/html");
      assert.equal(getResp.headers.get("content-length"), String(html.byteLength));
      assert.equal(getResp.headers.get("x-content-type-options"), "nosniff");
      assert.equal(getResp.headers.get("content-security-policy"), "sandbox; default-src 'none'");
      assert.equal(getResp.headers.get("cache-control"), "private, no-store");
      assert.equal(getResp.headers.get("content-disposition"), 'attachment; filename="report.html"');
      assert.equal(await getResp.text(), "<script>alert(1)</script>");

      // HEAD works without body
      const headResp = await fetch(rRes.value.url, { method: "HEAD" });
      assert.equal(headResp.status, 200);
      assert.equal(headResp.headers.get("content-length"), String(html.byteLength));
      assert.equal((await headResp.arrayBuffer()).byteLength, 0);

      // Tampering key fails with 403 SIGNED_URL_INVALID
      const otherK = uniqueKey("other.html");
      await s.put(otherK, new TextEncoder().encode("secret"));
      const tampered = rRes.value.url.replace(encodeURIComponent(k), encodeURIComponent(otherK));
      const tamperResp = await fetch(tampered);
      assert.equal(tamperResp.status, 403);
      assert.ok((await tamperResp.text()).includes("SIGNED_URL_INVALID"));

      // Write URL enforces exact size and content type
      const wk = uniqueKey("upload.jpg");
      const payload = pattern(1500, 3);
      const wRes = await writeUrl(s, wk, { contentType: "image/jpeg", size: payload.byteLength, expiresMs: 60_000 });
      assert.equal(wRes.ok, true);
      if (!wRes.ok) return;
      assert.equal(wRes.value.headers["Content-Type"], "image/jpeg");

      // Wrong size refused
      const badLen = await fetch(wRes.value.url, {
        method: "PUT",
        headers: { "Content-Type": "image/jpeg" },
        body: payload.subarray(0, 1499),
      });
      assert.equal(badLen.status, 400);

      // Wrong type refused
      const badCt = await fetch(wRes.value.url, {
        method: "PUT",
        headers: { "Content-Type": "text/html" },
        body: payload,
      });
      assert.equal(badCt.status, 400);

      // Exact PUT succeeds
      const goodPut = await fetch(wRes.value.url, {
        method: "PUT",
        headers: wRes.value.headers,
        body: payload,
      });
      assert.equal(goodPut.status, 200);
      const stored = await s.getObject(wk);
      assert.equal(stored.ok, true);
      assert.deepEqual(stored.ok && stored.value?.content, payload);
      assert.equal(stored.ok && stored.value?.contentType, "image/jpeg");

      // Expiry check
      harness.clock.advanceMs(60_000);
      const expResp = await fetch(rRes.value.url);
      assert.equal(expResp.status, 403);
      assert.ok((await expResp.text()).includes("SIGNED_URL_EXPIRED"));
    });

    it("streaming read/write, stated sizes, ranges, and values over maxBytes", async () => {
      const s = harness.store;
      const k = uniqueKey("stream.csv");
      const data = pattern(LIMIT_BYTES + 500, 5); // over whole-value maxBytes, under maxStreamBytes

      assert.equal(
        (await writeStream(s, k, chunkedIterable(data, 500), { contentType: "text/csv", size: data.byteLength })).ok,
        true,
      );

      // Whole get fails with store-failure because > maxBytes
      const wholeGet = await s.get(k);
      assert.equal(!wholeGet.ok && wholeGet.error.kind, "store-failure");

      // Streamed open succeeds with exact bytes
      const opened = await openStream(s, k);
      assert.equal(opened.ok, true);
      assert.ok(opened.ok && opened.value);
      if (opened.ok && opened.value) {
        assert.equal(opened.value.size, data.byteLength);
        assert.equal(opened.value.contentType, "text/csv");
        assert.deepEqual(await readAll(opened.value.body), data);
      }

      // Partial byte range read
      const ranged = await openStream(s, k, { range: { start: 10, end: 29 } });
      assert.equal(ranged.ok && ranged.value?.size, 20);
      if (ranged.ok && ranged.value) {
        assert.deepEqual(await readAll(ranged.value.body), data.subarray(10, 30));
      }

      // Mismatched stated size refused without overwriting
      const shortErr = await writeStream(s, k, new Uint8Array(10), { size: 11 });
      assert.equal(!shortErr.ok && shortErr.error.kind, "invalid-argument");
      const longErr = await writeStream(s, k, new Uint8Array(12), { size: 11 });
      assert.equal(!longErr.ok && longErr.error.kind, "invalid-argument");

      // Over maxStreamBytes refused
      const overKey = uniqueKey("too-big.bin");
      const overErr = await writeStream(s, overKey, new Uint8Array(10), { size: STREAM_LIMIT_BYTES + 1 });
      assert.equal(!overErr.ok && overErr.error.kind, "invalid-argument");
    });

    it("listing returns entries in byte order with prefix and pagination", async () => {
      const s = harness.store;
      const base = uniqueKey("list");
      // '.' (46) < '/' (47) < '0' (48)
      const want = [`${base}/a`, `${base}/b.x`, `${base}/b/c`, `${base}/b/d/e`, `${base}/b0`];
      for (const [idx, k] of [want[3]!, want[0]!, want[4]!, want[2]!, want[1]!].entries()) {
        assert.equal((await s.put(k, new Uint8Array(idx + 1))).ok, true);
      }
      assert.equal((await s.put(`${base}-sibling`, new Uint8Array(1))).ok, true);

      // Unfinished upload must not appear in listing
      const up = await startUpload(s, `${base}/unfinished`);
      assert.equal(up.ok, true);

      const all = await listObjects(s, { prefix: `${base}/` });
      assert.equal(all.ok, true);
      assert.deepEqual(
        all.ok && all.value.entries.map((e) => e.key),
        want,
      );
      assert.equal(all.ok && all.value.next, "");

      // Paginated (limit 2 -> 3 pages)
      const collected: string[] = [];
      let after = "";
      let pages = 0;
      while (true) {
        const page = await listObjects(s, { prefix: `${base}/`, after, limit: 2 });
        assert.equal(page.ok, true);
        if (!page.ok) break;
        collected.push(...page.value.entries.map((e) => e.key));
        pages++;
        if (page.value.next === "") break;
        after = page.value.next;
      }
      assert.deepEqual(collected, want);
      assert.equal(pages, 3);

      // Without trailing '/' includes sibling
      const wide = await listObjects(s, { prefix: base });
      assert.equal(wide.ok && wide.value.entries.length, 6);
      assert.equal(wide.ok && wide.value.entries[0]?.key, `${base}-sibling`);

      // Invalid list args
      assert.equal((await listObjects(s, { limit: MAX_LIST_LIMIT + 1 })).ok, false);
      assert.equal((await listObjects(s, { after: "a/" })).ok, false);

      if (up.ok) await abortUpload(s, up.value);
    });

    it("multipart upload lifecycle, part URLs, 5 MiB rule, over-limit abort, and abortUploadsBefore", async () => {
      const s = harness.store;
      const k = uniqueKey("video.mp4");
      assert.equal((await s.put(k, new TextEncoder().encode("old"))).ok, true);

      const one = pattern(MIN_PART_BYTES, 1);
      const two = pattern(MIN_PART_BYTES + 17, 2);
      const three = pattern(1234, 3);

      const upRes = await startUpload(s, k, { contentType: "video/mp4" });
      assert.equal(upRes.ok, true);
      if (!upRes.ok) return;
      const up = upRes.value;

      // Write part 7 directly
      const p3 = await writePart(s, up, 7, three, three.byteLength);
      assert.equal(p3.ok, true);
      if (!p3.ok) return;

      // Upload parts 1 and 2 via signed part URLs
      const u1 = await partUrl(s, up, 1, { size: one.byteLength });
      assert.equal(u1.ok, true);
      if (!u1.ok) return;
      const r1 = await fetch(u1.value.url, { method: "PUT", body: one });
      assert.equal(r1.status, 200);
      const etag1 = r1.headers.get("etag")!;
      assert.ok(etag1.startsWith('"'));

      const u2 = await partUrl(s, up, 2, { size: two.byteLength });
      assert.equal(u2.ok, true);
      if (!u2.ok) return;
      // Wrong length rejected
      const badPart = await fetch(u2.value.url, { method: "PUT", body: two.subarray(0, 100) });
      assert.equal(badPart.status, 400);
      // Correct length succeeds
      const r2 = await fetch(u2.value.url, { method: "PUT", body: two });
      assert.equal(r2.status, 200);
      const etag2 = r2.headers.get("etag")!;

      // Earlier value still readable before completion
      const stillOld = await s.get(k);
      assert.equal(stillOld.ok && new TextDecoder().decode(stillOld.value), "old");

      // Invalid completion (parts out of order, mismatched tag) leaves upload open
      const outOfOrder = await completeUpload(s, up, [
        { number: 2, etag: etag2 },
        { number: 1, etag: etag1 },
      ]);
      assert.equal(!outOfOrder.ok && outOfOrder.error.kind, "invalid-argument");

      // Valid completion (bare ETag also accepted)
      const done = await completeUpload(s, up, [
        { number: 1, etag: etag1 },
        { number: 2, etag: etag2.replace(/"/g, "") },
        p3.value,
      ]);
      assert.equal(done.ok, true);
      assert.equal(done.ok && done.value, one.byteLength + two.byteLength + three.byteLength);

      const opened = await openStream(s, k);
      assert.equal(opened.ok && opened.value?.contentType, "video/mp4");
      assert.equal(opened.ok && opened.value?.size, one.byteLength + two.byteLength + three.byteLength);
      if (opened.ok && opened.value) {
        const bytes = await readAll(opened.value.body);
        assert.deepEqual(bytes.subarray(0, one.byteLength), one);
        assert.deepEqual(bytes.subarray(one.byteLength, one.byteLength + two.byteLength), two);
        assert.deepEqual(bytes.subarray(one.byteLength + two.byteLength), three);
      }

      // Completing again -> upload-not-found
      const again = await completeUpload(s, up, [{ number: 1, etag: etag1 }]);
      assert.equal(!again.ok && again.error.kind, "upload-not-found");

      // Over maxStreamBytes (5+5+3 = 13 MiB > 12 MiB) refused at completion and upload aborted
      const overUpRes = await startUpload(s, uniqueKey("over.bin"));
      assert.equal(overUpRes.ok, true);
      if (overUpRes.ok) {
        const ou = overUpRes.value;
        const op1 = await writePart(s, ou, 1, new Uint8Array(MIN_PART_BYTES), MIN_PART_BYTES);
        const op2 = await writePart(s, ou, 2, new Uint8Array(MIN_PART_BYTES), MIN_PART_BYTES);
        const op3 = await writePart(s, ou, 3, new Uint8Array(3 * 1024 * 1024), 3 * 1024 * 1024);
        assert.equal(op1.ok && op2.ok && op3.ok, true);
        if (op1.ok && op2.ok && op3.ok) {
          const overDone = await completeUpload(s, ou, [op1.value, op2.value, op3.value]);
          assert.equal(!overDone.ok && overDone.error.kind, "invalid-argument");
          const afterAbort = await completeUpload(s, ou, [op1.value, op2.value]);
          assert.equal(!afterAbort.ok && afterAbort.error.kind, "upload-not-found");
        }
      }

      // abortUploadsBefore
      const staleUp = await startUpload(s, uniqueKey("stale.bin"));
      assert.equal(staleUp.ok, true);
      const past = instantFromMillis(instantToMillis(harness.clock.now()) - 3_600_000);
      const zeroAborted = await abortUploadsBefore(s, past);
      assert.equal(zeroAborted.ok && zeroAborted.value, 0);

      const future = instantFromMillis(instantToMillis(harness.clock.now()) + 3_600_000);
      const oneAborted = await abortUploadsBefore(s, future);
      assert.equal(oneAborted.ok && oneAborted.value, 1);

      // Invalid part numbers / expiry edge
      assert.equal((await readUrl(s, k, { expiresMs: MAX_URL_EXPIRY_MS })).ok, true);
      if (staleUp.ok) {
        assert.equal((await writePart(s, staleUp.value, MAX_PARTS + 1, new Uint8Array(1), 1)).ok, false);
      }
    });
  });
}

runDriverContractSuite("memory", async () => ({
  factory: memoryStore({ maxBytes: LIMIT_BYTES, maxStreamBytes: STREAM_LIMIT_BYTES }),
}));

runDriverContractSuite("folder", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "seroni-obj-contract-"));
  return {
    factory: folderStore(dir, { maxBytes: LIMIT_BYTES, maxStreamBytes: STREAM_LIMIT_BYTES }),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
});

describe("folder driver security & env restrictions", () => {
  it("allows folder store only in local and test environments", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "seroni-obj-env-"));
    try {
      assert.equal((await FolderObjectStore.open("s", dir, "local")).ok, true);
      assert.equal((await FolderObjectStore.open("s", dir, "test")).ok, true);

      const prod = await FolderObjectStore.open("s", dir, "production");
      assert.equal(prod.ok, false);
      if (!prod.ok) assert.ok(prod.error.includes("local or test"));

      const staging = await FolderObjectStore.open("s", dir, "staging");
      assert.equal(staging.ok, false);

      const rel = await FolderObjectStore.open("s", "relative/path", "local");
      assert.equal(rel.ok, false);
      if (!rel.ok) assert.ok(rel.error.includes("absolute"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a stream is read from the file as fast as its reader takes it", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "seroni-obj-slow-"));
    try {
      const opened = await FolderObjectStore.open("slow", dir, "test");
      assert.ok(opened.ok);
      const size = 4 * 1024 * 1024;
      assert.ok((await opened.value.put("big.bin", new Uint8Array(size).fill(7))).ok);
      const stream = await opened.value.openStream("big.bin");
      assert.ok(stream.ok && stream.value);
      const reader = stream.value.body.getReader();
      const first = await reader.read();
      await new Promise((resolve) => setTimeout(resolve, 100));
      // Nobody asked for more: the rest is still in the file, so cutting the file short shows.
      await truncate(path.join(dir, "big.bin"), 1024 * 1024);
      let total = first.value?.byteLength ?? 0;
      for (let next = await reader.read(); !next.done; next = await reader.read()) total += next.value.byteLength;
      assert.ok(total < size, `${total} bytes were read ahead`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses symlink escape outside folder root and corrupted content-type files", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "seroni-obj-sec-"));
    const outsideDir = await mkdtemp(path.join(os.tmpdir(), "seroni-obj-outside-"));
    try {
      const secretFile = path.join(outsideDir, "secret.txt");
      await writeFile(secretFile, "top-secret");

      const storeRes = await FolderObjectStore.open("local-store", dir, "test");
      assert.equal(storeRes.ok, true);
      if (!storeRes.ok) return;
      const store = storeRes.value;

      // Symlink pointing outside root
      await symlink(secretFile, path.join(dir, "escape.txt"));
      const readEscape = await store.get("escape.txt");
      assert.equal(readEscape.ok, false);
      if (!readEscape.ok) assert.equal(readEscape.error.kind, "store-failure");

      // Symlink directory pointing outside root
      await symlink(outsideDir, path.join(dir, "extdir"));
      const readDirEscape = await store.get("extdir/secret.txt");
      assert.equal(readDirEscape.ok, false);
      if (!readDirEscape.ok) assert.equal(readDirEscape.error.kind, "store-failure");

      const writeDirEscape = await store.put("extdir/pwned.txt", new Uint8Array([1]));
      assert.equal(writeDirEscape.ok, false);
      if (!writeDirEscape.ok) assert.equal(writeDirEscape.error.kind, "store-failure");

      // Corrupted hidden content-type file -> store-failure (not guessed)
      assert.equal((await store.put("good.txt", new TextEncoder().encode("hi"))).ok, true);
      await writeFile(path.join(dir, ".good.txt.content-type"), "not a media type\r\n");
      const corrupt = await store.getObject("good.txt");
      assert.equal(corrupt.ok, false);
      if (!corrupt.ok) assert.equal(corrupt.error.kind, "store-failure");
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });
});

describe("client scoping", () => {
  it("isolates tenants under clients/<clientId>/ across whole, list, stream, and multipart ops", async () => {
    const h = await createServedHarness(memoryStore());
    try {
      const ctxA = createContext({
        client: ClientId.of("acme"),
        correlation: CorrelationId.of("01J00000000000000000000001"),
      });
      const ctxB = createContext({
        client: ClientId.of("acme-2"),
        correlation: CorrelationId.of("01J00000000000000000000002"),
      });

      const storeA = clientScopedStore(h.store, ctxA);
      const storeB = clientScopedStore(h.store, ctxB);
      assert.equal(storeA.ok && storeB.ok, true);
      if (!storeA.ok || !storeB.ok) return;

      assert.equal((await storeA.value.put("docs/a.txt", new TextEncoder().encode("alpha"))).ok, true);
      assert.equal((await storeB.value.put("docs/a.txt", new TextEncoder().encode("beta"))).ok, true);

      // Underlying store holds disjoint keys
      const rawA = await h.store.get("clients/acme/docs/a.txt");
      const rawB = await h.store.get("clients/acme-2/docs/a.txt");
      assert.equal(rawA.ok && new TextDecoder().decode(rawA.value), "alpha");
      assert.equal(rawB.ok && new TextDecoder().decode(rawB.value), "beta");

      // Listing on acme does NOT leak acme-2 (trailing slash prevents prefix collision)
      const listA = await listObjects(storeA.value);
      assert.equal(listA.ok, true);
      assert.deepEqual(
        listA.ok && listA.value.entries.map((e) => e.key),
        ["docs/a.txt"],
      );

      // Escaping attempts refused
      const escape = await storeA.value.get("../acme-2/docs/a.txt");
      assert.equal(!escape.ok && escape.error.kind, "invalid-argument");

      // Multipart upload on scoped store
      const up = await startUpload(storeA.value, "uploads/file.bin");
      assert.equal(up.ok, true);
      if (up.ok) {
        assert.equal(up.value.key, "uploads/file.bin");
        const p = await writePart(storeA.value, up.value, 1, new TextEncoder().encode("hi"), 2);
        assert.equal(p.ok, true);
        if (p.ok) {
          assert.equal((await completeUpload(storeA.value, up.value, [p.value])).ok, true);
          const got = await storeA.value.get("uploads/file.bin");
          assert.equal(got.ok && new TextDecoder().decode(got.value), "hi");
        }
      }

      // abortUploadsBefore refused on scoped view for tenant safety
      const bulkAbort = await abortUploadsBefore(storeA.value, h.clock.now());
      assert.equal(!bulkAbort.ok && bulkAbort.error.kind, "unsupported");
    } finally {
      await h.close();
    }
  });
});
