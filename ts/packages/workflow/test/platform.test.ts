import { createHmac } from "node:crypto";
import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { PrincipalId, ok, type Context } from "@seroni/core";
import { TestClient, compileApp, type HttpMiddleware } from "@seroni/http";
import { Receivers } from "@seroni/logres";
import { serveWorkflows } from "@seroni/logres/workflow";
import { KeyResolvers, MemoryRateLimiter, createRateLimitPolicy, rateLimitMiddleware } from "@seroni/ratelimit";
import { acquireTestPostgres } from "@seroni/testing";
import { emit } from "@seroni/usecase";
import {
  SignedWebhookURL,
  defineKind,
  defineToken,
  type WorkflowBuilder,
  type WorkflowKind,
  type Workflows,
} from "../src/index.ts";
import { approval, expenseBuilder, expenseKind, newBehavior } from "./expense.ts";
import { HOUR, buildRig, makeCtx, type Rig, type RigOptions } from "./rig.ts";

// The suites build the module from `../src`; `@seroni/logres/*` is compiled against the package's `dist`, whose classes with
// `#private` fields are a different type to the checker. The same code runs; the cast only bridges the two declarations.
const distWorkflows = (w: unknown): Parameters<typeof serveWorkflows>[1] => w as Parameters<typeof serveWorkflows>[1];


let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
const rigs: Rig[] = [];
before(async () => {
  pg = await acquireTestPostgres();
});
// Each rig holds its own pool: closing them only at the end runs the server out of connections.
afterEach(async () => {
  for (const r of rigs.splice(0).reverse()) await r.close();
});
after(() => {
  pg.release();
});

async function rig(opts: RigOptions = {}, ...builders: readonly WorkflowBuilder<never, never, never>[]): Promise<Rig> {
  const res = await buildRig(pg.baseUrl, {
    ...opts,
    register: (w: Workflows) => {
      for (const b of builders) {
        const r = w.register(b as never);
        assert.ok(r.ok, JSON.stringify(r));
      }
    },
  });
  assert.ok(res.ok, JSON.stringify(res));
  rigs.push(res.value);
  return res.value;
}

async function start<I, D, O>(r: Rig, ctx: Context, kind: WorkflowKind<I, D, O>, input: I, opts = {}): Promise<string> {
  let id = "";
  const res = await r.runPlan(ctx, (_cx, ev) => {
    const s = r.workflows.start(ctx, kind, input, opts);
    if (!s.ok) return s;
    id = s.value.id;
    return ok(s.value.addTo(emit(ev)));
  });
  assert.ok(res.ok, JSON.stringify(res));
  return id;
}

async function view(r: Rig, ctx: Context, id: string) {
  const v = await r.workflows.view(ctx, id);
  assert.ok(v.ok && v.value, JSON.stringify(v));
  return v.value;
}

const C1 = makeCtx("acme");

// ---- small kinds -------------------------------------------------------------------------------

const loopKind = defineKind<{ n: number }, { n: number }, { n: number }>("looper", {
  initialState: "spin",
  maxTransitions: 5,
});
const loopB = () =>
  loopKind
    .define((i) => i)
    .txState("spin", { transitionsTo: ["spin", "end"] }, (s) => s.goto("spin", { n: s.data.n + 1 }))
    .txState("end", { terminal: true }, (s) => s.complete({ n: s.data.n }, s.data));

const undeclaredKind = defineKind<unknown, unknown, unknown>("undeclared", { initialState: "a" });
const undeclaredB = () =>
  undeclaredKind
    .define(() => ({}))
    .txState("a", { transitionsTo: ["b"] }, (s) => (s.goto as (t: string, d: unknown) => never)("c", {}))
    .txState("b", { transitionsTo: ["c"] }, (s) => (s.goto as (t: string, d: unknown) => never)("c", {}))
    .txState("c", { terminal: true }, (s) => s.complete({}, {}));

const napKind = defineKind<unknown, unknown, unknown>("napper", { initialState: "nap", defaultTimeoutMs: 20 * 24 * HOUR });
const napB = () =>
  napKind
    .define(() => ({}))
    .txState("nap", { transitionsTo: ["wake"] }, (s) => s.sleep(15 * 24 * HOUR, "wake", s.data))
    .txState("wake", { terminal: true }, (s) => s.complete({}, {}));

const deadlineKind = defineKind<unknown, unknown, unknown>("deadline", { initialState: "hold", defaultTimeoutMs: 2 * HOUR });
const hold = defineToken<string>("hold");
const deadlineB = () =>
  deadlineKind
    .define(() => ({}))
    .waitState("hold", { transitionsTo: ["end"] }, (_r, _d, w) => w.onSignal(hold.for("x"), (s) => s.goto("end", s.data)))
    .txState("end", { terminal: true }, (s) => s.complete({}, {}));

const failKind = defineKind<unknown, { tries: number }, unknown>("failing", { initialState: "boom" });
const failB = () =>
  failKind
    .define(() => ({ tries: 0 }))
    .txState("boom", { transitionsTo: ["fine"] }, (s) => {
      if (s.data.tries === 0) {
        throw new Error("first try always breaks");
      }
      return s.goto("fine", s.data);
    })
    .txState("fine", { terminal: true }, (s) => s.complete({}, s.data));

const purgeKind = defineKind<{ secret: string }, { secret: string }, { ok: boolean }>("purger", {
  initialState: "go",
  purgeWhenFinished: true,
});
const purgeB = () =>
  purgeKind
    .define((i) => i)
    .txState("go", { terminal: true }, (s) => s.complete({ ok: true }, s.data));

// ---- tests -------------------------------------------------------------------------------------

describe("run-time guards", () => {
  it("fails a loop at maxTransitions", async () => {
    const r = await rig({}, loopB() as never);
    const id = await start(r, C1, loopKind, { n: 0 });
    await r.platform.run();
    const v = await view(r, C1, id);
    assert.equal(v.state, "FAILED");
    assert.equal(v.errorCode, "MAX_TRANSITIONS_EXCEEDED");
  });

  it("fails a goto to a state the handler did not declare with UNDECLARED_TRANSITION", async () => {
    const r = await rig({}, undeclaredB() as never);
    const id = await start(r, C1, undeclaredKind, {});
    await r.platform.run();
    const v = await view(r, C1, id);
    assert.equal(v.state, "FAILED");
    assert.equal(v.errorCode, "UNDECLARED_TRANSITION");
    assert.equal(v.errorStep, "a");
  });

  it("fails a waiting run at its overall deadline (TIMED_OUT) and frees the token", async () => {
    const r = await rig({}, deadlineB() as never);
    const id = await start(r, C1, deadlineKind, {}, { claim: ["hold:x"] });
    await r.platform.run();
    assert.equal((await view(r, C1, id)).state, "WAITING");
    r.clock.advanceMs(3 * HOUR);
    await r.platform.run();
    const v = await view(r, C1, id);
    assert.equal(v.state, "FAILED");
    assert.equal(v.errorCode, "TIMED_OUT");
    assert.equal(await r.count("SELECT count(*)::int AS n FROM fw_workflow_waits"), 0);
  });

  it("a state that throws retries then fails with STEP_FAILED, and the operator can retry a failed run", async () => {
    const r = await rig({}, failB() as never);
    const id = await start(r, C1, failKind, {});
    for (let i = 0; i < 6; i++) {
      await r.platform.run();
      r.clock.advanceMs(HOUR);
    }
    const v = await view(r, C1, id);
    assert.equal(v.state, "FAILED");
    assert.equal(v.errorCode, "STEP_FAILED");
    assert.equal(v.errorStep, "boom");
    const notFailed = await r.workflows.operatorRetry(C1, "wfr_nothing");
    assert.ok(!notFailed.ok);
    assert.equal(notFailed.error.code, "WORKFLOW_NOT_FOUND");
    const retried = await r.workflows.operatorRetry(C1, id, "try again");
    assert.ok(retried.ok, JSON.stringify(retried));
    const again = await r.workflows.operatorRetry(C1, id);
    assert.ok(!again.ok);
    assert.equal(again.error.code, "WORKFLOW_NOT_FAILED");
  });

  it("purges input, data and output when a run ends", async () => {
    const r = await rig({}, purgeB() as never);
    const id = await start(r, C1, purgeKind, { secret: "s3cret" });
    await r.platform.run();
    const v = await view(r, C1, id);
    assert.equal(v.state, "COMPLETED");
    assert.equal(v.purged, true);
    const p = await r.workflows.payload(C1, id);
    assert.ok(p.ok && p.value);
    assert.equal(p.value.purged, true);
    assert.equal(p.value.input, undefined);
    const raw = await r.rowsOf("SELECT input::text AS i, data::text AS d FROM fw_workflow_runs WHERE id = $1", [id]);
    assert.ok(!JSON.stringify(raw).includes("s3cret"));
  });
});

describe("sleep hops", () => {
  it("chains max-sleep-hop jobs for a long sleep and wakes at the end", async () => {
    const r = await rig({}, napB() as never);
    const id = await start(r, C1, napKind, {});
    await r.platform.run();
    const v = await view(r, C1, id);
    assert.equal(v.state, "SLEEPING");
    const t0 = r.clock.now();
    const jobs = (await r.platform.jobs()).filter((j) => !j.deadline);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0]?.scheduledFor, t0 + 7 * 24 * HOUR, "first hop is capped at 7d");
    r.clock.advanceMs(7 * 24 * HOUR);
    await r.platform.run();
    const j2 = (await r.platform.jobs()).filter((j) => !j.deadline);
    assert.equal(j2.length, 1);
    assert.equal(j2[0]?.scheduledFor, t0 + 14 * 24 * HOUR);
    assert.equal((await view(r, C1, id)).state, "SLEEPING");
    r.clock.advanceMs(7 * 24 * HOUR);
    await r.platform.run();
    const j3 = (await r.platform.jobs()).filter((j) => !j.deadline);
    assert.equal(j3[0]?.scheduledFor, t0 + 15 * 24 * HOUR);
    r.clock.advanceMs(24 * HOUR);
    await r.platform.run();
    assert.equal((await view(r, C1, id)).state, "COMPLETED");
  });
});

describe("reads and operator actions", () => {
  it("lists, shows the waits inbox, and lets an operator deliver a signal", async () => {
    const b = newBehavior();
    const r = await rig({}, expenseBuilder(b) as never);
    const id = await start(r, C1, expenseKind, { id: "o1", amount: 5 }, { attrs: { dept: "ops" } });
    await r.platform.run();
    r.clock.advanceMs(HOUR);
    await r.platform.run();
    const list = await r.workflows.list(C1, { workflow: "approve-expense", state: "WAITING" });
    assert.ok(list.ok);
    assert.equal(list.value.items.length, 1);
    const byAttr = await r.workflows.list(C1, { attrName: "dept", attrValue: "ops" });
    assert.ok(byAttr.ok && byAttr.value.items.length === 1);
    const none = await r.workflows.list(C1, { attrName: "dept", attrValue: "other" });
    assert.ok(none.ok && none.value.items.length === 0);
    const waits = await r.workflows.pendingWaits(C1);
    assert.ok(waits.ok);
    assert.equal(waits.value.length, 1);
    assert.equal(waits.value[0]?.token, "approval:o1");
    assert.equal(waits.value[0]?.assigneeRole, "manager");
    // Another run's token is not a wait of this run.
    const other = await start(r, C1, expenseKind, { id: "o2", amount: 5 });
    await r.platform.run();
    r.clock.advanceMs(HOUR);
    await r.platform.run();
    const crossed = await r.workflows.operatorSignal(C1, id, "approval:o2", { approved: false, by: "ops" }, "");
    assert.ok(!crossed.ok && crossed.error.code === "WORKFLOW_WAIT_NOT_FOUND", JSON.stringify(crossed));
    assert.equal((await view(r, C1, other)).state, "WAITING");
    const sig = await r.workflows.operatorSignal(C1, id, "approval:o1", { approved: false, by: "ops" }, "by hand");
    assert.ok(sig.ok, JSON.stringify(sig));
    await r.platform.run();
    assert.equal((await view(r, C1, id)).currentState, "mark-rejected");
    const bad = await r.workflows.operatorSignal(C1, id, "nope", {});
    assert.ok(!bad.ok);
    assert.ok(r.workflows.definitions().some((d) => d.name === "approve-expense" && d.mermaid.startsWith("stateDiagram-v2")));
  });
});

describe("start-up", () => {
  it("refuses when the partitioned tables are not registered", async () => {
    const res = await buildRig(pg.baseUrl, { noPartitionTables: true });
    assert.ok(!res.ok);
    const text = res.error.problems.map((p) => p.message).join("\n");
    for (const t of ["fw_workflow_runs", "fw_workflow_transitions", "fw_workflow_resumes", "fw_workflow_attributes"]) {
      assert.ok(text.includes(t), text);
    }
  });

  it("reports every build problem at once, and a bad setting at configure", async () => {
    const res = await buildRig(pg.baseUrl, {
      env: { WORKFLOW_DISPATCH_POOL_ID: "not valid!", WORKFLOW_DISPATCH_POOL_CODE: "also bad!" },
      noPartitionTables: true,
    });
    assert.ok(!res.ok);
    const text = JSON.stringify(res.error.problems);
    assert.ok(text.includes("workflow.dispatch-pool-id"), text);
    assert.ok(text.includes("workflow.dispatch-pool-code"), text);
    assert.ok(text.includes("fw_workflow_runs"), text);
    const both = await buildRig(pg.baseUrl, { env: { WORKFLOW_DISPATCH_POOL_ID: "p1", WORKFLOW_DISPATCH_POOL_CODE: "c1" } });
    assert.ok(!both.ok && JSON.stringify(both.error.problems).includes("cannot be set together"));
    const small = await buildRig(pg.baseUrl, { env: { WORKFLOW_MAX_PAYLOAD_BYTES: "10" } });
    assert.ok(!small.ok && JSON.stringify(small.error.problems).includes("workflow.max-payload-bytes"));
  });

  it("refuses local delivery outside local and test, and webhooks without a base URL and key", async () => {
    const limit: HttpMiddleware = async (s, next) => next(s);
    const res = await buildRig(pg.baseUrl, {
      env: { APP_ENV: "production" },
      build: { localDelivery: true, webhooks: { limit } },
    });
    assert.ok(!res.ok);
    const text = JSON.stringify(res.error.problems);
    assert.ok(text.includes("localDelivery"), text);
    assert.ok(text.includes("workflow.webhook-public-base-url"), text);
    assert.ok(text.includes("workflow.webhook-signing-key"), text);
  });

  it("reports a registration with a bad graph and a duplicate name", async () => {
    const r = await rig({}, expenseBuilder(newBehavior()) as never);
    const dup = r.workflows.register(expenseBuilder(newBehavior()));
    assert.ok(!dup.ok);
    assert.ok(JSON.stringify(dup.error.problems).includes("already registered"));
    const kind = defineKind<unknown, unknown, unknown>("broken", { initialState: "x" });
    const bad = r.workflows.register(kind.define(() => ({})).txState("y", {}, (s) => s.complete({}, {})));
    assert.ok(!bad.ok);
    assert.ok(bad.error.problems.length >= 2);
  });

  it("the local driver delivers jobs in process and refuses a platform target", async () => {
    const r = await rig({ build: { localDelivery: true } }, expenseBuilder(newBehavior()) as never);
    assert.equal(r.workflows.deliversLocally(), true);
    assert.ok(!r.workflows.deliverTo("orders", "https://orders.test/x/dispatch/workflows").ok);
    const id = await start(r, C1, expenseKind, { id: "l1", amount: 1 });
    const n = await r.workflows.pollLocal();
    assert.ok(n.ok && n.value >= 1, JSON.stringify(n));
    assert.equal((await view(r, C1, id)).state, "SLEEPING");
    r.clock.advanceMs(HOUR);
    await r.workflows.pollLocal();
    assert.equal((await view(r, C1, id)).state, "WAITING");
  });
});

describe("signed delivery through the real receivers", () => {
  const secret = "test-signing-secret-0123456789";

  function receivers(r: Rig): Receivers {
    return new Receivers({
      application: "orders",
      subscriptionTargetBaseUrl: "https://orders.test",
      gate: { signingSecret: secret, clock: r.clock },
      servicePrincipal: { id: PrincipalId.of("svc_orders"), kind: "service", permissions: [] },
      clock: r.clock,
    });
  }

  function sign(r: Rig, body: string, code: string) {
    const ts = Math.floor(r.clock.now() / 1000);
    const sig = createHmac("sha256", secret).update(`${ts}${body}`).digest("hex");
    return {
      headers: new Headers({
        "X-FlowCatalyst-Signature": sig,
        "X-FlowCatalyst-Timestamp": String(ts),
        "X-Dispatch-Job-Id": "job_1",
        "X-Event-Type": code,
        "X-FlowCatalyst-Client": "clt_0000000000001:acme",
      }),
      bytes: new TextEncoder().encode(body),
    };
  }

  it("delivers a signed job, rejects a forged one, and returns the sync definitions", async () => {
    const r = await rig({ skipDeliverTo: true }, expenseBuilder(newBehavior()) as never);
    const rc = receivers(r);
    const defs = serveWorkflows(rc, distWorkflows(r.workflows));
    assert.ok(defs.ok, JSON.stringify(defs));
    assert.equal(defs.value.eventTypes[0]?.code, "orders:workflow:run:ended");
    const p = defs.value.processes[0];
    assert.equal(p?.code, "orders:workflow:approve-expense");
    assert.equal(p?.diagramType, "mermaid");
    assert.ok(p?.body?.startsWith("stateDiagram-v2"));
    assert.deepEqual(p?.tags, ["workflow"]);

    const id = await start(r, C1, expenseKind, { id: "s1", amount: 1 });
    const job = (await r.platform.jobs()).find((j) => !j.deadline);
    assert.ok(job);
    assert.equal(job.targetUrl, "https://orders.test/fc/dispatch/workflows");
    const ok1 = sign(r, job.payload, job.code);
    const res = await rc.handleDispatch(ok1.headers, ok1.bytes, "workflows");
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ack: true });
    assert.equal((await view(r, C1, id)).state, "SLEEPING");

    const forged = sign(r, job.payload, job.code);
    forged.headers.set("X-FlowCatalyst-Signature", "00".repeat(32));
    const bad = await rc.handleDispatch(forged.headers, forged.bytes, "workflows");
    assert.notEqual(bad.status, 200);

    r.clock.advanceMs(HOUR);
    const [wake] = (await r.platform.jobs()).filter((j) => !j.deadline && j.id !== job.id);
    assert.ok(wake);
    const again = sign(r, wake.payload, wake.code);
    const res2 = await rc.handleDispatch(again.headers, again.bytes, "workflows");
    assert.equal(res2.status, 200);
    assert.equal((await view(r, C1, id)).state, "WAITING");
  });

  it("serveWorkflows is refused beside local delivery", async () => {
    const r = await rig({ build: { localDelivery: true } }, expenseBuilder(newBehavior()) as never);
    const res = serveWorkflows(receivers(r), distWorkflows(r.workflows));
    assert.ok(!res.ok);
  });
});

describe("signed webhooks", () => {
  async function webhookRig(burst = 100): Promise<{ r: Rig; client: TestClient }> {
    const holder: { clock?: Rig["clock"] } = {};
    const limit: HttpMiddleware = async (s, next) => {
      void holder;
      return limiter(s, next);
    };
    let limiter: HttpMiddleware = async (s, next) => next(s);
    const r = await rig(
      {
        env: { WORKFLOW_WEBHOOK_PUBLIC_BASE_URL: "https://hooks.test" },
        build: { webhooks: { limit } },
      },
      expenseBuilder(newBehavior()) as never,
    );
    const rl = MemoryRateLimiter.create("wf-test", createRateLimitPolicy(burst, 1_000_000_000n, burst), { clock: r.clock });
    limiter = rateLimitMiddleware({
      limiter: rl,
      keyResolver: KeyResolvers.clientAddress(),
      metrics: r.boot.metrics,
      logger: r.boot.logger,
    });
    const app = compileApp({
      routes: [...r.workflows.routes()],
      clock: r.clock,
      ids: r.boot.ids,
      metrics: r.boot.metrics,
      logger: r.boot.logger,
    });
    assert.ok(app.ok, JSON.stringify(app));
    return { r, client: new TestClient(app.value) };
  }

  it("mints a redacted URL that resumes a token, and refuses forged, expired and oversize calls", async () => {
    const { r, client } = await webhookRig();
    const id = await start(r, C1, expenseKind, { id: "w1", amount: 1 });
    await r.platform.run();
    r.clock.advanceMs(HOUR);
    await r.platform.run();
    const minted = r.workflows.webhookUrl(C1, approval.for("w1").raw, 10 * 60_000);
    assert.ok(minted.ok);
    const u = minted.value;
    assert.ok(u instanceof SignedWebhookURL);
    assert.ok(!String(u).includes("hooks.test"));
    assert.ok(!`${u}`.includes("workflow-webhooks"));
    assert.throws(() => JSON.stringify(u));
    const url = new URL(u.url());
    assert.equal(url.origin, "https://hooks.test");

    const get = await client.send({ method: "GET", path: url.pathname });
    assert.equal(get.status, 405);
    const forged = await client.send({ method: "POST", path: `${url.pathname}x`, json: { approved: true, by: "x" } });
    assert.equal(forged.status, 403);
    const big = await client.send({ method: "POST", path: url.pathname, body: JSON.stringify({ pad: "x".repeat(70_000) }), headers: { "Content-Type": "application/json" } });
    assert.equal(big.status, 413);
    const badJson = await client.send({ method: "POST", path: url.pathname, body: "{nope", headers: { "Content-Type": "application/json" } });
    assert.equal(badJson.status, 400);
    // a byte order mark is not JSON, as Go's json.Valid has it
    const bom = await client.send({ method: "POST", path: url.pathname, body: '\uFEFF{"approved":true,"by":"ext"}', headers: { "Content-Type": "application/json" } });
    assert.equal(bom.status, 400);
    const good = await client.send({ method: "POST", path: url.pathname, json: { approved: true, by: "ext" } });
    assert.equal(good.status, 202);
    assert.equal(good.headers.get("Cache-Control"), "no-store");
    await r.platform.run();
    assert.equal((await view(r, C1, id)).state, "COMPLETED");

    const none = await client.send({ method: "POST", path: url.pathname, json: { approved: true, by: "ext" } });
    assert.equal(none.status, 404);

    const short = r.workflows.webhookUrl(C1, "approval:w1", 5_000);
    assert.ok(short.ok);
    r.clock.advanceMs(6_000);
    const expired = await client.send({ method: "POST", path: new URL(short.value.url()).pathname, json: {} });
    assert.equal(expired.status, 403);

    assert.ok(!r.workflows.webhookUrl(C1, "t", 500).ok);
    assert.ok(!r.workflows.webhookUrl(C1, "t", 100 * 24 * HOUR).ok);
  });

  it("is rate limited", async () => {
    const { r, client } = await webhookRig(2);
    const u = r.workflows.webhookUrl(C1, "approval:none", 60_000);
    assert.ok(u.ok);
    const path = new URL(u.value.url()).pathname;
    const codes: number[] = [];
    for (let i = 0; i < 4; i++) codes.push((await client.send({ method: "POST", path, json: {} })).status);
    assert.ok(codes.includes(429), codes.join(","));
  });
});
