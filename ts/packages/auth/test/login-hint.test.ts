import assert from "node:assert/strict";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { describe, it } from "node:test";
import { ok } from "@seroni/core";
import { TestClient, compileApp } from "@seroni/http";
import { ServiceClient, noCircuitBreaker, type HttpTransport, type TransportResponse } from "@seroni/httpclient";
import { FakeClock } from "@seroni/testing";
import {
  CookieNames,
  OidcClient,
  SessionManager,
  Sessions,
  authRoutes,
  bindSessionApi,
  encodeBase64Url,
  memorySessionStore,
  sessionCookieMiddleware,
  JwksCache,
  type Jwk,
} from "../src/index.ts";
import { decodeLoginHint, encodeLoginHint, sanitizeLoginHint, sanitizePrompt } from "../src/login-hint.ts";

// The remembered login hint (Go 1ff9dd7c, TestLoginHintRememberedAcrossExpiryAndClearedOnLogout; Java LoginFlowTest;
// Rust routes.rs): after sign-in the email stays in a 30-day cookie, a later /auth/login sends it as login_hint,
// prompt=select_account leaves it out, logout clears it.

const b64uJson = (v: unknown): string => encodeBase64Url(new TextEncoder().encode(JSON.stringify(v)));
const hmap = (entries: Record<string, string> = {}): ReadonlyMap<string, readonly string[]> =>
  new Map(Object.entries(entries).map(([k, v]) => [k.toLowerCase(), [v]]));
const json = (v: unknown): TransportResponse => ({
  status: 200,
  headers: hmap({ "content-type": "application/json" }),
  body: new TextEncoder().encode(JSON.stringify(v)),
});

/** A browser's cookie jar over the test client: keeps what Set-Cookie sets, drops what it clears. */
class Browser {
  readonly jar = new Map<string, string>();
  readonly tc: TestClient;
  constructor(tc: TestClient) {
    this.tc = tc;
  }
  async send(method: "GET" | "POST", path: string, headers: Record<string, string> = {}): Promise<Response> {
    const cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await this.tc.send({ method, path, headers: { ...(cookie !== "" ? { Cookie: cookie } : {}), ...headers } });
    for (const c of res.headers.getSetCookie()) {
      const [pair = ""] = c.split(";");
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      if (/Max-Age=0(;|$)/.test(c) || value === "") this.jar.delete(name);
      else this.jar.set(name, value);
    }
    return res;
  }
}

function rig(email: string) {
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pubJwk = { ...(rsa.publicKey.export({ format: "jwk" }) as Jwk), kid: "idp-1", alg: "RS256", use: "sig" };
  const clock = new FakeClock(1_760_000_000_000);
  let nonce = "";
  const sign = (payload: Record<string, unknown>): string => {
    const h = b64uJson({ alg: "RS256", typ: "JWT", kid: "idp-1" });
    const p = b64uJson(payload);
    return `${h}.${p}.${encodeBase64Url(new Uint8Array(cryptoSign("sha256", Buffer.from(`${h}.${p}`, "ascii"), rsa.privateKey)))}`;
  };
  const transport: HttpTransport = {
    async send(req) {
      if (req.url.endsWith("/.well-known/openid-configuration")) {
        return ok(json({
          issuer: "https://idp.example.test",
          authorization_endpoint: "https://idp.example.test/oauth/authorize",
          token_endpoint: "https://idp.example.test/oauth/token",
          jwks_uri: "https://idp.example.test/.well-known/jwks.json",
        }));
      }
      if (req.url.endsWith("/.well-known/jwks.json")) return ok(json({ keys: [pubJwk] }));
      if (req.url.endsWith("/oauth/token")) {
        const now = Math.floor(clock.now() / 1000);
        const idToken = sign({
          iss: "https://idp.example.test", aud: "my-app", sub: "usr_42", type: "USER", email,
          client_id: "clt_acme", clients: ["clt_acme:acme"], roles: [], nonce, iat: now, exp: now + 3600,
        });
        return ok(json({ access_token: "a", id_token: idToken, expires_in: 3600, token_type: "Bearer" }));
      }
      return ok<TransportResponse>({ status: 404, headers: hmap(), body: new Uint8Array() });
    },
  };
  const oidc = new OidcClient({
    issuer: "https://idp.example.test",
    clientId: "my-app",
    redirectUri: "https://app.example.test/auth/callback",
    httpClient: new ServiceClient({ name: "oidc", baseUrl: "https://idp.example.test", transport, circuitBreaker: noCircuitBreaker() }),
    clock,
  });
  const manager = new SessionManager(memorySessionStore({ clock }), { clock });
  const cookies = new CookieNames(true);
  const sessions = new Sessions({ manager, cookies, publicBaseUrl: "https://app.example.test" });
  const routes = [
    ...authRoutes({ oidc, manager, cookies, jwks: JwksCache.fromStatic([pubJwk]), clock }),
    ...bindSessionApi({ sessions, endSessionUrl: async () => null }).map((o) => o.route),
  ];
  const compiled = compileApp({ routes, clock, globalMiddleware: [sessionCookieMiddleware()] });
  assert.ok(compiled.ok);
  const browser = new Browser(new TestClient(compiled.value.handler));

  const authorize = async (path: string): Promise<URLSearchParams> => {
    const res = await browser.send("GET", path, { "Sec-Fetch-Mode": "navigate" });
    assert.equal(res.status, 302);
    const to = new URL(res.headers.get("location") ?? "");
    nonce = to.searchParams.get("nonce") ?? "";
    return to.searchParams;
  };
  const signIn = async (returnTo: string): Promise<Response> => {
    const q = await authorize(`/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
    return browser.send("GET", `/auth/callback?code=c&state=${encodeURIComponent(q.get("state") ?? "")}`, { "Sec-Fetch-Mode": "navigate" });
  };
  return { browser, authorize, signIn };
}

describe("the remembered login hint", () => {
  it("is set at sign-in, sent after the session expires, left out to switch account, cleared at logout", async () => {
    const r = rig("Ada@Example.test");
    const cb = await r.signIn("/orders?tab=open");
    assert.equal(cb.status, 302);
    assert.equal(cb.headers.get("location"), "/orders?tab=open");
    const set = cb.headers.getSetCookie().find((c) => c.startsWith("__Host-fw_login_hint="));
    // Go cookies.set: the value is the lower-cased email in base64url, 30 days
    assert.equal(set, `__Host-fw_login_hint=${encodeLoginHint("ada@example.test")}; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax; Secure`);

    // the session expires: its cookie is gone, the hint stays
    r.browser.jar.delete("__Host-fw_session");
    const again = await r.authorize("/auth/login?returnTo=%2Forders%3Ftab%3Dopen");
    assert.equal(again.get("login_hint"), "ada@example.test");
    assert.equal(again.get("prompt"), null, "a normal expiry sends no prompt");

    // switching account forwards the prompt and leaves the remembered hint out
    const sw = await r.authorize("/auth/login?prompt=select_account&returnTo=%2Forders");
    assert.equal(sw.get("prompt"), "select_account");
    assert.equal(sw.get("login_hint"), null);

    // a hint the caller gives wins, sanitised; a bad one falls back to the remembered hint
    assert.equal((await r.authorize("/auth/login?login_hint=%20Grace%40Example.test%20")).get("login_hint"), "grace@example.test");
    assert.equal((await r.authorize("/auth/login?login_hint=not-an-email")).get("login_hint"), "ada@example.test");
    assert.equal((await r.authorize("/auth/login?prompt=consent")).get("prompt"), null, "only select_account and login are forwarded");

    // sign in again, then log out: the hint is cleared
    await r.signIn("/");
    const out = await r.browser.send("POST", "/auth/logout", { "Sec-Fetch-Site": "same-origin" });
    assert.equal(out.status, 200);
    assert.ok(out.headers.getSetCookie().some((c) => c.startsWith("__Host-fw_login_hint=; Path=/; Max-Age=0")));
    assert.equal(r.browser.jar.has("__Host-fw_login_hint"), false);
    assert.equal((await r.authorize("/auth/login")).get("login_hint"), null);
  });

  it("is not set when the ID token has no usable email", async () => {
    const r = rig("no-at-sign");
    const cb = await r.signIn("/");
    assert.equal(cb.status, 302);
    assert.equal(cb.headers.getSetCookie().some((c) => c.includes("fw_login_hint")), false);
  });
});

describe("sanitizing and decoding the hint (Go sanitizeLoginHint, Rust sanitize_login_hint)", () => {
  it("keeps one email-shaped value, lower-cased", () => {
    for (const [raw, want] of [
      ["  Ada@Example.TEST\t", "ada@example.test"],
      ["", ""],
      ["@example.test", ""],
      ["ada@", ""],
      ["a@b@c", ""],
      ["a b@c", ""],
      ["a\u007f@c", ""],
      [`${"a".repeat(317)}@b.c`, ""], // 321 bytes
      [`${"a".repeat(316)}@b.c`, `${"a".repeat(316)}@b.c`], // 320 bytes
      [`${"\u00e9".repeat(159)}@b.c`, ""], // 159 characters, 322 bytes: the limit is in bytes
    ] as const) {
      assert.equal(sanitizeLoginHint(raw), want, JSON.stringify(raw));
    }
    // Go's TrimSpace and Rust's trim keep U+FEFF (not White_Space), so it stays part of the value, as there
    assert.equal(sanitizeLoginHint("\ufeffa@b"), "\ufeffa@b");
  });

  it("forwards only the two interactive prompts", () => {
    assert.equal(sanitizePrompt(" select_account "), "select_account");
    assert.equal(sanitizePrompt("login"), "login");
    for (const p of [undefined, "", "consent", "none", "LOGIN"]) assert.equal(sanitizePrompt(p), undefined);
  });

  it("reads back only what it wrote", () => {
    assert.equal(decodeLoginHint(encodeLoginHint("ada@example.test")), "ada@example.test");
    assert.equal(decodeLoginHint(Buffer.from("ada@example.test").toString("base64")), "", "padded, as Go's RawURLEncoding refuses");
    for (const bad of ["", "!!!", "YQ=", "A", "x".repeat(513), Buffer.from("not-an-email").toString("base64url"), Buffer.from([0xff, 0x40, 0x61]).toString("base64url")]) {
      assert.equal(decodeLoginHint(bad), "", JSON.stringify(bad));
    }
  });
});
