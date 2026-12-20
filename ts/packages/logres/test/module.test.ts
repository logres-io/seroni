import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  App,
  formatStartupError,
  memoryEnvironment,
  memoryFileSystem,
  noopLogger,
  ok,
  type Configured,
} from "@seroni/core";
import { TestClient, compileApp } from "@seroni/http";
import type { HttpTransport, TransportResponse } from "@seroni/httpclient";
import {
  FlowCatalystModule,
  DispatchResults,
  computeSignatureHex,
  type FlowCatalystBuildOptions,
  type FlowCatalystDeclared,
} from "@seroni/logres";
import { FakeClock } from "@seroni/testing";

const SIGN = "signing-secret-hunter2";
const BEARER = "bearer-token-hunter3";
const CLIENT_SECRET = "client-secret-hunter4";
const clock = FakeClock.atIso("2026-12-17T10:00:00Z");

const BASE = [
  "flowcatalyst:",
  "  base-url: https://platform.example.test",
  "  application: orders",
  "  client-id: orders-sa",
  `  client-secret: ${CLIENT_SECRET}`,
  "  receivers:",
  `    signing-secret: ${SIGN}`,
  "",
].join("\n");

async function configure(
  yaml: string,
  env: Record<string, string> = {},
): Promise<{ ok: true; configured: Configured; mod: FlowCatalystDeclared } | { ok: false; text: string; problems: number }> {
  const app = App.declare({
    name: "fctest",
    fs: memoryFileSystem({ "config/application.yaml": yaml }),
    env: memoryEnvironment({ APP_ENV: "test", ...env }),
    logger: noopLogger(),
    clock,
  });
  const mod = app.module(FlowCatalystModule);
  const res = await app.configure();
  if (!res.ok) return { ok: false, text: formatStartupError(res.error), problems: res.error.problems.length };
  return { ok: true, configured: res.value, mod };
}

function platform(seen: string[]): HttpTransport {
  return {
    async send(req) {
      seen.push(`${req.method} ${new URL(req.url).pathname}`);
      const headers = new Map<string, readonly string[]>([["content-type", ["application/json"]]]);
      const body = req.url.endsWith("/oauth/token")
        ? { access_token: "platform-token", expires_in: 3600, token_type: "Bearer" }
        : {};
      return ok<TransportResponse>({ status: 200, headers, body: new TextEncoder().encode(JSON.stringify(body)) });
    },
  };
}

const opts = (seen: string[], more: Partial<FlowCatalystBuildOptions> = {}): FlowCatalystBuildOptions => ({
  transport: platform(seen),
  ...more,
});

describe("FlowCatalystModule", () => {
  it("reads defaults and builds a platform client, receivers and routes", async () => {
    const c = await configure(BASE);
    if (!c.ok) return assert.fail(c.text);
    const built = c.mod.build(c.configured.boot, opts([]));
    assert.equal(built.ok, true, built.ok ? "" : formatStartupError(built.error));
    if (!built.ok) return;
    assert.equal(built.value.enabled, true);
    assert.equal(built.value.platform.application, "orders");
    assert.equal(built.value.receivers.prefix, "/fc");
    assert.deepEqual(
      built.value.routes.map((r) => r.path).sort(),
      ["/fc/dispatch", "/fc/dispatch/:endpoint", "/fc/scheduled-jobs"],
    );
    const st = c.configured.config.statuses();
    assert.equal(st.find((s) => s.key === "flowcatalyst.timeout")?.value, "PT30S");
    assert.equal(st.find((s) => s.key === "flowcatalyst.receivers.require-signature")?.value, "true");
    assert.equal(st.find((s) => s.key === "flowcatalyst.receivers.job-lock-lease")?.value, "PT10M");
    const dump = JSON.stringify(st);
    for (const secret of [SIGN, CLIENT_SECRET]) assert.equal(dump.includes(secret), false);
  });

  it("the receivers refuse an unsigned and a badly signed delivery, and accept a good signature", async () => {
    const yaml = BASE.replace(`    signing-secret: ${SIGN}\n`, `    signing-secret: ${SIGN}\n    bearer-token: ${BEARER}\n    path: /hooks\n`);
    const c = await configure(yaml);
    if (!c.ok) return assert.fail(c.text);
    const built = c.mod.build(c.configured.boot, opts([]));
    if (!built.ok) return assert.fail(formatStartupError(built.error));
    built.value.receivers.onDispatch("orders:billing:invoice:created", async () => DispatchResults.ack());
    built.value.receivers.setReady(true);
    const app = compileApp({ routes: built.value.routes, clock });
    if (!app.ok) return assert.fail("compile");
    const tc = new TestClient(app.value.handler);
    const body = JSON.stringify({ hello: "world" });
    const ts = "2026-12-17T10:00:00.000Z";
    const unsigned = await tc.send({ method: "POST", path: "/hooks/dispatch", body, headers: { "content-type": "application/json" } });
    assert.equal(unsigned.status, 401);
    const bad = await tc.send({
      method: "POST",
      path: "/hooks/dispatch",
      body,
      headers: {
        "content-type": "application/json",
        "X-Logres-Signature": "0".repeat(64),
        "X-Logres-Timestamp": ts,
        Authorization: `Bearer ${BEARER}`,
      },
    });
    assert.equal(bad.status, 401);
    const noBearer = await tc.send({
      method: "POST",
      path: "/hooks/dispatch",
      body,
      headers: {
        "content-type": "application/json",
        "X-Logres-Signature": computeSignatureHex(SIGN, ts, body),
        "X-Logres-Timestamp": ts,
      },
    });
    assert.equal(noBearer.status, 401);
    const good = await tc.send({
      method: "POST",
      path: "/hooks/dispatch",
      body,
      headers: {
        "content-type": "application/json",
        "X-Logres-Signature": computeSignatureHex(SIGN, ts, body),
        "X-Logres-Timestamp": ts,
        Authorization: `Bearer ${BEARER}`,
      },
    });
    // the gate let it through; the delivery then lacks the dispatch headers
    assert.equal(good.status, 400);
    assert.equal((await good.text()).includes(SIGN), false);
  });

  it("require-signature defaults to true: with no signing secret every delivery is refused even before start-up refuses the handlers", async () => {
    const c = await configure(BASE.replace(`    signing-secret: ${SIGN}\n`, "    path: /fc\n"));
    if (!c.ok) return assert.fail(c.text);
    const built = c.mod.build(c.configured.boot, opts([]));
    if (!built.ok) return assert.fail(formatStartupError(built.error));
    built.value.receivers.onDispatch("orders:billing:invoice:created", async () => DispatchResults.ack());
    built.value.receivers.setReady(true);
    const app = compileApp({ routes: built.value.routes, clock });
    if (!app.ok) return assert.fail("compile");
    const r = await new TestClient(app.value.handler).send({ method: "POST", path: "/fc/dispatch", body: "{}", headers: { "content-type": "application/json" } });
    assert.equal(r.status, 401);
  });

  it("require-signature false lets an unsigned delivery past the gate", async () => {
    const c = await configure(BASE.replace("  receivers:\n", "  receivers:\n    require-signature: false\n"));
    if (!c.ok) return assert.fail(c.text);
    const built = c.mod.build(c.configured.boot, opts([]));
    if (!built.ok) return assert.fail(formatStartupError(built.error));
    built.value.receivers.onDispatch("orders:billing:invoice:created", async () => DispatchResults.ack());
    built.value.receivers.setReady(true);
    const app = compileApp({ routes: built.value.routes, clock });
    if (!app.ok) return assert.fail("compile");
    const r = await new TestClient(app.value.handler).send({ method: "POST", path: "/fc/dispatch", body: "{}", headers: { "content-type": "application/json" } });
    assert.equal(r.status, 400);
  });

  it("env overrides YAML; the platform base URL and client reach the token endpoint", async () => {
    const seen: string[] = [];
    const c = await configure(BASE, { FLOWCATALYST_APPLICATION: "billing" });
    if (!c.ok) return assert.fail(c.text);
    const built = c.mod.build(c.configured.boot, opts(seen));
    if (!built.ok) return assert.fail(formatStartupError(built.error));
    assert.equal(built.value.platform.application, "billing");
    const code = await built.value.sync(["--dry-run"]);
    assert.equal(code, 0);
    const bad = await built.value.sync(["--wat"]);
    assert.equal(bad, 2);
  });

  it("disabled: nothing is required, no routes, sync exits 2", async () => {
    const c = await configure("flowcatalyst:\n  enabled: false\n");
    if (!c.ok) return assert.fail(c.text);
    const built = c.mod.build(c.configured.boot, opts([]));
    assert.equal(built.ok, true);
    if (!built.ok) return;
    assert.equal(built.value.enabled, false);
    assert.deepEqual(built.value.routes, []);
    assert.equal(await built.value.sync([]), 2);
  });

  it("refuses every missing key while enabled, together", async () => {
    const c = await configure("");
    if (!c.ok) return assert.fail(c.text);
    const built = c.mod.build(c.configured.boot, opts([]));
    assert.equal(built.ok, false);
    if (!built.ok) {
      const t = formatStartupError(built.error);
      for (const k of ["base-url", "application", "client-id", "client-secret"]) {
        assert.match(t, new RegExp(`flowcatalyst\\.${k}': required while flowcatalyst\\.enabled is true`));
      }
      assert.equal(built.error.problems.length, 4);
    }
  });

  it("refuses bad values: ranges, path, target URL, application; unknown key; never echoing a secret", async () => {
    const bad = [
      "flowcatalyst:",
      "  base-url: ftp://x",
      "  application: Orders",
      "  client-id: sa",
      `  client-secret: ${CLIENT_SECRET}`,
      "  subscription-target-base-url: nope",
      "  timeout: 0s",
      "  outbox:",
      "    stale-after: 0s",
      "  receivers:",
      "    path: hooks/",
      "    job-lock-lease: 500ms",
      "    completion-retry-delay: 2m",
      "    dispatch-timeout: 0s",
      "    dispatch:",
      "      signing-secret: other-hunter5",
      "  extra: 1",
      "",
    ].join("\n");
    const c = await configure(bad);
    assert.equal(c.ok, false);
    if (!c.ok) {
      assert.match(c.text, /flowcatalyst\.timeout' .*must be positive/);
      assert.match(c.text, /flowcatalyst\.outbox\.stale-after' .*must be positive/);
      assert.match(c.text, /flowcatalyst\.receivers\.path' .*must be a path of literal segments/);
      assert.match(c.text, /receivers\.job-lock-lease' .*must be 1s to 24h/);
      assert.match(c.text, /receivers\.completion-retry-delay' .*must be 0s to 1m/);
      assert.match(c.text, /flowcatalyst\.extra' .*unknown key: component 'flowcatalyst'/);
      assert.equal(c.text.includes(CLIENT_SECRET) || c.text.includes("hunter5"), false);
      assert.equal(c.problems >= 6, true);
    }
    const ok1 = await configure(
      bad
        .replace("timeout: 0s", "timeout: 5s")
        .replace("stale-after: 0s", "stale-after: 1m")
        .replace("path: hooks/", "path: /fc")
        .replace("job-lock-lease: 500ms", "job-lock-lease: 1s")
        .replace("completion-retry-delay: 2m", "completion-retry-delay: 0s")
        .replace("dispatch-timeout: 0s", "dispatch-timeout: 1s")
        .replace("  extra: 1\n", ""),
    );
    if (!ok1.ok) return assert.fail(ok1.text);
    const built = ok1.mod.build(ok1.configured.boot, opts([]));
    assert.equal(built.ok, false);
    if (!built.ok) {
      const t = formatStartupError(built.error);
      assert.match(t, /flowcatalyst\.base-url': must be an absolute http or https URL/);
      assert.match(t, /flowcatalyst\.application': must match/);
      assert.match(t, /flowcatalyst\.subscription-target-base-url': must be an absolute http or https URL/);
      assert.equal(t.includes("hunter5") || t.includes(CLIENT_SECRET), false);
    }
  });
});
