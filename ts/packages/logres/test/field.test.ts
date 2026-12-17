import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { describe, it } from "node:test";
import {
  BearerContextResolver,
  CombinedContextResolver,
  CookieKeys,
  CookieNames,
  FieldNonces,
  FieldTestDevice,
  FieldTestProvider,
  FieldTokens,
  FieldWorkerContextResolver,
  JwksCache,
  JwtVerifier,
  SessionContextResolver,
  SessionManager,
  Sessions,
  cookieSessionStore,
  dpopFieldMiddleware,
  fieldRequest,
  type FieldTestPrincipal,
  type Jwk,
} from "@seroni/auth";
import { Ids, eventTypeCode, memoryLogger, ok, type Context } from "@seroni/core";
import type { SqlValue, Tx } from "@seroni/db";
import { TestClient, compileApp, json, route } from "@seroni/http";
import { ServiceClient, noCircuitBreaker, noRetry, type TransportResponse } from "@seroni/httpclient";
import { PlatformClient, Receivers } from "@seroni/logres";
import {
  FIELD_DEVICE_REVOKED_EVENT,
  FIELD_SESSION_REVOKED_EVENT,
  FIELD_WORKER_SUSPENDED_EVENT,
  onFieldRevocation,
  pushHolder,
  requireLiveField,
  type FieldRevocation,
} from "@seroni/logres/field";
import { FakeClock } from "@seroni/testing";
import { Events, OutboxWriter } from "@seroni/usecase";

// go/logres/field_test.go

const BASE = "https://app.example.test";
const ISSUER = "https://platform.example.test";
const MAX_AGE = 30_000;

function fieldApp(enabled = true) {
  const clock = FakeClock.atIso("2026-12-17T10:00:00Z");
  const provider = new FieldTestProvider({ clock, audience: "orders" });
  const device = new FieldTestDevice({ clock });
  const verifier = new FieldTokens({
    issuer: provider.issuer,
    appCode: "orders",
    publicBaseUrl: BASE,
    jwks: JwksCache.fromStatic(provider.jwks()),
    nonces: new FieldNonces(CookieKeys.generate("k1")),
    clock,
  });
  const asked: { readonly path: string; readonly token: unknown; readonly authorization: string }[] = [];
  const answer = { status: 200, body: '{"active":true}', down: false };
  const log = memoryLogger(clock);
  const platform = new PlatformClient({
    application: "orders",
    enabled,
    clock,
    httpClient: new ServiceClient({
      name: "platform",
      baseUrl: "https://platform.example.test",
      auth: { kind: "bearer", token: () => "svc-tok" },
      retry: noRetry(),
      circuitBreaker: noCircuitBreaker(),
      transport: {
        async send(req) {
          if (answer.down) return { ok: false, error: { kind: "connect", message: "connection refused" } } as never;
          const body = typeof req.body === "string" ? req.body : new TextDecoder().decode(req.body as Uint8Array);
          asked.push({
            path: `${req.method} ${new URL(req.url).pathname}`,
            token: (JSON.parse(body) as Record<string, unknown>)["token"],
            authorization: new Headers(req.headers as never).get("authorization") ?? "",
          });
          return ok<TransportResponse>({
            status: answer.status,
            headers: new Map([["content-type", ["application/json"]]]),
            body: new TextEncoder().encode(answer.body),
          });
        },
      },
    }),
  });
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...key.publicKey.export({ format: "jwk" }), kid: "p1", alg: "RS256", use: "sig" } as Jwk;
  const sessions = new SessionManager(cookieSessionStore(CookieKeys.generate("k1"), { clock }), { clock });
  const resolver = new CombinedContextResolver(
    new BearerContextResolver({
      verifier: new JwtVerifier({ issuer: ISSUER, audience: ISSUER, jwks: JwksCache.fromStatic([jwk]), clock }),
    }),
    new SessionContextResolver({
      sessions: new Sessions({ manager: sessions, cookies: new CookieNames(true), publicBaseUrl: BASE }),
    }),
    new FieldWorkerContextResolver({ verifier }),
  );
  /** A platform user's access token; `act` is not the platform's to put there, and means nothing. */
  const userToken = (): string => {
    const part = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString("base64url");
    const now = Number(clock.now()) / 1000;
    const claims = { iss: ISSUER, aud: ISSUER, sub: "usr_1", type: "USER", clients: ["acme"], token_use: "api", iat: now, exp: now + 600, act: { sub: "prn_x", typ: "principal" } };
    const head = `${part({ alg: "RS256", kid: "p1", typ: "JWT" })}.${part(claims)}`;
    return `${head}.${sign("sha256", Buffer.from(head), key.privateKey).toString("base64url")}`;
  };
  const seen: Context[] = [];
  const gate = (path: string, maxAgeMs?: number) =>
    route({
      method: "POST",
      path,
      auth: { context: true },
      middleware: [requireLiveField({ platform, logger: log }, maxAgeMs === undefined ? {} : { maxAgeMs })],
      handler: (_req, c) => (seen.push(c.ctx), json(200, { opened: true })),
    });
  const compiled = compileApp({
    clock,
    resolver,
    globalMiddleware: [dpopFieldMiddleware(verifier)],
    routes: [
      gate("/api/gate/always"),
      gate("/api/gate/cached", MAX_AGE),
      route({ method: "POST", path: "/api/open", auth: { context: true }, handler: (_req, c) => (seen.push(c.ctx), json(200, {})) }),
    ],
  });
  assert.ok(compiled.ok, JSON.stringify(compiled));
  const http = new TestClient(compiled.value.handler);
  return {
    clock,
    answer,
    asked,
    log,
    seen,
    async open(path: string, principal: FieldTestPrincipal = {}): Promise<Response> {
      const headers = fieldRequest({ verifier, provider, device, appEnv: "test" }, "POST", path, principal);
      return http.send({ method: "POST", path, headers });
    },
    async user(path: string, by: "bearer" | "session"): Promise<Response> {
      if (by === "bearer") return http.send({ method: "POST", path, headers: { Authorization: `Bearer ${userToken()}` } });
      const made = await sessions.createSession(
        { id: "usr_1", kind: "USER", clients: ["acme"], applications: [], roles: [], scopes: [] },
        Number(clock.now()),
      );
      assert.ok(made.ok);
      return http.send({ method: "POST", path, headers: { Cookie: `__Host-fw_session=${made.value}`, "Sec-Fetch-Site": "same-origin", Origin: BASE } });
    },
  };
}

describe("requireLiveField", () => {
  it("asks the platform, as the application, about the token it was sent", async () => {
    const f = fieldApp();
    f.answer.body = '{"active":true,"sub":"fwu_TEST1","clientId":"clt_TEST","workerCode":"W001"}';
    assert.equal((await f.open("/api/gate/always")).status, 200);
    const [call] = f.asked;
    assert.equal(call?.path, "POST /api/field-tokens/introspect");
    assert.equal(call?.authorization, "Bearer svc-tok");
    assert.equal(String(call?.token).split(".").length, 3);
  });

  it("a token that is not active, or is another worker's, is a 401 with the DPoP challenge", async () => {
    for (const body of ['{"active":false}', "{}", '{"active":true,"sub":"fwu_SOMEONE_ELSE"}']) {
      const f = fieldApp();
      f.answer.body = body;
      const res = await f.open("/api/gate/always");
      assert.equal(res.status, 401, body);
      assert.equal(res.headers.get("www-authenticate"), 'DPoP error="invalid_token"');
      assert.match(await res.text(), /UNAUTHENTICATED/);
      assert.deepEqual(f.seen, []);
    }
  });

  it("fails closed when the platform cannot say", async () => {
    const answers = [[500, "{}"], [503, ""], [403, '{"error":"PERMISSION_REQUIRED"}'], [404, ""], [200, "not json"], [200, '{"active":"yes"}'], [200, "[]"]] as const;
    for (const [status, body] of answers) {
      const f = fieldApp();
      Object.assign(f.answer, { status, body });
      const res = await f.open("/api/gate/always");
      assert.equal(res.status, body === "[]" ? 401 : 503, `${status} ${body}`);
      assert.deepEqual(f.seen, []);
    }
    const down = fieldApp();
    down.answer.down = true;
    const res = await down.open("/api/gate/always");
    assert.equal(res.status, 503);
    assert.match(await res.text(), /UNAVAILABLE/);
    assert.equal(down.log.records.some((r) => r.level === "warn" && /could not be checked online/.test(r.msg)), true);
    assert.equal((await fieldApp(false).open("/api/gate/always")).status, 503, "the module is disabled");
  });

  it("lets only a field worker's request through", async () => {
    const f = fieldApp();
    for (const by of ["bearer", "session"] as const) {
      assert.equal((await f.user("/api/open", by)).status, 200, by);
      assert.equal((await f.user("/api/gate/always", by)).status, 403, by);
    }
    assert.equal(f.asked.length, 0);
    assert.equal(f.seen.length, 2);
  });

  it("remembers an active answer per login family for maxAge, and never an inactive one", async () => {
    const f = fieldApp();
    const open = async (sessionId: string): Promise<number> => (await f.open("/api/gate/cached", { sessionId })).status;
    for (let i = 0; i < 3; i++) assert.equal(await open("fws_1"), 200);
    assert.equal(f.asked.length, 1);
    assert.equal(await open("fws_2"), 200);
    assert.equal(f.asked.length, 2);
    f.clock.advanceMs(MAX_AGE);
    f.answer.body = '{"active":false}';
    assert.equal(await open("fws_1"), 401);
    f.answer.body = '{"active":true}';
    assert.equal(await open("fws_1"), 200);
    const before = f.asked.length;
    await f.open("/api/gate/always");
    await f.open("/api/gate/always");
    assert.equal(f.asked.length, before + 2);
  });
});

describe("who is signed in as a field worker", () => {
  /** The operator in an event's contextData and in an audit row's operationData, written in `ctx`. */
  async function operators(ctx: Context, clock: FakeClock): Promise<readonly unknown[]> {
    const rows: Record<string, any>[] = [];
    const tx = {
      execute: async (_sql: string, params: readonly SqlValue[]) => (rows.push(JSON.parse(String(params[3]))), ok(1)),
    } as unknown as Tx;
    const ids = new Ids(clock);
    const out = new OutboxWriter(ids, clock);
    const now = { epochSeconds: 0n, nanos: 0 };
    const event = new Events(ids, clock).of(ctx, eventTypeCode("orders:gate:visit:opened"), "v1", {});
    assert.ok((await out.writeEvents(tx, ctx, [event], now)).ok);
    assert.ok((await out.writeAudit(tx, ctx, { entityType: "visit", entityId: "v1", operation: "open", source: "orders:gate" }, now)).ok);
    const context = Object.fromEntries((rows[0]!["contextData"] as { key: string; value: string }[]).map((d) => [d.key, d.value]));
    const data = JSON.parse(rows[1]!["operationData"] ?? "{}") as Record<string, unknown>;
    return [rows[1]!["principalId"], context["operatorId"], context["operatorType"], data["operatorId"], data["operatorType"]];
  }

  it("is the operator of the worker's events and audit rows; only a field token can name one", async () => {
    const f = fieldApp();
    const who = async (send: () => Promise<Response>): Promise<readonly unknown[]> => {
      const res = await send();
      assert.equal(res.status, 200, await res.text());
      return operators(f.seen.at(-1)!, f.clock);
    };
    const actor = { id: "prn_admin", type: "principal", name: "Admin" };
    const none = [undefined, undefined, undefined, undefined];
    assert.deepEqual(await who(() => f.open("/api/open", { actor })), ["fwu_TEST1", "prn_admin", "principal", "prn_admin", "principal"]);
    assert.deepEqual(await who(() => f.open("/api/open")), ["fwu_TEST1", ...none]);
    assert.deepEqual(await who(() => f.user("/api/open", "bearer")), ["usr_1", ...none]);
    assert.deepEqual(await who(() => f.user("/api/open", "session")), ["usr_1", ...none]);
  });
});

describe("onFieldRevocation", () => {
  const receivers = () =>
    new Receivers({
      application: "orders",
      gate: { requireSignature: false, clock: FakeClock.atIso("2026-12-17T10:00:00Z") },
      servicePrincipal: { id: "prn_orders", kind: "service", permissions: [] } as never,
    });
  const deliver = async (r: Receivers, eventType: string, data: unknown): Promise<number> => {
    const body = JSON.stringify({ id: "dj_1", type: eventType, attemptNumber: 1, source: "platform:field", data });
    const headers: [string, string][] = [["X-Dispatch-Job-Id", "dj_1"], ["X-Event-Type", eventType]];
    return (await r.handleDispatch(headers, new TextEncoder().encode(body))).status;
  };

  it("gives the handler what the platform says was revoked, and rejects an event that does not say", async () => {
    const r = receivers();
    const seen: FieldRevocation[] = [];
    let fail = false;
    onFieldRevocation(r, (_ctx, e) => {
      if (fail) throw new Error("boom");
      seen.push(e);
    });
    const sent = [
      [FIELD_WORKER_SUSPENDED_EVENT, { workerId: "fwu_1", clientId: "clt_1", workerCode: "W1" }],
      [FIELD_DEVICE_REVOKED_EVENT, { deviceId: "fwd_1", clientId: "clt_1", mode: "SHARED" }],
      [FIELD_SESSION_REVOKED_EVENT, { clientId: "clt_1", reason: "REUSE", count: 2, familyId: "fws_1", workerId: "fwu_1", deviceId: "fwd_1" }],
      [FIELD_SESSION_REVOKED_EVENT, { clientId: "clt_1", reason: "ADMIN", count: 3, workerId: "fwu_1" }],
    ] as const;
    for (const [type, data] of sent) assert.equal(await deliver(r, type, data), 200, type);
    assert.deepEqual(seen, [
      { kind: "worker_suspended", workerId: "fwu_1", clientId: "clt_1" },
      { kind: "device_revoked", deviceId: "fwd_1", clientId: "clt_1" },
      { kind: "session_revoked", sessionId: "fws_1", workerId: "fwu_1", deviceId: "fwd_1", clientId: "clt_1", reason: "REUSE" },
      { kind: "session_revoked", sessionId: "", workerId: "fwu_1", deviceId: "", clientId: "clt_1", reason: "ADMIN" },
    ]);
    assert.deepEqual(seen.map(pushHolder), [
      { principal: "fwu_1" },
      { device: "fwd_1" },
      { session: "fws_1", principal: "fwu_1", device: "fwd_1" },
      { principal: "fwu_1" },
    ]);
    assert.equal(await deliver(r, FIELD_WORKER_SUSPENDED_EVENT, { clientId: "clt_1" }), 422);
    assert.equal(await deliver(r, FIELD_DEVICE_REVOKED_EVENT, {}), 422);
    assert.equal(await deliver(r, FIELD_SESSION_REVOKED_EVENT, { clientId: "clt_1", count: 0 }), 422);
    fail = true;
    assert.equal(await deliver(r, FIELD_WORKER_SUSPENDED_EVENT, { workerId: "fwu_1" }), 503);
    assert.equal(seen.length, 4);
    assert.notEqual(await deliver(r, "platform:iam:field-worker:activated", { workerId: "fwu_1" }), 200);
  });

  it("is registered once", () => {
    const r = receivers();
    onFieldRevocation(r, () => {});
    assert.throws(() => onFieldRevocation(r, () => {}), /Duplicate dispatch handler/);
  });
});
