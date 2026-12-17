import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { ClientId, instantFromMillis, instantToMillis } from "@seroni/core";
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
  sha256Hex,
  startUpload,
  verifyHeaderSigV4Request,
  verifyPresignedS3Request,
  writePart,
  writeStream,
  writeUrl,
  type AwsCredentials,
} from "../src/index.ts";

const TEST_CREDS: AwsCredentials = {
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
};
const TEST_REGION = "us-east-1";
const TEST_BUCKET = "acme-archive";

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function md5Etag(data: Uint8Array): string {
  return `"${createHash("md5").update(data).digest("hex")}"`;
}

interface MockUpload {
  readonly key: string;
  readonly contentType: string;
  readonly initiatedIso: string;
  readonly parts: Map<number, Uint8Array>;
}

interface MockS3Server {
  readonly endpoint: string;
  readonly objects: Map<string, { data: Uint8Array; contentType: string; etag: string }>;
  readonly uploads: Map<string, MockUpload>;
  readonly clock: FakeClock;
  verifiedRequests: number;
  verifiedPresigned: number;
  close(): Promise<void>;
}

async function startMockS3(clock: FakeClock, bucket = TEST_BUCKET): Promise<MockS3Server> {
  const objects = new Map<string, { data: Uint8Array; contentType: string; etag: string }>();
  const uploads = new Map<string, MockUpload>();
  let nextUploadSeq = 0;

  const state = {
    verifiedRequests: 0,
    verifiedPresigned: 0,
  };

  const sendXmlError = (res: http.ServerResponse, status: number, code: string, msg: string) => {
    res.statusCode = status;
    res.setHeader("Content-Type", "application/xml");
    res.end(`<Error><Code>${xmlEscape(code)}</Code><Message>${xmlEscape(msg)}</Message></Error>`);
  };

  const server = http.createServer(async (req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    const host = req.headers.host ?? "127.0.0.1";
    const fullUrl = new URL(`http://${host}${req.url ?? "/"}`);

    const chunks: Buffer[] = [];
    if (method !== "GET" && method !== "HEAD") {
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      }
    }
    const body = new Uint8Array(Buffer.concat(chunks));

    const headerMap: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      headerMap[k.toLowerCase()] = Array.isArray(v) ? v.join(",") : v;
    }

    // Verify SigV4 (presigned or Authorization header)
    if (fullUrl.searchParams.has("X-Amz-Signature")) {
      // Ensure content-length is available for presigned PUT verification
      if (method === "PUT" && headerMap["content-length"] === undefined) {
        headerMap["content-length"] = String(body.byteLength);
      }
      const errCode = verifyPresignedS3Request({
        method,
        url: fullUrl,
        headers: headerMap,
        region: TEST_REGION,
        credentials: TEST_CREDS,
        clock,
      });
      if (errCode) {
        sendXmlError(res, 403, errCode, "presigned request rejected");
        return;
      }
      state.verifiedPresigned++;
    } else {
      const payloadHash = sha256Hex(body);
      const errCode = verifyHeaderSigV4Request({
        method,
        url: fullUrl,
        headers: headerMap,
        payloadHash,
        region: TEST_REGION,
        credentials: TEST_CREDS,
      });
      if (errCode) {
        sendXmlError(res, 403, errCode, "signature mismatch");
        return;
      }
      state.verifiedRequests++;
    }

    // Path-style parsing: /<bucket> or /<bucket>/<key>
    const decodedPath = decodeURIComponent(fullUrl.pathname).replace(/^\/+/, "");
    const slash = decodedPath.indexOf("/");
    const reqBucket = slash < 0 ? decodedPath : decodedPath.slice(0, slash);
    const key = slash < 0 ? "" : decodedPath.slice(slash + 1);

    if (reqBucket !== bucket) {
      sendXmlError(res, 404, "NoSuchBucket", "bucket does not exist");
      return;
    }

    // Bucket-level operations
    if (key === "") {
      if (method === "HEAD") {
        res.statusCode = 200;
        res.end();
        return;
      }
      if (method === "GET" && fullUrl.searchParams.has("uploads")) {
        const prefix = fullUrl.searchParams.get("prefix") ?? "";
        let xml = "<ListMultipartUploadsResult><IsTruncated>false</IsTruncated>";
        for (const [id, u] of uploads.entries()) {
          if (u.key.startsWith(prefix)) {
            xml += `<Upload><Key>${xmlEscape(u.key)}</Key><UploadId>${xmlEscape(id)}</UploadId><Initiated>${u.initiatedIso}</Initiated></Upload>`;
          }
        }
        xml += "</ListMultipartUploadsResult>";
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/xml");
        res.end(xml);
        return;
      }
      if (method === "GET") {
        const prefix = fullUrl.searchParams.get("prefix") ?? "";
        const startAfter = fullUrl.searchParams.get("start-after") ?? "";
        const maxKeys = Number(fullUrl.searchParams.get("max-keys") ?? "1000") || 1000;
        const keys = [...objects.keys()]
          .filter((k) => k.startsWith(prefix) && k > startAfter)
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        const truncated = keys.length > maxKeys;
        const page = truncated ? keys.slice(0, maxKeys) : keys;
        let xml = `<ListBucketResult><IsTruncated>${truncated ? "true" : "false"}</IsTruncated>`;
        for (const k of page) {
          const obj = objects.get(k)!;
          xml += `<Contents><Key>${xmlEscape(k)}</Key><Size>${obj.data.byteLength}</Size></Contents>`;
        }
        xml += "</ListBucketResult>";
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/xml");
        res.end(xml);
        return;
      }
    }

    // Multipart operations
    if (fullUrl.searchParams.has("uploads") && method === "POST") {
      const id = `upload-${++nextUploadSeq}`;
      uploads.set(id, {
        key,
        contentType: headerMap["content-type"] ?? DEFAULT_CONTENT_TYPE,
        initiatedIso: new Date(instantToMillis(clock.now())).toISOString(),
        parts: new Map(),
      });
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/xml");
      res.end(
        `<InitiateMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${xmlEscape(key)}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
      );
      return;
    }

    if (fullUrl.searchParams.has("uploadId")) {
      const id = fullUrl.searchParams.get("uploadId")!;
      const up = uploads.get(id);
      if (!up || up.key !== key) {
        sendXmlError(res, 404, "NoSuchUpload", "no such upload");
        return;
      }
      if (method === "PUT") {
        const pn = Number(fullUrl.searchParams.get("partNumber") ?? "0");
        if (!Number.isInteger(pn) || pn < 1 || pn > 10_000) {
          sendXmlError(res, 400, "InvalidArgument", "bad partNumber");
          return;
        }
        up.parts.set(pn, body);
        res.statusCode = 200;
        res.setHeader("ETag", md5Etag(body));
        res.end();
        return;
      }
      if (method === "GET") {
        const sorted = [...up.parts.entries()].sort((a, b) => a[0] - b[0]);
        let xml = "<ListPartsResult><IsTruncated>false</IsTruncated>";
        for (const [pn, data] of sorted) {
          xml += `<Part><PartNumber>${pn}</PartNumber><ETag>${xmlEscape(md5Etag(data))}</ETag><Size>${data.byteLength}</Size></Part>`;
        }
        xml += "</ListPartsResult>";
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/xml");
        res.end(xml);
        return;
      }
      if (method === "DELETE") {
        uploads.delete(id);
        res.statusCode = 204;
        res.end();
        return;
      }
      if (method === "POST") {
        const xmlBody = new TextDecoder().decode(body);
        const partMatches = [...xmlBody.matchAll(/<Part><PartNumber>(\d+)<\/PartNumber><ETag>([^<]+)<\/ETag><\/Part>/g)];
        if (partMatches.length === 0) {
          sendXmlError(res, 400, "MalformedXML", "empty parts");
          return;
        }
        const combinedParts: Uint8Array[] = [];
        let total = 0;
        for (let i = 0; i < partMatches.length; i++) {
          const pn = Number(partMatches[i]![1]);
          const tag = partMatches[i]![2]!.replace(/&quot;/g, '"').replace(/^"|"$/g, "");
          const stored = up.parts.get(pn);
          if (!stored || md5Etag(stored).replace(/^"|"$/g, "") !== tag) {
            sendXmlError(res, 400, "InvalidPart", "tag mismatch");
            return;
          }
          if (i < partMatches.length - 1 && stored.byteLength < MIN_PART_BYTES) {
            sendXmlError(res, 400, "EntityTooSmall", "part too small");
            return;
          }
          combinedParts.push(stored);
          total += stored.byteLength;
        }
        const combined = new Uint8Array(total);
        let off = 0;
        for (const p of combinedParts) {
          combined.set(p, off);
          off += p.byteLength;
        }
        objects.set(key, {
          data: combined,
          contentType: up.contentType,
          etag: md5Etag(combined),
        });
        uploads.delete(id);
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/xml");
        res.end(
          `<CompleteMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${xmlEscape(key)}</Key><ETag>"completed"</ETag></CompleteMultipartUploadResult>`,
        );
        return;
      }
    }

    // Object operations
    if (method === "PUT") {
      const ct = headerMap["content-type"] ?? DEFAULT_CONTENT_TYPE;
      const etag = md5Etag(body);
      objects.set(key, { data: body, contentType: ct, etag });
      res.statusCode = 200;
      res.setHeader("ETag", etag);
      res.end();
      return;
    }

    if (method === "GET" || method === "HEAD") {
      const obj = objects.get(key);
      if (!obj) {
        sendXmlError(res, 404, "NoSuchKey", "key not found");
        return;
      }
      let outBytes = obj.data;
      let status = 200;
      const rangeHeader = headerMap["range"];
      if (rangeHeader) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
        if (!m) {
          sendXmlError(res, 416, "InvalidRange", "bad range");
          return;
        }
        const start = Number(m[1]);
        const end = m[2] ? Math.min(Number(m[2]), obj.data.byteLength - 1) : obj.data.byteLength - 1;
        if (start >= obj.data.byteLength || end < start) {
          sendXmlError(res, 416, "InvalidRange", "range out of bounds");
          return;
        }
        outBytes = obj.data.subarray(start, end + 1);
        status = 206;
      }
      res.statusCode = status;
      res.setHeader("Content-Type", obj.contentType);
      res.setHeader("Content-Length", String(outBytes.byteLength));
      res.setHeader("ETag", obj.etag);
      const disp = fullUrl.searchParams.get("response-content-disposition");
      if (disp) {
        res.setHeader("Content-Disposition", disp);
      }
      if (method === "HEAD") {
        res.end();
      } else {
        res.end(Buffer.from(outBytes));
      }
      return;
    }

    if (method === "DELETE") {
      objects.delete(key);
      res.statusCode = 204;
      res.end();
      return;
    }

    res.statusCode = 405;
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return {
    endpoint: `http://127.0.0.1:${addr.port}`,
    objects,
    uploads,
    clock,
    get verifiedRequests() {
      return state.verifiedRequests;
    },
    set verifiedRequests(v: number) {
      state.verifiedRequests = v;
    },
    get verifiedPresigned() {
      return state.verifiedPresigned;
    },
    set verifiedPresigned(v: number) {
      state.verifiedPresigned = v;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((e) => (e ? reject(e) : resolve()));
      }),
  };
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

describe("S3 driver with AWS SigV4 verification", () => {
  let mock: MockS3Server;
  let store: S3ObjectStore;

  before(async () => {
    const clock = FakeClock.atIso("2026-12-03T10:00:00Z");
    mock = await startMockS3(clock);
    const created = await S3ObjectStore.create("archive", TEST_BUCKET, {
      prefix: "ingest/sets",
      region: TEST_REGION,
      endpoint: mock.endpoint,
      credentials: TEST_CREDS,
      maxBytes: 4096,
      maxStreamBytes: 12 * 1024 * 1024,
      clock,
    });
    assert.equal(created.ok, true);
    if (!created.ok) throw new Error(created.error);
    store = created.value;
  });

  after(async () => {
    await mock.close();
  });

  it("verifies HeadBucket at startup and fails on missing bucket unless verifyAtStartup=false", async () => {
    const missing = await S3ObjectStore.create("bad", "no-such-bucket", {
      region: TEST_REGION,
      endpoint: mock.endpoint,
      credentials: TEST_CREDS,
      clock: mock.clock,
    });
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.ok(missing.error.includes("no-such-bucket"));

    const skipped = await S3ObjectStore.create("skipped", "no-such-bucket", {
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
    const fakeFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      const h = new Headers(init?.headers);
      capturedAuth = h.get("authorization") ?? "";
      return new Response(null, { status: 200 });
    };
    const vhRes = await S3ObjectStore.create("vh", "my-prod-bucket", {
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
    const res = await S3ObjectStore.create("stub", bucket, {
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

    const s3Res = await S3ObjectStore.create("from-secrets", TEST_BUCKET, {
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
