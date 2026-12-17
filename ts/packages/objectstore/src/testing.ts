import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { instantFromMillis, instantToMillis, type Clock, type Result } from "@seroni/core";
import {
  abortUpload,
  abortUploadsBefore,
  completeUpload,
  listObjects,
  openStream,
  partUrl,
  readUrl,
  startUpload,
  writePart,
  writeStream,
  writeUrl,
} from "./capabilities.ts";
import type { ObjectStoreError } from "./errors.ts";
import type { ListOptions, ListPage, ObjectStore, Part, SignedUrl, Upload } from "./types.ts";
import {
  DEFAULT_CONTENT_TYPE,
  MAX_CONTENT_TYPE_LENGTH,
  MAX_DOWNLOAD_NAME_LENGTH,
  MAX_KEY_LENGTH,
  MAX_LIST_LIMIT,
  MAX_PARTS,
  MAX_URL_EXPIRY_MS,
  MIN_PART_BYTES,
} from "./validation.ts";

/** The `maxStreamBytes` that the cases of the capabilities are written for. */
export const STORE_SUITE_STREAM_BYTES = 12 * 1024 * 1024;

export interface StoreSuiteHarness {
  /**
   * The store under test. Its keys are unique to a run, so every call may give the same store; the
   * last case aborts every unfinished upload in it.
   */
  createStore(): ObjectStore | Promise<ObjectStore>;
  /** The store's limit of a whole value (`maxBytes`), at least 1 KiB. */
  readonly maxBytes: number;
  /**
   * For a store with signed URLs, streams, listings and multipart uploads, whose `maxStreamBytes`
   * is {@link STORE_SUITE_STREAM_BYTES}. Without it those cases are left out.
   */
  readonly capabilities?: {
    /** The clock that the store and the service behind it go by. */
    readonly clock: Clock;
    /** Lets that clock advance by this much. */
    wait(ms: number): Promise<void> | void;
    /** Sends to a signed URL (default the global `fetch`). */
    readonly request?: typeof fetch;
  };
}

export interface StoreContractCase {
  readonly name: string;
  run(): Promise<void>;
}

type Capabilities = NonNullable<StoreSuiteHarness["capabilities"]>;
type Case = (store: ObjectStore, maxBytes: number) => Promise<void>;
type CapabilityCase = (store: ObjectStore, caps: Capabilities, maxBytes: number) => Promise<void>;
type Failure = ObjectStoreError["kind"];

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

const uniqueKey = (tail: string): string => `contract-${randomBytes(6).toString("hex")}/${tail}`;

/** Bytes that differ along their length, so parts in the wrong order or cut short are not equal. */
function pattern(length: number, seed: number): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => i * 7 + Math.floor(i / 251) + seed);
}

function must<T>(res: Result<T, ObjectStoreError>): T {
  if (!res.ok) assert.fail(`${res.error.kind}: ${res.error.message}`);
  return res.value;
}

function refused(res: Result<unknown, ObjectStoreError>, what: string, kind: Failure = "invalid-argument"): void {
  assert.equal(res.ok ? "no failure" : res.error.kind, kind, what);
}

/** `assert.deepEqual` would print megabytes. */
function sameBytes(got: Uint8Array | undefined, want: Uint8Array, what = "the value"): void {
  if (got === undefined) assert.fail(`${what} is absent`);
  assert.equal(got.byteLength, want.byteLength, `${what}: length`);
  assert.ok(Buffer.compare(got, want) === 0, `${what}: the bytes differ`);
}

async function isAbsent(store: ObjectStore, key: string): Promise<void> {
  assert.equal(must(await store.get(key)), undefined);
}

async function holds(store: ObjectStore, key: string, content: Uint8Array, contentType: string): Promise<void> {
  const found = must(await store.getObject(key));
  sameBytes(found?.content, content, key);
  assert.equal(found?.contentType, contentType);
}

const WHOLE_VALUES: Readonly<Record<string, Case>> = {
  async "put then get returns the bytes"(store) {
    const key = uniqueKey("a.json");
    must(await store.put(key, bytes('{"x":1}')));
    sameBytes(must(await store.get(key)), bytes('{"x":1}'));
  },

  async "a missing key is absent, not an error"(store) {
    await isAbsent(store, uniqueKey("nothing-here"));
  },

  async "a second put replaces the first completely"(store) {
    const key = uniqueKey("r");
    must(await store.put(key, Uint8Array.of(1, 2, 3, 4, 5)));
    must(await store.put(key, Uint8Array.of(9)));
    sameBytes(must(await store.get(key)), Uint8Array.of(9));
  },

  async "bytes are kept exactly, zeros and invalid UTF-8 included"(store) {
    const key = uniqueKey("bin");
    const all = Uint8Array.from({ length: 256 }, (_, i) => i);
    must(await store.put(key, all));
    sameBytes(must(await store.get(key)), all);
  },

  async "empty content is a value"(store) {
    const key = uniqueKey("empty");
    must(await store.put(key, new Uint8Array(0)));
    sameBytes(must(await store.get(key)), new Uint8Array(0));
  },

  async "delete removes and is idempotent"(store) {
    const key = uniqueKey("d");
    must(await store.put(key, Uint8Array.of(1)));
    must(await store.delete(key));
    await isAbsent(store, key);
    must(await store.delete(key));
    must(await store.delete(uniqueKey("never-existed")));
  },

  async "nested keys are independent values"(store) {
    const base = uniqueKey("n");
    must(await store.put(`${base}/one`, Uint8Array.of(1)));
    must(await store.put(`${base}/two/three`, Uint8Array.of(2)));
    sameBytes(must(await store.get(`${base}/one`)), Uint8Array.of(1));
    must(await store.delete(`${base}/one`));
    sameBytes(must(await store.get(`${base}/two/three`)), Uint8Array.of(2));
  },

  async "a caller cannot change a stored value afterwards"(store) {
    const key = uniqueKey("alias");
    const given = Uint8Array.of(1, 2, 3);
    must(await store.put(key, given));
    given[0] = 99;
    const read = must(await store.get(key));
    sameBytes(read, Uint8Array.of(1, 2, 3), "after a change to the bytes that were put");
    read![1] = 99;
    sameBytes(must(await store.get(key)), Uint8Array.of(1, 2, 3), "after a change to the bytes that were read");
  },

  async "keys that could escape or are malformed are refused"(store) {
    for (const key of [
      "", "/abs", "a//b", "a/", "../x", "a/../b", "a/./b", ".hidden", "a/.hidden", "a b", "a\\b", "a\0b", "é",
      "a".repeat(MAX_KEY_LENGTH + 1),
    ]) {
      refused(await store.put(key, Uint8Array.of(1)), `put ${JSON.stringify(key)}`);
      refused(await store.get(key), `get ${JSON.stringify(key)}`);
      refused(await store.delete(key), `delete ${JSON.stringify(key)}`);
    }
  },

  async "content over the limit is refused and nothing is stored"(store, maxBytes) {
    const key = uniqueKey("big");
    refused(await store.put(key, new Uint8Array(maxBytes + 1)), "a byte over the limit");
    await isAbsent(store, key);
    must(await store.put(key, new Uint8Array(maxBytes)));
    sameBytes(must(await store.get(key)), new Uint8Array(maxBytes));
  },

  async "concurrent puts to one key leave one whole value"(store) {
    const key = uniqueKey("race");
    const writer = async (_: unknown, w: number): Promise<void> => {
      for (let i = 0; i < 20; i++) must(await store.put(key, new Uint8Array(512).fill(w + 1)));
    };
    await Promise.all(Array.from({ length: 8 }, writer));
    const got = must(await store.get(key));
    sameBytes(got, new Uint8Array(512).fill(got?.[0] ?? 0));
  },

  async "the content type is kept with the value"(store) {
    const key = uniqueKey("photo.jpg");
    const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0);
    must(await store.putObject(key, jpeg, "image/jpeg"));
    await holds(store, key, jpeg, "image/jpeg");
    // A put replaces the type with the bytes, exactly as given.
    must(await store.putObject(key, bytes("hello"), "text/plain; charset=utf-8"));
    await holds(store, key, bytes("hello"), "text/plain; charset=utf-8");
    must(await store.put(key, bytes("plain")));
    await holds(store, key, bytes("plain"), DEFAULT_CONTENT_TYPE);
    must(await store.putObject(key, new Uint8Array(0)));
    await holds(store, key, new Uint8Array(0), DEFAULT_CONTENT_TYPE);
    // A deleted value leaves no type behind.
    const doc = uniqueKey("doc.pdf");
    must(await store.putObject(doc, bytes("%PDF"), "application/pdf"));
    must(await store.delete(doc));
    assert.equal(must(await store.getObject(doc)), undefined);
    must(await store.put(doc, bytes("again")));
    await holds(store, doc, bytes("again"), DEFAULT_CONTENT_TYPE);
  },

  async "a content type that is not a media type is refused"(store, maxBytes) {
    const key = uniqueKey("typed");
    for (const type of [
      "not a type", "image/", "text/plain\r\nX-Injected: 1", "image/jpeg; charset", "téxt/plain",
      'text/plain; x="a\x01b"', 'text/plain; x="é"', `application/${"x".repeat(MAX_CONTENT_TYPE_LENGTH)}`,
    ]) {
      refused(await store.putObject(key, Uint8Array.of(1), type), JSON.stringify(type));
    }
    await isAbsent(store, key);
    refused(await store.getObject("../x"), "get object of a bad key");
    refused(await store.putObject(key, new Uint8Array(maxBytes + 1)), "over the limit");
  },
};

interface Answer {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: Headers;
  readonly body: Uint8Array;
}

/** Sends to a signed URL, with the headers that it asks for. */
async function send(
  caps: Capabilities,
  method: string,
  signed: SignedUrl,
  opts: { readonly url?: string; readonly body?: Uint8Array; readonly headers?: Readonly<Record<string, string>> } = {},
): Promise<Answer> {
  const res = await (caps.request ?? fetch)(opts.url ?? signed.url, {
    method,
    headers: { ...signed.headers, ...opts.headers },
    ...(opts.body !== undefined ? { body: opts.body as Uint8Array<ArrayBuffer> } : {}),
  });
  return { status: res.status, ok: res.ok, headers: res.headers, body: new Uint8Array(await res.arrayBuffer()) };
}

/** The signed URL changed to name another key, as someone who holds it could. */
function forKey(signed: SignedUrl, from: string, to: string): string {
  const url = signed.url.replaceAll(encodeURIComponent(from), encodeURIComponent(to)).replaceAll(from, to);
  assert.notEqual(url, signed.url, "the key is not in the URL");
  return url;
}

/** The bytes a few at a time, like a network stream. */
async function* slowly(content: Uint8Array): AsyncGenerator<Uint8Array> {
  for (let i = 0; i < content.byteLength; i += 1000) yield content.subarray(i, i + 1000);
}

async function streams(store: ObjectStore, key: string, content: Uint8Array, contentType: string): Promise<void> {
  const opened = must(await openStream(store, key));
  if (opened === undefined) assert.fail(`${key} is absent`);
  try {
    const chunks: Uint8Array[] = [];
    for await (const chunk of opened.body as unknown as AsyncIterable<Uint8Array>) chunks.push(chunk);
    sameBytes(Buffer.concat(chunks), content, key);
    assert.equal(opened.size, content.byteLength);
    assert.equal(opened.contentType, contentType);
  } finally {
    await opened.close();
  }
}

/** Sends one part to its URL, and returns it with the tag of the answer. */
async function putPart(
  store: ObjectStore,
  caps: Capabilities,
  upload: Upload,
  number: number,
  content: Uint8Array,
): Promise<Part> {
  const signed = must(await partUrl(store, upload, number, { size: content.byteLength }));
  assert.equal(signed.method, "PUT");
  const res = await send(caps, "PUT", signed, { body: content });
  const etag = res.headers.get("etag") ?? "";
  assert.ok(res.ok && etag !== "", `PUT of part ${number}: ${res.status}, ETag '${etag}'`);
  return { number, etag };
}

const CAPABILITIES: Readonly<Record<string, CapabilityCase>> = {
  async "a read URL answers the value with its type, and a missing key with 404"(store, caps) {
    const key = uniqueKey("report.pdf");
    const report = bytes("%PDF-1.7 report");
    must(await store.putObject(key, report, "application/pdf"));
    const signed = must(await readUrl(store, key, { expiresMs: 300_000 }));
    assert.equal(signed.method, "GET");
    assert.match(signed.url, /^http/);
    const res = await send(caps, "GET", signed);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/pdf");
    sameBytes(res.body, report);
    assert.equal((await send(caps, "PUT", signed, { body: bytes("x") })).ok, false, "a read URL took a write");
    await holds(store, key, report, "application/pdf");
    // Signing does not look for the value.
    const missing = must(await readUrl(store, uniqueKey("nothing")));
    assert.equal((await send(caps, "GET", missing)).status, 404);
  },

  async "a read URL signed with a download name answers an attachment"(store, caps) {
    const key = uniqueKey("a1b2c3");
    must(await store.put(key, bytes("invoice")));
    const signed = must(await readUrl(store, key, { downloadAs: "invoice-2026-11.pdf" }));
    const res = await send(caps, "GET", signed);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-disposition"), 'attachment; filename="invoice-2026-11.pdf"');
    sameBytes(res.body, bytes("invoice"));
  },

  async "a write URL stores exactly the type and the size it was signed for"(store, caps) {
    const key = uniqueKey("photo.jpg");
    const jpeg = pattern(2000, 3);
    const signed = must(await writeUrl(store, key, { contentType: "image/jpeg", size: 2000, expiresMs: 300_000 }));
    assert.equal(signed.method, "PUT");
    assert.equal(signed.headers["Content-Type"], "image/jpeg");
    for (const [what, body, headers] of [
      ["a shorter body", jpeg.subarray(0, 1999), {}],
      ["a longer body", pattern(2001, 3), {}],
      ["another content type", jpeg, { "Content-Type": "text/html" }],
    ] as const) {
      assert.equal((await send(caps, "PUT", signed, { body, headers })).ok, false, what);
    }
    await isAbsent(store, key);
    assert.equal((await send(caps, "GET", signed)).ok, false, "a write URL answered a read");
    assert.ok((await send(caps, "PUT", signed, { body: jpeg })).ok);
    await holds(store, key, jpeg, "image/jpeg");
    // Without a type the client sends the default one.
    const blob = uniqueKey("blob");
    const plain = must(await writeUrl(store, blob, { size: 3 }));
    assert.equal(plain.headers["Content-Type"], DEFAULT_CONTENT_TYPE);
    assert.ok((await send(caps, "PUT", plain, { body: Uint8Array.of(1, 2, 3) })).ok);
    await holds(store, blob, Uint8Array.of(1, 2, 3), DEFAULT_CONTENT_TYPE);
  },

  async "a signed URL cannot be turned into one for another key"(store, caps) {
    const mine = uniqueKey("mine");
    const theirs = uniqueKey("theirs");
    const secret = bytes("another client's bytes");
    must(await store.put(mine, bytes("mine")));
    must(await store.put(theirs, secret));
    const read = must(await readUrl(store, mine));
    const got = await send(caps, "GET", read, { url: forKey(read, mine, theirs) });
    assert.equal(got.status, 403);
    assert.equal(Buffer.from(got.body).includes(Buffer.from(secret)), false);
    const write = must(await writeUrl(store, mine, { size: 4, contentType: "text/plain" }));
    const put = await send(caps, "PUT", write, { url: forKey(write, mine, theirs), body: bytes("evil") });
    assert.equal(put.status, 403);
    sameBytes(must(await store.get(theirs)), secret);
  },

  async "a signed URL stops working when it expires"(store, caps) {
    const key = uniqueKey("short-lived");
    must(await store.put(key, bytes("x")));
    const signed = must(await readUrl(store, key, { expiresMs: 1000 }));
    assert.equal((await send(caps, "GET", signed)).status, 200);
    for (let i = 0; i < 15; i++) {
      await caps.wait(1000);
      const { status } = await send(caps, "GET", signed);
      if (status === 403) return;
      assert.equal(status, 200);
    }
    assert.fail("a URL signed for one second still answers");
  },

  async "arguments of a signed URL that break a rule are refused"(store) {
    const key = uniqueKey("args");
    refused(await readUrl(store, "../x"), "read URL of a bad key");
    refused(await readUrl(store, key, { expiresMs: 1 }), "an expiry under a second");
    refused(await readUrl(store, key, { expiresMs: MAX_URL_EXPIRY_MS + 1000 }), "an expiry over seven days");
    for (const name of ["a b.pdf", "../x", "a/b", 'q".pdf', ".hidden", "é.pdf", "a".repeat(MAX_DOWNLOAD_NAME_LENGTH + 1)]) {
      refused(await readUrl(store, key, { downloadAs: name }), `download name ${JSON.stringify(name)}`);
    }
    refused(await writeUrl(store, "a//b", { size: 1 }), "write URL of a bad key");
    refused(await writeUrl(store, key, { size: 0 }), "a write URL without a size");
    refused(await writeUrl(store, key, { size: -1 }), "a negative size");
    refused(await writeUrl(store, key, { size: STORE_SUITE_STREAM_BYTES + 1 }), "a size over the stream limit");
    refused(await writeUrl(store, key, { size: 1, contentType: "not a type" }), "a content type that is not one");
    refused(await writeUrl(store, key, { size: 1, expiresMs: -60_000 }), "a negative expiry");
    must(await readUrl(store, key, { expiresMs: MAX_URL_EXPIRY_MS }));
  },

  async "a stream written is the value read, whole or as a stream"(store, _caps, maxBytes) {
    const key = uniqueKey("export.csv");
    const csv = pattern(Math.min(3000, maxBytes), 1);
    must(await writeStream(store, key, slowly(csv), { contentType: "text/csv" }));
    await streams(store, key, csv, "text/csv");
    await holds(store, key, csv, "text/csv");
    must(await writeStream(store, key, bytes("short")));
    await streams(store, key, bytes("short"), DEFAULT_CONTENT_TYPE);

    const whole = uniqueKey("whole");
    must(await store.putObject(whole, Uint8Array.of(0, 1, 2), "image/png"));
    await streams(store, whole, Uint8Array.of(0, 1, 2), "image/png");
    const empty = uniqueKey("empty");
    must(await writeStream(store, empty, slowly(new Uint8Array(0))));
    await streams(store, empty, new Uint8Array(0), DEFAULT_CONTENT_TYPE);
    assert.equal(must(await openStream(store, uniqueKey("nothing"))), undefined);

    refused(await openStream(store, "../x"), "open of a bad key");
    refused(await writeStream(store, "a/", bytes("x")), "write to a bad key");
    refused(await writeStream(store, key, bytes("x"), { contentType: "nope nope" }), "write with a bad type");
    refused(await writeStream(store, key, bytes("x"), { size: -1 }), "write with a negative size");
    // A value over the limit of a whole one can be opened, but not read whole.
    const large = uniqueKey("large");
    const big = pattern(maxBytes + 1, 5);
    must(await writeStream(store, large, slowly(big)));
    await streams(store, large, big, DEFAULT_CONTENT_TYPE);
    refused(await store.get(large), "a whole read of a value over the limit", "store-failure");
  },

  async "a stream of a stated size must yield exactly that"(store) {
    const key = uniqueKey("sized");
    must(await store.put(key, bytes("before")));
    const data = pattern(1000, 2);
    refused(await writeStream(store, key, slowly(data), { size: 999 }), "more than stated");
    refused(await writeStream(store, key, slowly(data), { size: 1001 }), "fewer than stated");
    sameBytes(must(await store.get(key)), bytes("before"));
    must(await writeStream(store, key, slowly(data), { size: 1000 }));
    await streams(store, key, data, DEFAULT_CONTENT_TYPE);
  },

  async "a stream over the stream limit is refused and nothing is stored"(store) {
    const key = uniqueKey("too-big");
    const over = new Uint8Array(STORE_SUITE_STREAM_BYTES + 1);
    refused(await writeStream(store, key, over), "a stream over the limit");
    refused(await writeStream(store, key, over, { size: over.byteLength }), "a stated size over the limit");
    await isAbsent(store, key);
    assert.equal(must(await openStream(store, key)), undefined);
  },

  async "a stream longer than one part is stored whole"(store) {
    // Exactly the limit, and longer than the 8 MiB that the S3 driver sends in one part.
    const key = uniqueKey("long.bin");
    const long = pattern(STORE_SUITE_STREAM_BYTES, 9);
    must(await writeStream(store, key, slowly(long), { contentType: "application/x-tar" }));
    await streams(store, key, long, "application/x-tar");
  },

  async "a listing is in key order, by prefix, a page at a time"(store) {
    const base = uniqueKey("list");
    // In the order of the keys' bytes: '.' is before '/', which is before '0'.
    const want = ["a", "b.x", "b/c", "b/d/e", "b0"].map((k) => `${base}/${k}`);
    for (const [i, at] of [3, 0, 4, 2, 1].entries()) {
      must(await store.putObject(want[at]!, new Uint8Array(i + 1), "text/plain"));
    }
    must(await store.put(`${base}-sibling`, Uint8Array.of(1)));
    const unfinished = must(await startUpload(store, `${base}/unfinished`));
    try {
      const list = async (opts: ListOptions): Promise<ListPage> => must(await listObjects(store, opts));
      const keys = (page: ListPage): readonly string[] => page.entries.map((e) => e.key);
      const all = await list({ prefix: `${base}/` });
      assert.deepEqual(keys(all), want);
      assert.equal(all.next, "");
      assert.deepEqual(all.entries.map((e) => e.size), [2, 5, 4, 1, 3]);

      const pages: (readonly string[])[] = [];
      let after = "";
      do {
        const page = await list({ prefix: `${base}/`, after, limit: 2 });
        pages.push(keys(page));
        after = page.next;
      } while (after !== "" && pages.length < 6);
      assert.deepEqual(pages, [want.slice(0, 2), want.slice(2, 4), want.slice(4)]);

      // A prefix is one of the text: without the '/' it takes the sibling too.
      assert.deepEqual(keys(await list({ prefix: base })), [`${base}-sibling`, ...want]);
      assert.deepEqual(keys(await list({ prefix: `${base}/b/` })), want.slice(2, 4));
      // `after` need not be a key that exists.
      assert.deepEqual(keys(await list({ prefix: `${base}/`, after: `${base}/b/zzz` })), want.slice(4));
      assert.deepEqual(await list({ prefix: `${base}/nothing/` }), { entries: [], next: "" });
      must(await store.delete(want[0]!));
      assert.deepEqual(keys(await list({ prefix: `${base}/` })), want.slice(1));
    } finally {
      // tidying up after the case: what it checks has been decided
      void (await abortUpload(store, unfinished));
    }
  },

  async "a listing's arguments that break a rule are refused"(store) {
    for (const prefix of ["/", "a//", "../", "a/../", ".hidden/", "a b", "a//b"]) {
      refused(await listObjects(store, { prefix }), `prefix ${prefix}`);
    }
    refused(await listObjects(store, { after: "a/" }), "an after that is not a key");
    refused(await listObjects(store, { limit: -1 }), "a negative limit");
    refused(await listObjects(store, { limit: MAX_LIST_LIMIT + 1 }), "a limit over the most");
  },

  async "a multipart upload becomes the value at completion"(store, caps) {
    const key = uniqueKey("video.mp4");
    must(await store.put(key, bytes("the earlier value")));
    const one = pattern(MIN_PART_BYTES, 1);
    const two = pattern(MIN_PART_BYTES + 17, 2);
    const three = pattern(1234, 3);
    const upload = must(await startUpload(store, key, { contentType: "video/mp4" }));
    assert.equal(upload.key, key);
    assert.notEqual(upload.id, "");
    // Parts in any order: by URL, and written by the application.
    const last = must(await writePart(store, upload, 7, slowly(three), three.byteLength));
    const first = await putPart(store, caps, upload, 1, one);
    const signed = must(await partUrl(store, upload, 2, { size: two.byteLength }));
    assert.equal((await send(caps, "PUT", signed, { body: two.subarray(0, 100) })).ok, false, "a part of another length");
    // A part that is written again replaces the earlier one.
    await putPart(store, caps, upload, 2, pattern(two.byteLength, 99));
    const second = await putPart(store, caps, upload, 2, two);
    await holds(store, key, bytes("the earlier value"), DEFAULT_CONTENT_TYPE);
    const whole = Buffer.concat([one, two, three]);
    const parts = [first, second, last];
    assert.equal(must(await completeUpload(store, upload, parts)), whole.byteLength);
    await streams(store, key, whole, "video/mp4");
    refused(await completeUpload(store, upload, parts), "completing again", "upload-not-found");
    refused(await writePart(store, upload, 8, three, three.byteLength), "a part after completion", "upload-not-found");
  },

  async "a completion is held to the parts that were written"(store) {
    const key = uniqueKey("rules.bin");
    const upload = must(await startUpload(store, key));
    const small = pattern(100, 1);
    const full = pattern(MIN_PART_BYTES, 2);
    const last = pattern(50, 3);
    const write = async (number: number, content: Uint8Array): Promise<Part> => {
      const part = must(await writePart(store, upload, number, content, content.byteLength));
      assert.ok(part.number === number && part.etag !== "");
      return part;
    };
    const p1 = await write(1, small);
    const p2 = await write(2, full);
    const p3 = await write(3, last);
    for (const [what, parts] of [
      ["no parts", []],
      ["parts out of order", [p2, p1]],
      ["a part twice", [p2, p2]],
      ["a part number of zero", [{ number: 0, etag: "x" }]],
      ["a part without a tag", [{ number: 2, etag: "" }]],
      ["a part that was never written", [p2, { number: 9, etag: p3.etag }]],
      ["a tag of another part", [{ number: 2, etag: p3.etag }, p3]],
      ["a part under 5 MiB that is not the last", [p1, p2, p3]],
    ] as const) {
      refused(await completeUpload(store, upload, parts), what);
    }
    refused(await writePart(store, upload, 0, small, 100), "part number 0");
    refused(await writePart(store, upload, MAX_PARTS + 1, small, 100), "a part number over the most");
    refused(await writePart(store, upload, 4, small, 0), "a part without a size");
    refused(await writePart(store, upload, 4, small, 99), "a part longer than stated");
    refused(await partUrl(store, upload, 4, { size: 0 }), "a part URL without a size");
    refused(await startUpload(store, "../x"), "an upload to a bad key");
    refused(await startUpload(store, key, { contentType: "no type" }), "an upload with a bad type");
    await isAbsent(store, key);
    // Every refusal left the upload open; a tag is taken with or without its quotes.
    must(await completeUpload(store, upload, [p2, { number: 3, etag: p3.etag.replaceAll('"', "") }]));
    await streams(store, key, Buffer.concat([full, last]), DEFAULT_CONTENT_TYPE);
  },

  async "an aborted upload is gone, and aborting is idempotent"(store) {
    const key = uniqueKey("abandoned.bin");
    const upload = must(await startUpload(store, key));
    const part = must(await writePart(store, upload, 1, bytes("part"), 4));
    must(await abortUpload(store, upload));
    must(await abortUpload(store, upload));
    refused(await completeUpload(store, upload, [part]), "completing an aborted upload", "upload-not-found");
    refused(await writePart(store, upload, 2, bytes("part"), 4), "a part of an aborted upload", "upload-not-found");
    await isAbsent(store, key);
    refused(await abortUpload(store, { key, id: "" }), "aborting without an id");
    refused(await abortUpload(store, { key, id: "a\nb" }), "an id with a line break");
  },

  async "an upload over the stream limit is refused at completion and aborted"(store) {
    const key = uniqueKey("over.bin");
    const upload = must(await startUpload(store, key));
    const parts: Part[] = [];
    for (const size of [MIN_PART_BYTES, MIN_PART_BYTES, 3 * 1024 * 1024]) {
      parts.push(must(await writePart(store, upload, parts.length + 1, new Uint8Array(size), size)));
    }
    refused(await completeUpload(store, upload, parts), "a total over the stream limit");
    await isAbsent(store, key);
    refused(await completeUpload(store, upload, parts.slice(0, 2)), "the refused upload was not aborted", "upload-not-found");
  },

  async "uploads started before a moment are aborted, later ones are kept"(store, caps) {
    const key = uniqueKey("left-behind.bin");
    // What other cases, or another run, left behind would be counted.
    const hour = 3_600_000;
    const at = (ms: number) => instantFromMillis(instantToMillis(caps.clock.now()) + ms);
    must(await abortUploadsBefore(store, at(hour)));
    const upload = must(await startUpload(store, key));
    must(await writePart(store, upload, 1, bytes("part"), 4));
    assert.equal(must(await abortUploadsBefore(store, at(-hour))), 0);
    const part = must(await writePart(store, upload, 1, bytes("part"), 4));
    assert.equal(must(await abortUploadsBefore(store, at(hour))), 1);
    refused(await completeUpload(store, upload, [part]), "completing a cleaned upload", "upload-not-found");
    await isAbsent(store, key);
    assert.equal(must(await abortUploadsBefore(store, at(hour))), 0);
  },
};

/**
 * The object stores contract (`docs/contracts/object-stores.md`) as test cases for a store: your
 * own, or a driver of this package. Run them one after the other, in this order:
 *
 * ```ts
 * for (const c of buildStoreContractCases(harness)) it(c.name, () => c.run());
 * ```
 */
export function buildStoreContractCases(harness: StoreSuiteHarness): readonly StoreContractCase[] {
  if (harness.maxBytes < 1024) throw new RangeError("the suite needs a store whose maxBytes is at least 1024");
  const { maxBytes, capabilities } = harness;
  const cases: StoreContractCase[] = Object.entries(WHOLE_VALUES).map(([name, run]) => ({
    name,
    run: async () => run(await harness.createStore(), maxBytes),
  }));
  if (capabilities === undefined) return cases;
  return cases.concat(
    Object.entries(CAPABILITIES).map(([name, run]) => ({
      name,
      run: async () => run(await harness.createStore(), capabilities, maxBytes),
    })),
  );
}
