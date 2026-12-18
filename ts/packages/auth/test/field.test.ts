import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  generateKeyPairSync,
  randomUUID,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";
import {
  ClientId,
  err,
  ok,
  parseRfc3339,
  permission,
  type Result,
} from "@seroni/core";
import { runMigrations } from "@seroni/db";
import { compileApp, json, route, TestClient } from "@seroni/http";
import {
  ServiceClient,
  noCircuitBreaker,
  type HttpClientError,
  type HttpTransport,
  type TransportResponse,
} from "@seroni/httpclient";
import {
  FakeClock,
  acquireTestPostgres,
  acquireTestRedis,
  createIsolatedDatabase,
  readConformanceJson,
} from "@seroni/testing";
import {
  BearerContextResolver,
  CombinedContextResolver,
  CookieKeys,
  FIELD_REPLAY_MIGRATION_SET,
  FIELD_REPLAY_WINDOW_MS,
  FIELD_TOKEN_TYPE,
  FieldNonces,
  FieldTokens,
  FieldWorkerContextResolver,
  JwksCache,
  JwtVerifier,
  LEGACY_FIELD_TOKEN_TYPE,
  MemoryFieldReplayStore,
  SessionContextResolver,
  canonicalizeHtu,
  computeDpopAccessTokenHash,
  computeP256JwkThumbprint,
  cookieSessionStore,
  SessionManager,
  Sessions,
  CookieNames,
  dpopFieldMiddleware,
  encodeBase64Url,
  fieldNoPermissions,
  fieldPermissionsAll,
  fieldPermissionsByDeviceMode,
  fieldPermissionsByDeviceModes,
  getFieldPrincipal,
  parseAndVerifyDpopProof,
  redisFieldReplayStore,
  requireFieldSource,
  sqlFieldReplayStore,
  type EcP256PublicJwk,
  type FieldReplayStore,
  type FieldVerifyOutcome,
  type Jwk,
} from "../src/index.ts";

// ---------------------------------------------------------------------------
// Test Helpers (ES256 Test Device + RS256/ML-DSA-65 Field Token Signer)
// ---------------------------------------------------------------------------

function b64uJson(obj: unknown): string {
  return encodeBase64Url(new TextEncoder().encode(JSON.stringify(obj)));
}

function signRsaToken(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  privateKey: KeyObject,
): string {
  const h = b64uJson(header);
  const p = b64uJson(payload);
  const sig = cryptoSign("sha256", Buffer.from(`${h}.${p}`, "ascii"), privateKey);
  return `${h}.${p}.${encodeBase64Url(new Uint8Array(sig))}`;
}

interface TestFieldDevice {
  readonly privateKey: KeyObject;
  readonly publicJwk: EcP256PublicJwk;
  readonly jkt: string;
  signProof(opts: {
    readonly htm: string;
    readonly htu: string;
    readonly accessToken?: string;
    readonly ath?: string;
    readonly nonce?: string;
    readonly jti?: string;
    readonly iat: number;
    readonly headerOverrides?: Record<string, unknown>;
    readonly claimOverrides?: Record<string, unknown>;
    readonly omitJti?: boolean;
    readonly omitIat?: boolean;
  }): string;
}

function createTestDevice(): TestFieldDevice {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const rawJwk = publicKey.export({ format: "jwk" }) as {
    kty: string;
    crv: string;
    x: string;
    y: string;
  };
  const publicJwk: EcP256PublicJwk = {
    kty: rawJwk.kty,
    crv: rawJwk.crv,
    x: rawJwk.x,
    y: rawJwk.y,
  };
  const thumbRes = computeP256JwkThumbprint(publicJwk);
  assert.equal(thumbRes.ok, true);
  const jkt = thumbRes.ok ? thumbRes.value : "";

  let counter = 0;
  return {
    privateKey,
    publicJwk,
    jkt,
    signProof(opts) {
      counter++;
      const header: Record<string, unknown> = {
        typ: "dpop+jwt",
        alg: "ES256",
        jwk: publicJwk,
        ...(opts.headerOverrides ?? {}),
      };
      const claims: Record<string, unknown> = {
        htm: opts.htm,
        htu: opts.htu,
        ath:
          opts.ath !== undefined
            ? opts.ath
            : opts.accessToken !== undefined
              ? computeDpopAccessTokenHash(opts.accessToken)
              : "",
        ...(opts.nonce !== undefined ? { nonce: opts.nonce } : {}),
        ...(opts.omitJti ? {} : { jti: opts.jti ?? `proof-jti-${counter}` }),
        ...(opts.omitIat ? {} : { iat: opts.iat }),
        ...(opts.claimOverrides ?? {}),
      };
      const h = b64uJson(header);
      const p = b64uJson(claims);
      const sig = cryptoSign("sha256", Buffer.from(`${h}.${p}`, "ascii"), {
        key: privateKey,
        dsaEncoding: "ieee-p1363",
      });
      return `${h}.${p}.${encodeBase64Url(new Uint8Array(sig))}`;
    },
  };
}

function outcomeToReason(outcome: FieldVerifyOutcome): string {
  switch (outcome.kind) {
    case "valid":
      return "valid";
    case "invalid":
      return outcome.reason;
    case "nonce_required":
      return "nonce_required";
    case "unavailable":
      return "unavailable";
  }
}

// ---------------------------------------------------------------------------
// 1. Conformance Vectors: conformance/field/cases.json (all 22 cases)
// ---------------------------------------------------------------------------

interface FieldFixturePrincipal {
  readonly deviceId: string;
  readonly deviceMode: string;
  readonly amr: readonly string[];
  readonly test: boolean;
  readonly linkedPrincipalId: string;
  readonly actor?: {
    readonly id: string;
    readonly type: string;
    readonly name: string;
  };
}

interface FieldFixtureCase {
  readonly name: string;
  readonly accessToken: string;
  readonly dpopProof: string;
  readonly method: string;
  readonly url: string;
  readonly now: string;
  readonly expect: string;
  readonly principal?: FieldFixturePrincipal;
}

interface FieldFixtureFile {
  readonly issuer: string;
  readonly appCode: string;
  readonly cases: readonly FieldFixtureCase[];
}

const INVALID_TOKEN_REASONS = new Set([
  "malformed",
  "alg",
  "crit",
  "kid",
  "unknown_kid",
  "signature",
]);

describe("@seroni/auth — conformance/field/ vectors", () => {
  const jwksDoc = readConformanceJson<{ readonly keys: readonly Jwk[] }>("field/jwks.json");
  const fixture = readConformanceJson<FieldFixtureFile>("field/cases.json");

  it("loads all 22 platform field-worker cases", () => {
    assert.equal(fixture.cases.length, 22);
    assert.equal(jwksDoc.keys.length, 1);
  });

  for (const c of fixture.cases) {
    it(`case: ${c.name} (expect=${c.expect})`, async () => {
      const parsedNow = parseRfc3339(c.now);
      assert.equal(parsedNow.ok, true);
      const clock = new FakeClock(parsedNow.ok ? Number(parsedNow.value) : 0);
      const jwks = JwksCache.fromStatic(jwksDoc.keys);
      const verifier = FieldTokens.forConformance({
        issuer: fixture.issuer,
        appCode: fixture.appCode,
        publicBaseUrl: "https://app.example.test",
        jwks,
        clock,
        replay: new MemoryFieldReplayStore({ clock }),
        proofWindowMs: 5 * 60 * 1000,
      });

      const outcome = await verifier.verifyWithHtu(c.accessToken, c.dpopProof, c.method, c.url);

      let got: string;
      switch (outcome.kind) {
        case "valid": {
          got = "valid";
          const expectedMode = c.principal?.deviceMode ?? "PERSONAL";
          assert.equal(outcome.principal.workerId, "fwu_0FIXTUREWORKER");
          assert.equal(outcome.principal.clientIdentifier, "fixture-client");
          assert.equal(outcome.principal.appCode, fixture.appCode);
          assert.equal(outcome.principal.deviceMode, expectedMode);

          if (c.principal) {
            assert.equal(outcome.principal.deviceId, c.principal.deviceId);
            assert.equal(outcome.principal.test, c.principal.test);
            assert.equal(outcome.principal.linkedPrincipalId, c.principal.linkedPrincipalId);
            assert.deepEqual([...outcome.principal.amr], [...c.principal.amr]);
            if (c.principal.actor) {
              assert.deepEqual(outcome.principal.actor, c.principal.actor);
            } else {
              assert.equal(outcome.principal.actor, undefined);
            }
          } else {
            assert.equal(outcome.principal.linkedPrincipalId, "");
            assert.equal(outcome.principal.actor, undefined);
            assert.equal(outcome.principal.test, false);
          }
          break;
        }
        case "invalid": {
          got = outcome.reason;
          if (INVALID_TOKEN_REASONS.has(got)) {
            got = "invalid_token";
          }
          // Contract §15.9: missing_exp is refused as expired by §5.5 rule 8 and maps to invalid_token
          if (c.name === "missing_exp" && got === "expired") {
            got = "invalid_token";
          }
          break;
        }
        case "nonce_required":
          got = "nonce";
          break;
        case "unavailable":
          got = `unavailable: ${outcome.reason}`;
          break;
      }

      assert.equal(got, c.expect, `case ${c.name}: got ${got}, want ${c.expect}`);
    });
  }
});

// ---------------------------------------------------------------------------
// 2. Conformance Vectors: conformance/auth/spelling.json (field section)
// ---------------------------------------------------------------------------

interface SpellingCaseItem {
  readonly name: string;
  readonly value: string;
  readonly expect: string;
}

interface SpellingCaseGroup {
  readonly issued: string;
  readonly expect: string;
  readonly respelled: readonly SpellingCaseItem[];
  readonly tampered: readonly SpellingCaseItem[];
  readonly resigned?: readonly SpellingCaseItem[];
}

interface SpellingFieldSection {
  readonly issuer: string;
  readonly appCode: string;
  readonly method: string;
  readonly url: string;
  readonly now: string;
  readonly token: SpellingCaseGroup & { readonly proof: string };
  readonly tokenOnly: SpellingCaseGroup;
  readonly proof: SpellingCaseGroup & { readonly token: string };
}

describe("@seroni/auth — conformance/auth/spelling.json field vectors", () => {
  it("passes all field.token, field.tokenOnly, and field.proof spelling vectors", async () => {
    const jwksDoc = readConformanceJson<{ readonly keys: readonly Jwk[] }>("field/jwks.json");
    const spelling = readConformanceJson<{ readonly field: SpellingFieldSection }>("auth/spelling.json");
    const f = spelling.field;

    const parsedNow = parseRfc3339(f.now);
    assert.equal(parsedNow.ok, true);
    const clock = new FakeClock(parsedNow.ok ? Number(parsedNow.value) : 0);
    const jwks = JwksCache.fromStatic(jwksDoc.keys);

    const makeVerifier = () =>
      FieldTokens.forConformance({
        issuer: f.issuer,
        appCode: f.appCode,
        publicBaseUrl: "https://app.example.test",
        jwks,
        clock,
        replay: new MemoryFieldReplayStore({ clock }),
        proofWindowMs: 5 * 60 * 1000,
      });

    let ran = 0;

    // field.token (token re-spelled with valid proof)
    assert.equal(
      outcomeToReason(await makeVerifier().verifyWithHtu(f.token.issued, f.token.proof, f.method, f.url)),
      f.token.expect,
    );
    ran++;
    for (const item of [...f.token.respelled, ...f.token.tampered, ...(f.token.resigned ?? [])]) {
      const got = outcomeToReason(
        await makeVerifier().verifyWithHtu(item.value, f.token.proof, f.method, f.url),
      );
      assert.equal(got, item.expect, `field.token[${item.name}]: got ${got}, want ${item.expect}`);
      ran++;
    }

    // field.tokenOnly
    assert.equal(
      outcomeToReason(await makeVerifier().verifyAccessTokenOnly(f.tokenOnly.issued)),
      f.tokenOnly.expect,
    );
    ran++;
    for (const item of [...f.tokenOnly.respelled, ...f.tokenOnly.tampered, ...(f.tokenOnly.resigned ?? [])]) {
      const got = outcomeToReason(await makeVerifier().verifyAccessTokenOnly(item.value));
      assert.equal(got, item.expect, `field.tokenOnly[${item.name}]: got ${got}, want ${item.expect}`);
      ran++;
    }

    // field.proof (proof re-spelled with valid token)
    assert.equal(
      outcomeToReason(await makeVerifier().verifyWithHtu(f.proof.token, f.proof.issued, f.method, f.url)),
      f.proof.expect,
    );
    ran++;
    for (const item of [...f.proof.respelled, ...f.proof.tampered, ...(f.proof.resigned ?? [])]) {
      const got = outcomeToReason(
        await makeVerifier().verifyWithHtu(f.proof.token, item.value, f.method, f.url),
      );
      assert.equal(got, item.expect, `field.proof[${item.name}]: got ${got}, want ${item.expect}`);
      ran++;
    }

    assert.ok(ran >= 100, `expected >= 100 field spelling checks, ran ${ran}`);
  });
});

// ---------------------------------------------------------------------------
// 3. Unit Tests: DPoP Proof Rules, Token Rules, Nonces, Replay, and ML-DSA-65
// ---------------------------------------------------------------------------

describe("@seroni/auth — DPoP proof verifier & field token unit tests", () => {
  const issuer = "https://platform.example.test";
  const appCode = "yard-app";
  const publicBaseUrl = "https://yard.example.test";

  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const rsaPubJwk: Jwk = {
    ...(rsa.publicKey.export({ format: "jwk" }) as Jwk),
    kid: "plat-rsa-1",
    alg: "RS256",
    use: "sig",
  };

  const nowSec = 1_767_268_800; // 2026-01-01T12:00:00Z
  const cookieKeys = CookieKeys.generate("k1");
  const nonces = new FieldNonces(cookieKeys);

  const makeToken = (
    device: TestFieldDevice,
    overrides: {
      header?: Record<string, unknown>;
      claims?: Record<string, unknown>;
      omitExp?: boolean;
    } = {},
  ): string => {
    const header: Record<string, unknown> = {
      alg: "RS256",
      kid: "plat-rsa-1",
      typ: FIELD_TOKEN_TYPE,
      ...(overrides.header ?? {}),
    };
    const claims: Record<string, unknown> = {
      iss: issuer,
      aud: appCode,
      sub: "fwu_01WORKER0000001",
      worker_code: "W100",
      name: "Sam Driver",
      client_id: "clt_01ACME0000001",
      client_identifier: "acme",
      device_id: "fwd_01DEVICE00001",
      device_mode: "PERSONAL",
      amr: ["pin"],
      sid: "fws_01SESSION0001",
      token_use: "field",
      cnf: { jkt: device.jkt },
      auth_time: nowSec - 300,
      iat: nowSec - 60,
      nbf: nowSec - 60,
      ...(overrides.omitExp ? {} : { exp: nowSec + 600 }),
      ...(overrides.claims ?? {}),
    };
    return signRsaToken(header, claims, rsa.privateKey);
  };

  it("validates FieldTokens.create startup options and returns Result", () => {
    const jwks = JwksCache.fromStatic([rsaPubJwk]);
    const bad = FieldTokens.create({
      issuer: "",
      appCode: "",
      publicBaseUrl: "",
      jwks,
    });
    assert.equal(bad.ok, false);
    if (!bad.ok) {
      assert.equal(bad.error.kind, "startup-error");
      assert.equal(bad.error.problems.length, 4);
    }

    const good = FieldTokens.create({
      issuer: `${issuer}/`,
      appCode,
      publicBaseUrl: `${publicBaseUrl}/`,
      jwks,
      nonces,
    });
    assert.equal(good.ok, true);
  });

  it("accepts both logres-field+jwt and legacy fc-field+jwt typ headers", async () => {
    const clock = new FakeClock(nowSec * 1000);
    const verifier = new FieldTokens({
      issuer,
      appCode,
      publicBaseUrl,
      jwks: JwksCache.fromStatic([rsaPubJwk]),
      nonces,
      clock,
    });
    const device = createTestDevice();
    const nonce = verifier.nonce();

    for (const typ of [FIELD_TOKEN_TYPE, LEGACY_FIELD_TOKEN_TYPE]) {
      const token = makeToken(device, { header: { typ } });
      const proof = device.signProof({
        htm: "POST",
        htu: `${publicBaseUrl}/api/loads`,
        accessToken: token,
        nonce,
        iat: nowSec,
      });
      const res = await verifier.verify(token, proof, "POST", "/api/loads");
      assert.equal(res.kind, "valid");
      if (res.kind === "valid") {
        assert.equal(res.principal.workerId, "fwu_01WORKER0000001");
        assert.equal(res.principal.keyThumbprint, device.jkt);
      }
    }
  });

  it("rejects embedded JWK private key material (d), off-curve points, wrong kty/crv, and non-canonical x/y", () => {
    const device = createTestDevice();
    const privJwk = device.privateKey.export({ format: "jwk" }) as Record<string, unknown>;

    // Private member 'd' present
    const proofWithPrivate = device.signProof({
      htm: "GET",
      htu: `${publicBaseUrl}/api/loads`,
      iat: nowSec,
      headerOverrides: { jwk: privJwk },
    });
    assert.equal(parseAndVerifyDpopProof(proofWithPrivate).ok, false);
    assert.equal(computeP256JwkThumbprint(privJwk as unknown as EcP256PublicJwk).ok, false);

    // Off-curve point (0, 0)
    const zero32 = encodeBase64Url(new Uint8Array(32));
    assert.equal(
      computeP256JwkThumbprint({ kty: "EC", crv: "P-256", x: zero32, y: zero32 }).ok,
      false,
    );

    // Off-curve point (valid x, perturbed y)
    const perturbedY = new Uint8Array(Buffer.from(device.publicJwk.y, "base64url"));
    perturbedY[31] = (perturbedY[31]! + 1) & 0xff;
    assert.equal(
      computeP256JwkThumbprint({
        kty: "EC",
        crv: "P-256",
        x: device.publicJwk.x,
        y: encodeBase64Url(perturbedY),
      }).ok,
      false,
    );

    // Wrong curve / kty
    assert.equal(
      computeP256JwkThumbprint({
        kty: "EC",
        crv: "P-384",
        x: device.publicJwk.x,
        y: device.publicJwk.y,
      }).ok,
      false,
    );
    assert.equal(
      computeP256JwkThumbprint({
        kty: "RSA",
        crv: "P-256",
        x: device.publicJwk.x,
        y: device.publicJwk.y,
      }).ok,
      false,
    );

    // Non-canonical x (padded with '=')
    assert.equal(
      computeP256JwkThumbprint({
        kty: "EC",
        crv: "P-256",
        x: `${device.publicJwk.x}=`,
        y: device.publicJwk.y,
      }).ok,
      false,
    );
  });

  it("rejects bad proof headers (typ, alg, crit) and missing/oversized jti or missing iat", () => {
    const device = createTestDevice();
    const base = { htm: "GET", htu: `${publicBaseUrl}/x`, iat: nowSec };

    assert.equal(
      parseAndVerifyDpopProof(device.signProof({ ...base, headerOverrides: { typ: "JWT" } })).ok,
      false,
    );
    assert.equal(
      parseAndVerifyDpopProof(device.signProof({ ...base, headerOverrides: { alg: "RS256" } })).ok,
      false,
    );
    assert.equal(
      parseAndVerifyDpopProof(device.signProof({ ...base, headerOverrides: { alg: "none" } })).ok,
      false,
    );
    assert.equal(
      parseAndVerifyDpopProof(device.signProof({ ...base, headerOverrides: { crit: ["exp"] } })).ok,
      false,
    );
    assert.equal(
      parseAndVerifyDpopProof(device.signProof({ ...base, omitJti: true })).ok,
      false,
    );
    assert.equal(
      parseAndVerifyDpopProof(device.signProof({ ...base, jti: "x".repeat(257) })).ok,
      false,
    );
    assert.equal(
      parseAndVerifyDpopProof(device.signProof({ ...base, omitIat: true })).ok,
      false,
    );
  });

  it("enforces 24-hour proof iat window in production and rejects stale/future proofs", async () => {
    const clock = new FakeClock(nowSec * 1000);
    const verifier = new FieldTokens({
      issuer,
      appCode,
      publicBaseUrl,
      jwks: JwksCache.fromStatic([rsaPubJwk]),
      nonces,
      clock,
    });
    const device = createTestDevice();
    const token = makeToken(device);
    const nonce = verifier.nonce();

    // 23h59m old -> accepted (devices keep bad clocks; freshness comes from nonce)
    const within24h = device.signProof({
      htm: "GET",
      htu: `${publicBaseUrl}/api/loads`,
      accessToken: token,
      nonce,
      iat: nowSec - 24 * 3600 + 60,
    });
    assert.equal(
      (await verifier.verify(token, within24h, "GET", "/api/loads")).kind,
      "valid",
    );

    // 24h + 1s old -> stale_proof
    const tooOld = device.signProof({
      htm: "GET",
      htu: `${publicBaseUrl}/api/loads`,
      accessToken: token,
      nonce,
      iat: nowSec - 24 * 3600 - 1,
    });
    assert.equal(
      outcomeToReason(await verifier.verify(token, tooOld, "GET", "/api/loads")),
      "stale_proof",
    );

    // 24h + 1s in future -> stale_proof
    const tooFuture = device.signProof({
      htm: "GET",
      htu: `${publicBaseUrl}/api/loads`,
      accessToken: token,
      nonce,
      iat: nowSec + 24 * 3600 + 1,
    });
    assert.equal(
      outcomeToReason(await verifier.verify(token, tooFuture, "GET", "/api/loads")),
      "stale_proof",
    );
  });

  it("enforces nonce buckets, key rotation, and rejects rotated-out keys", async () => {
    const clock = new FakeClock(nowSec * 1000);
    const kOld = CookieKeys.generate("old");
    const kNew = CookieKeys.generate("new");
    const rotatedKeys = new CookieKeys([...kNew.keys(), ...kOld.keys()]);

    const oldNonces = new FieldNonces(kOld);
    const rotatedNonces = new FieldNonces(rotatedKeys);
    const newOnlyNonces = new FieldNonces(kNew);

    const device = createTestDevice();
    const token = makeToken(device);

    const makeV = (n: FieldNonces) =>
      new FieldTokens({
        issuer,
        appCode,
        publicBaseUrl,
        jwks: JwksCache.fromStatic([rsaPubJwk]),
        nonces: n,
        clock,
      });

    // Missing nonce -> nonce_required
    const proofNoNonce = device.signProof({
      htm: "POST",
      htu: `${publicBaseUrl}/api/loads`,
      accessToken: token,
      iat: nowSec,
    });
    assert.equal(
      (await makeV(rotatedNonces).verify(token, proofNoNonce, "POST", "/api/loads")).kind,
      "nonce_required",
    );

    // Nonce from previous key still configured -> accepted
    const oldKeyNonce = oldNonces.issue(clock.now());
    const proofOldKey = device.signProof({
      htm: "POST",
      htu: `${publicBaseUrl}/api/loads`,
      accessToken: token,
      nonce: oldKeyNonce,
      iat: nowSec,
    });
    assert.equal(
      (await makeV(rotatedNonces).verify(token, proofOldKey, "POST", "/api/loads")).kind,
      "valid",
    );

    // Same nonce after old key is rotated out -> nonce_required
    assert.equal(
      (await makeV(newOnlyNonces).verify(token, proofOldKey, "POST", "/api/loads")).kind,
      "nonce_required",
    );

    // Previous bucket (300s ago) -> accepted; 2 buckets ago (600s ago) -> nonce_required
    const prevBucketNonce = newOnlyNonces.issue((nowSec - 300) * 1000);
    const twoBucketsAgoNonce = newOnlyNonces.issue((nowSec - 600) * 1000);

    const proofPrev = device.signProof({
      htm: "POST",
      htu: `${publicBaseUrl}/api/loads`,
      accessToken: token,
      nonce: prevBucketNonce,
      iat: nowSec,
    });
    assert.equal(
      (await makeV(newOnlyNonces).verify(token, proofPrev, "POST", "/api/loads")).kind,
      "valid",
    );

    const proofTwoAgo = device.signProof({
      htm: "POST",
      htu: `${publicBaseUrl}/api/loads`,
      accessToken: token,
      nonce: twoBucketsAgoNonce,
      iat: nowSec,
    });
    assert.equal(
      (await makeV(newOnlyNonces).verify(token, proofTwoAgo, "POST", "/api/loads")).kind,
      "nonce_required",
    );
  });

  it("enforces jti replay protection scoped per jkt, does not burn jti on earlier failures, and handles unavailable store", async () => {
    const clock = new FakeClock(nowSec * 1000);
    const replay = new MemoryFieldReplayStore({ clock });
    const verifier = new FieldTokens({
      issuer,
      appCode,
      publicBaseUrl,
      jwks: JwksCache.fromStatic([rsaPubJwk]),
      nonces,
      replay,
      clock,
    });

    const dev1 = createTestDevice();
    const dev2 = createTestDevice();
    const tok1 = makeToken(dev1);
    const tok2 = makeToken(dev2);
    const nonce = verifier.nonce();

    // Failed check (missing nonce) must NOT consume jti in replay cache
    const badNonceProof = dev1.signProof({
      htm: "POST",
      htu: `${publicBaseUrl}/api/loads`,
      accessToken: tok1,
      jti: "reusable-until-valid",
      iat: nowSec,
    });
    assert.equal(
      (await verifier.verify(tok1, badNonceProof, "POST", "/api/loads")).kind,
      "nonce_required",
    );

    // Same jti with valid nonce succeeds on first valid use
    const validProof = dev1.signProof({
      htm: "POST",
      htu: `${publicBaseUrl}/api/loads`,
      accessToken: tok1,
      nonce,
      jti: "reusable-until-valid",
      iat: nowSec,
    });
    assert.equal(
      (await verifier.verify(tok1, validProof, "POST", "/api/loads")).kind,
      "valid",
    );

    // Immediate replay with same device -> replayed
    assert.equal(
      outcomeToReason(await verifier.verify(tok1, validProof, "POST", "/api/loads")),
      "replayed",
    );

    // Same jti from a DIFFERENT device key -> allowed (scoped per jkt)
    const dev2Proof = dev2.signProof({
      htm: "POST",
      htu: `${publicBaseUrl}/api/loads`,
      accessToken: tok2,
      nonce,
      jti: "reusable-until-valid",
      iat: nowSec,
    });
    assert.equal(
      (await verifier.verify(tok2, dev2Proof, "POST", "/api/loads")).kind,
      "valid",
    );

    // After 11-minute replay window expires, jti is accepted again (with fresh token & nonce)
    clock.advanceMs(FIELD_REPLAY_WINDOW_MS + 1000);
    const laterSec = Math.floor(Number(clock.now()) / 1000);
    const laterToken = makeToken(dev1, {
      claims: { iat: laterSec - 10, nbf: laterSec - 10, exp: laterSec + 600 },
    });
    const laterProof = dev1.signProof({
      htm: "POST",
      htu: `${publicBaseUrl}/api/loads`,
      accessToken: laterToken,
      nonce: verifier.nonce(),
      jti: "reusable-until-valid",
      iat: laterSec,
    });
    assert.equal(
      (await verifier.verify(laterToken, laterProof, "POST", "/api/loads")).kind,
      "valid",
    );

    // Unavailable replay store -> unavailable (503)
    const brokenReplay: FieldReplayStore = {
      async remember() {
        return err("redis connection refused");
      },
    };
    const verifierBroken = new FieldTokens({
      issuer,
      appCode,
      publicBaseUrl,
      jwks: JwksCache.fromStatic([rsaPubJwk]),
      nonces,
      replay: brokenReplay,
      clock,
    });
    assert.equal(
      (await verifierBroken.verify(laterToken, laterProof, "POST", "/api/loads")).kind,
      "unavailable",
    );
  });

  it("canonicalizes htu properly and rejects query/fragment inside proof htu", async () => {
    assert.equal(canonicalizeHtu("https://app.example.test/", "/api/v1/items?a=1#top"), "https://app.example.test/api/v1/items");
    assert.equal(canonicalizeHtu("https://app.example.test", "/api/a%20b/c"), "https://app.example.test/api/a%20b/c");
    assert.equal(canonicalizeHtu("https://app.example.test", ""), "https://app.example.test/");

    const clock = new FakeClock(nowSec * 1000);
    const verifier = new FieldTokens({
      issuer,
      appCode,
      publicBaseUrl,
      jwks: JwksCache.fromStatic([rsaPubJwk]),
      nonces,
      clock,
    });
    const device = createTestDevice();
    const token = makeToken(device);
    const nonce = verifier.nonce();

    // Proof carries query string in htu -> htu_mismatch
    const proofWithQuery = device.signProof({
      htm: "GET",
      htu: `${publicBaseUrl}/api/loads?page=2`,
      accessToken: token,
      nonce,
      iat: nowSec,
    });
    assert.equal(
      outcomeToReason(await verifier.verify(token, proofWithQuery, "GET", "/api/loads?page=2")),
      "htu_mismatch",
    );
  });

  it("verifies ML-DSA-65 signed field access tokens alongside ES256 DPoP proofs", async () => {
    const ml = generateKeyPairSync("ml-dsa-65");
    const mlPubJwk = ml.publicKey.export({ format: "jwk" }) as Jwk;
    const jwkWithKid: Jwk = { ...mlPubJwk, kid: "pq-1", alg: "ML-DSA-65", use: "sig" };

    const clock = new FakeClock(nowSec * 1000);
    const verifier = new FieldTokens({
      issuer,
      appCode,
      publicBaseUrl,
      jwks: JwksCache.fromStatic([jwkWithKid]),
      nonces,
      clock,
    });
    const device = createTestDevice();

    const h = b64uJson({ alg: "ML-DSA-65", kid: "pq-1", typ: FIELD_TOKEN_TYPE });
    const p = b64uJson({
      iss: issuer,
      aud: appCode,
      sub: "fwu_01PQWORKER00001",
      client_id: "clt_01ACME0000001",
      client_identifier: "acme",
      device_id: "fwd_01DEVICE00001",
      device_mode: "PERSONAL",
      sid: "fws_01PQSESSION01",
      token_use: "field",
      cnf: { jkt: device.jkt },
      iat: nowSec - 10,
      exp: nowSec + 600,
    });
    const sig = cryptoSign(null, Buffer.from(`${h}.${p}`, "ascii"), ml.privateKey);
    const token = `${h}.${p}.${encodeBase64Url(new Uint8Array(sig))}`;

    const proof = device.signProof({
      htm: "POST",
      htu: `${publicBaseUrl}/api/gate`,
      accessToken: token,
      nonce: verifier.nonce(),
      iat: nowSec,
    });
    const outcome = await verifier.verify(token, proof, "POST", "/api/gate");
    assert.equal(outcome.kind, "valid");
    if (outcome.kind === "valid") {
      assert.equal(outcome.principal.workerId, "fwu_01PQWORKER00001");
    }
  });

  it("returns unavailable (503) when JWKS cannot be fetched initially", async () => {
    const clock = new FakeClock(nowSec * 1000);
    const failingTransport: HttpTransport = {
      async send(): Promise<Result<TransportResponse, HttpClientError>> {
        return err({ kind: "connect", service: "idp", method: "GET", pathTemplate: "/.well-known/jwks.json", message: "ECONNREFUSED" });
      },
    };
    const client = new ServiceClient({
      name: "idp",
      baseUrl: issuer,
      transport: failingTransport,
      circuitBreaker: noCircuitBreaker(),
    });
    const jwks = new JwksCache({ client, jwksPath: "/.well-known/jwks.json", clock });
    const verifier = new FieldTokens({
      issuer,
      appCode,
      publicBaseUrl,
      jwks,
      nonces,
      clock,
    });
    const device = createTestDevice();
    const token = makeToken(device);
    const proof = device.signProof({
      htm: "GET",
      htu: `${publicBaseUrl}/api/loads`,
      accessToken: token,
      nonce: verifier.nonce(),
      iat: nowSec,
    });
    const outcome = await verifier.verify(token, proof, "GET", "/api/loads");
    assert.equal(outcome.kind, "unavailable");
  });

  it("rejects access token edge cases (nbf, iat future, sub prefix, invalid client_identifier, array aud, crit, unknown_kid)", async () => {
    const clock = new FakeClock(nowSec * 1000);
    const verifier = new FieldTokens({
      issuer,
      appCode,
      publicBaseUrl,
      jwks: JwksCache.fromStatic([rsaPubJwk]),
      nonces,
      clock,
    });
    const device = createTestDevice();

    assert.equal(
      outcomeToReason(
        await verifier.verifyAccessTokenOnly(makeToken(device, { claims: { nbf: nowSec + 120 } })),
      ),
      "not_yet_valid",
    );
    assert.equal(
      outcomeToReason(
        await verifier.verifyAccessTokenOnly(makeToken(device, { claims: { iat: nowSec + 120 } })),
      ),
      "iat",
    );
    assert.equal(
      outcomeToReason(
        await verifier.verifyAccessTokenOnly(makeToken(device, { claims: { sub: "prn_01NOTFIELD" } })),
      ),
      "sub",
    );
    assert.equal(
      outcomeToReason(
        await verifier.verifyAccessTokenOnly(makeToken(device, { claims: { sub: "fwu_" } })),
      ),
      "sub",
    );
    assert.equal(
      outcomeToReason(
        await verifier.verifyAccessTokenOnly(
          makeToken(device, { claims: { client_identifier: "bad client!" } }),
        ),
      ),
      "claims",
    );
    assert.equal(
      outcomeToReason(
        await verifier.verifyAccessTokenOnly(makeToken(device, { claims: { aud: [appCode] } })),
      ),
      "wrong_aud",
    );
    assert.equal(
      outcomeToReason(
        await verifier.verifyAccessTokenOnly(makeToken(device, { header: { crit: ["exp"] } })),
      ),
      "crit",
    );
    assert.equal(
      outcomeToReason(
        await verifier.verifyAccessTokenOnly(makeToken(device, { header: { kid: "missing-kid" } })),
      ),
      "unknown_kid",
    );
  });
});

// ---------------------------------------------------------------------------
// 4. HTTP Resolver + Middleware + CombinedContextResolver Integration Tests
// ---------------------------------------------------------------------------

describe("@seroni/auth — FieldWorkerContextResolver & dpopFieldMiddleware HTTP integration", () => {
  const issuer = "https://platform.example.test";
  const appCode = "yard-app";
  const publicBaseUrl = "https://yard.example.test";
  const nowSec = 1_767_268_800;

  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const rsaPubJwk: Jwk = {
    ...(rsa.publicKey.export({ format: "jwk" }) as Jwk),
    kid: "plat-1",
    alg: "RS256",
    use: "sig",
  };
  const cookieKeys = CookieKeys.generate("k1");
  const nonces = new FieldNonces(cookieKeys);

  const mintFieldToken = (
    device: TestFieldDevice,
    claimOverrides: Record<string, unknown> = {},
  ): string =>
    signRsaToken(
      { alg: "RS256", kid: "plat-1", typ: FIELD_TOKEN_TYPE },
      {
        iss: issuer,
        aud: appCode,
        sub: "fwu_01WORKER0000001",
        worker_code: "W100",
        name: "Sam Driver",
        client_id: "clt_01ACME0000001",
        client_identifier: "acme",
        device_id: "fwd_01DEVICE00001",
        device_mode: "PERSONAL",
        amr: ["pin"],
        sid: "fws_01SESSION0001",
        token_use: "field",
        cnf: { jkt: device.jkt },
        iat: nowSec - 30,
        exp: nowSec + 600,
        ...claimOverrides,
      },
      rsa.privateKey,
    );

  const mintApiToken = (): string =>
    signRsaToken(
      { alg: "RS256", kid: "plat-1", typ: "JWT" },
      {
        iss: issuer,
        aud: issuer,
        sub: "prn_01SERVICE00001",
        type: "SERVICE",
        clients: ["acme"],
        roles: ["yard:load:write"],
        token_use: "api",
        iat: nowSec - 30,
        exp: nowSec + 600,
      },
      rsa.privateKey,
    );

  it("handles full 401 USE_DPOP_NONCE -> retry -> 200 OK flow, PCR 403, Host-header immunity, and headers on every DPoP response", async () => {
    const clock = new FakeClock(nowSec * 1000);
    const jwks = JwksCache.fromStatic([rsaPubJwk]);
    const fieldTokens = new FieldTokens({
      issuer,
      appCode,
      publicBaseUrl,
      jwks,
      nonces,
      clock,
    });
    const fieldResolver = new FieldWorkerContextResolver({
      verifier: fieldTokens,
      permissionMapper: fieldPermissionsByDeviceMode(["yard:load:write"], ["yard:load:read"]),
      clientHeader: "X-Client-Id",
    });
    const bearerResolver = new BearerContextResolver({
      verifier: new JwtVerifier({ issuer, audience: issuer, jwks, clock }),
    });
    const sessionManager = new SessionManager(cookieSessionStore(cookieKeys, { clock }), { clock });
    const sessionResolver = new SessionContextResolver({
      sessions: new Sessions({ manager: sessionManager, cookies: new CookieNames(true), publicBaseUrl: "https://yard.example.test" }),
    });
    const combined = new CombinedContextResolver(bearerResolver, sessionResolver, fieldResolver);

    const compiled = compileApp({
      clock,
      resolver: combined,
      globalMiddleware: [dpopFieldMiddleware(fieldTokens)],
      routes: [
        route({
          method: "POST",
          path: "/api/loads",
          auth: { context: true, permission: permission("yard:load:write") },
          middleware: [requireFieldSource()],
          handler: (req, c) => {
            const fp = getFieldPrincipal(req);
            return json(200, {
              principal: c.ctx.principal?.id,
              client: c.ctx.client,
              application: c.ctx.application,
              workerCode: fp?.workerCode,
              deviceMode: fp?.deviceMode,
            });
          },
        }),
        route({
          method: "GET",
          path: "/api/loads",
          auth: { context: true, permission: permission("yard:load:read") },
          handler: (_req, c) => json(200, { client: c.ctx.client }),
        }),
      ],
    });
    assert.equal(compiled.ok, true);
    if (!compiled.ok) return;
    const tc = new TestClient(compiled.value.handler);
    const device = createTestDevice();
    const token = mintFieldToken(device);

    // 1. Initial request without nonce -> 401 USE_DPOP_NONCE + WWW-Authenticate + DPoP-Nonce
    const proof1 = device.signProof({
      htm: "POST",
      htu: `${publicBaseUrl}/api/loads`,
      accessToken: token,
      iat: nowSec,
    });
    const res1 = await tc.send({
      method: "POST",
      path: "/api/loads?batch=1",
      headers: {
        Authorization: `DPoP ${token}`,
        DPoP: proof1,
        // Spoofed Host header MUST be ignored in favor of publicBaseUrl
        Host: "evil.attacker.test",
      },
    });
    assert.equal(res1.status, 401);
    assert.equal(res1.headers.get("www-authenticate"), 'DPoP error="use_dpop_nonce"');
    const freshNonce = res1.headers.get("dpop-nonce");
    assert.ok(freshNonce && freshNonce.length === 32, "response must carry fresh DPoP-Nonce");
    const body1 = (await res1.json()) as { error: string };
    assert.equal(body1.error, "USE_DPOP_NONCE");

    // 2. Retry with returned DPoP-Nonce -> 200 OK + fresh DPoP-Nonce
    const proof2 = device.signProof({
      htm: "POST",
      htu: `${publicBaseUrl}/api/loads`,
      accessToken: token,
      nonce: freshNonce,
      iat: nowSec,
    });
    const res2 = await tc.send({
      method: "POST",
      path: "/api/loads?batch=1",
      headers: {
        Authorization: `DPoP ${token}`,
        DPoP: proof2,
        Host: "evil.attacker.test",
      },
    });
    assert.equal(res2.status, 200);
    assert.ok(res2.headers.get("dpop-nonce"));
    const body2 = (await res2.json()) as {
      principal: string;
      client: string;
      application: string;
      workerCode: string;
      deviceMode: string;
    };
    assert.equal(body2.principal, "fwu_01WORKER0000001");
    assert.equal(body2.client, "acme");
    assert.equal(body2.application, appCode);
    assert.equal(body2.workerCode, "W100");
    assert.equal(body2.deviceMode, "PERSONAL");

    // 3. Replaying proof2 -> 401 UNAUTHENTICATED + WWW-Authenticate: DPoP error="invalid_token" + DPoP-Nonce
    const resReplay = await tc.send({
      method: "POST",
      path: "/api/loads",
      headers: { Authorization: `DPoP ${token}`, DPoP: proof2 },
    });
    assert.equal(resReplay.status, 401);
    assert.equal(resReplay.headers.get("www-authenticate"), 'DPoP error="invalid_token"');
    assert.ok(resReplay.headers.get("dpop-nonce"));
    assert.equal(((await resReplay.json()) as { error: string }).error, "UNAUTHENTICATED");

    // 4. PCR token -> 403 PIN_CHANGE_REQUIRED + DPoP-Nonce (no WWW-Authenticate)
    const pcrToken = mintFieldToken(device, { pcr: true });
    const pcrProof = device.signProof({
      htm: "POST",
      htu: `${publicBaseUrl}/api/loads`,
      accessToken: pcrToken,
      nonce: freshNonce,
      iat: nowSec,
    });
    const resPcr = await tc.send({
      method: "POST",
      path: "/api/loads",
      headers: { Authorization: `DPoP ${pcrToken}`, DPoP: pcrProof },
    });
    assert.equal(resPcr.status, 403);
    assert.ok(resPcr.headers.get("dpop-nonce"));
    assert.equal(resPcr.headers.get("www-authenticate"), null);
    assert.equal(((await resPcr.json()) as { error: string }).error, "PIN_CHANGE_REQUIRED");

    // 5. Client selector: foreign client -> 403 CLIENT_NOT_PERMITTED + DPoP-Nonce; own client/id/_platform -> 200
    for (const allowedClient of ["acme", "clt_01ACME0000001", "_platform"]) {
      const pOk = device.signProof({
        htm: "POST",
        htu: `${publicBaseUrl}/api/loads`,
        accessToken: token,
        nonce: freshNonce,
        iat: nowSec,
      });
      const rOk = await tc.send({
        method: "POST",
        path: "/api/loads",
        headers: {
          Authorization: `DPoP ${token}`,
          DPoP: pOk,
          "X-Client-Id": allowedClient,
        },
      });
      assert.equal(rOk.status, 200, `expected 200 for client ${allowedClient}`);
    }
    const pForeign = device.signProof({
      htm: "POST",
      htu: `${publicBaseUrl}/api/loads`,
      accessToken: token,
      nonce: freshNonce,
      iat: nowSec,
    });
    const resForeign = await tc.send({
      method: "POST",
      path: "/api/loads",
      headers: {
        Authorization: `DPoP ${token}`,
        DPoP: pForeign,
        "X-Client-Id": "other-tenant",
      },
    });
    assert.equal(resForeign.status, 403);
    assert.ok(resForeign.headers.get("dpop-nonce"));
    assert.equal(((await resForeign.json()) as { error: string }).error, "CLIENT_NOT_PERMITTED");

    // 6. SHARED device gets yard:load:read but NOT yard:load:write (403 FORBIDDEN + DPoP-Nonce)
    const sharedToken = mintFieldToken(device, { device_mode: "SHARED" });
    const sharedPostProof = device.signProof({
      htm: "POST",
      htu: `${publicBaseUrl}/api/loads`,
      accessToken: sharedToken,
      nonce: freshNonce,
      iat: nowSec,
    });
    const resSharedPost = await tc.send({
      method: "POST",
      path: "/api/loads",
      headers: { Authorization: `DPoP ${sharedToken}`, DPoP: sharedPostProof },
    });
    assert.equal(resSharedPost.status, 403);
    assert.ok(resSharedPost.headers.get("dpop-nonce"));
    assert.equal(((await resSharedPost.json()) as { error: string }).error, "FORBIDDEN");

    const sharedGetProof = device.signProof({
      htm: "GET",
      htu: `${publicBaseUrl}/api/loads`,
      accessToken: sharedToken,
      nonce: freshNonce,
      iat: nowSec,
    });
    const resSharedGet = await tc.send({
      method: "GET",
      path: "/api/loads",
      headers: { Authorization: `DPoP ${sharedToken}`, DPoP: sharedGetProof },
    });
    assert.equal(resSharedGet.status, 200);

    // 7. Cross-scheme isolation: field token as Bearer -> 401; API token as DPoP -> 401; API bearer on requireFieldSource -> 403
    const fieldAsBearer = await tc.send({
      method: "POST",
      path: "/api/loads",
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(fieldAsBearer.status, 401);

    const apiToken = mintApiToken();
    const apiAsDpop = await tc.send({
      method: "POST",
      path: "/api/loads",
      headers: {
        Authorization: `DPoP ${apiToken}`,
        DPoP: device.signProof({
          htm: "POST",
          htu: `${publicBaseUrl}/api/loads`,
          accessToken: apiToken,
          nonce: freshNonce,
          iat: nowSec,
        }),
      },
    });
    assert.equal(apiAsDpop.status, 401);
    assert.equal(apiAsDpop.headers.get("www-authenticate"), 'DPoP error="invalid_token"');

    // Valid Bearer API token reaches route but requireFieldSource() refuses with 403 FORBIDDEN
    const bearerOnFieldRoute = await tc.send({
      method: "POST",
      path: "/api/loads",
      headers: { Authorization: `Bearer ${apiToken}` },
    });
    assert.equal(bearerOnFieldRoute.status, 403);

    // 8. Multiple DPoP headers -> 401 UNAUTHENTICATED + invalid_token
    const reqMulti = new Headers();
    reqMulti.set("Authorization", `DPoP ${token}`);
    reqMulti.append("DPoP", proof2);
    reqMulti.append("DPoP", proof1);
    const resMulti = await tc.send({
      method: "POST",
      path: "/api/loads",
      headers: reqMulti,
    });
    assert.equal(resMulti.status, 401);
    assert.equal(resMulti.headers.get("www-authenticate"), 'DPoP error="invalid_token"');

    // 9. Bad DPoP credential never falls back to a valid session cookie
    const putSess = await sessionManager.createSession(
      { id: "usr_01USER", kind: "USER", clients: ["acme"], applications: [], roles: [], scopes: [] },
      nowSec * 1000,
    );
    assert.equal(putSess.ok, true);
    if (!putSess.ok) return;
    const badDpopWithCookie = await tc.send({
      method: "GET",
      path: "/api/loads",
      headers: {
        Authorization: `DPoP ${token}`,
        // missing DPoP proof
        Cookie: `__Host-fw_session=${putSess.value}`,
      },
    });
    assert.equal(badDpopWithCookie.status, 401);
    assert.equal(badDpopWithCookie.headers.get("www-authenticate"), 'DPoP error="invalid_token"');
  });

  it("refuses DPoP scheme when field workers are disabled, supports default/mode permission helpers and 503 on failing permission resolver", async () => {
    const clock = new FakeClock(nowSec * 1000);
    const jwks = JwksCache.fromStatic([rsaPubJwk]);
    const bearerResolver = new BearerContextResolver({
      verifier: new JwtVerifier({ issuer, audience: issuer, jwks, clock }),
    });
    const sessionResolver = new SessionContextResolver({
      sessions: new Sessions({
        manager: new SessionManager(cookieSessionStore(cookieKeys, { clock }), { clock }),
        cookies: new CookieNames(true),
        publicBaseUrl: "https://yard.example.test",
      }),
    });
    const disabledCombined = new CombinedContextResolver(bearerResolver, sessionResolver);
    const disabledApp = compileApp({
      clock,
      resolver: disabledCombined,
      routes: [
        route({
          method: "GET",
          path: "/api/loads",
          auth: { context: true },
          handler: () => json(200, { ok: true }),
        }),
      ],
    });
    assert.equal(disabledApp.ok, true);
    if (!disabledApp.ok) return;
    const tcDisabled = new TestClient(disabledApp.value.handler);
    const resDisabled = await tcDisabled.send({
      method: "GET",
      path: "/api/loads",
      headers: { Authorization: "DPoP some-token", DPoP: "some-proof" },
    });
    assert.equal(resDisabled.status, 401);

    // Permission mapper unit assertions
    const dummyPrincipal = (deviceMode: string) => ({
      workerId: "fwu_1",
      workerCode: "W1",
      name: "W",
      clientId: "clt_1",
      clientIdentifier: "acme",
      appCode,
      deviceId: deviceMode === "UNENROLLED" ? "" : "fwd_1",
      deviceMode,
      amr: ["pin"],
      sessionId: "fws_1",
      expiresAt: (nowSec + 600) * 1000 as never,
      test: false,
      linkedPrincipalId: "",
      keyThumbprint: "jkt",
    });
    assert.deepEqual(fieldNoPermissions(dummyPrincipal("PERSONAL")), []);
    assert.deepEqual(fieldPermissionsAll("yard:load:read")(dummyPrincipal("SHARED")), ["yard:load:read"]);
    const byModes = fieldPermissionsByDeviceModes({
      PERSONAL: ["yard:load:write"],
      UNENROLLED: ["yard:load:read"],
    });
    assert.deepEqual(byModes(dummyPrincipal("PERSONAL")), ["yard:load:write"]);
    assert.deepEqual(byModes(dummyPrincipal("UNENROLLED")), ["yard:load:read"]);
    assert.deepEqual(byModes(dummyPrincipal("SHARED")), []); // fails closed

    // Async permission resolver failure -> 503 UNAVAILABLE + DPoP-Nonce
    const fieldTokens = new FieldTokens({
      issuer,
      appCode,
      publicBaseUrl,
      jwks,
      nonces,
      clock,
    });
    const failingPermApp = compileApp({
      clock,
      resolver: new FieldWorkerContextResolver({
        verifier: fieldTokens,
        permissionResolver: async () => err("db down"),
      }),
      globalMiddleware: [dpopFieldMiddleware(fieldTokens)],
      routes: [
        route({
          method: "GET",
          path: "/api/loads",
          auth: { context: true },
          handler: () => json(200, { ok: true }),
        }),
      ],
    });
    assert.equal(failingPermApp.ok, true);
    if (!failingPermApp.ok) return;
    const tcFail = new TestClient(failingPermApp.value.handler);
    const device = createTestDevice();
    const token = mintFieldToken(device);
    const proof = device.signProof({
      htm: "GET",
      htu: `${publicBaseUrl}/api/loads`,
      accessToken: token,
      nonce: fieldTokens.nonce(),
      iat: nowSec,
    });
    const res503 = await tcFail.send({
      method: "GET",
      path: "/api/loads",
      headers: { Authorization: `DPoP ${token}`, DPoP: proof },
    });
    assert.equal(res503.status, 503);
    assert.ok(res503.headers.get("dpop-nonce"));
    assert.equal(((await res503.json()) as { error: string }).error, "UNAVAILABLE");
  });
});

// ---------------------------------------------------------------------------
// 5. Backing Replay Stores: Redis & PostgreSQL
// ---------------------------------------------------------------------------

describe("@seroni/auth — Redis & PostgreSQL DPoP replay stores", () => {
  it("deduplicates (jkt, jti) atomically in PostgreSQL (fw_dpop_replay) and Redis", async () => {
    const clock = new FakeClock(1_767_268_800_000);

    // PostgreSQL sqlFieldReplayStore
    const pg = await acquireTestPostgres();
    try {
      const iso = await createIsolatedDatabase(pg.baseUrl);
      try {
        const mig = await runMigrations(iso.db, [FIELD_REPLAY_MIGRATION_SET]);
        assert.equal(mig.ok, true);

        const store = sqlFieldReplayStore(iso.db, { clock });
        const first = await store.remember("jkt-a", "jti-1", 60_000);
        assert.deepEqual(first, ok(true));

        const dup = await store.remember("jkt-a", "jti-1", 60_000);
        assert.deepEqual(dup, ok(false));

        const otherDevice = await store.remember("jkt-b", "jti-1", 60_000);
        assert.deepEqual(otherDevice, ok(true));

        // After expiry, same (jkt, jti) is accepted again and purgeExpired cleans up
        clock.advanceMs(61_000);
        const expiredReuse = await store.remember("jkt-a", "jti-1", 60_000);
        assert.deepEqual(expiredReuse, ok(true));

        const purged = await store.purgeExpired();
        assert.equal(purged.ok, true);
        if (purged.ok) assert.equal(purged.value, 1); // jkt-b:jti-1 purged
      } finally {
        await iso.drop();
      }
    } finally {
      pg.release();
    }

    // Redis redisFieldReplayStore
    const rd = await acquireTestRedis();
    try {
      const redis = rd.connect();
      try {
        const store = redisFieldReplayStore(redis, { prefix: `test:fw:dpop:${randomUUID()}:` });
        const r1 = await store.remember("jkt-r1", "jti-r1", 60_000);
        assert.deepEqual(r1, ok(true));

        const r2 = await store.remember("jkt-r1", "jti-r1", 60_000);
        assert.deepEqual(r2, ok(false));

        const r3 = await store.remember("jkt-r2", "jti-r1", 60_000);
        assert.deepEqual(r3, ok(true));
      } finally {
        await redis.close();
      }
    } finally {
      rd.release();
    }
  });
});
