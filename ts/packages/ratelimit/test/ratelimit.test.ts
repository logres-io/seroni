import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { err } from "@seroni/core";
import { TestClient, compileApp, json, route } from "@seroni/http";
import {
  KeyResolvers,
  MemoryRateLimiter,
  RedisRateLimiter,
  UNLIMITED_POLICY,
  createRateLimitPolicy,
  isValidLimiterName,
  policyFromMs,
  rateLimitMiddleware,
  type KeyResolver,
  type PolicyResolver,
  type RateLimiter,
} from "@seroni/ratelimit";
import { FakeClock, acquireTestRedis, readConformanceJson } from "@seroni/testing";

interface GcraVector {
  scenarios: {
    name: string;
    policy: { limit: number; periodNanos: number; burst: number };
    maxKeys: number;
    steps: {
      at: number;
      key: string;
      cost: number;
      policy?: { limit: number; periodNanos: number; burst: number };
      expect: {
        result: "allowed" | "limited" | "error";
        remaining?: number;
        resetAfterNanos?: number;
        retryAfterNanos?: number;
      };
    }[];
  }[];
  policyChecks: {
    policy: { limit: number; periodNanos: number; burst: number };
    accepted: boolean;
  }[];
  names: { name: string; accepted: boolean }[];
}

interface HttpRateLimitVector {
  cases: {
    name: string;
    policy: { limit: number; periodNanos: number; burst: number };
    resolver: "literal" | "clientAddress" | "forwardedFor" | "header";
    trustedProxies?: number;
    header?: string;
    cost: number;
    headers: boolean;
    onStoreFailure: "ALLOW" | "DENY";
    storeDown: boolean;
    policyResolver: boolean;
    buildError?: boolean;
    requests: {
      at: number;
      remote: string | null;
      headers: [string, string][];
    }[];
    expect: {
      status: number;
      key: string | null;
      headers: Record<string, string>;
      body: unknown;
      javaLiteralCase?: boolean;
    }[];
  }[];
}

let redisHandle: Awaited<ReturnType<typeof acquireTestRedis>>;

before(async () => {
  redisHandle = await acquireTestRedis();
});

after(() => {
  redisHandle?.release();
});

describe("@seroni/ratelimit conformance: gcra.json", () => {
  const vec = readConformanceJson<GcraVector>("ratelimit/gcra.json");

  it("validates policyChecks and limiter names", () => {
    for (const p of vec.policyChecks) {
      let okBuilt = true;
      try {
        createRateLimitPolicy(p.policy.limit, BigInt(p.policy.periodNanos), p.policy.burst);
      } catch {
        okBuilt = false;
      }
      assert.equal(okBuilt, p.accepted, `policy check failed for ${JSON.stringify(p)}`);
    }
    for (const n of vec.names) {
      assert.equal(isValidLimiterName(n.name), n.accepted, `name check failed for '${n.name}'`);
    }
  });

  for (const sc of vec.scenarios) {
    it(`GCRA scenario: ${sc.name}`, () => {
      const clock = new FakeClock();
      const defaultPolicy = createRateLimitPolicy(
        sc.policy.limit,
        BigInt(sc.policy.periodNanos),
        sc.policy.burst,
      );
      const limiter = MemoryRateLimiter.create("test", defaultPolicy, {
        maxKeys: sc.maxKeys,
        clock,
      });

      for (let i = 0; i < sc.steps.length; i++) {
        const step = sc.steps[i]!;
        clock.setMonotonicNanos(BigInt(step.at));
        const stepPolicy = step.policy
          ? createRateLimitPolicy(
              step.policy.limit,
              BigInt(step.policy.periodNanos),
              step.policy.burst,
            )
          : undefined;

        if (step.expect.result === "error") {
          assert.throws(
            () => limiter.acquireSync(step.key, step.cost, stepPolicy),
            `step ${i} in '${sc.name}' expected error`,
          );
          continue;
        }

        const dec = limiter.acquireSync(step.key, step.cost, stepPolicy);
        if (step.expect.result === "allowed") {
          assert.equal(dec.allowed, true, `step ${i} in '${sc.name}' expected allowed`);
          if (dec.allowed) {
            assert.equal(dec.remaining, step.expect.remaining, `step ${i} remaining`);
            assert.equal(
              dec.resetAfterNanos.toString(),
              String(step.expect.resetAfterNanos),
              `step ${i} resetAfterNanos`,
            );
          }
        } else {
          assert.equal(dec.allowed, false, `step ${i} in '${sc.name}' expected limited`);
          if (!dec.allowed) {
            assert.equal(
              dec.retryAfterNanos.toString(),
              String(step.expect.retryAfterNanos),
              `step ${i} retryAfterNanos`,
            );
            assert.equal(
              dec.resetAfterNanos.toString(),
              String(step.expect.resetAfterNanos),
              `step ${i} resetAfterNanos`,
            );
          }
        }
      }
    });
  }
});

describe("@seroni/ratelimit conformance: http.json", () => {
  const vec = readConformanceJson<HttpRateLimitVector>("ratelimit/http.json");

  for (const c of vec.cases) {
    it(`HTTP ratelimit: ${c.name}`, async () => {
      const clock = new FakeClock();
      const basePolicy = createRateLimitPolicy(
        c.policy.limit,
        BigInt(c.policy.periodNanos),
        c.policy.burst,
      );

      if (c.buildError) {
        assert.throws(() => {
          if (c.resolver === "forwardedFor") {
            KeyResolvers.forwardedFor(c.trustedProxies ?? 0);
          } else if (c.resolver === "header") {
            KeyResolvers.header(c.header ?? "");
          }
        });
        return;
      }

      const memLimiter = MemoryRateLimiter.create("test", basePolicy, { clock });
      const limiter: RateLimiter = c.storeDown
        ? {
            name: "test",
            policy: basePolicy,
            supportsPerRequestPolicy: true,
            async acquire() {
              return err({ kind: "store-error", message: "down" });
            },
          }
        : memLimiter;

      let keyResolver: KeyResolver;
      if (c.resolver === "literal") {
        keyResolver = (state) => state.request.headers.get("X-Test-Key");
      } else if (c.resolver === "clientAddress") {
        keyResolver = KeyResolvers.clientAddress();
      } else if (c.resolver === "forwardedFor") {
        keyResolver = KeyResolvers.forwardedFor(c.trustedProxies ?? 1);
      } else {
        keyResolver = KeyResolvers.header(c.header ?? "X-Api-Key");
      }

      const policyResolver: PolicyResolver | undefined = c.policyResolver
        ? (state) => {
            const raw = state.request.headers.get("X-Test-Policy");
            if (raw === null || raw === "null") return null;
            if (raw === "throw") throw new Error("policy lookup boom");
            if (raw === "unlimited") return UNLIMITED_POLICY;
            const [lim, periodMs, burst] = raw.split("/").map(Number);
            return policyFromMs(lim!, periodMs!, burst!);
          }
        : undefined;

      let observedKey: string | null = null;
      const mw = rateLimitMiddleware({
        limiter,
        keyResolver,
        cost: c.cost,
        headers: c.headers,
        onStoreFailure: c.onStoreFailure,
        ...(policyResolver !== undefined ? { policyResolver } : {}),
        onKeyEvaluated: (k) => {
          observedKey = k;
        },
      });

      const appRes = compileApp({
        routes: [
          route({
            method: "GET",
            path: "/ok",
            middleware: [mw],
            handler: () => json(200, { ok: true }),
          }),
        ],
      });
      assert.equal(appRes.ok, true);
      if (!appRes.ok) return;
      const client = new TestClient(appRes.value);

      for (let i = 0; i < c.requests.length; i++) {
        const reqSpec = c.requests[i]!;
        const exp = c.expect[i]!;
        // Skip Java-only quirky InetAddress.ofLiteral cases explicitly flagged as javaLiteralCase
        // (documented difference in conformance/ratelimit/http.json description)
        if (exp.javaLiteralCase) continue;

        clock.setMonotonicNanos(BigInt(reqSpec.at));
        observedKey = null;

        const headers = new Headers();
        for (const [k, v] of reqSpec.headers) {
          headers.append(k, v);
        }

        const res = await client.send({
          method: "GET",
          path: "/ok",
          headers,
          remoteAddress: reqSpec.remote ?? "",
        });

        assert.equal(res.status, exp.status, `case '${c.name}' req ${i} status`);
        assert.equal(observedKey, exp.key, `case '${c.name}' req ${i} key`);

        for (const hName of ["Retry-After", "RateLimit-Limit", "RateLimit-Remaining", "RateLimit-Reset"]) {
          const actualVal = res.headers.get(hName);
          const expectedVal = exp.headers[hName] ?? null;
          assert.equal(actualVal, expectedVal, `case '${c.name}' req ${i} header ${hName}`);
        }

        const body = await res.json();
        assert.deepEqual(body, exp.body, `case '${c.name}' req ${i} body`);
      }
    });
  }
});

describe("@seroni/ratelimit RedisRateLimiter integration", () => {
  it("enforces shared GCRA budget over Redis with EVALSHA and NOSCRIPT auto-reload", async () => {
    const redis = redisHandle.connect();
    try {
      const policy = policyFromMs(2, 10_000, 2);
      const created = await RedisRateLimiter.create(
        "api",
        redis,
        policy,
        `fw:testrl:${Date.now()}:`,
      );
      assert.equal(created.ok, true);
      if (!created.ok) return;
      const limiter = created.value;

      // Flush Redis script cache to verify NOSCRIPT automatic reload
      await redis.command("SCRIPT", "FLUSH");

      const r1 = await limiter.acquire("user-1", 1);
      assert.equal(r1.ok && r1.value.allowed, true);
      if (r1.ok && r1.value.allowed) assert.equal(r1.value.remaining, 1);

      const r2 = await limiter.acquire("user-1", 1);
      assert.equal(r2.ok && r2.value.allowed, true);
      if (r2.ok && r2.value.allowed) assert.equal(r2.value.remaining, 0);

      const r3 = await limiter.acquire("user-1", 1);
      assert.equal(r3.ok && r3.value.allowed, false);
      if (r3.ok && !r3.value.allowed) {
        assert.ok(r3.value.retryAfterNanos > 0n);
      }
    } finally {
      await redis.close();
    }
  });
});
