import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { App, eventTypeCode, memoryEnvironment, memoryFileSystem, memoryLogger, ok, useCaseName, withActiveSpan, type ActiveSpan, type Context } from "@seroni/core";
import { runMigrations, withTransaction, type Db, type Tx } from "@seroni/db";
import { FlowCatalystModule } from "@seroni/logres";
import { LONGRUN_MIGRATION_SET, LongRunTestPlatform, defineKind as defineRunKind, longRunModule, table as longRunTable } from "@seroni/longrun";
import { PARTITIONS_MIGRATION_SET, buildPartitions, dropAfter } from "@seroni/partitions";
import { FakeClock, acquireTestPostgres, createIsolatedDatabase, type IsolatedDatabase } from "@seroni/testing";
import { Events, Grant, OUTBOX_MIGRATION_SET, UseCaseRunner, auditNone, emit, type UseCase, type DomainEvent } from "@seroni/usecase";
import { WORKFLOW_MIGRATION_SET, WorkflowTestPlatform, defineKind, tables as workflowTables, workflowModule } from "@seroni/workflow";
import { PUSH_MIGRATION_SET, buildPushes, pushModule, type PushDriver, type Pushes } from "../src/index.ts";
import { TICKET_KEY, ctxOf, makeRig } from "./helpers.ts";

let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
before(async () => {
  pg = await acquireTestPostgres();
});
after(() => pg.release());

const ctx = ctxOf("acme", "usr_ann");
const PUSH = { topic: "fulfil:thing:1", type: "thing.changed", data: { id: "1" } };

async function withDb(fn: (iso: IsolatedDatabase) => Promise<void>): Promise<void> {
  const iso = await createIsolatedDatabase(pg.baseUrl);
  try {
    const mig = await runMigrations(iso.db, [
      OUTBOX_MIGRATION_SET,
      PUSH_MIGRATION_SET,
      PARTITIONS_MIGRATION_SET,
      LONGRUN_MIGRATION_SET,
      WORKFLOW_MIGRATION_SET,
    ]);
    assert.ok(mig.ok, JSON.stringify(mig));
    await fn(iso);
  } finally {
    await iso.drop();
  }
}

const inTx = (db: Db, fn: (tx: Tx) => Promise<{ ok: boolean }>, keep: boolean) =>
  withTransaction<void, string>(
    db,
    async (tx) => {
      const r = await fn(tx);
      assert.ok(r.ok, JSON.stringify(r));
      return keep ? ok(undefined) : { ok: false, error: "rolled back on purpose" };
    },
    (e) => e.message,
  );

async function countOf(db: Db, sql: string): Promise<number> {
  const r = await db.query(sql);
  assert.ok(r.ok);
  return Number(r.value.rows[0]?.["n"]);
}

describe("pushes.forModules()", () => {
  it("with the memory driver sends what it wrote only once the caller says it committed", async () => {
    const rig = await makeRig({ driver: "memory" });
    const port = rig.pushes.forModules();
    assert.equal(port.application, "fulfil");
    const hooks: (() => void)[] = [];
    assert.deepEqual(await port.publish({} as Tx, ctx, PUSH, (fn) => hooks.push(fn)), ok(undefined));
    assert.equal(rig.pushes.cursor(), "0", "not before the commit");
    // a caller that rolls back runs none of them
    assert.deepEqual(await port.publish({} as Tx, ctx, { ...PUSH, topic: "fulfil:thing:2" }, () => {}), ok(undefined));
    for (const h of hooks) h();
    const seen = (await rig.pushes.log?.readAfter(0n, 10)) ?? [];
    assert.deepEqual(seen.map((e) => [e.topic, e.type, e.client, e.data]), [
      ["fulfil:thing:1", "thing.changed", "acme", `{"id":"1"}`],
    ]);
    await rig.stop();
  });

  it("with the postgres driver writes in the caller's transaction, and nothing when it rolls back", () =>
    withDb(async (iso) => {
      const rig = await makeRig({ driver: "postgres", db: iso.db, partitions: { tables: () => ["fw_push_log"] } as never });
      const port = rig.pushes.forModules();
      await inTx(iso.db, (tx) => port.publish(tx, ctx, PUSH, () => {}), false);
      assert.equal(await countOf(iso.db, "SELECT count(*)::int AS n FROM fw_push_outbox"), 0);
      await inTx(iso.db, (tx) => port.publish(tx, ctx, PUSH, () => {}), true);
      assert.equal(await countOf(iso.db, "SELECT count(*)::int AS n FROM fw_push_outbox WHERE client = 'acme'"), 1);
      await rig.stop();
    }));

  it("refuses a push that is not valid, without its data", async () => {
    const rig = await makeRig({ driver: "memory" });
    const res = await rig.pushes.forModules().publish({} as Tx, ctx, { ...PUSH, topic: "Not A Topic", data: { card: "4111" } }, () => {});
    assert.ok(!res.ok);
    assert.ok(!res.error.message.includes("4111"));
    await rig.stop();
  });
});

describe("the PUSH row of the platform driver", () => {
  it("carries the trace it was written in and wakes the platform's outbox processor at the commit", () =>
    withDb(async (iso) => {
      const rig = await makeRig({ driver: "platform", db: iso.db });
      const statements: string[] = [];
      const port = rig.pushes.forModules();
      const span = {
        carrier: (_use: string, nowMs?: number) => ({ traceparent: "00-aa-bb-01", tracestate: `fw=${nowMs}` }),
        isRecording: () => false,
        startChild: () => span,
        setAttributes: () => {},
        markFailed: () => {},
        end: () => {},
      } as unknown as ActiveSpan;
      await withActiveSpan(span, () => inTx(iso.db, (tx) => port.publish(tx, ctx, PUSH, () => {}), true));
      const spied = (tx: Tx): Tx => ({
        ...tx,
        execute: (sql, params) => {
          statements.push(sql);
          return tx.execute(sql, params);
        },
      });
      await inTx(iso.db, (tx) => port.publish(spied(tx), ctx, PUSH, () => {}), true);
      const rows = await iso.db.query(
        "SELECT headers->>'traceparent' AS tp, headers->>'tracestate' AS ts, jsonb_typeof(headers) AS t FROM outbox_messages ORDER BY ctid",
      );
      assert.ok(rows.ok);
      assert.deepEqual(rows.value.rows.map((r) => [r["tp"] ?? null, r["ts"] ?? null, r["t"] ?? null]), [
        ["00-aa-bb-01", `fw=${rig.clock.now()}`, "object"],
        [null, null, null],
      ]);
      assert.equal(statements.length, 1);
      assert.match(statements[0] ?? "", /^WITH woken AS \(SELECT pg_notify\('fc_outbox_push', ''\)\)/);
      await rig.stop();
    }));
});

// ---- one application with long runs, workflows and pushes -----------------------------------------

const greet = defineKind<{ name: string }, { name: string }, string>("greet", { initialState: "hello" });

async function application(iso: IsolatedDatabase, driver: PushDriver) {
  const clock = FakeClock.atIso("2026-12-04T12:00:00Z");
  const app = App.declare({
    name: "orders",
    fs: memoryFileSystem({}),
    env: memoryEnvironment({
      APP_ENV: "test",
      PUSH_DRIVER: driver,
      PUSH_STREAM_SECRET: "a-secret-of-this-test-only-0000000000001",
      PUSH_TICKET_KEY: TICKET_KEY,
      WORKFLOW_PROGRESS_INTERVAL: "0s",
    }),
    clock,
    logger: memoryLogger(clock),
  });
  const push = app.module(pushModule([]));
  const longRun = app.module(longRunModule());
  const workflow = app.module(workflowModule());
  const cfg = await app.configure();
  assert.ok(cfg.ok, JSON.stringify(cfg));
  const boot = cfg.value.boot;
  const partitions = await buildPartitions({
    databases: iso.db,
    tables: [longRunTable(dropAfter(90 * 86_400_000)), ...workflowTables()],
    boot,
  });
  assert.ok(partitions.ok, JSON.stringify(partitions));
  const pushes = await buildPushes({ boot, declared: push, db: iso.db });
  assert.ok(pushes.ok, JSON.stringify(pushes));
  const port = pushes.value.forModules();
  const runs = await longRun.build(boot, { db: iso.db, partitions: partitions.value, pushes: port });
  assert.ok(runs.ok, JSON.stringify(runs));
  const wf = await workflow.build(boot, { db: iso.db, partitions: partitions.value, pushes: port });
  assert.ok(wf.ok, JSON.stringify(wf));
  return { clock, boot, pushes: pushes.value, runs: runs.value, workflows: wf.value };
}

async function driveBoth(iso: IsolatedDatabase, driver: PushDriver): Promise<{ pushes: Pushes; run: string; flow: string }> {
  const a = await application(iso, driver);
  const kind = defineRunKind<{ n: number }, { page: number }, { rows: number }>("export", { initialCheckpoint: () => ({ page: 0 }) });
  const handled = a.runs.handle(kind, async (_c, s) => s.done({ rows: s.params.n }));
  assert.ok(handled.ok, JSON.stringify(handled));
  assert.ok(a.runs.deliverTo("orders", "https://orders.test/fc/dispatch/long-runs").ok);
  assert.ok(
    a.workflows.register(
      greet.define((i) => i).txState("hello", { terminal: true }, (s) => s.complete(`hello ${s.data.name}`, s.data)),
    ).ok,
  );
  assert.ok(a.workflows.deliverTo("orders", "https://orders.test/fc/dispatch/workflows").ok);

  let run = "";
  let flow = "";
  const events = new Events(a.boot.ids, a.clock);
  const uc: UseCase<object, DomainEvent> = {
    name: useCaseName("start-both"),
    auditData: auditNone(),
    authorize: () => ok(Grant.public()),
    async execute(cx: Context) {
      const r = a.runs.start(cx, kind, { n: 3 });
      if (!r.ok) return r;
      const w = a.workflows.start(cx, greet, { name: "ann" });
      if (!w.ok) return w;
      run = r.value.id;
      flow = w.value.id;
      return ok(w.value.addTo(r.value.addTo(emit(events.of(cx, eventTypeCode("orders:test:both:started"), "b1", {})))));
    },
  };
  const done = await new UseCaseRunner({ db: iso.db, clock: a.clock, ids: a.boot.ids }).run(uc, ctx, {});
  assert.ok(done.ok, JSON.stringify(done));
  const r1 = await new LongRunTestPlatform(a.runs, iso.db).run();
  assert.ok(r1.ok, JSON.stringify(r1));
  const r2 = await new WorkflowTestPlatform(a.workflows, iso.db, a.clock).run();
  assert.ok(r2.ok, JSON.stringify(r2));
  return { pushes: a.pushes, run, flow };
}

describe("one application's long runs and workflows push through this module with no glue", () => {
  it("memory driver", () =>
    withDb(async (iso) => {
      const { pushes, run, flow } = await driveBoth(iso, "memory");
      const entries = await pushes.log?.readAfter(0n, 100);
      assert.deepEqual(
        entries?.map((e) => `${e.topic} ${e.type} ${String((JSON.parse(e.data) as { state: string }).state)}`),
        [
          `orders:long-run:usr_ann:${run} long-run.changed RUNNING`,
          `orders:long-run:usr_ann:${run} long-run.changed SUCCEEDED`,
          `orders:workflow:${flow} workflow.changed RUNNING`,
          `orders:workflow:${flow} workflow.changed COMPLETED`,
        ],
      );
      pushes.drain();
      await pushes.stop();
    }));

  it("platform driver", () =>
    withDb(async (iso) => {
      const { run, flow } = await driveBoth(iso, "platform");
      const rows = await iso.db.query("SELECT message_group, client_id, payload FROM outbox_messages WHERE type = 'PUSH' ORDER BY ctid");
      assert.ok(rows.ok);
      assert.deepEqual(
        rows.value.rows.map((r) => [r["message_group"], r["client_id"], (JSON.parse(String(r["payload"])) as { type: string }).type]),
        [
          [`orders:long-run:usr_ann:${run}`, "acme", "long-run.changed"],
          [`orders:long-run:usr_ann:${run}`, "acme", "long-run.changed"],
          [`orders:workflow:${flow}`, "acme", "workflow.changed"],
          [`orders:workflow:${flow}`, "acme", "workflow.changed"],
        ],
      );
    }));
});

describe("the gateway sync through the real logres module", () => {
  for (const driver of ["platform", "memory"] as const) {
    it(`with the ${driver} driver ${driver === "platform" ? "sync sends the declared rules and the public keys only" : "nothing is sent"}`, () =>
      withDb(async (iso) => {
        const rig = await makeRig({ driver, db: iso.db });
        const sent: { readonly path: string; readonly body: string }[] = [];
        const app = App.declare({
          name: "fulfil",
          fs: memoryFileSystem({}),
          env: memoryEnvironment({
            APP_ENV: "test",
            FLOWCATALYST_BASE_URL: "https://platform.example.test",
            FLOWCATALYST_APPLICATION: "fulfil",
            FLOWCATALYST_CLIENT_ID: "sa",
            FLOWCATALYST_CLIENT_SECRET: "s",
          }),
          clock: rig.clock,
          logger: memoryLogger(rig.clock),
        });
        const declared = app.module(FlowCatalystModule);
        const cfg = await app.configure();
        assert.ok(cfg.ok);
        const built = declared.build(cfg.value.boot, {
          pushes: rig.pushes,
          transport: {
            async send(req) {
              const path = new URL(req.url).pathname;
              const body = typeof req.body === "string" ? req.body : new TextDecoder().decode(req.body as Uint8Array);
              if (path !== "/oauth/token") sent.push({ path, body });
              const answer = path === "/oauth/token" ? { access_token: "t", expires_in: 3600 } : {};
              const headers = new Map<string, readonly string[]>([["content-type", ["application/json"]]]);
              return ok({ status: 200, headers, body: new TextEncoder().encode(JSON.stringify(answer)) });
            },
          },
        });
        assert.ok(built.ok, JSON.stringify(built));
        assert.equal(await built.value.sync(), 0);
        if (driver === "memory") {
          assert.deepEqual(sent, []);
        } else {
          assert.deepEqual(sent.map((s) => s.path), ["/api/applications/fulfil/push/sync"]);
          const body = JSON.parse(sent[0]?.body ?? "") as { rules: unknown; keys: { keys: Record<string, unknown>[] } };
          assert.deepEqual(body, JSON.parse(JSON.stringify(rig.pushes.gatewaySync())));
          assert.equal(body.keys.keys[0]?.["kid"], "test-2026-a");
          assert.equal(sent[0]?.body.includes(TICKET_KEY.split(":")[1] ?? "?") || "d" in (body.keys.keys[0] ?? {}), false);
        }
        await rig.stop();
      }));
  }
});
