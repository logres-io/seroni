import assert from "node:assert/strict";
import { test } from "node:test";
import { bindDrain } from "@seroni/http";
import { h, type Patches } from "@seroni/views";
import { DEFAULT_LIVE_FALLBACK_POLL_MS, DEFAULT_LIVE_HEARTBEAT_MS, live, type LiveOptions, type LiveTimers } from "../src/index.ts";
import { built } from "./helpers.ts";

/** Timers a test fires by hand: no real time passes. */
class ManualTimers implements LiveTimers {
  readonly intervals: { ms: number; fn: () => void; live: boolean }[] = [];
  every(ms: number, fn: () => void): () => void {
    const t = { ms, fn, live: true };
    this.intervals.push(t);
    return () => {
      t.live = false;
    };
  }
  active(): { ms: number; fn: () => void }[] {
    return this.intervals.filter((t) => t.live);
  }
  fire(ms: number): void {
    const t = this.active().find((x) => x.ms === ms);
    if (t === undefined) throw new Error(`no timer of ${ms} ms`);
    t.fn();
  }
}

/** Reads a live answer as it arrives. */
class Reader {
  readonly #reader: { read(): Promise<{ done: boolean; value?: Uint8Array | undefined }>; cancel(): Promise<void> };
  text = "";
  done = false;
  constructor(res: Response) {
    assert.equal(res.status, 200);
    assert.ok((res.headers.get("content-type") ?? "").startsWith("text/event-stream"));
    this.#reader = (res.body as ReadableStream<Uint8Array>).getReader();
  }
  /** Reads until the text holds `want`, or the stream ends. */
  async until(want: string): Promise<string> {
    const dec = new TextDecoder();
    while (!this.text.includes(want) && !this.done) {
      const { value, done } = await this.#reader.read();
      if (done) this.done = true;
      else this.text += dec.decode(value);
    }
    return this.text;
  }
  async ended(): Promise<void> {
    while (!this.done) await this.until("\u0000never");
  }
  cancel(): Promise<void> {
    return this.#reader.cancel();
  }
}

const board = (n: number): ReturnType<typeof h> => h("div", { id: "board" }, `q${n}`);

function start(opts: LiveOptions, controller = new AbortController(), render?: (p: Patches, n: number) => void | Promise<void>) {
  const { ui } = built("test");
  const req = new Request("http://localhost/board", { headers: { "Datastar-Request": "true" }, signal: controller.signal });
  let renders = 0;
  const res = live(
    ui.views,
    req,
    async (p) => {
      renders += 1;
      if (render !== undefined) await render(p, renders);
      else p.outer(board(renders));
    },
    opts,
  );
  return { res, req, controller, renders: () => renders };
}

// A service hosts no push stream: live renders on connect and then at its poll interval, and a push written
// meanwhile changes nothing.
test("live renders on connect and on each poll", async () => {
  const timers = new ManualTimers();
  const { res, controller } = start({ fallbackPollMs: 40, timers });
  const r = new Reader(res);
  await r.until('<div id="board">q1</div>');
  assert.ok(!r.text.includes("q2"));
  timers.fire(40);
  await r.until('<div id="board">q2</div>');
  timers.fire(40);
  await r.until('<div id="board">q3</div>');
  assert.equal(r.text.split("event: datastar-patch-elements").length - 1, 3);
  controller.abort();
  await r.ended();
  assert.equal(timers.active().length, 0, "the timers stop with the stream");
});

test("live without the initial render waits for the poll, and pings when idle", async () => {
  const timers = new ManualTimers();
  const { res, controller, renders } = start({ initialRender: false, fallbackPollMs: 0, heartbeatMs: 20, timers });
  const r = new Reader(res);
  assert.deepEqual(timers.active().map((t) => t.ms), [20], "no poll timer when the poll is 0");
  timers.fire(20);
  await r.until(": ping");
  assert.equal(renders(), 0);
  assert.ok(r.text.includes(": ping\n\n"));
  controller.abort();
  await r.ended();
});

test("live sends a heartbeat when idle, and a render restarts the idle time", async () => {
  const timers = new ManualTimers();
  const { res, controller } = start({ fallbackPollMs: 30, heartbeatMs: 25, timers });
  const r = new Reader(res);
  await r.until("q1");
  const firstBeat = timers.active().find((t) => t.ms === 25);
  timers.fire(30);
  await r.until("q2");
  const secondBeat = timers.active().find((t) => t.ms === 25);
  assert.ok(firstBeat !== undefined && secondBeat !== undefined && firstBeat !== secondBeat, "the heartbeat timer was restarted");
  assert.equal(timers.intervals.filter((t) => t.ms === 25 && !t.live).length, 1);
  timers.fire(25);
  await r.until(": ping\n\n");
  controller.abort();
  await r.ended();
});

test("live uses the defaults, and a negative duration is ignored", async () => {
  assert.equal(DEFAULT_LIVE_FALLBACK_POLL_MS, 15_000);
  assert.equal(DEFAULT_LIVE_HEARTBEAT_MS, 25_000);
  for (const opts of [{}, { fallbackPollMs: -1, heartbeatMs: -5 }]) {
    const timers = new ManualTimers();
    const { res, controller } = start({ ...opts, timers });
    const r = new Reader(res);
    await r.until("q1");
    assert.deepEqual(timers.active().map((t) => t.ms).sort((a, b) => a - b), [15_000, 25_000]);
    controller.abort();
    await r.ended();
  }
});

test("live ends when the server drains", async () => {
  const timers = new ManualTimers();
  const drain = new AbortController();
  const { ui } = built("test");
  const req = new Request("http://localhost/board", { headers: { "Datastar-Request": "true" } });
  bindDrain(req, drain.signal);
  const r = new Reader(live(ui.views, req, (p) => p.outer(board(1)), { timers }));
  await r.until("q1");
  drain.abort();
  await r.ended();
  assert.equal(timers.active().length, 0);
});

test("live ends at once for a server that is already draining", async () => {
  const drain = new AbortController();
  drain.abort();
  const { ui } = built("test");
  const req = new Request("http://localhost/board", { headers: { "Datastar-Request": "true" } });
  bindDrain(req, drain.signal);
  const timers = new ManualTimers();
  const r = new Reader(live(ui.views, req, (p) => p.outer(board(1)), { timers }));
  await r.ended();
  assert.ok(r.text.includes("q1"), "it rendered on connect");
  assert.equal(timers.active().length, 0);
});

test("a render error breaks the stream off and is reported", async () => {
  const timers = new ManualTimers();
  const errors: unknown[] = [];
  const { res } = start({ timers, onError: (e) => errors.push(e) }, new AbortController(), (p, n) => {
    if (n === 2) throw new Error("render failed");
    p.outer(board(n));
  });
  const r = new Reader(res);
  await r.until("q1");
  timers.fire(15_000);
  await assert.rejects(r.ended(), /render failed/);
  assert.equal(errors.length, 1);
  assert.equal((errors[0] as Error).message, "render failed");
  assert.equal(timers.active().length, 0);
  // an error of the first render ends it too
  const first = start({ timers: new ManualTimers(), onError: (e) => errors.push(e) }, new AbortController(), () => {
    throw new Error("first failed");
  });
  await assert.rejects(new Reader(first.res).ended(), /first failed/);
  assert.equal(errors.length, 2);
});

test("a slow render is never overlapped by the next poll", async () => {
  const timers = new ManualTimers();
  let release: (() => void) | undefined;
  let concurrent = 0;
  let most = 0;
  const { res, controller, renders } = start({ timers }, new AbortController(), async (p, n) => {
    if (n === 1) return void p.outer(board(1));
    concurrent += 1;
    most = Math.max(most, concurrent);
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    p.outer(board(n));
    concurrent -= 1;
  });
  const r = new Reader(res);
  await r.until("q1");
  timers.fire(15_000);
  timers.fire(15_000);
  timers.fire(15_000);
  assert.equal(renders(), 2, "the polls during a render are skipped");
  release?.();
  await r.until("q2");
  assert.equal(most, 1);
  controller.abort();
  await r.ended();
});

// real timers, short intervals: the bridge works without injected time too
test("live with real short intervals polls and pings", async () => {
  const { res, controller } = start({ fallbackPollMs: 15, heartbeatMs: 400 });
  const r = new Reader(res);
  await r.until('<div id="board">q3</div>');
  controller.abort();
  await r.ended();
  const { res: idle, controller: c2 } = start({ fallbackPollMs: 0, heartbeatMs: 10 });
  const r2 = new Reader(idle);
  await r2.until(": ping\n\n");
  c2.abort();
  await r2.ended();
});

test("Ui.live logs a render error at warning level", async () => {
  const { ui, logs } = built("test");
  const req = new Request("http://localhost/board", { headers: { "Datastar-Request": "true" } });
  const r = new Reader(
    ui.live(req, () => {
      throw new Error("boom");
    }),
  );
  await assert.rejects(r.ended(), /boom/);
  assert.equal(logs.records.filter((x) => x.level === "warn" && x.msg === "ui: a live stream ended").length, 1);
});
