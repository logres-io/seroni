import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { describe, it } from "node:test";
import {
  App,
  formatStartupError,
  memoryEnvironment,
  memoryLogger,
  memoryFileSystem,
  noopLogger,
  ok,
  type Configured,
} from "@seroni/core";
import { AUTH_MIGRATION_SET, AuthModule, SESSION_PURGE_LOOP, encodeBase64Url, type AuthBuildOptions, type AuthDeclared, type Jwk } from "@seroni/auth";
import { TestClient, compileApp, json, route } from "@seroni/http";
import type { HttpTransport, TransportResponse } from "@seroni/httpclient";
import { MemoryRateLimiter, KeyResolvers, policyFromMs } from "@seroni/ratelimit";
import { runMigrations } from "@seroni/db";
import { FakeClock, acquireTestPostgres, createIsolatedDatabase } from "@seroni/testing";

const ISSUER = "https://idp.example.test";
const KEYS = "k1:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const SECRET = "client-secret-hunter2";

const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pub = { ...(rsa.publicKey.export({ format: "jwk" }) as Jwk), kid: "idp-1", alg: "RS256", use: "sig" };

const b64 = (o: unknown): string => encodeBase64Url(new TextEncoder().encode(JSON.stringify(o)));
function jwt(claims: Record<string, unknown>, key = rsa.privateKey): string {
  const h = b64({ alg: "RS256", typ: "JWT", kid: "idp-1" });
  const p = b64(claims);
  const sig = cryptoSign("sha256", Buffer.from(`${h}.${p}`, "ascii"), key);
  return `${h}.${p}.${encodeBase64Url(new Uint8Array(sig))}`;
}
void createHmac;

const clock = new FakeClock(1_760_000_000_000);
const nowSec = 1_760_000_000;
const access = (extra: Record<string, unknown> = {}, key = rsa.privateKey): string =>
  jwt(
    {
      iss: ISSUER,
      aud: ISSUER,
      sub: "usr_42",
      type: "USER",
      clients: ["acme"],
      roles: ["orders:order:read"],
      token_use: "api",
      iat: nowSec - 10,
      exp: nowSec + 3600,
      ...extra,
    },
    key,
  );

const hm = (e: Record<string, string> = {}): ReadonlyMap<string, readonly string[]> =>
  new Map(Object.entries(e).map(([k, v]) => [k.toLowerCase(), [v]] as const));
const jsonBody = (o: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(o));

interface IdpState {
  tokenAuth: string | undefined;
  nonce: string;
  tokenCalls: number;
}

function idp(state: IdpState): HttpTransport {
  return {
    async send(req) {
      const json_ = { "content-type": "application/json" };
      if (req.url.endsWith("/.well-known/openid-configuration")) {
        return ok<TransportResponse>({
          status: 200,
          headers: hm(json_),
          body: jsonBody({
            issuer: ISSUER,
            authorization_endpoint: `${ISSUER}/oauth/authorize`,
            token_endpoint: `${ISSUER}/oauth/token`,
            jwks_uri: `${ISSUER}/.well-known/jwks.json`,
            end_session_endpoint: `${ISSUER}/oauth/logout`,
          }),
        });
      }
      if (req.url.endsWith("/.well-known/jwks.json")) {
        return ok<TransportResponse>({ status: 200, headers: hm(json_), body: jsonBody({ keys: [pub] }) });
      }
      if (req.url.endsWith("/oauth/token")) {
        state.tokenCalls += 1;
        const h = req.headers as Readonly<Record<string, string>> | ReadonlyMap<string, readonly string[]>;
        state.tokenAuth =
          h instanceof Map
            ? (h.get("authorization") ?? [])[0]
            : Object.entries(h as Record<string, string>).find(([k]) => k.toLowerCase() === "authorization")?.[1];
        const id = jwt({ iss: ISSUER, aud: "my-app", sub: "usr_42", type: "USER", clients: ["acme"], roles: ["orders:order:read"], nonce: state.nonce, iat: nowSec, exp: nowSec + 3600 });
        return ok<TransportResponse>({
          status: 200,
          headers: hm(json_),
          body: jsonBody({ access_token: access(), id_token: id, expires_in: 3600, token_type: "Bearer" }),
        });
      }
      return ok<TransportResponse>({ status: 404, headers: hm(), body: new Uint8Array() });
    },
  };
}

// .env.local holds the cookie keys, which are a secret, and the rest
const GOOD = [
  `AUTH_ISSUER=${ISSUER}`,
  "AUTH_CLIENT_ID=my-app",
  "AUTH_PUBLIC_BASE_URL=https://app.example.test",
  `AUTH_COOKIE_KEYS="${KEYS}"`,
  "",
].join("\n");

async function configure(
  dotenv: string,
  env: Record<string, string> = {},
): Promise<{ ok: true; configured: Configured; auth: AuthDeclared } | { ok: false; text: string; problems: number }> {
  const app = App.declare({
    name: "authtest",
    fs: memoryFileSystem({ ".env.local": dotenv }),
    env: memoryEnvironment({ APP_ENV: "test", ...env }),
    logger: noopLogger(),
    clock,
  });
  const auth = app.module(AuthModule);
  const res = await app.configure();
  if (!res.ok) return { ok: false, text: formatStartupError(res.error), problems: res.error.problems.length };
  return { ok: true, configured: res.value, auth };
}

const opts = (state: IdpState, more: Partial<AuthBuildOptions> = {}): AuthBuildOptions => ({
  sessions: "memory",
  transport: idp(state),
  rateLimiter: false,
  ...more,
});

describe("AuthModule", () => {
  it("builds the verifier, resolver and login routes: a bearer token verified against the JWKS, a bad one refused", async () => {
    const c = await configure(GOOD);
    if (!c.ok) return assert.fail(c.text);
    const st: IdpState = { tokenAuth: undefined, nonce: "", tokenCalls: 0 };
    const built = c.auth.build(c.configured.boot, opts(st));
    assert.equal(built.ok, true, built.ok ? "" : formatStartupError(built.error));
    if (!built.ok) return;
    const app = compileApp({
      routes: [
        ...built.value.routes,
        route({ method: "GET", path: "/secret", auth: { context: true }, handler: (_r, ctx) => json(200, { who: ctx.ctx.principal?.id }) }),
      ],
      resolver: built.value.resolver,
      globalMiddleware: built.value.globalMiddleware,
      clock,
    });
    assert.equal(app.ok, true);
    if (!app.ok) return;
    const tc = new TestClient(app.value.handler);
    const okRes = await tc.send({ method: "GET", path: "/secret", headers: { Authorization: `Bearer ${access()}` } });
    assert.equal(okRes.status, 200);
    assert.deepEqual(await okRes.json(), { who: "usr_42" });
    const forged = await tc.send({ method: "GET", path: "/secret", headers: { Authorization: `Bearer ${access({}, other.privateKey)}` } });
    assert.equal(forged.status, 401);
    const wrongAud = await tc.send({ method: "GET", path: "/secret", headers: { Authorization: `Bearer ${access({ aud: "https://x.test" })}` } });
    assert.equal(wrongAud.status, 401);
    const expired = await tc.send({ method: "GET", path: "/secret", headers: { Authorization: `Bearer ${access({ exp: nowSec - 3600 })}` } });
    assert.equal(expired.status, 401);
    const none = await tc.send({ method: "GET", path: "/secret" });
    assert.equal(none.status, 401);
  });

  it("counts the login limit per TCP peer by default (one WARN on X-Forwarded-For) and per forwarded address when told to", async () => {
    const logger = memoryLogger(clock);
    const app0 = App.declare({
      name: "authtest",
      fs: memoryFileSystem({ ".env.local": GOOD }),
      env: memoryEnvironment({ APP_ENV: "test" }),
      logger,
      clock,
    });
    const authDecl = app0.module(AuthModule);
    const cfg = await app0.configure();
    if (!cfg.ok) return assert.fail(formatStartupError(cfg.error));

    const run = async (more: Partial<AuthBuildOptions>) => {
      const st: IdpState = { tokenAuth: undefined, nonce: "", tokenCalls: 0 };
      const limiter = MemoryRateLimiter.create("auth", policyFromMs(2, 60_000, 2), { clock });
      const built = authDecl.build(cfg.value.boot, opts(st, { rateLimiter: limiter, ...more }));
      if (!built.ok) return assert.fail(formatStartupError(built.error));
      const compiled = compileApp({ routes: built.value.routes, resolver: built.value.resolver, globalMiddleware: built.value.globalMiddleware, clock });
      if (!compiled.ok) return assert.fail("compile");
      const tc = new TestClient(compiled.value.handler);
      return async (forwarded: string): Promise<number> =>
        (await tc.send({ method: "GET", path: "/auth/login", headers: { "X-Forwarded-For": forwarded, "Sec-Fetch-Mode": "navigate" } })).status;
    };

    // Default: the peer is 127.0.0.1 for every call, so the forwarded address changes nothing.
    const byPeer = await run({});
    assert.equal(await byPeer("203.0.113.1"), 302);
    assert.equal(await byPeer("203.0.113.2"), 302);
    assert.equal(await byPeer("203.0.113.3"), 429);
    const warns = logger.records.filter((r) => r.msg.includes("X-Forwarded-For"));
    assert.equal(warns.length, 1, "one WARN for the mistake, not one per request");
    assert.equal(warns[0]?.level, "warn");

    // Behind one trusted proxy: the entry the proxy appended is the address; the caller's own entries are ignored.
    const byForwarded = await run({ rateLimitKey: KeyResolvers.forwardedFor(1) });
    assert.equal(await byForwarded("203.0.113.1"), 302);
    assert.equal(await byForwarded("203.0.113.1"), 302);
    assert.equal(await byForwarded("203.0.113.1"), 429);
    assert.equal(await byForwarded("203.0.113.2"), 302);
    assert.equal(await byForwarded("6.6.6.6, 203.0.113.1"), 429, "a spoofed left entry does not dodge the limit");
    assert.equal(logger.records.filter((r) => r.msg.includes("X-Forwarded-For")).length, 1);
  });

  it("answers 403 CLIENT_NOT_PERMITTED when the client selector names a client the bearer may not act for", async () => {
    const c = await configure(GOOD);
    if (!c.ok) return assert.fail(c.text);
    const st: IdpState = { tokenAuth: undefined, nonce: "", tokenCalls: 0 };
    const built = c.auth.build(c.configured.boot, opts(st));
    if (!built.ok) return assert.fail(formatStartupError(built.error));
    const app = compileApp({
      routes: [
        route({ method: "GET", path: "/secret", auth: { context: true }, handler: (_r, ctx) => json(200, { client: ctx.ctx.client }) }),
      ],
      resolver: built.value.resolver,
      globalMiddleware: built.value.globalMiddleware,
      clock,
    });
    if (!app.ok) return assert.fail("compile");
    const tc = new TestClient(app.value.handler);
    const call = async (token: string, client?: string) =>
      tc.send({ method: "GET", path: "/secret", headers: { Authorization: `Bearer ${token}`, ...(client !== undefined ? { "X-Client-Id": client } : {}) } });

    const plain = access();
    assert.equal(((await (await call(plain, "acme")).json()) as { client: string }).client, "acme");
    const other_ = await call(plain, "initech");
    assert.equal(other_.status, 403);
    assert.equal(((await other_.json()) as { error: string }).error, "CLIENT_NOT_PERMITTED");
    assert.equal(((await (await call(plain, "_platform")).json()) as { client: string }).client, "_platform");
    const malformed = await call(plain, "not a client!");
    assert.equal(malformed.status, 403);
    assert.equal(((await malformed.json()) as { error: string }).error, "CLIENT_NOT_PERMITTED");

    // id:identifier entries match either side; a prefix of the id does not match
    const pair = access({ clients: ["clt_1:acme", "clt_2:globex"] });
    assert.equal((await call(pair, "acme")).status, 200);
    assert.equal((await call(pair, "clt_2")).status, 200);
    assert.equal((await call(pair, "clt")).status, 403);
    assert.equal((await call(pair, "initech")).status, 403);
    const wild = access({ clients: ["*"] });
    assert.equal((await call(wild, "initech")).status, 200);
  });

  it("signs a user in over PKCE with the client secret in a Basic header, then /auth/session answers; the secret never shows", async () => {
    const c2 = await configure(`${GOOD}AUTH_CLIENT_SECRET=${SECRET}\n`);
    if (!c2.ok) return assert.fail(c2.text);
    const st: IdpState = { tokenAuth: undefined, nonce: "", tokenCalls: 0 };
    const built = c2.auth.build(c2.configured.boot, opts(st));
    if (!built.ok) return assert.fail(formatStartupError(built.error));
    const app = compileApp({ routes: built.value.routes, resolver: built.value.resolver, globalMiddleware: built.value.globalMiddleware, clock });
    if (!app.ok) return assert.fail("compile");
    const tc = new TestClient(app.value.handler);
    const login = await tc.send({ method: "GET", path: "/auth/login?returnTo=%2Fhome", headers: { "Sec-Fetch-Mode": "navigate" } });
    assert.equal(login.status, 302);
    const loc = new URL(login.headers.get("location")!);
    assert.equal(loc.origin, ISSUER);
    assert.equal(loc.searchParams.get("client_id"), "my-app");
    assert.equal(loc.searchParams.get("redirect_uri"), "https://app.example.test/auth/callback");
    assert.equal(loc.searchParams.get("scope"), "openid profile email");
    st.nonce = loc.searchParams.get("nonce")!;
    const loginCookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const cb = await tc.send({
      method: "GET",
      path: `/auth/callback?code=c1&state=${encodeURIComponent(loc.searchParams.get("state")!)}`,
      headers: { Cookie: loginCookie, "Sec-Fetch-Mode": "navigate" },
    });
    assert.equal(cb.status, 302);
    assert.equal(cb.headers.get("location"), "/home");
    const expectedBasic = `Basic ${Buffer.from(`my-app:${SECRET}`).toString("base64")}`;
    assert.equal(st.tokenAuth, expectedBasic);
    const session = cb.headers.getSetCookie().find((x) => x.startsWith("__Host-fw_session="))!.split(";")[0]!;
    const me = await tc.send({ method: "GET", path: "/auth/session", headers: { Cookie: session } });
    assert.equal(me.status, 200);
    const body = (await me.json()) as { authenticated: boolean; principal: { id: string } };
    assert.equal(body.authenticated, true);
    assert.equal(body.principal.id, "usr_42");
    assert.equal(JSON.stringify(c2.configured.config.statuses()).includes(SECRET), false);
    assert.equal(JSON.stringify(c2.configured.config.statuses()).includes(KEYS), false);
  });

  it("a public client sends no Authorization header to the token endpoint", async () => {
    const c = await configure(GOOD);
    if (!c.ok) return assert.fail(c.text);
    const st: IdpState = { tokenAuth: "unset", nonce: "", tokenCalls: 0 };
    const built = c.auth.build(c.configured.boot, opts(st));
    if (!built.ok) return assert.fail(formatStartupError(built.error));
    const app = compileApp({ routes: built.value.routes, resolver: built.value.resolver, clock });
    if (!app.ok) return assert.fail("compile");
    const tc = new TestClient(app.value.handler);
    const login = await tc.send({ method: "GET", path: "/auth/login", headers: { "Sec-Fetch-Mode": "navigate" } });
    const loc = new URL(login.headers.get("location")!);
    st.nonce = loc.searchParams.get("nonce")!;
    await tc.send({
      method: "GET",
      path: `/auth/callback?code=c1&state=${encodeURIComponent(loc.searchParams.get("state")!)}`,
      headers: { Cookie: login.headers.get("set-cookie")!.split(";")[0]!, "Sec-Fetch-Mode": "navigate" },
    });
    assert.equal(st.tokenCalls, 1);
    assert.equal(st.tokenAuth, undefined);
  });

  it("a login theme rides on the authorize URL, and the default landing replaces an unusable returnTo", async () => {
    const c = await configure(GOOD);
    if (!c.ok) return assert.fail(c.text);
    const st: IdpState = { tokenAuth: undefined, nonce: "", tokenCalls: 0 };
    const built = c.auth.build(c.configured.boot, { ...opts(st), loginTheme: "acme", defaultLanding: "/orders" });
    if (!built.ok) return assert.fail(formatStartupError(built.error));
    const app = compileApp({ routes: built.value.routes, resolver: built.value.resolver, clock });
    if (!app.ok) return assert.fail("compile");
    const tc = new TestClient(app.value.handler);
    const signIn = async (returnTo: string): Promise<string | null> => {
      const login = await tc.send({ method: "GET", path: `/auth/login${returnTo}`, headers: { "Sec-Fetch-Mode": "navigate" } });
      const loc = new URL(login.headers.get("location")!);
      assert.equal(loc.searchParams.get("client"), "acme");
      st.nonce = loc.searchParams.get("nonce")!;
      const cb = await tc.send({
        method: "GET",
        path: `/auth/callback?code=c1&state=${encodeURIComponent(loc.searchParams.get("state")!)}`,
        headers: { Cookie: login.headers.get("set-cookie")!.split(";")[0]!, "Sec-Fetch-Mode": "navigate" },
      });
      return cb.headers.get("location");
    };
    assert.equal(await signIn(""), "/orders");
    assert.equal(await signIn("?returnTo=https%3A%2F%2Fevil.example%2F"), "/orders");
    assert.equal(await signIn("?returnTo=%2F%2Fevil.example"), "/orders");
    assert.equal(await signIn("?returnTo=%2Fhome"), "/home");

    const plain = c.auth.build(c.configured.boot, opts(st));
    if (!plain.ok) return assert.fail(formatStartupError(plain.error));
    const plainApp = compileApp({ routes: plain.value.routes, resolver: plain.value.resolver, clock });
    if (!plainApp.ok) return assert.fail("compile");
    const login = await new TestClient(plainApp.value.handler).send({ method: "GET", path: "/auth/login", headers: { "Sec-Fetch-Mode": "navigate" } });
    assert.equal(new URL(login.headers.get("location")!).searchParams.has("client"), false);

    const refused = c.auth.build(c.configured.boot, { ...opts(st), loginTheme: "Acme Corp", defaultLanding: "https://evil.example/" });
    assert.equal(refused.ok, false);
    if (!refused.ok) {
      const text = formatStartupError(refused.error);
      assert.match(text, /a login theme is a client identifier: Acme Corp/);
      assert.match(text, /the default landing must be a same-origin path: https:\/\/evil\.example\//);
    }
    for (const theme of ["-acme", "acme-", "a".repeat(65)]) {
      assert.equal(c.auth.build(c.configured.boot, { ...opts(st), loginTheme: theme }).ok, false, theme);
    }
    assert.equal(c.auth.build(c.configured.boot, { ...opts(st), loginTheme: "a".repeat(64) }).ok, true);
  });

  it("a route declared with acceptForms takes a form body from the session cookie after the provenance rules; no other does", async () => {
    const c = await configure(GOOD);
    if (!c.ok) return assert.fail(c.text);
    const st: IdpState = { tokenAuth: undefined, nonce: "", tokenCalls: 0 };
    const built = c.auth.build(c.configured.boot, opts(st));
    if (!built.ok) return assert.fail(formatStartupError(built.error));
    const made = (): Response => json(201, {});
    const app = compileApp({
      routes: [
        ...built.value.routes,
        route({ method: "POST", path: "/ui/things", auth: { context: true }, acceptForms: true, handler: made }),
        route({ method: "POST", path: "/api/things", auth: { context: true }, handler: made }),
      ],
      resolver: built.value.resolver,
      globalMiddleware: built.value.globalMiddleware,
      clock,
    });
    if (!app.ok) return assert.fail("compile");
    const tc = new TestClient(app.value.handler);
    const login = await tc.send({ method: "GET", path: "/auth/login", headers: { "Sec-Fetch-Mode": "navigate" } });
    const loc = new URL(login.headers.get("location")!);
    st.nonce = loc.searchParams.get("nonce")!;
    const cb = await tc.send({
      method: "GET",
      path: `/auth/callback?code=c1&state=${encodeURIComponent(loc.searchParams.get("state")!)}`,
      headers: { Cookie: login.headers.get("set-cookie")!.split(";")[0]!, "Sec-Fetch-Mode": "navigate" },
    });
    const session = cb.headers.getSetCookie().find((x) => x.startsWith("__Host-fw_session="))!.split(";")[0]!;
    const post = async (path: string, type: string, more: Record<string, string>): Promise<{ status: number; error?: string }> => {
      const r = await tc.send({ method: "POST", path, body: "a=b", headers: { Cookie: session, "Content-Type": type, ...more } });
      const text = await r.text();
      return { status: r.status, ...(text.startsWith("{") ? { error: (JSON.parse(text) as { error?: string }).error } : {}) };
    };
    const urlencoded = "application/x-www-form-urlencoded";
    for (const type of [urlencoded, "multipart/form-data; boundary=x"]) {
      assert.equal((await post("/ui/things", type, { "Sec-Fetch-Site": "same-origin" })).status, 201, type);
    }
    assert.equal((await post("/ui/things", urlencoded, { Origin: "https://app.example.test" })).status, 201);
    const crossOrigin: Record<string, string>[] = [{ "Sec-Fetch-Site": "cross-site" }, { Origin: "https://evil.example" }, {}];
    for (const more of crossOrigin) {
      assert.deepEqual(await post("/ui/things", urlencoded, more), { status: 403, error: "CROSS_ORIGIN_REQUEST" }, JSON.stringify(more));
    }
    assert.equal((await post("/ui/things", "text/plain", { "Sec-Fetch-Site": "same-origin" })).status, 415);
    assert.equal((await post("/api/things", urlencoded, { "Sec-Fetch-Site": "same-origin" })).status, 415);
  });

  it("env overrides the file", async () => {
    const c = await configure(GOOD, { AUTH_CLIENT_ID: "from-env" });
    if (!c.ok) return assert.fail(c.text);
    const st: IdpState = { tokenAuth: undefined, nonce: "", tokenCalls: 0 };
    const built = c.auth.build(c.configured.boot, opts(st));
    if (!built.ok) return assert.fail(formatStartupError(built.error));
    const app = compileApp({ routes: built.value.routes, resolver: built.value.resolver, clock });
    if (!app.ok) return assert.fail("compile");
    const login = await new TestClient(app.value.handler).send({ method: "GET", path: "/auth/login", headers: { "Sec-Fetch-Mode": "navigate" } });
    assert.equal(new URL(login.headers.get("location")!).searchParams.get("client_id"), "from-env");
  });

  it("refuses missing required keys, a bad URL, a path in the base URL, a missing cookie key, all at once, and an unknown key", async () => {
    const miss = await configure("AUTH_NOPE=1\n");
    assert.equal(miss.ok, false);
    if (!miss.ok) {
      assert.match(miss.text, /auth\.issuer': missing required setting/);
      assert.match(miss.text, /auth\.client-id': missing required setting/);
      assert.match(miss.text, /auth\.public-base-url': missing required setting/);
      assert.match(miss.text, /module 'auth': \.env\.local: line 1: AUTH_NOPE: unknown setting; the closest declared names are AUTH_/);
    }
    const c = await configure("AUTH_ISSUER=not-a-url\nAUTH_CLIENT_ID=x\nAUTH_PUBLIC_BASE_URL=https://app.example.test/base\n");
    if (!c.ok) return assert.fail(c.text);
    const st: IdpState = { tokenAuth: undefined, nonce: "", tokenCalls: 0 };
    const built = c.auth.build(c.configured.boot, opts(st, { scopes: ["profile", "offline_access"], idleTimeoutMs: 10, absoluteTimeoutMs: 5 }));
    assert.equal(built.ok, false);
    if (!built.ok) {
      const t = formatStartupError(built.error);
      assert.match(t, /auth\.issuer must be an absolute http\(s\) URL/);
      assert.match(t, /auth\.public-base-url': must be an origin/);
      assert.match(t, /idle timeout is longer than the absolute timeout/);
      assert.match(t, /scopes must contain openid/);
      assert.match(t, /offline_access is not supported/);
      assert.match(t, /auth\.cookie-keys': missing/);
      assert.equal(built.error.problems.length, 6);
    }
  });

  it("refuses plain http outside local and test, and a bad cookie key without echoing it", async () => {
    const yaml = GOOD.replace("https://app.example.test", "http://app.example.test").replace(KEYS, "not-a-key-hunter2");
    // outside local and test the files are not read, so the values are in the environment
    const prod = await configure("", {
      APP_ENV: "prod",
      AUTH_ISSUER: ISSUER,
      AUTH_CLIENT_ID: "my-app",
      AUTH_PUBLIC_BASE_URL: "http://app.example.test",
      AUTH_COOKIE_KEYS: "not-a-key-hunter2",
    });
    if (!prod.ok) return assert.fail(prod.text);
    const st: IdpState = { tokenAuth: undefined, nonce: "", tokenCalls: 0 };
    const built = prod.auth.build(prod.configured.boot, opts(st));
    assert.equal(built.ok, false);
    if (!built.ok) {
      const t = formatStartupError(built.error);
      assert.match(t, /plain http/);
      assert.equal(t.includes("hunter2"), false);
    }
    const dev = await configure(yaml);
    if (!dev.ok) return assert.fail(dev.text);
    const b2 = dev.auth.build(dev.configured.boot, opts(st));
    assert.equal(b2.ok, false);
    if (!b2.ok) assert.equal(formatStartupError(b2.error).includes("hunter2"), false);
  });

  it("plain http in local development uses plain cookie names", async () => {
    const yaml = GOOD.replace("https://app.example.test", "http://localhost:3000");
    const c = await configure(yaml);
    if (!c.ok) return assert.fail(c.text);
    const st: IdpState = { tokenAuth: undefined, nonce: "", tokenCalls: 0 };
    const built = c.auth.build(c.configured.boot, opts(st));
    assert.equal(built.ok, true);
    if (built.ok) assert.equal(built.value.secureCookies, false);
  });

  it("the database store registers the auth-session-purge loop, which deletes expired rows in batches and keeps live ones", async () => {
    const pg = await acquireTestPostgres();
    const iso = await createIsolatedDatabase(pg.baseUrl);
    try {
      assert.equal((await runMigrations(iso.db, [AUTH_MIGRATION_SET])).ok, true);
      const c = await configure(GOOD);
      if (!c.ok) return assert.fail(c.text);
      const st: IdpState = { tokenAuth: undefined, nonce: "", tokenCalls: 0 };
      const ins = await iso.db.execute(
        `INSERT INTO fw_session (id_hash, kind, data, expires_at)
         SELECT 'old' || g, 'session', '{}'::jsonb, to_timestamp($1::bigint - 100) FROM generate_series(1, 2500) g
         UNION ALL SELECT 'live' || g, 'session', '{}'::jsonb, to_timestamp($1::bigint + 1000) FROM generate_series(1, 3) g`,
        [String(nowSec)],
      );
      assert.ok(ins.ok, JSON.stringify(ins));
      const built = c.auth.build(c.configured.boot, opts(st, { sessions: { database: iso.db } }));
      if (!built.ok) return assert.fail(formatStartupError(built.error));
      assert.equal(SESSION_PURGE_LOOP, "auth-session-purge");
      c.configured.boot.background.startAll();
      try {
        let left = -1;
        for (let i = 0; i < 100 && left !== 3; i++) {
          await new Promise((r) => setTimeout(r, 50));
          const n = await iso.db.query(`SELECT count(*)::int AS n FROM fw_session`);
          if (n.ok) left = Number(n.value.rows[0]!["n"]);
        }
        assert.equal(left, 3, "the 2500 expired rows went, the 3 live ones stayed");
      } finally {
        await c.configured.boot.background.stopAll(1000);
      }
    } finally {
      await iso.drop();
      pg.release();
    }
  });
});
