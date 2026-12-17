import assert from "node:assert/strict";
import net from "node:net";
import { describe, it } from "node:test";
import type { AppHandler, ServerAdapter } from "@seroni/http";

/** Behaviour every `ServerAdapter` must share; run by runtime-node and runtime-bun. */
export function serverSuite(name: string, make: () => ServerAdapter, opts: { skip?: boolean } = {}): void {
  const skip = opts.skip === true;
  const enc = new TextEncoder();

  async function withServer(handler: AppHandler, fn: (url: string, port: number) => Promise<void>): Promise<void> {
    const res = await make().listen(handler, { port: 0, host: "127.0.0.1" });
    assert.ok(res.ok, JSON.stringify(res));
    try {
      await fn(res.value.url, res.value.port);
    } finally {
      await res.value.close(200);
    }
  }

  function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
    let t: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, rej) => {
      t = setTimeout(() => rej(new Error(`timed out waiting for ${what}`)), ms);
    });
    return Promise.race([p, timeout]).finally(() => clearTimeout(t));
  }

  describe(`${name} response streaming`, { skip }, () => {
    it("sends headers and the first chunk before the body ends", async () => {
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => (release = r));
      const handler: AppHandler = () =>
        Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              async start(c) {
                c.enqueue(enc.encode("first;"));
                await gate;
                c.enqueue(enc.encode("second"));
                c.close();
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          ),
        );
      await withServer(handler, async (url) => {
        const res = await within(fetch(url), 2000, "headers");
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("content-type"), "text/event-stream");
        const reader = res.body!.getReader();
        const a = await within(reader.read(), 2000, "first chunk");
        assert.equal(new TextDecoder().decode(a.value), "first;");
        release();
        let rest = "";
        for (;;) {
          const r = await within(reader.read(), 2000, "rest");
          if (r.done) break;
          rest += new TextDecoder().decode(r.value);
        }
        assert.equal(rest, "second");
      });
    });

    it("a client disconnect aborts the request signal and cancels the body", async () => {
      let signal: AbortSignal | undefined;
      let cancelled: () => void = () => {};
      const cancelledP = new Promise<void>((r) => (cancelled = r));
      const handler: AppHandler = (req) => {
        signal = req.signal;
        return Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                c.enqueue(enc.encode("hello"));
              },
              cancel() {
                cancelled();
              },
            }),
          ),
        );
      };
      await withServer(handler, async (url) => {
        const ctl = new AbortController();
        const res = await within(fetch(url, { signal: ctl.signal }), 2000, "headers");
        const reader = res.body!.getReader();
        await within(reader.read(), 2000, "first chunk");
        const aborted = new Promise<void>((r) => signal!.addEventListener("abort", () => r(), { once: true }));
        ctl.abort();
        await within(Promise.all([aborted, cancelledP]), 3000, "abort signal and body cancel");
        assert.equal(signal!.aborted, true);
      });
    });

    it("keeps fixed-length bodies fixed and sends no body for HEAD, 204 and 304", async () => {
      const handler: AppHandler = (req) => {
        const p = new URL(req.url).pathname;
        if (p === "/204") return Promise.resolve(new Response(null, { status: 204 }));
        if (p === "/304") return Promise.resolve(new Response(null, { status: 304, headers: { etag: '"x"' } }));
        return Promise.resolve(new Response("hello world", { headers: { "content-type": "text/plain" } }));
      };
      await withServer(handler, async (url) => {
        const get = await fetch(`${url}/x`);
        assert.equal(await get.text(), "hello world");
        assert.equal(get.headers.get("content-length"), "11");
        assert.equal(get.headers.get("transfer-encoding"), null);
        const head = await fetch(`${url}/x`, { method: "HEAD" });
        assert.equal(head.status, 200);
        assert.equal(await head.text(), "");
        const r204 = await fetch(`${url}/204`);
        assert.equal(r204.status, 204);
        assert.equal(await r204.text(), "");
        const r304 = await fetch(`${url}/304`);
        assert.equal(r304.status, 304);
        assert.equal(r304.headers.get("etag"), '"x"');
        assert.equal(await r304.text(), "");
      });
    });

    it("emits every Set-Cookie header separately", async () => {
      const handler: AppHandler = () => {
        const h = new Headers();
        h.append("set-cookie", "a=1; Path=/");
        h.append("set-cookie", "b=2; Path=/");
        return Promise.resolve(new Response("ok", { headers: h }));
      };
      await withServer(handler, async (url) => {
        const res = await fetch(url);
        assert.deepEqual(res.headers.getSetCookie(), ["a=1; Path=/", "b=2; Path=/"]);
      });
    });

    it("pauses the body while the client does not read (backpressure)", async () => {
      let pulls = 0;
      const chunk = new Uint8Array(64 * 1024);
      const handler: AppHandler = () =>
        Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>(
              {
                pull(c) {
                  pulls++;
                  c.enqueue(chunk);
                },
              },
              { highWaterMark: 0 },
            ),
          ),
        );
      await withServer(handler, async (_url, port) => {
        const sock = net.connect(port, "127.0.0.1");
        await new Promise<void>((r) => sock.once("connect", () => r()));
        sock.pause();
        sock.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
        await new Promise((r) => setTimeout(r, 400));
        const first = pulls;
        await new Promise((r) => setTimeout(r, 300));
        // A client that never reads stalls the producer; an unbounded loop would pull thousands of times.
        assert.ok(pulls < 2000, `pulled ${pulls} chunks without a reader`);
        assert.ok(pulls - first < 5, `still pulling: ${first} -> ${pulls}`);
        sock.destroy();
      });
    });

    it("close() is bounded while a stream is still open", async () => {
      const handler: AppHandler = () =>
        Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                c.enqueue(enc.encode("x"));
              },
            }),
          ),
        );
      const res = await make().listen(handler, { port: 0, host: "127.0.0.1" });
      assert.ok(res.ok);
      const r = await fetch(res.value.url);
      const reader = r.body!.getReader();
      await within(reader.read(), 2000, "first chunk");
      const started = Date.now();
      await within(res.value.close(150), 5000, "close");
      assert.ok(Date.now() - started < 4000);
      await reader.cancel().catch(() => {});
    });
  });
}
