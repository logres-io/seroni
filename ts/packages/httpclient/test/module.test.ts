import assert from "node:assert/strict";
import { createServer } from "node:http";
import { describe, it } from "node:test";
import {
  App,
  formatStartupError,
  memoryEnvironment,
  memoryFileSystem,
  noopLogger,
  type Configured,
} from "@seroni/core";
import { HttpClientModule, type HttpClientDeclared } from "@seroni/httpclient";

async function configure(
  yaml: string,
  env: Record<string, string> = {},
): Promise<{ ok: true; configured: Configured; mod: HttpClientDeclared } | { ok: false; text: string; problems: number }> {
  const app = App.declare({
    name: "hctest",
    fs: memoryFileSystem({ "config/application.yaml": yaml }),
    env: memoryEnvironment({ APP_ENV: "test", ...env }),
    logger: noopLogger(),
  });
  const mod = app.module(HttpClientModule);
  const res = await app.configure();
  if (!res.ok) return { ok: false, text: formatStartupError(res.error), problems: res.error.problems.length };
  return { ok: true, configured: res.value, mod };
}

describe("HttpClientModule", () => {
  it("defaults to 50 connections per host; YAML and then the environment override it", async () => {
    const d = await configure("");
    assert.equal(d.ok, true);
    if (d.ok) {
      const r = d.mod.build(d.configured.boot);
      assert.equal(r.ok && r.value.maxConnectionsPerHost, 50);
    }
    const y = await configure("http-client:\n  max-connections-per-host: 8\n");
    assert.equal(y.ok, true);
    if (y.ok) {
      const r = y.mod.build(y.configured.boot);
      assert.equal(r.ok && r.value.maxConnectionsPerHost, 8);
    }
    const e = await configure("http-client:\n  max-connections-per-host: 8\n", { HTTP_CLIENT_MAX_CONNECTIONS_PER_HOST: "3" });
    assert.equal(e.ok, true);
    if (e.ok) {
      const r = e.mod.build(e.configured.boot);
      assert.equal(r.ok && r.value.maxConnectionsPerHost, 3);
    }
  });

  it("applies the limit to each host, across all clients, and counts the wait in the timeout", async () => {
    const open = new Map<string, number>();
    const peak = new Map<string, number>();
    const servers = ["one", "two"].map((name) =>
      createServer((_req, res) => {
        const now = (open.get(name) ?? 0) + 1;
        open.set(name, now);
        peak.set(name, Math.max(peak.get(name) ?? 0, now));
        setTimeout(() => {
          open.set(name, (open.get(name) ?? 1) - 1);
          res.end("x");
        }, 60);
      }),
    );
    const urls: string[] = [];
    for (const server of servers) {
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const addr = server.address();
      assert.ok(addr !== null && typeof addr === "object");
      urls.push(`http://127.0.0.1:${addr.port}`);
    }
    try {
      const d = await configure("http-client:\n  max-connections-per-host: 2\n");
      assert.ok(d.ok);
      const built = d.mod.build(d.configured.boot);
      assert.ok(built.ok);
      const a = built.value.register({ name: "a", baseUrl: urls[0]! });
      const b = built.value.register({ name: "b", baseUrl: urls[0]! });
      const c = built.value.register({ name: "c", baseUrl: urls[1]! });
      const all = await Promise.all([a, b, c, a, b, c, a, b, c].map((client) => client.get("/")));
      assert.ok(all.every((r) => r.ok && r.value.status === 200), JSON.stringify(all));
      assert.deepEqual([...peak].sort(), [["one", 2], ["two", 2]]);

      const slow = [a.get("/"), a.get("/")];
      const late = await a.get("/", { timeoutMs: 20, retryable: false });
      assert.equal(!late.ok && late.error.kind, "timeout");
      const stop = new AbortController();
      const waiting = a.get("/", { signal: stop.signal });
      stop.abort();
      const canceled = await waiting;
      assert.equal(!canceled.ok && canceled.error.kind, "canceled");
      assert.ok((await Promise.all(slow)).every((r) => r.ok));
      // The two that gave up kept no place.
      assert.ok((await Promise.all([a.get("/"), b.get("/")])).every((r) => r.ok));
    } finally {
      for (const server of servers) await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("refuses at start-up a limit that the runtime cannot reach", async () => {
    const d = await configure("http-client:\n  max-connections-per-host: 1000\n");
    assert.ok(d.ok);
    const built = d.mod.build(d.configured.boot);
    const raised = Number(process.env["BUN_CONFIG_MAX_HTTP_REQUESTS"] ?? 0) >= 1000;
    if (process.versions["bun"] === undefined || raised) {
      assert.equal(built.ok, true);
      return;
    }
    assert.ok(!built.ok);
    const text = formatStartupError(built.error);
    assert.match(text, /http-client\.max-connections-per-host'.*Bun runs at most \d+ requests.*BUN_CONFIG_MAX_HTTP_REQUESTS=1000/);
  });

  it("refuses 0 and 1001, an unknown key and the removed http-clients section, all reported together", async () => {
    const a = await configure("http-client:\n  max-connections-per-host: 0\n");
    assert.equal(a.ok, false);
    if (!a.ok) assert.match(a.text, /http-client\.max-connections-per-host' .*must be 1 to 1000, was 0/);
    const b = await configure("http-client:\n  max-connections-per-host: 1001\n");
    assert.equal(b.ok, false);
    if (!b.ok) assert.match(b.text, /must be 1 to 1000, was 1001/);
    const c = await configure(
      "http-client:\n  max-connections-per-host: 0\n  pool: 3\nhttp-clients:\n  instances:\n    x:\n      base-url: http://h\n",
    );
    assert.equal(c.ok, false);
    if (!c.ok) {
      assert.match(c.text, /http-client\.pool' .*unknown key: component 'http-client'/);
      assert.match(c.text, /http-clients\.instances\.x\.base-url' .*moved to code/);
      assert.equal(c.problems >= 3, true);
    }
  });

  it("registers a client that really calls a server, with the application's health and shutdown", async () => {
    const server = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ path: req.url }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    assert.ok(addr !== null && typeof addr === "object");
    try {
      const d = await configure("");
      assert.equal(d.ok, true);
      if (!d.ok) return;
      const built = d.mod.build(d.configured.boot);
      assert.equal(built.ok, true);
      if (!built.ok) return;
      const client = built.value.register({ name: "peer", baseUrl: `http://127.0.0.1:${addr.port}` });
      const res = await client.get("/ping");
      assert.equal(res.ok, true, JSON.stringify(res));
      if (res.ok) assert.equal(res.value.status, 200);
      assert.equal(built.value.get("peer"), client);
      assert.equal(d.configured.shutdownHooks.some((h) => h.name === "http-clients"), true);
      for (const h of d.configured.shutdownHooks) await h.fn();
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
