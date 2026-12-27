import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readConformanceJson } from "@seroni/testing";
import { defineKind, tables, mermaidForRunOf, type WorkflowBuilder } from "../src/index.ts";
import { expenseBuilder, newBehavior } from "./expense.ts";

interface VectorState {
  readonly name: string;
  readonly label?: string;
  readonly kind: "TX" | "EXTERNAL" | "WAIT";
  readonly transitions?: readonly string[];
  readonly timeoutTarget?: string;
  readonly errorTarget?: string;
  readonly terminal?: boolean;
}

interface Vector {
  readonly cases: readonly {
    readonly name: string;
    readonly workflow: string;
    readonly initial: string;
    readonly states: readonly VectorState[];
    readonly expected: string;
  }[];
}

function fromVector(c: Vector["cases"][number]): WorkflowBuilder<unknown, unknown, unknown> {
  const kind = defineKind<unknown, unknown, unknown>(c.workflow, { initialState: c.initial });
  const b = kind.define(() => ({}));
  for (const st of c.states) {
    const opts = {
      ...(st.label !== undefined ? { label: st.label } : {}),
      ...(st.transitions !== undefined ? { transitionsTo: st.transitions } : {}),
      ...(st.errorTarget !== undefined ? { onPermanentFailure: st.errorTarget } : {}),
      ...(st.terminal === true ? { terminal: true } : {}),
    };
    if (st.kind === "TX") b.txState(st.name, opts, (s) => s.complete({}, {}));
    else if (st.kind === "EXTERNAL") b.externalState(st.name, opts, (s) => s.complete({}, {}));
    else {
      b.waitState(
        st.name,
        { ...opts, ...(st.timeoutTarget !== undefined ? { timeoutTo: st.timeoutTarget } : {}) },
        (_run, _data, w) => w,
      );
    }
  }
  return b;
}

describe("mermaid", () => {
  it("matches every vector of conformance/workflows/mermaid.json", () => {
    const vec = readConformanceJson<Vector>("workflows/mermaid.json");
    assert.ok(vec.cases.length >= 1);
    for (const c of vec.cases) {
      const b = fromVector(c);
      assert.deepEqual(b.validate(), [], c.name);
      assert.equal(b.mermaid(), c.expected, c.name);
    }
  });

  it("is deterministic and replaces double quotes in labels", () => {
    const kind = defineKind<unknown, unknown, unknown>("quoted", { initialState: "a" });
    const b = kind
      .define(() => ({}))
      .txState("a", { label: 'say "hi"', terminal: true }, (s) => s.complete({}, {}));
    assert.equal(b.mermaid(), b.mermaid());
    assert.ok(b.mermaid().includes(`state "say 'hi'" as s_a\n`));
    assert.ok(b.mermaid().endsWith("s_a --> [*]\n"));
  });

  it("highlights a run: visited, current and failed classes", () => {
    const c = expenseBuilder(newBehavior()).compile();
    const d = c.def;
    const running = mermaidForRunOf(d.spec, d.stateOrder, d.states, { state: "WAITING", currentState: "await-approval" }, ["notify-manager", "await-approval"]);
    assert.ok(running.startsWith(expenseBuilder(newBehavior()).mermaid()));
    assert.ok(running.includes("    classDef visited fill:#dcfce7,stroke:#16a34a,color:#14532d\n"));
    assert.ok(running.includes("    class s_notify_manager visited\n"));
    assert.ok(running.includes("    class s_await_approval current\n"));
    assert.ok(!running.includes("class s_pay"));
    const failed = mermaidForRunOf(d.spec, d.stateOrder, d.states, { state: "FAILED", currentState: "pay" }, ["pay"]);
    assert.ok(failed.includes("    class s_pay failed\n"));
    const done = mermaidForRunOf(d.spec, d.stateOrder, d.states, { state: "COMPLETED", currentState: "done" }, []);
    assert.ok(done.includes("    class s_done visited\n"));
  });
});

describe("graph validation", () => {
  const noop = (s: { complete: (o: unknown, d: unknown) => unknown }): never => s.complete({}, {}) as never;

  it("reports every problem at once", () => {
    const kind = defineKind<unknown, unknown, unknown>("bad-graph", {
      initialState: "start",
      stages: [{ key: "s1", label: "Stage 1" }],
    });
    const b = kind
      .define(() => ({}))
      .txState("start", { transitionsTo: ["missing-target"], stage: "unknown-stage" }, noop)
      .txState("orphan", {}, noop);
    const joined = b.validate().join("\n");
    for (const want of [
      `transition target "missing-target" is not defined`,
      `stage "unknown-stage" is not declared`,
      `state "orphan": must declare transitionsTo or terminal`,
      `state "orphan": unreachable from initial state "start"`,
    ]) {
      assert.ok(joined.includes(want), `${want}\n${joined}`);
    }
  });

  it("names every limit and naming problem", () => {
    const kind = defineKind<unknown, unknown, unknown>("Bad Name", {
      initialState: "",
      version: 0,
      maxActivePerClient: 0,
      maxTransitions: 100_000,
      defaultTimeoutMs: -1,
      stages: [
        { key: "Bad", label: "x" },
        { key: "dup", label: "a" },
        { key: "dup", label: "b" },
      ],
    });
    const b = kind
      .define(() => ({}))
      .txState("Bad State", { retries: 99, stepTimeoutMs: 10 * 60_000, terminal: true }, noop)
      .txState("dupe", { terminal: true }, noop)
      .txState("dupe", { terminal: true }, noop)
      .txState("with-bad-targets", { timeoutTo: "nope", onPermanentFailure: "nada" } as never, noop);
    const text = b.validate().join("\n");
    for (const want of [
      `workflow name "Bad Name" must match`,
      "version must be >= 1",
      "maxActive must be 1..10000",
      "maxTransitions must be 1..10000",
      "defaultTimeoutMs must be 0..",
      "initialState is required",
      `stage key "Bad" must match`,
      `duplicate stage key "dup"`,
      `state name "Bad State" must match`,
      `duplicate state "dupe"`,
      "retries must be 1..20",
      "stepTimeout must be >0 and <=",
      `error target "nada" is not defined`,
    ]) {
      assert.ok(text.includes(want), `${want}\n${text}`);
    }
  });

  it("reports an undefined initial state and a missing handler", () => {
    const kind = defineKind<unknown, unknown, unknown>("no-init", { initialState: "ghost" });
    const b = kind.define(() => ({})).txState("a", { terminal: true }, undefined as never);
    const text = b.validate().join("\n");
    assert.ok(text.includes(`initial state "ghost" is not defined`), text);
    assert.ok(text.includes(`state "a": nil handler`), text);
  });

  it("accepts the expense workflow and declares the four partitioned tables", () => {
    assert.deepEqual(expenseBuilder(newBehavior()).validate(), []);
    assert.deepEqual(
      tables().map((t) => t.name),
      ["fw_workflow_runs", "fw_workflow_transitions", "fw_workflow_resumes", "fw_workflow_attributes"],
    );
  });
});
