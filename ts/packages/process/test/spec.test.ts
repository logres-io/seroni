import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decisionRequest } from "../src/testkit.ts";
import { Decision, defineProcess, formatGoDuration } from "../src/index.ts";
import {
  EMOJI,
  PUA,
  acmeSpec,
  fulfilmentSpec,
  golden,
  goJsonEscape,
  richBuilder,
  tripSpec,
  unwrap,
} from "./fixtures.ts";

describe("go/process TestSpecBuildMermaidAndHandleDecision", () => {
  it("builds, draws the exact diagram Go draws, exports valid graph JSON, answers a start event", async () => {
    const spec = tripSpec();
    assert.ok(spec.mermaid.startsWith("stateDiagram-v2\n"));
    for (const line of spec.mermaid.split("\n")) {
      const i = line.indexOf(" : ");
      if (i >= 0) assert.ok(!line.slice(i + 3).includes("->"), `unsafe arrow in label: ${line}`);
    }
    assert.equal(spec.mermaid, golden("trip.mermaid.txt"));
    JSON.parse(spec.graphJson());
    assert.equal(spec.graphJson(), golden("trip.graph.json"));

    const resp = unwrap(
      await spec.handleDecision(
        decisionRequest({
          processCode: spec.code,
          instance: { id: "pmi_1", clientId: "clt_1", isNew: true, state: "in_transit", keys: { trip_id: "TRP-9" } },
          trigger: { eventId: "evn_1", eventType: "haul:trips:trip:started", data: { tripId: "TRP-9", stops: 4 } },
        }),
      ),
    );
    assert.equal(resp.outcome, "TRANSITION");
    assert.equal(resp.nextState, "in_transit");
    assert.equal(resp.dispatchJobs?.length, 1);
    assert.deepEqual(resp.data, { tripId: "TRP-9", stops: 4 });
    assert.deepEqual(resp.dispatchJobs?.[0], {
      code: "notify:send-eta",
      messageGroup: "TRP-9",
      payload: { tripId: "TRP-9" },
    });
  });
});

describe("rust seroni-process tests", () => {
  it("builds_mermaid_describe_and_handles_decisions", async () => {
    const spec = acmeSpec();
    assert.equal(spec.mermaid, golden("acme-qa.mermaid.txt"));
    assert.equal(goJsonEscape(spec.graphJson()), golden("acme-qa.graph.json"));
    for (const line of spec.mermaid.split("\n")) {
      const i = line.indexOf(" : ");
      if (i >= 0) assert.ok(!line.slice(i + 3).includes("->"));
    }

    const desc = spec.describeEntry("/pm/acme-qa");
    assert.equal(desc["endpointPath"], "/pm/acme-qa");
    assert.equal((desc["graph"] as Record<string, unknown>)["scenarioCode"], "fulfil:orders:fulfilment-lifecycle");
    assert.equal(desc["mermaid"], spec.mermaid);

    const body = `{
      "protocolVersion": 1,
      "processCode": "acme-int:fulfil:acme-qa",
      "processVersion": 1,
      "instance": {
        "id": "pmi_1", "clientId": "clt_acme", "isNew": false, "state": "awaiting_pick",
        "version": 2, "correlationId": "cor_1", "keys": {"order_id": "ORD-7"}, "flags": [],
        "data": {"orderId": "ORD-7", "totalCents": 250000}
      },
      "trigger": {
        "kind": "EVENT", "eventId": "evn_2", "eventType": "warehouse:picking:order:picked",
        "data": {"orderId": "ORD-7"}
      }
    }`;
    const out = unwrap(await spec.handleDecisionJson(body));
    const resp = JSON.parse(out) as Record<string, unknown>;
    assert.equal(resp["outcome"], "TRANSITION");
    assert.equal(resp["nextState"], "qa_hold");
    assert.deepEqual(resp["bindKeys"], { qa_ticket_id: "QA-ORD-7" });
    const jobs = resp["dispatchJobs"] as { code: string }[];
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0]?.code, "acme-int:request-qa");
    // The wire order of Go's struct: outcome first, then nextState, data, bindKeys, dispatchJobs.
    assert.deepEqual(Object.keys(resp), ["outcome", "nextState", "data", "bindKeys", "dispatchJobs"]);
  });

  it("rejects_unreachable_states", () => {
    const r = defineProcess("app:sub:bad")
      .name("Bad")
      .initialState("start")
      .state("start")
      .state("orphan")
      .terminal("done", "COMPLETED")
      .onEvent(
        "app:sub:agg:started",
        {
          whenMissing: "START_IF_MISSING",
          correlate: [{ key: "id", path: "$.orderId" }],
          allowedNextStates: ["done"],
        },
        () => Decision.goTo("done"),
      )
      .build();
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.deepEqual(
        r.error.problems.map((p) => p.message),
        ["unreachable states: orphan"],
      );
    }
  });
});

describe("java ProcessManagerSpecTest", () => {
  it("buildsDescribeEntryDeterministicMermaidAndHandlesDecisions", async () => {
    const spec = fulfilmentSpec();
    assert.ok(spec.mermaid.startsWith("stateDiagram-v2\n"));
    assert.ok(spec.mermaid.includes("[*] --> awaiting_pick"));
    assert.ok(spec.mermaid.includes("completed --> [*]"));
    assert.equal(spec.mermaid, golden("fulfilment.mermaid.txt"));

    const desc = JSON.parse(spec.describeEntryJson("/pm/acme-qa-fulfilment")) as {
      endpointPath: string;
      graph: Record<string, unknown>;
    };
    assert.equal(desc.endpointPath, "/pm/acme-qa-fulfilment");
    assert.equal(desc.graph["scenarioCode"], "fulfil:orders:fulfilment-lifecycle");
    assert.equal(desc.graph["availability"], "CLIENT_SCOPED");
    assert.equal(spec.graphJson(), golden("fulfilment.graph.json"));

    const start = JSON.parse(
      unwrap(
        await spec.handleDecisionJson(
          JSON.stringify({
            protocolVersion: 1,
            processCode: "acme-int:fulfil:acme-qa-fulfilment",
            processVersion: 1,
            scenarioCode: "fulfil:orders:fulfilment-lifecycle",
            instance: {
              id: "pmi_0H8TEST000001", clientId: "clt_0H8ACME000001", isNew: true, state: "awaiting_pick",
              version: 1, correlationId: "cor_1", keys: { order_id: "ORD-1" }, flags: [],
            },
            trigger: {
              kind: "EVENT", eventId: "evn_1", eventType: "fulfil:orders:order:released",
              data: { orderId: "ORD-1", totalCents: 250000 },
            },
          }),
        ),
      ),
    ) as { outcome: string; nextState: string; dispatchJobs: { code: string }[] };
    assert.equal(start.outcome, "TRANSITION");
    assert.equal(start.nextState, "awaiting_pick");
    assert.equal(start.dispatchJobs[0]?.code, "warehouse:pick-order");

    const picked = JSON.parse(
      unwrap(
        await spec.handleDecisionJson(
          JSON.stringify({
            protocolVersion: 1,
            processCode: "acme-int:fulfil:acme-qa-fulfilment",
            processVersion: 1,
            instance: {
              id: "pmi_0H8TEST000001", clientId: "clt_0H8ACME000001", isNew: false, state: "awaiting_pick",
              version: 2, correlationId: "cor_1", keys: { order_id: "ORD-1" }, flags: [],
              data: { orderId: "ORD-1", totalCents: 250000 },
            },
            trigger: {
              kind: "EVENT", eventId: "evn_2", eventType: "warehouse:picking:order:picked",
              data: { orderId: "ORD-1" },
            },
          }),
        ),
      ),
    ) as { nextState: string; bindKeys: Record<string, string>; dispatchJobs: { code: string }[] };
    assert.equal(picked.nextState, "qa_hold");
    assert.equal(picked.bindKeys["qa_ticket_id"], "QA-ORD-1");
    assert.equal(picked.dispatchJobs[0]?.code, "acme-int:request-qa");
  });

  it("an ANY_ACTIVE trigger answers from any state, but draws no edge (Go and Rust; Java draws them)", async () => {
    const spec = fulfilmentSpec();
    assert.ok(!spec.mermaid.includes("cancelled : any active"));
    const resp = unwrap(
      await spec.handleDecision(
        decisionRequest({
          processCode: spec.code,
          instance: { state: "qa_hold", data: { orderId: "O1", totalCents: 5 } },
          trigger: { eventType: "fulfil:orders:order:cancelled", data: { orderId: "O1" } },
        }),
      ),
    );
    assert.equal(resp.nextState, "cancelled");
    assert.equal(resp.dispatchJobs?.[0]?.code, "warehouse:cancel-pick");
  });
});

describe("the shared spec with code points above U+FFFF", () => {
  it("matches Go's diagram and graph byte for byte, with a code point above U+FFFF and U+E000", () => {
    const spec = unwrap(richBuilder().build());
    assert.equal(spec.mermaid, golden("rich.mermaid.txt"));
    assert.equal(goJsonEscape(spec.graphJson()), golden("rich.graph.json"));

    // The order of the two lines is the point: U+E000 sorts before U+1F600 by UTF-8 bytes.
    const lines = spec.mermaid.split("\n");
    const iPua = lines.findIndex((l) => l.startsWith(`    wait --> ${PUA} : acme`));
    const iEmoji = lines.findIndex((l) => l.startsWith(`    wait --> ${EMOJI} : acme`));
    assert.ok(iPua >= 0 && iEmoji >= 0 && iPua < iEmoji);
  });

  it("the default JavaScript sort would order that pair the other way", () => {
    assert.deepEqual([EMOJI, PUA].sort(), [EMOJI, PUA]);
    assert.deepEqual([PUA, EMOJI].sort(), [EMOJI, PUA]);
  });

  it("sorts and labels in the manner of the platform contract section 7", () => {
    const m = unwrap(richBuilder().build()).mermaid;
    assert.ok(m.includes("wait --> start_here : back  to  again"));
    assert.ok(m.includes(`wait --> ${PUA} : all(paid, picked)`));
    assert.ok(m.includes("start_here --> wait : timeout 90m"));
    assert.ok(m.includes("[*] --> start_here : acme∶flow∶order∶placed / dispatch a-d∶x, a∶c, z∶b"));
    assert.ok(m.endsWith("    done --> [*]\n"));
  });
});

describe("graph and describe JSON", () => {
  it("writes the keys in code point order and states with integer-like names in that order too", () => {
    const spec = unwrap(
      defineProcess("a:b:c")
        .name("n")
        .initialState("9")
        .state("9")
        .state("10")
        .terminal("done", "FAILED", { stage: "end" })
        .onEvent(
          "a:b:c:d",
          {
            whenMissing: "START_IF_MISSING",
            correlate: [{ key: "k", path: "$.k" }],
            allowedNextStates: ["9", "10", "done"],
          },
          () => undefined,
        )
        .build(),
    );
    const json = spec.graphJson();
    assert.ok(json.indexOf('"10":{}') < json.indexOf('"9":{}'));
    assert.ok(json.includes('"done":{"outcome":"FAILED","stage":"end","terminal":true}'));
    assert.ok(spec.mermaid.includes("[*] --> 10 : a∶b∶c∶d"));
  });

  it("describeEntryJson is the entry with endpointPath, graph and mermaid", () => {
    const spec = acmeSpec();
    const entry = JSON.parse(spec.describeEntryJson("/fc/process/acme-int:fulfil:acme-qa/decide")) as Record<
      string,
      unknown
    >;
    assert.deepEqual(Object.keys(entry), ["endpointPath", "graph", "mermaid"]);
    assert.equal(entry["endpointPath"], "/fc/process/acme-int:fulfil:acme-qa/decide");
    assert.equal(entry["mermaid"], spec.mermaid);
    const graph = entry["graph"] as Record<string, unknown>;
    assert.equal(graph["schemaVersion"], 1);
    assert.equal(graph["availability"], "CLIENT_SCOPED");
    assert.deepEqual(graph["clientCodes"], ["acme"]);
    assert.equal(graph["initialState"], "awaiting_pick");
    const triggers = graph["triggers"] as Record<string, unknown>[];
    assert.equal(triggers.length, 2);
    assert.equal(triggers[0]?.["whenMissing"], "START_IF_MISSING");
    assert.deepEqual(triggers[0]?.["from"], ["*"]);
    assert.equal(triggers[1]?.["deferMaxWait"], "10m");
    assert.equal(triggers[1]?.["mode"], "REMOTE_HTTP");
    assert.deepEqual(triggers[1]?.["correlate"], [{ key: "order_id", path: "$.orderId" }]);
    assert.deepEqual(graph["dispatchTargets"], [
      { code: "warehouse:pick-order", connection: "warehouse-app" },
      { code: "acme-int:request-qa", connection: "acme-qa" },
    ]);
    const states = graph["states"] as Record<string, unknown>;
    assert.deepEqual(states["awaiting_pick"], {
      stage: "picking",
      timeout: { after: "4h", to: "escalated", label: "pick SLA 4h" },
    });
    assert.deepEqual(states["completed"], { terminal: true, outcome: "COMPLETED" });
    assert.deepEqual(states["escalated"], {});
  });

  it("leaves out what is not set: description, scenario, client codes, stages, barriers, targets", () => {
    const spec = unwrap(
      defineProcess("a:b:c")
        .name("n")
        .initialState("s")
        .state("s")
        .terminal("t", "COMPLETED")
        .onEvent(
          "a:b:c:d",
          { whenMissing: "START_IF_MISSING", correlate: [{ key: "k", path: "$.k" }], allowedNextStates: ["s", "t"] },
          () => undefined,
        )
        .build(),
    );
    const g = spec.graph();
    for (const k of ["description", "scenarioCode", "clientCodes", "stages", "barriers", "dispatchTargets"]) {
      assert.ok(!(k in g), k);
    }
    assert.equal(g["availability"], "GLOBAL");
  });
});

describe("durations", () => {
  it("writes hours, minutes or seconds, never below 1s, truncating fractions as Go does", () => {
    assert.equal(formatGoDuration(4 * 3600_000), "4h");
    assert.equal(formatGoDuration(90 * 60_000), "90m");
    assert.equal(formatGoDuration(3661_000), "3661s");
    assert.equal(formatGoDuration(1500), "1s");
    assert.equal(formatGoDuration(999), "1s");
    assert.equal(formatGoDuration(0), "1s");
    assert.equal(formatGoDuration(-5000), "1s");
    assert.equal(formatGoDuration(Number.NaN), "1s");
  });
});
