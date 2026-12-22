import assert from "node:assert/strict";
import { test } from "node:test";
import { brotliDecompressSync, constants, gunzipSync } from "node:zlib";
import type { HttpRequestState } from "@seroni/http";
import { addVary, compressible, compression, encode, negotiate, variantTag } from "../src/compress.ts";

// The negotiation table and the variant tags are Go's (go/ui/compress/compress_test.go).

test("negotiation", () => {
  const cases: Record<string, string> = {
    "": "",
    identity: "",
    gzip: "gzip",
    GZIP: "gzip",
    "x-gzip": "gzip",
    br: "br",
    "gzip, deflate, br, zstd": "br",
    "gzip, deflate, br": "br",
    "br;q=0, gzip": "gzip",
    "gzip;q=0": "",
    "gzip; q=0.000": "",
    "br;q=0.5, gzip;q=0.8": "gzip",
    "br;q=0.8, gzip;q=0.8": "br",
    "*": "br",
    "*;q=0": "",
    "br;q=0, *": "gzip",
    "deflate, zstd": "",
    "gzip;q=nonsense, br;q=0.1": "br",
    " br ; q=1 ,gzip;q=0.9 ": "br",
    "gzip;q=1, br;q=0, *;q=0.5 ": "gzip",
  };
  for (const [header, want] of Object.entries(cases)) assert.equal(negotiate(header), want, JSON.stringify(header));
});

test("compressible types, variant tags and encoding", () => {
  const types: Record<string, boolean> = {
    "text/css; charset=utf-8": true,
    "text/javascript; charset=utf-8": true,
    "image/svg+xml": true,
    "TEXT/CSS": true,
    "text/plain; charset=utf-8": false,
    "image/png": false,
    "text/html; charset=utf-8": false,
    "": false,
  };
  for (const [t, want] of Object.entries(types)) assert.equal(compressible(t), want, t);
  assert.equal(variantTag(`"abc"`, "br"), `"abc-br"`);
  assert.equal(variantTag(`"abc"`, "gzip"), `"abc-gz"`);
  assert.equal(variantTag(`W/"abc"`, "br"), `W/"abc-br"`);
  assert.equal(variantTag("abc", "br"), "abc");
  const body = new TextEncoder().encode("the kit stylesheet ".repeat(500));
  for (const [coding, decode] of [
    ["br", brotliDecompressSync],
    ["gzip", gunzipSync],
  ] as const) {
    const enc = encode(coding, body);
    assert.ok(enc.byteLength < body.byteLength, coding);
    assert.ok(decode(enc).equals(Buffer.from(body)), coding);
  }
});

test("Vary is added once", () => {
  const h = new Headers();
  addVary(h);
  addVary(h);
  assert.equal(h.get("Vary"), "Accept-Encoding");
  const star = new Headers({ Vary: "*" });
  addVary(star);
  assert.equal(star.get("Vary"), "*");
  const other = new Headers({ Vary: "Cookie" });
  addVary(other);
  assert.equal(other.get("Vary"), "Cookie, Accept-Encoding");
});

const run = async (req: Request, handler: (req: Request) => Response | Promise<Response>): Promise<{ res: Response; seen: Request }> => {
  const state = { request: req } as HttpRequestState;
  let seen = req;
  const res = await compression()(state, async (s) => {
    seen = s.request;
    return handler(s.request);
  });
  return { res, seen };
};

const page = "<!DOCTYPE html><p>" + "orders ".repeat(400) + "</p>";

test("pages are compressed with the negotiated coding, without a length, with Vary", async () => {
  for (const [ae, coding, decode] of [
    ["br", "br", brotliDecompressSync],
    ["gzip", "gzip", gunzipSync],
  ] as const) {
    const { res } = await run(new Request("http://h/", { headers: { "Accept-Encoding": ae } }), () =>
      new Response(page, { headers: { "Content-Type": "text/html; charset=utf-8", "Content-Length": String(page.length) } }),
    );
    assert.equal(res.headers.get("Content-Encoding"), coding);
    assert.equal(res.headers.get("Vary"), "Accept-Encoding");
    assert.equal(res.headers.get("Content-Length"), null);
    assert.equal(decode(Buffer.from(await res.arrayBuffer())).toString(), page);
  }
  const { res } = await run(new Request("http://h/"), () => new Response(page, { headers: { "Content-Type": "text/html; charset=utf-8" } }));
  assert.equal(res.headers.get("Content-Encoding"), null);
  assert.equal(res.headers.get("Vary"), "Accept-Encoding", "identity still varies");
  assert.equal(await res.text(), page);
});

test("other answers are left alone", async () => {
  const cases: Record<string, () => Response> = {
    json: () => new Response(`{"a":1}`, { headers: { "Content-Type": "application/json" } }),
    "already encoded": () => new Response("x", { headers: { "Content-Type": "text/css", "Content-Encoding": "br" } }),
    png: () => new Response("x", { headers: { "Content-Type": "image/png" } }),
  };
  for (const [name, h] of Object.entries(cases)) {
    const { res } = await run(new Request("http://h/", { headers: { "Accept-Encoding": "br" } }), h);
    assert.equal(res.headers.get("Vary"), null, name);
    assert.ok(res.headers.get("Content-Encoding") === null || name === "already encoded", name);
  }
  for (const status of [204, 304]) {
    const { res } = await run(new Request("http://h/", { headers: { "Accept-Encoding": "br" } }), () =>
      new Response(null, { status, headers: { "Content-Type": "text/html; charset=utf-8" } }),
    );
    assert.equal(res.headers.get("Content-Encoding"), null, String(status));
  }
});

test("each event of a stream reaches the client when it is written", async () => {
  for (const [coding, decode] of [
    ["br", brotliDecompressSync],
    ["gzip", gunzipSync],
  ] as const) {
    let push: (s: string) => void = () => undefined;
    let close: () => void = () => undefined;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        push = (s) => c.enqueue(new TextEncoder().encode(s));
        close = () => c.close();
      },
    });
    const { res } = await run(new Request("http://h/s", { headers: { "Accept-Encoding": coding } }), () =>
      new Response(body, { headers: { "Content-Type": "text/event-stream" } }),
    );
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const got: Uint8Array[] = [];
    const event = "event: datastar-patch-elements\ndata: elements <p id=\"a\">1</p>\n\n";
    push(event);
    // the first event decodes on its own before the stream ends: it was flushed
    let text = "";
    while (!text.includes(event)) {
      const { value } = await reader.read();
      got.push(value as Uint8Array);
      const all = Buffer.concat(got);
      try {
        text = coding === "br" ? decodePartialBrotli(all) : decodePartialGzip(all);
      } catch {
        text = "";
      }
    }
    assert.equal(text, event, coding);
    close();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      got.push(value);
    }
    assert.equal(decode(Buffer.concat(got)).toString(), event, coding);
  }
});

function decodePartialBrotli(b: Buffer): string {
  return brotliDecompressSync(b, { finishFlush: constants.BROTLI_OPERATION_FLUSH }).toString();
}
function decodePartialGzip(b: Buffer): string {
  return gunzipSync(b, { finishFlush: constants.Z_SYNC_FLUSH }).toString();
}

test("a variant tag in If-None-Match is matched as the plain tag, and the 304 carries the variant's", async () => {
  const tag = `"0123abcd"`;
  const handler = (req: Request): Response => {
    const inm = req.headers.get("If-None-Match");
    if (inm === tag) return new Response(null, { status: 304, headers: { ETag: tag } });
    return new Response(page, { headers: { "Content-Type": "text/html; charset=utf-8", ETag: tag } });
  };
  const first = await run(new Request("http://h/", { headers: { "Accept-Encoding": "br" } }), handler);
  assert.equal(first.res.headers.get("ETag"), `"0123abcd-br"`);
  const original = new Request("http://h/", { headers: { "Accept-Encoding": "br", "If-None-Match": `"0123abcd-br"` } });
  const again = await run(original, handler);
  assert.equal(again.res.status, 304);
  assert.equal(again.res.headers.get("ETag"), `"0123abcd-br"`);
  assert.equal(again.res.headers.get("Vary"), "Accept-Encoding");
  assert.equal(again.seen.headers.get("If-None-Match"), tag, "the handler saw the plain tag");
  assert.equal(original.headers.get("If-None-Match"), `"0123abcd-br"`, "the caller's request is not changed");
  // the gzip variant's tag is not the brotli request's
  const other = await run(new Request("http://h/", { headers: { "Accept-Encoding": "br", "If-None-Match": `"0123abcd-gz"` } }), handler);
  assert.equal(other.res.status, 200);
});

test("a body that fails is not finished by the encoder", async () => {
  for (const coding of ["br", "gzip"]) {
    let sent = false;
    const failing = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent) return c.error(new Error("the source broke"));
        sent = true;
        c.enqueue(new TextEncoder().encode("half"));
      },
    });
    const { res } = await run(
      new Request("http://h/", { headers: { "Accept-Encoding": coding } }),
      () => new Response(failing, { headers: { "Content-Type": "text/html" } }),
    );
    assert.equal(res.headers.get("Content-Encoding"), coding);
    await assert.rejects(res.arrayBuffer(), /the source broke/, coding);
  }
});
