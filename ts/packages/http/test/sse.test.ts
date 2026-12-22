import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ServerAdapter } from "../src/index.ts";
import { compileApp, route, sseQueue, sseResponse, lastEventId, TestClient, type SseEvent } from "../src/index.ts";

const history: SseEvent[] = [1, 2, 3, 4, 5].map((n) => ({ id: n, type: "pick", data: `{"n":${n}}` }));

function replayFrom(events: readonly SseEvent[], calls: { n: number }) {
  return async (after: bigint, limit: number): Promise<readonly SseEvent[]> => {
    calls.n++;
    return events.filter((e) => BigInt(e.id ?? 0) > after).slice(0, limit);
  };
}

interface Frame {
  id: string;
  event: string;
  data: string;
  comment: string;
  retry: string;
}

/** Reads frames of an event stream, parsed as a client does. */
class Reader {
  readonly #reader: Pick<ReadableStreamDefaultReader<Uint8Array>, "read" | "cancel">;
  #buf = "";
  constructor(res: Response) {
    assert.ok(res.body);
    this.#reader = res.body.getReader();
  }
  async next(ms = 3000): Promise<Frame | undefined> {
    for (;;) {
      const at = this.#buf.indexOf("\n\n");
      if (at >= 0) {
        const block = this.#buf.slice(0, at);
        this.#buf = this.#buf.slice(at + 2);
        const f: Frame = { id: "", event: "", data: "", comment: "", retry: "" };
        const data: string[] = [];
        for (const line of block.split("\n")) {
          if (line.startsWith(":")) f.comment = line.slice(1).trim();
          else {
            const i = line.indexOf(": ");
            const k = line.slice(0, i);
            const v = line.slice(i + 2);
            if (k === "id") f.id = v;
            else if (k === "event") f.event = v;
            else if (k === "data") data.push(v);
            else if (k === "retry") f.retry = v;
          }
        }
        f.data = data.join("\n");
        return f;
      }
      const timeout = new Promise<"timeout">((r) => setTimeout(() => r("timeout"), ms));
      const r = await Promise.race([this.#reader.read(), timeout]);
      if (r === "timeout") throw new Error("no frame in time");
      if (r.done) return undefined;
      this.#buf += new TextDecoder().decode(r.value);
    }
  }
  cancel(): Promise<void> {
    return this.#reader.cancel();
  }
}

interface Served {
  readonly client: TestClient;
}

function serve(make: (req: Request) => Response): Served {
  const compiled = compileApp({
    routes: [route({ method: "GET", path: "/stream", handler: (req) => make(req) })],
  });
  assert.equal(compiled.ok, true);
  if (!compiled.ok) throw new Error("no app");
  return { client: new TestClient(compiled.value) };
}

/** A source over a request, without a drain. */
const src = (req: Request) => ({ request: req });

describe("sseResponse", () => {
  it("replays from the Last-Event-ID in pages, then follows live events without repeating one", async () => {
    const live = sseQueue(8);
    const calls = { n: 0 };
    const s = serve((req) => sseResponse(src(req), { live, replay: replayFrom(history, calls), replayLimit: 2 }));
    const res = await s.client.send({ path: "/stream", headers: { "Last-Event-ID": "2" } });
    assert.equal(res.headers.get("Content-Type"), "text/event-stream");
    assert.equal(res.headers.get("Cache-Control"), "no-cache");
    assert.equal(res.headers.get("X-Accel-Buffering"), "no");
    const c = new Reader(res);
    assert.equal((await c.next())?.retry, "3000");
    for (const want of ["3", "4", "5"]) {
      const f = await c.next();
      assert.deepEqual([f?.id, f?.event, f?.data], [want, "pick", `{"n":${want}}`]);
    }
    live.offer(history[4]!); // already replayed: not sent twice
    live.offer({ id: 6, type: "pick", data: `{"n":6}` });
    assert.equal((await c.next())?.id, "6");
    assert.equal(calls.n, 2, "a full page, then a short one");
    live.close();
    assert.equal(await c.next(), undefined, "the source ending ends the stream");
  });

  it("takes the cursor from the lastEventId query and starts live without one", async () => {
    const calls = { n: 0 };
    const liveA = sseQueue(8);
    const s = serve((req) => sseResponse(src(req), { live: liveA, replay: replayFrom(history, calls) }));
    const c = new Reader(await s.client.get("/stream?lastEventId=4"));
    await c.next();
    assert.equal((await c.next())?.id, "5");
    const fresh = new Reader(await s.client.get("/stream"));
    await fresh.next();
    liveA.offer({ id: 9, data: "line one\nline two\r\nline three" });
    const got = await fresh.next();
    assert.deepEqual([got?.id, got?.event, got?.data], ["9", "", "line one\nline two\nline three"]);
    assert.equal(calls.n, 1, "no cursor, no replay");
  });

  it("reads a cursor only when it is a non-negative integer", () => {
    const at = (h: string | null, q = "") =>
      lastEventId({
        request: { url: `http://x/s${q}`, headers: { get: (n: string) => (n === "Last-Event-ID" ? h : null) }, signal: new AbortController().signal },
      });
    assert.equal(at("7"), 7n);
    assert.equal(at(" 7 "), 7n);
    assert.equal(at(null, "?lastEventId=12"), 12n);
    assert.equal(at("7", "?lastEventId=12"), 7n);
    for (const bad of ["-1", "abc", "1.5", "9223372036854775808", ""]) assert.equal(at(bad), undefined, bad);
  });

  it("sends heartbeats while idle", async () => {
    const s = serve((req) => sseResponse(src(req), { live: sseQueue(1), heartbeatMs: 30 }));
    const c = new Reader(await s.client.get("/stream"));
    await c.next();
    const f = await c.next();
    assert.deepEqual([f?.comment, f?.id, f?.data], ["ping", "", ""]);
    await c.cancel();
  });

  it("refuses an event type with a line break, live and in the replay", async () => {
    let ended: [string, string | undefined] | undefined;
    const live = sseQueue(2);
    const s = serve((req) => sseResponse(src(req), { live, onEnd: (r, e) => (ended = [r, e?.message]) }));
    const c = new Reader(await s.client.get("/stream"));
    await c.next();
    live.offer({ id: 1, type: "pick\ndata: forged", data: "x" });
    await assert.rejects(c.next(), /line break/, "nothing of the event was written");
    assert.deepEqual(ended, ["bad-event", "sse: an event type must not contain a line break"]);

    ended = undefined;
    const bad = [{ id: 1, type: "a\rb", data: "x" }];
    const s2 = serve((req) => sseResponse(src(req), { replay: async () => bad, onEnd: (r) => (ended = [r, undefined]) }));
    const c2 = new Reader(await s2.client.get("/stream", { "Last-Event-ID": "0" }));
    await c2.next();
    await assert.rejects(c2.next(), /line break/);
    assert.equal(ended?.[0], "bad-event");
  });

  it("ends when the replay fails", async () => {
    let ended: [string, string | undefined] | undefined;
    const s = serve((req) =>
      sseResponse(src(req), {
        replay: async () => {
          throw new Error("log down");
        },
        onEnd: (r, e) => (ended = [r, e?.message]),
      }),
    );
    const c = new Reader(await s.client.get("/stream", { "Last-Event-ID": "3" }));
    await c.next();
    await assert.rejects(c.next(), /the replay after 3 failed: log down/);
    assert.deepEqual(ended, ["replay-failed", "sse: the replay after 3 failed: log down"]);
  });

  it("fails after the events it sent when the live source fails", async () => {
    let ended: [string, string | undefined] | undefined;
    const live = async function* (): AsyncGenerator<SseEvent> {
      yield { id: 1, data: "a" };
      throw new Error("source down");
    };
    const s = serve((req) => sseResponse(src(req), { live: live(), onEnd: (r, e) => (ended = [r, e?.message]) }));
    const c = new Reader(await s.client.get("/stream"));
    await c.next();
    assert.notEqual(await c.next(), undefined);
    await assert.rejects(c.next(), /source down/);
    assert.deepEqual(ended, ["source", "source down"]);
  });

  it("ends when the client goes and tells the source to stop", async () => {
    let returned = false;
    const live: AsyncIterable<SseEvent> = {
      [Symbol.asyncIterator]() {
        return {
          next: () => new Promise<IteratorResult<SseEvent>>(() => undefined),
          return: async () => {
            returned = true;
            return { done: true, value: undefined };
          },
        };
      },
    };
    let reason = "";
    const s = serve((req) => sseResponse(src(req), { live, onEnd: (r) => (reason = r) }));
    const c = new Reader(await s.client.get("/stream"));
    await c.next();
    await c.cancel();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(reason, "client");
    assert.equal(returned, true);
  });

  it("does not read the source while the client is not reading (bounded, with backpressure)", async () => {
    let pulled = 0;
    const live: AsyncIterable<SseEvent> = {
      [Symbol.asyncIterator]() {
        return {
          next: async () => ({ done: false, value: { id: ++pulled, data: "x".repeat(100) } }),
          return: async () => ({ done: true, value: undefined }),
        };
      },
    };
    const s = serve((req) => sseResponse(src(req), { live }));
    const res = await s.client.get("/stream");
    await new Promise((r) => setTimeout(r, 100)); // nobody reads
    assert.ok(pulled <= 4, `an unread stream pulled ${pulled} events from an endless source`);
    await res.body?.cancel();
  });

  it("is marked streamed", async () => {
    const s = serve((req) => sseResponse(src(req)));
    const res = await s.client.get("/stream");
    assert.equal((res as unknown as Record<symbol, unknown>)[Symbol.for("seroni.http.streamed")], true);
    await res.body?.cancel();
  });
});

describe("sseQueue", () => {
  it("is bounded: a full queue closes, the buffered events are still read, and offers fail", async () => {
    const q = sseQueue(2);
    assert.equal(q.offer({ id: 1, data: "a" }), true);
    assert.equal(q.offer({ id: 2, data: "b" }), true);
    assert.equal(q.offer({ id: 3, data: "c" }), false);
    assert.equal(q.overflowed, true);
    assert.equal(q.offer({ id: 4, data: "d" }), false);
    const it = q[Symbol.asyncIterator]();
    assert.equal((await it.next()).value?.id, 1);
    assert.equal((await it.next()).value?.id, 2);
    assert.equal((await it.next()).done, true);
  });
  it("hands an event to a waiting reader without buffering", async () => {
    const q = sseQueue(1);
    const it = q[Symbol.asyncIterator]();
    const p = it.next();
    q.offer({ id: 1, data: "a" });
    assert.equal(q.size, 0);
    assert.equal((await p).value?.id, 1);
    assert.throws(() => sseQueue(0), RangeError);
  });
});

describe("over a real server", () => {
  it("outlives the request timeout and ends when the drain begins", async () => {
    // the adapter `launch` takes by default: uWebSockets.js on Node, Bun.serve on Bun
    const rt = (await import(
      typeof (globalThis as { Bun?: unknown }).Bun !== "undefined" ? "../../runtime/dist/bun.js" : "../../runtime/dist/node.js"
    )) as { createServerAdapter(): ServerAdapter };
    const live = sseQueue(4);
    let reason = "";
    const compiled = compileApp({
      routes: [
        route({
          method: "GET",
          path: "/stream",
          handler: (req, h) =>
            sseResponse({ request: req, drainSignal: h.drainSignal }, { live, heartbeatMs: 60_000, onEnd: (r) => (reason = r) }),
        }),
      ],
    });
    assert.equal(compiled.ok, true);
    if (!compiled.ok) return;
    const listening = await rt.createServerAdapter().listen(compiled.value.handler, { host: "127.0.0.1", port: 0, requestTimeoutMs: 200 });
    assert.equal(listening.ok, true);
    if (!listening.ok) return;
    try {
      const c = new Reader(await fetch(`${listening.value.url}/stream`));
      await c.next();
      await new Promise((r) => setTimeout(r, 1300)); // well past the request timeout (Bun rounds it up to 1 s)
      live.offer({ id: 1, data: "late" });
      assert.equal((await c.next())?.data, "late");
      const began = performance.now();
      compiled.value.beginDrain();
      assert.equal(await c.next(), undefined, "a clean end");
      await listening.value.close(5000);
      assert.ok(performance.now() - began < 2000, "the stream did not hold the drain");
      assert.equal(reason, "drain");
    } finally {
      await listening.value.close(500);
    }
  });
});
