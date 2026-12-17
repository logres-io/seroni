import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, describe, it } from "node:test";
import { App, formatStartupError, memoryEnvironment, memoryFileSystem, noopLogger, type Clock } from "@seroni/core";
import { runMigrations } from "@seroni/db";
import { TestClient, compileApp, json, route, type ContextResolver } from "@seroni/http";
import { FakeClock, acquireTestPostgres, acquireTestRedis, createIsolatedDatabase } from "@seroni/testing";
import { createSqlClient } from "@seroni/runtime";
import {
  AUTH_MIGRATION_SET,
  AuthModule,
  CookieKeys,
  cookieSessionStore,
  databaseSessionStore,
  generateCookieKey,
  memorySessionStore,
  redisSessionStore,
  requireSource,
  type AuthBuildOptions,
  type AuthBuilt,
  type SessionStore,
} from "../src/index.ts";
import {
  FieldTestDevice,
  FieldTestProvider,
  TestLoginProvider,
  buildSessionStoreContractCases,
  fieldRequest,
  testClientUser,
  testSessionCookie,
  testUser,
  type LoginProviderFaults,
  type TestLoginProviderOptions,
} from "../src/testing/index.ts";

const BASE = "http://localhost:8081";
const cleanups: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const key = generateCookieKey("k1");
const COOKIE_KEY = key.ok ? key.value : assert.fail(key.error);

interface Rig {
  readonly provider: TestLoginProvider;
  readonly auth: AuthBuilt;
  readonly clock: FakeClock;
  readonly http: TestClient;
  readonly appEnv: string;
  login(): Promise<Response>;
}

async function rig(options: TestLoginProviderOptions = {}, build: Partial<AuthBuildOptions> = {}, appEnv = "test"): Promise<Rig> {
  const clock = FakeClock.atIso("2026-12-17T10:00:00Z");
  const provider = await TestLoginProvider.start({ ...options, clock });
  cleanups.push(() => provider.close());
  provider.client("orders-web", `${BASE}/auth/callback`);
  const app = App.declare({
    name: "kit",
    fs: memoryFileSystem({}),
    env: memoryEnvironment({
      APP_ENV: appEnv,
      AUTH_ISSUER: provider.issuer,
      AUTH_CLIENT_ID: "orders-web",
      AUTH_PUBLIC_BASE_URL: BASE,
      AUTH_COOKIE_KEYS: COOKIE_KEY,
    }),
    logger: noopLogger(),
    clock,
  });
  const declared = app.module(AuthModule);
  const cfg = await app.configure();
  if (!cfg.ok) return assert.fail(formatStartupError(cfg.error));
  const built = await declared.build(cfg.value.boot, { sessions: "memory", rateLimiter: false, ...build });
  if (!built.ok) return assert.fail(formatStartupError(built.error));
  const auth = built.value;
  const guarded = (path: string, ...sources: Parameters<typeof requireSource> extends readonly [unknown, ...infer S] ? S : never) =>
    route({ method: "GET", path, auth: { context: true }, middleware: [requireSource(auth.resolver, ...sources)], handler: (_r, { ctx }) => json(200, { who: ctx.principal?.id }) });
  const compiled = compileApp({
    routes: [
      ...auth.routes,
      guarded("/session-only", "SESSION"),
      guarded("/bearer-only", "BEARER"),
      guarded("/field-only", "FIELD"),
      guarded("/people", "SESSION", "FIELD"),
    ],
    resolver: auth.resolver,
    globalMiddleware: auth.globalMiddleware,
    clock,
  });
  if (!compiled.ok) return assert.fail(JSON.stringify(compiled.error));
  const http = new TestClient(compiled.value.handler);
  return {
    provider,
    auth,
    clock,
    http,
    appEnv: cfg.value.boot.appEnv,
    async login() {
      const started = await http.get("/auth/login?returnTo=/orders");
      assert.equal(started.status, 302);
      const cookie = (started.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      return http.get(await provider.authorize(started.headers.get("location") ?? ""), { Cookie: cookie });
    },
  };
}

const cookieOf = (r: Response): string =>
  r.headers.getSetCookie().map((c) => c.split(";")[0] ?? "").find((c) => c.startsWith("fw_session=")) ?? "";

describe("TestLoginProvider", () => {
  it("signs a person in through the real login, with PKCE and the state cookie", async () => {
    const r = await rig();
    r.provider.signInAs({ sub: "prn_ada", name: null, roles: ["orders:clerk"] });
    const done = await r.login();
    assert.equal(done.status, 302, await done.text());
    assert.equal(done.headers.get("location"), "/orders");
    const me = (await (await r.http.get("/auth/session", { Cookie: cookieOf(done) })).json()) as Record<string, unknown>;
    assert.deepEqual([me["authenticated"], me["principal"], me["roles"]], [true, { id: "prn_ada", kind: "USER", email: "ada@example.test" }, ["orders:clerk"]]);
    assert.equal(r.provider.tokenCalls.length, 1);
    assert.equal(r.provider.tokenCalls[0]?.form["grant_type"], "authorization_code");
    assert.ok(r.provider.keyFetches > 0 && r.provider.discoveryFetches > 0);
  });

  it("every fault it is told to have makes the application refuse the login, and it recovers", async () => {
    const r = await rig();
    const faults: Record<string, LoginProviderFaults> = {
      ...Object.fromEntries(
        (["none", "hs256-with-public-key", "other-key", "tampered-signature", "tampered-payload", "short", "long"] as const).map((signature) => [signature, { signature }]),
      ),
      "another audience": { idTokenClaims: { aud: "other-app" } },
      "no nonce": { idTokenClaims: { nonce: null } },
      "expired": { idTokenClaims: { exp: 1 } },
      "another issuer": { idTokenClaims: { iss: "https://evil.example" } },
      "unknown kid": { idTokenHeader: { kid: "key-9" } },
      "refused at the provider": { authorizeError: "access_denied" },
      "invalid grant": { tokenStatus: 400 },
      "server error": { tokenStatus: 503 },
    };
    for (const [name, fault] of Object.entries(faults)) {
      r.provider.misbehave(fault);
      const done = await r.login();
      assert.ok(done.status >= 400, `${name}: ${done.status}`);
      assert.equal(cookieOf(done), "", name);
    }
    r.provider.misbehave({});
    assert.equal((await r.login()).status, 302);
  });

  it("enforces the redirect URI, the verifier, the client's secret and one use of a code", async () => {
    const { provider } = await rig();
    provider.client("secretive", "https://app.example.test/cb", "hunter2");
    const challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"; // RFC 7636 appendix B
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const start = { client_id: "secretive", redirect_uri: "https://app.example.test/cb", response_type: "code", state: "s", code_challenge: challenge, code_challenge_method: "S256" };
    const authorize = (q: Record<string, string>): Promise<Response> =>
      fetch(`${provider.issuer}/oauth/authorize?${new URLSearchParams({ ...start, ...q })}`, { redirect: "manual" });
    const codeOf = async (): Promise<string> => new URL((await authorize({})).headers.get("location") ?? "").searchParams.get("code") ?? "";
    const exchange = async (form: Record<string, string>, secret = "hunter2"): Promise<readonly [number, string]> => {
      const r = await fetch(`${provider.issuer}/oauth/token`, {
        method: "POST",
        headers: { Authorization: `Basic ${Buffer.from(`secretive:${secret}`).toString("base64")}` },
        body: new URLSearchParams({ grant_type: "authorization_code", redirect_uri: start.redirect_uri, code_verifier: verifier, ...form }),
      });
      return [r.status, ((await r.json()) as { error?: string }).error ?? ""];
    };
    assert.equal((await authorize({ redirect_uri: "https://evil.example/cb" })).status, 400);
    assert.match((await authorize({ code_challenge_method: "plain" })).headers.get("location") ?? "", /error=invalid_request/);
    assert.deepEqual(await exchange({ code: await codeOf() }, "wrong"), [401, "invalid_client"]);
    assert.deepEqual(await exchange({ code: await codeOf(), code_verifier: "x" }), [400, "invalid_grant"]);
    const code = await codeOf();
    assert.deepEqual(await exchange({ code }), [200, ""]);
    assert.deepEqual(await exchange({ code }), [400, "invalid_grant"]);
    const end = (to: string): Promise<Response> =>
      fetch(`${provider.issuer}/auth/oidc/session/end?${new URLSearchParams({ client_id: "secretive", post_logout_redirect_uri: to })}`, { redirect: "manual" });
    assert.equal((await end("https://app.example.test/bye")).headers.get("location"), "https://app.example.test/bye");
    assert.equal((await end("https://evil.example/bye")).status, 200);
    provider.misbehave({ down: true });
    assert.equal((await authorize({})).status, 503);
  });

  it("gives access tokens the application accepts, after a key rotation and with ML-DSA-65 too", async () => {
    const r = await rig({ mldsa: true });
    const ask = async (token: string): Promise<number> => (await r.http.get("/bearer-only", { Authorization: `Bearer ${token}` })).status;
    assert.equal(await ask(r.provider.accessToken()), 200);
    assert.equal(await ask(r.provider.accessToken({ aud: "other" })), 401);
    assert.equal(await ask(r.provider.accessToken({ token_use: null })), 401);
    r.provider.signWith("ML-DSA-65");
    assert.equal(await ask(r.provider.accessToken()), 200);
    r.provider.signWith("RS256");
    r.provider.rotateKey();
    r.clock.advanceMs(16 * 60_000);
    assert.equal(await ask(r.provider.accessToken()), 200);
  });
});

describe("a signed-in test session and requireSource", () => {
  it("makes a real session of the application's own store, and only in a test", async () => {
    const r = await rig();
    const cookie = await testSessionCookie({ appEnv: r.appEnv }, r.auth, testClientUser("prn_bob", "acme", "orders:clerk"));
    assert.match(cookie, /^fw_session=[\w-]{43}$/);
    const me = (await (await r.http.get("/auth/session", { Cookie: cookie })).json()) as Record<string, unknown>;
    assert.deepEqual([me["client"], me["tier"], me["roles"]], ["acme", "CLIENT", ["orders:clerk"]]);
    for (const appEnv of ["production", "local", ""]) {
      await assert.rejects(testSessionCookie({ appEnv }, r.auth, testUser("prn_bob")), /only when APP_ENV is 'test'/);
    }
  });

  it("opens a route only to the kinds of sign-in it names", async () => {
    const r = await rig({}, {});
    const session = { Cookie: await testSessionCookie({ appEnv: r.appEnv }, r.auth, testUser("prn_ada")) };
    const bearer = { Authorization: `Bearer ${r.provider.accessToken()}` };
    const status = async (path: string, headers: Readonly<Record<string, string>>): Promise<number> => (await r.http.get(path, headers)).status;
    const table = async (headers: Readonly<Record<string, string>>): Promise<readonly number[]> => [
      await status("/session-only", headers),
      await status("/bearer-only", headers),
      await status("/people", headers),
    ];
    assert.deepEqual(await table(session), [200, 403, 200]);
    assert.deepEqual(await table(bearer), [403, 200, 403]);
    // the cookie of a request with an access token is not looked at, so it opens no session route
    assert.deepEqual(await table({ ...session, ...bearer }), [403, 200, 403]);
    assert.equal(await status("/session-only", {}), 401);
    const refused = await r.http.get("/session-only", bearer);
    assert.deepEqual(await refused.json(), { error: "FORBIDDEN", message: "this route does not accept this kind of sign-in" });
  });

  it("knows a field worker from another bearer", async () => {
    const r = await rig({}, { fieldWorkers: { application: "orders" } });
    const signer = new FieldTestProvider({ issuer: r.provider.issuer, clock: r.clock, audience: "orders" });
    r.provider.misbehave({ extraKeys: signer.jwks() });
    const verifier = r.auth.fieldTokens ?? assert.fail("no field verifier");
    const device = new FieldTestDevice({ clock: r.clock });
    const ask = async (path: string): Promise<Response> =>
      r.http.get(path, fieldRequest({ provider: signer, verifier, device, appEnv: r.appEnv }, "GET", path, { clientId: "clt_1", clientIdentifier: "acme" }));
    const statuses: number[] = [];
    for (const path of ["/field-only", "/people", "/bearer-only", "/session-only"]) statuses.push((await ask(path)).status);
    assert.deepEqual(statuses, [200, 200, 403, 403]);
  });

  it("takes every request of an application without access tokens for a session, and refuses a resolver it cannot read", async () => {
    const r = await rig({}, { bearer: false });
    const cookie = await testSessionCookie({ appEnv: r.appEnv }, r.auth, testUser("prn_ada"));
    assert.equal((await r.http.get("/bearer-only", { Cookie: cookie, Authorization: "Bearer x" })).status, 403);
    assert.equal((await r.http.get("/session-only", { Cookie: cookie, Authorization: "Bearer x" })).status, 200);
    assert.throws(() => requireSource({} as ContextResolver, "SESSION"), /the auth module's resolver/);
  });
});

describe("generateCookieKey", () => {
  it("gives a setting CookieKeys reads, a new one each time, and refuses a malformed kid", () => {
    const [a, b] = [generateCookieKey("2026-12"), generateCookieKey("2026-12")];
    assert.ok(a.ok && b.ok && a.value !== b.value);
    assert.ok(CookieKeys.parse(a.value).ok);
    for (const bad of ["", "a b", "a:b", "k".repeat(17)]) assert.equal(generateCookieKey(bad).ok, false, bad);
  });

  it("takes a key id of at most 16 characters, as the contract and Go (sessions-and-login.md)", () => {
    const sixteen = generateCookieKey("k".repeat(16));
    assert.ok(sixteen.ok && CookieKeys.parse(sixteen.value).ok);
    const seventeen = `${"k".repeat(17)}:${"A".repeat(43)}`;
    assert.equal(CookieKeys.parse(seventeen).ok, false);
    assert.throws(() => new CookieKeys([{ kid: "k".repeat(17), key: new Uint8Array(32) }]));
  });
});

describe("the session store contract", () => {
  const memory = { name: "memory", create: async (clock: Clock) => memorySessionStore({ clock }) };
  const database = {
    name: "database",
    async create(clock: Clock): Promise<SessionStore> {
      const pg = await acquireTestPostgres();
      cleanups.push(() => pg.release());
      const iso = await createIsolatedDatabase(pg.baseUrl, createSqlClient);
      cleanups.push(() => iso.drop());
      assert.ok((await runMigrations(iso.db, [AUTH_MIGRATION_SET])).ok);
      return databaseSessionStore(iso.db, { clock });
    },
  };
  const redis = {
    name: "redis",
    async create(clock: Clock): Promise<SessionStore> {
      const handle = await acquireTestRedis();
      const client = await handle.connect();
      cleanups.push(async () => {
        await client.close();
        handle.release();
      });
      return redisSessionStore(client, { clock, keyPrefix: `fw:test:${randomUUID()}:` });
    },
  };
  for (const harness of [memory, database, redis]) {
    for (const c of buildSessionStoreContractCases(harness)) it(c.name, () => c.run());
  }

  it("reports every way a store breaks it", async () => {
    const broken: Record<string, (s: SessionStore, clock: Clock) => Partial<SessionStore>> = {
      "keeps a taken record": (s) => ({ take: (k, h) => s.read(k, h) }),
      "does not revoke": () => ({ delete: async () => ({ ok: true, value: undefined }) }),
      "brings a deleted record back": (s) => {
        const gone = new Map<string, string>();
        return {
          update: async (k, h, j, e) => (gone.set(h, j), s.update(k, h, j, e)),
          read: async (k, h) => {
            const r = await s.read(k, h);
            return r.ok && r.value === null && gone.has(h) ? { ok: true, value: gone.get(h) ?? null } : r;
          },
        };
      },
      "ignores the new expiry": (s, clock) => ({ update: (k, h, j) => s.update(k, h, j, Number(clock.now()) + 60_000) }),
      "does not look at the kind": (s) => ({ read: (_k, h) => s.read("session", h) }),
      "fails on a malformed handle": (s) => ({ read: async (k, h) => (h.length === 43 ? s.read(k, h) : { ok: false, error: "bad handle" }) }),
      "outlives its expiry": (s) => ({ create: (k, j, e) => s.create(k, j, e + 1) }),
      "gives one handle to all": (s) => {
        let one: ReturnType<SessionStore["create"]> | undefined;
        return { create: (k, j, e) => (one ??= s.create(k, j, e)) };
      },
    };
    for (const [name, breakIt] of Object.entries(broken)) {
      const cases = buildSessionStoreContractCases({
        name,
        create: async (clock) => {
          const s = memorySessionStore({ clock });
          return { ...s, ...breakIt(s, clock) };
        },
      });
      const failed: string[] = [];
      for (const c of cases) await c.run().catch((e: unknown) => void failed.push(`${c.name}: ${String(e)}`));
      assert.ok(failed.length > 0, `${name}: no case found it`);
    }
    const keys = CookieKeys.parse(COOKIE_KEY);
    assert.ok(keys.ok);
    const sealed = buildSessionStoreContractCases({ name: "cookie", create: async (clock) => cookieSessionStore(keys.value, { clock }) });
    const revoking = sealed.find((c) => c.name.includes("delete revokes"));
    await assert.rejects(revoking?.run() ?? Promise.resolve(), /delete must revoke/);
  });
});
