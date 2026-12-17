import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";
import { inspect } from "node:util";
import { instantFromMillis } from "@seroni/core";
import { FakeClock, readConformanceJson } from "@seroni/testing";
import {
  DEFAULT_URL_EXPIRY_MS,
  MAX_DOWNLOAD_NAME_LENGTH,
  MAX_PARTS,
  MAX_URL_EXPIRY_MS,
  MIN_PART_BYTES,
  MIN_URL_EXPIRY_MS,
  SignedUrl,
  UrlSigner,
  bareETag,
  checkContentType,
  checkDownloadName,
  checkExpiryMs,
  checkKey,
  checkPartArgs,
  checkParts,
  checkPrefix,
  checkUpload,
  isValidBucketName,
  isValidStoreName,
  parseSigningKeys,
} from "../src/index.ts";

interface KeyVector {
  readonly key: string;
  readonly repeat?: string;
  readonly length?: number;
  readonly valid: boolean;
}

interface KeyVectorFile {
  readonly description: string;
  readonly cases: readonly KeyVector[];
}

function expandKey(v: KeyVector): string {
  if (v.repeat !== undefined && v.length !== undefined) {
    let out = "";
    while (out.length < v.length) {
      out += v.repeat;
    }
    return out.slice(0, v.length);
  }
  return v.key;
}

describe("objectstore conformance vectors", () => {
  it("matches every vector in conformance/objectstore/keys.json (47 cases)", () => {
    const file = readConformanceJson<KeyVectorFile>("objectstore/keys.json");
    assert.equal(file.cases.length, 47);

    for (const vec of file.cases) {
      const candidate = expandKey(vec);
      const res = checkKey(candidate);
      assert.equal(
        res.ok,
        vec.valid,
        `key vector ${JSON.stringify(vec.key)} (len=${candidate.length}): expected valid=${vec.valid}, got ok=${res.ok}`,
      );
      if (!res.ok) {
        assert.equal(res.error.kind, "invalid-argument");
      }
    }
  });

  it("validates content types according to contract section 1", () => {
    const valid = [
      "",
      "application/octet-stream",
      "image/jpeg",
      "text/plain; charset=utf-8",
      "text/plain; charset=\"utf-8\"",
      "application/vnd.api+json; version=1; profile=\"a;b\"",
      "text/plain; x=\"a\\\"b\"",
      "text/plain; charset=utf-8; charset=utf-8", // same value repeated
      "TEXT/HTML",
      "application",
    ];
    for (const ct of valid) {
      const res = checkContentType(ct);
      assert.equal(res.ok, true, `expected valid content type: ${JSON.stringify(ct)}`);
    }

    const invalid = [
      "not a type",
      "image/",
      "/jpeg",
      "text/plain\r\nX-Injected: 1",
      "text/plain\n",
      "image/jpeg; charset",
      "t\u00e9xt/plain",
      "text/plain; x=\"a\x01b\"",
      "text/plain; x=\"\u00e9\"",
      "text/plain; x=\"unterminated",
      "text/plain; x=a; x=b", // duplicate param with different value
      "application/" + "x".repeat(255),
    ];
    for (const ct of invalid) {
      const res = checkContentType(ct);
      assert.equal(res.ok, false, `expected invalid content type: ${JSON.stringify(ct)}`);
      if (!res.ok) assert.equal(res.error.kind, "invalid-argument");
    }
  });

  it("validates download names, prefixes, expiries, uploads, parts, store/bucket names", () => {
    assert.equal(checkDownloadName("").ok, true);
    assert.equal(checkDownloadName("invoice-2026-11.pdf").ok, true);
    assert.equal(checkDownloadName("a".repeat(MAX_DOWNLOAD_NAME_LENGTH)).ok, true);
    for (const bad of [
      "a b.pdf",
      "../x",
      "a/b",
      'q".pdf',
      ".hidden",
      "é.pdf",
      "a".repeat(MAX_DOWNLOAD_NAME_LENGTH + 1),
    ]) {
      assert.equal(checkDownloadName(bad).ok, false, `expected bad download name: ${bad}`);
    }

    assert.equal(checkPrefix("").ok, true);
    assert.equal(checkPrefix("sets/2026").ok, true);
    assert.equal(checkPrefix("sets/2026/").ok, true);
    for (const bad of ["/", "a//", "../", "a/../", ".hidden/", "a b", "a//b"]) {
      assert.equal(checkPrefix(bad).ok, false, `expected bad prefix: ${bad}`);
    }

    assert.deepEqual(checkExpiryMs(undefined), { ok: true, value: DEFAULT_URL_EXPIRY_MS });
    assert.deepEqual(checkExpiryMs(0), { ok: true, value: DEFAULT_URL_EXPIRY_MS });
    assert.deepEqual(checkExpiryMs(MIN_URL_EXPIRY_MS), { ok: true, value: MIN_URL_EXPIRY_MS });
    assert.deepEqual(checkExpiryMs(MAX_URL_EXPIRY_MS), { ok: true, value: MAX_URL_EXPIRY_MS });
    assert.equal(checkExpiryMs(MIN_URL_EXPIRY_MS - 1).ok, false);
    assert.equal(checkExpiryMs(MAX_URL_EXPIRY_MS + 1).ok, false);
    assert.equal(checkExpiryMs(-1000).ok, false);

    assert.equal(checkUpload({ key: "a/b", id: "abc123" }).ok, true);
    assert.equal(checkUpload({ key: "a/b", id: "" }).ok, false);
    assert.equal(checkUpload({ key: "a/b", id: "a b" }).ok, false);
    assert.equal(checkUpload({ key: "a/b", id: "a\nb" }).ok, false);
    assert.equal(checkUpload({ key: "../x", id: "abc" }).ok, false);

    assert.equal(checkPartArgs({ key: "a", id: "1" }, 1, 1).ok, true);
    assert.equal(checkPartArgs({ key: "a", id: "1" }, MAX_PARTS, 1).ok, true);
    assert.equal(checkPartArgs({ key: "a", id: "1" }, 0, 1).ok, false);
    assert.equal(checkPartArgs({ key: "a", id: "1" }, MAX_PARTS + 1, 1).ok, false);
    assert.equal(checkPartArgs({ key: "a", id: "1" }, 1, 0).ok, false);

    assert.equal(bareETag(' "abc123" '), "abc123");
    assert.equal(bareETag("abc123"), "abc123");

    // checkParts: 5 MiB rule on all but last
    const stored = new Map<number, { size: number; etag: string }>([
      [1, { size: MIN_PART_BYTES, etag: '"aaa"' }],
      [2, { size: 100, etag: '"bbb"' }],
      [3, { size: 50, etag: '"ccc"' }],
    ]);
    assert.deepEqual(
      checkParts(
        [
          { number: 1, etag: "aaa" },
          { number: 2, etag: '"bbb"' },
        ],
        (n) => stored.get(n),
      ),
      { ok: true, value: MIN_PART_BYTES + 100 },
    );
    assert.equal(
      checkParts(
        [
          { number: 2, etag: "bbb" },
          { number: 3, etag: "ccc" },
        ],
        (n) => stored.get(n),
      ).ok,
      false,
    );

    assert.equal(isValidStoreName("archive"), true);
    assert.equal(isValidStoreName("uploads-1"), true);
    assert.equal(isValidStoreName("Archive"), false);
    assert.equal(isValidStoreName("1store"), false);

    assert.equal(isValidBucketName("acme-archive.1"), true);
    assert.equal(isValidBucketName("ab"), false);
    assert.equal(isValidBucketName("UPPER"), false);
  });

  it("matches contract section 13.2 worked example byte-for-byte", () => {
    const testKeyBytes = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
    const parsed = parseSigningKeys(`k1:${testKeyBytes}`);
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;

    const clock = FakeClock.atIso("2026-12-03T10:00:00Z");
    const signer = new UrlSigner(parsed.value, "https://files.example.test/object-stores", clock);

    const readRes = signer.signRead("t", "clients/c1/invoices/2026-11.pdf", {
      expiresMs: 15 * 60 * 1000,
      downloadAs: "invoice.pdf",
    });
    assert.equal(readRes.ok, true);
    if (!readRes.ok) return;

    const expected =
      "https://files.example.test/object-stores/t?v=1&key=clients%2Fc1%2Finvoices%2F2026-11.pdf&exp=1796292900&dl=invoice.pdf&kid=k1&sig=jLSUMPxG1JcVT3nCJeUr2hVzxi6H9_-QVRnMyugNSbg";
    assert.equal(readRes.value.url, expected);
    assert.equal(readRes.value.method, "GET");
    assert.deepEqual(readRes.value.headers, {});
    assert.equal(readRes.value.expiresAt, instantFromMillis(1796292900 * 1000));

    // Also verify write URL matches Go's TestSignedURLFormat
    const writeRes = signer.signWrite("t", "uploads/a1.txt", {
      contentType: "text/plain; charset=utf-8",
      size: 12,
      expiresMs: 15 * 60 * 1000,
    });
    assert.equal(writeRes.ok, true);
    if (!writeRes.ok) return;

    const secret = Buffer.from(testKeyBytes, "base64url");
    const expectedWriteSig = createHmac("sha256", secret)
      .update(
        "fw-object-url-v1\nPUT\nt\nuploads/a1.txt\n1796292900\ntext/plain; charset=utf-8\n12\n\n\n\n",
        "utf8",
      )
      .digest("base64url");
    assert.equal(
      writeRes.value.url,
      `https://files.example.test/object-stores/t?v=1&key=uploads%2Fa1.txt&exp=1796292900&ct=text%2Fplain%3B+charset%3Dutf-8&len=12&kid=k1&sig=${expectedWriteSig}`,
    );
    assert.deepEqual(writeRes.value.headers, { "Content-Type": "text/plain; charset=utf-8" });
  });

  it("redacts SignedUrl when formatted, serialized, or inspected (contract section 17.5)", () => {
    const u = new SignedUrl({
      method: "GET",
      url: "https://files.example.test/object-stores/t?v=1&sig=SECRETSIGVALUE",
      expiresAt: instantFromMillis(1796292900 * 1000),
    });
    const combined = `${String(u)} | ${u} | ${JSON.stringify(u)} | ${inspect(u)}`;
    assert.equal(combined.includes("SECRETSIGVALUE"), false);
    assert.equal(String(u), "[signed url]");
    assert.equal(JSON.stringify(u), '"[signed url]"');
    assert.equal(inspect(u), "[signed url]");
  });
});
