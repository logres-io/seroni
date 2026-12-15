import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { compileApp, json, route } from "@seroni/http";
import { RUNTIME_NAME, createServerAdapter } from "@seroni/runtime";
import { nodeServer } from "@seroni/runtime-node";
import { Obj, Str } from "@seroni/schema";

describe(`@seroni/runtime dual-runtime HTTP adapter (${RUNTIME_NAME})`, () => {
  it("resolves active runtime via conditional exports", () => {
    const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
    assert.equal(RUNTIME_NAME, isBun ? "bun" : "node");
  });

  it("serves real HTTP requests over socket with body limits and graceful drain", async () => {
    const compiled = compileApp({
      maxBodyBytes: 128,
      routes: [
        route({
          method: "GET",
          path: "/ping",
          handler: () => json(200, { pong: true, runtime: RUNTIME_NAME }),
        }),
        route({
          method: "POST",
          path: "/echo",
          body: Obj({ msg: Str() }),
          handler: (_r, c) => json(200, { echoed: c.body.msg }),
        }),
      ],
    });
    assert.equal(compiled.ok, true);
    if (!compiled.ok) return;

    const adapter = createServerAdapter();
    const listenRes = await adapter.listen(compiled.value.handler, {
      host: "127.0.0.1",
      port: 0,
      maxBodyBytes: 128,
    });
    assert.equal(listenRes.ok, true);
    if (!listenRes.ok) return;
    const server = listenRes.value;

    try {
      const r1 = await fetch(`${server.url}/ping`);
      assert.equal(r1.status, 200);
      assert.equal(r1.headers.get("X-Content-Type-Options"), "nosniff");
      assert.ok(r1.headers.get("X-Correlation-Id"));
      assert.deepEqual(await r1.json(), { pong: true, runtime: RUNTIME_NAME });

      const r2 = await fetch(`${server.url}/echo`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ msg: "hello-seroni" }),
      });
      assert.equal(r2.status, 200);
      assert.deepEqual(await r2.json(), { echoed: "hello-seroni" });

      // Oversized body -> 413
      const r3 = await fetch(`${server.url}/echo`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ msg: "x".repeat(512) }),
      });
      assert.equal(r3.status, 413);
    } finally {
      await server.close(1000);
    }
  });

  it("node:http fallback adapter also works cleanly", async () => {
    const compiled = compileApp({
      routes: [route({ method: "GET", path: "/ok", handler: () => json(200, { engine: "node:http" }) })],
    });
    assert.equal(compiled.ok, true);
    if (!compiled.ok) return;

    const listenRes = await nodeServer().listen(compiled.value.handler, {
      host: "127.0.0.1",
      port: 0,
    });
    assert.equal(listenRes.ok, true);
    if (!listenRes.ok) return;
    try {
      const r = await fetch(`${listenRes.value.url}/ok`);
      assert.equal(r.status, 200);
      assert.deepEqual(await r.json(), { engine: "node:http" });
    } finally {
      await listenRes.value.close(1000);
    }
  });
});
