import assert from "node:assert/strict";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { describe, it } from "node:test";
import { memoryLogger } from "@seroni/core";
import { TestClient, compileApp, json, route } from "@seroni/http";
import { FakeClock } from "@seroni/testing";
import {
  BearerContextResolver,
  CombinedContextResolver,
  CookieNames,
  JwksCache,
  JwtVerifier,
  SessionContextResolver,
  SessionManager,
  Sessions,
  encodeBase64Url,
  memorySessionStore,
  type Jwk,
} from "../src/index.ts";

const ISSUER = "https://idp.example.test";
const RESOURCE = "https://app.example.test/mcp";
const nowSec = 1_760_000_000;
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pub = { ...(rsa.publicKey.export({ format: "jwk" }) as Jwk), kid: "k", alg: "RS256", use: "sig" };

function jwt(aud: string): string {
  const b64 = (o: unknown): string => encodeBase64Url(new TextEncoder().encode(JSON.stringify(o)));
  const h = b64({ alg: "RS256", typ: "JWT", kid: "k" });
  const p = b64({ iss: ISSUER, aud, sub: "usr_1", type: "USER", clients: ["*"], token_use: "api", iat: nowSec - 10, exp: nowSec + 600 });
  const sig = cryptoSign("sha256", Buffer.from(`${h}.${p}`, "ascii"), rsa.privateKey);
  return `${h}.${p}.${encodeBase64Url(new Uint8Array(sig))}`;
}

function rig(issuerAllowedBy: string) {
  const clock = new FakeClock(nowSec * 1000);
  const logs = memoryLogger();
  const manager = new SessionManager(memorySessionStore({ clock }), { clock });
  const bearer = new BearerContextResolver({
    verifier: new JwtVerifier({ issuer: ISSUER, audience: ISSUER, jwks: JwksCache.fromStatic([pub]), clock }),
    logger: logs,
  });
  const session = new SessionContextResolver({
    sessions: new Sessions({ manager, cookies: new CookieNames(true), publicBaseUrl: "https://app.example.test" }),
  });
  const handler = (_req: Request, c: { ctx: { principal?: { id: string } | undefined } }) =>
    json(200, { who: c.ctx.principal?.id });
  const app = compileApp({
    clock,
    resolver: new CombinedContextResolver(bearer, session),
    routes: [
      route({ method: "GET", path: "/mcp", forResource: { resource: RESOURCE, issuerAllowedBy }, handler: handler as never }),
      route({ method: "GET", path: "/api/plain", auth: { context: true }, handler: handler as never }),
    ],
  });
  assert.equal(app.ok, true);
  if (!app.ok) throw new Error("compile");
  return { tc: new TestClient(app.value.handler), manager, logs };
}

describe("forResource routes", () => {
  it("accept a token issued for the resource, and refuse one issued for the platform", async () => {
    const { tc } = rig("");
    const good = await tc.send({ method: "GET", path: "/mcp", headers: { Authorization: `Bearer ${jwt(RESOURCE)}` } });
    assert.equal(good.status, 200);
    const platform = await tc.send({ method: "GET", path: "/mcp", headers: { Authorization: `Bearer ${jwt(ISSUER)}` } });
    assert.equal(platform.status, 401);
    // an ordinary route still takes the platform audience and refuses the resource's
    assert.equal((await tc.send({ method: "GET", path: "/api/plain", headers: { Authorization: `Bearer ${jwt(ISSUER)}` } })).status, 200);
    assert.equal((await tc.send({ method: "GET", path: "/api/plain", headers: { Authorization: `Bearer ${jwt(RESOURCE)}` } })).status, 401);
  });

  it("are never opened by a session cookie, and the transition setting lets the platform audience in with one WARN", async () => {
    const { tc, manager, logs } = rig("mcp.accept-issuer-audience");
    const made = await manager.createSession(
      { id: "usr_1", kind: "USER", clients: ["*"], applications: [], roles: [], scopes: [] },
      nowSec * 1000,
    );
    assert.ok(made.ok);
    const cookie = await tc.send({ method: "GET", path: "/mcp", headers: { Cookie: `__Host-fw_session=${made.value}`, "Sec-Fetch-Site": "same-origin" } });
    assert.equal(cookie.status, 401);

    for (let i = 0; i < 2; i++) {
      const res = await tc.send({ method: "GET", path: "/mcp", headers: { Authorization: `Bearer ${jwt(ISSUER)}` } });
      assert.equal(res.status, 200);
    }
    const warns = logs.records.filter((r) => r.level === "warn" && r.msg.includes("issued for the platform"));
    assert.equal(warns.length, 1);
    const other = await tc.send({ method: "GET", path: "/mcp", headers: { Authorization: `Bearer ${jwt("https://other.example.test")}` } });
    assert.equal(other.status, 401);
  });

  it("a forResource route with a resolver that cannot resolve resources is a start-up problem", () => {
    const app = compileApp({
      resolver: { resolve: async () => ({ ok: false as const, error: { code: "UNAUTHENTICATED" } as never }) },
      routes: [route({ method: "GET", path: "/mcp", forResource: { resource: RESOURCE, issuerAllowedBy: "" }, handler: (() => json(200, {})) as never })],
    });
    assert.equal(app.ok, false);
  });
});
