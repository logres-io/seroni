import assert from "node:assert/strict";
import { test } from "node:test";
import { err, ok, serviceError, type Context, type Result, type ServiceError } from "@seroni/core";
import { route } from "@seroni/http";
import type { LongRunProps } from "@seroni/kit";
import { ownTopicPattern, type RunState, type RunView } from "@seroni/longrun";
import { pushRule } from "@seroni/push-server";
import { render, RenderContext } from "@seroni/views";
import { LongRuns, PushListeners, longRunElementId, type RunsReader } from "../src/index.ts";
import { built, makePushes } from "./helpers.ts";
import { ManualTimers, Reader, as, ctxFor, serveAs } from "./streams.ts";

const GATEWAY = "https://platform.example.com/api";
const ID = "run_1";

const terminal = (s: RunState): boolean => s === "SUCCEEDED" || s === "FAILED" || s === "CANCELLED";

/** The long-run module's read and cancel rules for a run `ann` of client acme started: a reader who is not the starter gets 404. */
class FakeRuns implements RunsReader {
  readonly runs = new Map<string, { client: string; owner: string; view: RunView }>();
  readonly cancels: string[] = [];

  start(id: string, pages: number, topic = true): void {
    this.runs.set(id, {
      client: "acme",
      owner: "usr_ann",
      view: {
        id,
        kind: "orders-export",
        state: "QUEUED",
        createdAt: "2026-12-18T08:00:00Z",
        updatedAt: "2026-12-18T08:00:00Z",
        cancelRequested: false,
        canCancel: true,
        steps: 0,
        progress: { done: 0, total: pages },
        ...(topic ? { topic: `orders:long-run:usr_ann:${id}` } : {}),
      },
    });
  }

  /** One step of the worker: progress, the final state at the last page, CANCELLED when a stop was asked. */
  step(id: string): void {
    const r = this.runs.get(id);
    assert.ok(r);
    const v = r.view;
    if (v.cancelRequested) return void this.#set(id, { state: "CANCELLED", canCancel: false });
    const done = v.progress.done + 1;
    const last = done >= v.progress.total;
    this.#set(id, { state: last ? "SUCCEEDED" : "RUNNING", progress: { done, total: v.progress.total }, steps: v.steps + 1, canCancel: !last });
  }

  #set(id: string, patch: Partial<{ -readonly [K in keyof RunView]: RunView[K] }>): void {
    const r = this.runs.get(id);
    assert.ok(r);
    this.runs.set(id, { ...r, view: { ...r.view, ...patch } });
  }

  #read(ctx: Context, id: string): Result<RunView, ServiceError> {
    const r = this.runs.get(id);
    if (r === undefined || r.client !== ctx.client || r.owner !== ctx.principal?.id) return err(serviceError(404, "NOT_FOUND", "Run not found."));
    return ok(r.view);
  }

  async view(ctx: Context, id: string): Promise<Result<RunView, ServiceError>> {
    return this.#read(ctx, id);
  }

  async cancel(ctx: Context, id: string): Promise<Result<RunView, ServiceError>> {
    const v = this.#read(ctx, id);
    if (!v.ok) return v;
    this.cancels.push(id);
    this.#set(id, { cancelRequested: true, canCancel: false });
    return this.#read(ctx, id);
  }
}

const title = (_cx: RenderContext, kind: string): string => (kind === "orders-export" ? "Orders export" : "");

async function rig(gateway = "") {
  const { ui } = built("test", gateway === "" ? {} : { pushGateway: gateway });
  const runs = new FakeRuns();
  const timers = new ManualTimers();
  const pushes = await makePushes([pushRule(ownTopicPattern("orders")) as never]);
  const listeners = PushListeners.create(ui, pushes);
  if (!listeners.ok) throw new Error(listeners.error);
  const lr = LongRuns.create(ui, runs, { title, push: listeners.value, live: { fallbackPollMs: 20, timers } });
  if (!lr.ok) throw new Error(lr.error);
  const page = route({
    method: "GET",
    path: "/exports/{id}",
    module: "pages",
    auth: { context: true },
    handler: async (req, c) => {
      const panel = await lr.value.show(c.ctx, (c.params as { id: string }).id);
      if (!panel.ok) return panel;
      return ok(await ui.views.page(req, "Export", panel.value, { ctx: c.ctx }));
    },
  });
  const client = serveAs([...ui.routes(), ...lr.value.routes(), ...listeners.value.routes(), page]);
  return { ui, runs, timers, lr: lr.value, client };
}

const ANN = as("acme", "usr_ann");
const noDatastar = (h: Record<string, string>): Record<string, string> => ({ "x-client": h["x-client"] as string, "x-principal": h["x-principal"] as string });

test("a long-run component is patched by its poll and ends with the run", async () => {
  const { runs, timers, client } = await rig();
  runs.start(ID, 3);
  const page = await client.send({ method: "GET", path: `/exports/${ID}`, headers: noDatastar(ANN) });
  const html = await page.text();
  assert.equal(page.status, 200);
  assert.ok(html.includes(`data-live-url="/ui/long-runs/${ID}/live"`) && html.includes("<!DOCTYPE html>"), html);

  const res = await client.send({ method: "GET", path: `/ui/long-runs/${ID}/live`, headers: ANN });
  const stream = new Reader(res);
  // on connect: the run as it is, queued, with the stream and the starter's cancel button
  const first = await stream.until('data-state="queued"');
  for (const want of [`id="long-run-${ID}"`, ">Orders export<", `data-live-url="/ui/long-runs/${ID}/live"`, `data-action="/ui/long-runs/${ID}/cancel"`]) {
    assert.ok(first.includes(want), `the first patch lacks ${want}:\n${first}`);
  }
  // each step changes the run; the poll re-renders the component from the read route
  runs.step(ID);
  timers.fire(20);
  await stream.until("1 of 3");
  runs.step(ID);
  timers.fire(20);
  await stream.until("2 of 3");
  runs.step(ID);
  timers.fire(20);
  const last = await stream.until('data-state="succeeded"');
  const final = last.slice(last.lastIndexOf('data-state="succeeded"') - 200);
  assert.ok(!final.includes("data-live-url") && !final.includes("data-action"), `a finished run keeps its stream or its button:\n${final}`);
  // after the final state the server ends the stream, and nothing is left running
  await stream.ends();
  assert.equal(timers.active().length, 0);
  // and a stream asked for a finished run is 204, which ends the browser's retries
  const again = await client.send({ method: "GET", path: `/ui/long-runs/${ID}/live`, headers: ANN });
  assert.equal(again.status, 204);
});

test("a stream ends at the first poll that finds the run over", async () => {
  const { runs, timers, client } = await rig();
  runs.start(ID, 1);
  const res = await client.send({ method: "GET", path: `/ui/long-runs/${ID}/live`, headers: ANN });
  const stream = new Reader(res);
  await stream.until('data-state="queued"');
  runs.step(ID);
  timers.fire(20);
  await stream.until('data-state="succeeded"');
  await stream.ends();
});

// Gateway mode (long-run.md, "Two ways to stay live"; contract section 21 rule 7): the page holds the push listener
// for the run's topic, the service holds no stream, and what the listener's event fetches is one render that ends.
test("a long-run component in gateway mode is one render per push", async () => {
  const { ui, runs, client } = await rig(GATEWAY);
  runs.start(ID, 2);
  const listener = `<fc-push id="long-run-${ID}-push" hidden data-gateway="${GATEWAY}" data-topics="orders:long-run:usr_ann:${ID}" data-ticket-url="/ui/push/ticket" data-event="fc-push"`;
  const refreshUrl = `data-refresh-url="/ui/long-runs/${ID}/refresh"`;

  const page = await client.send({ method: "GET", path: `/exports/${ID}`, headers: noDatastar(ANN) });
  const html = await page.text();
  assert.ok(page.status === 200 && html.includes(listener) && html.includes(refreshUrl) && html.includes('data-on:fc-push="@get(el.dataset.refreshUrl)"'), html);
  assert.ok(!html.includes("data-live-url") && !html.includes('data-init="@get'), html);
  assert.ok(html.includes(`src="${ui.assets.url("fc-push.js")}"`));
  assert.ok((page.headers.get("content-security-policy") ?? "").includes("; connect-src 'self' https://platform.example.com; "));

  // what a push makes the browser fetch: the run as it is, patched by id, and the answer ends
  const refresh = async (): Promise<string> => {
    const res = await client.send({ method: "GET", path: `/ui/long-runs/${ID}/refresh`, headers: ANN });
    const body = await res.text(); // returns only because the server ended the response
    assert.equal(res.status, 200);
    assert.ok((res.headers.get("content-type") ?? "").startsWith("text/event-stream"));
    assert.equal(body.split("event: datastar-patch-elements").length - 1, 1, body);
    assert.ok(body.includes(`id="long-run-${ID}"`), body);
    return body;
  };
  const first = await refresh();
  assert.ok(first.includes('data-state="queued"') && first.includes(listener) && first.includes(refreshUrl) && first.includes(`data-action="/ui/long-runs/${ID}/cancel"`) && !first.includes("data-live-url"), first);
  runs.step(ID);
  const second = await refresh();
  assert.ok(second.includes("1 of 2") && second.includes(listener), second);
  // a cancel answers the component still in gateway mode: the run is active until its next step
  const cancelled = await (await client.send({ method: "POST", path: `/ui/long-runs/${ID}/cancel`, headers: ANN })).text();
  assert.ok(cancelled.includes("Stopping after the current step.") && cancelled.includes(listener) && !cancelled.includes("data-live-url"), cancelled);
  runs.step(ID);
  // the final state is a render like any other, without the listener: the browser stops listening
  const last = await refresh();
  assert.ok(last.includes('data-state="cancelled"') && !last.includes("fc-push") && !last.includes("data-live-url"), last);
  assert.ok((await refresh()).includes('data-state="cancelled"'));

  // the refresh applies the read rule, as the stream does
  for (const [name, who] of [["another client", as("globex", "usr_ann")], ["another person", as("acme", "usr_bob")]] as const) {
    assert.equal((await client.send({ method: "GET", path: `/ui/long-runs/${ID}/refresh`, headers: who })).status, 404, name);
  }
  assert.equal((await client.send({ method: "GET", path: "/ui/long-runs/run_nope/refresh", headers: ANN })).status, 404);

  // and the ticket for the run's topic is the starter's alone (the rule ownTopicPattern declares)
  const ticket = (who: Record<string, string>): Promise<Response> =>
    client.send({ method: "POST", path: "/ui/push/ticket", headers: who, json: { topics: [`orders:long-run:usr_ann:${ID}`] } });
  assert.equal((await ticket(ANN)).status, 200);
  assert.equal((await ticket(as("acme", "usr_bob"))).status, 403);
});

// The gateway was asked for (the push option) and none is configured: the component keeps its stream, the page loads
// no script for the element and the policy is unchanged.
test("a long-run component without a gateway keeps its stream", async () => {
  const { runs, client } = await rig();
  runs.start(ID, 1);
  const page = await client.send({ method: "GET", path: `/exports/${ID}`, headers: noDatastar(ANN) });
  const html = await page.text();
  assert.ok(html.includes(`data-live-url="/ui/long-runs/${ID}/live"`) && !html.includes("fc-push"), html);
  assert.ok((page.headers.get("content-security-policy") ?? "").includes("; connect-src 'self'; "));
  // the one render is still served: it is the same component, in stream mode
  const res = await client.send({ method: "GET", path: `/ui/long-runs/${ID}/refresh`, headers: ANN });
  const body = await res.text();
  assert.ok(res.status === 200 && body.includes("data-live-url") && !body.includes("fc-push"), body);
});

// In local and test the gateway may be plain http on a loopback host: the component is in gateway mode all the same.
test("a long-run component listens to a loopback gateway in test", async () => {
  const { runs, client } = await rig("http://127.0.0.1:8080/api");
  runs.start(ID, 1);
  const listener = `<fc-push id="long-run-${ID}-push" hidden data-gateway="http://127.0.0.1:8080/api" data-topics="orders:long-run:usr_ann:${ID}"`;
  const page = await client.send({ method: "GET", path: `/exports/${ID}`, headers: noDatastar(ANN) });
  const html = await page.text();
  assert.ok(page.status === 200 && html.includes(listener) && !html.includes("data-live-url"), html);
  assert.ok((page.headers.get("content-security-policy") ?? "").includes("; connect-src 'self' http://127.0.0.1:8080; "));
  const res = await client.send({ method: "GET", path: `/ui/long-runs/${ID}/refresh`, headers: ANN });
  assert.ok((await res.text()).includes(listener));
});

test("a long-run component applies the read and cancel rules", async () => {
  const { runs, lr, client } = await rig();
  runs.start(ID, 3);
  for (const [name, who] of [["another client", as("globex", "usr_ann")], ["another person", as("acme", "usr_bob")]] as const) {
    assert.equal((await client.send({ method: "GET", path: `/ui/long-runs/${ID}/live`, headers: who })).status, 404, name);
    const res = await client.send({ method: "POST", path: `/ui/long-runs/${ID}/cancel`, headers: who });
    const body = await res.text();
    // a Datastar request is answered 200 with the refusal as a flash message
    assert.ok(res.status === 200 && body.includes("Not found.") && !body.includes(`long-run-${ID}`), `${name}: ${res.status} ${body}`);
  }
  assert.deepEqual(runs.cancels, [], "a refused cancel changed nothing");
  // a request that is not Datastar gets the error itself
  assert.equal((await client.send({ method: "POST", path: `/ui/long-runs/${ID}/cancel`, headers: noDatastar(as("acme", "usr_bob")) })).status, 404);
  // no caller, no Context
  assert.equal((await client.send({ method: "GET", path: `/ui/long-runs/${ID}/live` })).status, 401);

  // the starter: the component again, without the button, with the stop note
  const res = await client.send({ method: "POST", path: `/ui/long-runs/${ID}/cancel`, headers: ANN });
  const body = await res.text();
  assert.ok(res.status === 200 && body.includes(`id="long-run-${ID}"`) && body.includes("Stopping after the current step.") && !body.includes("data-action"), body);
  // the worker makes it CANCELLED at the next delivery
  runs.step(ID);
  const shown = await lr.show(ctxFor("acme", "usr_ann"), ID);
  assert.ok(shown.ok);
  const html = render(shown.value);
  assert.ok(html.includes('data-state="cancelled"') && !html.includes("<progress"), html);
  assert.ok(!(await lr.show(ctxFor("globex", "usr_ann"), ID)).ok, "another client was shown the run");
});

test("long-run props map the view", async () => {
  const { lr, ui } = await rig();
  const cx = RenderContext.of();
  const view = (o: Partial<{ -readonly [K in keyof RunView]: RunView[K] }>): RunView => ({
    id: "run_1",
    kind: "orders-export",
    state: "RUNNING",
    createdAt: "t",
    updatedAt: "t",
    cancelRequested: false,
    canCancel: false,
    steps: 0,
    progress: { done: 0, total: 0 },
    ...o,
  });
  const failed = view({
    state: "FAILED",
    canCancel: true,
    progress: { done: 2, total: 5 },
    nextAttemptAt: "2026-12-04T09:00:05Z",
    error: { code: "REPORT_EMPTY", message: "There are no orders to report on." },
  });
  assert.deepEqual(lr.props(cx, failed), {
    id: "long-run-run_1",
    title: "Orders export",
    state: "FAILED",
    done: 2,
    total: 5,
    retrying: true,
    cancelRequested: false,
    errorMessage: "There are no orders to report on.",
    cancelAction: "/ui/long-runs/run_1/cancel",
    live: "/ui/long-runs/run_1/live",
  } satisfies LongRunProps);
  const finished = lr.props(cx, view({ id: "run_2", kind: "other", state: "SUCCEEDED", resultObject: { fileName: "orders.csv", href: "/api/long-runs/run_2/result", bytes: 9 } }));
  assert.equal(finished.title, "");
  assert.equal(finished.cancelAction, undefined);
  assert.equal(finished.resultHref, "/api/long-runs/run_2/result");
  assert.equal(finished.resultName, "orders.csv");
  assert.equal(longRunElementId("run_1"), "long-run-run_1");

  // the routes' prefix is literal segments
  for (const bad of ["ui", "/ui/", "/u i", "/{id}"]) assert.ok(!LongRuns.create(ui, new FakeRuns(), { prefix: bad }).ok, `prefix ${bad} was accepted`);
  assert.ok(!LongRuns.create(ui, undefined).ok);
  assert.ok(!LongRuns.create(undefined, new FakeRuns()).ok);
  assert.ok(LongRuns.create(ui, new FakeRuns(), { prefix: "" }).ok, "the root is a prefix");

  // gateway mode: the gateway, the run's topic, the ticket route and the refresh route, and no stream
  const gw = await rig(GATEWAY);
  const active = view({ id: "run_4", canCancel: true, topic: "orders:long-run:usr_ann:run_4" });
  assert.deepEqual(gw.lr.props(cx, active), {
    id: "long-run-run_4",
    title: "Orders export",
    state: "RUNNING",
    done: 0,
    total: 0,
    retrying: false,
    cancelRequested: false,
    cancelAction: "/ui/long-runs/run_4/cancel",
    gateway: GATEWAY,
    topic: "orders:long-run:usr_ann:run_4",
    ticketUrl: "/ui/push/ticket",
    refresh: "/ui/long-runs/run_4/refresh",
    allowLoopback: false,
  } satisfies LongRunProps);
  // a run without a topic keeps its stream
  const noTopic = gw.lr.props(cx, view({ id: "run_4", canCancel: true }));
  assert.equal(noTopic.gateway, undefined);
  assert.equal(noTopic.refresh, undefined);
  assert.equal(noTopic.live, "/ui/long-runs/run_4/live");
  // and without a gateway the topic changes nothing
  const plain = lr.props(cx, active);
  assert.equal(plain.gateway, undefined);
  assert.equal(plain.live, "/ui/long-runs/run_4/live");

  const other = LongRuns.create(ui, new FakeRuns(), { prefix: "/admin/pages" });
  assert.ok(other.ok);
  const p = other.value.props(cx, view({ id: "run_3", canCancel: true }));
  assert.equal(p.live, "/admin/pages/long-runs/run_3/live");
  assert.equal(p.cancelAction, "/admin/pages/long-runs/run_3/cancel");
});

test("the routes of a long-run component are mounted under its prefix", async () => {
  const { ui } = built("test");
  const lr = LongRuns.create(ui, new FakeRuns(), { prefix: "/admin/pages" });
  assert.ok(lr.ok);
  assert.deepEqual(
    lr.value.routes().map((r) => `${r.method} ${r.path}`),
    ["GET /admin/pages/long-runs/{id}/live", "GET /admin/pages/long-runs/{id}/refresh", "POST /admin/pages/long-runs/{id}/cancel"],
  );
});
