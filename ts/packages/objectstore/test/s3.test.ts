import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ClientId, instantFromMillis, instantToMillis, memoryEnvironment } from "@seroni/core";
import { SecretResolver, memorySecretStore } from "@seroni/secrets";
import { FakeClock } from "@seroni/testing";
import {
  DEFAULT_CONTENT_TYPE,
  MIN_PART_BYTES,
  S3ObjectStore,
  abortUpload,
  abortUploadsBefore,
  completeUpload,
  headObject,
  listObjects,
  openStream,
  partUrl,
  readUrl,
  secretStoreCredentialsProvider,
  startUpload,
  writePart,
  writeStream,
  writeUrl,
  type S3StoreOptions,
} from "../src/index.ts";
import { fetchOf } from "./fetch-fake.ts";
import { TEST_BUCKET, TEST_CREDS, TEST_REGION, startMockS3, type MockS3Server } from "./mock-s3.ts";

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

/** A store that never sees the AWS settings and files of the machine the tests run on. */
function createStore(name: string, bucket: string, opts: S3StoreOptions) {
  return S3ObjectStore.create(name, bucket, opts, memoryEnvironment({}));
}

describe("S3 driver with AWS SigV4 verification", () => {
  let mock: MockS3Server;
  let store: S3ObjectStore;

  before(async () => {
    const clock = FakeClock.atIso("2026-12-03T10:00:00Z");
    mock = await startMockS3(clock);
    const created = await createStore("archive", TEST_BUCKET, {
      prefix: "ingest/sets",
      region: TEST_REGION,
      endpoint: mock.endpoint,
      credentials: TEST_CREDS,
      maxBytes: 4096,
      maxStreamBytes: 12 * 1024 * 1024,
      clock,
    });
    if (!created.ok) throw new Error(created.error);
    store = created.value;
  });

  after(async () => {
    await mock.close();
  });

  it("verifies HeadBucket at startup and fails on missing bucket unless verifyAtStartup=false", async () => {
    const missing = await createStore("bad", "no-such-bucket", {
      region: TEST_REGION,
      endpoint: mock.endpoint,
      credentials: TEST_CREDS,
      clock: mock.clock,
    });
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.ok(missing.error.includes("no-such-bucket"));

    const skipped = await createStore("skipped", "no-such-bucket", {
      region: TEST_REGION,
      endpoint: mock.endpoint,
      credentials: TEST_CREDS,
      verifyAtStartup: false,
      clock: mock.clock,
    });
    assert.equal(skipped.ok, true);
  });

  it("supports virtual-hosted-style URLs when forcePathStyle is false and no endpoint is set", async () => {
    let capturedUrl = "";
    let capturedAuth = "";
    const fakeFetch: typeof fetch = fetchOf(async (input, init) => {
      capturedUrl = String(input);
      const h = new Headers(init?.headers);
      capturedAuth = h.get("authorization") ?? "";
      return new Response(null, { status: 200 });
    });
    const vhRes = await createStore("vh", "my-prod-bucket", {
      region: "eu-west-1",
      credentials: TEST_CREDS,
      verifyAtStartup: false,
      fetchFn: fakeFetch,
      clock: mock.clock,
    });
    assert.equal(vhRes.ok, true);
    if (!vhRes.ok) return;

    const putRes = await vhRes.value.put("hello/world.txt", new TextEncoder().encode("hi"));
    assert.equal(putRes.ok, true);
    assert.equal(capturedUrl, "https://my-prod-bucket.s3.eu-west-1.amazonaws.com/hello/world.txt");
    assert.ok(capturedAuth.startsWith("AWS4-HMAC-SHA256 Credential="));
    assert.ok(capturedAuth.includes("/eu-west-1/s3/aws4_request"));
  });

  async function answering(answer: (method: string, url: string) => Response, bucket = "acme-files") {
    const urls: string[] = [];
    const res = await createStore("stub", bucket, {
      region: "eu-west-1",
      credentials: TEST_CREDS,
      verifyAtStartup: false,
      fetchFn: (async (input, init) => {
        urls.push(String(input));
        return answer(init?.method ?? "GET", String(input));
      }) as typeof fetch,
      clock: mock.clock,
    });
    assert.ok(res.ok);
    return { store: res.value, urls };
  }

  it("a missing bucket is a failure, not a missing value", async () => {
    const { store } = await answering(
      () => new Response("<Error><Code>NoSuchBucket</Code><Message>gone</Message></Error>", { status: 404 }),
    );
    for (const r of [await store.get("a.txt"), await store.openStream("a.txt"), await store.delete("a.txt")]) {
      assert.ok(!r.ok && r.error.kind === "store-failure" && r.error.message.includes("NoSuchBucket"));
    }
  });

  it("a completion that fails inside a 200 answer is a failure", async () => {
    const tag = '"0123"';
    const { store } = await answering((method, url) => {
      if (method === "GET" && url.includes("uploadId=")) {
        return new Response(
          `<ListPartsResult><IsTruncated>false</IsTruncated><Part><PartNumber>1</PartNumber><ETag>${tag}</ETag><Size>3</Size></Part></ListPartsResult>`,
        );
      }
      return new Response(
        '<?xml version="1.0" encoding="UTF-8"?>\n\n<Error><Code>InternalError</Code><Message>try again</Message></Error>',
      );
    });
    const done = await store.completeUpload({ key: "a.bin", id: "u1" }, [{ number: 1, etag: tag }]);
    assert.ok(!done.ok && done.error.kind === "store-failure" && done.error.message.includes("InternalError"));
  });

  it("a bucket name with a dot is addressed in the path, as the AWS SDKs do", async () => {
    const { store, urls } = await answering(() => new Response(null), "files.acme");
    assert.ok((await store.put("a.txt", new Uint8Array([1]))).ok);
    assert.deepEqual(urls, ["https://s3.eu-west-1.amazonaws.com/files.acme/a.txt"]);
  });

  it("put/get/head/delete with prefix isolation and binary/octet-stream normalization", async () => {
    const payload = new TextEncoder().encode('{"ok":true}');
    assert.equal((await store.putObject("2026/a.json", payload, "application/json")).ok, true);
    assert.ok(mock.objects.has("ingest/sets/2026/a.json"));

    const got = await store.getObject("2026/a.json");
    assert.equal(got.ok, true);
    assert.deepEqual(got.ok && got.value?.content, payload);
    assert.equal(got.ok && got.value?.contentType, "application/json");
    assert.ok(got.ok && got.value?.etag?.startsWith('"'));

    const meta = await headObject(store, "2026/a.json");
    assert.equal(meta.ok && meta.value?.size, payload.byteLength);
    assert.equal(meta.ok && meta.value?.contentType, "application/json");

    // Simulate S3 returning binary/octet-stream -> normalized to application/octet-stream
    mock.objects.set("ingest/sets/2026/raw.bin", {
      data: new Uint8Array([1, 2, 3]),
      contentType: "binary/octet-stream",
      etag: '"raw"',
    });
    const rawGot = await store.getObject("2026/raw.bin");
    assert.equal(rawGot.ok && rawGot.value?.contentType, DEFAULT_CONTENT_TYPE);

    assert.equal((await store.delete("2026/a.json")).ok, true);
    const absent = await store.get("2026/a.json");
    assert.equal(absent.ok && absent.value, undefined);
    assert.ok(mock.verifiedRequests > 0);
  });

  it("presigned read and write URLs pass SigV4 verification and enforce type, length, and expiry", async () => {
    const k = "signed/photo.jpg";
    const data = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);

    const wRes = await writeUrl(store, k, {
      contentType: "image/jpeg",
      size: data.byteLength,
      expiresMs: 120_000,
    });
    assert.equal(wRes.ok, true);
    if (!wRes.ok) return;
    assert.equal(wRes.value.headers["Content-Type"], "image/jpeg");

    // Wrong Content-Type rejected by SigV4 signature mismatch
    const wrongCt = await fetch(wRes.value.url, {
      method: "PUT",
      headers: { "Content-Type": "text/plain" },
      body: data,
    });
    assert.equal(wrongCt.status, 403);

    // Wrong Content-Length rejected by SigV4 signature mismatch
    const wrongLen = await fetch(wRes.value.url, {
      method: "PUT",
      headers: { "Content-Type": "image/jpeg" },
      body: data.subarray(0, 4),
    });
    assert.equal(wrongLen.status, 403);

    // Exact PUT succeeds
    const goodPut = await fetch(wRes.value.url, {
      method: "PUT",
      headers: wRes.value.headers,
      body: data,
    });
    assert.equal(goodPut.status, 200);

    // Presigned read with download name
    const rRes = await readUrl(store, k, { downloadAs: "my-photo.jpg", expiresMs: 60_000 });
    assert.equal(rRes.ok, true);
    if (!rRes.ok) return;

    const getResp = await fetch(rRes.value.url);
    assert.equal(getResp.status, 200);
    assert.equal(getResp.headers.get("content-type"), "image/jpeg");
    assert.equal(getResp.headers.get("content-disposition"), 'attachment; filename="my-photo.jpg"');
    assert.deepEqual(new Uint8Array(await getResp.arrayBuffer()), data);

    // Expired presigned URL returns 403
    mock.clock.advanceMs(60_000);
    const expiredResp = await fetch(rRes.value.url);
    assert.equal(expiredResp.status, 403);
    assert.ok(mock.verifiedPresigned >= 2);
  });

  it("streaming > 8 MiB uses automatic S3 multipart upload and supports byte range reads", async () => {
    const k = "streams/large.bin";
    const big = new Uint8Array(9 * 1024 * 1024); // 9 MiB (> 8 MiB single part)
    for (let i = 0; i < big.byteLength; i += 4096) {
      big[i] = (i >>> 12) & 0xff;
    }

    const writeRes = await writeStream(store, k, big, { contentType: "application/x-tar" });
    assert.equal(writeRes.ok, true);

    // Whole get fails because > maxBytes (4096)
    const tooBig = await store.get(k);
    assert.equal(!tooBig.ok && tooBig.error.kind, "store-failure");

    // Full streamed read succeeds
    const opened = await openStream(store, k);
    assert.equal(opened.ok && opened.value?.size, big.byteLength);
    assert.equal(opened.ok && opened.value?.contentType, "application/x-tar");
    if (opened.ok && opened.value) {
      assert.deepEqual(await readAll(opened.value.body), big);
    }

    // Range read succeeds (206 Partial Content)
    const ranged = await openStream(store, k, { range: { start: 4096, end: 4105 } });
    assert.equal(ranged.ok && ranged.value?.size, 10);
    if (ranged.ok && ranged.value) {
      assert.deepEqual(await readAll(ranged.value.body), big.subarray(4096, 4106));
    }
  });

  it("listing paginates and skips invalid keys placed externally in the bucket", async () => {
    await store.put("list/a", new Uint8Array([1]));
    await store.put("list/b", new Uint8Array([2, 3]));
    await store.put("list/c", new Uint8Array([4, 5, 6]));
    // Two external objects with invalid keys sort before list/a ('.' < 'a');
    // S3 returns them on the first raw page (max-keys=2), so listPage must skip them and loop.
    mock.objects.set("ingest/sets/list/.hidden-1", {
      data: new Uint8Array([9]),
      contentType: DEFAULT_CONTENT_TYPE,
      etag: '"ext1"',
    });
    mock.objects.set("ingest/sets/list/.hidden-2", {
      data: new Uint8Array([9]),
      contentType: DEFAULT_CONTENT_TYPE,
      etag: '"ext2"',
    });

    const p1 = await listObjects(store, { prefix: "list/", limit: 2 });
    assert.equal(p1.ok, true);
    if (!p1.ok) return;
    assert.deepEqual(
      p1.value.entries.map((e) => e.key),
      ["list/a", "list/b"],
    );
    assert.equal(p1.value.next, "list/b");

    const p2 = await listObjects(store, { prefix: "list/", after: p1.value.next, limit: 2 });
    assert.equal(p2.ok, true);
    if (!p2.ok) return;
    assert.deepEqual(
      p2.value.entries.map((e) => e.key),
      ["list/c"],
    );
    assert.equal(p2.value.next, "");
  });

  it("multipart upload via partUrl, writePart, completeUpload, abortUpload, and abortUploadsBefore", async () => {
    const k = "multi/clip.mp4";
    const part1 = new Uint8Array(MIN_PART_BYTES).fill(0x11);
    const part2 = new Uint8Array(256).fill(0x22);

    const upRes = await startUpload(store, k, { contentType: "video/mp4" });
    assert.equal(upRes.ok, true);
    if (!upRes.ok) return;
    const up = upRes.value;

    // Upload part 1 via presigned part URL
    const puRes = await partUrl(store, up, 1, { size: part1.byteLength });
    assert.equal(puRes.ok, true);
    if (!puRes.ok) return;
    const put1 = await fetch(puRes.value.url, { method: "PUT", body: part1 });
    assert.equal(put1.status, 200);
    const etag1 = put1.headers.get("etag")!;

    // Write part 2 via writePart
    const p2Res = await writePart(store, up, 2, part2, part2.byteLength);
    assert.equal(p2Res.ok, true);
    if (!p2Res.ok) return;

    const done = await completeUpload(store, up, [
      { number: 1, etag: etag1 },
      p2Res.value,
    ]);
    assert.equal(done.ok && done.value, part1.byteLength + part2.byteLength);

    const opened = await openStream(store, k);
    assert.equal(opened.ok && opened.value?.size, part1.byteLength + part2.byteLength);
    if (opened.ok && opened.value) await opened.value.close();

    // Abort & abortUploadsBefore
    const stale = await startUpload(store, "multi/stale.bin");
    assert.equal(stale.ok, true);
    const cutoff = instantFromMillis(instantToMillis(mock.clock.now()) + 60_000);
    const abortedCount = await abortUploadsBefore(store, cutoff);
    assert.equal(abortedCount.ok && abortedCount.value, 1);

    if (stale.ok) {
      assert.equal((await abortUpload(store, stale.value)).ok, true);
    }
  });

  it("resolves S3 credentials cleanly from @seroni/secrets SecretResolver", async () => {
    const memSecrets = memorySecretStore();
    const client = ClientId.of("acme");
    memSecrets.set(client, "s3-access-key", TEST_CREDS.accessKeyId);
    memSecrets.set(client, "s3-secret-key", TEST_CREDS.secretAccessKey);
    const resolver = new SecretResolver({ stores: { mem: memSecrets } });

    const s3Res = await createStore("from-secrets", TEST_BUCKET, {
      region: TEST_REGION,
      endpoint: mock.endpoint,
      credentials: secretStoreCredentialsProvider(resolver, client, {
        accessKeyIdRef: "s3-access-key",
        secretAccessKeyRef: "s3-secret-key",
      }),
      clock: mock.clock,
    });
    assert.equal(s3Res.ok, true);
    if (!s3Res.ok) return;
    assert.equal((await s3Res.value.put("via-secrets.txt", new TextEncoder().encode("ok"))).ok, true);
  });
});
