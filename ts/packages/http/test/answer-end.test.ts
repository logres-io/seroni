import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { noopLogger, serviceError, type Logger } from "@seroni/core";
import {
  TestClient,
  compileApp,
  group,
  isFormRoute,
  json,
  route,
  sseResponse,
  whenAnswered,
  type HttpMiddleware,
  type Route,
} from "@seroni/http";
import { FakeClock } from "@seroni/testing";

interface Line {
  readonly level: string;
  readonly message: string;
  readonly fields: Record<string, unknown>;
}

function recorder(): { logger: Logger; lines: Line[]; of(message: string): Line[] } {
  const lines: Line[] = [];
  const at = (level: string) => (message: string, fields?: object) => void lines.push({ level, message, fields: { ...fields } });
  const logger: Logger = { ...noopLogger(), debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
  return { logger, lines, of: (message) => lines.filter((l) => l.message === message) };
}

const utf8 = new TextEncoder();

/** A body the test feeds: `push` a chunk, `end` it, or `fail` it. */
function fed(): { body: ReadableStream<Uint8Array>; push(t: string): void; end(): void; fail(e: unknown): void; cancelled: { yes: boolean } } {
  let c!: ReadableStreamDefaultController<Uint8Array>;
  const cancelled = { yes: false };
  const body = new ReadableStream<Uint8Array>({
    start: (ctl) => void (c = ctl),
    cancel: () => void (cancelled.yes = true),
  });
  return { body, push: (t) => c.enqueue(utf8.encode(t)), end: () => c.close(), fail: (e) => c.error(e), cancelled };
}

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

function rig(routes: readonly Route[]): { client: TestClient; clock: FakeClock; log: ReturnType<typeof recorder> } {
  const clock = new FakeClock();
  const log = recorder();
  const compiled = compileApp({ routes, clock, logger: log.logger });
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.error));
  return { client: new TestClient(compiled.value), clock, log };
}

describe("the access line", () => {
  it("of a stream is written at its end, with how long it lasted", async () => {
    const src = fed();
    const { client, clock, log } = rig([route({ method: "GET", path: "/feed", handler: () => new Response(src.body) })]);
    const res = await client.get("/feed");
    assert.equal(res.status, 200);
    assert.deepEqual(log.of("request"), [], "nothing is written when the head is ready");
    const reader = res.body!.getReader();
    src.push("a");
    assert.equal(new TextDecoder().decode((await reader.read()).value), "a");
    clock.advanceMs(1234);
    src.end();
    assert.equal((await reader.read()).done, true);
    const [line, ...more] = log.of("request");
    assert.deepEqual(more, []);
    assert.deepEqual(
      { ...line?.fields, cid: undefined },
      { method: "GET", route: "/feed", status: 200, took_ms: 1234, cid: undefined },
    );
  });

  it("of a whole body is written at once, without waiting for it to be read", async () => {
    const { client, log } = rig([route({ method: "GET", path: "/one", handler: () => json(200, { a: 1 }) })]);
    await client.get("/one");
    assert.equal(log.of("request").length, 1);
  });

  it("of a client that went away carries the status and the time until then, and no error", async () => {
    const src = fed();
    const { client, clock, log } = rig([route({ method: "GET", path: "/feed", handler: () => new Response(src.body) })]);
    const res = await client.get("/feed");
    clock.advanceMs(50);
    await res.body!.cancel();
    assert.equal(src.cancelled.yes, true, "the source is cancelled");
    const lines = log.of("request");
    assert.equal(lines.length, 1);
    assert.equal(lines[0]?.fields["status"], 200);
    assert.equal(lines[0]?.fields["took_ms"], 50);
    assert.equal(lines[0]?.fields["error_code"], undefined);
    assert.deepEqual(log.lines.filter((l) => l.level === "error"), []);
  });

  it("of a stream that broke after it began says so, once, with INTERNAL on the line", async () => {
    const src = fed();
    const { client, log } = rig([route({ method: "GET", path: "/feed", handler: () => new Response(src.body) })]);
    const res = await client.get("/feed");
    const reader = res.body!.getReader();
    src.fail(new Error("the cursor was lost"));
    await assert.rejects(reader.read());
    const failed = log.of("error after the response began");
    assert.equal(failed.length, 1);
    assert.equal(failed[0]?.level, "error");
    assert.equal(log.of("request")[0]?.fields["error_code"], "INTERNAL");
    assert.equal(log.of("request")[0]?.fields["status"], 200);
  });

  it("of a stream that broke with a service error carries its code", async () => {
    const src = fed();
    const { client, log } = rig([route({ method: "GET", path: "/feed", handler: () => new Response(src.body) })]);
    const reader = (await client.get("/feed")).body!.getReader();
    src.fail(serviceError(503, "UNAVAILABLE", "gone"));
    await assert.rejects(reader.read());
    assert.equal(log.of("request")[0]?.fields["error_code"], "UNAVAILABLE");
  });

  it("of an event stream follows its end", async () => {
    let close: (() => void) | undefined;
    async function* live(): AsyncGenerator<{ data: string }> {
      yield { data: "x" };
      await new Promise<void>((r) => (close = r));
    }
    const { client, log } = rig([
      route({ method: "GET", path: "/events", handler: (req) => sseResponse({ request: req }, { live: live() }) }),
    ]);
    const res = await client.get("/events");
    assert.equal(res.status, 200);
    const reader = res.body!.getReader();
    let text = "";
    while (!text.includes("data: x")) text += new TextDecoder().decode((await reader.read()).value);
    while (typeof close !== "function") await tick();
    assert.deepEqual(log.of("request"), []);
    close?.();
    while (!(await reader.read()).done);
    assert.equal(log.of("request").length, 1);
    assert.equal(log.of("request")[0]?.fields["status"], 200);
  });
});

describe("whenAnswered", () => {
  it("calls every listener once for one body, wrapped once", async () => {
    const src = fed();
    const seen: string[] = [];
    const first = whenAnswered(new Response(src.body), undefined, () => void seen.push("a"));
    const second = whenAnswered(first, undefined, () => void seen.push("b"));
    assert.equal(first, second);
    src.push("x");
    src.end();
    await second.text();
    await tick();
    assert.deepEqual(seen, ["a", "b"]);
  });

  it("calls it when the request's signal aborts", async () => {
    const src = fed();
    const ac = new AbortController();
    let calls = 0;
    whenAnswered(new Response(src.body), ac.signal, () => void calls++);
    ac.abort();
    ac.abort();
    assert.equal(calls, 1);
  });

  // A request's signal is made when it is first read, which costs more than the rest of a small answer.
  it("asks for the signal only when it has a body to watch", async () => {
    const ac = new AbortController();
    let asked = 0;
    let calls = 0;
    const signal = (): AbortSignal => (asked++, ac.signal);
    whenAnswered(json(200, {}), signal, () => void calls++);
    whenAnswered(new Response(null), signal, () => void calls++);
    assert.deepEqual([asked, calls], [0, 2]);
    whenAnswered(new Response(fed().body), signal, () => void calls++);
    assert.deepEqual([asked, calls], [1, 2]);
    ac.abort();
    assert.equal(calls, 3);
  });
});

describe("route options", () => {
  it("acceptForms and openToHeldClients reach the request, from a group too", async () => {
    const seen: Record<string, unknown>[] = [];
    const look: HttpMiddleware = async (state, next) => {
      const res = await next(state);
      seen.push({
        route: state.matchedRoute,
        forms: state.acceptForms,
        held: state.openToHeldClients,
        bound: isFormRoute(state.request),
      });
      return res;
    };
    const g = group({ prefix: "/pages", acceptForms: true, openToHeldClients: true });
    const routes = [
      route({ method: "POST", path: "/plain", handler: () => json(200, {}) }),
      route({ method: "POST", path: "/form", acceptForms: true, handler: () => json(200, {}) }),
      route({ method: "POST", at: g.at("/save"), handler: () => json(200, {}) }),
      route({ method: "POST", at: g.at("/json"), acceptForms: false, handler: () => json(200, {}) }),
    ];
    const compiled = compileApp({ routes, globalMiddleware: [look] });
    assert.ok(compiled.ok);
    const client = new TestClient(compiled.value);
    for (const p of ["/plain", "/form", "/pages/save", "/pages/json"]) await client.post(p, {});
    assert.deepEqual(seen, [
      { route: "/plain", forms: false, held: false, bound: false },
      { route: "/form", forms: true, held: false, bound: true },
      { route: "/pages/save", forms: true, held: true, bound: true },
      { route: "/pages/json", forms: false, held: true, bound: false },
    ]);
  });
});
