import assert from "node:assert/strict";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { describe, it } from "node:test";
import type { Logger } from "@seroni/core";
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
  type AuthPrincipal,
  type Jwk,
} from "../src/index.ts";

const ISSUER = "https://idp.example.test";
const BASE = "https://app.example.test";
const nowSec = 1_760_000_000;
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pub = { ...(rsa.publicKey.export({ format: "jwk" }) as Jwk), kid: "k", alg: "RS256", use: "sig" };

function jwt(claims: Record<string, unknown>): string {
  const b64 = (o: unknown): string => encodeBase64Url(new TextEncoder().encode(JSON.stringify(o)));
  const h = b64({ alg: "RS256", typ: "JWT", kid: "k" });
  const p = b64(claims);
  const sig = cryptoSign("sha256", Buffer.from(`${h}.${p}`, "ascii"), rsa.privateKey);
  return `${h}.${p}.${encodeBase64Url(new Uint8Array(sig))}`;
}

const token = (tier: string | undefined): string =>
  jwt({
    iss: ISSUER,
    aud: ISSUER,
    sub: "usr_1",
    type: "USER",
    clients: ["*"],
    token_use: "api",
    iat: nowSec - 10,
    exp: nowSec + 600,
    ...(tier !== undefined ? { tier } : {}),
  });

describe("tier reaches the Context (operators-only gates)", () => {
  it("an ANCHOR session and an ANCHOR bearer pass; CLIENT, no tier and an unknown tier get 403", async () => {
    const clock = new FakeClock(nowSec * 1000);
    const manager = new SessionManager(memorySessionStore({ clock }), { clock });
    const sessions = new Sessions({ manager, cookies: new CookieNames(true), publicBaseUrl: BASE });
    const resolver = new CombinedContextResolver(
      new BearerContextResolver({
        verifier: new JwtVerifier({ issuer: ISSUER, audience: ISSUER, jwks: JwksCache.fromStatic([pub]), clock }),
      }),
      new SessionContextResolver({ sessions }),
    );
    const app = compileApp({
      clock,
      resolver,
      routes: [
        route({
          method: "GET",
          path: "/api/operators",
          auth: { context: true, operatorsOnly: true },
          handler: async (_req, c) => json(200, { ok: true, who: c.ctx.principal?.id }),
        }),
      ],
    });
    assert.equal(app.ok, true);
    if (!app.ok) return;
    const tc = new TestClient(app.value.handler);

    const principal = (tier: string | undefined): AuthPrincipal => ({
      id: "usr_1",
      kind: "USER",
      ...(tier !== undefined ? { tier } : {}),
      clients: ["*"],
      applications: [],
      roles: [],
      scopes: [],
    });
    for (const [tier, status] of [
      ["ANCHOR", 200],
      ["CLIENT", 403],
      ["PARTNER", 403],
      [undefined, 403],
      ["anchor", 403],
      ["SUPER", 403],
    ] as const) {
      const bearer = await tc.send({ method: "GET", path: "/api/operators", headers: { Authorization: `Bearer ${token(tier)}` } });
      assert.equal(bearer.status, status, `bearer tier ${String(tier)}`);

      const made = await manager.createSession(principal(tier), nowSec * 1000);
      assert.ok(made.ok);
      const session = await tc.send({
        method: "GET",
        path: "/api/operators",
        headers: { Cookie: `__Host-fw_session=${made.value}` },
      });
      assert.equal(session.status, status, `session tier ${String(tier)}`);
    }
  });
});

// A token requested without scopes carries roles alone. When they are mapped to nothing the log says
// why the caller is refused, once for each principal.
describe("roles that give no permissions", () => {
  it("are explained once for each principal", async () => {
    const clock = new FakeClock(nowSec * 1000);
    const warnings: unknown[] = [];
    const note = (): void => {};
    const logger = { debug: note, info: note, error: note, warn: (_m: string, f?: unknown) => void warnings.push(f) };
    const resolver = new BearerContextResolver({
      verifier: new JwtVerifier({ issuer: ISSUER, audience: ISSUER, jwks: JwksCache.fromStatic([pub]), clock }),
      logger: logger as unknown as Logger,
    });
    const app = compileApp({
      clock,
      resolver,
      routes: [route({ method: "GET", path: "/api/me", auth: { context: true }, handler: async () => json(200, {}) })],
    });
    assert.ok(app.ok);
    const tc = new TestClient(app.value.handler);
    for (const [sub, scope, roles] of [
      ["prn_ROLES", "", ["other:clerk"]],
      ["prn_ROLES", "", ["other:clerk"]],
      ["prn_SECOND", "", ["other:clerk"]],
      ["prn_SCOPED", "orders:order:read", ["other:clerk"]],
      ["prn_NEITHER", "", []],
    ] as const) {
      const claims = { iss: ISSUER, aud: ISSUER, sub, type: "SERVICE", clients: ["*"], token_use: "api", iat: nowSec - 10, exp: nowSec + 600 };
      const Authorization = `Bearer ${jwt({ ...claims, scope, roles })}`;
      assert.equal((await tc.send({ method: "GET", path: "/api/me", headers: { Authorization } })).status, 200);
    }
    assert.deepEqual(warnings, [
      { token_principal: "prn_ROLES", token_roles: ["other:clerk"] },
      { token_principal: "prn_SECOND", token_roles: ["other:clerk"] },
    ]);
  });
});
