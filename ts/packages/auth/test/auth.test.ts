import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, sign as cryptoSign, createHmac } from "node:crypto";
import {
  ClientId,
  CorrelationId,
  parseRfc3339,
  ok,
  err,
  type Result,
} from "@seroni/core";
import { compileApp, route, json, TestClient } from "@seroni/http";
import { ServiceClient, noCircuitBreaker, type HttpTransport, type TransportResponse } from "@seroni/httpclient";
import { MemoryRateLimiter, policyFromMs } from "@seroni/ratelimit";
import {
  FakeClock,
  readConformanceJson,
  acquireTestPostgres,
  createIsolatedDatabase,
  acquireTestRedis,
} from "@seroni/testing";
import { runMigrations } from "@seroni/db";
import {
  AUTH_MIGRATION_SET,
  CookieKeys,
  FieldNonces,
  JwksCache,
  JwtVerifier,
  defaultLogresClaimsMapper,
  oidcClaimsMapper,
  decodeBase64UrlCanonical,
  encodeBase64Url,
  CookieNames,
  SessionManager,
  Sessions,
  bindSessionApi,
  memorySessionStore,
  sessionCookieMiddleware,
  OidcClient,
  BearerContextResolver,
  SessionContextResolver,
  CombinedContextResolver,
  authRoutes,
  isBrowserNavigation,
  type Jwk,
  sessionOfRequest,
} from "../src/index.ts";

// ---------------------------------------------------------------------------
// Helpers for forging negative test tokens
// ---------------------------------------------------------------------------

function b64uJson(obj: unknown): string {
  return encodeBase64Url(new TextEncoder().encode(JSON.stringify(obj)));
}

function signRsaJwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"],
): string {
  const h = b64uJson(header);
  const p = b64uJson(payload);
  const sig = cryptoSign("sha256", Buffer.from(`${h}.${p}`, "ascii"), privateKey);
  return `${h}.${p}.${encodeBase64Url(new Uint8Array(sig))}`;
}

function signHmacJwt(header: Record<string, unknown>, payload: Record<string, unknown>, secret: Buffer): string {
  const h = b64uJson(header);
  const p = b64uJson(payload);
  const sig = createHmac("sha256", secret).update(`${h}.${p}`, "ascii").digest();
  return `${h}.${p}.${encodeBase64Url(new Uint8Array(sig))}`;
}

function hmap(entries: Record<string, string> = {}): ReadonlyMap<string, readonly string[]> {
  const m = new Map<string, string[]>();
  for (const [k, v] of Object.entries(entries)) m.set(k.toLowerCase(), [v]);
  return m;
}

// ---------------------------------------------------------------------------
// 1. NEGATIVE SECURITY TESTS (written first!)
// ---------------------------------------------------------------------------

describe("@seroni/auth — negative JWT security tests", () => {
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const rsa2 = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const ed = generateKeyPairSync("ed25519");

  const rsaPubJwk = { ...(rsa.publicKey.export({ format: "jwk" }) as Jwk), kid: "rsa-1", alg: "RS256", use: "sig" };
  const ecPubJwk = { ...(ec.publicKey.export({ format: "jwk" }) as Jwk), kid: "ec-1", alg: "ES256", use: "sig" };
  const edPubJwk = { ...(ed.publicKey.export({ format: "jwk" }) as Jwk), kid: "ed-1", alg: "EdDSA", use: "sig" };

  const nowSec = 1_760_000_000;
  const clock = new FakeClock(nowSec * 1000);
  const issuer = "https://idp.example.test";
  const audience = "https://api.example.test";

  const jwks = JwksCache.fromStatic([rsaPubJwk, ecPubJwk, edPubJwk]);
  const verifier = new JwtVerifier({
    issuer,
    audience,
    jwks,
    clock,
    allowedAlgs: ["RS256", "ES256", "EdDSA"],
    clockSkewSec: 30,
  });

  const baseClaims = () => ({
    iss: issuer,
    aud: audience,
    sub: "usr_01ABC",
    type: "USER",
    clients: ["acme"],
    roles: ["orders:order:write"],
    token_use: "api",
    iat: nowSec - 60,
    nbf: nowSec - 60,
    exp: nowSec + 300,
  });

  it("rejects alg: none", async () => {
    const tok = `${b64uJson({ alg: "none", typ: "JWT", kid: "rsa-1" })}.${b64uJson(baseClaims())}.`;
    const r = await verifier.verifyAccessToken(tok);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.error.reason, "alg");
  });

  it("rejects RS256 -> HS256 algorithm confusion signed with RSA public key bytes", async () => {
    const pubPem = rsa.publicKey.export({ type: "spki", format: "pem" });
    const tok = signHmacJwt({ alg: "HS256", typ: "JWT", kid: "rsa-1" }, baseClaims(), Buffer.from(pubPem));
    const r = await verifier.verifyAccessToken(tok);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.error.reason, "alg");
  });

  it("rejects expired token (past clock skew)", async () => {
    const tok = signRsaJwt(
      { alg: "RS256", typ: "JWT", kid: "rsa-1" },
      { ...baseClaims(), exp: nowSec - 31 },
      rsa.privateKey,
    );
    const r = await verifier.verifyAccessToken(tok);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.error.reason, "expired");
  });

  it("rejects not-yet-valid token (nbf in future beyond skew)", async () => {
    const tok = signRsaJwt(
      { alg: "RS256", typ: "JWT", kid: "rsa-1" },
      { ...baseClaims(), nbf: nowSec + 31 },
      rsa.privateKey,
    );
    const r = await verifier.verifyAccessToken(tok);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.error.reason, "not_yet_valid");
  });

  it("rejects wrong issuer", async () => {
    const tok = signRsaJwt(
      { alg: "RS256", typ: "JWT", kid: "rsa-1" },
      { ...baseClaims(), iss: "https://evil.example.test" },
      rsa.privateKey,
    );
    const r = await verifier.verifyAccessToken(tok);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.error.reason, "issuer");
  });

  it("rejects wrong audience", async () => {
    const tok = signRsaJwt(
      { alg: "RS256", typ: "JWT", kid: "rsa-1" },
      { ...baseClaims(), aud: "https://other.example.test" },
      rsa.privateKey,
    );
    const r = await verifier.verifyAccessToken(tok);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.error.reason, "audience");
  });

  it("rejects unknown kid", async () => {
    const tok = signRsaJwt(
      { alg: "RS256", typ: "JWT", kid: "unknown-kid" },
      baseClaims(),
      rsa.privateKey,
    );
    const r = await verifier.verifyAccessToken(tok);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.error.reason, "kid");
  });

  it("rejects signature made by different RSA key claiming rsa-1", async () => {
    const tok = signRsaJwt(
      { alg: "RS256", typ: "JWT", kid: "rsa-1" },
      baseClaims(),
      rsa2.privateKey,
    );
    const r = await verifier.verifyAccessToken(tok);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.error.reason, "signature");
  });

  it("rejects a validly signed token whose claims begin with a byte order mark", async () => {
    const [h] = signRsaJwt({ alg: "RS256", typ: "JWT", kid: "rsa-1" }, baseClaims(), rsa.privateKey).split(".");
    for (const [mark, accepted] of [["", true], ["\uFEFF", false]] as const) {
      const p = encodeBase64Url(new TextEncoder().encode(mark + JSON.stringify(baseClaims())));
      const sig = cryptoSign("sha256", Buffer.from(`${h}.${p}`, "ascii"), rsa.privateKey);
      const r = await verifier.verifyAccessToken(`${h}.${p}.${encodeBase64Url(new Uint8Array(sig))}`);
      assert.equal(r.ok, accepted);
    }
  });

  it("rejects tampered payload and tampered signature", async () => {
    const valid = signRsaJwt({ alg: "RS256", typ: "JWT", kid: "rsa-1" }, baseClaims(), rsa.privateKey);
    const [h, p, s] = valid.split(".");
    const tamperedPayload = `${h}.${b64uJson({ ...baseClaims(), sub: "admin" })}.${s}`;
    const r1 = await verifier.verifyAccessToken(tamperedPayload);
    assert.equal(r1.ok, false);
    if (!r1.ok) assert.equal(r1.error.reason, "signature");

    const flippedSig = `${h}.${p}.${s!.slice(0, -1)}${s!.endsWith("A") ? "B" : "A"}`;
    const r2 = await verifier.verifyAccessToken(flippedSig);
    assert.equal(r2.ok, false);
    if (!r2.ok) assert.equal(r2.error.reason, "signature");
  });

  it("rejects wrong key type (RS256 header pointing to EC key)", async () => {
    const tok = signRsaJwt({ alg: "RS256", typ: "JWT", kid: "ec-1" }, baseClaims(), rsa.privateKey);
    const r = await verifier.verifyAccessToken(tok);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.error.reason, "signature");
  });

  it("accepts valid RS256, ES256, and EdDSA tokens", async () => {
    // RS256
    const rsTok = signRsaJwt({ alg: "RS256", typ: "JWT", kid: "rsa-1" }, baseClaims(), rsa.privateKey);
    const r1 = await verifier.verifyAccessToken(rsTok);
    assert.equal(r1.ok, true);

    // ES256 (IEEE P1363 raw r||s 64 bytes)
    const ecH = b64uJson({ alg: "ES256", typ: "JWT", kid: "ec-1" });
    const ecP = b64uJson(baseClaims());
    const ecSig = cryptoSign("sha256", Buffer.from(`${ecH}.${ecP}`, "ascii"), {
      key: ec.privateKey,
      dsaEncoding: "ieee-p1363",
    });
    const r2 = await verifier.verifyAccessToken(`${ecH}.${ecP}.${encodeBase64Url(new Uint8Array(ecSig))}`);
    assert.equal(r2.ok, true);

    // EdDSA
    const edH = b64uJson({ alg: "EdDSA", typ: "JWT", kid: "ed-1" });
    const edP = b64uJson(baseClaims());
    const edSig = cryptoSign(null, Buffer.from(`${edH}.${edP}`, "ascii"), ed.privateKey);
    const r3 = await verifier.verifyAccessToken(`${edH}.${edP}.${encodeBase64Url(new Uint8Array(edSig))}`);
    assert.equal(r3.ok, true);
  });
});

// ---------------------------------------------------------------------------
// 2. CONFORMANCE VECTORS (spelling, issued-before, mldsa-token, login-failure)
// ---------------------------------------------------------------------------

describe("@seroni/auth — conformance vectors", () => {
  it("passes all 86 segments + accessToken + fieldNonces + sealedCookies in conformance/auth/spelling.json", async () => {
    interface SpellingConformance {
      segments: Array<{ text: string; canonical: boolean; hex?: string; why?: string }>;
      accessToken: {
        issuer: string;
        now: string;
        jwks: { keys: Jwk[] };
        issued: string;
        expect: string;
        respelled: Array<{ name: string; value: string; expect: string }>;
        tampered: Array<{ name: string; value: string; expect: string }>;
        resigned: Array<{ name: string; value: string; expect: string }>;
      };
      fieldNonces: {
        cookieKeys: string;
        cases: Array<{
          now: string;
          issued: string;
          expect: string;
          respelled: Array<{ name: string; value: string; expect: string }>;
          tampered: Array<{ name: string; value: string; expect: string }>;
        }>;
      };
      sealedCookies: {
        cookieKeys: string;
        cases: Array<{
          kind: string;
          plaintext: string;
          issued: string;
          expect: string;
          respelled: Array<{ name: string; value: string; expect: string }>;
          tampered: Array<{ name: string; value: string; expect: string }>;
        }>;
      };
    }

    const vec = readConformanceJson<SpellingConformance>("auth/spelling.json");

    // 1. Canonical base64url segments
    for (const seg of vec.segments) {
      const dec = decodeBase64UrlCanonical(seg.text);
      assert.equal(dec.ok, seg.canonical, `segment "${seg.text}" (${seg.why ?? "canonical"})`);
      if (dec.ok && seg.hex !== undefined) {
        assert.equal(Buffer.from(dec.value).toString("hex"), seg.hex);
        assert.equal(encodeBase64Url(dec.value), seg.text);
      }
    }

    // 2. AccessToken spelling cases
    const atClock = FakeClock.atIso(vec.accessToken.now);
    const atVerifier = new JwtVerifier({
      issuer: vec.accessToken.issuer,
      audience: vec.accessToken.issuer,
      jwks: JwksCache.fromStatic(vec.accessToken.jwks.keys),
      clock: atClock,
    });

    const checkAt = async (label: string, token: string, expected: string) => {
      const res = await atVerifier.verifyAccessToken(token);
      const actual = res.ok ? "valid" : res.error.reason;
      assert.equal(actual, expected, `accessToken[${label}]: expected ${expected}, got ${actual}`);
    };

    await checkAt("issued", vec.accessToken.issued, vec.accessToken.expect);
    for (const c of vec.accessToken.respelled) await checkAt(`respelled:${c.name}`, c.value, c.expect);
    for (const c of vec.accessToken.tampered) await checkAt(`tampered:${c.name}`, c.value, c.expect);
    for (const c of vec.accessToken.resigned) await checkAt(`resigned:${c.name}`, c.value, c.expect);

    // 3. FieldNonces spelling cases
    const fnKeys = CookieKeys.of(vec.fieldNonces.cookieKeys);
    const nonces = new FieldNonces(fnKeys);
    for (const c of vec.fieldNonces.cases) {
      const nowMs = parseRfc3339(c.now);
      assert.equal(nowMs.ok, true);
      if (!nowMs.ok) continue;
      assert.equal(nonces.verify(c.issued, nowMs.value) ? "valid" : "invalid", c.expect);
      for (const r of [...c.respelled, ...c.tampered]) {
        assert.equal(nonces.verify(r.value, nowMs.value) ? "valid" : "invalid", r.expect, `fieldNonce:${r.name}`);
      }
    }

    // 4. SealedCookies spelling cases
    const scKeys = CookieKeys.of(vec.sealedCookies.cookieKeys);
    for (const c of vec.sealedCookies.cases) {
      const opened = scKeys.open(c.kind, c.issued);
      assert.equal(opened.ok ? "opens" : "refused", c.expect);
      if (opened.ok) {
        assert.equal(new TextDecoder().decode(opened.value), c.plaintext);
      }
      for (const r of [...c.respelled, ...c.tampered]) {
        const res = scKeys.open(c.kind, r.value);
        assert.equal(res.ok ? "opens" : "refused", r.expect, `sealedCookie:${r.name}`);
      }
    }
  });

  it("passes all 10 sealedCookies and 2 fieldNonces in conformance/auth/issued-before.json", () => {
    interface IssuedBefore {
      cookieKeys: string;
      sealedCookies: Array<{ issuedBy: string; kind: string; plaintext: string; value: string }>;
      fieldNonces: Array<{ now: string; nonce: string }>;
    }
    const vec = readConformanceJson<IssuedBefore>("auth/issued-before.json");
    const keys = CookieKeys.of(vec.cookieKeys);
    for (const sc of vec.sealedCookies) {
      const opened = keys.open(sc.kind, sc.value);
      assert.equal(opened.ok, true, `failed to open ${sc.issuedBy} ${sc.kind}`);
      if (opened.ok) {
        assert.equal(new TextDecoder().decode(opened.value), sc.plaintext);
      }
    }
    const nonces = new FieldNonces(keys);
    for (const fn of vec.fieldNonces) {
      const nowMs = parseRfc3339(fn.now);
      assert.equal(nowMs.ok, true);
      if (nowMs.ok) {
        assert.equal(nonces.verify(fn.nonce, nowMs.value), true);
        assert.equal(nonces.issue(nowMs.value), fn.nonce);
      }
    }
  });

  it("passes all ML-DSA-65 + RS256 cases in conformance/auth/mldsa-token.json", async () => {
    interface MldsaConformance {
      issuer: string;
      now: string;
      jwks: { keys: Jwk[] };
      cases: Array<{ name: string; token: string; expect: string }>;
    }
    const vec = readConformanceJson<MldsaConformance>("auth/mldsa-token.json");
    const verifier = new JwtVerifier({
      issuer: vec.issuer,
      audience: vec.issuer,
      jwks: JwksCache.fromStatic(vec.jwks.keys),
      clock: FakeClock.atIso(vec.now),
    });

    for (const c of vec.cases) {
      const res = await verifier.verifyAccessToken(c.token);
      const actual = res.ok ? "valid" : res.error.reason;
      assert.equal(actual, c.expect, `mldsa[${c.name}]: expected ${c.expect}, got ${actual}`);
    }
  });

  it("passes all 20 cases in conformance/auth/login-failure.json", async () => {
    interface LoginFailureConformance {
      failurePage: string;
      cases: Array<{
        name: string;
        condition: "RATE_LIMITED" | "PLATFORM_UNAVAILABLE";
        request: { method: string; path: string; headers: Record<string, string> };
        expect: { status: number; location?: string; error?: string };
      }>;
    }
    const vec = readConformanceJson<LoginFailureConformance>("auth/login-failure.json");
    const cookieKeys = CookieKeys.of("test1:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8");

    for (const c of vec.cases) {
      const failTransport: HttpTransport = {
        async send(_req, meta) {
          return err({
            kind: "connect",
            service: meta.service,
            method: "GET",
            pathTemplate: meta.pathTemplate,
            message: "platform unreachable",
          });
        },
      };
      const oidcClient = new OidcClient({
        issuer: "https://platform.example.test",
        clientId: "app-1",
        redirectUri: "https://app.example.test/auth/callback",
        httpClient: new ServiceClient({
          name: "oidc",
          baseUrl: "https://platform.example.test",
          transport: failTransport,
          retry: { maxAttempts: 1, initialBackoffMs: 1, maxBackoffMs: 1, retryOnStatuses: [], maxRetryAfterMs: 1 },
          circuitBreaker: noCircuitBreaker(),
        }),
      });

      const limiter = MemoryRateLimiter.create("login", policyFromMs(1, 60_000, 1));
      if (c.condition === "RATE_LIMITED") {
        // Exhaust budget for 127.0.0.1
        await limiter.acquire("ip:127.0.0.1");
      }

      const routes = authRoutes({
        oidc: oidcClient,
        manager: new SessionManager(memorySessionStore()),
        cookies: new CookieNames(true),
        failurePage: vec.failurePage,
        ...(c.condition === "RATE_LIMITED" ? { rateLimiter: limiter } : {}),
      });

      const compiled = compileApp({ routes });
      assert.equal(compiled.ok, true);
      if (!compiled.ok) continue;

      const client = new TestClient(compiled.value.handler);
      const res = await client.send({
        method: c.request.method as "GET",
        path: c.request.path,
        headers: c.request.headers,
        remoteAddress: "127.0.0.1",
      });

      assert.equal(res.status, c.expect.status, `case "${c.name}": status`);
      assert.equal(res.headers.get("set-cookie"), null, `case "${c.name}": must not set login cookie`);

      if (c.expect.location !== undefined) {
        assert.equal(res.headers.get("location"), c.expect.location, `case "${c.name}": location`);
        assert.equal(res.headers.get("cache-control"), "no-store", `case "${c.name}": Cache-Control`);
      }
      if (c.expect.error !== undefined) {
        const body = (await res.json()) as { error: string; message: string };
        assert.equal(body.error, c.expect.error, `case "${c.name}": error code`);
        if (c.expect.status === 502) {
          assert.equal(res.headers.get("cache-control"), "no-store", `case "${c.name}": 502 Cache-Control`);
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 3. JWKS cache refresh floor, ClaimsMapper (Logres + OIDC), OIDC PKCE, Sessions, Resolvers
// ---------------------------------------------------------------------------

describe("@seroni/auth — JWKS cache, ClaimsMapper, OIDC PKCE, Sessions, Resolvers", () => {
  it("JWKS cache fetches via ServiceClient and respects bounded refresh floor on unknown kid", async () => {
    const rsa1 = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const rsa2 = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk1 = { ...(rsa1.publicKey.export({ format: "jwk" }) as Jwk), kid: "k1", alg: "RS256", use: "sig" };
    const jwk2 = { ...(rsa2.publicKey.export({ format: "jwk" }) as Jwk), kid: "k2", alg: "RS256", use: "sig" };

    let fetchCount = 0;
    let currentKeys: Jwk[] = [jwk1];
    const transport: HttpTransport = {
      async send() {
        fetchCount++;
        return ok<TransportResponse>({
          status: 200,
          headers: hmap({ "content-type": "application/json" }),
          body: new TextEncoder().encode(JSON.stringify({ keys: currentKeys })),
        });
      },
    };
    const clock = new FakeClock(1_760_000_000_000);
    const cache = new JwksCache({
      client: new ServiceClient({
        name: "jwks",
        baseUrl: "https://idp.example.test",
        transport,
        circuitBreaker: noCircuitBreaker(),
      }),
      jwksPath: "/.well-known/jwks.json",
      clock,
      minRefreshIntervalMs: 30_000,
    });

    const k1 = await cache.getKey("k1");
    assert.ok(k1);
    assert.equal(fetchCount, 1);

    // Unknown kid within refresh floor does NOT hammer JWKS endpoint
    currentKeys = [jwk1, jwk2];
    const k2TooEarly = await cache.getKey("k2");
    assert.equal(k2TooEarly, undefined);
    assert.equal(fetchCount, 1);

    // After refresh floor elapses, unknown kid triggers refresh and succeeds
    clock.advanceMs(31_000);
    const k2 = await cache.getKey("k2");
    assert.ok(k2);
    assert.equal(fetchCount, 2);
  });

  it("maps both Logres claims and standard OIDC claims (Auth0/Keycloak/Entra/Cognito/Okta)", () => {
    const logres = defaultLogresClaimsMapper(
      {
        sub: "prn_01XYZ",
        type: "USER",
        clients: ["acme", "beta"],
        roles: ["orders:order:write"],
      },
      true,
    );
    assert.ok(logres);
    assert.equal(logres.principal.id, "prn_01XYZ");
    assert.equal(logres.principal.kind, "user");
    assert.deepEqual(logres.clients, ["acme", "beta"]);
    assert.deepEqual(logres.roles, ["orders:order:write"], "roles stay roles");
    assert.deepEqual(logres.principal.permissions, [], "a role is not a permission");

    // Standard OIDC mapper (e.g., Auth0 / Keycloak)
    const mapper = oidcClaimsMapper({
      clientClaim: "org_id",
      permissionsClaim: "permissions",
      scopeAsPermissions: true,
    });
    const oidc = mapper(
      {
        sub: "auth0|12345",
        org_id: "acme",
        permissions: ["orders:order:read"],
        scope: "openid profile orders:order:write",
      },
      true,
    );
    assert.ok(oidc);
    assert.equal(oidc.principal.id, "auth0|12345");
    assert.deepEqual(oidc.clients, ["acme"]);
    assert.equal(oidc.principal.permissions.includes("orders:order:read" as never), true);
    assert.equal(oidc.principal.permissions.includes("orders:order:write" as never), true);
  });

  it("executes full OIDC PKCE login + callback + session rotation + /api/me + CSRF + logout", async () => {
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pubJwk = { ...(rsa.publicKey.export({ format: "jwk" }) as Jwk), kid: "idp-1", alg: "RS256", use: "sig" };
    const clock = new FakeClock(1_760_000_000_000);
    const cookieKeys = CookieKeys.of("k1:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8");

    let lastCodeVerifier = "";
    let issuedNonce = "";
    const transport: HttpTransport = {
      async send(req) {
        if (req.url.endsWith("/.well-known/openid-configuration")) {
          return ok<TransportResponse>({
            status: 200,
            headers: hmap({ "content-type": "application/json" }),
            body: new TextEncoder().encode(JSON.stringify({
              issuer: "https://idp.example.test",
              authorization_endpoint: "https://idp.example.test/oauth/authorize",
              token_endpoint: "https://idp.example.test/oauth/token",
              jwks_uri: "https://idp.example.test/.well-known/jwks.json",
              end_session_endpoint: "https://idp.example.test/oauth/logout",
            })),
          });
        }
        if (req.url.endsWith("/.well-known/jwks.json")) {
          return ok<TransportResponse>({
            status: 200,
            headers: hmap({ "content-type": "application/json" }),
            body: new TextEncoder().encode(JSON.stringify({ keys: [pubJwk] })),
          });
        }
        if (req.url.endsWith("/oauth/token")) {
          const form = new URLSearchParams(new TextDecoder().decode(req.body));
          lastCodeVerifier = form.get("code_verifier") ?? "";
          const nowSec = Math.floor(clock.now() / 1000);
          const idToken = signRsaJwt(
            { alg: "RS256", typ: "JWT", kid: "idp-1" },
            {
              iss: "https://idp.example.test",
              aud: "my-app",
              sub: "usr_42",
              type: "USER",
              client_id: "clt_acme",
              clients: ["clt_acme:acme"],
              roles: ["orders:operator"],
              nonce: issuedNonce,
              iat: nowSec,
              exp: nowSec + 3600,
            },
            rsa.privateKey,
          );
          const accessToken = signRsaJwt(
            { alg: "RS256", typ: "JWT", kid: "idp-1" },
            {
              iss: "https://idp.example.test",
              aud: "https://idp.example.test",
              sub: "usr_42",
              type: "USER",
              clients: ["acme"],
              scope: "orders:order:read orders:order:write",
              token_use: "api",
              iat: nowSec,
              exp: nowSec + 3600,
            },
            rsa.privateKey,
          );
          return ok<TransportResponse>({
            status: 200,
            headers: hmap({ "content-type": "application/json" }),
            body: new TextEncoder().encode(JSON.stringify({
              access_token: accessToken,
              id_token: idToken,
              refresh_token: "ref-1",
              expires_in: 3600,
              token_type: "Bearer",
            })),
          });
        }
        return ok<TransportResponse>({ status: 404, headers: hmap(), body: new Uint8Array() });
      },
    };

    const httpClient = new ServiceClient({
      name: "oidc",
      baseUrl: "https://idp.example.test",
      transport,
      circuitBreaker: noCircuitBreaker(),
    });
    const oidc = new OidcClient({
      issuer: "https://idp.example.test",
      clientId: "my-app",
      redirectUri: "https://app.example.test/auth/callback",
      httpClient,
      clock,
    });
    const store = memorySessionStore({ clock });
    const manager = new SessionManager(store, { clock });
    const cookies = new CookieNames(true);
    const sessionsApi = new Sessions({ manager, cookies, publicBaseUrl: "https://app.example.test" });
    const jwtVerifier = new JwtVerifier({
      issuer: "https://idp.example.test",
      audience: "https://idp.example.test",
      jwks: JwksCache.fromStatic([pubJwk]),
      clock,
    });

    const bearerResolver = new BearerContextResolver({ verifier: jwtVerifier });
    const sessionResolver = new SessionContextResolver({ sessions: sessionsApi });
    const resolver = new CombinedContextResolver(bearerResolver, sessionResolver);

    const routes = [
      ...authRoutes({
        oidc,
        manager,
        cookies,
        jwks: JwksCache.fromStatic([pubJwk]),
        clock,
      }),
      ...bindSessionApi({ sessions: sessionsApi, endSessionUrl: () => oidc.buildLogoutUrl() }).map((o) => o.route),
      route({
        method: "POST",
        path: "/api/action",
        auth: { context: true },
        handler: async (_req, c) => json(200, { actor: c.ctx.principal?.id, client: c.ctx.client }),
      }),
      route({
        method: "GET",
        path: "/api/who",
        auth: { context: true },
        // what has no await (the app shell) reads the session the resolver read
        handler: async (req) => {
          const s = sessionOfRequest(req);
          return json(200, { id: s?.principal.id ?? null, client: s?.client ?? null });
        },
      }),
    ];

    const compiled = compileApp({ routes, resolver, clock, globalMiddleware: [sessionCookieMiddleware()] });
    assert.equal(compiled.ok, true);
    if (!compiled.ok) return;
    const tc = new TestClient(compiled.value.handler);

    // 1. Start login
    const loginRes = await tc.send({
      method: "GET",
      path: "/auth/login?returnTo=%2Fdashboard",
      headers: { "Sec-Fetch-Mode": "navigate" },
    });
    assert.equal(loginRes.status, 302);
    const loc = new URL(loginRes.headers.get("location")!);
    assert.equal(loc.origin, "https://idp.example.test");
    assert.equal(loc.searchParams.get("code_challenge_method"), "S256");
    const state = loc.searchParams.get("state")!;
    issuedNonce = loc.searchParams.get("nonce")!;
    const loginCookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;

    // 2. Callback exchanges code + verifies ID token nonce + issues __Host-fw_session
    const cbRes = await tc.send({
      method: "GET",
      path: `/auth/callback?code=auth-code-1&state=${encodeURIComponent(state)}`,
      headers: { Cookie: loginCookie, "Sec-Fetch-Mode": "navigate" },
    });
    assert.equal(cbRes.status, 302);
    assert.equal(cbRes.headers.get("location"), "/dashboard");
    assert.ok(lastCodeVerifier.length >= 43);

    const setCookies = cbRes.headers.getSetCookie();
    const sessionCookiePair = setCookies.find((c) => c.startsWith("__Host-fw_session="))!.split(";")[0]!;
    assert.ok(sessionCookiePair);

    const same = { "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" };

    // 3. GET /auth/session returns the principal, roles apart from permissions, and the CSRF mode
    const meRes = await tc.send({ method: "GET", path: "/auth/session", headers: { Cookie: sessionCookiePair } });
    assert.equal(meRes.status, 200);
    assert.equal(meRes.headers.get("cache-control"), "no-store");
    const me = (await meRes.json()) as Record<string, unknown>;
    assert.equal((me["principal"] as { id: string }).id, "usr_42");
    assert.deepEqual(me["roles"], ["orders:operator"]);
    assert.deepEqual(me["permissions"], [], "a session gets no permissions from the default mapping");
    assert.deepEqual(me["csrf"], { mode: "fetch-metadata", jsonBodies: true });
    const who = await tc.send({ method: "GET", path: "/api/who", headers: { Cookie: sessionCookiePair } });
    assert.deepEqual(await who.json(), { id: "usr_42", client: "acme" });
    assert.equal(sessionOfRequest(new Request("https://app.example.test/")), undefined, "a request whose session was not read");
    const anon = await tc.send({ method: "GET", path: "/auth/session" });
    assert.deepEqual(await anon.json(), { authenticated: false, loginUrl: "/auth/login" });

    // 4. An unsafe request with the session cookie but no Sec-Fetch-Site or Origin is refused, in the platform's code
    const noOrigin = await tc.send({ method: "POST", path: "/api/action", headers: { Cookie: sessionCookiePair } });
    assert.equal(noOrigin.status, 403);
    assert.equal(((await noOrigin.json()) as { error?: string }).error, "CROSS_ORIGIN_REQUEST");
    const crossSite = await tc.send({
      method: "POST",
      path: "/api/action",
      headers: { Cookie: sessionCookiePair, "Sec-Fetch-Site": "cross-site", "Content-Type": "application/json" },
    });
    assert.equal(crossSite.status, 403);
    const wrongOrigin = await tc.send({
      method: "POST",
      path: "/api/action",
      headers: { Cookie: sessionCookiePair, Origin: "https://evil.example.test" },
    });
    assert.equal(wrongOrigin.status, 403);

    // 5. Same-origin passes; a form body is 415; no token header is ever asked for
    const withOrigin = await tc.send({
      method: "POST",
      path: "/api/action",
      headers: { Cookie: sessionCookiePair, Origin: "https://app.example.test" },
    });
    assert.equal(withOrigin.status, 200);
    assert.deepEqual(await withOrigin.json(), { actor: "usr_42", client: "acme" });
    const form = await tc.send({
      method: "POST",
      path: "/api/action",
      headers: { Cookie: sessionCookiePair, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/x-www-form-urlencoded" },
      body: "a=1",
    });
    assert.equal(form.status, 415);

    // 5b. Logout: the cookie is cleared only when the request carried it and passed the CSRF check
    const forged = await tc.send({ method: "POST", path: "/auth/logout", headers: { Cookie: sessionCookiePair, "Sec-Fetch-Site": "cross-site" } });
    assert.equal(forged.status, 403);
    assert.equal(forged.headers.get("set-cookie"), null);
    const stillThere = await tc.send({ method: "GET", path: "/auth/session", headers: { Cookie: sessionCookiePair } });
    assert.equal(((await stillThere.json()) as { authenticated: boolean }).authenticated, true);

    // 6. Invalid Bearer header does NOT fall back to valid session cookie!
    const badBearerWithCookie = await tc.send({
      method: "POST",
      path: "/api/action",
      headers: {
        Cookie: sessionCookiePair,
        "Sec-Fetch-Site": "same-origin",
        Authorization: "Bearer invalid.jwt.token",
      },
    });
    assert.equal(badBearerWithCookie.status, 401);

    // 7. Navigation check helper
    assert.equal(isBrowserNavigation(new Request("https://a.test/x", { headers: { "Sec-Fetch-Mode": "navigate" } })), true);
    assert.equal(isBrowserNavigation(new Request("https://a.test/x", { headers: { "Sec-Fetch-Mode": "cors", Accept: "text/html" } })), false);

    // 8. Secondary host bounces to canonical callback host before setting any state cookie
    const bounceRes = await tc.send({
      method: "GET",
      path: "/auth/login?returnTo=%2Forders%3Ftab%3Dopen&prompt=select_account&login_hint=ada%40example.test",
      headers: { Host: "secondary.example.test", "Sec-Fetch-Mode": "navigate" },
    });
    assert.equal(bounceRes.status, 302);
    const bounceLoc = new URL(bounceRes.headers.get("location")!);
    assert.equal(bounceLoc.origin, "https://app.example.test");
    assert.equal(bounceLoc.pathname, "/auth/login");
    assert.equal(bounceLoc.searchParams.get("returnTo"), "/orders?tab=open");
    assert.equal(bounceLoc.searchParams.get("prompt"), "select_account");
    assert.equal(bounceLoc.searchParams.get("login_hint"), "ada@example.test");
    assert.equal(bounceRes.headers.get("set-cookie"), null);

    // 9. Concurrent login tabs get separate per-attempt cookies and a mismatch does not break them
    const tab1 = await tc.send({ method: "GET", path: "/auth/login?returnTo=%2Ftab-1" });
    const tab2 = await tc.send({ method: "GET", path: "/auth/login?returnTo=%2Ftab-2" });
    const c1 = tab1.headers.get("set-cookie")!.split(";")[0]!;
    const c2 = tab2.headers.get("set-cookie")!.split(";")[0]!;
    assert.notEqual(c1.split("=")[0], c2.split("=")[0], "each attempt gets its own state-prefixed cookie");

    const s1 = new URL(tab1.headers.get("location")!).searchParams.get("state")!;
    const n1 = new URL(tab1.headers.get("location")!).searchParams.get("nonce")!;
    const badCb = await tc.send({
      method: "GET",
      path: "/auth/callback?code=bogus&state=foreign-state-value",
      headers: { Cookie: `${c1}; ${c2}` },
    });
    assert.equal(badCb.status, 400);
    assert.equal(badCb.headers.get("set-cookie"), null, "mismatch must not clear live attempt cookies");

    issuedNonce = n1;
    const okTab1 = await tc.send({
      method: "GET",
      path: `/auth/callback?code=auth-code-tab1&state=${encodeURIComponent(s1)}`,
      headers: { Cookie: `${c1}; ${c2}` },
    });
    assert.equal(okTab1.status, 302);
    assert.equal(okTab1.headers.get("location"), "/tab-1");

    // 10. Logout answers 200 {loggedOut, endSessionUrl}, clears the cookie, and the old cookie is dead
    const out = await tc.send({ method: "POST", path: "/auth/logout", headers: { Cookie: sessionCookiePair, ...same } });
    assert.equal(out.status, 200);
    const outBody = (await out.json()) as { loggedOut: boolean; endSessionUrl?: string };
    assert.equal(outBody.loggedOut, true);
    assert.ok(outBody.endSessionUrl?.startsWith("https://idp.example.test/oauth/logout"));
    assert.ok(out.headers.getSetCookie().some((c) => c.startsWith("__Host-fw_session=;") && c.includes("Max-Age=0")));
    const dead = await tc.send({ method: "GET", path: "/auth/session", headers: { Cookie: sessionCookiePair } });
    assert.equal(((await dead.json()) as { authenticated: boolean }).authenticated, false);
    const withoutCookie = await tc.send({ method: "POST", path: "/auth/logout", headers: same });
    assert.equal(withoutCookie.status, 200);
    assert.equal(withoutCookie.headers.get("set-cookie"), null);
  });

  it("CookieKeys.parse returns Result and CookieKeys.of throws on invalid specs", () => {
    const valid = CookieKeys.parse("k1:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8");
    assert.equal(valid.ok, true);
    if (valid.ok) {
      assert.equal(valid.value.keys().length, 1);
      assert.equal(valid.value.keys()[0]!.kid, "k1");
    }

    const badSpecs = [
      "",
      "   ",
      "missingcolon",
      "k1:a:b",
      "bad kid!:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
      "k1:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8,k1:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
      "k1:not_valid_length",
      "k1:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=", // non-canonical padding
    ];
    for (const spec of badSpecs) {
      const res = CookieKeys.parse(spec);
      assert.equal(res.ok, false, `expected CookieKeys.parse('${spec}') to fail`);
      assert.throws(() => CookieKeys.of(spec), `expected CookieKeys.of('${spec}') to throw`);
    }
  });

  it("OidcClient returns err / null instead of throwing on malformed discovery URLs", async () => {
    const badDiscTransport: HttpTransport = {
      async send() {
        return ok<TransportResponse>({
          status: 200,
          headers: hmap({ "content-type": "application/json" }),
          body: new TextEncoder().encode(JSON.stringify({
            issuer: "https://idp.example.test",
            authorization_endpoint: "not-a-valid-url",
            token_endpoint: "https://idp.example.test/oauth/token",
            jwks_uri: "https://idp.example.test/.well-known/jwks.json",
            end_session_endpoint: "://also-bad-url",
          })),
        });
      },
    };
    const oidc = new OidcClient({
      issuer: "https://idp.example.test",
      clientId: "app-1",
      redirectUri: "https://app.example.test/auth/callback",
      httpClient: new ServiceClient({
        name: "oidc-bad-url",
        baseUrl: "https://idp.example.test",
        transport: badDiscTransport,
        circuitBreaker: noCircuitBreaker(),
      }),
    });

    const authReq = await oidc.createAuthorizationRequest("/home");
    assert.equal(authReq.ok, false);
    if (!authReq.ok) {
      assert.ok(authReq.error.includes("authorization_endpoint"));
    }

    const logoutUrl = await oidc.buildLogoutUrl({ idTokenHint: "tok" });
    assert.equal(logoutUrl, null);
  });
});
