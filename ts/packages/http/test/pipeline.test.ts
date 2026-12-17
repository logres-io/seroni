import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MemoryMetrics,
  PrometheusText,
  noopLogger,
  serviceError,
  unavailableError,
  withActiveSpan,
  type ActiveSpan,
  type Logger,
} from "@seroni/core";
import {
  TestClient,
  compileApp,
  cors,
  csrfCheck,
  draining,
  json,
  parseQuery,
  publicFormGuard,
  route,
  sseResponse,
  type CompileAppOptions,
  type CompiledHttpApp,
  type HttpMiddleware,
  type Route,
} from "@seroni/http";
import { Obj, Str } from "@seroni/schema";

interface Line {
  readonly level: string;
  readonly message: string;
  readonly fields: Record<string, unknown>;
}

function recorder(): { logger: Logger; lines: Line[]; of(message: string): Line[] } {
  const lines: Line[] = [];
  const at = (level: string) => (message: string, fields?: object) => void lines.push({ level, message, fields: { ...fields } });
  const logger: Logger = { ...noopLogger(), debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error"), child: () => logger };
  return { logger, lines, of: (message) => lines.filter((l) => l.message === message) };
}

function app(routes: readonly Route[], opts: Omit<CompileAppOptions, "routes"> = {}): { client: TestClient; app: CompiledHttpApp } {
  const compiled = compileApp({ routes, ...opts });
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.error));
  return { client: new TestClient(compiled.value), app: compiled.value };
}

const get = (path: string, handler: Route["handler"], more: object = {}): Route => route({ method: "GET", path, handler, ...more });
const post = (path: string, handler: Route["handler"], more: object = {}): Route => route({ method: "POST", path, handler, ...more });

const ORIGIN = "https://app.example.com";
const corsHeaders = (h: Headers): string[] => [...h.keys()].filter((k) => k.startsWith("access-control-"));

describe("CORS", () => {
  const build = (metrics?: MemoryMetrics): { client: TestClient; reached: { n: number } } => {
    const reached = { n: 0 };
    const counting: HttpMiddleware = (state, next) => {
      if (state.method === "OPTIONS") reached.n++;
      return next(state);
    };
    const { client } = app(
      [
        get("/public", () => json(200, {})),
        get("/boom", () => {
          throw new Error("boom");
        }),
      ],
      { corsMiddleware: cors({ allowedOrigins: [ORIGIN] }), globalMiddleware: [counting], ...(metrics !== undefined ? { metrics } : {}) },
    );
    return { client, reached };
  };

  it("answers a preflight of an allowed origin itself, with the default lists, as the route (preflight)", async () => {
    const metrics = new MemoryMetrics();
    const { client, reached } = build(metrics);
    const r = await client.send({
      method: "OPTIONS",
      path: "/public",
      headers: { Origin: ORIGIN, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "x-anything" },
    });
    assert.equal(r.status, 204);
    assert.equal(r.headers.get("Access-Control-Allow-Origin"), ORIGIN);
    assert.equal(r.headers.get("Access-Control-Allow-Methods"), "GET, HEAD, POST, PUT, PATCH, DELETE");
    assert.equal(
      r.headers.get("Access-Control-Allow-Headers"),
      "Authorization, Content-Type, DPoP, Idempotency-Key, Last-Event-ID, X-Correlation-Id, traceparent, tracestate",
    );
    assert.equal(r.headers.get("Access-Control-Max-Age"), "600");
    assert.equal(r.headers.get("Access-Control-Allow-Credentials"), null);
    assert.equal(r.headers.get("Vary"), "Origin");
    assert.equal(r.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(reached.n, 0);
    assert.match(PrometheusText.write(metrics.snapshot()), /fw_http_server_requests_total\{method="OPTIONS",route="\(preflight\)",status="204"\} 1/);
  });

  it("without Access-Control-Request-Method an OPTIONS is the route's own", async () => {
    const { client, reached } = build();
    const r = await client.send({ method: "OPTIONS", path: "/public", headers: { Origin: ORIGIN } });
    assert.equal(r.status, 204);
    assert.equal(r.headers.get("Allow"), "GET, HEAD, OPTIONS");
    assert.equal(r.headers.get("Access-Control-Allow-Methods"), null);
    assert.equal(r.headers.get("Access-Control-Allow-Origin"), ORIGIN);
    assert.equal(reached.n, 1);
  });

  it("tells another origin nothing but Vary, and lets its request through", async () => {
    const { client } = build();
    for (const origin of ["https://evil.example.com", "http://app.example.com", undefined]) {
      const sent: Record<string, string> = origin === undefined ? {} : { Origin: origin };
      const pre = await client.send({ method: "OPTIONS", path: "/public", headers: { ...sent, "Access-Control-Request-Method": "GET" } });
      const r = await client.get("/public", sent);
      for (const res of [pre, r]) {
        assert.deepEqual(corsHeaders(res.headers), []);
        assert.equal(res.headers.get("Vary"), "Origin");
      }
      assert.equal(r.status, 200);
    }
  });

  it("puts its headers on an error answer too", async () => {
    const { client } = build();
    for (const [path, status] of [["/boom", 500], ["/nothing", 404]] as const) {
      const r = await client.get(path, { Origin: ORIGIN });
      assert.equal(r.status, status);
      assert.equal(r.headers.get("Access-Control-Allow-Origin"), ORIGIN);
      assert.equal(r.headers.get("Access-Control-Expose-Headers"), "X-Correlation-Id, Idempotency-Replayed, traceparent");
    }
  });

  it("* answers with *, and a list the settings would refuse is a programming error", async () => {
    const { client } = app([get("/p", () => json(200, {}))], { corsMiddleware: cors({ allowedOrigins: ["*"] }) });
    assert.equal((await client.get("/p", { Origin: "https://anyone.example" })).headers.get("Access-Control-Allow-Origin"), "*");
    assert.throws(() => cors({ allowedOrigins: ["*", ORIGIN] }), /cannot be listed with others/);
    assert.throws(() => cors({ allowedOrigins: ["app.example.com"] }), /is not an origin/);
    assert.throws(() => cors({ allowedOrigins: [ORIGIN], allowedMethods: ["BREW"] }), /'BREW' is not one of/);
  });
});

describe("CSRF", () => {
  const check = (method: string, headers: Record<string, string>, body?: string, acceptForms = false): string => {
    const request = new Request("https://app.example.com/thing", { method, headers, ...(body !== undefined ? { body } : {}) });
    if (body !== undefined && headers["Content-Type"] === undefined) request.headers.delete("Content-Type");
    const refusal = csrfCheck(request, { publicBaseUrl: ORIGIN, acceptForms });
    return refusal === null ? "pass" : `${refusal.httpStatus} ${refusal.code}`;
  };
  const CROSS = "403 CROSS_ORIGIN_REQUEST";
  const MEDIA = "415 UNSUPPORTED_MEDIA_TYPE";
  const SAME = { "Sec-Fetch-Site": "same-origin" };
  const FORM = "application/x-www-form-urlencoded";

  it("the sessions guard's rules", () => {
    const cases: [string, string, Record<string, string>, string | undefined, string][] = [
      ["safe method", "GET", {}, undefined, "pass"],
      ["same-origin", "POST", SAME, undefined, "pass"],
      ["none", "POST", { "Sec-Fetch-Site": "none" }, undefined, "pass"],
      ["same-site", "POST", { "Sec-Fetch-Site": "same-site" }, undefined, CROSS],
      ["cross-site", "POST", { "Sec-Fetch-Site": "cross-site" }, undefined, CROSS],
      ["Sec-Fetch-Site wins", "POST", { "Sec-Fetch-Site": "cross-site", Origin: ORIGIN }, undefined, CROSS],
      ["an empty Sec-Fetch-Site", "POST", { "Sec-Fetch-Site": "", Origin: ORIGIN }, undefined, CROSS],
      ["Origin matches", "POST", { Origin: ORIGIN }, undefined, "pass"],
      ["default port", "POST", { Origin: "https://APP.example.com:443" }, undefined, "pass"],
      ["Origin differs", "POST", { Origin: "https://evil.example.com" }, undefined, CROSS],
      ["other scheme", "POST", { Origin: "http://app.example.com" }, undefined, CROSS],
      ["other port", "POST", { Origin: "https://app.example.com:8443" }, undefined, CROSS],
      ["null", "POST", { Origin: "null" }, undefined, CROSS],
      ["Origin with a path", "POST", { Origin: "https://app.example.com/x" }, undefined, CROSS],
      ["neither header", "POST", {}, undefined, CROSS],
      ["delete", "DELETE", {}, undefined, CROSS],
      ["json", "POST", { ...SAME, "Content-Type": "application/json" }, "{}", "pass"],
      ["+json", "POST", { ...SAME, "Content-Type": "application/merge-patch+json; charset=utf-8" }, "{}", "pass"],
      ["a form", "POST", { ...SAME, "Content-Type": FORM }, "a=1", MEDIA],
      ["text", "POST", { ...SAME, "Content-Type": "text/plain" }, "a", MEDIA],
      ["no type", "POST", SAME, "a", MEDIA],
      ["no body: Content-Length 0", "POST", { ...SAME, "Content-Length": "0" }, undefined, "pass"],
      ["provenance before the media type", "POST", { "Content-Type": "text/plain" }, "a", CROSS],
    ];
    for (const [name, method, headers, body, want] of cases) assert.equal(check(method, headers, body), want, name);
  });

  it("a form route takes form bodies, after the provenance rules", () => {
    const form = (type: string, headers: Record<string, string> = SAME): string =>
      check("POST", { ...headers, "Content-Type": type }, "a=1", true);
    assert.equal(form(FORM), "pass");
    assert.equal(form(`${FORM}; charset=utf-8`), "pass");
    assert.equal(form("multipart/form-data; boundary=xyz"), "pass");
    assert.equal(form("multipart/form-data; boundary"), MEDIA);
    assert.equal(form("text/plain"), MEDIA);
    assert.equal(form(FORM, { "Sec-Fetch-Site": "cross-site" }), CROSS);
    assert.equal(form(FORM, {}), CROSS);
  });

  it("the public form guard lets a request with neither header through", async () => {
    const { client } = app([post("/signup", () => json(200, {}), { middleware: [publicFormGuard({ publicBaseUrl: ORIGIN })] })]);
    assert.equal((await client.post("/signup", {})).status, 200);
    const refused = await client.post("/signup", {}, { Origin: "https://evil.example.com" });
    assert.equal(refused.status, 403);
    assert.deepEqual(await refused.json(), { error: "CROSS_ORIGIN_REQUEST", message: "cross-origin requests are not allowed here" });
  });
});

describe("the body limit", () => {
  const chunks = (total: number, seen: { pulled: number }): ReadableStream<Uint8Array> =>
    new ReadableStream<Uint8Array>({
      pull(c) {
        if (seen.pulled >= total) return c.close();
        seen.pulled += 10;
        c.enqueue(new Uint8Array(10).fill(32));
      },
    });

  it("refuses a declared length before anything else is looked at, even for no route", async () => {
    let resolved = 0;
    const { client } = app([get("/a", () => json(200, {})), post("/secure", () => json(200, {}), { auth: { context: true } })], {
      maxBodyBytes: 10,
      resolver: {
        async resolve() {
          resolved++;
          return { ok: false, error: serviceError(401, "UNAUTHENTICATED", "authentication required") };
        },
      },
    });
    for (const path of ["/nothing", "/a", "/secure"]) {
      const r = await client.send({ method: "POST", path, headers: { "Content-Type": "application/json" }, body: "x".repeat(11) });
      assert.equal(r.status, 413, path);
      assert.equal(await r.text(), '{"error":"PAYLOAD_TOO_LARGE","message":"request body is too large"}');
      assert.equal(r.headers.get("Connection"), "close");
    }
    assert.equal(resolved, 0);
    assert.equal((await client.send({ method: "POST", path: "/nothing", body: "x".repeat(10) })).status, 404);
  });

  it("a route's own limit replaces the global one, up or down", async () => {
    const echo = async (req: Request): Promise<Response> => json(200, { n: (await req.arrayBuffer()).byteLength });
    const { client } = app([post("/small", echo, { maxBodyBytes: 5 }), post("/large", echo, { maxBodyBytes: 50 })], { maxBodyBytes: 10 });
    const send = async (path: string, n: number): Promise<number> => (await client.send({ method: "POST", path, body: "x".repeat(n) })).status;
    assert.equal(await send("/small", 5), 200);
    assert.equal(await send("/small", 6), 413);
    assert.equal(await send("/large", 50), 200);
    assert.equal(await send("/large", 51), 413);
  });

  it("a body without a length is cut at the limit while it is read, whoever reads it", async () => {
    const { client } = app(
      [post("/raw", async (req) => json(200, { n: (await req.arrayBuffer()).byteLength })), post("/json", () => json(200, {}), { body: Obj({ a: Str() }) })],
      { maxBodyBytes: 100 },
    );
    for (const path of ["/raw", "/json"]) {
      const seen = { pulled: 0 };
      const r = await client.send({ method: "POST", path, headers: { "Content-Type": "application/json" }, body: chunks(1_000_000, seen) });
      assert.equal(r.status, 413, path);
      assert.ok(seen.pulled <= 200, `read ${seen.pulled} bytes of a body over a limit of 100`);
    }
    assert.equal((await client.send({ method: "POST", path: "/raw", body: chunks(100, { pulled: 0 }) })).status, 200);
  });
});

describe("a failure", () => {
  const platform = serviceError(502, "PLATFORM_ERROR", "the platform refused or could not be reached");
  const rig = () => {
    const log = recorder();
    const circuit = Object.assign(new Error("circuit open"), { kind: "circuit_open", retryAfterMs: 6_200 });
    const routes = [
      get("/ok", () => json(200, {})),
      post("/orders/:id/cancel", () => ({ ok: false, error: serviceError(409, "ORDER_NOT_OPEN", "The order is cancelled and cannot change.") })),
      get("/rates", () => {
        throw new Error("loading the rates", { cause: new TypeError("connection refused") });
      }),
      get("/platform", () => ({ ok: false, error: platform })),
      get("/reported", () => ({ ok: false, error: serviceError(500, "EXECUTE", "internal error", {}, { logged: true }) })),
      get("/circuit", () => {
        throw new Error("loading the invoice", { cause: circuit });
      }),
      get("/unavailable", () => ({ ok: false, error: unavailableError() })),
      get("/later", () => ({ ok: false, error: { ...serviceError(429, "QUOTA_EXCEEDED", "used up"), retryAfterSeconds: 2669.88 } })),
      get("/nan", () => ({ ok: false, error: serviceError(409, "ODD", "a\u0001b\u001fc") })),
    ];
    return { log, ...app(routes, { logger: log.logger }) };
  };

  it("that nobody logged is logged once, with its text, type and origin", async () => {
    const { client, log } = rig();
    const r = await client.get("/rates?token=secret");
    assert.equal(r.status, 500);
    assert.equal(await r.text(), '{"error":"INTERNAL","message":"internal error"}');
    const [line, ...more] = log.lines.filter((l) => l.level === "error");
    assert.deepEqual(more, []);
    assert.equal(line?.message, "unhandled error");
    assert.equal(line?.fields["correlation_id"], r.headers.get("X-Correlation-Id"));
    assert.equal(line?.fields["method"], "GET");
    assert.equal(line?.fields["route"], "/rates");
    assert.match(String(line?.fields["error"]), /loading the rates.*connection refused/);
    assert.ok(line?.fields["error_type"]);
    assert.equal(log.of("request")[0]?.fields["error_code"], "INTERNAL");

    assert.equal((await client.get("/platform")).status, 502);
    const failed = log.of("request failed");
    assert.equal(failed.length, 1);
    assert.equal(failed[0]?.level, "error");
    assert.equal(failed[0]?.fields["error_code"], "PLATFORM_ERROR");
    assert.match(String(failed[0]?.fields["error_origin"]), /pipeline\.test\.ts:\d+/);
  });

  it("that its maker logged is not logged again", async () => {
    const { client, log } = rig();
    assert.equal((await client.get("/reported")).status, 500);
    assert.deepEqual(log.lines.filter((l) => l.level === "error"), []);
    assert.equal(log.of("request")[0]?.fields["error_code"], "EXECUTE");
  });

  it("that is an expected outcome is on the access line only, with no path or query", async () => {
    const { client, log } = rig();
    assert.equal((await client.post("/orders/ord_1/cancel?token=secret", {})).status, 409);
    assert.deepEqual(log.lines.filter((l) => l.level === "error" || l.level === "warn"), []);
    const access = log.of("request");
    assert.equal(access.length, 1);
    assert.equal(access[0]?.fields["route"], "/orders/:id/cancel");
    assert.equal(access[0]?.fields["error_code"], "ORDER_NOT_OPEN");
    assert.match(String(access[0]?.fields["error_origin"]), /pipeline\.test\.ts:\d+/);
    assert.equal(Number.isInteger(access[0]?.fields["took_ms"]), true);
    assert.doesNotMatch(JSON.stringify(log.lines), /ord_1|secret/);

    await client.get("/ok");
    assert.deepEqual(Object.keys(log.of("request")[1]?.fields ?? {}).filter((k) => k.startsWith("error_")), []);
  });

  it("of a service this one needs is 503 UNAVAILABLE with Retry-After, and a warning", async () => {
    const { client, log } = rig();
    for (const [path, retryAfter] of [["/circuit", "7"], ["/unavailable", "1"]] as const) {
      const r = await client.get(path);
      assert.equal(r.status, 503);
      assert.equal(await r.text(), '{"error":"UNAVAILABLE","message":"a service this request needs is unavailable"}');
      assert.equal(r.headers.get("Retry-After"), retryAfter);
    }
    assert.deepEqual(log.lines.filter((l) => l.level === "error"), []);
    const warned = log.of("service unavailable");
    assert.equal(warned.length, 2);
    assert.match(String(warned[0]?.fields["error"]), /circuit open/);
  });

  it("that says when to try again is answered with Retry-After", async () => {
    const r = await rig().client.get("/later");
    assert.equal(r.status, 429);
    assert.equal(r.headers.get("Retry-After"), "2670");
  });

  it("text has its control characters escaped as the other languages do", async () => {
    assert.equal(await (await rig().client.get("/nan")).text(), '{"error":"ODD","message":"a\\u0001b\\u001Fc"}');
  });

  it("because the client went away is 499 and a debug line", async () => {
    const log = recorder();
    const gone = new AbortController();
    const { client } = app(
      [
        get("/wait", (req) => {
          gone.abort();
          req.signal.throwIfAborted();
          return json(200, {});
        }),
      ],
      { logger: log.logger },
    );
    const r = await client.send({ path: "/wait", signal: gone.signal });
    assert.equal(r.status, 499);
    assert.equal(log.of("client disconnected")[0]?.level, "debug");
    assert.deepEqual(log.lines.filter((l) => l.level === "error"), []);
  });
});

describe("the query", () => {
  it("is decoded strictly", () => {
    const ok = parseQuery("a=1&a=2&b=x+y%2B&c&%C3%A9=%F0%9F%98%80&&=v");
    assert.ok(ok.ok);
    assert.deepEqual([...ok.value], [["a", ["1", "2"]], ["b", ["x y+"]], ["c", [""]], ["é", ["😀"]], ["", ["v"]]]);
    for (const raw of ["a=%", "a=%2", "a=%zz", "a=%C3", "a=%FF", "%zz=1", "ok=1&a=%C0%AF", "a=%ED%A0%80"]) {
      const bad = parseQuery(raw);
      assert.equal(bad.ok, false, raw);
      if (!bad.ok) assert.deepEqual(bad.error.details, { query: "INVALID_ENCODING: contains an invalid percent-escape" });
    }
  });

  it("is a 400 when a route reads a malformed one, and ignored when none does", async () => {
    const { client } = app([
      get("/typed", (_r, c) => json(200, c.query), { query: Obj({ a: Str() }) }),
      get("/reads", (_r, c) => json(200, c.query)),
      get("/ignores", () => json(200, {})),
    ]);
    assert.equal((await client.get("/typed?a=%zz")).status, 400);
    assert.equal((await client.get("/reads?a=%zz")).status, 400);
    assert.equal((await client.get("/ignores?a=%zz")).status, 200);
    assert.deepEqual(await (await client.get("/reads?a=1&a=2&b=x+y")).json(), { a: "1", b: "x y" });
  });
});

describe("the drain", () => {
  it("is announced to a handler and to the request, and refuses new requests", async () => {
    const seen: boolean[] = [];
    const { client, app: compiled } = app([
      get(
        "/wait",
        (req, c) =>
          new Promise<Response>((resolve) => {
            assert.equal(draining(req), c.drainSignal);
            c.drainSignal.addEventListener("abort", () => {
              seen.push(true);
              resolve(json(200, { ended: "early" }));
            });
          }),
      ),
    ]);
    const waiting = client.get("/wait");
    await Promise.resolve();
    compiled.beginDrain();
    assert.deepEqual(await (await waiting).json(), { ended: "early" });
    assert.deepEqual(seen, [true]);
    const late = await client.get("/wait", { "X-Correlation-Id": "late-1" });
    assert.equal(late.status, 503);
    assert.equal(late.headers.get("Connection"), "close");
    assert.equal(late.headers.get("X-Correlation-Id"), "late-1");
    assert.equal(await late.text(), '{"error":"UNAVAILABLE","message":"the server is shutting down"}');
  });

  it("ends an event stream whose handler names no signal", async () => {
    const ends: string[] = [];
    const { client, app: compiled } = app([get("/live", (request) => sseResponse({ request }, { onEnd: (reason) => void ends.push(reason) }))]);
    const reader = (await client.get("/live")).body!.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), "retry: 3000\n\n");
    const last = reader.read();
    compiled.beginDrain();
    assert.equal((await last).done, true);
    assert.deepEqual(ends, ["drain"]);
  });
});

describe("a live stream", () => {
  const stream = (cancelled: { n: number }): Route =>
    get(
      "/live",
      () =>
        new Response(new ReadableStream({ cancel: () => void cancelled.n++ }, { highWaterMark: 0 }), {
          headers: { "Content-Type": "text/event-stream" },
        }),
    );

  it("a HEAD of one ends it at once and measures nothing", async () => {
    const cancelled = { n: 0 };
    const r = await app([stream(cancelled)]).client.send({ method: "HEAD", path: "/live" });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("Content-Length"), null);
    assert.equal(cancelled.n, 1);
  });
});

describe("the span of an event stream", () => {
  it("is marked as a stream, so that its length is not a slow request", async () => {
    let marked = 0;
    const span = { markStream: () => void marked++ } as unknown as ActiveSpan;
    const { client } = app([
      get("/live", (request) => withActiveSpan(span, () => sseResponse({ request }))),
      get("/plain", () => withActiveSpan(span, () => json(200, {}))),
    ]);
    await (await client.get("/live")).body?.cancel();
    await client.get("/plain");
    assert.equal(marked, 1);
  });
});

describe("an unknown method", () => {
  it("is answered with the envelope and what the framework routes", async () => {
    const { app: compiled } = app([get("/pot", () => json(200, {}))]);
    const r = await compiled.handler(new Request("http://x/pot", { method: "PROPFIND" }), {});
    assert.equal(r.status, 405);
    assert.equal(r.headers.get("Allow"), "DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT");
    assert.equal(await r.text(), '{"error":"METHOD_NOT_ALLOWED","message":"method not allowed"}');
    assert.ok(r.headers.get("X-Correlation-Id"));
  });
});
