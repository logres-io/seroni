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
