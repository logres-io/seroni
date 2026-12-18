import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, afterEach, before, describe, it } from "node:test";
import { err, ok, type Result } from "@seroni/core";
import { acquireTestPostgres } from "@seroni/testing";
import {
  LONGRUN_V0001_SQL,
  RunErrorCode,
  anyTopicPattern,
  defineKind,
  objectKey,
  objectPrefix,
  ownTopicPattern,
  table,
} from "../src/index.ts";
import { dropAfter } from "@seroni/partitions";
import {
  acmeAnn,
  buildRig,
  ctxOf,
  exportKind,
  httpClient,
  setAdminUrl,
  type ExportCheckpoint,
  type ExportParams,
  type ExportResult,
  type Rig,
} from "./rig.ts";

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

async function buildProblems(opts: Parameters<typeof buildRig>[0]): Promise<string> {
  try {
    const r = await buildRig(opts);
    open.push(r);
    return "";
  } catch (e: unknown) {
    return e instanceof Error ? e.message : String(e);
  }
}

describe("long runs: the module", () => {
  before(async () => {
    const pg = await acquireTestPostgres();
    setAdminUrl(pg.baseUrl);
    release = pg.release;
  });
  after(() => release());
  afterEach(async () => {
    while (open.length > 0) await open.pop()!.close();
  });

  it("the migration is the Go one, byte for byte, and the package copy matches", () => {
    const here = new URL("../migrations/V0001__create_long_runs.sql", import.meta.url);
    const go = new URL("../../../../go/longrun/migrations/V0001__create_long_runs.sql", import.meta.url);
    const rust = new URL("../../../../rust/crates/seroni-longrun/migrations/V0001__create_long_runs.sql", import.meta.url);
    const mine = readFileSync(here, "utf8");
    assert.equal(mine, readFileSync(go, "utf8"));
    assert.equal(mine, readFileSync(rust, "utf8"));
    assert.equal(LONGRUN_V0001_SQL, mine);
    const t = table(dropAfter(1000));
    assert.equal(t.name, "fw_long_runs");
    assert.equal(t.ahead, 4);
  });

  it("topic patterns", () => {
    assert.equal(ownTopicPattern("orders"), "orders:long-run:{principal}:{run}");
    assert.equal(anyTopicPattern("orders"), "orders:long-run:{owner}:{run}");
    assert.equal(objectPrefix("acme"), "long-runs/acme/");
    assert.equal(objectKey("acme", "run_1", "a.csv"), "long-runs/acme/run_1/a.csv");
  });

  it("reports every start-up problem at once", async () => {
    const msg = await buildProblems({
      noTable: true,
      env: {
        LONGRUN_DELIVERY_BUDGET: "11m",
        LONGRUN_RETRY_BACKOFF: "6m",
        LONGRUN_PROGRESS_INTERVAL: "2m",
        LONGRUN_MAX_CHECKPOINT_BYTES: "10",
        LONGRUN_MAX_RESULT_BYTES: "9999999",
        LONGRUN_DISPATCH_POOL_ID: "not a pool!",
        LONGRUN_REPAIR_INTERVAL: "30s",
        LONGRUN_REPAIR_GRACE: "1s",
        APP_ENV: "prod",
      },
      local: true,
      module: { basePath: "/api/{id}" },
    });
    for (const want of [
      "base path",
      "fw_long_runs is not registered with the partition manager",
      "longrun.delivery-budget",
      "longrun.retry-backoff",
      "longrun.progress-interval",
      "longrun.max-checkpoint-bytes",
      "longrun.max-result-bytes",
      "longrun.dispatch-pool-id",
      "longrun.repair-interval",
      "longrun.repair-grace",
      "localDelivery",
    ]) {
      assert.ok(msg.includes(want), `expected '${want}' in:\n${msg}`);
    }
  });

  it("refuses a bad kind and a kind handled twice, all together", async () => {
    const rig = await rigOf();
    const bad = defineKind<ExportParams, ExportCheckpoint, ExportResult>("Bad_Name", {
      initialCheckpoint: () => ({ page: 0 }),
      maxActive: 0,
      timeLimitMs: 1000,
      stepAttempts: 21,
    });
    const r = rig.runs.handle(bad, async (_c, s) => s.done({ rows: 0 }));
    assert.ok(!r.ok);
    const text = JSON.stringify(r.error.problems);
    for (const want of ["[a-z][a-z0-9-]{0,62}", "maxActive", "timeLimitMs", "stepAttempts"]) {
      assert.ok(text.includes(want), `${want} in ${text}`);
    }
    const twice = rig.runs.handle(exportKind, async (_c, s) => s.done({ rows: 0 }));
    assert.ok(!twice.ok);
    assert.ok(JSON.stringify(twice.error.problems).includes("handled twice"));
    const dup = await buildProblems({ module: { basePath: "api" } });
    assert.ok(dup.includes("base path"));
  });

  it("a start with no step function, no delivery, or params that are too large is refused", async () => {
    const noHandler = await rigOf({ noHandler: true });
    const a = noHandler.runs.start(acmeAnn(), exportKind, { pages: 1 });
    assert.ok(!a.ok);
    assert.equal(a.error.kind, "INTERNAL");
    const noTarget = await rigOf({ skipTarget: true });
    const b = noTarget.runs.start(acmeAnn(), exportKind, { pages: 1 });
    assert.ok(!b.ok);
    assert.equal(b.error.kind, "INTERNAL");
    const rig = await rigOf();
    const big = rig.runs.start(acmeAnn(), exportKind, { pages: 1, pad: "x".repeat(70_000) } as ExportParams);
    assert.ok(!big.ok);
    assert.equal(big.error.kind, "VALIDATION");
    assert.equal(big.error.code, "LONG_RUN_PARAMS_TOO_LARGE");
    assert.equal(await rig.count("SELECT count(*) AS n FROM fw_long_runs"), 0);
  });

  it("an unknown kind is put off 30s and the run is left alone", async () => {
    const rig = await rigOf();
    const id = await rig.startExport(acmeAnn(), 2);
    assert.ok(id.ok);
    await rig.rows("SELECT 1 AS n");
    const up = await rig.db.execute("UPDATE fw_long_runs SET kind = 'ghost' WHERE id = $1", [id.value]);
    assert.ok(up.ok);
    const [work] = await rig.platform.jobs();
    assert.ok(work);
    const out = await rig.platform.deliver(work);
    assert.ok(out.ok);
    assert.deepEqual(out.value, { retryInMs: 30_000 });
    assert.equal((await rig.run(acmeAnn(), id.value)).state, "QUEUED");
    assert.ok(rig.logs.some((l) => l.level === "warn" && l.msg.includes("no step function")));
  });

  it("a run for a client the delivery does not carry is acknowledged and untouched", async () => {
    const rig = await rigOf();
    const id = await rig.startExport(acmeAnn(), 2);
    assert.ok(id.ok);
    const [work] = await rig.platform.jobs();
    assert.ok(work);
    const res = await rig.runs.deliver(ctxOf("globex", undefined), { run: id.value, seq: 1 });
    assert.ok(res.ok);
    assert.deepEqual(res.value, {});
    assert.equal((await rig.run(acmeAnn(), id.value)).state, "QUEUED");
    // a job numbered above the record is a bug: logged, acknowledged
    const above = await rig.runs.deliver(ctxOf("acme", undefined), { run: id.value, seq: 7 });
    assert.ok(above.ok);
    assert.ok(rig.logs.some((l) => l.level === "error"));
    assert.equal((await rig.run(acmeAnn(), id.value)).state, "QUEUED");
  });

  it("the dispatch pool is on every job, and a retry job is scheduled", async () => {
    const rig = await rigOf({ env: { LONGRUN_DISPATCH_POOL_ID: "pool_a-1", LONGRUN_DELIVERY_BUDGET: "0s" } });
    const id = await rig.startExport(acmeAnn(), 3);
    assert.ok(id.ok);
    rig.stepFn = async () => {
      throw new Error("x");
    };
    await rig.platform.run();
    const rows = await rig.rows("SELECT payload::text AS p FROM outbox_messages WHERE type = 'DISPATCH_JOB' ORDER BY id");
    const items = rows.map((r) => JSON.parse(String(r["p"])));
    assert.equal(items.length, 3); // work, timer, retry
    for (const i of items) assert.equal(i.dispatchPoolId, "pool_a-1");
    assert.ok(items[2].scheduledFor);
    assert.equal(items[0].scheduledFor, undefined);
  });

  it("values a step may not return end the run with their code, without retries", async () => {
    const cases: [string, (s: any) => unknown, string][] = [
      ["checkpoint too large", (s) => s.continue({ page: 1, pad: "x".repeat(70_000) }, { done: 1, total: 2 }), RunErrorCode.CHECKPOINT_TOO_LARGE],
      ["result too large", (s) => s.done({ rows: 1, pad: "x".repeat(70_000) }), RunErrorCode.RESULT_TOO_LARGE],
      ["progress invalid", (s) => s.continue({ page: 1 }, { done: -1, total: 2 }), RunErrorCode.PROGRESS_INVALID],
      ["detail not an object", (s) => s.continue({ page: 1 }, { done: 1, total: 2, detail: [1] }), RunErrorCode.PROGRESS_INVALID],
      ["bad result object", (s) => s.doneWithObject({ rows: 1 }, { store: "results", key: "/bad", bytes: 1 }), RunErrorCode.RESULT_INVALID],
    ];
    for (const [name, make, code] of cases) {
      const rig = await rigOf();
      const id = await rig.startExport(acmeAnn(), 2);
      assert.ok(id.ok);
      rig.stepFn = async (_c, s) => make(s) as never;
      await rig.platform.run();
      const run = await rig.run(acmeAnn(), id.value);
      assert.equal(run.state, "FAILED", name);
      assert.equal(run.errorCode, code, name);
      assert.equal(run.stepFailures, 0, name);
    }
  });

  it("stored params that no longer parse fail the run with PARAMS_INVALID", async () => {
    const strict = defineKind<ExportParams, ExportCheckpoint, ExportResult>("orders-strict", {
      initialCheckpoint: () => ({ page: 0 }),
      parseParams: (raw): Result<ExportParams, string> =>
        typeof raw === "object" && raw !== null && (raw as { pages?: unknown }).pages === 99 ? ok(raw as ExportParams) : err("pages must be 99"),
    });
    const rig = await rigOf({ kind: strict });
    const id = await rig.startExport(acmeAnn(), 3);
    assert.ok(id.ok);
    await rig.platform.run();
    const run = await rig.run(acmeAnn(), id.value);
    assert.equal(run.state, "FAILED");
    assert.equal(run.errorCode, "PARAMS_INVALID");
  });

  it("pushes: on every change of state, progress throttled by the interval, none for an odd principal", async () => {
    const rig = await rigOf({ pushes: true, env: { LONGRUN_PROGRESS_INTERVAL: "10s" } });
    const id = await rig.startExport(acmeAnn(), 4);
    assert.ok(id.ok);
    assert.equal(rig.pushes.pushes.length, 0, "nothing is pushed at start");
    await rig.platform.run();
    const states = rig.pushes.pushes.map((p) => `${(p.data as any).state}:${(p.data as any).steps}`);
    // RUNNING at the first delivery marks the push; progress inside the interval is held back; the end always goes
    assert.deepEqual(states, ["RUNNING:0", "SUCCEEDED:4"]);
    assert.equal(rig.pushes.pushes[0]?.topic, `orders:long-run:usr_ann:${id.value}`);
    assert.equal(rig.pushes.pushes[0]?.type, "long-run.changed");
    assert.deepEqual(Object.keys(rig.pushes.pushes[1]?.data ?? {}), ["id", "kind", "state", "done", "total", "steps"]);
    // after the interval a progress push goes again
    const rig2 = await rigOf({ pushes: true, env: { LONGRUN_PROGRESS_INTERVAL: "10s" } });
    const id2 = await rig2.startExport(acmeAnn(), 3);
    assert.ok(id2.ok);
    const inner = rig2.stepFn;
    rig2.stepFn = async (c, s) => {
      rig2.clock.advanceMs(11_000);
      return inner(c, s);
    };
    await rig2.platform.run();
    assert.equal(rig2.pushes.pushes.length, 4); // RUNNING, step 1, step 2, SUCCEEDED
    // a principal whose id cannot be a topic segment gets no pushes and no topic
    const rig3 = await rigOf({ pushes: true });
    const odd = await rig3.startExport(ctxOf("acme", "auth0|odd:user"), 1);
    assert.ok(odd.ok);
    await rig3.platform.run();
    assert.equal(rig3.pushes.pushes.length, 0);
    const v = await rig3.runs.view(ctxOf("acme", "auth0|odd:user"), odd.value);
    assert.ok(v.ok);
    assert.equal(v.value.topic, undefined);
  });

  it("the audit row of a use case that starts a run names the run", async () => {
    const rig = await rigOf();
    const id = await rig.startExport(acmeAnn(), 1);
    assert.ok(id.ok);
    const audits = await rig.rows("SELECT payload::text AS p FROM outbox_messages WHERE type = 'AUDIT_LOG'");
    assert.deepEqual(
      audits.map((r) => JSON.parse(String(r["p"]))).map((a) => [a.entityType, a.entityId, a.operation]),
      [["LongRun", id.value, "request-export"]],
    );
  });

  it("a push that fails rolls back the step and it is delivered again", async () => {
    const rig = await rigOf({ pushes: true });
    const id = await rig.startExport(acmeAnn(), 1);
    assert.ok(id.ok);
    rig.pushes.failNext = true;
    const [work] = await rig.platform.jobs();
    assert.ok(work);
    const first = await rig.platform.deliver(work);
    assert.ok(!first.ok); // 503: the platform delivers again
    assert.equal((await rig.run(acmeAnn(), id.value)).state, "QUEUED");
    assert.equal(await rig.count("SELECT count(*) AS n FROM test_pushes"), 0, "a step that rolled back leaves no push");
    const second = await rig.platform.deliver(work);
    assert.ok(second.ok);
    assert.ok(rig.pushes.pushes.length > 0);
    assert.equal(await rig.count("SELECT count(*) AS n FROM test_pushes"), rig.pushes.pushes.length);
    assert.equal((await rig.run(acmeAnn(), id.value)).state, "SUCCEEDED");
    assert.equal(await rig.count("SELECT count(*) AS n FROM export_pages"), 1);
  });

  it("a large result: the object route serves it with safe headers, only to who may read the run", async () => {
    const rig = await rigOf({ stores: true });
    const http = httpClient(rig);
    const id = await rig.startExport(acmeAnn(), 1);
    assert.ok(id.ok);
    const key = objectKey("acme", id.value, "export.csv");
    rig.stepFn = async (_c, s) => {
      const put = await rig.stores!.get("results")!.putObject(key, new TextEncoder().encode("a,b\n1,2\n"), "text/csv");
      assert.ok(put.ok);
      return s.doneWithObject({ rows: 1 }, { store: "results", key, contentType: "text/csv", fileName: "export.csv", bytes: 8 });
    };
    const path = `/api/long-runs/${id.value}/result`;
    const h = (u: string, c = "acme"): Record<string, string> => ({ "x-test-user": u, "x-test-client": c });
    assert.equal((await http.send({ method: "GET", path, headers: h("usr_ann") })).status, 404, "not finished");
    await rig.platform.run();
    const view = (await (await http.send({ method: "GET", path: `/api/long-runs/${id.value}`, headers: h("usr_ann") })).json()) as Record<string, unknown>;
    assert.deepEqual(view.resultObject, { contentType: "text/csv", fileName: "export.csv", bytes: 8, href: path });
    assert.ok(!JSON.stringify(view).includes(key), "the key is never shown");
    const res = await http.send({ method: "GET", path, headers: h("usr_ann") });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "a,b\n1,2\n");
    assert.equal(res.headers.get("content-type"), "text/csv");
    assert.equal(res.headers.get("content-disposition"), 'attachment; filename="export.csv"');
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("cache-control"), "private, no-store");
    assert.equal((await http.send({ method: "GET", path, headers: h("usr_bob") })).status, 404);
    assert.equal((await http.send({ method: "GET", path, headers: h("usr_ann", "globex") })).status, 404);
    // the object is gone: 404, not a crash
    assert.ok((await rig.stores!.get("results")!.delete(key)).ok);
    assert.equal((await http.send({ method: "GET", path, headers: h("usr_ann") })).status, 404);
  });

  it("with signed results the route redirects 303 to a signed URL after checking the object exists", async () => {
    const rig = await rigOf({
      stores: true,
      signed: true,
      env: { OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL: "https://files.example.test" },
    });
    const http = httpClient(rig);
    const id = await rig.startExport(acmeAnn(), 1);
    assert.ok(id.ok);
    const key = objectKey("acme", id.value, "export.csv");
    rig.stepFn = async (_c, s) => {
      assert.ok((await rig.stores!.get("results")!.putObject(key, new TextEncoder().encode("x"), "text/csv")).ok);
      return s.doneWithObject({ rows: 1 }, { store: "results", key, contentType: "text/csv", fileName: "export.csv", bytes: 1 });
    };
    await rig.platform.run();
    const path = `/api/long-runs/${id.value}/result`;
    const res = await http.send({ method: "GET", path, headers: { "x-test-user": "usr_ann" } });
    assert.equal(res.status, 303, await res.text());
    assert.ok((res.headers.get("location") ?? "").startsWith("https://files.example.test"));
    assert.equal(res.headers.get("cache-control"), "private, no-store");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    assert.ok((await rig.stores!.get("results")!.delete(key)).ok);
    assert.equal((await http.send({ method: "GET", path, headers: { "x-test-user": "usr_ann" } })).status, 404);
  });

  it("without object stores there is no result route", async () => {
    const rig = await rigOf();
    assert.equal(rig.runs.routes().length, 3);
    const withStores = await rigOf({ stores: true });
    assert.equal(withStores.runs.routes().length, 4);
  });

  it("the local driver runs a run to its end in this process", async () => {
    const rig = await rigOf({ local: true, env: { LONGRUN_DELIVERY_BUDGET: "0s" } });
    assert.equal(rig.runs.deliversLocally(), true);
    assert.ok(!rig.runs.deliverTo("orders", "https://x.test/fc/dispatch/long-runs").ok);
    const id = await rig.startExport(acmeAnn(), 3);
    assert.ok(id.ok);
    rig.boot.background.startAll();
    await eventually("the run to succeed", async () => (await rig.run(acmeAnn(), id.value)).state === "SUCCEEDED");
    const run = await rig.run(acmeAnn(), id.value);
    assert.equal(run.steps, 3);
    assert.equal(await rig.count("SELECT count(*) AS n FROM export_pages"), 3);
    await eventually("the work jobs to be marked handled", async () =>
      (await rig.count("SELECT count(*) AS n FROM outbox_messages WHERE type = 'DISPATCH_JOB' AND status = 1")) === 3);
    // the timer is still pending, and the use case's event is untouched
    assert.equal(await rig.count("SELECT count(*) AS n FROM outbox_messages WHERE type = 'DISPATCH_JOB' AND status = 0"), 1);
    assert.equal(await rig.count("SELECT count(*) AS n FROM outbox_messages WHERE type <> 'DISPATCH_JOB' AND status <> 0"), 0);
    const ended = await rig.endEvents(id.value);
    assert.equal(ended.length, 1);
    const row = await rig.rows("SELECT payload::text AS p FROM outbox_messages WHERE type = 'EVENT' ORDER BY id");
    const ev = row.map((r) => JSON.parse(String(r["p"]))).find((p) => String(p.type).endsWith("ended"));
    assert.equal(ev.correlationId, "corr-1");
    assert.ok(rig.logs.some((l) => l.msg.includes("delivered in this process by the local driver")));
    // the timer is delivered when the clock reaches it and finds the run finished
    rig.clock.advanceMs(3_600_000);
    await eventually("the timer", async () =>
      (await rig.count("SELECT count(*) AS n FROM outbox_messages WHERE type = 'DISPATCH_JOB' AND status = 0")) === 0);
    assert.equal((await rig.run(acmeAnn(), id.value)).state, "SUCCEEDED");
  });

  it("the local driver retries a failing step after its backoff", async () => {
    const rig = await rigOf({ local: true });
    const id = await rig.startExport(acmeAnn(), 1);
    assert.ok(id.ok);
    let failed = false;
    const inner = rig.stepFn;
    rig.stepFn = async (c, s) => {
      if (!failed) {
        failed = true;
        throw new Error("transient");
      }
      return inner(c, s);
    };
    const polled = await rig.runs.pollLocal();
    assert.ok(polled.ok, JSON.stringify(polled));
    assert.equal((await rig.run(acmeAnn(), id.value)).stepFailures, 1);
    assert.equal((await rig.runs.pollLocal()).ok, true);
    assert.equal((await rig.run(acmeAnn(), id.value)).state, "RUNNING");
    rig.clock.advanceMs(5000);
    await rig.runs.pollLocal();
    assert.equal((await rig.run(acmeAnn(), id.value)).state, "SUCCEEDED");
  });

  it("the repair loop and the local loop are health-checked by name; the repair loop can be turned off", async () => {
    const rig = await rigOf({ local: true });
    const names = Object.keys((await rig.boot.health.check()).checks);
    assert.ok(names.includes("background:long-runs-repair"), names.join());
    assert.ok(names.includes("background:long-runs-local"), names.join());
    const plain = Object.keys((await (await rigOf()).boot.health.check()).checks);
    assert.ok(plain.includes("background:long-runs-repair"));
    assert.ok(!plain.includes("background:long-runs-local"));
    const off = await rigOf({ env: { LONGRUN_REPAIR_INTERVAL: "0s" } });
    assert.ok(!Object.keys((await off.boot.health.check()).checks).includes("background:long-runs-repair"));
  });
});
