import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_CIRCUIT_BREAKER_POLICY,
  CircuitBreaker,
  createCircuitBreakerPolicy,
  noCircuitBreaker,
  classifyStatusOutcome,
  classifyFailureKindOutcome,
  ServiceClient,
  ServiceClients,
  circuitOpenToServiceError,
  type CircuitBreakerPolicy,
  type HttpClientError,
  type CircuitOutcome,
  type CircuitPermit,
  type HttpTransport,
  type TransportResponse,
} from "../src/index.ts";
import {
  ClientId,
  CorrelationId,
  createContext,
  HealthRegistry,
  MemoryMetrics,
  PrometheusText,
  ok,
  err,
  type Clock,
} from "@seroni/core";
import { parseRetryAfterMs } from "../src/retry-after.ts";
import { compileApp, route, json, text } from "@seroni/http";
import { createServerAdapter } from "@seroni/runtime";
import { readConformanceJson, FakeClock } from "@seroni/testing";

interface CircuitBreakerConformance {
  defaults: Omit<CircuitBreakerPolicy, "enabled">;
  policyChecks: Array<{
    policy: Partial<Omit<CircuitBreakerPolicy, "enabled">>;
    accepted: boolean;
    why?: string;
  }>;
  outcomes: Array<{
    policy?: Partial<Omit<CircuitBreakerPolicy, "enabled">>;
    status?: number;
    kind?: string;
    outcome: CircuitOutcome;
  }>;
  cases: Array<{
    name: string;
    policy: Partial<Omit<CircuitBreakerPolicy, "enabled">>;
    steps: Array<{
      at: number;
      op: "acquire" | "record" | "reset";
      as?: string;
      permit?: string;
      outcome?: CircuitOutcome;
      expect: {
        permit?: "normal" | "probe" | "refused";
        retryAfterMs?: number;
        state: "CLOSED" | "OPEN" | "HALF_OPEN";
      };
    }>;
  }>;
}

class ManualClock implements Clock {
  nowMs = 0;
  now() {
    return (1_700_000_000_000 + this.nowMs) as ReturnType<Clock["now"]>;
  }
  monotonicMs(): number {
    return this.nowMs;
  }
  monotonicNanos(): bigint {
    return BigInt(this.nowMs) * 1_000_000n;
  }
}

function hmap(entries: Record<string, string> = {}): ReadonlyMap<string, readonly string[]> {
  const m = new Map<string, string[]>();
  for (const [k, v] of Object.entries(entries)) {
    m.set(k.toLowerCase(), [v]);
  }
  return m;
}

describe("@seroni/httpclient — circuit breaker conformance", () => {
  const vectors = readConformanceJson<CircuitBreakerConformance>("httpclient/circuit-breaker.json");

  it("matches default policy fields", () => {
    const d = DEFAULT_CIRCUIT_BREAKER_POLICY;
    assert.equal(d.failureRateThreshold, vectors.defaults.failureRateThreshold);
    assert.equal(d.minimumAttempts, vectors.defaults.minimumAttempts);
    assert.equal(d.windowSize, vectors.defaults.windowSize);
    assert.equal(d.windowAgeMs, vectors.defaults.windowAgeMs);
    assert.equal(d.openDurationMs, vectors.defaults.openDurationMs);
    assert.equal(d.maxOpenDurationMs, vectors.defaults.maxOpenDurationMs);
    assert.equal(d.halfOpenProbes, vectors.defaults.halfOpenProbes);
    assert.equal(d.successesToClose, vectors.defaults.successesToClose);
    assert.deepEqual([...d.failureStatuses], vectors.defaults.failureStatuses);
  });

  it("validates all 34 policyChecks", () => {
    for (const [idx, check] of vectors.policyChecks.entries()) {
      if (check.accepted) {
        const p = createCircuitBreakerPolicy(check.policy);
        assert.equal(p.enabled, true, `policyCheck[${idx}] should be accepted`);
      } else {
        assert.throws(
          () => createCircuitBreakerPolicy(check.policy),
          `policyCheck[${idx}] (${check.why ?? JSON.stringify(check.policy)}) should be refused`,
        );
      }
    }
  });

  it("classifies all 34 status and failure-kind outcomes", () => {
    for (const [idx, entry] of vectors.outcomes.entries()) {
      const policy = entry.policy
        ? createCircuitBreakerPolicy(entry.policy)
        : DEFAULT_CIRCUIT_BREAKER_POLICY;
      const actual =
        entry.status !== undefined
          ? classifyStatusOutcome(entry.status, policy)
          : classifyFailureKindOutcome(entry.kind!);
      assert.equal(actual, entry.outcome, `outcomes[${idx}] mismatch`);
    }
  });

  it("passes all 31 circuit breaker state machine cases", () => {
    for (const c of vectors.cases) {
      const clock = new ManualClock();
      const policy = createCircuitBreakerPolicy(c.policy);
      const breaker = new CircuitBreaker(policy, { clock });
      const permits = new Map<string, CircuitPermit>();

      for (const [stepIdx, step] of c.steps.entries()) {
        clock.nowMs = step.at;
        if (step.op === "acquire") {
          const permit = breaker.acquire();
          assert.equal(permit.kind, step.expect.permit, `${c.name} step ${stepIdx}: permit`);
          if (step.expect.retryAfterMs !== undefined) {
            assert.equal(permit.kind, "refused");
            if (permit.kind === "refused") {
              assert.equal(permit.retryAfterMs, step.expect.retryAfterMs, `${c.name} step ${stepIdx}: retryAfterMs`);
            }
          } else if (permit.kind === "refused") {
            assert.equal(permit.retryAfterMs, undefined, `${c.name} step ${stepIdx}: unexpected retryAfterMs`);
          }
          if (step.as && permit.kind !== "refused") {
            permits.set(step.as, permit);
          }
          assert.equal(breaker.state(), step.expect.state, `${c.name} step ${stepIdx}: state`);
        } else if (step.op === "record") {
          const permit = permits.get(step.permit!);
          assert.ok(permit, `${c.name} step ${stepIdx}: missing permit ${step.permit}`);
          breaker.record(permit, step.outcome!);
          assert.equal(breaker.state(), step.expect.state, `${c.name} step ${stepIdx}: state`);
        } else if (step.op === "reset") {
          breaker.reset();
          assert.equal(breaker.state(), step.expect.state, `${c.name} step ${stepIdx}: state`);
        }
      }
    }
  });
});

describe("@seroni/httpclient — ServiceClient real-socket & policy tests", () => {
  it("handles GET/POST JSON, path params, correlation ID, traceparent, redirects, and maxResponseBytes", async () => {
    let seenHeaders: Record<string, string | null> = {};
    const compiled = compileApp({
      routes: [
        route({
          method: "GET",
          path: "/items/:id",
          handler: async (req, c) => {
            seenHeaders = {
              correlation: req.headers.get("x-correlation-id"),
              traceparent: req.headers.get("traceparent"),
              custom: req.headers.get("x-custom"),
            };
            return json(200, { id: c.params["id"], query: c.query["q"] });
          },
        }),
        route({
          method: "POST",
          path: "/items",
          handler: async (req) => {
            const body = (await req.json()) as { name: string };
            return json(201, { created: body.name });
          },
        }),
        route({
          method: "GET",
          path: "/redirect",
          handler: async () => {
            return new Response(null, { status: 302, headers: { location: "/items/99" } });
          },
        }),
        route({
          method: "GET",
          path: "/big",
          handler: async () => {
            return text(200, "x".repeat(2048));
          },
        }),
      ],
    });
    assert.equal(compiled.ok, true);
    if (!compiled.ok) return;

    const adapter = createServerAdapter();
    const serverRes = await adapter.listen(compiled.value.handler, { host: "127.0.0.1", port: 0 });
    assert.equal(serverRes.ok, true);
    if (!serverRes.ok) return;
    const server = serverRes.value;
    try {
      const metrics = new MemoryMetrics();
      const clients = new ServiceClients();
      const client = clients.register({
        name: "catalog",
        baseUrl: `http://127.0.0.1:${server.port}`,
        maxResponseBytes: 512,
        metrics,
        circuitBreaker: noCircuitBreaker(),
      });

      const ctx = createContext({
        client: ClientId.of("c1"),
        correlation: CorrelationId.of("corr-abc-123"),
      });

      // GET with path param + query + headers
      const getRes = await client.get("/items/{id}", {
        context: ctx,
        traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
        pathParams: { id: "a/b" },
        query: { q: "hello" },
        headers: { "X-Custom": "yes" },
      });
      assert.equal(getRes.ok, true);
      if (getRes.ok) {
        assert.equal(getRes.value.status, 200);
        const body = getRes.value.json<{ id: string; query: string }>();
        assert.equal(body.ok, true);
        if (body.ok) {
          assert.equal(body.value.id, "a/b");
          assert.equal(body.value.query, "hello");
        }
      }
      assert.equal(seenHeaders["correlation"], "corr-abc-123");
      assert.equal(seenHeaders["traceparent"], "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01");
      assert.equal(seenHeaders["custom"], "yes");

      // POST JSON
      const postRes = await client.post("/items", {
        json: { name: "widget" },
      });
      assert.equal(postRes.ok, true);
      if (postRes.ok) {
        assert.equal(postRes.value.status, 201);
        const body = postRes.value.json<{ created: string }>();
        assert.equal(body.ok, true);
        if (body.ok) assert.deepEqual(body.value, { created: "widget" });
      }

      // Redirects are NOT followed
      const redirRes = await client.get("/redirect");
      assert.equal(redirRes.ok, true);
      if (redirRes.ok) {
        assert.equal(redirRes.value.status, 302);
        assert.equal(redirRes.value.header("location"), "/items/99");
      }

      // maxResponseBytes enforced
      const bigRes = await client.get("/big");
      assert.equal(bigRes.ok, false);
      if (!bigRes.ok) {
        assert.equal(bigRes.error.kind, "response_too_large");
      }

      // Metrics exported
      const prom = PrometheusText.write(metrics.snapshot());
      assert.match(prom, /fw_http_client_requests_total/);
      assert.match(prom, /fw_http_client_request_duration_seconds/);
    } finally {
      await server.close();
    }
  });

  it("refuses SSRF path injection, invalid schemes, and unsafe headers", async () => {
    assert.throws(() => new ServiceClient({ name: "bad", baseUrl: "ftp://example.com" }));
    assert.throws(() => new ServiceClient({ name: "bad", baseUrl: "https://example.com?x=1" }));
    assert.throws(() => new ServiceClient({ name: "bad", baseUrl: "https://user:pass@example.com" }));

    const noopTransport: HttpTransport = {
      async send() {
        throw new Error("should never be called");
      },
    };
    const client = new ServiceClient({
      name: "safe",
      baseUrl: "https://api.example.com/v1",
      transport: noopTransport,
    });

    const badPaths = [
      "https://evil.com/steal",
      "//evil.com/steal",
      "/a/../../etc/passwd",
      "/a?b=1",
      "/a#frag",
      "/a\\b",
      "no-leading-slash",
    ];
    for (const p of badPaths) {
      await assert.rejects(() => client.get(p), `expected path "${p}" to be refused`);
    }

    await assert.rejects(() => client.get("/ok", { headers: { Host: "evil.com" } }));
    await assert.rejects(() => client.get("/ok", { headers: { "X-Bad": "a\r\nb" } }));
    await assert.rejects(() => client.get("/items/{id}", { pathParams: { id: ".." } }));
  });

  it("retries idempotent GET and POST with Idempotency-Key, honors Retry-After, and opens circuit breaker", async () => {
    let calls = 0;
    const statuses = [503, 503, 200];
    const transport: HttpTransport = {
      async send() {
        const status = statuses[calls++] ?? 503;
        return ok<TransportResponse>({
          status,
          headers: hmap(),
          body: new TextEncoder().encode(JSON.stringify({ attempt: calls })),
        });
      },
    };

    const client = new ServiceClient({
      name: "flaky",
      baseUrl: "https://flaky.example.com",
      transport,
      retry: { maxAttempts: 3, initialBackoffMs: 1, maxBackoffMs: 5, retryOnStatuses: [429, 502, 503, 504], maxRetryAfterMs: 100 },
      circuitBreaker: noCircuitBreaker(),
    });

    const res = await client.get("/data");
    assert.equal(res.ok, true);
    assert.equal(calls, 3);

    // POST without Idempotency-Key does not retry
    calls = 0;
    const postTransport: HttpTransport = {
      async send() {
        calls++;
        return ok<TransportResponse>({
          status: 503,
          headers: hmap(),
          body: new Uint8Array(),
        });
      },
    };
    const postClient = new ServiceClient({
      name: "post-test",
      baseUrl: "https://flaky.example.com",
      transport: postTransport,
      retry: { maxAttempts: 3, initialBackoffMs: 1, maxBackoffMs: 5, retryOnStatuses: [429, 502, 503, 504], maxRetryAfterMs: 100 },
      circuitBreaker: noCircuitBreaker(),
    });
    const postNoKey = await postClient.post("/orders");
    assert.equal(postNoKey.ok, true);
    if (postNoKey.ok) assert.equal(postNoKey.value.status, 503);
    assert.equal(calls, 1);

    // POST WITH Idempotency-Key DOES retry
    calls = 0;
    await postClient.post("/orders", { headers: { "Idempotency-Key": "k1" } });
    assert.equal(calls, 3);

    // Retry-After exceeding maxRetryAfterMs stops retrying immediately
    calls = 0;
    const raTransport: HttpTransport = {
      async send() {
        calls++;
        return ok<TransportResponse>({
          status: 429,
          headers: hmap({ "Retry-After": "120" }),
          body: new Uint8Array(),
        });
      },
    };
    const raClient = new ServiceClient({
      name: "ra-test",
      baseUrl: "https://flaky.example.com",
      transport: raTransport,
      retry: { maxAttempts: 3, initialBackoffMs: 1, maxBackoffMs: 50, retryOnStatuses: [429, 502, 503, 504], maxRetryAfterMs: 50 },
      circuitBreaker: noCircuitBreaker(),
    });
    const raRes = await raClient.get("/limited");
    assert.equal(raRes.ok, true);
    assert.equal(calls, 1);

    // Circuit breaker opens after minimumAttempts failures and reports informational health
    let cbCalls = 0;
    const cbTransport: HttpTransport = {
      async send() {
        cbCalls++;
        return ok<TransportResponse>({
          status: 503,
          headers: hmap(),
          body: new Uint8Array(),
        });
      },
    };
    const clock = new FakeClock();
    const health = new HealthRegistry();
    const cbClient = new ServiceClient({
      name: "downstream",
      baseUrl: "https://down.example.com",
      transport: cbTransport,
      clock,
      health,
      retry: { maxAttempts: 1, initialBackoffMs: 1, maxBackoffMs: 10, retryOnStatuses: [503], maxRetryAfterMs: 10 },
      circuitBreaker: createCircuitBreakerPolicy({
        minimumAttempts: 2,
        windowSize: 4,
        failureRateThreshold: 50,
        openDurationMs: 5000,
        maxOpenDurationMs: 10000,
      }),
    });

    await cbClient.get("/a");
    await cbClient.get("/a");
    assert.equal(cbClient.circuit.state(), "OPEN");
    const openReport = await health.check();
    assert.equal(openReport.status, "DEGRADED");

    const blocked = await cbClient.get("/a");
    assert.equal(blocked.ok, false);
    if (!blocked.ok) {
      assert.equal(blocked.error.kind, "circuit_open");
      assert.equal(blocked.error.retryAfterMs, 5000);
    }
    assert.equal(cbCalls, 2);

    cbClient.circuit.reset();
    assert.equal(cbClient.circuit.state(), "CLOSED");
    const closedReport = await health.check();
    assert.equal(closedReport.status, "UP");
  });

  it("supports bearer (with 401 refresh), basic, header, and client-credentials auth", async () => {
    // 1. Bearer with 401 single retry
    let tokenVersion = 1;
    const seenAuth: string[] = [];
    const bearerTransport: HttpTransport = {
      async send(req) {
        const auth = req.headers["Authorization"] ?? "";
        seenAuth.push(auth);
        if (auth === "Bearer tok-1") {
          return ok<TransportResponse>({ status: 401, headers: hmap(), body: new Uint8Array() });
        }
        return ok<TransportResponse>({ status: 200, headers: hmap(), body: new TextEncoder().encode("ok") });
      },
    };
    const bearerClient = new ServiceClient({
      name: "bearer-svc",
      baseUrl: "https://svc.example.com",
      transport: bearerTransport,
      auth: {
        kind: "bearer",
        token: () => `tok-${tokenVersion}`,
        onUnauthorized: () => {
          tokenVersion++;
        },
      },
      circuitBreaker: noCircuitBreaker(),
    });
    const bRes = await bearerClient.get("/me");
    assert.equal(bRes.ok, true);
    if (bRes.ok) assert.equal(bRes.value.status, 200);
    assert.deepEqual(seenAuth, ["Bearer tok-1", "Bearer tok-2"]);

    // 2. Basic + Header auth
    let lastHeaders: Readonly<Record<string, string>> | undefined;
    const inspectTransport: HttpTransport = {
      async send(req) {
        lastHeaders = req.headers;
        return ok<TransportResponse>({ status: 200, headers: hmap(), body: new Uint8Array() });
      },
    };
    const basicClient = new ServiceClient({
      name: "basic-svc",
      baseUrl: "https://svc.example.com",
      transport: inspectTransport,
      auth: { kind: "basic", username: "alice", password: () => "s3cr3t" },
      circuitBreaker: noCircuitBreaker(),
    });
    await basicClient.get("/x");
    assert.equal(lastHeaders?.["Authorization"], `Basic ${Buffer.from("alice:s3cr3t").toString("base64")}`);

    const hdrClient = new ServiceClient({
      name: "hdr-svc",
      baseUrl: "https://svc.example.com",
      transport: inspectTransport,
      auth: { kind: "header", name: "X-API-Key", value: () => "k-999" },
      circuitBreaker: noCircuitBreaker(),
    });
    await hdrClient.get("/x");
    assert.equal(lastHeaders?.["X-API-Key"], "k-999");

    // 3. Client credentials: single-flight token fetch & 401 refresh
    let tokenFetches = 0;
    const ccTransport: HttpTransport = {
      async send(req) {
        if (req.url === "https://auth.example.com/oauth/token") {
          tokenFetches++;
          return ok<TransportResponse>({
            status: 200,
            headers: hmap({ "content-type": "application/json" }),
            body: new TextEncoder().encode(JSON.stringify({
              access_token: `cc-token-${tokenFetches}`,
              expires_in: 300,
            })),
          });
        }
        const auth = req.headers["Authorization"] ?? "";
        if (auth === "Bearer cc-token-1" && req.url.endsWith("/force-401")) {
          return ok<TransportResponse>({ status: 401, headers: hmap(), body: new Uint8Array() });
        }
        return ok<TransportResponse>({
          status: 200,
          headers: hmap(),
          body: new TextEncoder().encode(auth),
        });
      },
    };
    const ccClient = new ServiceClient({
      name: "cc-svc",
      baseUrl: "https://api.example.com",
      transport: ccTransport,
      auth: {
        kind: "client-credentials",
        options: {
          tokenUrl: "https://auth.example.com/oauth/token",
          clientId: "cid",
          clientSecret: () => "csec",
          scope: "read write",
        },
      },
      circuitBreaker: noCircuitBreaker(),
    });

    // Two concurrent requests share a single token fetch
    const [r1, r2] = await Promise.all([ccClient.get("/a"), ccClient.get("/b")]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(tokenFetches, 1);

    // 401 refreshes once
    const r3 = await ccClient.get("/force-401");
    assert.equal(r3.ok, true);
    if (r3.ok) {
      assert.equal(r3.value.status, 200);
      assert.equal(r3.value.bodyText(), "Bearer cc-token-2");
    }
    assert.equal(tokenFetches, 2);
  });

  it("maps transport errors cleanly", async () => {
    const errTransport: HttpTransport = {
      async send(_req, meta) {
        return err({
          kind: "timeout",
          service: meta.service,
          method: "GET",
          pathTemplate: meta.pathTemplate,
          message: "timed out",
        });
      },
    };
    const client = new ServiceClient({
      name: "timeout-svc",
      baseUrl: "https://slow.example.com",
      transport: errTransport,
      retry: { maxAttempts: 1, initialBackoffMs: 1, maxBackoffMs: 10, retryOnStatuses: [], maxRetryAfterMs: 10 },
      circuitBreaker: noCircuitBreaker(),
    });
    const r = await client.get("/slow");
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.equal(r.error.kind, "timeout");
      assert.equal(r.error.service, "timeout-svc");
    }
  });

  it("returns err({ kind: 'closed' }) when called after close()", async () => {
    let called = false;
    const transport: HttpTransport = {
      async send() {
        called = true;
        return ok<TransportResponse>({ status: 200, headers: hmap(), body: new Uint8Array() });
      },
    };
    const client = new ServiceClient({
      name: "closing-svc",
      baseUrl: "https://svc.example.com",
      transport,
      circuitBreaker: noCircuitBreaker(),
    });
    client.close();
    const res = await client.post("/items");
    assert.equal(called, false);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.error.kind, "closed");
      assert.equal(res.error.service, "closing-svc");
      assert.equal(res.error.method, "POST");
      assert.equal(res.error.pathTemplate, "/items");
    }
  });

  it("returns err({ kind: 'auth' }) when basic, header, or client-credentials secret suppliers throw", async () => {
    const noopTransport: HttpTransport = {
      async send() {
        throw new Error("transport must not be called when auth supplier fails");
      },
    };

    const basicClient = new ServiceClient({
      name: "basic-err",
      baseUrl: "https://svc.example.com",
      transport: noopTransport,
      auth: {
        kind: "basic",
        username: "alice",
        password: () => {
          throw new Error("vault unreachable");
        },
      },
      circuitBreaker: noCircuitBreaker(),
    });
    const basicRes = await basicClient.get("/data");
    assert.equal(basicRes.ok, false);
    if (!basicRes.ok) {
      assert.equal(basicRes.error.kind, "auth");
      assert.equal(basicRes.error.service, "basic-err");
      assert.equal(basicRes.error.method, "GET");
      assert.equal(basicRes.error.pathTemplate, "/data");
    }

    const hdrClient = new ServiceClient({
      name: "hdr-err",
      baseUrl: "https://svc.example.com",
      transport: noopTransport,
      auth: {
        kind: "header",
        name: "X-API-Key",
        value: () => {
          throw new Error("key missing");
        },
      },
      circuitBreaker: noCircuitBreaker(),
    });
    const hdrRes = await hdrClient.get("/data");
    assert.equal(hdrRes.ok, false);
    if (!hdrRes.ok) {
      assert.equal(hdrRes.error.kind, "auth");
      assert.equal(hdrRes.error.service, "hdr-err");
    }

    const ccClient = new ServiceClient({
      name: "cc-err",
      baseUrl: "https://svc.example.com",
      transport: noopTransport,
      auth: {
        kind: "client-credentials",
        options: {
          tokenUrl: "https://auth.example.com/oauth/token",
          clientId: "cid",
          clientSecret: () => {
            throw new Error("secret rotated out");
          },
        },
      },
      circuitBreaker: noCircuitBreaker(),
    });
    const ccRes = await ccClient.get("/data");
    assert.equal(ccRes.ok, false);
    if (!ccRes.ok) {
      assert.equal(ccRes.error.kind, "auth");
      assert.equal(ccRes.error.service, "cc-err");
    }
  });
});

interface RequestVectors {
  userAgent: string;
  targets: Array<{
    name: string;
    base: string;
    path: string;
    params: Record<string, string>;
    query?: Array<[string, string]>;
    target: string;
  }>;
  refusedPaths: Array<{ path: string; params?: Record<string, string> }>;
  forms: Array<{ name: string; pairs: Array<[string, string]>; body: string }>;
  grants: Array<{
    name: string;
    method: "post" | "basic";
    clientId: string;
    clientSecret: string;
    scope?: string;
    audience?: string;
    body: string;
    authorizationPair?: string;
  }>;
  idempotencyKeys: Array<{ key: string; accepted: boolean }>;
  retryAfter: { now: string; cases: Array<{ value: string; ms: number | null }> };
}

describe("@seroni/httpclient — conformance/httpclient/requests.json", () => {
  const v = readConformanceJson<RequestVectors>("httpclient/requests.json");

  it("writes every request as Go does, over a real socket", async () => {
    const got = { uri: "", body: "", agent: "", auth: undefined as string | undefined };
    const read = async (req: IncomingMessage): Promise<string> => {
      const parts: Buffer[] = [];
      for await (const c of req) parts.push(c as Buffer);
      return Buffer.concat(parts).toString("utf8");
    };
    const server = createServer((req, res) => {
      void read(req).then((body) => {
        if (req.url === "/token") {
          got.body = body;
          got.auth = req.headers.authorization;
          res.end('{"access_token":"t"}');
          return;
        }
        got.uri = req.url ?? "";
        got.agent = req.headers["user-agent"] ?? "";
        if (body !== "") got.body = body;
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const client = (base: string, more: Partial<ConstructorParameters<typeof ServiceClient>[0]> = {}) =>
      new ServiceClient({ name: "vectors", baseUrl: origin + base, ...more });
    try {
      for (const c of v.targets) {
        const query: Record<string, string[]> = {};
        for (const [k, item] of c.query ?? []) (query[k] ??= []).push(item);
        const r = await client(c.base).get(c.path, { pathParams: c.params, query });
        assert.ok(r.ok, c.name);
        assert.deepEqual([got.uri, got.agent], [c.target, v.userAgent], c.name);
      }
      for (const c of v.forms) {
        assert.ok((await client("").post("/form", { form: Object.fromEntries(c.pairs) })).ok, c.name);
        assert.equal(got.body, c.body, c.name);
      }
      for (const c of v.grants) {
        const r = await client("", {
          auth: {
            kind: "client-credentials",
            options: {
              tokenUrl: `${origin}/token`,
              clientId: c.clientId,
              clientSecret: () => c.clientSecret,
              method: c.method === "basic" ? "BASIC" : "POST",
              ...(c.scope !== undefined ? { scope: c.scope } : {}),
              ...(c.audience !== undefined ? { audience: c.audience } : {}),
            },
          },
        }).get("/x");
        assert.ok(r.ok, c.name);
        assert.equal(got.body, c.body, c.name);
        const pair = c.authorizationPair;
        assert.equal(got.auth, pair && `Basic ${Buffer.from(pair).toString("base64")}`, c.name);
      }
      for (const c of v.idempotencyKeys) {
        const send = client("").post("/x", { idempotencyKey: c.key });
        if (c.accepted) assert.ok((await send).ok);
        else await assert.rejects(send, RangeError);
      }
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("refuses every refused path before sending", async () => {
    let sent = 0;
    const client = new ServiceClient({
      name: "refusals",
      baseUrl: "https://svc.example.com",
      transport: {
        async send() {
          sent++;
          return ok<TransportResponse>({ status: 200, headers: hmap(), body: new Uint8Array() });
        },
      },
    });
    for (const c of v.refusedPaths) {
      await assert.rejects(client.get(c.path, { pathParams: c.params ?? {} }), RangeError, JSON.stringify(c));
    }
    assert.equal(sent, 0);
  });

  it("reads Retry-After as Go does", () => {
    const now = Date.parse(v.retryAfter.now);
    for (const c of v.retryAfter.cases) {
      assert.equal(parseRetryAfterMs(c.value, now) ?? null, c.ms, c.value);
    }
  });

  it("writes one header whatever the case of a default, and keeps a refused token's replacement", async () => {
    const seen: Array<Readonly<Record<string, string>>> = [];
    let tokens = 0;
    const transport: HttpTransport = {
      async send(req) {
        if (req.url.endsWith("/token")) {
          tokens++;
          const body = new TextEncoder().encode(JSON.stringify({ access_token: `t${tokens}`, expires_in: 300 }));
          return ok<TransportResponse>({ status: 200, headers: hmap(), body });
        }
        seen.push(req.headers);
        const refused = req.headers["Authorization"] === "Bearer t1";
        return ok<TransportResponse>({ status: refused ? 401 : 200, headers: hmap(), body: new Uint8Array() });
      },
    };
    const client = new ServiceClient({
      name: "headers",
      baseUrl: "https://svc.example.com",
      transport,
      defaultHeaders: { authorization: "stale", "user-agent": "custom" },
      auth: {
        kind: "client-credentials",
        options: { tokenUrl: "https://auth.example.com/token", clientId: "acme", clientSecret: () => "x" },
      },
    });
    const both = await Promise.all([client.get("/a"), client.get("/b")]);
    assert.deepEqual(both.map((r) => r.ok && r.value.status), [200, 200]);
    assert.equal(tokens, 2);
    for (const h of seen) {
      const names = Object.keys(h).map((n) => n.toLowerCase());
      assert.equal(new Set(names).size, names.length);
      assert.equal(h["user-agent"], "custom");
    }
  });
});

describe("circuitOpenToServiceError", () => {
  it("is core's 503 UNAVAILABLE with the wait rounded up", () => {
    const open: HttpClientError = { kind: "circuit_open", service: "rates", method: "GET", pathTemplate: "/rates", message: "open" };
    const e = circuitOpenToServiceError({ ...open, retryAfterMs: 1500 });
    assert.equal(e.httpStatus, 503);
    assert.equal(e.code, "UNAVAILABLE");
    assert.equal(e.retryAfterSeconds, 2);
    assert.equal(e.unavailable, true);
    assert.deepEqual(e.details, {});
    assert.equal(circuitOpenToServiceError(open).retryAfterSeconds, 1);
  });
});
