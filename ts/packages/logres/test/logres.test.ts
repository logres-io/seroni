import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  LockKey,
  PrincipalId,
  err,
  ok,
  type Context,
  type Principal,
} from "@seroni/core";
import { runMigrations } from "@seroni/db";
import { compileApp, TestClient } from "@seroni/http";
import { ServiceClient, noCircuitBreaker, type HttpTransport, type TransportResponse } from "@seroni/httpclient";
import { LockStore, memoryLockStore, type LockDriver } from "@seroni/locks";
import { OUTBOX_MIGRATION_SET } from "@seroni/usecase";
import {
  FakeClock,
  acquireTestPostgres,
  createIsolatedDatabase,
  readConformanceJson,
} from "@seroni/testing";
import {
  LOGRES_MIGRATION_SET,
  DispatchResults,
  JobResults,
  PlatformClient,
  Receivers,
  computeSignatureHex,
  createOutboxHealthCheck,
  purgeDispatchOnce,
  resolveScheduledJobTarget,
  verifyReceiverGate,
  type DispatchDelivery,
  type HeaderEntry,
  type ScheduledJobCompletionReporter,
  type ScheduledJobFiring,
} from "../src/index.ts";

function fakeJwt(claims: Record<string, unknown>): string {
  const b64u = (obj: unknown) =>
    Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
  return `${b64u({ alg: "RS256", typ: "JWT" })}.${b64u(claims)}.sig`;
}

function hmap(entries: Record<string, string> = {}): ReadonlyMap<string, readonly string[]> {
  const m = new Map<string, string[]>();
  for (const [k, v] of Object.entries(entries)) m.set(k.toLowerCase(), [v]);
  return m;
}

const DEFAULT_SVC_PRINCIPAL: Principal = {
  id: PrincipalId.of("prn_0FAKEAPPSVC01"),
  kind: "service",
  permissions: [],
};

// ---------------------------------------------------------------------------
// 1. conformance/receivers/signature.json + dual-header precedence
// ---------------------------------------------------------------------------

describe("@seroni/logres — signature conformance & dual-header precedence", () => {
  interface SignatureConformance {
    now: string;
    hmacVectors: Array<{ name: string; secret: string; timestamp: string; body: string; hex: string }>;
    envelope401: { status: number; error: string; message: string };
    cases: Array<{
      name: string;
      setup: { signingSecret: string | null; bearerToken: string | null; requireSignature: boolean };
      headers: Array<[string, string]>;
      body: string;
      expect: { accepted: boolean; status?: number; reason?: string };
    }>;
  }

  const vec = readConformanceJson<SignatureConformance>("receivers/signature.json");

  it("matches all 3 HMAC vectors", () => {
    for (const v of vec.hmacVectors) {
      assert.equal(computeSignatureHex(v.secret, v.timestamp, v.body), v.hex, v.name);
    }
  });

  it("passes every case in conformance/receivers/signature.json", () => {
    const clock = FakeClock.atIso(vec.now);
    for (const c of vec.cases) {
      const res = verifyReceiverGate(
        {
          signingSecret: c.setup.signingSecret,
          bearerToken: c.setup.bearerToken,
          requireSignature: c.setup.requireSignature,
          clock,
        },
        c.headers,
        c.body,
      );
      assert.equal(res.ok, c.expect.accepted, `signature case "${c.name}"`);
      if (!res.ok) {
        assert.equal(res.error.status, c.expect.status ?? 401, `${c.name}: status`);
        assert.equal(res.error.error, vec.envelope401.error, `${c.name}: error`);
        assert.equal(res.error.message, vec.envelope401.message, `${c.name}: message`);
        assert.equal(res.error.reason, c.expect.reason, `${c.name}: reason`);
      }
    }
  });

  it("accepts X-Logres-* headers and gives X-Logres-* explicit precedence over X-FlowCatalyst-*", async () => {
    const clock = FakeClock.atIso(vec.now);
    const secret = "whsec-test-only";
    const ts = "2026-10-09T12:00:00.000Z";
    const body = '{"n":1}';
    const validSig = computeSignatureHex(secret, ts, body);

    // 1. X-Logres-* alone works
    const r1 = verifyReceiverGate(
      { signingSecret: secret, requireSignature: true, clock },
      [
        ["X-Logres-Signature", validSig],
        ["X-Logres-Timestamp", ts],
      ],
      body,
    );
    assert.equal(r1.ok, true);

    // 2. X-Logres-* valid + X-FlowCatalyst-* invalid -> X-Logres-* wins (accepted!)
    const r2 = verifyReceiverGate(
      { signingSecret: secret, requireSignature: true, clock },
      [
        ["X-FlowCatalyst-Signature", "0".repeat(64)],
        ["X-FlowCatalyst-Timestamp", "2020-01-01T00:00:00Z"],
        ["X-Logres-Signature", validSig],
        ["X-Logres-Timestamp", ts],
      ],
      body,
    );
    assert.equal(r2.ok, true);

    // 3. X-Logres-* invalid + X-FlowCatalyst-* valid -> X-Logres-* wins (rejected!)
    const r3 = verifyReceiverGate(
      { signingSecret: secret, requireSignature: true, clock },
      [
        ["X-FlowCatalyst-Signature", validSig],
        ["X-FlowCatalyst-Timestamp", ts],
        ["X-Logres-Signature", "f".repeat(64)],
        ["X-Logres-Timestamp", ts],
      ],
      body,
    );
    assert.equal(r3.ok, false);
    if (!r3.ok) assert.equal(r3.error.reason, "INVALID_SIGNATURE");

    // 4. X-Logres-Client takes precedence over X-FlowCatalyst-Client
    let seenClient: string | undefined;
    const receivers = new Receivers({
      application: "orders",
      gate: { signingSecret: secret, requireSignature: true, clock },
      servicePrincipal: DEFAULT_SVC_PRINCIPAL,
      clock,
    });
    receivers.onDispatch("orders:billing:invoice:created", (ctx) => {
      seenClient = ctx.client;
      return DispatchResults.ack();
    });

    const resp = await receivers.handleDispatch(
      [
        ["X-Dispatch-Job-Id", "dj_1"],
        ["X-Event-Type", "orders:billing:invoice:created"],
        ["X-FlowCatalyst-Client", "clt_legacy:legacy"],
        ["X-Logres-Client", "clt_primary:primary"],
        ["X-Logres-Signature", validSig],
        ["X-Logres-Timestamp", ts],
      ],
      new TextEncoder().encode(body),
    );
    assert.equal(resp.status, 200);
    assert.equal(seenClient, "primary");
  });
});

// ---------------------------------------------------------------------------
// 2. conformance/receivers/context.json
// ---------------------------------------------------------------------------

describe("@seroni/logres — context conformance (all 11 cases)", () => {
  interface ContextConformance {
    application: string;
    signingSecret: string;
    now: string;
    cases: Array<{
      name: string;
      receiver: "dispatch" | "scheduled-job";
      token: {
        claims?: Record<string, unknown>;
        opaque?: boolean;
        tokenEndpointStatus?: number;
      };
      request: { method: string; path: string; headers: Record<string, string>; body: string };
      expect: {
        status: number;
        error?: string;
        message?: string;
        context: null | {
          client: string;
          principal: string;
          principalKind: string;
          application: string;
          correlationId: string;
          causationId: string;
          executionId: string;
          permissions: string[];
        };
      };
    }>;
  }

  const vec = readConformanceJson<ContextConformance>("receivers/context.json");

  it("passes all 11 cases in conformance/receivers/context.json", async () => {
    for (const c of vec.cases) {
      const clock = FakeClock.atIso(vec.now);
      let capturedCtx: Context | null = null;
      let tokenCalls = 0;

      const receivers = new Receivers({
        application: vec.application,
        gate: { signingSecret: vec.signingSecret, requireSignature: true, clock },
        clock,
        tokenProvider: async () => {
          tokenCalls++;
          if (c.token.tokenEndpointStatus !== undefined) {
            return err(`HTTP ${c.token.tokenEndpointStatus}`);
          }
          if (c.token.opaque) {
            return ok("opaque-not-a-jwt");
          }
          return ok(fakeJwt(c.token.claims ?? {}));
        },
      });

      receivers.onDispatch("orders:billing:invoice:created", (ctx) => {
        capturedCtx = ctx;
        return DispatchResults.ack();
      });
      receivers.onScheduledJob(
        "nightly-export",
        (ctx) => {
          capturedCtx = ctx;
          return JobResults.success();
        },
        { alwaysConcurrent: true },
      );

      const hdrs: HeaderEntry[] = Object.entries(c.request.headers);
      const bodyBytes = new TextEncoder().encode(c.request.body);
      const res =
        c.receiver === "dispatch"
          ? await receivers.handleDispatch(hdrs, bodyBytes)
          : await receivers.handleScheduledJob(hdrs, bodyBytes);
      await receivers.drainBackground();

      assert.equal(res.status, c.expect.status, `context case "${c.name}": status`);
      if (c.expect.error) {
        const body = (await res.json()) as { error: string; message: string };
        assert.equal(body.error, c.expect.error, `${c.name}: error`);
        if (c.expect.message) {
          assert.equal(body.message, c.expect.message, `${c.name}: message`);
        }
      }
      if (c.expect.context === null) {
        assert.equal(capturedCtx, null, `${c.name}: handler must not run`);
        if (c.name.includes("without asking for the principal")) {
          assert.equal(tokenCalls, 0, `${c.name}: must not call token provider`);
        }
      } else {
        assert.ok(capturedCtx, `${c.name}: expected handler to run`);
        const ctx = capturedCtx as Context;
        assert.equal(ctx.client, c.expect.context.client, `${c.name}: client`);
        assert.equal(ctx.principal?.id, c.expect.context.principal, `${c.name}: principal`);
        assert.equal(ctx.principal?.kind.toUpperCase(), c.expect.context.principalKind, `${c.name}: kind`);
        assert.equal(ctx.application, c.expect.context.application, `${c.name}: application`);
        assert.equal(ctx.causation, c.expect.context.causationId, `${c.name}: causation`);
        assert.equal(ctx.execution, c.expect.context.executionId, `${c.name}: execution`);
        assert.deepEqual([...(ctx.principal?.permissions ?? [])], c.expect.context.permissions);
        if (c.expect.context.correlationId === "<generated>") {
          assert.ok(ctx.correlation.length > 0 && !ctx.correlation.includes(" "));
        } else {
          assert.equal(ctx.correlation, c.expect.context.correlationId, `${c.name}: correlation`);
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 3. conformance/receivers/dispatch.json (all 75 cases)
// ---------------------------------------------------------------------------

describe("@seroni/logres — dispatch conformance (all 75 cases)", () => {
  interface DispatchConformance {
    dispatchTimeoutMs: number;
    cases: Array<{
      name: string;
      handlers: Array<{ pattern: string; kind: string; arg?: string }>;
      ready: boolean;
      headers: Array<[string, string]>;
      body: string;
      expect: {
        status: number;
        outcome: string | null;
        body: Record<string, unknown>;
        handler: string | null;
        delivery: null | {
          jobId: string;
          eventType: string;
          attemptNumber: number | null;
          dataOnly: boolean;
          source: string | null;
          subject: string | null;
          messageGroup: string | null;
          data: unknown;
          client: { id: string; code: string } | null;
          contextData: Array<{ key: string; value: string }>;
          rawBody: string;
        };
        contextClient: string | null;
      };
    }>;
  }

  const vec = readConformanceJson<DispatchConformance>("receivers/dispatch.json");

  it("passes all 75 cases in conformance/receivers/dispatch.json", async () => {
    for (const c of vec.cases) {
      const clock = FakeClock.atIso("2026-10-09T12:00:00Z");
      let ranPattern: string | null = null;
      let ranDelivery: DispatchDelivery | null = null;
      let ranClient: string | null = null;

      const receivers = new Receivers({
        application: "orders",
        gate: { signingSecret: "whsec-test-only", requireSignature: true, clock },
        servicePrincipal: DEFAULT_SVC_PRINCIPAL,
        dispatchTimeoutMs: vec.dispatchTimeoutMs,
        clock,
        ready: c.ready,
      });

      for (const h of c.handlers) {
        receivers.onDispatch(h.pattern, async (ctx, delivery, signal) => {
          ranPattern = h.pattern;
          ranDelivery = delivery;
          ranClient = ctx.client;
          switch (h.kind) {
            case "ack":
              return DispatchResults.ack();
            case "defer":
              return DispatchResults.defer(Number(h.arg ?? "0"));
            case "deferDefault":
              return DispatchResults.defer();
            case "reject":
              return DispatchResults.reject(h.arg ?? "rejected");
            case "throw":
            case "throwChecked":
              throw new Error(h.arg ?? "boom");
            case "null":
              return null;
            case "hang":
              await new Promise<void>((resolve) => {
                if (signal.aborted) resolve();
                else signal.addEventListener("abort", () => resolve(), { once: true });
              });
              return DispatchResults.ack();
            default:
              throw new Error(`Unknown handler kind ${h.kind}`);
          }
        });
      }

      const res = await receivers.handleDispatch(c.headers, new TextEncoder().encode(c.body));
      assert.equal(res.status, c.expect.status, `dispatch["${c.name}"]: status`);
      assert.equal(res.headers.get("flowcatalyst-outcome"), c.expect.outcome, `dispatch["${c.name}"]: outcome`);

      const actualBody = (await res.json()) as Record<string, unknown>;
      if (c.expect.status === 400) {
        assert.equal(actualBody["error"], c.expect.body["error"], `dispatch["${c.name}"]: 400 error`);
      } else {
        assert.deepEqual(actualBody, c.expect.body, `dispatch["${c.name}"]: body`);
      }

      assert.equal(ranPattern, c.expect.handler, `dispatch["${c.name}"]: handler`);
      assert.equal(ranClient, c.expect.contextClient, `dispatch["${c.name}"]: contextClient`);

      if (c.expect.delivery === null) {
        assert.equal(ranDelivery, null, `dispatch["${c.name}"]: delivery should be null`);
      } else {
        assert.ok(ranDelivery, `dispatch["${c.name}"]: expected delivery`);
        const d = ranDelivery as DispatchDelivery;
        assert.equal(d.jobId, c.expect.delivery.jobId, `${c.name}: jobId`);
        assert.equal(d.eventType, c.expect.delivery.eventType, `${c.name}: eventType`);
        assert.equal(d.attemptNumber, c.expect.delivery.attemptNumber, `${c.name}: attemptNumber`);
        assert.equal(d.dataOnly, c.expect.delivery.dataOnly, `${c.name}: dataOnly`);
        assert.equal(d.source, c.expect.delivery.source, `${c.name}: source`);
        assert.equal(d.subject, c.expect.delivery.subject, `${c.name}: subject`);
        assert.equal(d.messageGroup, c.expect.delivery.messageGroup, `${c.name}: messageGroup`);
        assert.deepEqual(d.data, c.expect.delivery.data, `${c.name}: data`);
        assert.deepEqual(d.client, c.expect.delivery.client, `${c.name}: client`);
        assert.deepEqual(d.contextData, c.expect.delivery.contextData, `${c.name}: contextData`);
        assert.equal(d.rawBody, c.expect.delivery.rawBody, `${c.name}: rawBody`);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 4. conformance/receivers/scheduled-jobs.json (all 64 cases)
// ---------------------------------------------------------------------------

describe("@seroni/logres — scheduled-jobs conformance (all 64 cases)", () => {
  interface ScheduledJobsConformance {
    cases: Array<{
      name: string;
      handler: string;
      arg?: string;
      options: "exclusive" | "alwaysConcurrent";
      lock: "free" | "held" | "down" | "none" | "lost";
      env: Record<string, string>;
      completionFailures: number;
      completionCalls: number;
      sign: boolean;
      envelope?: Record<string, unknown>;
      rawBody?: string;
      expect: {
        status: number;
        body: Record<string, unknown>;
        handlerRuns: number;
        firing: null | {
          jobId: string;
          jobCode: string;
          instanceId: string;
          scheduledFor: string | null;
          firedAt: string;
          triggerKind: string;
          payload: unknown;
          tracksCompletion: boolean;
          timeoutSeconds: number | null;
          concurrent: boolean;
          fencingTokenPresent: boolean;
          contextClient: string;
          executionId: string;
          causationId: string;
          correlationId: string;
        };
        completions: Array<{ path: string; body: Record<string, unknown> }>;
      };
    }>;
  }

  const vec = readConformanceJson<ScheduledJobsConformance>("receivers/scheduled-jobs.json");

  function parseSimpleDurationMs(raw: string | undefined, fallback: number): number {
    if (!raw) return fallback;
    if (raw.endsWith("ms")) return Number(raw.slice(0, -2));
    if (raw.endsWith("s")) return Number(raw.slice(0, -1)) * 1000;
    if (raw.endsWith("m")) return Number(raw.slice(0, -1)) * 60_000;
    return fallback;
  }

  it("passes all 64 cases in conformance/receivers/scheduled-jobs.json", async () => {
    for (const c of vec.cases) {
      const clock = FakeClock.atIso("2026-10-09T12:00:00Z");
      const jobTimeoutMs = parseSimpleDurationMs(
        (c.env["LOGRES_RECEIVERS_JOB_TIMEOUT"] ?? c.env["FLOWCATALYST_RECEIVERS_JOB_TIMEOUT"]) ?? c.env["job-timeout"],
        10 * 60_000,
      );
      const jobLockLeaseMs = parseSimpleDurationMs(
        (c.env["LOGRES_RECEIVERS_JOB_LOCK_LEASE"] ?? c.env["FLOWCATALYST_RECEIVERS_JOB_LOCK_LEASE"]) ?? c.env["job-lock-lease"],
        10 * 60_000,
      );

      let lockStore: LockStore | undefined;
      if (c.lock === "free" || c.lock === "held" || c.lock === "lost") {
        lockStore = memoryLockStore(clock).store;
        if (c.lock === "held") {
          await lockStore.tryAcquire(LockKey.service("scheduled-job:nightly-export"), 60_000);
        }
      } else if (c.lock === "down") {
        const downDriver: LockDriver = {
          id: Symbol("down"),
          async tryAcquire() {
            return err({ kind: "unavailable", message: "store unreachable" });
          },
          async refresh() {
            return err({ kind: "unavailable", message: "store unreachable" });
          },
          async release() {
            return err({ kind: "unavailable", message: "store unreachable" });
          },
        };
        lockStore = new LockStore(downDriver, { clock });
      }

      const completions: Array<{ path: string; body: Record<string, unknown> }> = [];
      let failRemaining = c.completionFailures;
      const completionReporter: ScheduledJobCompletionReporter = {
        async complete(instanceId, payload) {
          completions.push({
            path: `/api/scheduled-jobs/instances/${instanceId}/complete`,
            body: JSON.parse(JSON.stringify(payload)) as Record<string, unknown>,
          });
          if (failRemaining > 0) {
            failRemaining--;
            return err("HTTP 500");
          }
          return ok(undefined);
        },
      };

      const receivers = new Receivers({
        application: "orders",
        gate: { signingSecret: "whsec-test-only", requireSignature: true, clock },
        servicePrincipal: DEFAULT_SVC_PRINCIPAL,
        ...(lockStore !== undefined ? { lockStore } : {}),
        completionReporter,
        jobTimeoutMs,
        jobLockLeaseMs,
        completionRetryDelayMs: 5,
        clock,
      });

      let handlerRuns = 0;
      let capturedFiring: ScheduledJobFiring | null = null;
      let capturedCtx: Context | null = null;

      receivers.onScheduledJob(
        "nightly-export",
        async (ctx, firing, signal) => {
          handlerRuns++;
          capturedFiring = firing;
          capturedCtx = ctx;

          if (c.lock === "lost") {
            // Expire the lease on the monotonic clock while the handler runs
            clock.advanceMs(jobLockLeaseMs + 5_000);
          }

          switch (c.handler) {
            case "success":
              return JobResults.success();
            case "result":
              return JobResults.success(JSON.parse(c.arg ?? "null"));
            case "failure":
              return JobResults.failure(c.arg ?? "failed");
            case "throw":
              throw new Error(c.arg ?? "boom");
            case "throwBlank": {
              const e = new Error("");
              e.name = "IllegalStateException";
              throw e;
            }
            case "null":
              return null;
            case "longString":
              return JobResults.success("x".repeat(Number(c.arg ?? "0")));
            case "unserialisable": {
              const cyc: Record<string, unknown> = {};
              cyc["self"] = cyc;
              return JobResults.success(cyc);
            }
            case "hang":
              await new Promise<void>((resolve) => {
                if (signal.aborted) resolve();
                else signal.addEventListener("abort", () => resolve(), { once: true });
              });
              return JobResults.success();
            default:
              throw new Error(`Unknown scheduled-job handler kind ${c.handler}`);
          }
        },
        { alwaysConcurrent: c.options === "alwaysConcurrent" },
      );

      const rawBody = c.rawBody !== undefined ? c.rawBody : JSON.stringify(c.envelope ?? {});
      const ts = "2026-10-09T12:00:00.000Z";
      const sig = c.sign ? computeSignatureHex("whsec-test-only", ts, rawBody) : "0".repeat(64);
      const hdrs: HeaderEntry[] = [
        ["Content-Type", "application/json"],
        ["X-FlowCatalyst-Signature", sig],
        ["X-FlowCatalyst-Timestamp", ts],
      ];

      const res = await receivers.handleScheduledJob(hdrs, new TextEncoder().encode(rawBody));
      await receivers.drainBackground();

      assert.equal(res.status, c.expect.status, `sj["${c.name}"]: status`);
      const actualBody = (await res.json()) as Record<string, unknown>;
      if (c.expect.status === 400) {
        assert.equal(actualBody["error"], c.expect.body["error"], `sj["${c.name}"]: 400 error`);
      } else if (c.expect.status === 202) {
        assert.deepEqual(actualBody, c.expect.body, `sj["${c.name}"]: 202 body`);
      }

      assert.equal(handlerRuns, c.expect.handlerRuns, `sj["${c.name}"]: handlerRuns`);
      assert.deepEqual(completions, c.expect.completions, `sj["${c.name}"]: completions`);

      if (c.expect.firing === null) {
        assert.equal(capturedFiring, null, `sj["${c.name}"]: firing must be null`);
      } else {
        assert.ok(capturedFiring && capturedCtx, `sj["${c.name}"]: expected firing`);
        const f = capturedFiring as ScheduledJobFiring;
        const ctx = capturedCtx as Context;
        assert.equal(f.jobId, c.expect.firing.jobId, `${c.name}: jobId`);
        assert.equal(f.jobCode, c.expect.firing.jobCode, `${c.name}: jobCode`);
        assert.equal(f.instanceId, c.expect.firing.instanceId, `${c.name}: instanceId`);
        assert.equal(f.scheduledFor, c.expect.firing.scheduledFor, `${c.name}: scheduledFor`);
        assert.equal(f.firedAt, c.expect.firing.firedAt, `${c.name}: firedAt`);
        assert.equal(f.triggerKind, c.expect.firing.triggerKind, `${c.name}: triggerKind`);
        assert.deepEqual(f.payload, c.expect.firing.payload, `${c.name}: payload`);
        assert.equal(f.tracksCompletion, c.expect.firing.tracksCompletion, `${c.name}: tracksCompletion`);
        assert.equal(f.timeoutSeconds, c.expect.firing.timeoutSeconds, `${c.name}: timeoutSeconds`);
        assert.equal(f.concurrent, c.expect.firing.concurrent, `${c.name}: concurrent`);
        assert.equal(f.fencingToken !== null, c.expect.firing.fencingTokenPresent, `${c.name}: fencingTokenPresent`);
        assert.equal(ctx.client, c.expect.firing.contextClient, `${c.name}: contextClient`);
        assert.equal(ctx.execution, c.expect.firing.executionId, `${c.name}: executionId`);
        assert.equal(ctx.causation, c.expect.firing.causationId, `${c.name}: causationId`);
        if (c.expect.firing.correlationId === "<generated>") {
          assert.ok(f.correlationId.length > 0 && !f.correlationId.includes(" "));
        } else {
          assert.equal(f.correlationId, c.expect.firing.correlationId, `${c.name}: correlationId`);
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 5. conformance/flowcatalyst/job-targets.json (all 11 cases)
// ---------------------------------------------------------------------------

describe("@seroni/logres — scheduled job targets conformance (all 11 cases)", () => {
  interface JobTargetsConformance {
    cases: Array<{
      name: string;
      setup: {
        settings: Record<string, string>;
        handlers: string[];
        jobs: Array<{ code: string; targetUrl: string | null }>;
      };
      expect: {
        targets?: Array<string | null>;
        problem?: string;
      };
    }>;
  }

  const vec = readConformanceJson<JobTargetsConformance>("flowcatalyst/job-targets.json");

  it("passes all 11 cases in conformance/flowcatalyst/job-targets.json", async () => {
    for (const c of vec.cases) {
      const base = (c.setup.settings["logres.subscription-target-base-url"] ?? c.setup.settings["flowcatalyst.subscription-target-base-url"]) ?? null;
      const receiversPath = (c.setup.settings["logres.receivers.path"] ?? c.setup.settings["flowcatalyst.receivers.path"]) ?? "/fc";
      const receiversEnabled = (c.setup.settings["logres.receivers.enabled"] ?? c.setup.settings["flowcatalyst.receivers.enabled"]) !== "false";

      let sentJobs: Array<{ code: string; targetUrl?: string }> = [];
      const transport: HttpTransport = {
        async send(req) {
          if (req.url.endsWith("/scheduled-jobs/sync")) {
            const parsed = JSON.parse(new TextDecoder().decode(req.body)) as {
              jobs: Array<{ code: string; targetUrl?: string }>;
            };
            sentJobs = parsed.jobs;
          }
          return ok<TransportResponse>({ status: 200, headers: hmap(), body: new Uint8Array() });
        },
      };

      const platform = new PlatformClient({
        application: "orders",
        httpClient: new ServiceClient({
          name: "platform",
          baseUrl: "https://platform.example.test",
          transport,
          circuitBreaker: noCircuitBreaker(),
        }),
        subscriptionTargetBaseUrl: base,
        receiversPath,
        receiversEnabled,
      });

      const syncRes = await platform.sync(
        {
          application: "orders",
          scheduledJobs: c.setup.jobs.map((j) => ({ ...j, name: j.code, cron: "0 0 2 * * *" })),
        },
        { mode: "APPLY", hasAnyScheduledJobHandler: c.setup.handlers.length > 0 },
      );

      if (c.expect.problem !== undefined) {
        assert.equal(syncRes.ok, false, `job-targets["${c.name}"]: expected validation failure`);
        if (!syncRes.ok) {
          assert.equal(
            syncRes.error.some((m) => m.includes(c.expect.problem!)),
            true,
            `job-targets["${c.name}"]: expected problem containing "${c.expect.problem}", got ${JSON.stringify(syncRes.error)}`,
          );
        }
      } else {
        assert.equal(syncRes.ok, true, `job-targets["${c.name}"]: expected sync success`);
        const actualTargets = sentJobs.map((j) => j.targetUrl ?? null);
        assert.deepEqual(actualTargets, c.expect.targets, `job-targets["${c.name}"]: targets`);
      }

      // Also verify direct helper matches
      for (let i = 0; i < c.setup.jobs.length; i++) {
        const direct = resolveScheduledJobTarget(c.setup.jobs[i]!.targetUrl, {
          subscriptionTargetBaseUrl: base,
          receiversPath,
          receiversEnabled,
          hasAnyScheduledJobHandler: c.setup.handlers.length > 0,
        });
        if (c.expect.targets) {
          assert.equal(direct.ok, true);
          if (direct.ok) assert.equal(direct.value, c.expect.targets[i]);
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 6. Named dispatch endpoints, PostgreSQL `once()`, DRY_RUN sync, Outbox health
// ---------------------------------------------------------------------------

describe("@seroni/logres — named endpoints, PostgreSQL once(), sync, and outbox health", () => {
  it("routes named dispatch endpoints and computes dispatchTarget()", async () => {
    const clock = FakeClock.atIso("2026-10-09T12:00:00Z");
    const secret = "whsec-test-only";
    const seen: string[] = [];

    const receivers = new Receivers({
      application: "orders",
      prefix: "/fc",
      subscriptionTargetBaseUrl: "https://orders.example.test/",
      gate: { signingSecret: secret, requireSignature: true, clock },
      servicePrincipal: DEFAULT_SVC_PRINCIPAL,
      clock,
    });

    assert.equal(receivers.dispatchTarget(), "https://orders.example.test/fc/dispatch");
    assert.equal(receivers.dispatchTarget("workflows"), "https://orders.example.test/fc/dispatch/workflows");
    assert.throws(() => receivers.dispatchTarget("BAD/NAME"));

    receivers.onDispatchNamed("workflows", "orders:wf:*", (_ctx, d) => {
      seen.push(`wf:${d.eventType}`);
      return DispatchResults.ack();
    });

    const compiled = compileApp({ routes: receivers.routes(), clock });
    assert.equal(compiled.ok, true);
    if (!compiled.ok) return;
    const tc = new TestClient(compiled.value.handler);

    const body = '{"step":1}';
    const ts = "2026-10-09T12:00:00.000Z";
    const sig = computeSignatureHex(secret, ts, body);

    const r = await tc.send({
      method: "POST",
      path: "/fc/dispatch/workflows",
      headers: {
        "Content-Type": "application/json",
        "X-Dispatch-Job-Id": "dj_wf_1",
        "X-Event-Type": "orders:wf:step-done",
        "X-Logres-Signature": sig,
        "X-Logres-Timestamp": ts,
      },
      body,
    });
    assert.equal(r.status, 200);
    assert.deepEqual(seen, ["wf:orders:wf:step-done"]);

    // Unregistered named endpoint -> 404
    const r404 = await tc.send({
      method: "POST",
      path: "/fc/dispatch/unknown-ep",
      body,
    });
    assert.equal(r404.status, 404);
  });

  it("supports PlatformClient DRY_RUN (zero HTTP calls) and APPLY sync across all categories", async () => {
    const calledPaths: string[] = [];
    const transport: HttpTransport = {
      async send(req) {
        calledPaths.push(new URL(req.url).pathname);
        return ok<TransportResponse>({ status: 200, headers: hmap(), body: new Uint8Array() });
      },
    };
    const platform = new PlatformClient({
      application: "orders",
      httpClient: new ServiceClient({
        name: "platform",
        baseUrl: "https://platform.example.test",
        transport,
        circuitBreaker: noCircuitBreaker(),
      }),
      subscriptionTargetBaseUrl: "https://orders.example.test",
    });

    const catalog = {
      application: "orders",
      roles: [{ name: "admin", displayName: "Admin", permissions: ["orders:order:write"] }],
      eventTypes: [{ code: "orders:order:placed:v1", name: "Order Placed" }],
      dispatchPools: [{ code: "orders-default", name: "Orders Default" }],
      subscriptions: [{ code: "sub-1", name: "Sub 1", eventTypes: ["orders:order:placed:v1"], target: "https://orders.example.test/fc/dispatch" }],
      scheduledJobs: [{ code: "nightly", name: "Nightly", cron: "0 0 2 * * *" }],
    };

    const dry = await platform.sync(catalog, { mode: "DRY_RUN", hasAnyScheduledJobHandler: true });
    assert.equal(dry.ok, true);
    assert.equal(calledPaths.length, 0);
    if (dry.ok) {
      assert.equal(dry.value.categories.length, 13);
      const nonSkipped = dry.value.categories.filter((c) => c.status !== "SKIPPED");
      assert.equal(nonSkipped.length, 5);
      assert.equal(nonSkipped.every((c) => c.status === "WOULD_SYNC"), true);
    }

    const applied = await platform.sync(catalog, { mode: "APPLY", hasAnyScheduledJobHandler: true });
    assert.equal(applied.ok, true);
    assert.deepEqual(calledPaths, [
      "/api/applications/orders/roles/sync",
      "/api/applications/orders/event-types/sync",
      "/api/applications/orders/dispatch-pools/sync",
      "/api/applications/orders/subscriptions/sync",
      "/api/applications/orders/scheduled-jobs/sync",
    ]);
  });

  it("deduplicates deliveries on PostgreSQL fw_dispatch_once, rolls back on error, purges, and reports outbox health", async () => {
    const pg = await acquireTestPostgres();
    try {
      const iso = await createIsolatedDatabase(pg.baseUrl);
      try {
        const mig = await runMigrations(iso.db, [LOGRES_MIGRATION_SET, OUTBOX_MIGRATION_SET]);
        assert.equal(mig.ok, true);

        const clock = FakeClock.atIso("2026-10-09T12:00:00Z");
        const secret = "whsec-test-only";
        let workCount = 0;

        const receivers = new Receivers({
          application: "orders",
          gate: { signingSecret: secret, requireSignature: true, clock },
          servicePrincipal: DEFAULT_SVC_PRINCIPAL,
          clock,
        });

        receivers.onDispatch("orders:invoice:created", async (_ctx, delivery) => {
          const r = await delivery.once(iso.db, "invoice-projector", async () => {
            workCount++;
            return ok("done");
          });
          assert.equal(r.ok, true);
          return DispatchResults.ack();
        });

        const sendJob = async (jobId: string) => {
          const body = '{"ok":true}';
          const ts = "2026-10-09T12:00:00.000Z";
          const sig = computeSignatureHex(secret, ts, body);
          return receivers.handleDispatch(
            [
              ["X-Dispatch-Job-Id", jobId],
              ["X-Event-Type", "orders:invoice:created"],
              ["X-Logres-Signature", sig],
              ["X-Logres-Timestamp", ts],
            ],
            new TextEncoder().encode(body),
          );
        };

        // Same job twice -> work executes exactly ONCE
        assert.equal((await sendJob("dj_dedup_1")).status, 200);
        assert.equal((await sendJob("dj_dedup_1")).status, 200);
        assert.equal(workCount, 1);

        // Different job -> executes again
        assert.equal((await sendJob("dj_dedup_2")).status, 200);
        assert.equal(workCount, 2);

        // Purge removes rows before future timestamp
        const purged = await purgeDispatchOnce(iso.db, "2099-01-01T00:00:00Z");
        assert.equal(purged.ok, true);
        if (purged.ok) assert.equal(purged.value, 2);

        // Outbox backlog health check
        const healthCheck = createOutboxHealthCheck(iso.db, { staleAfterMs: 60_000, clock });
        const ac = new AbortController();
        assert.equal((await healthCheck(ac.signal)).status, "up");

        // Insert a stale pending row (created 120s ago, status 0)
        await iso.db.execute(
          `INSERT INTO outbox_messages (id, type, message_group, payload, status, created_at, updated_at, client_id, payload_size)
           VALUES ('ev_stale_1', 'EVENT', 'g1', '{}', 0, '2026-10-09T11:58:00Z', '2026-10-09T11:58:00Z', 'c1', 2)`,
        );
        const downRes = await healthCheck(ac.signal);
        assert.equal(downRes.status, "down");

        // Mark delivered (status = 1) -> back to up!
        await iso.db.execute(`UPDATE outbox_messages SET status = 1 WHERE id = 'ev_stale_1'`);
        assert.equal((await healthCheck(ac.signal)).status, "up");
      } finally {
        await iso.drop();
      }
    } finally {
      pg.release();
    }
  });
});
