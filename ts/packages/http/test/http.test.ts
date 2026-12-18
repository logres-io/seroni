import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  ClientId,
  HealthRegistry,
  MemoryMetrics,
  Secret,
  createContext,
  nodeCrypto,
  ok,
  permission,
  PrincipalId,
} from "@seroni/core";
import {
  TestClient,
  compileApp,
  cors,
  createSpaFromDirectory,
  createSpaFromMemory,
  healthRoutes,
  json,
  metricsRoutes,
  route,
  publicFormGuard,
  scope,
  type HttpMethod,
} from "@seroni/http";
import { Int, Obj, Str } from "@seroni/schema";
import { readConformanceJson } from "@seroni/testing";

interface SpaVector {
  fixture: Record<string, string>;
  spa: { prefix: string; apiPrefixes: string[] };
  routes: { method: HttpMethod; pattern: string }[];
  cases: {
    request: { method: HttpMethod; path: string; headers: Record<string, string> };
    expect: {
      status: number;
      headers: Record<string, string>;
      bodyLength: number;
      bodySha256: string;
    };
  }[];
}

describe("@seroni/http routing, middleware, health, and metrics", () => {
  it("enforces trie precedence, 404, 405 with sorted Allow, OPTIONS 204, HEAD from GET, and duplicates", async () => {
    // Duplicate route fails compileApp naming both
    const dup = compileApp({
      routes: [
        route({ method: "GET", path: "/a/:x", module: "m1", handler: () => json(200, {}) }),
        route({ method: "GET", path: "/a/:y", module: "m2", handler: () => json(200, {}) }),
      ],
    });
    assert.equal(dup.ok, false);
    if (!dup.ok) {
      assert.ok(dup.error.problems[0]?.message.includes("duplicate route"));
    }

    // Context route without resolver fails compileApp
    const noResolver = compileApp({
      routes: [
        route({
          method: "GET",
          path: "/me",
          auth: { context: true },
          handler: () => json(200, {}),
        }),
      ],
    });
    assert.equal(noResolver.ok, false);

    const compiled = compileApp({
      routes: [
        route({ method: "GET", path: "/orders/new", handler: () => json(200, { matched: "static" }) }),
        route({
          method: "GET",
          path: "/orders/:id",
          handler: (_r, c) => json(200, { matched: "param", id: c.params["id"] }),
        }),
        route({
          method: "POST",
          path: "/orders/:id",
          body: Obj({ qty: Int({ minimum: 1 }) }),
          handler: (_r, c) => json(200, { qty: c.body.qty }),
        }),
        route({
          method: "GET",
          path: "/files/*",
          handler: (_r, c) => json(200, { rest: c.params["*"] }),
        }),
        route({
          method: "GET",
          path: "/boom",
          handler: () => {
            throw new Error("secret internal details");
          },
        }),
      ],
    });
    assert.equal(compiled.ok, true);
    if (!compiled.ok) return;
    const client = new TestClient(compiled.value);

    // Static beats param
    const rStatic = await client.get("/orders/new");
    assert.equal(rStatic.status, 200);
    assert.deepEqual(await rStatic.json(), { matched: "static" });
    assert.ok(rStatic.headers.get("X-Correlation-Id"));
    assert.equal(rStatic.headers.get("X-Content-Type-Options"), "nosniff");

    // Per-segment percent decoding
    const rParam = await client.get("/orders/a%2Fb");
    assert.equal(rParam.status, 200);
    assert.deepEqual(await rParam.json(), { matched: "param", id: "a/b" });

    // Trailing wildcard
    const rWild = await client.get("/files/a/b/c.txt");
    assert.equal(rWild.status, 200);
    assert.deepEqual(await rWild.json(), { rest: "a/b/c.txt" });

    // HEAD from GET preserves Content-Length and drops body
    const rHead = await client.send({ method: "HEAD", path: "/orders/new" });
    assert.equal(rHead.status, 200);
    assert.equal(await rHead.text(), "");
    assert.ok(Number(rHead.headers.get("Content-Length")) > 0);

    // OPTIONS answers 204 with sorted Allow
    const rOpt = await client.send({ method: "OPTIONS", path: "/orders/123" });
    assert.equal(rOpt.status, 204);
    assert.equal(rOpt.headers.get("Allow"), "GET, HEAD, OPTIONS, POST");

    // 405 with Allow
    const r405 = await client.send({ method: "DELETE", path: "/orders/123" });
    assert.equal(r405.status, 405);
    assert.equal(r405.headers.get("Allow"), "GET, HEAD, OPTIONS, POST");

    // 415 on wrong content-type
    const r415 = await client.send({
      method: "POST",
      path: "/orders/123",
      headers: { "Content-Type": "text/plain" },
      body: "hi",
    });
    assert.equal(r415.status, 415);

    // 400 VALIDATION: an unknown member is the one decode failure; a bad field is its rule
    const r400 = await client.post("/orders/123", { qty: 0, extra: true });
    assert.equal(r400.status, 400);
    const body400 = (await r400.json()) as { error: string; details: Record<string, string> };
    assert.equal(body400.error, "VALIDATION");
    assert.deepEqual(body400.details, { extra: "INVALID_JSON: unknown property" });
    const rule400 = (await (await client.post("/orders/123", { qty: 0 })).json()) as { details: Record<string, string> };
    assert.deepEqual(rule400.details, { qty: "OUT_OF_RANGE: must be at least 1" });

    // Uncaught throw -> 500 INTERNAL without leaking error message
    const r500 = await client.get("/boom");
    assert.equal(r500.status, 500);
    const body500 = (await r500.json()) as { error: string; message: string };
    assert.equal(body500.error, "INTERNAL");
    assert.equal(body500.message, "internal error");

    // Correlation ID echoed when valid, replaced when invalid
    const rCorr = await client.get("/orders/new", { "X-Correlation-Id": "my-corr.1" });
    assert.equal(rCorr.headers.get("X-Correlation-Id"), "my-corr.1");
    const rBadCorr = await client.get("/orders/new", { "X-Correlation-Id": "bad spaces!!" });
    assert.notEqual(rBadCorr.headers.get("X-Correlation-Id"), "bad spaces!!");
  });

  it("supports health, metrics with bearer token, CORS, CSRF, and draining 503", async () => {
    const health = new HealthRegistry();
    health.add("db", "critical", async () => ({ status: "up" }));
    health.add("queue", "informational", async () => ({ status: "down", reason: "lag" }));
    const metrics = new MemoryMetrics();
    const token = Secret.of("metrics-secret-123");

    let appRef: ReturnType<typeof compileApp> | undefined;
    const compiled = compileApp({
      metrics,
      corsMiddleware: cors({ allowedOrigins: ["https://app.example.com"] }),
      routes: [
        ...healthRoutes({
          health,
          isDraining: () => (appRef?.ok ? appRef.value.isDraining() : false),
        }),
        ...metricsRoutes({ metrics, bearerToken: token }),
        ...scope(
          {
            prefix: "/api",
            middleware: [publicFormGuard({ publicBaseUrl: "https://app.example.com" })],
            auth: { context: true, permission: permission("app:items:write") },
          },
          [
            route({
              method: "POST",
              path: "/items",
              body: Obj({ name: Str() }),
              handler: (_r, c) => json(200, { name: c.body.name, client: c.ctx?.client }),
            }),
          ],
        ),
      ],
      resolver: {
        async resolve(_req, corr) {
          return ok(
            createContext({
              client: ClientId.of("acme"),
              correlation: corr,
              principal: {
                id: PrincipalId.of("u1"),
                kind: "user",
                permissions: [permission("app:items:write")],
              },
            }),
          );
        },
      },
    });
    appRef = compiled;
    assert.equal(compiled.ok, true);
    if (!compiled.ok) return;
    const client = new TestClient(compiled.value);

    // Health live & ready (DEGRADED -> 200)
    const live = await client.get("/health/live");
    assert.equal(live.status, 200);
    const ready = await client.get("/health/ready");
    assert.equal(ready.status, 200);
    assert.equal(((await ready.json()) as { status: string }).status, "DEGRADED");

    // Metrics requires bearer token
    const mUnauth = await client.get("/metrics");
    assert.equal(mUnauth.status, 401);
    const mAuth = await client.get("/metrics", { Authorization: "Bearer metrics-secret-123" });
    assert.equal(mAuth.status, 200);
    assert.ok((await mAuth.text()).includes("fw_http_server_requests_total"));

    // CSRF refuses another origin; the answer to an allowed one carries the CORS header
    const csrfBlocked = await client.post("/api/items", { name: "x" }, { Origin: "https://other.example.com" });
    assert.equal(csrfBlocked.status, 403);
    const csrfOk = await client.post("/api/items", { name: "x" }, { Origin: "https://app.example.com" });
    assert.equal(csrfOk.status, 200);
    assert.equal(csrfOk.headers.get("Access-Control-Allow-Origin"), "https://app.example.com");

    // Draining returns 503 UNAVAILABLE
    compiled.value.beginDrain();
    const drained = await client.get("/health/live");
    assert.equal(drained.status, 503);
    assert.equal(drained.headers.get("Connection"), "close");
  });
});

describe("@seroni/http conformance: spa.json (all 86 cases)", () => {
  const vec = readConformanceJson<SpaVector>("http/spa.json");
  const cryptoPort = nodeCrypto();

  const spaBundle = createSpaFromMemory(vec.fixture, {
    prefix: vec.spa.prefix,
    apiPrefixes: vec.spa.apiPrefixes,
  });

  const compiled = compileApp({
    routes: vec.routes.map((r) =>
      route({
        method: r.method,
        path: r.pattern,
        handler: () => json(200, { route: r.pattern }),
      }),
    ),
    spa: spaBundle,
  });

  it("compiles SPA fixture and matches every single one of the 86 conformance cases", async () => {
    assert.equal(compiled.ok, true);
    if (!compiled.ok) return;
    const client = new TestClient(compiled.value);

    for (let i = 0; i < vec.cases.length; i++) {
      const c = vec.cases[i]!;
      const res = await client.send({
        method: c.request.method,
        path: c.request.path,
        headers: c.request.headers,
      });

      assert.equal(
        res.status,
        c.expect.status,
        `SPA case #${i} (${c.request.method} ${c.request.path}) status`,
      );

      // Compare every header except X-Correlation-Id and Content-Length
      const actualHeaders: Record<string, string> = {};
      res.headers.forEach((v, k) => {
        const lower = k.toLowerCase();
        if (lower === "x-correlation-id" || lower === "content-length") return;
        // Match canonical header casing from expected map if present
        const matchedKey =
          Object.keys(c.expect.headers).find((ek) => ek.toLowerCase() === lower) ?? k;
        actualHeaders[matchedKey] = v;
      });
      assert.deepEqual(
        actualHeaders,
        c.expect.headers,
        `SPA case #${i} (${c.request.method} ${c.request.path}) headers`,
      );

      const bytes = new Uint8Array(await res.arrayBuffer());
      const sha = cryptoPort.sha256Hex(bytes);
      assert.equal(
        sha,
        c.expect.bodySha256,
        `SPA case #${i} (${c.request.method} ${c.request.path}) bodySha256`,
      );

      const expectedLen =
        c.request.method === "HEAD"
          ? Number(res.headers.get("Content-Length") ?? bytes.byteLength)
          : bytes.byteLength;
      assert.equal(
        expectedLen,
        c.expect.bodyLength,
        `SPA case #${i} (${c.request.method} ${c.request.path}) bodyLength`,
      );
    }
  });

  it("createSpaFromDirectory returns ok(SpaBundle) for valid dir and StartupError for missing dir", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "seroni-spa-test-"));
    try {
      mkdirSync(path.join(dir, "assets"));
      writeFileSync(path.join(dir, "index.html"), "<!doctype html><h1>hi</h1>");
      writeFileSync(path.join(dir, "assets", "app.js"), "console.log('ok');");

      const loaded = await createSpaFromDirectory(dir);
      assert.equal(loaded.ok, true);
      if (loaded.ok) {
        assert.ok(loaded.value.index);
        assert.equal(loaded.value.files.has("index.html"), true);
        assert.equal(loaded.value.files.has("assets/app.js"), true);
      }

      const missing = await createSpaFromDirectory(path.join(dir, "does-not-exist"));
      assert.equal(missing.ok, false);
      if (!missing.ok) {
        assert.equal(missing.error.kind, "startup-error");
        assert.equal(missing.error.problems.length, 1);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
