import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
  App,
  MemoryMetrics,
  PrometheusText,
  memoryEnvironment,
  memoryFileSystem,
  memoryLogger,
  noopLogger,
  ok,
  withActiveSpan,
  type ActiveSpan,
} from "@seroni/core";
import { runMigrations, type Db } from "@seroni/db";
import { createSqlClient } from "@seroni/runtime";
import { FakeClock, acquireTestPostgres, createIsolatedDatabase } from "@seroni/testing";
import { OUTBOX_MIGRATION_SET, OutboxWorker, type OutboxWorkerOptions } from "../src/index.ts";

describe("the standalone outbox worker's rows, as Go's worker leaves them", () => {
  let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
  let iso: Awaited<ReturnType<typeof createIsolatedDatabase>>;
  let db: Db;

  before(async () => {
    pg = await acquireTestPostgres();
    iso = await createIsolatedDatabase(pg.baseUrl, createSqlClient);
    db = iso.db;
    const migrated = await runMigrations(db, [OUTBOX_MIGRATION_SET]);
    assert.equal(migrated.ok, true);
  });
  after(async () => {
    await iso?.drop();
    pg?.release();
  });

  const START = "2026-12-17T10:00:00Z";

  async function given(opts: OutboxWorkerOptions = {}) {
    await db.execute("TRUNCATE TABLE outbox_messages");
    const clock = FakeClock.atIso(START);
    const metrics = new MemoryMetrics();
    const worker = new OutboxWorker(db, { clock, metrics, concurrency: 1, ...opts });
    return { clock, worker, metrics };
  }

  async function row(id: string, type: string, payload: string, over: { group?: string; retries?: number; status?: number; at?: string } = {}) {
    const r = await db.execute(
      `INSERT INTO outbox_messages (id, type, message_group, payload, status, retry_count, created_at, updated_at, client_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $7::timestamptz, 'acme')`,
      [id, type, over.group ?? null, payload, over.status ?? 0, over.retries ?? 0, over.at ?? START],
    );
    assert.ok(r.ok, r.ok ? "" : r.error.message);
  }

  const job = (over: Record<string, unknown> = {}): string =>
    JSON.stringify({ code: "shop:x", targetUrl: OutboxWorker.dispatchTarget("timers"), payload: "{}", ...over });

  async function state(id: string) {
    const r = await db.query(
      `SELECT status, retry_count, error_message, to_char(updated_at AT TIME ZONE 'UTC', 'HH24:MI:SS') AS at
         FROM outbox_messages WHERE id = $1`,
      [id],
    );
    assert.ok(r.ok);
    const x = r.value.rows[0]!;
    return [Number(x["status"]), Number(x["retry_count"]), x["error_message"], x["at"]];
  }

  it("a deferral is not a failed attempt: it never adds one and never ends in a dead letter", async () => {
    const { worker, clock } = await given({ maxRetries: 2 });
    await row("j1", "DISPATCH_JOB", job());
    let calls = 0;
    worker.onDispatch("timers", async () => {
      calls++;
      return calls === 5 ? { kind: "defer", delayMs: 0 } : { kind: "defer", delayMs: 60_000, reason: "not yet" };
    });
    for (let i = 1; i <= 4; i++) {
      assert.equal(await worker.processBatch(), 1);
      assert.deepEqual(await state("j1"), [0, 0, "not yet", `10:0${i}:00`]);
      assert.equal(await worker.processBatch(), 0);
      clock.advanceMs(60_000);
    }
    await worker.processBatch();
    assert.deepEqual(await state("j1"), [0, 0, "", "10:04:05"]);
  });

  it("a failure backs off, then dead-letters with the error when the attempts are used", async () => {
    const logger = memoryLogger();
    const { worker, clock } = await given({ maxRetries: 3, logger });
    await row("j1", "DISPATCH_JOB", job());
    worker.onDispatch("timers", async () => {
      throw new TypeError("no answer");
    });
    await worker.processBatch();
    assert.deepEqual(await state("j1"), [0, 1, "no answer", "10:00:05"]);
    clock.advanceMs(5_000);
    await worker.processBatch();
    assert.deepEqual(await state("j1"), [0, 2, "no answer", "10:00:15"]);
    clock.advanceMs(10_000);
    await worker.processBatch();
    assert.deepEqual(await state("j1"), [2, 2, "no answer", "10:00:15"]);
    const dead = logger.records.filter((r) => r.msg === "outbox-worker: dead-lettered row");
    assert.deepEqual(dead.map((r) => [r.fields["id"], r.fields["error"], r.fields["error_type"]]), [["j1", "no answer", "TypeError"]]);
  });

  it("dead-letters a payload that is not JSON, and still delivers the rows behind it", async () => {
    const { worker, metrics } = await given();
    await row("bad", "DISPATCH_JOB", "{not json");
    await row("odd", "DISPATCH_JOB", job({ scheduledFor: "soon" }));
    await row("lost", "DISPATCH_JOB", job({ targetUrl: OutboxWorker.dispatchTarget("nowhere") }));
    await row("no", "DISPATCH_JOB", job({ targetUrl: OutboxWorker.dispatchTarget("refuser") }));
    const seen: string[] = [];
    worker.onDispatch("timers", async (_c, d) => (seen.push(d.id), { kind: "ack" }));
    worker.onDispatch("refuser", async () => ({ kind: "reject", reason: "" }));
    assert.equal(await worker.processBatch(), 4);
    assert.deepEqual(seen, ["odd"]);
    const bad = await state("bad");
    assert.equal(bad[0], 2);
    assert.match(String(bad[2]), /^malformed dispatch payload: /);
    assert.deepEqual((await state("lost")).slice(0, 3), [2, 0, 'no handler registered for dispatch endpoint "nowhere"']);
    assert.deepEqual((await state("no")).slice(0, 3), [2, 0, "rejected"]);
    const text = PrometheusText.write(metrics.snapshot());
    assert.match(text, /deliveries_total\{type="DISPATCH_JOB",outcome="handled"\} 1/);
    assert.match(text, /deliveries_total\{type="DISPATCH_JOB",outcome="dead_letter"\} 3/);
  });

  it("has one row of a message group in flight at a time, oldest first", async () => {
    const { worker, clock } = await given();
    await row("a1", "DISPATCH_JOB", job(), { group: "a", at: "2026-12-17T09:00:00Z" });
    await row("a2", "DISPATCH_JOB", job(), { group: "a", at: "2026-12-17T09:01:00Z" });
    await row("b1", "DISPATCH_JOB", job(), { group: "b", at: "2026-12-17T09:02:00Z" });
    await row("n1", "DISPATCH_JOB", job(), { at: "2026-12-17T09:03:00Z" });
    await row("n2", "DISPATCH_JOB", job(), { at: "2026-12-17T09:04:00Z" });
    const seen: string[] = [];
    let during: number | undefined;
    worker.onDispatch("timers", async (_c, d) => {
      seen.push(d.id);
      if (d.id === "a1") {
        clock.advanceMs(1);
        during = await worker.processBatch();
      }
      return { kind: "ack" };
    });
    assert.equal(await worker.processBatch(), 4);
    assert.equal(during, 0, "a2 waits while a1 is in flight");
    assert.deepEqual(seen, ["a1", "b1", "n1", "n2"]);
    assert.equal(await worker.processBatch(), 1);
    assert.deepEqual(seen.at(-1), "a2");
  });

  it("leaves a row alone when its lease was lost to another claim meanwhile", async () => {
    const { worker, clock } = await given({ leaseMs: 1_000 });
    await row("j1", "DISPATCH_JOB", job());
    let first = true;
    worker.onDispatch("timers", async () => {
      if (!first) return { kind: "defer", delayMs: 60_000, reason: "second claim" };
      first = false;
      clock.advanceMs(2_000);
      assert.equal(await worker.recoverStuck(), 1);
      assert.equal(await worker.processBatch(), 1);
      return { kind: "ack" };
    });
    await worker.processBatch();
    assert.deepEqual(await state("j1"), [0, 1, "second claim", "10:01:02"]);
  });

  it("recovery dead-letters a row that has used its attempts", async () => {
    const { worker, clock } = await given({ maxRetries: 3 });
    await row("spent", "EVENT", "{}", { status: 9, retries: 2 });
    await row("fresh", "EVENT", "{}", { status: 9, retries: 1 });
    clock.advanceMs(6 * 60_000);
    assert.equal(await worker.recoverStuck(), 2);
    assert.deepEqual(await state("spent"), [2, 3, "lease expired (max retries exceeded)", "10:06:00"]);
    assert.deepEqual(await state("fresh"), [0, 2, "lease expired", "10:06:00"]);
  });

  it("claims MAIL rows only with a mail handler, gives it the payload as it is, and retries a refusal", async () => {
    const { worker, clock } = await given();
    await row("m1", "MAIL", '{"to":[{"address":"ann@example.test"}]}');
    assert.equal(await worker.processBatch(), 0);
    assert.deepEqual((await state("m1")).slice(0, 2), [0, 0]);
    const sent: string[] = [];
    worker.onMail(async (payload) => (sent.push(payload), sent.length === 1 ? { ok: false, error: "451 busy" } : ok(undefined)));
    assert.throws(() => worker.onMail(async () => ok(undefined)), /already registered/);
    await worker.processBatch();
    assert.deepEqual(await state("m1"), [0, 1, "451 busy", "10:00:05"]);
    clock.advanceMs(5_000);
    await worker.processBatch();
    assert.equal((await state("m1"))[0], 1);
    assert.deepEqual(sent, Array(2).fill('{"to":[{"address":"ann@example.test"}]}'));
  });

  it("serveMail sends over smtp, has nothing to do for log and refuses platform", async () => {
    const { worker } = await given();
    const sent: string[] = [];
    const mails = (driver: string) => ({ driver, deliverOutboxItem: async (p: string) => (sent.push(p), ok(undefined)) });
    const refused = worker.serveMail(mails("platform"));
    assert.ok(!refused.ok);
    assert.match(refused.error.problems[0]!.message, /mail\.driver is platform/);
    assert.ok(worker.serveMail(mails("log")).ok);
    await row("m1", "MAIL", "{}");
    assert.equal(await worker.processBatch(), 0);
    assert.ok(worker.serveMail(mails("smtp")).ok);
    await worker.processBatch();
    assert.deepEqual(sent, ["{}"]);
  });

  it("gives a listener the whole event, in a context of the row's client and the application", async () => {
    const { worker } = await given({ application: "shop" });
    const payload = {
      type: "shop:sales:order:placed",
      source: "shop:sales",
      subject: "sales.order.o1",
      time: "2026-12-17T09:30:00Z",
      data: '{"id":"o1"}',
      correlationId: "corr-7",
      causationId: "cause-1",
      contextData: [{ key: "principalId", value: "usr_ann" }],
    };
    await row("e1", "EVENT", JSON.stringify(payload), { group: "sales:order:o1" });
    await row("e2", "EVENT", JSON.stringify({ ...payload, type: "shop:stock:item:moved" }));
    const seen: unknown[] = [];
    worker.onEvent("shop:sales:*", async (ctx, e) => {
      seen.push([ctx.client, ctx.application, ctx.correlation, ctx.causation, ctx.execution, ctx.principal?.kind]);
      seen.push([e.id, e.type, e.time, e.causationId, e.messageGroup, e.contextData, e.data, e.rawData]);
    });
    assert.throws(() => worker.onEvent(" ", async () => {}), /pattern/);
    assert.equal(await worker.processBatch(), 2);
    assert.deepEqual(seen, [
      ["acme", "shop", "corr-7", "e1", "e1", "service"],
      [
        "e1",
        "shop:sales:order:placed",
        Date.parse("2026-12-17T09:30:00Z"),
        "cause-1",
        "sales:order:o1",
        [{ key: "principalId", value: "usr_ann" }],
        { id: "o1" },
        '{"id":"o1"}',
      ],
    ]);
    assert.equal((await state("e2"))[0], 1, "an event nobody listens to is handled");
  });

  it("gives an audit listener the row, and without one does not even read it", async () => {
    const { worker } = await given();
    await row("a0", "AUDIT_LOG", "{not json");
    await worker.processBatch();
    assert.equal((await state("a0"))[0], 1);
    const seen: unknown[] = [];
    worker.onAudit(async (ctx, a) => {
      seen.push([ctx.client, ctx.correlation, a.entityType, a.entityId, a.operation, a.operationData, a.principalId, a.performedAt]);
    });
    await row(
      "a1",
      "AUDIT_LOG",
      JSON.stringify({
        entityType: "Order",
        entityId: "o1",
        operation: "place-order",
        operationData: '{"n":1}',
        principalId: "usr_ann",
        performedAt: "2026-12-17T09:00:00Z",
        clientCode: "globex",
      }),
    );
    await worker.processBatch();
    assert.deepEqual(seen, [
      ["globex", "a1", "Order", "o1", "place-order", '{"n":1}', "usr_ann", Date.parse("2026-12-17T09:00:00Z")],
    ]);
  });

  it("refuses a second handler of an endpoint", async () => {
    const { worker } = await given();
    worker.onDispatch("timers", async () => ({ kind: "ack" }));
    assert.throws(() => worker.onDispatch(" timers ", async () => ({ kind: "ack" })), /"timers" is already registered/);
  });

  it("makes a CONSUMER span per row, failed by a malformed payload and by a handler, without the error's text", async () => {
    const { worker } = await given();
    await row("j1", "DISPATCH_JOB", job(), { at: "2026-12-17T09:00:00Z" });
    await row("j2", "DISPATCH_JOB", "{not json", { at: "2026-12-17T09:01:00Z" });
    await row("j3", "DISPATCH_JOB", job({ targetUrl: OutboxWorker.dispatchTarget("fine") }), { at: "2026-12-17T09:02:00Z" });
    worker.onDispatch("timers", async () => {
      throw new RangeError("card 4111");
    });
    worker.onDispatch("fine", async () => ({ kind: "ack" }));
    const spans: unknown[][] = [];
    const root = {
      carrier: () => undefined,
      startChild(kind: string, name: string, attrs: Record<string, unknown> = {}) {
        const mine: unknown[] = [kind, name, attrs["fw.outbox.id"], attrs["fw.outbox.type"]];
        return {
          ...root,
          markFailed: (message: string, type: string) => mine.push(message, type),
          end: () => spans.push(mine),
        };
      },
      setAttributes: () => {},
      recordEvent: () => {},
      markFailed: () => {},
      isRecording: () => true,
      end: () => {},
    } as unknown as ActiveSpan;
    await withActiveSpan(root, () => worker.processBatch());
    const own = spans.filter((s) => s[0] === "CONSUMER");
    assert.deepEqual(own, [
      ["CONSUMER", "outbox DISPATCH_JOB", "j1", "DISPATCH_JOB", "the handler failed", "RangeError"],
      ["CONSUMER", "outbox DISPATCH_JOB", "j2", "DISPATCH_JOB", "the payload is malformed", "SyntaxError"],
      ["CONSUMER", "outbox DISPATCH_JOB", "j3", "DISPATCH_JOB"],
    ]);
  });

  it("its loop claims again at once after a full batch, and fails when the database does", async () => {
    const { clock } = await given();
    const app = App.declare({
      name: "shop",
      fs: memoryFileSystem({}),
      env: memoryEnvironment({ APP_ENV: "test" }),
      logger: noopLogger(),
      clock,
    });
    const cfg = await app.configure();
    assert.ok(cfg.ok);
    const { boot } = cfg.value;
    for (const n of [1, 2, 3, 4, 5]) await row(`j${n}`, "DISPATCH_JOB", job());
    let broken = false;
    const flaky = {
      query: (...a: Parameters<Db["query"]>) =>
        broken ? Promise.resolve({ ok: false as const, error: { kind: "other" as const, message: "gone" } }) : db.query(...a),
      execute: (...a: Parameters<Db["execute"]>) => db.execute(...a),
    } as unknown as Db;
    const worker = new OutboxWorker(flaky, { clock, batchSize: 2, concurrency: 1 });
    const seen: string[] = [];
    worker.onDispatch("timers", async (_c, d) => (seen.push(d.id), { kind: "ack" }));
    worker.registerLoops(boot.background);
    const status = async () => (await boot.health.check()).checks["background:outbox-worker"]?.status;
    const until = async (done: () => boolean | Promise<boolean>) => {
      for (let i = 0; i < 500 && !(await done()); i++) await new Promise((r) => setTimeout(r, 2));
      assert.ok(await done());
    };
    boot.background.startAll();
    try {
      await until(() => seen.length === 5);
      assert.equal(await status(), "UP");
      broken = true;
      await until(async () => {
        clock.advanceMs(1_000);
        return (await status()) !== "UP";
      });
    } finally {
      await boot.background.stopAll(1_000);
    }
  });
});
