import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import {
  ClientId,
  PrincipalId,
  createContext,
  err,
  eventTypeCode,
  ok,
  permission,
  useCaseName,
  withActiveSpan,
  type ActiveSpan,
  type Context,
} from "@seroni/core";
import { createDbHandle, type Db, type Tx } from "@seroni/db";
import { TestClient, compileApp } from "@seroni/http";
import { defineKind, type Runs, type StepFunction } from "@seroni/longrun";
import { ObjectStores, memoryStore, type ObjectStore } from "@seroni/objectstore";
import { createSqlClient } from "@seroni/runtime";
import { acquireTestPostgres, type IsolatedDatabase } from "@seroni/testing";
import {
  Events,
  Grant,
  andPlan,
  andStep,
  auditNone,
  businessRuleError,
  command,
  emit,
  type DomainEvent,
  type UseCase,
} from "@seroni/usecase";
import {
  ClientStates,
  FAILURE_DATE_TOO_NEAR,
  adminRoutes,
  eachClient,
  exportRoutes,
  type ClientRegistry,
} from "../src/index.ts";
import {
  DAY_MS,
  bootApp,
  buildRegistry,
  count,
  freshDatabase,
  inDays,
  operatorContext,
  platformOf,
  rows,
  settle,
  stateOf,
  userContext,
  type Process,
} from "./rig.ts";

const acme = ClientId.of("acme");
const globex = ClientId.of("globex");
const MANAGE = "orders:admin:clients:manage";
const ONE_STEP_PER_DELIVERY = { LONGRUN_DELIVERY_BUDGET: "0s" };

const reportKind = defineKind<{ pages: number }, { page: number }, { pages: number }>("orders-report", {
  initialCheckpoint: () => ({ page: 0 }),
  timeLimitMs: 3_600_000,
});

function must(res: { readonly ok: boolean }): void {
  assert.ok(res.ok, JSON.stringify(res));
}

async function startReport(p: Process, ctx: Context, pages: number): Promise<string> {
  let id = "";
  const uc: UseCase<{ pages: number }, DomainEvent> = {
    name: useCaseName("request-report"),
    auditData: auditNone(),
    authorize: () => ok(Grant.public()),
    async execute(cx) {
      const started = p.runs.start(cx, reportKind, { pages });
      if (!started.ok) return started;
      id = started.value.id;
      const ev = new Events(p.boot.ids, p.clock).of(cx, eventTypeCode("orders:report:report:requested"), id, {});
      return ok(started.value.addTo(emit(ev)));
    },
  };
  must(await p.runner.run(uc, ctx, { pages }));
  return id;
}

async function keysOf(store: ObjectStore, prefix: string): Promise<readonly string[]> {
  const page = await store.asLister!()!.listPage({ prefix, after: "", limit: 100 });
  assert.ok(page.ok);
  return page.value.entries.map((e) => e.key);
}

async function eventTypes(db: Db, client: ClientId): Promise<readonly string[]> {
  const found = await rows(
    db,
    "SELECT payload FROM outbox_messages WHERE type = 'EVENT' AND client_id = $1 ORDER BY id",
    [client],
  );
  return found.map((r) => String((JSON.parse(String(r["payload"])) as { type: string }).type));
}

/** The sum of a metric's series with one label value. */
function metric(p: Process, name: string, label: string, value: string): number {
  const family = p.boot.metrics.snapshot().families.find((f) => f.name === name);
  assert.ok(family, `no metric ${name}`);
  return family.series.filter((s) => s.labels[label] === value).reduce((sum, s) => sum + ("value" in s ? s.value : 0), 0);
}

describe("client-lifecycle on the long runs", () => {
  let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
  const dbs: IsolatedDatabase[] = [];

  before(async () => {
    pg = await acquireTestPostgres();
  });
  afterEach(async () => {
    while (dbs.length > 0) await dbs.pop()!.drop();
  });
  after(() => pg.release());

  async function freshDb(): Promise<IsolatedDatabase> {
    const isolated = await freshDatabase(pg.baseUrl);
    dbs.push(isolated);
    return isolated;
  }

  it("a process that dies in the middle of a purge is continued by the next one after its last checkpoint", async () => {
    const iso = await freshDb();
    must(
      await iso.client.execSimple(
        "CREATE TABLE app_rows (n INT PRIMARY KEY, client_id VARCHAR(100) NOT NULL);" +
          "INSERT INTO app_rows SELECT n, 'acme' FROM generate_series(1, 4) n;",
      ),
    );
    const calls: string[] = [];
    /** Set in the first process: the step in which it dies, and who waits for that. */
    let dying: { readonly at: number; readonly died: () => void } | undefined;

    // each process builds its modules again; only the database is shared
    const build = async (p: Process): Promise<ClientRegistry> => {
      const reg = await buildRegistry(p.registry(), p.boot);
      must(
        reg.beforeErase("tell-third-party", (s) => {
          calls.push("tell-third-party");
          return s.done(0);
        }),
      );
      must(
        reg.onPurge("last", (s) => {
          calls.push("last");
          return s.done(0);
        }),
      );
      must(
        reg.onPurge<{ deleted: number }>("rows", async (s) => {
          const before = s.checkpoint?.deleted ?? 0;
          calls.push(`rows:${before}`);
          const gone = await s.tx.execute(
            "DELETE FROM app_rows WHERE n = (SELECT min(n) FROM app_rows WHERE client_id = $1)",
            [s.ctx.client],
          );
          assert.ok(gone.ok);
          if (before === dying?.at) await die(s.tx, dying.died);
          const deleted = before + gone.value;
          return deleted === 4 ? s.done(deleted) : s.continue({ deleted });
        }),
      );
      return reg;
    };
    /** The process is gone in the middle of its transaction: its connection ends, its code never runs on. */
    const die = async (tx: Tx, died: () => void): Promise<void> => {
      const pid = await tx.query("SELECT pg_backend_pid() AS pid");
      assert.ok(pid.ok);
      must(await iso.db.query("SELECT pg_terminate_backend($1::int)", [Number(pid.value.rows[0]?.["pid"])]));
      died();
      await new Promise<never>(() => {});
    };

    const firstPool = createDbHandle("first", await createSqlClient({ url: iso.url, maxConnections: 4 }));
    const first = await bootApp(firstPool, { env: ONE_STEP_PER_DELIVERY });
    const platform = platformOf(first, await build(first));
    platform.serve(acme);
    await settle(platform);
    platform.offboard(acme, inDays(first.clock, 45));
    await settle(platform);
    await first.advance(43 * DAY_MS);
    await new Promise<void>((died) => {
      dying = { at: 2, died };
      void platform.run();
    });
    dying = undefined;
    assert.deepEqual(calls, ["tell-third-party", "rows:0", "rows:1", "rows:2"]);
    // two rows went with two checkpoints; the third deletion went down with its transaction
    assert.equal(await count(iso.db, "app_rows"), 2);

    const second = await bootApp(iso.db, { env: ONE_STEP_PER_DELIVERY, clock: first.clock });
    const reg = await build(second);
    const interrupted = await stateOf(reg, acme);
    assert.equal(interrupted.state, ClientStates.PURGING);
    calls.length = 0;
    must(platform.restarted(reg));
    await settle(platform);

    assert.deepEqual(calls, ["rows:2", "rows:3", "last"]); // not the finished hook, not the finished pages
    const purged = await stateOf(reg, acme);
    assert.equal(purged.state, ClientStates.PURGED);
    assert.equal(purged.failures, 0);
    const proofs = await reg.proofs(acme);
    assert.ok(proofs.ok);
    assert.equal(proofs.value.length, 1);
    const [proof] = proofs.value;
    assert.equal(proof?.purgeRunId, interrupted.runId); // the same run, not a new one
    assert.deepEqual(
      proof?.hooks.slice(0, 3).map((h) => [h.name, h.point, h.count]),
      [
        ["tell-third-party", "before-erase", 0],
        ["rows", "on-purge", 4],
        ["last", "on-purge", 0],
      ],
    );
    assert.equal(platform.reports().length, 1);
  });

  it("a hook that keeps failing ends its run, is started again by the reconcile, and then waits for an operator", async () => {
    const iso = await freshDb();
    const p = await bootApp(iso.db, { env: { CLIENT_LIFECYCLE_TRANSITION_ATTEMPTS: "2" } });
    const reg = await buildRegistry(p.registry(), p.boot);
    let calls = 0;
    let broken = true;
    must(
      reg.onOnboard("seed", async (s) => {
        calls += 1;
        must(await s.tx.execute("UPDATE fw_clients SET platform_id = 'touched' WHERE client_id = $1", [acme]));
        if (broken) throw new Error("the seed service is down");
        return s.done(1);
      }),
    );
    const platform = platformOf(p, reg);
    platform.serve(acme);

    for (const round of [1, 2]) {
      for (let i = 0; i < 6; i++) {
        await settle(platform);
        p.clock.advanceMs(5 * 60_000); // longer than any wait between two attempts
      }
      assert.equal(calls, round * 5);
      const ended = await rows(iso.db, "SELECT state, error_code FROM fw_long_runs WHERE client_id = 'acme' ORDER BY id DESC");
      assert.deepEqual([ended.length, ended[0]?.["state"], ended[0]?.["error_code"]], [round, "FAILED", "STEP_FAILED"]);
      const res = await reg.reconcile();
      assert.ok(res.ok);
      assert.equal(res.value.failures, 1);
    }
    const stuck = await stateOf(reg, acme);
    assert.equal(stuck.state, ClientStates.ONBOARDING);
    assert.equal(stuck.failures, 2);
    assert.equal(stuck.failureCode, "STEP_FAILED");
    assert.equal(stuck.runId, undefined);
    assert.notEqual(stuck.platformId, "touched"); // what a failed step wrote is rolled back
    assert.equal(metric(p, "fw_client_lifecycle_stuck", "state", "ONBOARDING"), 1);
    assert.equal((await eventTypes(iso.db, acme)).filter((t) => t.endsWith(":transition-failed")).length, 2);

    await settle(platform);
    assert.equal(calls, 10); // nothing starts it again by itself
    broken = false;
    must(await reg.retryTransition(operatorContext(ClientId.PLATFORM, [MANAGE]), acme));
    await settle(platform);
    const healed = await stateOf(reg, acme);
    assert.deepEqual([healed.state, healed.failures, healed.failureCode], [ClientStates.ACTIVE, 0, undefined]);
  });

  it("a return that waits outlives the failure of the suspension", async () => {
    const iso = await freshDb();
    const p = await bootApp(iso.db);
    const reg = await buildRegistry(p.registry(), p.boot);
    let broken = true;
    let returns = 0;
    must(reg.onSuspend("pause", (s) => (broken ? s.fail("NO_ROOM", "There is no room.") : s.done(0))));
    must(
      reg.onResume("go-on", (s) => {
        returns += 1;
        return s.done(0);
      }),
    );
    const platform = platformOf(p, reg);
    platform.serve(acme);
    await settle(platform);
    platform.dropAnnouncements();
    platform.suspend(acme);
    must(await reg.reconcile());
    platform.serve(acme);
    must(await reg.reconcile());
    assert.equal((await stateOf(reg, acme)).pendingTransition, "resume");
    await settle(platform);
    broken = false;
    must(await reg.reconcile());
    await settle(platform);
    const back = await stateOf(reg, acme);
    assert.deepEqual([back.state, back.failures, back.pendingTransition, returns], [ClientStates.ACTIVE, 0, undefined, 1]);
  });

  it("without hooks a client arrives, and a return that waits is overtaken", async () => {
    const iso = await freshDb();
    const p = await bootApp(iso.db);
    const reg = await buildRegistry(p.registry(), p.boot);
    const platform = platformOf(p, reg);
    platform.serve(acme);
    await settle(platform);
    must(await iso.db.execute("UPDATE fw_clients SET state = 'ONBOARDING', onboarded_at = NULL, run_transition = 'onboard', failure_code = 'NO_ROOM', failures = 5", []));
    must(await reg.retryTransition(operatorContext(ClientId.PLATFORM, [MANAGE]), acme));
    const here = await stateOf(reg, acme);
    assert.deepEqual([here.state, here.failures, here.failureCode], [ClientStates.ACTIVE, 0, undefined]);
    assert.ok(here.onboardedAt !== undefined);

    must(await iso.db.execute("UPDATE fw_clients SET run_id = 'run_1', run_transition = 'onboard', pending_transition = 'resume'", []));
    platform.suspend(acme);
    must(await reg.reconcile());
    const held = await stateOf(reg, acme);
    assert.deepEqual([held.state, held.pendingTransition], [ClientStates.SUSPENDED, undefined]);
  });

  it("the application's run of a suspended client waits, goes on when it returns, and ends at its time limit", async () => {
    const iso = await freshDb();
    const p = await bootApp(iso.db, { env: ONE_STEP_PER_DELIVERY });
    const reg = await buildRegistry(p.registry(), p.boot);
    const suspends: string[] = [];
    must(
      reg.onSuspend("pause", (s) => {
        suspends.push(s.ctx.client);
        return s.done(0);
      }),
    );
    let onPage = async (): Promise<void> => {};
    const report: StepFunction<{ pages: number }, { page: number }, { pages: number }> = async (_ctx, s) => {
      const page = s.checkpoint.page + 1;
      await onPage();
      return page === s.params.pages ? s.done({ pages: page }) : s.continue({ page }, { done: page, total: s.params.pages });
    };
    must(p.runs.handle(reportKind, report));
    const platform = platformOf(p, reg);
    platform.serve(acme);
    platform.serve(globex);
    await settle(platform);

    const id = await startReport(p, userContext(acme), 3);
    const other = await startReport(p, userContext(globex), 3);
    // the client is suspended while the first page is made: the announcement comes before the second
    onPage = async () => {
      onPage = async () => {};
      platform.suspend(acme);
    };
    await settle(platform);
    const run = async (runs: Runs, client: ClientId, runId: string) => {
      const found = await runs.read(userContext(client), runId);
      assert.ok(found.ok && found.value !== undefined);
      return found.value;
    };
    assert.deepEqual(suspends, ["acme"]); // the module's own run is not held back
    const held = await run(p.runs, acme, id);
    assert.deepEqual([held.state, held.steps], ["RUNNING", 1]);
    assert.equal((await run(p.runs, globex, other)).state, "SUCCEEDED");

    platform.serve(acme);
    p.clock.advanceMs(15 * 60_000); // client-lifecycle.suspended-defer
    await settle(platform);
    assert.equal((await run(p.runs, acme, id)).state, "SUCCEEDED");

    const late = await startReport(p, userContext(acme), 3);
    platform.suspend(acme);
    await settle(platform);
    p.clock.advanceMs(2 * 3_600_000); // the run's limit is an hour
    await settle(platform);
    assert.equal((await run(p.runs, acme, late)).state, "QUEUED"); // its timer is held back too
    assert.equal((await p.runs.repair()).repaired, 1);
    assert.equal((await run(p.runs, acme, late)).state, "FAILED");

    // a client being purged: the delivery is acknowledged and the run makes no more rows
    platform.serve(acme);
    await settle(platform);
    const closed = await startReport(p, userContext(acme), 3);
    must(await iso.db.execute("UPDATE fw_clients SET state = 'PURGING' WHERE client_id = $1", [acme]));
    reg.forget(acme);
    assert.deepEqual(await p.runs.deliver(userContext(acme), { run: closed, seq: 1, deadline: false }), ok({}));
    assert.equal((await run(p.runs, acme, closed)).state, "QUEUED");
  });

  it("an export writes its files, and the purge deletes them and the result objects of the client's runs", async () => {
    const iso = await freshDb();
    const p0 = await bootApp(iso.db);
    const built = await ObjectStores.builder().store("files", memoryStore()).build(p0.boot);
    assert.ok(built.ok);
    const stores = built.value;
    const files = stores.get("files")!;
    const report: StepFunction<{ pages: number }, { page: number }, { pages: number }> = async (ctx, s) => {
      const key = `long-runs/${ctx.client}/${s.run}/report.csv`;
      must(await files.putObject(key, new TextEncoder().encode("a,b"), "text/csv"));
      return s.doneWithObject({ pages: 1 }, { store: "files", key, bytes: 3 });
    };
    // the long-run module is given no stores: the lifecycle's own are then where its objects are
    const p = await bootApp(iso.db, { clock: p0.clock });
    const reg = await buildRegistry(p.registry().exportStore(stores, "files"), p.boot);
    must(p0.runs.handle(reportKind, report));
    must(p0.runs.deliverTo("orders", "https://orders.test/fc/dispatch/long-runs"));
    for (const name of ["orders", "invoices"]) {
      must(
        reg.onExport<{ page: number }>(name, async (s) => {
          const page = (s.checkpoint?.page ?? 0) + 1;
          must(await s.write(`page-${page}.json`, "application/json", `["${name}",${page}]`));
          return page === 2 ? s.done(2) : s.continue({ page });
        }),
      );
    }
    const platform = platformOf(p, reg);
    for (const c of [acme, globex]) platform.serve(c);
    await settle(platform);
    for (const c of [acme, globex]) {
      // a run with a large result, made by a process whose long-run module had the store
      const withStores = await bootApp(iso.db, { clock: p.clock, runStores: stores });
      must(withStores.runs.handle(reportKind, report));
      must(withStores.runs.deliverTo("orders", "https://elsewhere.test/fc/dispatch/long-runs-elsewhere"));
      const id = await startReport(withStores, userContext(c), 1);
      must(await withStores.runs.deliver(userContext(c), { run: id, seq: 1, deadline: false }));
    }
    const exporter = (c: ClientId): Context => userContext(c, ["orders:client:export"]);
    platform.offboard(acme, inDays(p.clock, 45));
    must(await reg.startExport(operatorContext(globex, [MANAGE])));
    await settle(platform);

    const view = await reg.latestExport(exporter(acme));
    assert.ok(view.ok && view.value !== undefined, JSON.stringify(view));
    assert.equal(view.value.run.kind, "client-export");
    assert.deepEqual(
      view.value.files.map((f) => `${f.hook}/${f.name}`),
      ["orders/page-1.json", "orders/page-2.json", "invoices/page-1.json", "invoices/page-2.json"],
    );
    const row = await stateOf(reg, acme);
    assert.equal(row.exportRunId, view.value.run.id);
    assert.equal((await keysOf(files, `clients/acme/exports/${row.exportRunId}/`)).length, 5); // and the manifest
    assert.equal((await keysOf(files, "long-runs/acme/")).length, 1);

    await p.advance(43 * DAY_MS);
    await settle(platform);
    assert.equal((await stateOf(reg, acme)).state, ClientStates.PURGED);
    assert.deepEqual((await keysOf(files, "")).filter((k) => k.includes("acme")), []);
    assert.equal((await keysOf(files, "")).filter((k) => k.includes("globex")).length, 6);
    const left = await rows(iso.db, "SELECT kind FROM fw_long_runs WHERE client_id = 'acme'");
    assert.deepEqual(left.map((r) => r["kind"]), ["client-lifecycle"]); // the purge's own run
    const proofs = await reg.proofs(acme);
    assert.ok(proofs.ok);
    const counts = new Map(proofs.value[0]?.hooks.map((h) => [h.name, h.count]));
    assert.equal(counts.get("fw_long_runs:objects"), 1);
    assert.equal(counts.get("objects:files"), 5);
    assert.equal(proofs.value[0]?.exportRunId, row.exportRunId);
    assert.equal(proofs.value[0]?.noCopyAfter, proofs.value[0]!.purgedAt + 30 * DAY_MS);
  });

  it("an export under way stops when its offboarding is cancelled", async () => {
    const iso = await freshDb();
    const p0 = await bootApp(iso.db);
    const built = await ObjectStores.builder().store("files", memoryStore()).build(p0.boot);
    assert.ok(built.ok);
    const files = built.value.get("files")!;
    const p = await bootApp(iso.db, { env: ONE_STEP_PER_DELIVERY, clock: p0.clock });
    const reg = await buildRegistry(p.registry().exportStore(built.value, "files"), p.boot);
    must(reg.onExport("orders", async (s) => {
      await s.write("orders.json", "application/json", "[]");
      return s.done(1);
    }));
    const platform = platformOf(p, reg);
    platform.serve(acme);
    await settle(platform);
    platform.offboard(acme, inDays(p.clock, 45));
    platform.dropAnnouncements();
    must(await reg.reconcile());
    const run = (await stateOf(reg, acme)).latestExportRunId;
    assert.ok(run !== undefined);
    platform.cancelOffboarding(acme);
    platform.dropAnnouncements();
    must(await reg.reconcile());
    await settle(platform);
    assert.equal((await stateOf(reg, acme)).state, ClientStates.ACTIVE);
    assert.deepEqual(await keysOf(files, "clients/acme/"), []);
    const ended = await rows(iso.db, `SELECT error_code FROM fw_long_runs WHERE id = '${run}'`);
    assert.equal(ended[0]?.["error_code"], "OFFBOARDING_CANCELLED");
  });

  it("a transition whose event cannot be written changes nothing, starts nothing and counts nothing", async () => {
    const iso = await freshDb();
    const p = await bootApp(iso.db);
    const reg = await buildRegistry(p.registry(), p.boot);
    must(reg.onOnboard("seed", (s) => s.done(0)));
    const platform = platformOf(p, reg);
    must(await iso.client.execSimple("ALTER TABLE outbox_messages ADD CONSTRAINT broken CHECK (type <> 'EVENT')"));
    platform.serve(acme);
    assert.equal((await reg.reconcile()).ok, false);
    assert.equal(await count(iso.db, "fw_clients"), 0);
    assert.equal(await count(iso.db, "fw_long_runs"), 0);
    assert.equal(await count(iso.db, "outbox_messages"), 0);
    assert.equal(metric(p, "fw_client_lifecycle_transitions_total", "outcome", "done"), 0);

    must(await iso.client.execSimple("ALTER TABLE outbox_messages DROP CONSTRAINT broken"));
    await settle(platform);
    assert.equal((await stateOf(reg, acme)).state, ClientStates.ACTIVE);
    assert.equal(metric(p, "fw_client_lifecycle_transitions_total", "to", "ONBOARDING"), 1);
  });

  it("a near date waits also when another run cleared its failure", async () => {
    const iso = await freshDb();
    const p = await bootApp(iso.db);
    const reg = await buildRegistry(p.registry(), p.boot);
    const platform = platformOf(p, reg);
    platform.serve(acme);
    platform.offboard(acme, inDays(p.clock, 10));
    await settle(platform);
    // as the end of a suspension's run does that failed before
    must(await iso.db.execute("UPDATE fw_clients SET failure_code = NULL, failure_at = NULL"));
    await p.advance(31 * DAY_MS);
    await settle(platform);
    const row = await stateOf(reg, acme);
    assert.equal(row.state, ClientStates.OFFBOARDING);
    assert.equal(row.failureCode, FAILURE_DATE_TOO_NEAR);
    must(await iso.db.execute("UPDATE fw_clients SET failure_code = 'HOOK_FAILED'"));
    must(await reg.confirmPurgeDate(operatorContext(acme, [MANAGE]), acme));
    await settle(platform);
    assert.equal((await stateOf(reg, acme)).state, ClientStates.PURGED);
  });

  it("an application composes an operation of the registry with a change of its own", async () => {
    const iso = await freshDb();
    const p = await bootApp(iso.db);
    const reg = await buildRegistry(p.registry(), p.boot);
    const platform = platformOf(p, reg);
    platform.serve(acme);
    platform.offboard(acme, inDays(p.clock, 10)); // sooner than min-wait: an operator confirms it
    await settle(platform);
    assert.equal((await stateOf(reg, acme)).failureCode, FAILURE_DATE_TOO_NEAR);

    const events = new Events(p.boot.ids, p.clock);
    const signOff: UseCase<{ readonly refuse: boolean }, DomainEvent> = {
      name: useCaseName("sign-off-contract"),
      auditData: auditNone(),
      authorize: () => ok(Grant.public()),
      async execute(ctx, authorized) {
        const { refuse } = command(authorized);
        const confirmed = await p.runner.plan(reg.operations.confirmPurgeDate, ctx, authorized, { client: ctx.client });
        if (!confirmed.ok) return confirmed;
        const signed = events.of(ctx, eventTypeCode("orders:contract:contract:signed-off"), "ctr_1", {});
        const plan = andPlan(emit(signed), confirmed.value);
        if (!refuse) return ok(plan);
        const write = async () => err(businessRuleError("CONTRACT_OPEN", "The contract is open."));
        return ok(andStep(plan, { client: ctx.client, write })); // after the operation's row was written
      },
    };
    const op = operatorContext(acme, [MANAGE]);
    const refused = await p.runner.run(signOff, op, { refuse: true });
    assert.ok(!refused.ok && refused.error.code === "CONTRACT_OPEN", JSON.stringify(refused));
    assert.equal((await stateOf(reg, acme)).dateConfirmedBy, undefined);

    must(await p.runner.run(signOff, op, { refuse: false }));
    assert.equal((await stateOf(reg, acme)).dateConfirmedBy, "op_admin");
    assert.deepEqual((await eventTypes(iso.db, acme)).slice(-2).sort(), [
      "orders:contract:contract:signed-off",
      "orders:lifecycle:client:purge-date-confirmed",
    ]);

    // alone, an operation needs an operator with the permission, and is for the Context's client only
    const alone = (ctx: Context, client = acme) => p.runner.run(reg.operations.forcePurge, ctx, { client });
    const codes = [];
    for (const res of [await alone(userContext(acme, [MANAGE])), await alone(operatorContext(acme)), await alone(op, globex)]) {
      codes.push(res.ok ? "ok" : res.error.code);
    }
    assert.deepEqual(codes, ["OPERATORS_ONLY", "PERMISSION_REQUIRED", "CLIENT_MISMATCH"]);
  });

  it("the routes start an export with 202 and its Location, and refuse one too many with 409", async () => {
    const iso = await freshDb();
    const p = await bootApp(iso.db);
    const built = await ObjectStores.builder().store("files", memoryStore()).build(p.boot);
    assert.ok(built.ok);
    const reg = await buildRegistry(
      p.registry().exportStore(built.value, "files").exportPermission(permission("orders:client:export")),
      p.boot,
    );
    must(reg.onExport("orders", (s) => s.done(0)));
    const platform = platformOf(p, reg);
    platform.serve(acme);
    await settle(platform);
    const app = compileApp({
      routes: [...exportRoutes(reg), ...adminRoutes(reg)],
      resolver: {
        resolve: async (req) =>
          ok(req.headers.get("x-op") === null ? userContext(acme, ["orders:client:export"]) : operatorContext(ClientId.PLATFORM, [MANAGE])),
      },
    });
    assert.ok(app.ok);
    const http = new TestClient(app.value);
    const answers = [
      await http.post("/api/client-export"),
      await http.post("/api/admin/clients/acme/export", undefined, { "x-op": "1" }),
      await http.post("/api/client-export"),
      await http.post("/api/client-export"),
    ];
    assert.deepEqual(answers.map((r) => r.status), [202, 202, 202, 409]);
    const body = (await answers[0]!.json()) as { id: string; state: string };
    assert.equal(answers[0]!.headers.get("location"), p.runs.path(body.id));
    assert.equal(body.state, "QUEUED");
    assert.equal(((await answers[3]!.json()) as { error: string }).error, "LONG_RUN_LIMIT");
    // an operator's action that the state does not allow stays 422
    const none = await http.post("/api/admin/clients/acme/retry", undefined, { "x-op": "1" });
    assert.equal(none.status, 422);
  });

  it("runs each client's turn in a span of its own, once, and goes on after a failure", async () => {
    const spans: { name: string; attrs: Record<string, unknown>; failed?: string; ended: boolean }[] = [];
    const span = (record?: (typeof spans)[number]): ActiveSpan => ({
      isRecording: () => true,
      startChild(_kind, name, attrs) {
        const child = { name, attrs: { ...attrs }, ended: false };
        spans.push(child);
        return span(child);
      },
      startLinkedRoot: () => span(),
      setAttributes() {},
      recordEvent() {},
      rename() {},
      markFailed: (message) => void (record && (record.failed = message)),
      trustCaller() {},
      markStream() {},
      carrier: () => undefined,
      end: () => void (record && (record.ended = true)),
    });
    const base = createContext({
      client: ClientId.PLATFORM,
      correlation: userContext(acme).correlation,
      principal: { id: PrincipalId.of("svc"), kind: "service", permissions: [] },
    });
    const initech = ClientId.of("initech");
    const results = await withActiveSpan(span(), () =>
      eachClient<string, Error>(base, [acme, globex, acme, initech], async (cx) => {
        if (cx.client === globex) throw new Error("globex is broken");
        return ok(cx.client);
      }),
    );
    assert.deepEqual(results.map((r) => [r.client, r.outcome.ok]), [["acme", true], ["globex", false], ["initech", true]]);
    assert.deepEqual(
      spans.map((s) => [s.name, s.attrs["fw.client"], s.failed, s.ended]),
      [
        ["client turn", "acme", undefined, true],
        ["client turn", "globex", "work for client failed", true],
        ["client turn", "initech", undefined, true],
      ],
    );
    assert.equal(spans[0]?.attrs["fw.correlation_id"], "cor_test_user");
  });
});
