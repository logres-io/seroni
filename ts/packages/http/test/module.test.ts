import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  App,
  err,
  formatStartupError,
  memoryEnvironment,
  memoryFileSystem,
  noopLogger,
  ok,
  type Configured,
} from "@seroni/core";
import {
  HttpModule,
  json,
  route,
  runtimeProfiler,
  type AppHandler,
  type HttpDeclared,
  type ListenOptions,
  type RuntimeProfiler,
  type ServerAdapter,
} from "@seroni/http";

interface Captured {
  handler?: AppHandler;
  opts?: ListenOptions;
  closedWith?: number;
}

function fakeAdapter(c: Captured, fail?: string): ServerAdapter {
  return {
    engine: "fake",
    async listen(handler, opts) {
      if (fail !== undefined) return err({ kind: "startup-error", problems: [{ module: "fake", message: fail }] });
      c.handler = handler;
      if (opts !== undefined) c.opts = opts;
      return ok({
        engine: "fake",
        host: opts?.host ?? "",
        port: opts?.port ?? 0,
        url: `http://${opts?.host}:${opts?.port}`,
        async close(ms) {
          if (ms !== undefined) c.closedWith = ms;
        },
      });
    },
  };
}

async function configure(
  dotenv: string,
  env: Record<string, string> = {},
): Promise<{ ok: true; configured: Configured; http: HttpDeclared } | { ok: false; text: string; problems: number }> {
  const app = App.declare({
    name: "httptest",
    // .env.local: the metrics and profiling bearer tokens are secrets
    fs: memoryFileSystem({ ".env.local": dotenv }),
    env: memoryEnvironment({ APP_ENV: "test", ...env }),
    logger: noopLogger(),
  });
  const http = app.module(HttpModule);
  const res = await app.configure();
  if (!res.ok) return { ok: false, text: formatStartupError(res.error), problems: res.error.problems.length };
  return { ok: true, configured: res.value, http };
}

const hello = route({ method: "GET", path: "/hello", handler: () => json(200, { hi: "there" }) });
const call = (c: Captured, path: string, init?: RequestInit): Promise<Response> =>
  c.handler!(new Request(`http://x${path}`, init), {});

describe("HttpModule", () => {
  it("defaults: host, port, body size, timeout; health routes work; metrics are off; CORS is off", async () => {
    const c = await configure("APP_SHUTDOWN_DRAIN=7s\n");
    assert.equal(c.ok, true);
    if (!c.ok) return;
    const cap: Captured = {};
    const built = c.http.build(c.configured.boot, { adapter: fakeAdapter(cap), routes: [hello] });
    assert.equal(built.ok, true);
    if (!built.ok) return;
    const running = await built.value.serve.start();
    assert.equal(running.ok, true);
    assert.ok(cap.opts?.logger);
    assert.deepEqual(cap.opts, { host: "0.0.0.0", port: 8080, requestTimeoutMs: 30_000, logger: cap.opts.logger });
    assert.equal(built.value.url(), "http://0.0.0.0:8080");
    assert.equal((await call(cap, "/hello")).status, 200);
    assert.equal((await call(cap, "/health/live")).status, 200);
    assert.equal((await call(cap, "/metrics")).status, 404);
    const pre = await call(cap, "/hello", { method: "OPTIONS", headers: { origin: "https://a.example", "access-control-request-method": "GET" } });
    assert.equal(pre.headers.get("access-control-allow-origin"), null);
    if (running.ok) await running.value.close(7000);
    assert.equal(cap.closedWith, 7000);
  });

  it("full file: port, host, body limit, grace, metrics with bearer, CORS; env wins over the file", async () => {
    const c = await configure(
      [
        "HTTP_HOST=127.0.0.1",
        "HTTP_PORT=9191",
        "HTTP_MAX_BODY_BYTES=100",
        "HTTP_REQUEST_TIMEOUT=5s",
        "HTTP_SHUTDOWN_GRACE=2s",
        "HTTP_METRICS_ENABLED=true",
        "HTTP_METRICS_PATH=/m/prom",
        "HTTP_METRICS_BEARER_TOKEN=metrics-secret-token",
        "HTTP_CORS_ALLOWED_ORIGINS=https://a.example",
        "HTTP_CORS_ALLOWED_HEADERS=x-one",
        "HTTP_CORS_MAX_AGE=90s",
        "",
      ].join("\n"),
      { HTTP_PORT: "0" },
    );
    assert.equal(c.ok, true);
    if (!c.ok) return;
    const cap: Captured = {};
    const built = c.http.build(c.configured.boot, { adapter: fakeAdapter(cap), routes: [hello] });
    assert.equal(built.ok, true);
    if (!built.ok) return;
    const running = await built.value.serve.start();
    assert.ok(cap.opts?.logger);
    assert.deepEqual(cap.opts, { host: "127.0.0.1", port: 0, requestTimeoutMs: 5000, logger: cap.opts.logger });
    assert.equal((await call(cap, "/m/prom")).status, 401);
    const m = await call(cap, "/m/prom", { headers: { authorization: "Bearer metrics-secret-token" } });
    assert.equal(m.status, 200);
    assert.equal((await call(cap, "/metrics")).status, 404);
    const pre = await call(cap, "/hello", {
      method: "OPTIONS",
      headers: { origin: "https://a.example", "access-control-request-method": "GET" },
    });
    assert.equal(pre.headers.get("access-control-allow-origin"), "https://a.example");
    assert.equal(pre.headers.get("access-control-max-age"), "90");
    const other = await call(cap, "/hello", { headers: { origin: "https://b.example" } });
    assert.equal(other.headers.get("access-control-allow-origin"), null);
    const big = await call(cap, "/hello", { method: "POST", headers: { "content-length": "500" }, body: "x".repeat(500) });
    assert.equal(big.status, 413);
    if (running.ok) await running.value.close(9999);
    assert.equal(cap.closedWith, 2000);
    const st = JSON.stringify(c.configured.config.statuses());
    assert.equal(st.includes("metrics-secret-token"), false);
  });

  it("refuses each wrong value and reports several at once", async () => {
    const one = async (dotenv: string, re: RegExp): Promise<void> => {
      const c = await configure(dotenv);
      assert.equal(c.ok, false, dotenv);
      if (!c.ok) assert.match(c.text, re);
    };
    await one("HTTP_PORT=70000\n", /key 'http\.port' .*must be 0 to 65535, was 70000/);
    await one("HTTP_PORT=-1\n", /key 'http\.port' .*must be 0 to 65535, was -1/);
    await one("HTTP_MAX_BODY_BYTES=-5\n", /key 'http\.max-body-bytes' .*must be 0 to 9007199254740991, was -5/);
    await one("HTTP_REQUEST_TIMEOUT=0s\n", /key 'http\.request-timeout' .*must be positive/);
    await one("HTTP_METRICS_PATH=metrics\n", /key 'http\.metrics\.path'/);
    await one("HTTP_MAXCONN=4\n", /module 'http': \.env\.local: line 1: HTTP_MAXCONN: unknown setting; the closest declared names are HTTP_/);

    const c = await configure(
      [
        "HTTP_PORT=99999",
        "HTTP_CORS_ALLOWED_ORIGINS=*, https://a.example",
        "HTTP_CORS_ALLOWED_METHODS=GE T",
        "HTTP_CORS_MAX_AGE=-1s",
        "HTTP_NOPE=1",
        "",
      ].join("\n"),
    );
    assert.equal(c.ok, false);
    if (!c.ok) {
      assert.match(c.text, /http\.port/);
      assert.match(c.text, /HTTP_NOPE/);
      assert.equal(c.problems >= 2, true);
    }
    await one(
      "HTTP_CORS_ALLOWED_ORIGINS=*, https://a.example\n",
      /key 'http\.cors\.allowed-origins' .*\* allows any origin and cannot be listed with others/,
    );
    await one("HTTP_CORS_ALLOWED_METHODS=BREW\n", /key 'http\.cors\.allowed-methods' .*'BREW' is not one of GET, HEAD/);
    await one("HTTP_CORS_ALLOWED_HEADERS=bad header\n", /key 'http\.cors\.allowed-headers' .*'bad header' is not a header name/);
    await one("HTTP_CORS_MAX_AGE=25h\n", /key 'http\.cors\.max-age' .*must be 0s? to 24h/);
    for (const origin of ["app.example.com", "https://app.example.com/path", "https://app.example.com/", "ftp://a.example"]) {
      await one(`HTTP_CORS_ALLOWED_ORIGINS=${origin}\n`, /key 'http\.cors\.allowed-origins' .*is not an origin: scheme:\/\/host\[:port\]/);
    }
  });

  it("runs the before-drain hooks in order, after new requests are refused and before the server waits", async () => {
    const c = await configure("");
    assert.equal(c.ok, true);
    if (!c.ok) return;
    const cap: Captured = {};
    const built = c.http.build(c.configured.boot, { adapter: fakeAdapter(cap), routes: [hello] });
    assert.equal(built.ok, true);
    if (!built.ok) return;
    const seen: string[] = [];
    built.value.beforeDrain(async () => {
      seen.push(`first ${(await call(cap, "/hello")).status} ${cap.closedWith === undefined}`);
    });
    built.value.beforeDrain(() => {
      seen.push("throws");
      throw new Error("a hook failed");
    });
    built.value.beforeDrain(() => void seen.push("last"));
    const running = await built.value.serve.start();
    assert.equal(running.ok, true);
    if (running.ok) await running.value.close(5000);
    assert.deepEqual(seen, ["first 503 true", "throws", "last"]);
    assert.ok(cap.closedWith !== undefined && cap.closedWith <= 5000);
  });

  it("a before-drain hook that never ends is left at the end of the grace", async () => {
    const c = await configure("");
    assert.equal(c.ok, true);
    if (!c.ok) return;
    const cap: Captured = {};
    const built = c.http.build(c.configured.boot, { adapter: fakeAdapter(cap), routes: [] });
    assert.equal(built.ok, true);
    if (!built.ok) return;
    let aborted = false;
    built.value.beforeDrain(
      (signal) => new Promise<void>(() => signal.addEventListener("abort", () => (aborted = true), { once: true })),
    );
    const running = await built.value.serve.start();
    if (running.ok) await running.value.close(5);
    assert.equal(aborted, true);
    assert.notEqual(cap.closedWith, undefined);
  });

  it("start-up fails with the adapter's error when the port cannot be bound", async () => {
    const c = await configure("");
    assert.equal(c.ok, true);
    if (!c.ok) return;
    const built = c.http.build(c.configured.boot, { adapter: fakeAdapter({}, "address in use"), routes: [] });
    assert.equal(built.ok, true);
    if (!built.ok) return;
    const started = await built.value.serve.start();
    assert.equal(started.ok, false);
    if (!started.ok) assert.match(formatStartupError(started.error), /address in use/);
  });
});

describe("http.max-connections", () => {
  it("is passed to the server when set, and is never negative", async () => {
    const c = await configure("HTTP_MAX_CONNECTIONS=50\n");
    assert.ok(c.ok);
    const cap: Captured = {};
    const built = c.http.build(c.configured.boot, { adapter: fakeAdapter(cap), routes: [hello] });
    assert.ok(built.ok);
    await built.value.serve.start();
    assert.equal(cap.opts?.maxConnections, 50);

    const bad = await configure("HTTP_MAX_CONNECTIONS=-1\n");
    assert.equal(bad.ok, false);
  });
});

describe("profiling", () => {
  const fake = (): RuntimeProfiler & { cpuMs: number[]; release(): void } => {
    let release = (): void => undefined;
    const cpuMs: number[] = [];
    return {
      cpuMs,
      release: () => release(),
      unavailable: async () => undefined,
      cpu: (ms, signal) =>
        new Promise((resolve) => {
          cpuMs.push(ms);
          release = () => resolve('{"nodes":[]}');
          signal.addEventListener("abort", () => resolve("{}"), { once: true });
        }),
      heap: () => new Response("{\"snapshot\":{}}").body!,
    };
  };
  const on = "HTTP_PROFILING_ENABLED=true\nHTTP_PROFILING_BEARER_TOKEN=pprof-token-0123456789\n";

  it("is off by default, and needs a token when on", async () => {
    const off = await configure("");
    assert.ok(off.ok);
    const cap: Captured = {};
    const built = off.http.build(off.configured.boot, { adapter: fakeAdapter(cap), routes: [hello] });
    assert.ok(built.ok);
    await built.value.serve.start();
    assert.equal((await call(cap, "/debug/pprof/heap")).status, 404);

    for (const dotenv of ["HTTP_PROFILING_ENABLED=true\n", "HTTP_PROFILING_ENABLED=true\nHTTP_PROFILING_BEARER_TOKEN='  '\n"]) {
      const c = await configure(dotenv);
      assert.ok(c.ok);
      const r = c.http.build(c.configured.boot, { adapter: fakeAdapter({}), routes: [hello] });
      assert.equal(r.ok, false);
      if (!r.ok) {
        assert.match(formatStartupError(r.error), /key 'http\.profiling\.bearer-token': is required when http\.profiling\.enabled is true/);
      }
    }
  });

  it("answers behind the token: 401 first, then the seconds, one CPU profile at a time", async () => {
    const c = await configure(on);
    assert.ok(c.ok);
    const cap: Captured = {};
    const profiler = fake();
    const built = c.http.build(c.configured.boot, { adapter: fakeAdapter(cap), routes: [hello], profiler });
    assert.ok(built.ok);
    assert.ok((await built.value.serve.start()).ok);
    const auth = { authorization: "Bearer pprof-token-0123456789" };
    const refused: Record<string, string>[] = [{}, { authorization: "Bearer wrong" }, { authorization: "Basic pprof-token-0123456789" }];
    for (const h of refused) {
      const r = await call(cap, "/debug/pprof/profile?seconds=0", { headers: h });
      assert.equal(r.status, 401);
      assert.equal(await r.text(), '{"error":"UNAUTHENTICATED","message":"a bearer token is required"}');
    }
    const twice = new Headers([["authorization", "Bearer pprof-token-0123456789"], ["authorization", "Bearer pprof-token-0123456789"]]);
    assert.equal((await call(cap, "/debug/pprof/heap", { headers: twice })).status, 401);
    assert.equal((await call(cap, "/debug/pprof/heap", { headers: { authorization: "bearer pprof-token-0123456789" } })).status, 200);

    for (const s of ["0", "61", "1.5", "x"]) {
      const r = await call(cap, `/debug/pprof/profile?seconds=${s}`, { headers: auth });
      assert.equal(r.status, 400, s);
      assert.match(await r.text(), /seconds must be a whole number from 1 to 60/);
    }
    const first = call(cap, "/debug/pprof/profile?seconds=2", { headers: auth });
    await new Promise((r) => setImmediate(r));
    const busy = await call(cap, "/debug/pprof/profile", { headers: auth });
    assert.equal(busy.status, 409);
    assert.equal(((await busy.json()) as { error: string }).error, "PROFILE_RUNNING");
    profiler.release();
    const done = await first;
    assert.equal(done.status, 200);
    assert.equal(done.headers.get("content-type"), "application/octet-stream");
    assert.equal(await done.text(), '{"nodes":[]}');
    assert.deepEqual(profiler.cpuMs, [2000]);
    const again = call(cap, "/debug/pprof/profile", { headers: auth });
    await new Promise((r) => setImmediate(r));
    profiler.release();
    assert.equal((await again).status, 200);
    assert.deepEqual(profiler.cpuMs, [2000, 30_000]);
    assert.equal((await call(cap, "/debug/pprof/goroutine", { headers: auth })).status, 404);
  });

  it("refuses to start, by name, on a runtime that cannot take a profile", async () => {
    const c = await configure(on);
    assert.ok(c.ok);
    const built = c.http.build(c.configured.boot, {
      adapter: fakeAdapter({}),
      routes: [hello],
      profiler: { ...fake(), unavailable: async () => "Profiler.enable is not supported" },
    });
    assert.ok(built.ok);
    const started = await built.value.serve.start();
    assert.equal(started.ok, false);
    if (!started.ok) {
      assert.match(formatStartupError(started.error), /key 'http\.profiling\.enabled': this runtime cannot take profiles: Profiler\.enable is not supported/);
    }
  });

  it("the runtime's own profiler takes a CPU profile and a heap snapshot on this runtime", async () => {
    const p = runtimeProfiler();
    assert.equal(await p.unavailable(), undefined);
    const profile = JSON.parse(await p.cpu(5, new AbortController().signal)) as { nodes: unknown[] };
    assert.ok(Array.isArray(profile.nodes));
    const reader = p.heap().getReader();
    const first = await reader.read();
    assert.match(new TextDecoder().decode(first.value).slice(0, 20), /^\{"snapshot":/);
    await reader.cancel();
  });
});
