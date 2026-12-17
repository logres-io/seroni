import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { err, ok } from "@seroni/core";
import { acquireTestPostgres } from "@seroni/testing";
import {
  Grant,
  andStep,
  auditNone,
  businessRuleError,
  emit,
  type DomainEvent,
  type UseCase,
} from "@seroni/usecase";
import { useCaseName, eventTypeCode } from "@seroni/core";
import { RunErrorCode, STEP_FAILED_MESSAGE, TIMED_OUT_MESSAGE } from "../src/index.ts";
import { acmeAnn, buildRig, globexAnn, setAdminUrl, type Rig } from "./rig.ts";

let release: () => void = () => {};
const open: Rig[] = [];

async function rigOf(...a: Parameters<typeof buildRig>): Promise<Rig> {
  const r = await buildRig(...a);
  open.push(r);
  return r;
}

function metric(rig: Rig, name: string, labels: Record<string, string>): number {
  const fam = rig.boot.metrics.snapshot().families.find((f) => f.name === name);
  for (const s of fam?.series ?? []) {
    if (s.kind !== "counter") continue;
    if (Object.entries(labels).every(([k, v]) => s.labels[k] === v)) return s.value;
  }
  return 0;
}

describe("long runs: the lifecycle against PostgreSQL", () => {
  before(async () => {
    const pg = await acquireTestPostgres();
    setAdminUrl(pg.baseUrl);
    release = pg.release;
  });
  after(() => release());
  afterEach(async () => {
    while (open.length > 0) await open.pop()!.close();
  });

  it("a use case starts a run: the record, the work job and the deadline timer commit with the event", async () => {
    const rig = await rigOf();
    const id = await rig.startExport(acmeAnn(), 3);
    assert.ok(id.ok, JSON.stringify(id));
    assert.match(id.value, /^run_[0-9A-HJKMNP-TV-Z]{13}$/);
    const run = await rig.run(acmeAnn(), id.value);
    assert.equal(run.state, "QUEUED");
    assert.equal(run.client, "acme");
    assert.equal(run.startedBy, "usr_ann");
    assert.deepEqual(run.params, { pages: 3 });
    assert.equal(run.deadlineAt - run.createdAt, 3_600_000);

    const jobs = await rig.platform.jobs();
    assert.equal(jobs.length, 2);
    const [work, timer] = jobs;
    assert.equal(work?.code, "orders:long-run:orders-export");
    assert.equal(work?.targetUrl, "https://orders.example.test/fc/dispatch/long-runs");
    assert.equal(work?.clientCode, "acme");
    assert.equal(work?.messageGroup, id.value);
    assert.deepEqual(JSON.parse(work?.payload ?? ""), { run: id.value, seq: 1 });
    assert.equal(work?.scheduledFor, undefined);
    assert.deepEqual(JSON.parse(timer?.payload ?? ""), { run: id.value, deadline: true });
    assert.equal(timer?.messageGroup, undefined);
    assert.equal(timer?.scheduledFor, run.deadlineAt);
    // the use case's own event is there too
    assert.equal(await rig.count("SELECT count(*) AS n FROM outbox_messages WHERE type = 'EVENT'"), 1);
  });

  it("steps run to the end and the end event is in the outbox", async () => {
    const rig = await rigOf();
    const id = await rig.startExport(acmeAnn(), 3);
    assert.ok(id.ok);
    const n = await rig.platform.run();
    assert.ok(n.ok, JSON.stringify(n));
    const run = await rig.run(acmeAnn(), id.value);
    assert.equal(run.state, "SUCCEEDED");
    assert.deepEqual(run.result, { rows: 300 });
    assert.equal(run.steps, 3);
    assert.equal(await rig.count("SELECT count(*) AS n FROM export_pages WHERE run = $1", [id.value]), 3);

    const ended = await rig.endEvents(id.value);
    assert.equal(ended.length, 1);
    assert.equal(ended[0]?.type, "orders:long-run:run:ended");
    const text = JSON.stringify(ended[0]?.payload);
    const data = JSON.parse(String((ended[0]?.payload as Record<string, unknown>)["data"] ?? "{}"));
    assert.equal(data.state, "SUCCEEDED");
    assert.equal(data.kind, "orders-export");
    assert.equal(data.startedBy, "usr_ann");
    assert.equal(data.errorCode, undefined);
    assert.ok(data.finishedAt && data.createdAt && data.startedAt);
    // never the parameters, the checkpoint, the result
    assert.ok(!text.includes("pages\\\":3") && !text.includes("rows"), text);
    assert.equal(metric(rig, "fw_longrun_finished_total", { kind: "orders-export", state: "SUCCEEDED" }), 1);
    assert.equal(metric(rig, "fw_longrun_steps_total", { kind: "orders-export", outcome: "continued" }), 2);
    assert.equal(metric(rig, "fw_longrun_steps_total", { kind: "orders-export", outcome: "succeeded" }), 1);
    // the same correlation id as the use case that started it
    const row = await rig.rows("SELECT payload::text AS p FROM outbox_messages WHERE type = 'EVENT' ORDER BY id");
    const corrs = row.map((r) => JSON.parse(String(r["p"])).correlationId);
    assert.deepEqual([...new Set(corrs)], ["corr-1"]);
  });

  it("a process that dies after a checkpoint resumes without repeating finished work", async () => {
    const rig = await rigOf();
    const id = await rig.startExport(acmeAnn(), 4);
    assert.ok(id.ok);
    const [work] = await rig.platform.jobs();
    assert.ok(work);
    const cut = new AbortController();
    const inner = rig.stepFn;
    rig.stepFn = async (c, s) => {
      const out = await inner(c, s);
      if (s.number === 1) cut.abort(); // the delivery is cut short after the second step
      return out;
    };
    const first = await rig.platform.deliver(work, cut.signal);
    assert.ok(first.ok);
    assert.deepEqual(first.value, { retryInMs: 1000 });
    const mid = await rig.run(acmeAnn(), id.value);
    assert.equal(mid.state, "RUNNING");
    assert.equal(mid.steps, 2);
    // the platform redelivers the same job: PRIMARY KEY (run, page) would refuse a repeated page
    rig.stepFn = inner;
    const second = await rig.platform.deliver(work);
    assert.ok(second.ok, JSON.stringify(second));
    const end = await rig.run(acmeAnn(), id.value);
    assert.equal(end.state, "SUCCEEDED");
    assert.equal(end.steps, 4);
    assert.equal(await rig.count("SELECT count(*) AS n FROM export_pages WHERE run = $1", [id.value]), 4);
  });

  it("the same step job delivered twice does the work once", async () => {
    const rig = await rigOf({ env: { LONGRUN_DELIVERY_BUDGET: "0s" } });
    const id = await rig.startExport(acmeAnn(), 3);
    assert.ok(id.ok);
    const [first] = await rig.platform.jobs();
    assert.ok(first);
    assert.ok((await rig.platform.deliver(first)).ok); // QUEUED -> RUNNING and step 1, handing over
    const mid = await rig.run(acmeAnn(), id.value);
    assert.equal(mid.steps, 1);
    const again = await rig.platform.deliver(first); // job 1 again: superseded by job 2
    assert.ok(again.ok);
    assert.deepEqual(again.value, {});
    assert.equal((await rig.run(acmeAnn(), id.value)).steps, 1);
    // job 2 twice: the second finds the first's work done and its job superseded
    const jobs = await rig.platform.jobs();
    const second = jobs.find((j) => JSON.parse(j.payload).seq === 2);
    assert.ok(second);
    assert.ok((await rig.platform.deliver(second)).ok);
    assert.ok((await rig.platform.deliver(second)).ok);
    assert.equal((await rig.run(acmeAnn(), id.value)).steps, 2);
    const third = (await rig.platform.jobs()).find((j) => JSON.parse(j.payload).seq === 3);
    assert.ok(third);
    assert.ok((await rig.platform.deliver(third)).ok);
    assert.ok((await rig.platform.deliver(third)).ok); // a finished run: acknowledged
    const run = await rig.run(acmeAnn(), id.value);
    assert.equal(run.state, "SUCCEEDED");
    assert.equal(await rig.count("SELECT count(*) AS n FROM export_pages WHERE run = $1", [id.value]), 3);
    assert.equal((await rig.endEvents(id.value)).length, 1);
  });

  it("two workers on one run at once: one works, the other is put off", async () => {
    const rig = await rigOf();
    const id = await rig.startExport(acmeAnn(), 2);
    assert.ok(id.ok);
    const [work] = await rig.platform.jobs();
    assert.ok(work);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inStep = new Promise<void>((r) => (entered = r));
    const inner = rig.stepFn;
    let calls = 0;
    rig.stepFn = async (c, s) => {
      calls++;
      if (calls === 1) {
        entered();
        await held;
      }
      return inner(c, s);
    };
    const a = rig.platform.deliver(work);
    await inStep;
    const b = await rig.platform.deliver(work);
    assert.ok(b.ok);
    assert.deepEqual(b.value, { retryInMs: 2000 });
    release();
    assert.ok((await a).ok);
    assert.equal((await rig.run(acmeAnn(), id.value)).state, "SUCCEEDED");
    assert.equal(await rig.count("SELECT count(*) AS n FROM export_pages WHERE run = $1", [id.value]), 2);
  });

  it("cancel between steps ends the run CANCELLED with its event", async () => {
    const rig = await rigOf({ env: { LONGRUN_DELIVERY_BUDGET: "0s" } });
    const id = await rig.startExport(acmeAnn(), 5);
    assert.ok(id.ok);
    const [first] = await rig.platform.jobs();
    assert.ok(first);
    await rig.platform.deliver(first);
    const view = await rig.runs.cancel(acmeAnn(), id.value);
    assert.ok(view.ok, JSON.stringify(view));
    assert.equal(view.value.cancelRequested, true);
    assert.equal(view.value.canCancel, false);
    assert.equal(view.value.state, "RUNNING"); // only the worker ends a run
    const again = await rig.runs.cancel(acmeAnn(), id.value);
    assert.ok(again.ok); // safe to repeat
    await rig.platform.run();
    const run = await rig.run(acmeAnn(), id.value);
    assert.equal(run.state, "CANCELLED");
    assert.equal(run.steps, 1);
    const ended = await rig.endEvents(id.value);
    assert.equal(ended.length, 1);
    assert.equal(JSON.parse(String((ended[0]?.payload as Record<string, unknown>)["data"])).state, "CANCELLED");
  });

  it("cancel during a step lets the step finish and ends the run at the next", async () => {
    const rig = await rigOf();
    const id = await rig.startExport(acmeAnn(), 5);
    assert.ok(id.ok);
    const inner = rig.stepFn;
    rig.stepFn = async (c, s) => {
      const out = await inner(c, s);
      if (s.number === 1) {
        const v = await rig.runs.cancel(acmeAnn(), id.value); // from another connection, mid-step
        assert.ok(v.ok);
      }
      return out;
    };
    await rig.platform.run();
    const run = await rig.run(acmeAnn(), id.value);
    assert.equal(run.state, "CANCELLED");
    assert.equal(run.steps, 2);
    assert.equal(await rig.count("SELECT count(*) AS n FROM export_pages WHERE run = $1", [id.value]), 2);
  });

  it("a run cancelled before its first delivery is CANCELLED without a step", async () => {
    const rig = await rigOf();
    const id = await rig.startExport(acmeAnn(), 5);
    assert.ok(id.ok);
    assert.ok((await rig.runs.cancel(acmeAnn(), id.value)).ok);
    await rig.platform.run();
    const run = await rig.run(acmeAnn(), id.value);
    assert.equal(run.state, "CANCELLED");
    assert.equal(run.steps, 0);
    assert.equal(run.startedAt, undefined);
  });

  it("a failing step is retried after a backoff, then fails the run for good", async () => {
    const rig = await rigOf({ env: { LONGRUN_RETRY_BACKOFF: "5s" } });
    const id = await rig.startExport(acmeAnn(), 3);
    assert.ok(id.ok);
    rig.stepFn = async () => {
      throw new Error("secret detail the reader must never see");
    };
    await rig.platform.run();
    let run = await rig.run(acmeAnn(), id.value);
    assert.equal(run.state, "RUNNING");
    assert.equal(run.stepFailures, 1);
    assert.equal(run.nextAttemptAt, rig.clock.now() + 5000);
    let view = await rig.runs.view(acmeAnn(), id.value);
    assert.ok(view.ok);
    assert.equal(view.value.stepFailures, 1);
    assert.ok(view.value.nextAttemptAt);
    // the retry is a job scheduled for later: nothing is due yet
    assert.equal((await rig.platform.run()).ok && (await rig.run(acmeAnn(), id.value)).stepFailures, 1);
    rig.clock.advanceMs(5000);
    await rig.platform.run();
    run = await rig.run(acmeAnn(), id.value);
    assert.equal(run.stepFailures, 2);
    assert.equal(run.nextAttemptAt, rig.clock.now() + 10_000); // doubled
    rig.clock.advanceMs(10_000);
    await rig.platform.run();
    run = await rig.run(acmeAnn(), id.value);
    assert.equal(run.state, "FAILED");
    assert.equal(run.errorCode, RunErrorCode.STEP_FAILED);
    assert.equal(run.errorMessage, STEP_FAILED_MESSAGE);
    view = await rig.runs.view(acmeAnn(), id.value);
    assert.ok(view.ok);
    assert.deepEqual(view.value.error, { code: "STEP_FAILED", message: STEP_FAILED_MESSAGE });
    assert.ok(!JSON.stringify(view.value).includes("secret detail"));
    assert.ok(rig.logText().includes("secret detail"), "the error text is logged");
    const ended = await rig.endEvents(id.value);
    assert.equal(ended.length, 1);
    const data = JSON.parse(String((ended[0]?.payload as Record<string, unknown>)["data"]));
    assert.equal(data.state, "FAILED");
    assert.equal(data.errorCode, "STEP_FAILED");
    assert.ok(!JSON.stringify(ended[0]).includes("secret detail"));
    assert.equal(metric(rig, "fw_longrun_steps_total", { kind: "orders-export", outcome: "error" }), 3);
  });

  it("a step that fails on purpose ends the run with its own code and message", async () => {
    const rig = await rigOf();
    const id = await rig.startExport(acmeAnn(), 3);
    assert.ok(id.ok);
    rig.stepFn = async (_c, s) => s.fail("NO_SUCH_CUSTOMER", "There is no such customer.");
    await rig.platform.run();
    const run = await rig.run(acmeAnn(), id.value);
    assert.equal(run.state, "FAILED");
    assert.equal(run.errorCode, "NO_SUCH_CUSTOMER");
    assert.equal(run.errorMessage, "There is no such customer.");
    assert.equal(run.steps, 1);
  });

  it("the limit holds under concurrent starts: exactly the limit succeed", async () => {
    const rig = await rigOf();
    const results = await Promise.all(Array.from({ length: 8 }, () => rig.startExport(acmeAnn(), 3)));
    const good = results.filter((r) => r.ok);
    const bad = results.filter((r) => !r.ok);
    assert.equal(good.length, 2, JSON.stringify(results));
    assert.equal(bad.length, 6);
    for (const b of bad) {
      assert.ok(!b.ok);
      assert.equal(b.error.kind, "BUSINESS_RULE");
      assert.equal(b.error.code, "LONG_RUN_LIMIT");
      assert.deepEqual(b.error.details, { kind: "orders-export", limit: "2" });
    }
    assert.equal(await rig.count("SELECT count(*) AS n FROM fw_long_runs"), 2);
    assert.equal(await rig.count("SELECT count(*) AS n FROM outbox_messages WHERE type = 'DISPATCH_JOB'"), 4);
    // another client has its own limit, and a finished run frees a place
    assert.ok((await rig.startExport(globexAnn(), 3)).ok);
    await rig.platform.run();
    assert.ok((await rig.startExport(acmeAnn(), 1)).ok);
  });

  it("a starting use case that rolls back leaves no run and no job", async () => {
    const rig = await rigOf();
    const runs = rig.runs;
    const events = rig.events;
    const kind = rig.kind;
    const uc: UseCase<Record<string, never>, DomainEvent> = {
      name: useCaseName("request-then-refuse"),
      auditData: auditNone(),
      authorize: () => ok(Grant.public()),
      async execute(cx) {
        const started = runs.start(cx, kind, { pages: 2 });
        if (!started.ok) return started;
        const ev = events.of(cx, eventTypeCode("orders:export:export:requested"), started.value.id, {});
        const plan = started.value.addTo(emit(ev));
        // a later step of the same plan refuses: the start must go with it
        return ok(
          andStep(plan, {
            client: cx.client,
            write: async () => err(businessRuleError("NOPE", "no")),
          }),
        );
      },
    };
    const res = await rig.runner.run(uc, acmeAnn(), {});
    assert.ok(!res.ok);
    assert.equal(res.error.code, "NOPE");
    assert.equal(await rig.count("SELECT count(*) AS n FROM fw_long_runs"), 0);
    assert.equal(await rig.count("SELECT count(*) AS n FROM outbox_messages"), 0);
  });

  it("the repair loop ends a run whose jobs were lost, once it is a grace past its deadline", async () => {
    const rig = await rigOf();
    const id = await rig.startExport(acmeAnn(), 3);
    assert.ok(id.ok);
    await rig.rows("SELECT 1 AS n");
    const del = await rig.db.execute("DELETE FROM outbox_messages WHERE type = 'DISPATCH_JOB'");
    assert.ok(del.ok);
    // within the grace nothing happens
    rig.clock.advanceMs(3_600_000 + 5 * 60_000);
    assert.deepEqual(await rig.runs.repair(), { repaired: 0, failures: [] });
    assert.equal((await rig.run(acmeAnn(), id.value)).state, "QUEUED");
    rig.clock.advanceMs(6 * 60_000);
    assert.deepEqual(await rig.runs.repair(), { repaired: 1, failures: [] });
    const run = await rig.run(acmeAnn(), id.value);
    assert.equal(run.state, "FAILED");
    assert.equal(run.errorCode, RunErrorCode.TIMED_OUT);
    assert.equal(run.errorMessage, TIMED_OUT_MESSAGE);
    assert.equal(metric(rig, "fw_longrun_repaired_total", { kind: "orders-export" }), 1);
    assert.ok(rig.logs.some((l) => l.level === "warn" && l.msg.startsWith("long run repaired")));
    const ended = await rig.endEvents(id.value);
    assert.equal(ended.length, 1);
    const row = await rig.rows("SELECT payload::text AS p FROM outbox_messages WHERE type = 'EVENT' ORDER BY id");
    const ev = row.map((r) => JSON.parse(String(r["p"]))).find((p) => String(p.type).endsWith("ended"));
    assert.equal(ev.correlationId, "corr-1");
    assert.deepEqual(await rig.runs.repair(), { repaired: 0, failures: [] });
  });

  it("the deadline timer waits for its time and then times the run out", async () => {
    const rig = await rigOf();
    const id = await rig.startExport(acmeAnn(), 3);
    assert.ok(id.ok);
    const timer = (await rig.platform.jobs()).find((j) => JSON.parse(j.payload).deadline === true);
    assert.ok(timer);
    const early = await rig.platform.deliver(timer);
    assert.ok(early.ok);
    assert.ok((early.value.retryInMs ?? 0) > 0);
    assert.equal((await rig.run(acmeAnn(), id.value)).state, "QUEUED");
    rig.clock.advanceMs(3_600_000);
    const late = await rig.platform.deliver(timer);
    assert.ok(late.ok);
    assert.deepEqual(late.value, {});
    const run = await rig.run(acmeAnn(), id.value);
    assert.equal(run.state, "FAILED");
    assert.equal(run.errorCode, "TIMED_OUT");
    // the work job of a run past its deadline finds the run ended
    const [work] = await rig.platform.jobs();
    assert.ok(work);
    assert.ok((await rig.platform.deliver(work)).ok);
    assert.equal(await rig.count("SELECT count(*) AS n FROM export_pages"), 0);
  });
});
