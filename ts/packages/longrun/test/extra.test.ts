import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, afterEach, before, describe, it } from "node:test";
import { PrincipalId, err, ok, type LoopGate } from "@seroni/core";
import { Receivers } from "@seroni/logres";
import { serveLongRuns } from "@seroni/logres/longrun";
import { acquireTestPostgres } from "@seroni/testing";
import type { Disposition } from "../src/index.ts";
import { acmeAnn, buildRig, httpClient, setAdminUrl, type Rig } from "./rig.ts";

// The suites build the module from `../src`; `@seroni/logres/*` is compiled against the package's `dist`, whose classes with
// `#private` fields are a different type to the checker. The same code runs; the cast only bridges the two declarations.
const distRuns = (runs: unknown): Parameters<typeof serveLongRuns>[1] => runs as Parameters<typeof serveLongRuns>[1];


let release: () => void = () => {};
const open: Rig[] = [];

async function rigOf(...a: Parameters<typeof buildRig>): Promise<Rig> {
  const r = await buildRig(...a);
  open.push(r);
  return r;
}

async function eventually(what: string, f: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await f()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`timed out waiting for ${what}`);
}

function receiversOf(rig: Rig, baseUrl: string | undefined): Receivers {
  return new Receivers({
    application: "orders",
    prefix: "/fc",
    ...(baseUrl !== undefined ? { subscriptionTargetBaseUrl: baseUrl } : {}),
    gate: { signingSecret: "s", requireSignature: true, clock: rig.clock },
    servicePrincipal: { id: PrincipalId.of("prn_svc"), kind: "service", permissions: [] },
    clock: rig.clock,
  });
}

function endState(ev: { payload: Record<string, unknown> } | undefined): Record<string, unknown> {
  return JSON.parse(String(ev?.payload["data"])) as Record<string, unknown>;
}

describe("long runs: more of the contract", () => {
  before(async () => {
    const pg = await acquireTestPostgres();
    setAdminUrl(pg.baseUrl);
    release = pg.release;
  });
  after(() => release());
  afterEach(async () => {
    while (open.length > 0) await open.pop()!.close();
  });

  it("a process that dies after a step's effect and before its checkpoint loses nothing and repeats only that step", async () => {
    const rig = await rigOf();
    const id = await rig.startExport(acmeAnn(), 3);
    assert.ok(id.ok);
    const [work] = await rig.platform.jobs();
    assert.ok(work);
    const inner = rig.stepFn;
    /** An effect outside the step's transaction, as an object-store write is: keyed, so safe to repeat. */
    const outside = new Map<string, number>();
    const effect = (run: string, page: number): void => {
      outside.set(`${run}/${page}`, (outside.get(`${run}/${page}`) ?? 0) + 1);
    };
    const dead = new Promise<void>((died) => {
      rig.stepFn = async (c, s) => {
        const out = await inner(c, s);
        effect(s.run, s.checkpoint.page + 1);
        if (s.number !== 1) return out;
        // the connection goes and the code never runs on: the transaction is rolled back
        const pid = await s.tx.query("SELECT pg_backend_pid() AS pid");
        assert.ok(pid.ok);
        await rig.rows("SELECT pg_terminate_backend($1::int)", [Number(pid.value.rows[0]?.["pid"])]);
        died();
        return new Promise<never>(() => {});
      };
    });
    void rig.platform.deliver(work);
    await dead;
    const mid = await rig.run(acmeAnn(), id.value);
    assert.deepEqual([mid.state, mid.steps, mid.stepFailures], ["RUNNING", 1, 0]);
    assert.equal(await rig.count("SELECT count(*) AS n FROM export_pages"), 1);

    // the platform had no answer and delivers the same job again
    rig.stepFn = async (c, s) => {
      effect(s.run, s.checkpoint.page + 1);
      return inner(c, s);
    };
    const again = await rig.platform.deliver(work);
    assert.ok(again.ok, JSON.stringify(again));
    const end = await rig.run(acmeAnn(), id.value);
    assert.deepEqual([end.state, end.steps], ["SUCCEEDED", 3]);
    assert.equal(await rig.count("SELECT count(*) AS n FROM export_pages"), 3);
    assert.deepEqual([...outside.values()], [1, 2, 1]);
  });

  it("a delivery gate holds, drops or refuses a run's deliveries, and the repair loop still ends it", async () => {
    for (const local of [false, true]) {
      const rig = await rigOf({ local });
      const asked: string[] = [];
      let answer: Disposition | undefined = { retryInMs: 60_000 };
      rig.runs.gateDeliveries(async (ctx, kind) => {
        asked.push(`${ctx.client}:${kind}`);
        return ok(answer);
      });
      const deliverAll = async (): Promise<void> => {
        const out = local ? await rig.runs.pollLocal() : await rig.platform.run();
        assert.ok(out.ok, JSON.stringify(out));
      };
      const id = await rig.startExport(acmeAnn(), 2);
      assert.ok(id.ok);
      await deliverAll();
      assert.deepEqual(asked, ["acme:orders-export"]);
      assert.equal((await rig.run(acmeAnn(), id.value)).state, "QUEUED");
      answer = undefined;
      rig.clock.advanceMs(60_000);
      await deliverAll();
      assert.equal((await rig.run(acmeAnn(), id.value)).state, "SUCCEEDED");

      answer = { retryInMs: 60_000 };
      const late = await rig.startExport(acmeAnn(), 2);
      assert.ok(late.ok);
      rig.clock.advanceMs(25 * 3_600_000);
      assert.equal((await rig.runs.repair()).repaired, 1);
      assert.equal((await rig.run(acmeAnn(), late.value)).state, "FAILED");

      const dropped = await rig.startExport(acmeAnn(), 2);
      assert.ok(dropped.ok);
      answer = {};
      await deliverAll();
      assert.equal((await rig.run(acmeAnn(), dropped.value)).state, "QUEUED");
      const delivery = { run: dropped.value, seq: 1, deadline: false };
      answer = { rejected: "not served" };
      assert.deepEqual(await rig.runs.deliver(acmeAnn(), delivery), ok({ rejected: "not served" }));
      rig.runs.gateDeliveries(async () => err({ message: "the registry cannot be read" }));
      assert.equal((await rig.runs.deliver(acmeAnn(), delivery)).ok, false);
    }
  });

  it("every way a run ends writes one end event with its state and code, and none before the end", async () => {
    const rig = await rigOf({ env: { LONGRUN_RETRY_BACKOFF: "0s" } });
    const ok = await rig.startExport(acmeAnn(), 2);
    assert.ok(ok.ok);
    const [firstJob] = await rig.platform.jobs();
    assert.ok(firstJob);
    // one step in, still no end event
    const cut = new AbortController();
    const inner = rig.stepFn;
    rig.stepFn = async (c, s) => {
      const out = await inner(c, s);
      cut.abort();
      return out;
    };
    await rig.platform.deliver(firstJob, cut.signal);
    assert.equal((await rig.endEvents()).length, 0);
    rig.stepFn = inner;
    await rig.platform.run();

    const failed = await rig.startExport(acmeAnn(), 2);
    assert.ok(failed.ok);
    rig.stepFn = async (_c, s) => s.fail("OUT_OF_STOCK", "Nothing left.");
    await rig.platform.run();

    const cancelled = await rig.startExport(acmeAnn(), 2);
    assert.ok(cancelled.ok);
    assert.ok((await rig.runs.cancel(acmeAnn(), cancelled.value)).ok);
    await rig.platform.run();

    const timed = await rig.startExport(acmeAnn(), 2);
    assert.ok(timed.ok);
    rig.clock.advanceMs(3_600_000);
    await rig.platform.run();

    const kept = await rig.startExport(acmeAnn(), 2);
    assert.ok(kept.ok);
    rig.stepFn = async () => {
      throw new Error("always");
    };
    for (let i = 0; i < 4; i++) await rig.platform.run();

    const want: [string, string, string | undefined][] = [
      [ok.value, "SUCCEEDED", undefined],
      [failed.value, "FAILED", "OUT_OF_STOCK"],
      [cancelled.value, "CANCELLED", undefined],
      [timed.value, "FAILED", "TIMED_OUT"],
      [kept.value, "FAILED", "STEP_FAILED"],
    ];
    for (const [id, state, code] of want) {
      const evs = await rig.endEvents(id);
      assert.equal(evs.length, 1, `${id} ${state}`);
      const d = endState(evs[0]);
      assert.equal(d["state"], state);
      assert.equal(d["errorCode"], code);
      assert.equal(d["id"], id);
      assert.deepEqual(Object.keys(d).sort(), [...new Set(["id", "kind", "state", "startedBy", "createdAt", "finishedAt", ...(code ? ["errorCode"] : []), ...(d["startedAt"] ? ["startedAt"] : [])])].sort());
      assert.equal(evs[0]?.payload["subject"], `long-run.run.${id}`);
    }
    // the run's message group on the event is the run's
    const rows = await rig.rows("SELECT payload::text AS p FROM outbox_messages WHERE type = 'EVENT' ORDER BY id");
    const ended = rows.map((r) => JSON.parse(String(r["p"]))).filter((p) => String(p.type).endsWith("ended"));
    assert.equal(ended.length, 5);
    for (const e of ended) assert.equal(e.messageGroup, `long-run:run:${String(e.subject).slice("long-run.run.".length)}`);
  });

  it("a step is told who started the run, which step it is and which attempt", async () => {
    const rig = await rigOf({ env: { LONGRUN_RETRY_BACKOFF: "0s" } });
    const id = await rig.startExport(acmeAnn(), 2);
    assert.ok(id.ok);
    const seen: string[] = [];
    const inner = rig.stepFn;
    rig.stepFn = async (c, s) => {
      seen.push(`${s.number}/${s.attempt}/${String(s.startedBy)}/${String(c.principal?.id)}`);
      if (s.number === 0 && s.attempt === 1) throw new Error("once");
      return inner(c, s);
    };
    for (let i = 0; i < 3; i++) await rig.platform.run();
    assert.deepEqual(seen, ["0/1/usr_ann/svc_longruntest", "0/2/usr_ann/svc_longruntest", "1/1/usr_ann/svc_longruntest"]);
    assert.equal((await rig.run(acmeAnn(), id.value)).state, "SUCCEEDED");
  });

  it("a step that fails the run without a valid code is a programming error: tried again, then STEP_FAILED", async () => {
    const rig = await rigOf({ env: { LONGRUN_RETRY_BACKOFF: "0s" } });
    const id = await rig.startExport(acmeAnn(), 2);
    assert.ok(id.ok);
    let calls = 0;
    rig.stepFn = async (_c, s) => {
      calls++;
      return s.fail("bad code", "x");
    };
    await rig.platform.run();
    assert.equal(calls, 3); // each attempt is a failed attempt, up to the kind's attempts
    const run = await rig.run(acmeAnn(), id.value);
    assert.equal(run.state, "FAILED");
    assert.equal(run.errorCode, "STEP_FAILED");
  });

  it("two replicas that repair at once end each run once, and leave the runs not overdue alone", async () => {
    const rig = await rigOf();
    const lost = await rig.startExport(acmeAnn(), 2);
    assert.ok(lost.ok);
    assert.ok((await rig.db.execute("DELETE FROM outbox_messages WHERE type = 'DISPATCH_JOB'")).ok);
    rig.clock.advanceMs(3_600_000 + 11 * 60_000);
    const fresh = await rig.startExport(acmeAnn(), 2);
    assert.ok(fresh.ok);
    const both = await Promise.all([rig.runs.repair(), rig.runs.repair()]);
    assert.equal(both[0].repaired + both[1].repaired, 1, JSON.stringify(both));
    assert.deepEqual([both[0].failures, both[1].failures], [[], []]);
    assert.equal((await rig.run(acmeAnn(), lost.value)).state, "FAILED");
    assert.equal((await rig.run(acmeAnn(), fresh.value)).state, "QUEUED");
    assert.equal((await rig.endEvents(lost.value)).length, 1);
    assert.equal((await rig.endEvents(fresh.value)).length, 0);
  });

  it("the repair loop runs behind its gate on its first pass", async () => {
    let gated = 0;
    const gate: LoopGate = {
      async run(_signal, fn) {
        gated++;
        await fn();
        return { kind: "ran" };
      },
    };
    const rig = await rigOf({ build: { lockGate: gate, repairFirstDelayMs: 10 } });
    const lost = await rig.startExport(acmeAnn(), 2);
    assert.ok(lost.ok);
    assert.ok((await rig.db.execute("DELETE FROM outbox_messages WHERE type = 'DISPATCH_JOB'")).ok);
    rig.clock.advanceMs(3_600_000 + 11 * 60_000);
    rig.boot.background.startAll();
    await eventually("the repair pass", async () => (await rig.run(acmeAnn(), lost.value)).state === "FAILED");
    assert.ok(gated >= 1);
  });

  it("the local driver honours cancel and the time limit", async () => {
    const rig = await rigOf({ local: true });
    const cancelled = await rig.startExport(acmeAnn(), 3);
    assert.ok(cancelled.ok);
    assert.ok((await rig.runs.cancel(acmeAnn(), cancelled.value)).ok);
    assert.ok((await rig.runs.pollLocal()).ok);
    assert.equal((await rig.run(acmeAnn(), cancelled.value)).state, "CANCELLED");
    const slow = await rig.startExport(acmeAnn(), 3);
    assert.ok(slow.ok);
    rig.stepFn = async () => {
      throw new Error("never works");
    };
    await rig.runs.pollLocal();
    rig.clock.advanceMs(3_600_000);
    await rig.runs.pollLocal();
    const run = await rig.run(acmeAnn(), slow.value);
    assert.equal(run.state, "FAILED");
    assert.equal(run.errorCode, "TIMED_OUT");
  });

  it("serveLongRuns needs the target base URL, and refuses a module that delivers locally", async () => {
    const rig = await rigOf({ skipTarget: true });
    const none = serveLongRuns(receiversOf(rig, undefined), distRuns(rig.runs));
    assert.ok(!none.ok);
    assert.ok(JSON.stringify(none.error.problems).includes("subscription-target-base-url"));
    // and without it no run can be started: nothing would deliver the jobs
    const refused = rig.runs.start(acmeAnn(), rig.kind, { pages: 1 });
    assert.ok(!refused.ok);
    const local = await rigOf({ local: true });
    const beside = serveLongRuns(receiversOf(local, "https://orders.example.test"), distRuns(local.runs));
    assert.ok(!beside.ok);
    assert.ok(JSON.stringify(beside.error.problems).includes("localDelivery"));
    const good = serveLongRuns(receiversOf(rig, "https://orders.example.test/"), distRuns(rig.runs));
    assert.ok(good.ok);
    assert.ok(rig.runs.start(acmeAnn(), rig.kind, { pages: 1 }).ok);
  });

  it("the receiver refuses for good what the delivery gate rejects", async () => {
    const rig = await rigOf({ skipTarget: true });
    const receivers = receiversOf(rig, "https://orders.example.test");
    assert.ok(serveLongRuns(receivers, distRuns(rig.runs)).ok);
    const id = await rig.startExport(acmeAnn(), 1);
    assert.ok(id.ok);
    rig.runs.gateDeliveries(async () => ok({ rejected: "the application does not serve this client" }));
    const [job] = await rig.platform.jobs();
    const body = job!.payload;
    const at = String(Math.floor(rig.clock.now() / 1000));
    const answer = await receivers.handleDispatch(
      new Headers({
        "X-FlowCatalyst-Signature": createHmac("sha256", "s").update(`${at}${body}`).digest("hex"),
        "X-FlowCatalyst-Timestamp": at,
        "X-Dispatch-Job-Id": "job_1",
        "X-Event-Type": job!.code,
        "X-FlowCatalyst-Client": "clt_0000000000001:acme",
      }),
      new TextEncoder().encode(body),
      "long-runs",
    );
    const text = await answer.text();
    assert.ok(answer.status >= 400 && answer.status < 500, `${answer.status} ${text}`);
    assert.match(text, /does not serve this client/);
    assert.equal((await rig.run(acmeAnn(), id.value)).state, "QUEUED");
  });

  it("a result written under an old key is still served from where the record says it is", async () => {
    const rig = await rigOf({ stores: true });
    const http = httpClient(rig);
    const id = await rig.startExport(acmeAnn(), 1);
    assert.ok(id.ok);
    rig.stepFn = async (_c, s) => {
      assert.ok((await rig.stores!.get("results")!.putObject("exports/legacy.csv", new TextEncoder().encode("old"), "text/csv")).ok);
      return s.doneWithObject({ rows: 1 }, { store: "results", key: "exports/legacy.csv", contentType: "text/csv", bytes: 3 });
    };
    await rig.platform.run();
    const res = await http.send({ method: "GET", path: `/api/long-runs/${id.value}/result`, headers: { "x-test-user": "usr_ann" } });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "old");
    assert.equal(res.headers.get("content-disposition"), "attachment");
  });

  it("a delivery that names no run or a payload without a number is handled", async () => {
    const rig = await rigOf();
    const none = await rig.runs.deliver(acmeAnn(), { run: "" });
    assert.ok(none.ok);
    assert.deepEqual(none.value, {});
    const unknown = await rig.runs.deliver(acmeAnn(), { run: "run_0000000000000", seq: 1 });
    assert.ok(unknown.ok);
    assert.deepEqual(unknown.value, {});
  });
});
