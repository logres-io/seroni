import assert from "node:assert/strict";
import { memoryLogger } from "@seroni/core";
import { test } from "node:test";
import { pagePolicy } from "@seroni/views";
import { buildUi, PUSH_SCRIPT, UiModule, UI_MODULE_ID } from "../src/index.ts";
import { built, document, testLook } from "./helpers.ts";

const ENVIRONMENTS = ["production", "staging", "", "local", "test"];
const base = pagePolicy();
if (!base.ok) throw new Error(base.error);
const BASE_POLICY = base.value;
const saved = { saved: { kind: "success", summary: "Saved." } } as const;

// The flash cookie is Secure unless APP_ENV says local or test (and the request is plain HTTP).
test("the flash cookie is Secure outside local and test", () => {
  for (const [env, secure] of Object.entries({ production: true, staging: true, "": true, local: false, test: false })) {
    const { ui } = built(env, { views: { flashes: saved } });
    const cookie = ui.views.flashCookie(new Request("http://localhost/"), "saved");
    assert.ok(cookie.ok);
    assert.equal(/;\s*Secure/.test(cookie.value), secure, `APP_ENV=${JSON.stringify(env)}`);
  }
});

// WithPushGateway (contract section 21 rules 5 and 6): the gateway's origin joins connect-src and every document
// loads fc-push.js; a URL outside the rule fails the build, in every environment.
test("the push gateway is checked when the module is built", async () => {
  const gateways: Record<string, string> = {
    "https://platform.example.com/api": "https://platform.example.com",
    "https://platform.example.com:8443/api": "https://platform.example.com:8443",
    "https://localhost:8443/api": "https://localhost:8443",
  };
  for (const env of ENVIRONMENTS) {
    for (const [gateway, origin] of Object.entries(gateways)) {
      const { ui } = built(env, { pushGateway: gateway });
      const { csp, body } = await document(ui);
      assert.equal(ui.pushGateway, gateway, `${env} ${gateway}`);
      assert.ok(csp.includes(`; connect-src 'self' ${origin}; frame-ancestors`), `${env} ${gateway}: ${csp}`);
      assert.ok(body.includes(`<script type="module" src="${ui.assets.url(PUSH_SCRIPT)}">`), `${env} ${gateway}`);
    }
    // no gateway: nothing changes, byte for byte
    for (const none of [{}, { pushGateway: "" }]) {
      const { ui } = built(env, none);
      const { csp, body } = await document(ui);
      assert.equal(ui.pushGateway, "");
      assert.equal(csp, BASE_POLICY);
      assert.ok(!body.includes(PUSH_SCRIPT));
    }
    for (const bad of [
      "platform.example.com/api", "/api", "https://platform.example.com/api/", "https://platform.example.com/api?x=1",
      "https://*.example.com/api", "https://user@platform.example.com/api", "https://platform.example.com/api; script-src *",
      "wss://platform.example.com/api", "http://", "http://platform.example.com/api/",
    ]) {
      const r = buildUi(env, memoryLogger(), { look: testLook, pushGateway: bad });
      assert.ok(!r.ok, `${env} ${bad}`);
      if (r.ok) continue;
      assert.equal(r.error.problems.length, 1);
      assert.equal(r.error.problems[0]?.module, UI_MODULE_ID);
      assert.ok(r.error.problems[0]?.message.includes("push gateway"), `${env} ${bad}`);
      // the message never repeats a URL with user-info
      if (bad.includes("@")) assert.ok(!r.error.problems[0]?.message.includes(bad));
    }
  }
});

// Contract section 21 rules 5 and 6: a plain-http gateway on a loopback host (a platform on the developer's own
// machine) is a gateway in local and test, with its origin in the policy and the script loaded. Everywhere else it
// fails the build.
test("a plain-http loopback gateway is taken in local and test only", async () => {
  const gateways: Record<string, string> = {
    "http://localhost:8080/api": "http://localhost:8080",
    "http://localhost/api": "http://localhost",
    "http://127.0.0.1:8080": "http://127.0.0.1:8080",
    "http://127.0.0.1:18080/tenants/acme/api": "http://127.0.0.1:18080",
  };
  for (const [gateway, origin] of Object.entries(gateways)) {
    for (const env of ["local", "test"]) {
      const { ui, logs } = built(env, { pushGateway: gateway });
      assert.equal(ui.pushGateway, gateway);
      assert.equal(ui.pushLoopback, true);
      assert.equal(logs.records.length, 0);
      const { csp, body } = await document(ui);
      assert.ok(csp.includes(`; connect-src 'self' ${origin}; frame-ancestors`), `${env} ${gateway}: ${csp}`);
      assert.ok(body.includes(`src="${ui.assets.url(PUSH_SCRIPT)}"`));
    }
    for (const env of ["production", "staging", ""]) {
      const r = buildUi(env, memoryLogger(), { look: testLook, pushGateway: gateway });
      assert.ok(!r.ok, `${env} ${gateway}`);
      if (r.ok) continue;
      const message = r.error.problems[0]?.message ?? "";
      assert.ok(message.includes("push gateway") && message.includes("local and test environments only"), `${env} ${gateway}: ${message}`);
    }
  }
  // an https gateway is not a loopback one, in any environment
  assert.equal(built("local", { pushGateway: "https://localhost:8443/api" }).ui.pushLoopback, false);
  // [::1] is no gateway anywhere: a page policy cannot name an IPv6 address
  for (const env of ["local", "test", "production", ""]) {
    for (const gateway of ["http://[::1]:8080/api", "http://[::1]/api", "https://[::1]:8443/api"]) {
      const r = buildUi(env, memoryLogger(), { look: testLook, pushGateway: gateway });
      assert.ok(!r.ok, `${env} ${gateway}`);
      if (r.ok) continue;
      const message = r.error.problems[0]?.message ?? "";
      assert.ok(message.includes("push gateway"));
      const local = env === "local" || env === "test";
      assert.equal(message.includes("write [::1] as localhost"), local, `${env} ${gateway}: ${message}`);
    }
  }
});

// A plain-http gateway on any other host cannot be a connect source in any environment. Outside local and test it
// fails the build; in local and test (a platform named inside a container network) the module warns once and goes on
// without a gateway, so pages use the polling bridge.
test("a plain-http gateway on another host is never used", async () => {
  for (const gateway of [
    "http://platform.example.com/api", "http://platform:8080/api", "http://localhost.example.com/api",
    "http://127.0.0.2:8080/api", "http://0.0.0.0:8080/api", "http://10.0.0.1:8080",
  ]) {
    for (const env of ["local", "test"]) {
      const { ui, logs } = built(env, { pushGateway: gateway });
      assert.equal(ui.pushGateway, "");
      assert.equal(ui.pushLoopback, false);
      assert.equal(logs.records.length, 1, `${env} ${gateway}`);
      assert.equal(logs.records[0]?.level, "warn");
      assert.ok(logs.records[0]?.msg.includes("the push gateway is plain http"));
      const { csp, body } = await document(ui);
      assert.ok(csp.includes("; connect-src 'self'; ") && !body.includes(PUSH_SCRIPT), `${env} ${gateway}`);
    }
    for (const env of ["production", "staging", ""]) {
      const r = buildUi(env, memoryLogger(), { look: testLook, pushGateway: gateway });
      assert.ok(!r.ok && r.error.problems[0]?.message.includes("push gateway"), `${env} ${gateway}`);
    }
  }
});

test("the environment comes from Boot.appEnv, once, at build", async () => {
  const declared = UiModule.declare({} as never);
  for (const [appEnv, loopbackOk] of [["local", true], ["test", true], ["production", false]] as const) {
    const boot = { appEnv, logger: memoryLogger() } as never;
    const r = declared.build(boot, { look: testLook, pushGateway: "http://localhost:8080/api" });
    assert.equal(r.ok, loopbackOk, appEnv);
  }
});

test("a gateway adds to the sources and scripts the application gave, once each", async () => {
  const { ui } = built("test", {
    pushGateway: "https://platform.example.com/api",
    views: { pagePolicy: { connectSources: ["https://platform.example.com", "https://api.example.org"] }, documentScripts: [PUSH_SCRIPT] },
  });
  const { csp, body } = await document(ui);
  assert.ok(csp.includes("; connect-src 'self' https://platform.example.com https://api.example.org; "), csp);
  assert.equal(body.split(`src="${ui.assets.url(PUSH_SCRIPT)}"`).length - 1, 1);
});
