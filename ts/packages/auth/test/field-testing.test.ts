import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { permission, type Context } from "@seroni/core";
import { TestClient, compileApp, json, route } from "@seroni/http";
import { FakeClock } from "@seroni/testing";
import {
  CookieKeys,
  FieldNonces,
  FieldTestDevice,
  FieldTestProvider,
  FieldTokens,
  FieldWorkerContextResolver,
  JwksCache,
  dpopFieldMiddleware,
  fieldPermissionsByDeviceMode,
  fieldRequest,
  getFieldPrincipal,
  nonceFrom,
  requireFieldSource,
  type FieldTestPrincipal,
} from "../src/index.ts";

const NOW_MS = 1_767_268_800_000;
const BASE = "https://app.example.test";

function setup() {
  const clock = new FakeClock(NOW_MS);
  const provider = new FieldTestProvider({ clock, audience: "yard" });
  const verifier = new FieldTokens({
    issuer: provider.issuer,
    appCode: "yard",
    publicBaseUrl: BASE,
    jwks: JwksCache.fromStatic(provider.jwks()),
    nonces: new FieldNonces(CookieKeys.generate("k1")),
    clock,
  });
  const resolver = new FieldWorkerContextResolver({
    verifier,
    permissionMapper: fieldPermissionsByDeviceMode(["yard:load:write"], ["yard:load:read"]),
  });
  const seen: Context[] = [];
  const compiled = compileApp({
    clock,
    resolver,
    globalMiddleware: [dpopFieldMiddleware(verifier)],
    routes: [
      route({
        method: "POST",
        path: "/api/loads",
        auth: { context: true, permission: permission("yard:load:write") },
        middleware: [requireFieldSource()],
        handler: (req, c) => (seen.push(c.ctx), json(200, { worker: getFieldPrincipal(req)?.workerCode, client: c.ctx.client })),
      }),
    ],
  });
  assert.ok(compiled.ok);
  const device = new FieldTestDevice({ clock });
  return { clock, provider, verifier, device, seen, tc: new TestClient(compiled.value.handler) };
}

describe("field test support (contract 15.8)", () => {
  it("fieldRequest returns headers a real route accepts, with defaults and overrides", async () => {
    const { provider, verifier, device, tc } = setup();
    const headers = fieldRequest({ verifier, provider, device, appEnv: "test" }, "POST", "/api/loads?x=1", {
      workerCode: "W777",
    });
    assert.match(headers["Authorization"] ?? "", /^DPoP /);
    const res = await tc.send({ method: "POST", path: "/api/loads?x=1", headers });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(await res.json(), { worker: "W777", client: "test-client" });
  });

  it("who is signed in as the worker is the Context's actor; the worker stays the principal", async () => {
    const { provider, verifier, device, seen, tc } = setup();
    const ask = async (principal: FieldTestPrincipal): Promise<unknown> => {
      const headers = fieldRequest({ verifier, provider, device, appEnv: "test" }, "POST", "/api/loads", principal);
      assert.equal((await tc.send({ method: "POST", path: "/api/loads", headers })).status, 200);
      return [seen.at(-1)?.principal?.id, seen.at(-1)?.actor];
    };
    const actor = { id: "fwu_SUPER", type: "field_worker", name: "Sue" };
    assert.deepEqual(await ask({ actor }), ["fwu_TEST1", actor]);
    assert.deepEqual(await ask({}), ["fwu_TEST1", undefined]);
  });

  it("is refused outside APP_ENV test", () => {
    const { provider, verifier, device } = setup();
    assert.throws(() => fieldRequest({ verifier, provider, device, appEnv: "local" }, "GET", "/x"), /APP_ENV is 'test'/);
  });

  it("the nonce round trip works: a first request without one gets the nonce in its 401", async () => {
    const { provider, verifier, device, tc } = setup();
    const token = provider.fieldTokenFor(device);
    const first = await tc.send({
      method: "POST",
      path: "/api/loads",
      headers: { Authorization: `DPoP ${token}`, DPoP: device.proof("POST", `${BASE}/api/loads`, "", token) },
    });
    assert.equal(first.status, 401);
    const nonce = nonceFrom(first.headers);
    assert.ok(nonce);
    const retry = await tc.send({
      method: "POST",
      path: "/api/loads",
      headers: { Authorization: `DPoP ${token}`, DPoP: device.proof("POST", `${BASE}/api/loads`, nonce, token) },
    });
    assert.equal(retry.status, 200);
    assert.equal(verifier.nonce(), nonce);
  });

  it("each proof option breaks exactly its rule", async () => {
    const { provider, verifier, device, tc } = setup();
    const token = provider.fieldTokenFor(device);
    const nonce = verifier.nonce();
    const url = `${BASE}/api/loads`;
    const send = async (proof: string, tok = token): Promise<number> =>
      (await tc.send({ method: "POST", path: "/api/loads", headers: { Authorization: `DPoP ${tok}`, DPoP: proof } })).status;

    const other = new FieldTestDevice();
    assert.equal(await send(device.proof("POST", url, nonce, token, { signedBy: other })), 401, "another key");
    assert.equal(await send(device.proof("POST", url, nonce, token, { tamperedSignature: true })), 401);
    assert.equal(await send(device.proof("POST", url, nonce, token, { htm: "GET" })), 401);
    assert.equal(await send(device.proof("POST", url, nonce, token, { htu: `${BASE}/api/other` })), 401);
    assert.equal(await send(device.proof("POST", url, nonce, token, { ath: "AAAA" })), 401);
    assert.equal(await send(device.proof("POST", url, nonce, token, { withoutJti: true })), 401);
    assert.equal(await send(device.proof("POST", url, nonce, token, { jwkMembers: { d: "x" } })), 401);
    assert.equal(await send(device.proof("POST", url, nonce, token, { header: { typ: "JWT" } })), 401);
    assert.equal(await send(device.proof("POST", url, nonce, token, { iat: 1 })), 401, "stale iat");
    assert.equal(await send(device.proof("POST", url, "", token)), 401, "no nonce");
    assert.equal(await send(device.proof("POST", url, nonce, token, { withoutNonce: true })), 401);

    const jti = "replayed-once";
    assert.equal(await send(device.proof("POST", url, nonce, token, { jti })), 200);
    assert.equal(await send(device.proof("POST", url, nonce, token, { jti })), 401, "replay");

    // a token bound to another device
    const bound = provider.fieldTokenFor(other);
    assert.equal(await send(device.proof("POST", url, nonce, bound), bound), 401);
  });

  it("token claims: overrides, removal with null, linked_principal_id only when set", () => {
    const { provider, verifier, device } = setup();
    const claimsOf = (t: string): Record<string, unknown> =>
      JSON.parse(Buffer.from(t.split(".")[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
    const c = claimsOf(provider.fieldToken({ worker_code: "W9", name: null }));
    assert.equal(c["worker_code"], "W9");
    assert.equal("name" in c, false);
    assert.equal(c["token_use"], "field");
    assert.equal(c["aud"], "yard");
    const h = fieldRequest({ verifier, provider, device, appEnv: "test" }, "GET", "/x", { linkedPrincipalId: "prn_1", test: true });
    const withLink = claimsOf(h["Authorization"]!.slice(5));
    assert.equal(withLink["linked_principal_id"], "prn_1");
    assert.equal(withLink["test"], true);
    assert.equal(withLink["aud"], "yard");
    const h2 = fieldRequest({ verifier, provider, device, appEnv: "test" }, "GET", "/x");
    assert.equal("linked_principal_id" in claimsOf(h2["Authorization"]!.slice(5)), false);
  });
});
