import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ClientId,
  HealthRegistry,
  MemoryMetrics,
  PrincipalId,
  createContext,
  err,
  memoryLogger,
  ok,
  serviceError,
  type MetricSeriesSnapshot,
} from "@seroni/core";
import {
  ConcurrencyKeyResolvers,
  ConcurrencyLimiter,
  TestClient,
  compileApp,
  concurrencyLimit,
  createConcurrencyLimiter,
  healthRoutes,
  json,
  metricsRoutes,
  normalizeConcurrencyKey,
  route,
  text,
  type ConcurrencyLimitOptions,
  type ConcurrencyPolicyInput,
  type ConcurrencyRejectionReason,
} from "@seroni/http";
import { FakeClock } from "@seroni/testing";

const OVERLOADED_BODY = {
  error: "OVERLOADED",
  message: "the service is busy, try again shortly",
};

const PER_KEY_BODY = {
  error: "CONCURRENCY_LIMITED",
  message: "too many concurrent requests",
};

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason?: unknown): void;
}

function deferred<T = void>(): Deferred<T> {
  let resolveFn!: (value: T) => void;
  let rejectFn!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function findMetricSeries(
  metrics: MemoryMetrics,
  name: string,
  expectedLabels: Readonly<Record<string, string>>,
): MetricSeriesSnapshot | undefined {
  const snap = metrics.snapshot();
  const family = snap.families.find((f) => f.name === name);
  if (!family) return undefined;
  return family.series.find((s) =>
    Object.entries(expectedLabels).every(([k, v]) => s.labels[k] === v),
  );
}

function getGaugeOrCounter(
  metrics: MemoryMetrics,
  name: string,
  expectedLabels: Readonly<Record<string, string>>,
): number {
  const s = findMetricSeries(metrics, name, expectedLabels);
  assert.ok(s, `expected metric ${name} with labels ${JSON.stringify(expectedLabels)}`);
  assert.notEqual(s.kind, "histogram");
  return s.value;
}

interface BlockingRig {
  readonly limiter: ConcurrencyLimiter;
  readonly client: TestClient;
  readonly app: Extract<ReturnType<typeof compileApp>, { ok: true }>["value"];
  readonly entered: string[];
  releaseNext(): void;
  releaseAll(): void;
  start(
    id: string,
    opts?: { headers?: Record<string, string>; signal?: AbortSignal; remoteAddress?: string },
  ): Promise<Response>;
}

function createBlockingRig(
  policy: ConcurrencyPolicyInput,
  mwOpts?: ConcurrencyLimitOptions,
): BlockingRig {
  const limRes = createConcurrencyLimiter("api", policy);
  assert.equal(limRes.ok, true);
  if (!limRes.ok) throw new Error(limRes.error.problems[0]?.message);
  const limiter = limRes.value;

  const mwRes = concurrencyLimit(limiter, mwOpts);
  assert.equal(mwRes.ok, true);
  if (!mwRes.ok) throw new Error(mwRes.error.problems[0]?.message);

  const entered: string[] = [];
  const gates: Deferred[] = [];

  const compiled = compileApp({
    routes: [
      route({
        method: "GET",
        path: "/x",
        middleware: [mwRes.value],
        handler: async (_req, c) => {
          const id = c.query["id"] ?? "";
          entered.push(id);
          if (id === "throw-sync") {
            throw new Error("sync boom");
          }
          if (id === "throw-async") {
            await flushMicrotasks();
            throw new Error("async boom");
          }
          if (id === "err-result") {
            return err(serviceError(422, "DOMAIN_ERR", "domain failure"));
          }
          const gate = deferred();
          gates.push(gate);
          await gate.promise;
          return text(200, `ok:${id}`);
        },
      }),
    ],
  });
  assert.equal(compiled.ok, true);
  if (!compiled.ok) throw new Error(compiled.error.problems[0]?.message);

  const client = new TestClient(compiled.value);
  return {
    limiter,
    client,
    app: compiled.value,
    entered,
    releaseNext() {
      const g = gates.shift();
      assert.ok(g, "no blocked handler waiting to be released");
      g.resolve();
    },
    releaseAll() {
      while (gates.length > 0) {
        gates.shift()!.resolve();
      }
    },
    start(id, opts) {
      return client.send({
        method: "GET",
        path: `/x?id=${encodeURIComponent(id)}`,
        ...(opts?.headers ? { headers: opts.headers } : {}),
        ...(opts?.signal ? { signal: opts.signal } : {}),
        ...(opts?.remoteAddress ? { remoteAddress: opts.remoteAddress } : {}),
      });
    },
  };
}

describe("@seroni/http concurrency-limit middleware", () => {
  it("validates limiter names, policy ranges, defaults, and per-key caps", () => {
    const badPolicies: ConcurrencyPolicyInput[] = [
      { maxConcurrent: 0 },
      { maxConcurrent: -1 },
      { maxConcurrent: 1.5 },
      { maxConcurrent: 100_001 },
      { maxConcurrent: 1, maxQueued: -1 },
      { maxConcurrent: 1, maxQueued: 100_001 },
      { maxConcurrent: 1, maxQueued: 1, maxWaitMs: 0 },
      { maxConcurrent: 1, maxQueued: 1, maxWaitMs: -10 },
      { maxConcurrent: 1, maxQueued: 1, maxWaitMs: 60_001 },
      { maxConcurrent: 1, maxQueued: 1, maxWaitMs: Number.NaN },
      { maxConcurrent: 1, retryAfterSeconds: 0 },
      { maxConcurrent: 1, retryAfterSeconds: -2 },
    ];
    for (const p of badPolicies) {
      const res = createConcurrencyLimiter("api", p);
      assert.equal(res.ok, false, `expected invalid policy ${JSON.stringify(p)} to fail`);
    }

    // Boundary values accepted
    const maxRes = createConcurrencyLimiter("api", {
      maxConcurrent: 100_000,
      maxQueued: 100_000,
      maxWaitMs: 60_000,
    });
    assert.equal(maxRes.ok, true);

    // Defaults applied when maxQueued / maxWaitMs omitted
    const defRes = createConcurrencyLimiter("api", { maxConcurrent: 7 });
    assert.equal(defRes.ok, true);
    if (defRes.ok) {
      assert.equal(defRes.value.policy.maxQueued, 7);
      assert.equal(defRes.value.policy.maxWaitMs, 1_000);
      assert.equal(defRes.value.policy.retryAfterSeconds, 1);
    }

    // maxQueued === 0 ignores maxWaitMs and normalizes it to 0
    const noQueueRes = createConcurrencyLimiter("api", {
      maxConcurrent: 7,
      maxQueued: 0,
      maxWaitMs: 3_600_000,
    });
    assert.equal(noQueueRes.ok, true);
    if (noQueueRes.ok) {
      assert.equal(noQueueRes.value.policy.maxQueued, 0);
      assert.equal(noQueueRes.value.policy.maxWaitMs, 0);
    }

    // Name validation
    for (const badName of ["", "Api", "1a", "a b", "a".repeat(64)]) {
      const res = createConcurrencyLimiter(badName, { maxConcurrent: 1 });
      assert.equal(res.ok, false, `expected bad name '${badName}' to fail`);
    }
    assert.equal(
      createConcurrencyLimiter("a".repeat(63), { maxConcurrent: 1 }).ok,
      true,
    );
    assert.equal(
      createConcurrencyLimiter("api-v1_main", { maxConcurrent: 1 }).ok,
      true,
    );

    // Per-key cap validation: 1 .. (maxConcurrent + maxQueued)
    const lim = createConcurrencyLimiter("api", { maxConcurrent: 2, maxQueued: 3 });
    assert.equal(lim.ok, true);
    if (!lim.ok) return;
    for (const badCap of [0, -1, 6, 1.5]) {
      const r = concurrencyLimit(lim.value, {
        perKey: { keyResolver: ConcurrencyKeyResolvers.clientAddress(), maxPerKey: badCap },
      });
      assert.equal(r.ok, false, `expected maxPerKey=${badCap} to fail`);
    }
    assert.equal(
      concurrencyLimit(lim.value, {
        perKey: { keyResolver: ConcurrencyKeyResolvers.clientAddress(), maxPerKey: 5 },
      }).ok,
      true,
    );
  });

  it("runs maxConcurrent, queues maxQueued, sheds overflow with 503 OVERLOADED + Retry-After", async () => {
    const rig = createBlockingRig({
      maxConcurrent: 2,
      maxQueued: 2,
      maxWaitMs: 30_000,
      retryAfterSeconds: 3,
    });

    const r1 = rig.start("r1");
    await waitUntil(() => rig.entered.length === 1);
    const r2 = rig.start("r2");
    await waitUntil(() => rig.entered.length === 2);
    assert.equal(rig.limiter.inFlight, 2);
    assert.equal(rig.limiter.queued, 0);

    const q1 = rig.start("q1");
    await waitUntil(() => rig.limiter.queued === 1);
    const q2 = rig.start("q2");
    await waitUntil(() => rig.limiter.queued === 2);

    // 5th request overflows queue immediately
    const over = await rig.start("over");
    assert.equal(over.status, 503);
    assert.equal(over.headers.get("Content-Type"), "application/json");
    assert.equal(over.headers.get("Retry-After"), "3");
    assert.ok(over.headers.get("X-Correlation-Id"));
    assert.equal(over.headers.get("X-Content-Type-Options"), "nosniff");
    assert.deepEqual(await over.json(), OVERLOADED_BODY);

    // Release r1 and r2 -> q1 and q2 run
    rig.releaseNext();
    rig.releaseNext();
    const res1 = await r1;
    const res2 = await r2;
    assert.equal(res1.status, 200);
    assert.equal(res2.status, 200);

    await waitUntil(() => rig.entered.length === 4);
    rig.releaseAll();

    const [res3, res4] = await Promise.all([q1, q2]);
    assert.equal(res3.status, 200);
    assert.equal(res4.status, 200);
    assert.equal(rig.limiter.inFlight, 0);
    assert.equal(rig.limiter.queued, 0);
  });

  it("admits queued requests in strict FIFO order", async () => {
    const rig = createBlockingRig({ maxConcurrent: 1, maxQueued: 5, maxWaitMs: 30_000 });
    const first = rig.start("r");
    await waitUntil(() => rig.entered.length === 1);

    const order = ["a", "b", "c", "d", "e"];
    const queuedPromises: Promise<Response>[] = [];
    for (let i = 0; i < order.length; i++) {
      queuedPromises.push(rig.start(order[i]!));
      await waitUntil(() => rig.limiter.queued === i + 1);
    }

    rig.releaseNext();
    assert.equal((await first).status, 200);

    for (let i = 0; i < order.length; i++) {
      await waitUntil(() => rig.entered.length === i + 2);
      assert.equal(rig.entered[i + 1], order[i]);
      rig.releaseNext();
    }

    const responses = await Promise.all(queuedPromises);
    for (const r of responses) {
      assert.equal(r.status, 200);
    }
    assert.deepEqual(rig.entered, ["r", ...order]);
    assert.equal(rig.limiter.inFlight, 0);
    assert.equal(rig.limiter.queued, 0);
  });

  it("sheds immediately with 503 OVERLOADED when maxQueued is 0 (no queue)", async () => {
    const rig = createBlockingRig({ maxConcurrent: 1, maxQueued: 0 });
    const first = rig.start("r");
    await waitUntil(() => rig.entered.length === 1);

    const shed = await rig.start("shed");
    assert.equal(shed.status, 503);
    assert.equal(shed.headers.get("Retry-After"), "1");
    assert.deepEqual(await shed.json(), OVERLOADED_BODY);

    rig.releaseAll();
    assert.equal((await first).status, 200);
    assert.equal(rig.limiter.inFlight, 0);
  });

  it("answers 503 OVERLOADED and counts wait_timeout when a queued request exceeds maxWaitMs", async () => {
    const metrics = new MemoryMetrics();
    const rig = createBlockingRig(
      { maxConcurrent: 1, maxQueued: 1, maxWaitMs: 25 },
      { metrics },
    );

    const first = rig.start("r");
    await waitUntil(() => rig.entered.length === 1);

    const timedOut = await rig.start("late");
    assert.equal(timedOut.status, 503);
    assert.equal(timedOut.headers.get("Retry-After"), "1");
    assert.deepEqual(await timedOut.json(), OVERLOADED_BODY);
    assert.equal(rig.limiter.inFlight, 1);
    assert.equal(rig.limiter.queued, 0);
    assert.deepEqual(rig.entered, ["r"]);
    assert.equal(
      getGaugeOrCounter(metrics, "fw_http_concurrency_rejected_total", {
        limiter: "api",
        reason: "wait_timeout",
      }),
      1,
    );

    rig.releaseAll();
    assert.equal((await first).status, 200);
  });

  it("enforces per-key cap (running + queued) with 429 CONCURRENCY_LIMITED while other keys proceed", async () => {
    const metrics = new MemoryMetrics();
    const rig = createBlockingRig(
      { maxConcurrent: 2, maxQueued: 2, maxWaitMs: 30_000 },
      {
        metrics,
        perKey: {
          keyResolver: ConcurrencyKeyResolvers.header("X-Tenant"),
          maxPerKey: 2,
        },
      },
    );

    const a1 = rig.start("a1", { headers: { "X-Tenant": "a" } });
    await waitUntil(() => rig.entered.length === 1);
    const a2 = rig.start("a2", { headers: { "X-Tenant": "a" } });
    await waitUntil(() => rig.entered.length === 2);

    // Tenant b queues (permits full)
    const b1 = rig.start("b1", { headers: { "X-Tenant": "b" } });
    await waitUntil(() => rig.limiter.queued === 1);

    // Tenant a already holds 2 (running), so 3rd is 429 even though queue has room
    const a3 = await rig.start("a3", { headers: { "X-Tenant": "a" } });
    assert.equal(a3.status, 429);
    assert.equal(a3.headers.get("Retry-After"), "1");
    assert.deepEqual(await a3.json(), PER_KEY_BODY);

    // Tenant b queues its 2nd, 3rd is 429 (cap counts running + queued)
    const b2 = rig.start("b2", { headers: { "X-Tenant": "b" } });
    await waitUntil(() => rig.limiter.queued === 2);
    const b3 = await rig.start("b3", { headers: { "X-Tenant": "b" } });
    assert.equal(b3.status, 429);
    assert.deepEqual(await b3.json(), PER_KEY_BODY);

    assert.equal(
      getGaugeOrCounter(metrics, "fw_http_concurrency_rejected_total", {
        limiter: "api",
        reason: "per_key",
      }),
      2,
    );

    // Drain all 4
    rig.releaseNext();
    rig.releaseNext();
    await waitUntil(() => rig.entered.length === 4);
    rig.releaseAll();
    const settled = await Promise.all([a1, a2, b1, b2]);
    for (const r of settled) {
      assert.equal(r.status, 200);
    }
    assert.equal(rig.limiter.inFlight, 0);
    assert.equal(rig.limiter.queued, 0);

    // After release, tenant a can run again (no stale per-key counts)
    const a4 = rig.start("a4", { headers: { "X-Tenant": "a" } });
    await waitUntil(() => rig.entered.length === 5);
    rig.releaseAll();
    assert.equal((await a4).status, 200);
  });

  it("normalizes empty keys to '-' and hashes keys longer than 200 UTF-16 units", async () => {
    assert.equal(normalizeConcurrencyKey(null), "-");
    assert.equal(normalizeConcurrencyKey(undefined), "-");
    assert.equal(normalizeConcurrencyKey(""), "-");

    const exact200 = "k".repeat(200);
    assert.equal(normalizeConcurrencyKey(exact200), exact200);

    const over200 = "k".repeat(201);
    const hashed = normalizeConcurrencyKey(over200);
    assert.ok(hashed.startsWith("sha256:"));
    assert.equal(hashed.length, "sha256:".length + 64);

    // Two keyless requests share the "-" bucket
    const rig = createBlockingRig(
      { maxConcurrent: 5, maxQueued: 0 },
      {
        perKey: {
          keyResolver: () => null,
          maxPerKey: 1,
        },
      },
    );
    const first = rig.start("first");
    await waitUntil(() => rig.entered.length === 1);
    const second = await rig.start("second");
    assert.equal(second.status, 429);
    assert.deepEqual(await second.json(), PER_KEY_BODY);
    rig.releaseAll();
    assert.equal((await first).status, 200);
  });

  it("supports per-key client() and principal() resolvers on authenticated routes", async () => {
    const limRes = createConcurrencyLimiter("auth-api", { maxConcurrent: 4, maxQueued: 0 });
    assert.equal(limRes.ok, true);
    if (!limRes.ok) return;

    const mwRes = concurrencyLimit(limRes.value, {
      perKey: { keyResolver: ConcurrencyKeyResolvers.principal(), maxPerKey: 1 },
    });
    assert.equal(mwRes.ok, true);
    if (!mwRes.ok) return;

    const gate = deferred();
    let entered = 0;

    const compiled = compileApp({
      routes: [
        route({
          method: "GET",
          path: "/work",
          auth: { context: true },
          middleware: [mwRes.value],
          handler: async (_req, c) => {
            entered++;
            if (c.ctx.principal?.id === "u1") {
              await gate.promise;
            }
            return json(200, { principal: c.ctx.principal?.id });
          },
        }),
      ],
      resolver: {
        async resolve(req, corr) {
          const user = req.headers.get("X-User") ?? "u1";
          return ok(
            createContext({
              client: ClientId.of("acme"),
              correlation: corr,
              principal: { id: PrincipalId.of(user), kind: "user", permissions: [] },
            }),
          );
        },
      },
    });
    assert.equal(compiled.ok, true);
    if (!compiled.ok) return;

    const client = new TestClient(compiled.value);
    const u1First = client.get("/work", { "X-User": "u1" });
    await waitUntil(() => entered === 1);

    // Same principal gets 429
    const u1Second = await client.get("/work", { "X-User": "u1" });
    assert.equal(u1Second.status, 429);

    // Different principal succeeds immediately
    const u2 = await client.get("/work", { "X-User": "u2" });
    assert.equal(u2.status, 200);

    gate.resolve();
    assert.equal((await u1First).status, 200);
    assert.equal(limRes.value.inFlight, 0);
  });

  it("releases permits and per-key slots on sync throw, async rejection, and Result error", async () => {
    const rig = createBlockingRig(
      { maxConcurrent: 1, maxQueued: 0 },
      {
        perKey: { keyResolver: ConcurrencyKeyResolvers.clientAddress(), maxPerKey: 1 },
      },
    );

    // Synchronous throw -> 500 INTERNAL, permit released
    const rSync = await rig.start("throw-sync");
    assert.equal(rSync.status, 500);
    assert.equal(rig.limiter.inFlight, 0);

    // Async rejection -> 500 INTERNAL, permit released
    const rAsync = await rig.start("throw-async");
    assert.equal(rAsync.status, 500);
    assert.equal(rig.limiter.inFlight, 0);

    // Result error -> 422 DOMAIN_ERR, permit released
    const rErr = await rig.start("err-result");
    assert.equal(rErr.status, 422);
    assert.equal(rig.limiter.inFlight, 0);

    // Follow-up request with same key succeeds
    const after = rig.start("after");
    await waitUntil(() => rig.entered.includes("after"));
    rig.releaseAll();
    assert.equal((await after).status, 200);
    assert.equal(rig.limiter.inFlight, 0);

    // Idempotent direct permit release
    const lim = ConcurrencyLimiter.create("direct", { maxConcurrent: 1, maxQueued: 0 });
    assert.equal(lim.ok, true);
    if (!lim.ok) return;
    const acq = await lim.value.acquire();
    assert.equal(acq.outcome, "ran");
    if (acq.outcome === "ran") {
      acq.permit.release();
      acq.permit.release(); // second call must be a no-op
      assert.equal(lim.value.inFlight, 0);
    }
  });

  it("removes a canceled queued request cleanly, counts canceled, and serves the next survivor", async () => {
    const metrics = new MemoryMetrics();
    const rig = createBlockingRig(
      { maxConcurrent: 1, maxQueued: 2, maxWaitMs: 30_000 },
      { metrics },
    );

    const first = rig.start("r");
    await waitUntil(() => rig.entered.length === 1);

    const ac = new AbortController();
    const gone = rig.start("gone", { signal: ac.signal });
    await waitUntil(() => rig.limiter.queued === 1);

    const later = rig.start("later");
    await waitUntil(() => rig.limiter.queued === 2);

    ac.abort();
    const goneRes = await gone;
    assert.equal(goneRes.status, 499);
    assert.equal(await goneRes.text(), "");
    assert.equal(rig.limiter.queued, 1);
    assert.equal(
      getGaugeOrCounter(metrics, "fw_http_concurrency_rejected_total", {
        limiter: "api",
        reason: "canceled",
      }),
      1,
    );

    // Releasing first hands off directly to "later", never running "gone"
    rig.releaseNext();
    assert.equal((await first).status, 200);
    await waitUntil(() => rig.entered.length === 2);
    assert.deepEqual(rig.entered, ["r", "later"]);

    rig.releaseAll();
    assert.equal((await later).status, 200);
    assert.equal(rig.limiter.inFlight, 0);
    assert.equal(rig.limiter.queued, 0);
  });

  it("wakes queued requests with 503 UNAVAILABLE on beginDrain without counting rejections", async () => {
    const metrics = new MemoryMetrics();
    const rig = createBlockingRig(
      { maxConcurrent: 1, maxQueued: 20, maxWaitMs: 30_000 },
      { metrics },
    );

    const first = rig.start("r");
    await waitUntil(() => rig.entered.length === 1);

    // Queue 15 waiters (> Node's default 10 EventTarget listeners) to also verify no leak warnings
    const queued: Promise<Response>[] = [];
    for (let i = 0; i < 15; i++) {
      queued.push(rig.start(`q${i}`));
    }
    await waitUntil(() => rig.limiter.queued === 15);

    rig.app.beginDrain();

    const drainedResponses = await Promise.all(queued);
    for (const res of drainedResponses) {
      assert.equal(res.status, 503);
      assert.equal(res.headers.get("Connection"), "close");
      assert.deepEqual(await res.json(), {
        error: "UNAVAILABLE",
        message: "the server is shutting down",
      });
    }
    assert.equal(rig.limiter.queued, 0);
    assert.equal(rig.limiter.inFlight, 1);

    // Drained requests are NOT counted in fw_http_concurrency_rejected_total
    for (const reason of ["queue_full", "wait_timeout", "per_key", "canceled"]) {
      assert.equal(
        getGaugeOrCounter(metrics, "fw_http_concurrency_rejected_total", { limiter: "api", reason }),
        0,
      );
    }

    // Running request finishes normally and no drained request ran its handler
    rig.releaseAll();
    assert.equal((await first).status, 200);
    assert.deepEqual(rig.entered, ["r"]);
    assert.equal(rig.limiter.inFlight, 0);
  });

  it("shares permits across multiple routes guarded by the same limiter", async () => {
    const limRes = createConcurrencyLimiter("shared", { maxConcurrent: 1, maxQueued: 0 });
    assert.equal(limRes.ok, true);
    if (!limRes.ok) return;
    const mwRes = concurrencyLimit(limRes.value);
    assert.equal(mwRes.ok, true);
    if (!mwRes.ok) return;

    const gate = deferred();
    let enteredA = false;
    const compiled = compileApp({
      routes: [
        route({
          method: "GET",
          path: "/a",
          middleware: [mwRes.value],
          handler: async () => {
            enteredA = true;
            await gate.promise;
            return text(200, "a");
          },
        }),
        route({
          method: "GET",
          path: "/b",
          middleware: [mwRes.value],
          handler: () => text(200, "b"),
        }),
      ],
    });
    assert.equal(compiled.ok, true);
    if (!compiled.ok) return;

    const client = new TestClient(compiled.value);
    const reqA = client.get("/a");
    await waitUntil(() => enteredA);

    // /b shares the same limiter -> 503 OVERLOADED while /a holds the slot
    const reqB = await client.get("/b");
    assert.equal(reqB.status, 503);

    gate.resolve();
    assert.equal((await reqA).status, 200);
    assert.equal((await client.get("/b")).status, 200);
  });

  it("exempts framework health and metrics routes from a full global concurrency limiter", async () => {
    const health = new HealthRegistry();
    health.add("db", "critical", async () => ({ status: "up" }));
    const metrics = new MemoryMetrics();

    const limRes = createConcurrencyLimiter("global", { maxConcurrent: 1, maxQueued: 0 });
    assert.equal(limRes.ok, true);
    if (!limRes.ok) return;
    const mwRes = concurrencyLimit(limRes.value, { metrics });
    assert.equal(mwRes.ok, true);
    if (!mwRes.ok) return;

    const gate = deferred();
    let enteredSlow = false;
    const compiled = compileApp({
      metrics,
      globalMiddleware: [mwRes.value],
      routes: [
        ...healthRoutes({ health }),
        ...metricsRoutes({ metrics }),
        route({
          method: "GET",
          path: "/slow",
          handler: async () => {
            enteredSlow = true;
            await gate.promise;
            return text(200, "slow-ok");
          },
        }),
      ],
    });
    assert.equal(compiled.ok, true);
    if (!compiled.ok) return;

    const client = new TestClient(compiled.value);
    const slow = client.get("/slow");
    await waitUntil(() => enteredSlow);

    // Second application request is shed with 503
    const shed = await client.get("/slow");
    assert.equal(shed.status, 503);

    // Health and metrics probes still return 200 while the global limiter is full
    assert.equal((await client.get("/health/live")).status, 200);
    assert.equal((await client.send({ method: "HEAD", path: "/health/live" })).status, 200);
    assert.equal((await client.get("/health/ready")).status, 200);
    assert.equal((await client.send({ method: "HEAD", path: "/health/ready" })).status, 200);

    const metricsRes = await client.get("/metrics");
    assert.equal(metricsRes.status, 200);
    const promText = await metricsRes.text();
    assert.ok(promText.includes('fw_http_concurrency_in_flight{limiter="global"} 1'));
    assert.ok(
      promText.includes('fw_http_concurrency_rejected_total{limiter="global",reason="queue_full"} 1'),
    );

    gate.resolve();
    assert.equal((await slow).status, 200);
  });

  it("records gauges, wait timer, rejection counters, observer hooks, and once-a-minute WARN logs", async () => {
    const metrics = new MemoryMetrics();
    const clock = FakeClock.atIso("2026-12-02T12:00:00Z");
    const logger = memoryLogger(clock);

    const events: string[] = [];
    const rejectedReasons: ConcurrencyRejectionReason[] = [];

    const rig = createBlockingRig(
      { maxConcurrent: 1, maxQueued: 1, maxWaitMs: 30_000 },
      {
        metrics,
        clock,
        logger,
        observer: {
          onAcquire: (e) => events.push(`acquire:${e.queued}:${e.waitMs}`),
          onRelease: (e) => events.push(`release:${e.inFlight}:${e.queueDepth}`),
          onReject: (e) => rejectedReasons.push(e.reason),
        },
      },
    );

    // Idle gauges and all 4 rejection series initialized up front
    assert.equal(getGaugeOrCounter(metrics, "fw_http_concurrency_in_flight", { limiter: "api" }), 0);
    assert.equal(getGaugeOrCounter(metrics, "fw_http_concurrency_queued", { limiter: "api" }), 0);
    for (const reason of ["queue_full", "wait_timeout", "per_key", "canceled"]) {
      assert.equal(
        getGaugeOrCounter(metrics, "fw_http_concurrency_rejected_total", { limiter: "api", reason }),
        0,
      );
    }

    const first = rig.start("r");
    await waitUntil(() => rig.entered.length === 1);
    const second = rig.start("q");
    await waitUntil(() => rig.limiter.queued === 1);

    assert.equal(getGaugeOrCounter(metrics, "fw_http_concurrency_in_flight", { limiter: "api" }), 1);
    assert.equal(getGaugeOrCounter(metrics, "fw_http_concurrency_queued", { limiter: "api" }), 1);

    // 3 refusals at t=0 -> logs 1 WARN ("1 since the last warning")
    for (let i = 0; i < 3; i++) {
      const r = await rig.start(`over-${i}`);
      assert.equal(r.status, 503);
    }
    assert.equal(
      getGaugeOrCounter(metrics, "fw_http_concurrency_rejected_total", {
        limiter: "api",
        reason: "queue_full",
      }),
      3,
    );
    assert.deepEqual(rejectedReasons, ["queue_full", "queue_full", "queue_full"]);

    let warns = logger.records.filter((r) => r.level === "warn");
    assert.equal(warns.length, 1);
    assert.ok(warns[0]!.msg.includes("1 since the last warning"));
    assert.ok(warns[0]!.msg.includes("concurrency limiter api"));

    // Advance 250ms and hand off permit to queued request -> wait timer records 0.25s
    clock.advanceMs(250);
    rig.releaseNext();
    assert.equal((await first).status, 200);
    await waitUntil(() => rig.entered.length === 2);

    assert.equal(getGaugeOrCounter(metrics, "fw_http_concurrency_in_flight", { limiter: "api" }), 1);
    assert.equal(getGaugeOrCounter(metrics, "fw_http_concurrency_queued", { limiter: "api" }), 0);

    // Advance 59s (total 59.25s since first warn) and refuse 2 more (must hold q + 1 queued)
    clock.advanceMs(58_750);
    const qHold = rig.start("q-hold");
    await waitUntil(() => rig.limiter.queued === 1);
    assert.equal((await rig.start("over-3")).status, 503);
    assert.equal((await rig.start("over-4")).status, 503);
    warns = logger.records.filter((r) => r.level === "warn");
    assert.equal(warns.length, 1);

    // Advance 2s (past 60s window) and refuse 1 more -> logs 2nd WARN ("5 since the last warning")
    clock.advanceMs(2_000);
    assert.equal((await rig.start("over-5")).status, 503);
    warns = logger.records.filter((r) => r.level === "warn");
    assert.equal(warns.length, 2);
    assert.ok(warns[1]!.msg.includes("5 since the last warning"));

    // Release remaining requests
    rig.releaseNext();
    assert.equal((await second).status, 200);
    await waitUntil(() => rig.entered.length === 3);
    rig.releaseAll();
    assert.equal((await qHold).status, 200);

    assert.equal(getGaugeOrCounter(metrics, "fw_http_concurrency_in_flight", { limiter: "api" }), 0);
    assert.equal(getGaugeOrCounter(metrics, "fw_http_concurrency_queued", { limiter: "api" }), 0);

    // Wait timer recorded both queued requests that ran (first waited 250ms, second waited 2000ms)
    const waitSeries = findMetricSeries(metrics, "fw_http_concurrency_wait_seconds", {
      limiter: "api",
    });
    assert.ok(waitSeries && waitSeries.kind === "histogram");
    assert.equal(waitSeries.count, 2);
    assert.ok(waitSeries.sum >= 2.249 && waitSeries.sum <= 2.251, `wait sum=${waitSeries.sum}`);

    assert.ok(events.includes("acquire:false:0"));
    assert.ok(events.includes("acquire:true:250"));
    assert.ok(events.includes("release:0:0"));
  });
});
