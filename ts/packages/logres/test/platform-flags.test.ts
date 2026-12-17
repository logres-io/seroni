import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { ServiceClient, noCircuitBreaker, noRetry } from "@seroni/httpclient";
import { FakeClock, readConformanceJson } from "@seroni/testing";
import {
  PlatformClient,
  PlatformFlagsClient,
  evaluateClientExposedFlags,
  evaluateFlag,
  isValidFlagEnumValue,
  isValidFlagKey,
  parseFlagsSseEvents,
  type FlagDef,
  type FlagEvalContext,
  type FlagSnapshot,
  type FlagState,
} from "../src/index.ts";

interface FlagsEvaluationConformance {
  keyCases: Array<{ key: string; valid: boolean }>;
  enumValueCases: Array<{ value: string; valid: boolean }>;
  evalCases: Array<{
    name: string;
    flag: FlagDef;
    state: FlagState | null;
    evalCtx: FlagEvalContext;
    expect: { value: boolean | string; reason: string; ruleId: string };
  }>;
  exposedCases: Array<{
    name: string;
    flags: FlagDef[];
    snapshot: FlagSnapshot;
    evalCtx: FlagEvalContext;
    expect: Record<string, boolean | string>;
  }>;
}

describe("@seroni/logres — conformance/flags/evaluation.json", () => {
  const vec = readConformanceJson<FlagsEvaluationConformance>("flags/evaluation.json");

  it("passes all keyCases and enumValueCases", () => {
    for (const c of vec.keyCases) {
      assert.equal(isValidFlagKey(c.key), c.valid, `keyCase "${c.key}"`);
    }
    for (const c of vec.enumValueCases) {
      assert.equal(isValidFlagEnumValue(c.value), c.valid, `enumValueCase "${c.value}"`);
    }
  });

  it("passes all 28 evalCases in conformance/flags/evaluation.json", () => {
    for (const c of vec.evalCases) {
      const actual = evaluateFlag(c.flag, c.state, c.evalCtx);
      assert.equal(actual.value, c.expect.value, `${c.name}: value`);
      assert.equal(actual.reason, c.expect.reason, `${c.name}: reason`);
      assert.equal(actual.ruleId, c.expect.ruleId, `${c.name}: ruleId`);
    }
  });

  it("passes all exposedCases in conformance/flags/evaluation.json", () => {
    for (const c of vec.exposedCases) {
      const actual = evaluateClientExposedFlags(c.flags, c.snapshot, c.evalCtx);
      assert.equal(actual.revision, c.snapshot.revision, `${c.name}: revision`);
      assert.deepEqual(actual.flags, c.expect, `${c.name}: flags`);
    }
  });
});

describe("@seroni/logres — PlatformFlagsClient over mock HTTP platform", () => {
  let server: http.Server;
  let baseUrl = "";
  let revision = 1;
  let failSnapshot = false;
  let notModifiedHits = 0;
  let lastMutation: {
    method: string;
    pathname: string;
    onBehalfOf?: string;
    body: string;
  } | null = null;
  let lastSyncBody = "";

  before(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const u = new URL(req.url ?? "/", "http://127.0.0.1");
        const body = Buffer.concat(chunks).toString("utf8");

        if (req.method === "POST" && u.pathname === "/api/applications/orders/flags/sync") {
          lastSyncBody = body;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              applicationCode: "orders",
              created: 2,
              updated: 0,
              orphaned: 1,
              syncedKeys: ["locating.enabled", "routing.solver"],
              revision: String(revision),
            }),
          );
          return;
        }

        if (req.method === "GET" && u.pathname === "/api/applications/orders/flags/snapshot") {
          if (failSnapshot) {
            res.writeHead(503, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "UNAVAILABLE", message: "platform down" }));
            return;
          }
          const etag = `"${revision}"`;
          if (req.headers["if-none-match"] === etag) {
            notModifiedHits++;
            res.writeHead(304, { ETag: etag });
            res.end();
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json", ETag: etag });
          res.end(
            JSON.stringify({
              application: "orders",
              revision: String(revision),
              flags: [
                {
                  key: "locating.enabled",
                  valueType: "BOOL",
                  killed: false,
                  defaultValue: null,
                  salt: "s1",
                  clientOverrides: {
                    clt_0ACME: { clientIdentifier: "acme", locked: false, value: true },
                  },
                },
                {
                  key: "routing.solver",
                  valueType: "ENUM",
                  killed: false,
                  defaultValue: revision >= 2 ? "vroom" : "standard",
                  salt: "s1",
                },
              ],
            }),
          );
          return;
        }

        if (u.pathname.startsWith("/api/applications/orders/flags/")) {
          lastMutation = {
            method: req.method ?? "GET",
            pathname: u.pathname,
            onBehalfOf:
              typeof req.headers["x-on-behalf-of"] === "string"
                ? req.headers["x-on-behalf-of"]
                : undefined,
            body,
          };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("syncs flags, loads ETag snapshots (304 Not Modified), learns client aliases, survives refresh errors, evaluates exposed flags, and proxies mutations with X-On-Behalf-Of", async () => {
    revision = 1;
    failSnapshot = false;
    notModifiedHits = 0;

    const clock = FakeClock.atIso("2026-12-01T10:00:00Z");
    const platform = new PlatformClient({
      application: "orders",
      clock,
      httpClient: new ServiceClient({
        name: "platform",
        baseUrl,
        auth: { kind: "bearer", token: () => "svc-tok" },
        retry: noRetry(),
        circuitBreaker: noCircuitBreaker(),
      }),
    });

    const defs: readonly FlagDef[] = [
      {
        key: "locating.enabled",
        valueType: "BOOL",
        defaultValue: false,
        description: "Resolve addresses via Pinpoint",
        governance: "CLIENT_MANAGED",
        exposeToClient: true,
      },
      {
        key: "routing.solver",
        valueType: "ENUM",
        allowedValues: ["standard", "integral", "vroom"],
        defaultValue: "standard",
        lifecycle: "RELEASE",
        exposeToClient: false,
      },
    ];

    const flags = new PlatformFlagsClient({
      platform,
      definitions: defs,
      clock,
      staleThresholdMs: 60_000,
    });

    // Cold start before load: health is down, evaluation returns CODE_DEFAULT
    const health = flags.healthCheck();
    const ac = new AbortController();
    assert.equal((await health(ac.signal)).status, "down");
    assert.equal(flags.evaluateBool("locating.enabled", { client: "acme" }), false);

    // Sync definitions
    const syncRes = await flags.syncDefinitions();
    assert.equal(syncRes.ok, true);
    if (syncRes.ok) {
      assert.equal(syncRes.value.created, 2);
      assert.equal(syncRes.value.orphaned, 1);
      assert.deepEqual(syncRes.value.syncedKeys, ["locating.enabled", "routing.solver"]);
    }
    assert.equal(JSON.parse(lastSyncBody).flags.length, 2);

    // First snapshot load (200) -> learns acme -> clt_0ACME alias and health turns up
    const load1 = await flags.refresh();
    assert.equal(load1.ok, true);
    if (load1.ok) {
      assert.equal(load1.value.changed, true);
      assert.equal(load1.value.snapshot.revision, "1");
    }
    assert.equal(platform.canonicalClient("acme"), "clt_0ACME");
    assert.equal(flags.evaluateBool("locating.enabled", { client: "acme" }), true);
    assert.equal(flags.evaluateEnum("routing.solver", { client: "acme" }), "standard");
    assert.deepEqual(flags.evaluateClientExposed({ client: "acme" }), {
      revision: "1",
      flags: { "locating.enabled": true },
    });
    assert.equal((await health(ac.signal)).status, "up");

    // Second refresh with same revision -> 304 Not Modified
    const load2 = await flags.refresh();
    assert.equal(load2.ok, true);
    if (load2.ok) assert.equal(load2.value.changed, false);
    assert.equal(notModifiedHits, 1);

    // Revision bumps on platform -> 200 with updated value
    revision = 2;
    const load3 = await flags.refresh();
    assert.equal(load3.ok && load3.value.changed === true, true);
    assert.equal(flags.evaluateEnum("routing.solver", { client: "acme" }), "vroom");

    // Platform outage -> refresh returns err, but previous snapshot is still served (staleIfError)
    failSnapshot = true;
    const failed = await flags.refresh();
    assert.equal(failed.ok, false);
    assert.equal(flags.evaluateEnum("routing.solver", { client: "acme" }), "vroom");

    // Health check reports down once snapshot ages past staleThresholdMs
    clock.advanceMs(90_000);
    assert.equal((await health(ac.signal)).status, "down");

    // Management writes forward X-On-Behalf-Of and preserve boolean false
    const upd = await flags.updateFlag(
      "locating.enabled",
      { killed: false, setDefault: true, defaultValue: false },
      { onBehalfOf: "prn_op1" },
    );
    assert.equal(upd.ok, true);
    assert.equal(lastMutation?.method, "PATCH");
    assert.equal(lastMutation?.pathname, "/api/applications/orders/flags/locating.enabled");
    assert.equal(lastMutation?.onBehalfOf, "prn_op1");
    assert.deepEqual(JSON.parse(lastMutation!.body), { killed: false, defaultOverride: false });

    const setOv = await flags.setClientOverride(
      "locating.enabled",
      "acme",
      { setValue: true, value: false, locked: true },
      { onBehalfOf: "prn_op1" },
    );
    assert.equal(setOv.ok, true);
    assert.equal(lastMutation?.method, "PUT");
    assert.equal(lastMutation?.pathname, "/api/applications/orders/flags/locating.enabled/clients/acme");
    assert.deepEqual(JSON.parse(lastMutation!.body), { value: false, locked: true });

    const delOv = await flags.deleteClientOverride("locating.enabled", "acme", {
      onBehalfOf: "prn_op1",
    });
    assert.equal(delOv.ok, true);
    assert.equal(lastMutation?.method, "DELETE");

    const delOrphan = await flags.deleteOrphan("old.flag", { onBehalfOf: "prn_op1" });
    assert.equal(delOrphan.ok, true);
    assert.equal(lastMutation?.pathname, "/api/applications/orders/flags/old.flag");
  });

  it("parses SSE revision events cleanly", () => {
    const raw = [
      ": keepalive comment",
      "event: rev",
      'data: {"revision":"42"}',
      "",
      "event: heartbeat",
      'data: {"ok":true}',
      "",
      'data: {"revision":"43"}',
      "",
    ].join("\n");

    const events = parseFlagsSseEvents(raw);
    assert.deepEqual(events, [
      { event: "rev", revision: "42" },
      { event: "rev", revision: "43" },
    ]);
  });
});
