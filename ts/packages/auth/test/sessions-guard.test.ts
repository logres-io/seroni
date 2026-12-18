import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { App, formatStartupError, memoryEnvironment, memoryFileSystem, noopLogger, type Boot } from "@seroni/core";
import { AuthModule, generateCookieKey, type AuthBuilt } from "../src/index.ts";
import { testClientUser, testSessionCookie } from "../src/testing/index.ts";
import { TestClient, compileApp, json, route, type Route } from "@seroni/http";
import { pushModule, publicPushRule, buildPushes, type Pushes, type Rule } from "@seroni/push-server";
import { FakeClock } from "@seroni/testing";

// The sessions' cross-origin guard (sessions contract 7.2) over a route that is behind the session cookie:
// the ticket route of the push server, and a form route. Ported from the Go fwui cases
// TestTheTicketRouteIsBehindTheSessionsCrossOriginGuard and TestFormRoutePostsPassTheSessionsGuardOnlyWithProvenance.

const ORIGIN = "https://app.example";
const TICKET_KEY = `test-2026-a:5BgJptHbkz4uIeRqgLz3Ws_38Ovwi1uCpSdyW45yMdc`;
const JSON_TYPE = "application/json";
const FORM_TYPE = "application/x-www-form-urlencoded";

const cookieKey = generateCookieKey("k1");
const COOKIE_KEY = cookieKey.ok ? cookieKey.value : assert.fail(cookieKey.error);

const mustRule = (r: Rule | string): Rule => (typeof r === "string" ? assert.fail(r) : r);

interface Rig {
  readonly auth: AuthBuilt;
  readonly boot: Boot;
  readonly pushes: Pushes;
  readonly http: TestClient;
  /** A signed-in client user's Cookie header. */
  cookie(): Promise<string>;
}

/** A service with sessions (memory) and the push module, mounted behind the session cookie, plus two form routes. */
async function rig(): Promise<Rig> {
  const clock = FakeClock.atIso("2026-12-18T10:00:00Z");
  const app = App.declare({
    name: "orders",
    fs: memoryFileSystem({}),
    env: memoryEnvironment({
      APP_ENV: "test",
      AUTH_ISSUER: "https://idp.example.test",
      AUTH_CLIENT_ID: "orders-web",
      AUTH_PUBLIC_BASE_URL: ORIGIN,
      AUTH_COOKIE_KEYS: COOKIE_KEY,
      PUSH_TICKET_KEY: TICKET_KEY,
    }),
    logger: noopLogger(),
    clock,
  });
  const authDeclared = app.module(AuthModule);
  const pushDeclared = app.module(pushModule([mustRule(publicPushRule("orders:announcements"))]));
  const cfg = await app.configure();
  if (!cfg.ok) return assert.fail(formatStartupError(cfg.error));
  const built = await authDeclared.build(cfg.value.boot, { sessions: "memory", rateLimiter: false });
  if (!built.ok) return assert.fail(formatStartupError(built.error));
  const pushes = buildPushes({ boot: cfg.value.boot, declared: pushDeclared });
  if (!pushes.ok) return assert.fail(formatStartupError(pushes.error));
  const made = (): Response => json(303, {}, { Location: "/orders" });
  const routes: Route[] = [
    ...built.value.routes,
    ...pushes.value.routes({ prefix: "/ui" }),
    route({ method: "POST", path: "/orders", auth: { context: true }, acceptForms: true, handler: made }),
    route({ method: "POST", path: "/plain", auth: { context: true }, handler: made }),
  ];
  const compiled = compileApp({ routes, resolver: built.value.resolver, globalMiddleware: built.value.globalMiddleware, clock });
  if (!compiled.ok) return assert.fail(JSON.stringify(compiled.error));
  return {
    auth: built.value,
    boot: cfg.value.boot,
    pushes: pushes.value,
    http: new TestClient(compiled.value.handler),
    cookie: () => testSessionCookie(cfg.value.boot, built.value, testClientUser("prn_ann", "acme", "orders:clerk")),
  };
}

describe("the sessions' cross-origin guard", () => {
  it("the ticket route is behind the sessions cross-origin guard", async () => {
    const r = await rig();
    const Cookie = await r.cookie();
    const body = JSON.stringify({ topics: ["orders:announcements"] });
    const post = (headers: Record<string, string>): Promise<Response> =>
      r.http.send({ method: "POST", path: "/ui/push/ticket", body, headers: { Cookie, ...headers } });

    const matching = await post({ Origin: ORIGIN, "Content-Type": JSON_TYPE });
    assert.equal(matching.status, 200, "a matching Origin");
    assert.equal(typeof ((await matching.json()) as { ticket?: unknown }).ticket, "string");

    const refused: Record<string, Record<string, string>> = {
      "cross-site": { "Sec-Fetch-Site": "cross-site", "Content-Type": JSON_TYPE },
      "same-site": { "Sec-Fetch-Site": "same-site", "Content-Type": JSON_TYPE },
      "no provenance": { "Content-Type": JSON_TYPE },
      "another Origin": { Origin: "https://evil.example", "Content-Type": JSON_TYPE },
      "the gateway Origin": { Origin: "https://platform.example.com", "Content-Type": JSON_TYPE },
    };
    for (const [name, headers] of Object.entries(refused)) {
      const res = await post(headers);
      const text = await res.text();
      assert.equal(res.status, 403, `${name}: ${text}`);
      assert.ok(text.includes("CROSS_ORIGIN_REQUEST"), `${name}: ${text}`);
      assert.equal(text.includes('"ticket"'), false, `${name} minted a ticket`);
    }

    // a form post (what a cross-site page can send without a preflight) is not JSON
    for (const type of [FORM_TYPE, "text/plain", ""]) {
      const res = await post({ "Sec-Fetch-Site": "same-origin", "Content-Type": type });
      assert.equal(res.status, 415, `content type ${JSON.stringify(type)}`);
    }
  });

  it("form route posts pass the sessions guard only with provenance", async () => {
    const r = await rig();
    const Cookie = await r.cookie();
    const body = new URLSearchParams({ item: "widget" }).toString();
    const post = (path: string, headers: Record<string, string>): Promise<Response> =>
      r.http.send({ method: "POST", path, body, headers: { Cookie, ...headers } });
    const formHeaders = { "Sec-Fetch-Site": "same-origin", "Content-Type": FORM_TYPE };

    const ok = await post("/orders", formHeaders);
    assert.equal(ok.status, 303, await ok.text());
    assert.equal(ok.headers.get("location"), "/orders");

    // matching Origin works as well
    assert.equal((await post("/orders", { Origin: ORIGIN, "Content-Type": FORM_TYPE })).status, 303);

    const refused: Record<string, Record<string, string>> = {
      "cross-site": { "Sec-Fetch-Site": "cross-site", "Content-Type": FORM_TYPE },
      "no headers": { "Content-Type": FORM_TYPE },
      "bad Origin": { Origin: "https://evil.example", "Content-Type": FORM_TYPE },
    };
    for (const [name, headers] of Object.entries(refused)) {
      const res = await post("/orders", headers);
      const text = await res.text();
      assert.equal(res.status, 403, `${name}: ${text}`);
      assert.ok(text.includes("CROSS_ORIGIN_REQUEST"), `${name}: ${text}`);
    }

    assert.equal((await post("/orders", { "Sec-Fetch-Site": "same-origin", "Content-Type": "text/plain" })).status, 415);
    assert.equal((await post("/plain", formHeaders)).status, 415, "a form body on a route without acceptForms");
  });
});
