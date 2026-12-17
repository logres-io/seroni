import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { ServiceClient, noCircuitBreaker, noRetry } from "@seroni/httpclient";
import { ProcessRegistry } from "@seroni/process";
import { acmeSpec, fulfilmentSpec, richBuilder, tripSpec, unwrap } from "../../process/test/fixtures.ts";
import { PlatformClient, type DefinitionsCatalog } from "../src/index.ts";
import {
  ProcessManagerClient,
  declareProcessManagers,
  parseScenarioCandidates,
  processCatalogEntry,
  type ProcessScenario,
} from "../src/process/index.ts";

interface Recorded {
  method: string;
  url: string;
  auth: string | undefined;
  body: unknown;
}

describe("registration with a local platform", () => {
  let server: http.Server;
  let baseUrl = "";
  let recorded: Recorded[] = [];
  let reply: { status: number; body: unknown } = { status: 200, body: {} };

  before(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        recorded.push({
          method: req.method ?? "",
          url: req.url ?? "",
          auth: req.headers.authorization,
          body: text.length > 0 ? JSON.parse(text) : undefined,
        });
        res.writeHead(reply.status, { "Content-Type": "application/json" });
        res.end(reply.status === 204 ? "" : JSON.stringify(reply.body));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  beforeEach(() => {
    recorded = [];
    reply = { status: 200, body: { created: 1, updated: 0, deleted: 0 } };
  });

  function platformFor(application: string): PlatformClient {
    return new PlatformClient({
      application,
      subscriptionTargetBaseUrl: "https://app.example.test",
      httpClient: new ServiceClient({
        name: "platform",
        baseUrl,
        auth: { kind: "bearer", token: () => "svc-tok" },
        retry: noRetry(),
        circuitBreaker: noCircuitBreaker(),
      }),
    });
  }

  it("declareProcessManagers adds each diagram to the catalog, and the sync sends it as Go's does", async () => {
    const registry = new ProcessRegistry();
    assert.equal(registry.register(fulfilmentSpec()).ok, true);
    assert.equal(registry.register(acmeSpec()).ok, true);
    const catalog = declareProcessManagers({ application: "acme-int" }, registry);

    const report = unwrap(await platformFor("acme-int").sync(catalog));
    assert.equal(report.ok, true);
    const sent = recorded.filter((r) => r.url.endsWith("/processes/sync"));
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.method, "POST");
    assert.equal(sent[0]?.url, "/api/applications/acme-int/processes/sync");
    assert.equal(sent[0]?.auth, "Bearer svc-tok");
    assert.deepEqual(sent[0]?.body, {
      processes: [
        {
          code: "acme-int:fulfil:acme-qa",
          name: "Acme QA Fulfilment",
          body: acmeSpec().mermaid,
          diagramType: "mermaid",
          tags: ["process-manager", "scenario:fulfil:orders:fulfilment-lifecycle"],
        },
        {
          code: "acme-int:fulfil:acme-qa-fulfilment",
          name: "Acme QA-Hold Fulfilment",
          body: fulfilmentSpec().mermaid,
          diagramType: "mermaid",
          tags: ["process-manager", "scenario:fulfil:orders:fulfilment-lifecycle"],
        },
      ],
    });
  });

  it("a dry run sends nothing; a manager outside the application is a catalog problem", async () => {
    const registry = new ProcessRegistry();
    registry.register(tripSpec());
    const dry = unwrap(
      await platformFor("haul").sync(declareProcessManagers({ application: "haul" }, registry), { mode: "DRY_RUN" }),
    );
    assert.equal(dry.categories.find((c) => c.category === "processes")?.status, "WOULD_SYNC");
    assert.equal(recorded.length, 0);

    const wrongApp = await platformFor("acme-int").sync(declareProcessManagers({ application: "acme-int" }, registry));
    assert.equal(wrongApp.ok, false);
    assert.ok(JSON.stringify(wrongApp).includes("must start with application 'acme-int'"));
    assert.equal(recorded.length, 0);
  });

  it("keeps the catalog's own processes and does not replace a code it already lists", () => {
    const registry = new ProcessRegistry();
    registry.register(acmeSpec());
    const own = { code: "acme-int:fulfil:acme-qa", name: "Hand written", body: "stateDiagram-v2\n" };
    const other = { code: "acme-int:other:thing", name: "Other" };
    const catalog: DefinitionsCatalog = { application: "acme-int", processes: [other, own], flags: [] };
    const out = declareProcessManagers(catalog, registry);
    assert.deepEqual(out.processes, [other, own]);
    assert.deepEqual(out.flags, []);
    assert.equal(catalog.processes?.length, 2);

    const added = declareProcessManagers({ application: "acme-int", processes: [other] }, registry);
    assert.deepEqual(
      added.processes?.map((p) => p.code),
      ["acme-int:other:thing", "acme-int:fulfil:acme-qa"],
    );
  });

  it("a platform refusal of the processes category is reported with its code", async () => {
    reply = { status: 400, body: { error: "VALIDATION", message: "bad diagram" } };
    const registry = new ProcessRegistry();
    registry.register(acmeSpec());
    const report = unwrap(await platformFor("acme-int").sync(declareProcessManagers({ application: "acme-int" }, registry)));
    assert.equal(report.ok, false);
    const cat = report.categories.find((c) => c.category === "processes");
    assert.equal(cat?.status, "FAILED");
  });

  it("the catalog entry has the description when the spec has one, and the scenario tag only with a scenario", () => {
    const withDesc = unwrap(richBuilder().build());
    assert.deepEqual(processCatalogEntry(withDesc), {
      code: "acme:flow:rich",
      name: "Rich flow",
      description: "A rich <flow> & more",
      body: withDesc.mermaid,
      diagramType: "mermaid",
      tags: ["process-manager", "scenario:acme:flow:sc"],
    });
    const noScenario = unwrap(
      richBuilder().scenario("").build(),
    );
    assert.deepEqual(processCatalogEntry(noScenario).tags, ["process-manager"]);
  });

  it("the registry refuses a duplicate code and lists definitions by code", () => {
    const registry = new ProcessRegistry();
    assert.equal(registry.register(fulfilmentSpec()).ok, true);
    assert.equal(registry.register(acmeSpec()).ok, true);
    assert.deepEqual(registry.register(acmeSpec()), { ok: false, error: 'duplicate process manager "acme-int:fulfil:acme-qa"' });
    assert.deepEqual(
      registry.definitions().map((d) => d.code),
      ["acme-int:fulfil:acme-qa", "acme-int:fulfil:acme-qa-fulfilment"],
    );
    assert.equal(registry.get("acme-int:fulfil:acme-qa")?.name, "Acme QA Fulfilment");
    assert.equal(registry.get("nope"), undefined);
  });

  describe("Scenario declarations and client bindings", () => {
    const scenario: ProcessScenario = {
      code: "fulfil:orders:fulfilment-lifecycle",
      name: "Fulfilment lifecycle",
      description: "Coordinates picking and delivery.",
      inputEventTypes: ["fulfil:orders:order:released"],
      allowedDispatchCodes: ["warehouse:pick-order"],
      defaultManagerCode: "fulfil:orders:standard-fulfilment",
    };

    it("syncScenarios posts the declarations", async () => {
      const c = new ProcessManagerClient(platformFor("fulfil"));
      const r = await c.syncScenarios("fulfil", [scenario]);
      assert.equal(r.ok, true);
      assert.equal(recorded[0]?.method, "POST");
      assert.equal(recorded[0]?.url, "/api/applications/fulfil/process-scenarios/sync");
      assert.deepEqual(recorded[0]?.body, { scenarios: [scenario] });
    });

    it("listCandidates reads the active binding, the draining counts and the candidates", async () => {
      reply = {
        status: 200,
        body: {
          scenario,
          clientId: "clt_acme",
          activeManagerId: "pmm_2",
          activeManagerCode: "acme-int:fulfil:acme-qa-fulfilment",
          isDefault: false,
          boundBy: "usr_1",
          boundAt: "2026-12-11T10:00:00Z",
          draining: [{ managerId: "pmm_1", managerCode: "fulfil:orders:standard-fulfilment", activeInstances: 12 }],
          candidates: [
            {
              managerId: "pmm_1", managerCode: "fulfil:orders:standard-fulfilment", name: "Standard",
              ownerApplication: "fulfil", ownerApplicationType: "APPLICATION", executorKind: "REMOTE_HTTP",
              scope: "DEFAULT", liveVersion: 3, active: false, mermaid: "stateDiagram-v2\n",
            },
          ],
        },
      };
      const r = unwrap(await new ProcessManagerClient(platformFor("fulfil")).listCandidates(scenario.code, "clt_acme"));
      assert.equal(recorded[0]?.method, "GET");
      const url = new URL(recorded[0]?.url ?? "", "http://x");
      assert.equal(decodeURIComponent(url.pathname), "/api/process-managers/scenarios/fulfil:orders:fulfilment-lifecycle/candidates");
      assert.equal(url.searchParams.get("clientId"), "clt_acme");
      assert.equal(r.isDefault, false);
      assert.equal(r.activeManagerCode, "acme-int:fulfil:acme-qa-fulfilment");
      assert.deepEqual(r.draining, [{ managerId: "pmm_1", managerCode: "fulfil:orders:standard-fulfilment", activeInstances: 12 }]);
      assert.equal(r.candidates[0]?.scope, "DEFAULT");
      assert.equal(r.candidates[0]?.liveVersion, 3);
      assert.equal(r.scenario.defaultManagerCode, "fulfil:orders:standard-fulfilment");
    });

    it("an empty or odd response reads as an empty answer, not a crash", () => {
      const r = parseScenarioCandidates(null);
      assert.deepEqual(r.candidates, []);
      assert.deepEqual(r.draining, []);
      assert.equal(r.isDefault, false);
      assert.equal(parseScenarioCandidates({ candidates: "x", draining: [1] }).draining[0]?.activeInstances, 0);
    });

    it("setScenarioBinding puts the manager code, clearScenarioBinding deletes", async () => {
      const c = new ProcessManagerClient(platformFor("fulfil"));
      reply = { status: 204, body: undefined };
      assert.equal((await c.setScenarioBinding("clt_acme", scenario.code, "acme-int:fulfil:acme-qa-fulfilment")).ok, true);
      assert.equal((await c.clearScenarioBinding("clt_acme", scenario.code)).ok, true);
      assert.equal(recorded[0]?.method, "PUT");
      assert.equal(decodeURIComponent(recorded[0]?.url ?? ""), "/api/clients/clt_acme/process-scenarios/fulfil:orders:fulfilment-lifecycle");
      assert.deepEqual(recorded[0]?.body, { managerCode: "acme-int:fulfil:acme-qa-fulfilment" });
      assert.equal(recorded[1]?.method, "DELETE");
    });

    it("a refusal comes back as a classified platform error", async () => {
      reply = { status: 404, body: { error: "NOT_FOUND", message: "no such scenario" } };
      const r = await new ProcessManagerClient(platformFor("fulfil")).listCandidates("a:b:c", "clt_1");
      assert.equal(r.ok, false);
      if (!r.ok) assert.equal(r.error.kind, "not_found");
    });
  });
});
