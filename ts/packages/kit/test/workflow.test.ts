import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { render } from "@seroni/views";
import { WorkflowProgress, type WorkflowProgressProps, type WorkflowState } from "../src/workflow.ts";

// The XSS sweep covers fixtures only and WorkflowProgress has none, so its escaping is tested here with the sweep's payload.
const PAYLOAD = `"'></textarea></title></style></select><script>alert(1)</script><img src=x onerror=alert(2)><b x='`;

const gateway: WorkflowProgressProps = {
  id: "w",
  state: "WAITING",
  gateway: "https://platform.example.com/api",
  topic: "orders:workflow:wfr_1",
  ticketUrl: "/ui/push/ticket",
  refresh: "/ui/workflows/wfr_1/refresh",
};

const html = (p: WorkflowProgressProps): string => render(WorkflowProgress(p));

describe("WorkflowProgress is live in one way (Go TestWorkflowProgressIsLiveInOneWay)", () => {
  it("gateway mode holds a push listener and no stream", () => {
    const out = html(gateway);
    assert.ok(out.includes(`<fc-push id="w-push" hidden`), out);
    assert.ok(!out.includes("data-live-url"), out);
    assert.ok(!out.includes("data-init"), out);
  });
  it("a final state has no listener", () => {
    for (const final of ["COMPLETED", "FAILED", "CANCELLED"] as const) {
      assert.ok(!html({ ...gateway, state: final }).includes("fc-push"), final);
    }
  });
  it("refuses a stream together with the gateway", () => {
    assert.throws(() => html({ ...gateway, live: "/ui/workflows/wfr_1/live" }), /not both/);
  });
  it("stream mode renders the live url and no listener", () => {
    const out = html({ id: "w", state: "RUNNING", live: "/ui/workflows/wfr_1/live" });
    assert.ok(!out.includes("fc-push"), out);
    assert.ok(out.includes(`data-live-url="/ui/workflows/wfr_1/live"`), out);
    assert.ok(out.includes("data-init"), out);
  });
  it("a final state in stream mode has no live url", () => {
    assert.ok(!html({ id: "w", state: "COMPLETED", live: "/ui/workflows/wfr_1/live" }).includes("data-live-url"));
  });
  it("the gateway props are given together or not at all, in every state", () => {
    for (const edit of [{ gateway: "" }, { topic: "" }, { ticketUrl: "" }, { refresh: "" }]) {
      assert.throws(() => html({ ...gateway, ...edit }), /given together or not at all/);
      assert.throws(() => html({ ...gateway, ...edit, state: "COMPLETED" }), /given together or not at all/);
    }
  });
});

describe("WorkflowProgress and a loopback gateway (Go TestALoopbackGatewayInTheLongRunAndWorkflowComponents)", () => {
  const loop: WorkflowProgressProps = { ...gateway, gateway: "http://127.0.0.1:8080/api" };
  it("needs allowLoopback", () => {
    assert.throws(() => html(loop), /only with allowLoopback/);
    const out = html({ ...loop, allowLoopback: true });
    assert.ok(out.includes(`<fc-push id="w-push" hidden data-gateway="http://127.0.0.1:8080/api" `), out);
  });
  it("refuses another host", () => {
    assert.throws(() => html({ ...loop, allowLoopback: true, gateway: "http://platform.example.com/api" }), /invalid push gateway/);
  });
});

describe("WorkflowProgress renders the stages, the wait label and the failure", () => {
  it("shows each stage by status and the wait label only while waiting", () => {
    const stages = [
      { label: "Review", status: "done" },
      { label: "Pay", status: "current" },
      { label: "Ship", status: "failed" },
      { label: "Close", status: "pending" },
      { label: "Odd", status: "constructor" },
    ];
    const out = html({ id: "w", state: "WAITING", stages, waitLabel: "Waiting for the manager" });
    assert.equal((out.match(/<li>/g) ?? []).length, 5);
    assert.ok(out.includes("Waiting for the manager"), out);
    assert.ok(!html({ id: "w", state: "RUNNING", waitLabel: "x" }).includes("fc-long-run-note"));
    assert.ok(out.includes('data-state="waiting"'), out);
  });
  it("shows the failure alert", () => {
    const out = html({ id: "w", state: "FAILED", errorMessage: "The card was refused" });
    assert.ok(out.includes("This workflow did not finish."), out);
    assert.ok(out.includes("The card was refused"), out);
    assert.ok(!html({ id: "w", state: "COMPLETED", errorMessage: "x" }).includes("did not finish"));
  });
  it("shows an unknown state as queued, never a prototype name", () => {
    for (const s of ["BOGUS", "constructor", "__proto__", "toString", ""]) {
      const out = html({ id: "w", state: s as WorkflowState });
      assert.ok(out.includes('data-state="queued"'), `${s}: ${out}`);
      assert.ok(out.includes("Queued"), out);
    }
  });
  it("uses the title given, else the catalog's", () => {
    assert.ok(html({ id: "w", state: "RUNNING", title: "Expense approval" }).includes("Expense approval"));
    assert.ok(html({ id: "w", state: "RUNNING" }).includes("Workflow progress"));
  });
});

describe("WorkflowProgress escapes the sweep's payload in each string prop", () => {
  const danger = (out: string): number => (out.match(/<script|<img|<b x=/g) ?? []).length;
  const base: WorkflowProgressProps = {
    id: "w",
    state: "FAILED",
    stages: [{ key: "k", label: "Review", status: "done" }],
    waitLabel: "w",
    errorMessage: "e",
    title: "t",
    class: "c",
  };
  const fields: ((v: string) => WorkflowProgressProps)[] = [
    (v) => ({ ...base, title: v }),
    (v) => ({ ...base, errorMessage: v }),
    (v) => ({ ...base, stages: [{ label: v, status: "done" }] }),
    (v) => ({ ...base, stages: [{ label: "x", status: v }] }),
    (v) => ({ ...base, stages: [{ key: v, label: "x" }] }),
    (v) => ({ ...base, state: "WAITING", waitLabel: v }),
    (v) => ({ ...base, class: v }),
  ];
  it("neutralises or refuses a payload in a text or class prop", () => {
    for (const make of fields) {
      let out = "";
      try {
        out = html(make(PAYLOAD));
      } catch (e) {
        assert.match(String(e), /kit|views|refus/i);
        continue;
      }
      assert.equal(danger(out), 0, out);
    }
  });
  it("refuses a payload as id, stream path, gateway, topic, ticket or refresh", () => {
    const cases: WorkflowProgressProps[] = [
      { ...base, state: "RUNNING", id: PAYLOAD },
      { ...base, state: "RUNNING", live: PAYLOAD },
      { ...gateway, gateway: PAYLOAD },
      { ...gateway, topic: PAYLOAD },
      { ...gateway, ticketUrl: PAYLOAD },
      { ...gateway, refresh: PAYLOAD },
    ];
    for (const c of cases) assert.throws(() => html(c), /./, JSON.stringify(c).slice(0, 60));
  });
});
