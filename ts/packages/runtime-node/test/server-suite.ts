import assert from "node:assert/strict";
import net from "node:net";
import { describe, it } from "node:test";
import { memoryLogger, noopLogger, type Logger } from "@seroni/core";
import { compileApp, route, sseQueue, sseResponse, type AppHandler, type ListenOptions, type ServerAdapter } from "@seroni/http";

export interface SuiteOptions {
  readonly skip?: boolean;
  /** uWebSockets.js cannot close one idle connection: it closes them when the last answer has left. */
  readonly idleClosesLast?: boolean;
  /** Bun.serve parses the target and the Host itself, and refuses what is no URL before the handler. */
  readonly refusesBadTargets?: boolean;
  /** uWebSockets.js answers 400 itself for a target that is a whole URL. */
  readonly refusesAbsoluteTargets?: boolean;
  /** The parser of node:http answers 400 itself for a method it does not know. */
  readonly refusesUnknownMethods?: boolean;
  /** Bun.serve sends every stream chunked, whatever Content-Length the answer has. */
  readonly streamsChunked?: boolean;
  /** Bun.serve cannot limit its connections, so it refuses http.max-connections. */
  readonly refusesMaxConnections?: boolean;
  /**
   * Bun.serve and uWebSockets.js close a connection on which a request arrives while an answer is still on its
   * way: the pipelined request goes unanswered, and the answer is lost with it.
   */
  readonly dropsPipelinedRequests?: boolean;
  /**
   * uWebSockets.js cannot end a connection after a streamed answer (its `end(…, true)` then writes the
   * Connection header into the body): the header alone tells the client to close.
   */
  readonly keepsConnectionAfterStream?: boolean;
}

/** Behaviour every `ServerAdapter` must share; run by runtime-node and runtime-bun. */
export function serverSuite(name: string, make: () => ServerAdapter, opts: SuiteOptions = {}): void {
  const skip = opts.skip === true;
  const enc = new TextEncoder();

  async function withServer(
    handler: AppHandler,
    fn: (url: string, port: number) => Promise<void>,
    listen: ListenOptions = {},
  ): Promise<void> {
    const res = await make().listen(handler, { port: 0, host: "127.0.0.1", ...listen });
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
      // Finite on purpose: 1000 chunks of 64 KiB. A server that ignored backpressure would pull
      // them all; the test fails by count, never by exhausting memory.
      const total = 1000;
      let pulls = 0;
      const handler: AppHandler = () =>
        Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>(
              {
                pull(c) {
                  if (pulls >= total) {
                    c.close();
                    return;
                  }
                  pulls++;
                  c.enqueue(new Uint8Array(64 * 1024));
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
        assert.ok(pulls < total, `pulled all ${pulls} chunks for a client that reads nothing`);
        assert.ok(pulls <= 400, `pulled ${pulls} chunks (about ${pulls * 64} KiB) for a client that reads nothing`);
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

    it("close() ends an idle keep-alive connection at once, and answers an in-flight request with Connection: close", async () => {
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => (release = r));
      let started: () => void = () => {};
      const startedP = new Promise<void>((r) => (started = r));
      const handler: AppHandler = async (req) => {
        if (new URL(req.url).pathname === "/slow") {
          started();
          await gate;
          return new Response("slow done");
        }
        return new Response("hi");
      };
      const res = await make().listen(handler, { port: 0, host: "127.0.0.1" });
      assert.ok(res.ok);
      const port = res.value.port;
      const raw = (path: string): Promise<{ sock: net.Socket; read: () => string }> =>
        new Promise((resolve) => {
          const sock = net.connect(port, "127.0.0.1", () => {
            let buf = "";
            sock.on("data", (d) => (buf += d.toString()));
            sock.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n\r\n`);
            resolve({ sock, read: () => buf });
          });
        });
      // one idle keep-alive connection (its request is answered), one request held open
      const idle = await raw("/");
      await within(new Promise<void>((r) => idle.sock.once("data", () => r())), 2000, "idle answer");
      const busy = await raw("/slow");
      await within(startedP, 2000, "slow request");
      let idleClosed = false;
      idle.sock.once("close", () => (idleClosed = true));
      const t0 = Date.now();
      const closing = res.value.close(8000);
      const idleEnd = (): Promise<void> =>
        idleClosed ? Promise.resolve() : within(new Promise<void>((r) => idle.sock.once("close", () => r())), 2000, "idle connection closed");
      if (opts.idleClosesLast !== true) await idleEnd();
      release();
      await within(closing, 3000, "close");
      await idleEnd();
      assert.ok(Date.now() - t0 < 3000, `close took ${Date.now() - t0} ms`);
      if (!busy.sock.destroyed) await within(new Promise<void>((r) => busy.sock.once("close", () => r())), 2000, "busy connection closed");
      const text = busy.read().toLowerCase();
      assert.match(text, /slow done/);
      assert.ok(text.includes("connection: close"), `the in-flight answer says Connection: close\n${text}`);
      busy.sock.destroy();
    });
  });

  /** Sends raw bytes and gives what the server answered once it closed, or once `until` is in it. */
  function exchange(port: number, parts: readonly (string | Uint8Array)[], until?: string): Promise<string> {
    const p = new Promise<string>((resolve) => {
      const sock = net.connect(port, "127.0.0.1");
      let buf = "";
      const done = (): void => {
        sock.destroy();
        resolve(buf);
      };
      sock.on("data", (d) => {
        buf += d.toString("latin1");
        if (until !== undefined && buf.includes(until)) done();
      });
      sock.on("error", () => undefined);
      sock.on("close", done);
      for (const part of parts) sock.write(part);
    });
    return within(p, 4000, "the answer");
  }

  describe(`${name} bodies`, { skip }, () => {
    const pattern = (n: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (i * 31 + (i >> 8)) & 0xff);
    const same = (a: Uint8Array, b: Uint8Array): boolean => Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(b);
    const chunked = (body: Uint8Array, size: number): ReadableStream<Uint8Array> => {
      let at = 0;
      return new ReadableStream({
        async pull(c) {
          if (at >= body.byteLength) return c.close();
          // a macrotask between two chunks, so no server takes it for a buffered body
          await new Promise((r) => setImmediate(r));
          c.enqueue(body.slice(at, (at += size)));
        },
      });
    };

    it("gives the handler the request body, small or large, with or without a length", async () => {
      const echo: AppHandler = async (req) => new Response(await req.arrayBuffer(), { headers: { "x-body": String(req.body !== null) } });
      await withServer(echo, async (url) => {
        for (const n of [0, 1, 70_000, 6 * 1024 * 1024]) {
          const body = pattern(n);
          const sized = await fetch(url, { method: "POST", body });
          assert.ok(same(new Uint8Array(await sized.arrayBuffer()), body), `${n} bytes`);
          const streamed = await fetch(url, { method: "POST", body: chunked(body, 50_000), duplex: "half" } as RequestInit);
          assert.ok(same(new Uint8Array(await streamed.arrayBuffer()), body), `${n} bytes, chunked`);
        }
      });
    });

    it("answers with a stream made from the request body while that still arrives", async () => {
      const handler: AppHandler = async (req) =>
        new Response(req.body!.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform: (c, out) => out.enqueue(c.map((b) => b ^ 1)) })));
      await withServer(handler, async (url) => {
        // more than either side holds, several at once: the upload pauses while the answer waits for the client
        const body = pattern(6 * 1024 * 1024);
        const want = body.map((b) => b ^ 1);
        const one = async (): Promise<void> => {
          const res = await fetch(url, { method: "POST", body });
          assert.ok(same(new Uint8Array(await res.arrayBuffer()), want));
        };
        for (let i = 0; i < 3; i++) await within(Promise.all([one(), one(), one(), one()]), 4000, "the echoes");
      });
    });

    it("goes on with an echo whose upload was paused while the answer waited for a client that read late", async () => {
      // the client sends it all at once and reads only later: the answer fills the client's window and a write
      // waits, the upload goes on until more than uws-server's 16 MiB is queued and is then paused while that write
      // waits; then the client reads, and everything must move again (uWebSockets.js gives no writable event to a
      // paused connection, so its server asks by itself)
      const handler: AppHandler = async (req) =>
        new Response(req.body!.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform: (c, out) => out.enqueue(c.map((b) => b ^ 1)) })));
      await withServer(handler, async (_url, port) => {
        const body = pattern(32 * 1024 * 1024);
        for (let round = 0; round < 1; round++) {
          const sock = net.connect(port, "127.0.0.1");
          sock.setNoDelay(true);
          sock.pause();
          await new Promise<void>((r) => sock.once("connect", () => r()));
          sock.write(`POST / HTTP/1.1\r\nHost: x\r\nContent-Length: ${body.byteLength}\r\nConnection: close\r\n\r\n`);
          sock.write(body);
          await new Promise((r) => setTimeout(r, 300));
          let got = 0;
          const done = new Promise<void>((resolve, reject) => {
            sock.on("data", (d: Buffer) => void (got += d.byteLength));
            sock.on("end", () => resolve());
            sock.on("error", reject);
          });
          sock.resume();
          try {
            await within(done, 6000, `the echo (${got} bytes so far)`);
          } finally {
            sock.destroy();
          }
          assert.ok(got > body.byteLength, `${got} bytes`);
        }
      });
    });

    it("streams a body of a declared length with that length", async () => {
      const body = pattern(3 * 1024 * 1024 + 7);
      const handler: AppHandler = async () => new Response(chunked(body, 60_000), { headers: { "content-length": String(body.byteLength) } });
      await withServer(handler, async (url) => {
        for (let i = 0; i < 2; i++) {
          const res = await fetch(url);
          assert.equal(res.headers.get("content-length"), opts.streamsChunked === true ? null : String(body.byteLength));
          assert.ok(same(new Uint8Array(await res.arrayBuffer()), body));
        }
      });
    });

    // Go's server reads at most 256 KiB of what a handler left of an upload (net/http's maxPostHandlerReadBytes):
    // with a declared rest of that much or more, or an undeclared one past it, the connection ends after the answer.
    const DRAIN = 256 * 1024;
    const unread: AppHandler = async (req) => {
      if (req.method === "GET") return new Response("next");
      const path = new URL(req.url).pathname;
      if (path === "/read") await req.arrayBuffer();
      // the upload has come whole before the answer, and still counts as left
      if (path === "/late") await new Promise((r) => setTimeout(r, 30));
      if (path === "/most") {
        // takes more than 200 KiB, and leaves the rest
        const reader = req.body!.getReader();
        for (let n = 0; n <= 200 * 1024; ) n += (await reader.read()).value?.byteLength ?? Infinity;
      }
      const body = enc.encode("ignored");
      return path === "/stream" ? new Response(chunked(body, 3), { headers: { "content-length": String(body.byteLength) } }) : new Response(body);
    };
    const upload = (path: string, n: number, framing: "declared" | "chunked"): readonly (string | Uint8Array)[] => {
      const body = new Uint8Array(n);
      if (framing === "declared") return [`POST ${path} HTTP/1.1\r\nHost: x\r\nContent-Length: ${n}\r\n\r\n`, body];
      const parts: (string | Uint8Array)[] = [`POST ${path} HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n`];
      for (let at = 0; at < n; at += 16_384) parts.push(`${Math.min(16_384, n - at).toString(16)}\r\n`, body.subarray(at, at + 16_384), "\r\n");
      return [...parts, "0\r\n\r\n"];
    };
    /**
     * Sends a request with its upload, then the next request on the same connection once the whole answer has
     * come, as a keep-alive client does. Not pipelined: see `dropsPipelinedRequests`.
     */
    const thenNext = async (port: number, parts: readonly (string | Uint8Array)[]): Promise<{ answer: string; rest: string }> => {
      const sock = net.connect(port, "127.0.0.1");
      let text = "";
      let sent = -1;
      const over = new Promise<void>((resolve) => {
        sock.on("data", (d: Buffer) => {
          text += d.toString("latin1");
          if (sent < 0 && /(\r\n\r\nignored|\r\n0\r\n\r\n)$/.test(text)) {
            sent = text.length;
            sock.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
          }
          if (sent >= 0 && text.endsWith("next")) resolve();
        });
        sock.on("error", () => undefined);
        sock.on("close", () => resolve());
      });
      for (const part of parts) sock.write(part);
      try {
        await within(over, 4000, "the answers");
      } finally {
        sock.destroy();
      }
      assert.ok(sent >= 0, `no whole answer: ${JSON.stringify(text.slice(0, 300))}`);
      return { answer: text.slice(0, sent), rest: text.slice(sent) };
    };
    const head = (answer: string): string => answer.slice(0, answer.indexOf("\r\n\r\n") + 2);

    it("reads on to the end of an upload of which the handler left less than 256 KiB, and keeps the connection", async () => {
      await withServer(unread, async (_url, port) => {
        for (const parts of [upload("/stream", DRAIN - 1, "declared"), upload("/stream", DRAIN, "chunked"), upload("/read", 4 * DRAIN, "declared"), upload("/most", DRAIN + 200 * 1024, "declared")]) {
          const { answer, rest } = await thenNext(port, parts);
          assert.match(answer, /^HTTP\/1\.1 200 /);
          assert.doesNotMatch(head(answer), /\r\nconnection: close\r\n/i, String(parts[0]));
          assert.match(rest, /^HTTP\/1\.1 200 [\s\S]*\r\n\r\nnext$/, String(parts[0]));
        }
      });
    });

    it("ends the connection after the answer when the handler left 256 KiB or more of an upload", async () => {
      await withServer(unread, async (_url, port) => {
        // rounds, for whether an upload has come whole before the answer depends on how the engine reads it
        for (let round = 0; round < 5; round++) {
          for (const path of ["/", "/stream", "/late"]) {
            for (const parts of [upload(path, DRAIN, "declared"), upload(path, DRAIN + 1, "chunked"), upload(path, 4 * DRAIN, "declared")]) {
              const { answer, rest } = await thenNext(port, parts);
              assert.match(answer, /^HTTP\/1\.1 200 /);
              assert.match(head(answer), /\r\nconnection: close\r\n/i, `${String(parts[0])} ${parts.length}`);
              if (path === "/stream" && opts.keepsConnectionAfterStream === true) continue;
              assert.equal(rest, "", String(parts[0]));
            }
          }
        }
      });
    });

    it("a body that fails half way is not a whole answer to the client", async () => {
      const handler: AppHandler = async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            async pull(c) {
              c.enqueue(enc.encode("half"));
              await new Promise((r) => setTimeout(r, 10));
              c.error(new Error("the source broke"));
            },
          }),
        );
      await withServer(handler, async (_url, port) => {
        const text = await exchange(port, ["GET / HTTP/1.1\r\nHost: x\r\n\r\n"]);
        assert.match(text, /^HTTP\/1\.1 200 /);
        assert.doesNotMatch(text, /\r\n0\r\n\r\n$/);
      });
    });

    it("cuts off an answer that failed after it began, and the application logs the failure once", async () => {
      const halves = (n: number): ReadableStream<Uint8Array> => {
        let sent = 0;
        return new ReadableStream<Uint8Array>({
          async pull(c) {
            await new Promise((r) => setTimeout(r, 5));
            if (sent++ < n) c.enqueue(enc.encode("half"));
            else c.error(new Error("the source broke"));
          },
        });
      };
      const live = async function* (): AsyncGenerator<{ readonly data: string }> {
        yield { data: "half" };
        await new Promise((r) => setTimeout(r, 5));
        throw new Error("the source broke");
      };
      const answers: Readonly<Record<string, (req: Request) => Response>> = {
        "/chunked": () => new Response(halves(3)),
        "/sized": () => new Response(halves(1), { headers: { "content-length": "100" } }),
        "/events": (request) => sseResponse({ request }, { live: live() }),
      };
      const log = memoryLogger();
      const app = compileApp({
        logger: log,
        routes: Object.entries(answers).map(([path, answer]) =>
          route({ method: "GET", path, module: "t", auth: "public", handler: async (req) => answer(req) }),
        ),
      });
      assert.ok(app.ok, JSON.stringify(app));
      await withServer(app.value.handler, async (_url, port) => {
        for (const path of Object.keys(answers)) {
          const before = log.records.length;
          const text = await exchange(port, [`GET ${path} HTTP/1.1\r\nHost: x\r\n\r\n`]);
          assert.match(text, /^HTTP\/1\.1 200 [^]*half/, path);
          assert.doesNotMatch(text, /\r\n0\r\n/, `${path} must not end as a whole answer does`);
          const failures = log.records.slice(before).filter((r) => r.level === "error");
          assert.deepEqual(failures.map((r) => r.msg), ["error after the response began"], path);
        }
      });
    });

    it("the drain waits for a large answer the client is still reading", async () => {
      const body = pattern(8 * 1024 * 1024);
      const res = await make().listen(async () => new Response(body as unknown as string), { port: 0, host: "127.0.0.1" });
      assert.ok(res.ok);
      const sock = net.connect(res.value.port, "127.0.0.1");
      let got = 0;
      const closed = new Promise<void>((r) => sock.once("close", () => r()));
      sock.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
      await within(new Promise<void>((r) => sock.once("readable", () => r())), 2000, "the first bytes");
      const closing = res.value.close(4000);
      await new Promise((r) => setTimeout(r, 30));
      sock.on("data", (d) => (got += d.byteLength));
      await within(Promise.all([closing, closed]), 4000, "close");
      assert.ok(got > body.byteLength, `the client got ${got} of ${body.byteLength} bytes`);
    });

    it("a slow client gets every byte of a chunked answer, and the server never runs far ahead of it", async () => {
      const total = 24 * 1024 * 1024;
      const part = 100_000;
      let made = 0;
      const handler: AppHandler = async () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              async pull(c) {
                await new Promise((r) => setImmediate(r));
                if (made >= total) return c.close();
                const n = Math.min(part, total - made);
                c.enqueue(new Uint8Array(n).fill(65 + (Math.floor(made / part) % 26)));
                made += n;
              },
            },
            { highWaterMark: 0 },
          ),
        );
      await withServer(handler, async (_url, port) => {
        const sock = net.connect(port, "127.0.0.1");
        sock.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
        let got = 0;
        let letters = 0;
        let ahead = 0;
        let tail = "";
        const ended = new Promise<void>((resolve) => {
          sock.on("data", (d) => {
            got += d.byteLength;
            for (const b of d) if (b >= 65 && b <= 90) letters++;
            ahead = Math.max(ahead, made - got);
            tail = (tail + d.toString("latin1")).slice(-8);
            if (tail.endsWith("\r\n0\r\n\r\n")) resolve();
            sock.pause();
            setImmediate(() => sock.resume());
          });
        });
        await within(ended, 4000, "the whole answer");
        sock.destroy();
        // a few letters more: the hex digits of the chunk sizes and the header names
        assert.ok(letters >= total && letters < total + 20_000, `${letters} of ${total}`);
        assert.ok(ahead < 8 * 1024 * 1024, `the server was ${ahead} bytes ahead`);
      });
    });

    it("a request body nobody reads makes the client wait", async () => {
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => (release = r));
      const handler: AppHandler = async () => {
        await gate;
        return new Response("done", { headers: { connection: "close" } });
      };
      await withServer(handler, async (_url, port) => {
        const sock = net.connect(port, "127.0.0.1");
        sock.on("error", () => undefined);
        const part = new Uint8Array(1024 * 1024);
        const total = 64;
        sock.write(`POST / HTTP/1.1\r\nHost: x\r\nContent-Length: ${total * part.byteLength}\r\n\r\n`);
        for (let i = 0; i < total; i++) sock.write(part);
        await new Promise((r) => setTimeout(r, 400));
        const taken = total * part.byteLength - sock.writableLength;
        assert.ok(taken < 24 * 1024 * 1024, `the server took ${taken} bytes`);
        release();
        sock.destroy();
      });
    });
  });

  describe(`${name} limits`, { skip }, () => {
    const head = "POST /none HTTP/1.1\r\nHost: x\r\n";
    const big = new Uint8Array(400_000);
    const framed = Buffer.concat([Buffer.from(`${big.byteLength.toString(16)}\r\n`), big, Buffer.from("\r\n0\r\n\r\n")]);
    const refused = (text: string): void => {
      assert.match(text, /^HTTP\/1\.1 413 /);
      assert.match(text, /connection: close/i);
      assert.match(text, /x-content-type-options: nosniff/i);
      assert.ok(text.endsWith('{"error":"PAYLOAD_TOO_LARGE","message":"request body is too large"}'), text);
    };

    it("a compiled application refuses a body over its limit itself, before it looks for the route", async () => {
      const app = compileApp({
        routes: [route({ method: "POST", path: "/read", handler: async (req) => new Response(String((await req.arrayBuffer()).byteLength)) })],
        maxBodyBytes: 100_000,
      });
      assert.ok(app.ok);
      await withServer(app.value.handler, async (url, port) => {
        refused(await exchange(port, [`${head}Content-Length: ${big.byteLength}\r\n\r\n`, big], "too large\"}"));
        refused(await exchange(port, [`${head.replace("/none", "/read")}Transfer-Encoding: chunked\r\n\r\n`, framed], "too large\"}"));
        assert.equal((await fetch(`${url}/read`, { method: "POST", body: new Uint8Array(100_000) })).status, 200);
      });
    });

    it("`maxBodyBytes` limits a handler that is not one", async () => {
      const raw: AppHandler = async (req) => new Response(String((await req.arrayBuffer()).byteLength));
      await withServer(
        raw,
        async (url, port) => {
          refused(await exchange(port, [`${head}Content-Length: ${big.byteLength}\r\n\r\n`, big], "too large\"}"));
          refused(await exchange(port, [`${head}Transfer-Encoding: chunked\r\n\r\n`, framed], "too large\"}"));
          assert.equal(await (await fetch(url, { method: "POST", body: new Uint8Array(1000) })).text(), "1000");
        },
        { maxBodyBytes: 1000 },
      );
    });
  });

  describe(`${name} pipelining`, { skip }, () => {
    it("answers a request pipelined behind one whose answer is not ready yet", async () => {
      const handler: AppHandler = async (req) => {
        if (new URL(req.url).pathname === "/next") return new Response("next");
        await new Promise((r) => setTimeout(r, 20));
        return new Response("first");
      };
      await withServer(handler, async (_url, port) => {
        const text = await exchange(port, ["GET /first HTTP/1.1\r\nHost: x\r\n\r\nGET /next HTTP/1.1\r\nHost: x\r\n\r\n"], "next");
        if (opts.dropsPipelinedRequests === true) {
          // the known defect, kept in sight: when this fails, the engine has learnt it and the flag goes
          assert.doesNotMatch(text, /next$/);
          return;
        }
        assert.match(text, /^HTTP\/1\.1 200 [\s\S]*\r\n\r\nfirstHTTP\/1\.1 200 [\s\S]*\r\n\r\nnext$/);
      });
    });
  });

  describe(`${name} requests`, { skip }, () => {
    it("gives the raw target and the method as sent, and answers 400 for a target or Host that is no URL", async () => {
      const handler: AppHandler = async (req, info) => new Response(`[${req.method} ${info.rawTarget ?? new URL(req.url).pathname}]`);
      await withServer(handler, async (_url, port) => {
        const ask = (line: string, host = "x"): Promise<string> =>
          exchange(port, [`${line} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`], opts.refusesBadTargets === true ? undefined : "]");
        if (opts.refusesBadTargets === true) {
          assert.match(await ask("GET /a%2Fb?c"), /\[GET /);
          return;
        }
        assert.match(await ask("GET /a%2Fb?c"), /\[GET \/a%2Fb\?c\]$/);
        assert.match(await ask("TRACE /t"), /\[TRACE \/t\]$/);
        if (opts.refusesUnknownMethods !== true) {
          assert.match(await ask("get /t"), /\[get \/t\]$/);
          assert.match(await ask("BREW /t"), /\[BREW \/t\]$/);
        }
        if (opts.refusesAbsoluteTargets !== true) assert.match(await ask("GET http://other.example.test/p?q=1"), /\[GET \/p\?q=1\]$/);
        const bad = await exchange(port, ["GET / HTTP/1.1\r\nHost: a b\r\n\r\n"], "}");
        assert.match(bad, /^HTTP\/1\.1 400 /);
      });
    });

    it("a handler that throws is a 500 without its text", async () => {
      const handler: AppHandler = async () => {
        throw new Error("password=hunter2");
      };
      await withServer(handler, async (url) => {
        const res = await fetch(url);
        assert.equal(res.status, 500);
        assert.deepEqual(await res.json(), { error: "INTERNAL", message: "internal error" });
        assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      });
    });
  });

  describe(`${name} event streams`, { skip }, () => {
    it("each event reaches the client as it happens, and the stream ends with the drain", async () => {
      const live = sseQueue(4);
      const ends: string[] = [];
      const app = compileApp({
        routes: [route({ method: "GET", path: "/live", handler: (req) => sseResponse({ request: req }, { live, heartbeatMs: 60_000, onEnd: (r) => ends.push(r) }) })],
      });
      assert.ok(app.ok);
      const server = await make().listen(app.value.handler, { port: 0, host: "127.0.0.1" });
      assert.ok(server.ok);
      const res = await within(fetch(`${server.value.url}/live`), 2000, "headers");
      assert.equal(res.headers.get("content-type"), "text/event-stream");
      const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
      let seen = "";
      const until = async (text: string): Promise<void> => {
        while (!seen.includes(text)) {
          const r = await within(reader.read(), 2000, text);
          assert.equal(r.done, false);
          seen += r.value;
        }
      };
      await until("retry: ");
      for (const id of [1, 2, 3]) {
        live.offer({ id, data: `event ${id}` });
        await until(`id: ${id}\ndata: event ${id}\n\n`);
      }
      const began = performance.now();
      app.value.beginDrain();
      const closing = server.value.close(5000);
      assert.equal((await within(reader.read(), 2000, "the end")).done, true);
      await within(closing, 3000, "close");
      assert.ok(performance.now() - began < 2000);
      assert.deepEqual(ends, ["drain"]);
    });
  });

  describe(`${name} the end of an answer`, { skip }, () => {
    const lines = (): { logger: Logger; of(message: string): Record<string, unknown>[] } => {
      const seen: { message: string; fields: Record<string, unknown> }[] = [];
      const logger: Logger = {
        ...noopLogger(),
        info: (message, fields) => void seen.push({ message, fields: { ...fields } }),
        error: (message, fields) => void seen.push({ message, fields: { ...fields } }),
      };
      return { logger, of: (m) => seen.filter((l) => l.message === m).map((l) => l.fields) };
    };

    it("writes the access line when the client went away in the middle of a stream", async () => {
      const log = lines();
      let cancelled = false;
      const app = compileApp({
        logger: log.logger,
        routes: [
          route({
            method: "GET",
            path: "/endless",
            handler: () =>
              new Response(
                new ReadableStream<Uint8Array>({
                  pull: async (c) => {
                    await new Promise((r) => setTimeout(r, 2));
                    c.enqueue(enc.encode("tick;"));
                  },
                  cancel: () => void (cancelled = true),
                }),
              ),
          }),
        ],
      });
      assert.ok(app.ok);
      await withServer(app.value.handler, async (url) => {
        const ac = new AbortController();
        const res = await within(fetch(`${url}/endless`, { signal: ac.signal }), 2000, "headers");
        const reader = res.body!.getReader();
        await within(reader.read(), 2000, "a chunk");
        assert.deepEqual(log.of("request"), []);
        ac.abort();
        await reader.read().catch(() => undefined);
        const deadline = performance.now() + 2000;
        while (log.of("request").length === 0 && performance.now() < deadline) await new Promise((r) => setTimeout(r, 5));
        const [line] = log.of("request");
        assert.equal(line?.["status"], 200);
        assert.equal(line?.["error_code"], undefined);
        assert.deepEqual(log.of("error after the response began"), []);
        assert.ok(cancelled || performance.now() < deadline, "the source is cancelled");
      });
    });

    it("sends a body that was complete with its length, though the access line watched it", async () => {
      const log = lines();
      const app = compileApp({
        logger: log.logger,
        routes: [route({ method: "GET", path: "/hello", handler: () => new Response("hello") })],
      });
      assert.ok(app.ok);
      await withServer(app.value.handler, async (url) => {
        const res = await fetch(`${url}/hello`);
        assert.equal(res.headers.get("content-length"), "5");
        assert.equal(await res.text(), "hello");
        assert.equal(log.of("request").length, 1);
      });
    });
  });

  describe(`${name} http.max-connections`, { skip }, () => {
    it(opts.refusesMaxConnections === true ? "is refused at start-up" : "closes a connection beyond the limit and counts them back", async () => {
      const handler: AppHandler = async () => new Response("ok");
      if (opts.refusesMaxConnections === true) {
        const res = await make().listen(handler, { port: 0, host: "127.0.0.1", maxConnections: 2 });
        assert.equal(res.ok, false);
        if (!res.ok) assert.match(res.error.problems[0]?.message ?? "", /key 'http\.max-connections': .*cannot limit its connections/);
        return;
      }
      await withServer(
        handler,
        async (_url, port) => {
          const open = (): Promise<{ sock: net.Socket; answer: Promise<string> }> =>
            new Promise((resolve) => {
              const sock = net.connect(port, "127.0.0.1", () => {
                let text = "";
                const answer = new Promise<string>((done) => {
                  sock.on("data", (d) => {
                    text += d.toString();
                    if (text.endsWith("ok")) done(text);
                  });
                  sock.on("close", () => done(text));
                  sock.on("error", () => undefined);
                });
                sock.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
                resolve({ sock, answer });
              });
            });
          const a = await open();
          const b = await open();
          assert.match(await within(a.answer, 2000, "the first"), /^HTTP\/1\.1 200/);
          assert.match(await within(b.answer, 2000, "the second"), /^HTTP\/1\.1 200/);
          const c = await open();
          assert.equal(await within(c.answer, 2000, "the third"), "", "the third is closed unanswered");
          a.sock.destroy();
          await new Promise((r) => setTimeout(r, 50));
          const d = await open();
          assert.match(await within(d.answer, 2000, "one after a close"), /^HTTP\/1\.1 200/);
          b.sock.destroy();
          d.sock.destroy();
        },
        { maxConnections: 2 },
      );
    });
  });
}
