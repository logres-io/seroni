import assert from "node:assert/strict";
import { test } from "node:test";
import { ok, type Context, type Result } from "@seroni/core";
import { route } from "@seroni/http";
import type { WorkflowProgressProps } from "@seroni/kit";
import { pushRule } from "@seroni/push-server";
import { render, RenderContext } from "@seroni/views";
import { topicPattern, type RunState, type RunView } from "@seroni/workflow";
import { PushListeners, Workflows, workflowElementId, type WorkflowReader } from "../src/index.ts";
import { built, makePushes } from "./helpers.ts";
import { ManualTimers, Reader, as, ctxFor, serveAs } from "./streams.ts";

const GATEWAY = "https://platform.example.com/api";
const ID = "wfr_1";
const ANN = as("acme", "usr_1");
const noDatastar = (h: Record<string, string>): Record<string, string> => ({ "x-client": h["x-client"] as string, "x-principal": h["x-principal"] as string });

type Patch = Partial<{ -readonly [K in keyof RunView]: RunView[K] }>;

const view = (o: Patch = {}): RunView => ({
  id: ID,
  clientId: "acme",
  workflow: "quote-approval",
  version: 1,
  state: "WAITING",
  currentState: "await-approval",
  stage: "review",
  stages: [
    { key: "review", label: "Review" },
    { key: "done", label: "Completed" },
  ],
  activeWaits: [{ token: "t", waiting: true, label: "Waiting for approval", createdAt: "t" as never }],
  correlationId: "corr-1",
  transitions: 1,
  stateAttempts: 0,
  createdAt: "t" as never,
  updatedAt: "t" as never,
  cancelRequested: false,
  purgeWhenFinished: false,
  purged: false,
  topic: `orders:workflow:${ID}`,
  ...o,
});

/** The workflow module's read rule: a run of client acme is read by acme's callers, anyone else gets nothing. */
class FakeWorkflows implements WorkflowReader {
  run: RunView | undefined;
  async view(ctx: Context, id: string): Promise<Result<RunView | undefined, never>> {
    return ok(this.run !== undefined && this.run.id === id && this.run.clientId === ctx.client ? this.run : undefined);
  }
  set(state: RunState, o: Patch = {}): void {
    this.run = view({ state, ...o });
  }
}

async function rig(gateway = "", prefix = "/ui") {
  const { ui } = built("test", gateway === "" ? {} : { pushGateway: gateway });
  const wf = new FakeWorkflows();
  wf.run = view();
  const timers = new ManualTimers();
  const pushes = await makePushes([pushRule(topicPattern("orders"), { requires: ["orders:workflow:view"] }) as never]);
  const listeners = PushListeners.create(ui, pushes);
  if (!listeners.ok) throw new Error(listeners.error);
  const wfc = Workflows.create(ui, wf, {
    prefix,
    title: (_cx, k) => (k === "quote-approval" ? "Quote approval" : k),
    live: { fallbackPollMs: 20, timers },
    push: listeners.value,
  });
  if (!wfc.ok) throw new Error(wfc.error);
  const page = route({
    method: "GET",
    path: "/quotes/{id}",
    module: "pages",
    auth: { context: true },
    handler: async (req, c) => {
      const panel = await wfc.value.show(c.ctx, (c.params as { id: string }).id);
      if (!panel.ok) return panel;
      return ok(await ui.views.page(req, "Quote", panel.value, { ctx: c.ctx }));
    },
  });
  return { ui, wf, timers, wfc: wfc.value, client: serveAs([...ui.routes(), ...wfc.value.routes(), page]) };
}

test("the workflow component renders stages, streams updates and ends", async () => {
  const { wf, timers, client } = await rig();
  const page = await client.send({ method: "GET", path: `/quotes/${ID}`, headers: noDatastar(ANN) });
  const html = await page.text();
  assert.equal(page.status, 200, html);
  for (const want of ["Quote approval", "Waiting for approval", "Review", "Completed", `/ui/workflows/${ID}/live`]) {
    assert.ok(html.includes(want), `page missing ${want}:\n${html}`);
  }

  const res = await client.send({ method: "GET", path: `/ui/workflows/${ID}/live`, headers: ANN });
  const stream = new Reader(res);
  await stream.until('data-state="waiting"');
  wf.set("RUNNING", { stage: "done", activeWaits: [] });
  timers.fire(20);
  await stream.until('data-state="running"');
  wf.set("COMPLETED", { stage: "done" });
  timers.fire(20);
  const out = await stream.until('data-state="completed"');
  assert.ok(out.includes("Completed"));
  await stream.ends(); // the server ends the stream after the terminal render
  assert.equal(timers.active().length, 0);

  // a live request on a terminal run answers 204 No Content
  assert.equal((await client.send({ method: "GET", path: `/ui/workflows/${ID}/live`, headers: ANN })).status, 204);
});

test("the workflow component in gateway mode is one render per push, and a loopback gateway counts", async () => {
  const gw = await rig(GATEWAY, "/gw");
  const refresh = async (c: typeof gw.client, prefix: string): Promise<string> => {
    const res = await c.send({ method: "GET", path: `${prefix}/workflows/${ID}/refresh`, headers: ANN });
    const out = await res.text(); // returns only because the server ended the response
    assert.equal(res.status, 200, out);
    assert.equal(out.split("event: datastar-patch-elements").length - 1, 1, out);
    return out;
  };
  const waiting = await refresh(gw.client, "/gw");
  for (const want of [
    `<fc-push id="workflow-${ID}-push" hidden data-gateway="${GATEWAY}" data-topics="orders:workflow:${ID}"`,
    'data-ticket-url="/ui/push/ticket"',
    `data-refresh-url="/gw/workflows/${ID}/refresh"`,
    "Waiting for approval",
  ]) {
    assert.ok(waiting.includes(want), `the render lacks ${want}:\n${waiting}`);
  }
  assert.ok(!waiting.includes("data-live-url"), waiting);

  const loop = await rig("http://localhost:8080/api", "/lo");
  const out = await refresh(loop.client, "/lo");
  assert.ok(out.includes(`<fc-push id="workflow-${ID}-push" hidden data-gateway="http://localhost:8080/api" data-topics="orders:workflow:`) && !out.includes("data-live-url"), out);

  // the final state is rendered without the listener, so the browser stops listening
  gw.wf.set("COMPLETED", { stage: "done" });
  const done = await refresh(gw.client, "/gw");
  assert.ok(!done.includes("fc-push") && done.includes('data-state="completed"'), done);
});

test("a run without a topic, or a module without a gateway, keeps the stream", async () => {
  const gw = await rig(GATEWAY);
  const { topic: _topic, ...withoutTopic } = view();
  gw.wf.run = withoutTopic;
  const res = await gw.client.send({ method: "GET", path: `/ui/workflows/${ID}/refresh`, headers: ANN });
  const out = await res.text();
  assert.ok(out.includes(`data-live-url="/ui/workflows/${ID}/live"`) && !out.includes("fc-push"), out);
  const plain = await rig();
  const body = await (await plain.client.send({ method: "GET", path: `/ui/workflows/${ID}/refresh`, headers: ANN })).text();
  assert.ok(body.includes("data-live-url") && !body.includes("fc-push"), body);
});

test("the workflow routes read as the caller: 404 for another client, no Context is 401", async () => {
  const { client, wfc } = await rig();
  for (const path of [`/ui/workflows/${ID}/live`, `/ui/workflows/${ID}/refresh`, "/ui/workflows/wfr_nope/live", "/ui/workflows/wfr_nope/refresh"]) {
    assert.equal((await client.send({ method: "GET", path, headers: as("acme", "usr_1") })).status, path.includes("nope") ? 404 : 200, path);
    assert.equal((await client.send({ method: "GET", path, headers: as("globex", "usr_1") })).status, 404, `another client: ${path}`);
    assert.equal((await client.send({ method: "GET", path })).status, 401, `no caller: ${path}`);
  }
  assert.ok(!(await wfc.show(ctxFor("globex", "usr_1"), ID)).ok);
  const gone = await wfc.show(ctxFor("acme", "usr_1"), "wfr_nope");
  assert.ok(!gone.ok);
  assert.equal(gone.error.httpStatus, 404);
});

test("a stream ends quietly when the run is gone at the next poll", async () => {
  const { wf, timers, client } = await rig();
  const stream = new Reader(await client.send({ method: "GET", path: `/ui/workflows/${ID}/live`, headers: ANN }));
  await stream.until('data-state="waiting"');
  wf.run = undefined;
  timers.fire(20);
  await stream.ends();
});

test("workflow props map the stages by the current stage and the state", async () => {
  const { wfc, ui } = await rig();
  const cx = RenderContext.of();
  const stages = (p: WorkflowProgressProps): string => (p.stages ?? []).map((s) => `${s.key}:${s.status}`).join(" ");
  const three = [
    { key: "a", label: "A" },
    { key: "b", label: "B" },
    { key: "c", label: "C" },
  ];
  assert.equal(stages(wfc.props(cx, view({ stages: three, stage: "b", state: "RUNNING" }))), "a:done b:current c:pending");
  assert.equal(stages(wfc.props(cx, view({ stages: three, stage: "b", state: "FAILED" }))), "a:done b:failed c:pending");
  assert.equal(stages(wfc.props(cx, view({ stages: three, stage: "b", state: "COMPLETED" }))), "a:done b:done c:done");
  assert.equal(stages(wfc.props(cx, view({ stages: three, stage: "zz", state: "RUNNING" }))), "a:pending b:pending c:pending");
  assert.equal(stages(wfc.props(cx, view({ stages: three, state: "RUNNING" }))), "a:pending b:pending c:pending");
  const { stages: _stages, activeWaits: _waits, ...bare } = view();
  assert.equal(wfc.props(cx, bare).stages, undefined);

  const p = wfc.props(cx, view({ state: "FAILED", errorMessage: "The card was refused" }));
  assert.equal(p.id, "workflow-wfr_1");
  assert.equal(p.title, "Quote approval");
  assert.equal(p.errorMessage, "The card was refused");
  assert.equal(p.live, `/ui/workflows/${ID}/live`);
  assert.equal(workflowElementId("x"), "workflow-x");

  // the wait label is the first active wait that is waiting and has a label
  const waits = [
    { token: "1", waiting: false, label: "no", createdAt: "t" as never },
    { token: "2", waiting: true, createdAt: "t" as never },
    { token: "3", waiting: true, label: "Second", createdAt: "t" as never },
    { token: "4", waiting: true, label: "Third", createdAt: "t" as never },
  ];
  assert.equal(wfc.props(cx, view({ activeWaits: waits })).waitLabel, "Second");
  assert.equal(wfc.props(cx, bare).waitLabel, undefined);

  // the rendered failure
  const html = render(wfc.component(view({ state: "FAILED", errorMessage: "The card was refused" })));
  assert.ok(html.includes("This workflow did not finish.") && html.includes("The card was refused"), html);

  // the prefix is literal segments
  for (const bad of ["ui", "/ui/", "/u i", "/{id}"]) assert.ok(!Workflows.create(ui, new FakeWorkflows(), { prefix: bad }).ok, `prefix ${bad} was accepted`);
  assert.ok(!Workflows.create(ui, undefined).ok);
  assert.ok(!Workflows.create(undefined, new FakeWorkflows()).ok);
  const other = Workflows.create(ui, new FakeWorkflows(), { prefix: "/admin/pages" });
  assert.ok(other.ok);
  assert.deepEqual(
    other.value.routes().map((r) => `${r.method} ${r.path}`),
    ["GET /admin/pages/workflows/{id}/live", "GET /admin/pages/workflows/{id}/refresh"],
  );
});
