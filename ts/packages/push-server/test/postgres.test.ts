import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { err, ok, useCaseName, eventTypeCode } from "@seroni/core";
import { runMigrations, openTx, withTransaction, type Db } from "@seroni/db";
import { PARTITIONS_MIGRATION_SET, buildPartitions } from "@seroni/partitions";
import { FakeClock, acquireTestPostgres, createIsolatedDatabase, type IsolatedDatabase } from "@seroni/testing";
import {
  Events,
  Grant,
  OUTBOX_MIGRATION_SET,
  UseCaseRunner,
  auditNone,
  emit,
  internalUseCaseError,
  type DomainEvent,
  type UseCase,
} from "@seroni/usecase";
import { PUSH_MIGRATION_SET, pushOf, pushPartitionTable, type Entry } from "../src/index.ts";
import {
  FrameReader,
  RULES,
  bearerAuth,
  ctxOf,
  idOf,
  makeRig,
  metric,
  must,
  openStream,
  type Rig,
} from "./helpers.ts";

let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
before(async () => {
  pg = await acquireTestPostgres();
});
after(() => pg.release());

interface Env {
  readonly iso: IsolatedDatabase;
  readonly db: Db;
  readonly clock: FakeClock;
  readonly parts: Awaited<ReturnType<typeof buildPartitions>> & { ok: true };
}

async function freshDb(clock: FakeClock): Promise<Env> {
  const iso = await createIsolatedDatabase(pg.baseUrl);
  const mig = await runMigrations(iso.db, [PARTITIONS_MIGRATION_SET, OUTBOX_MIGRATION_SET, PUSH_MIGRATION_SET]);
  assert.equal(mig.ok, true, JSON.stringify(mig));
  const parts = await buildPartitions({ databases: iso.db, clock, tables: [pushPartitionTable()] });
  assert.equal(parts.ok, true, JSON.stringify(parts));
  return { iso, db: iso.db, clock, parts: parts as never };
}

async function replica(env: Env, extra: Record<string, string> = {}): Promise<Rig> {
  return makeRig({
    driver: "postgres",
    db: env.db,
    clock: env.clock,
    partitions: env.parts.value,
    rules: RULES,
    authenticator: bearerAuth,
    env: extra,
  });
}

async function count(db: Db, table: string): Promise<number> {
  const r = await db.query(`SELECT count(*)::int AS c FROM ${table}`);
  assert.equal(r.ok, true);
  return r.ok ? Number(r.value.rows[0]?.["c"]) : -1;
}

const acme = ctxOf("acme", "prn_1");

async function publishAlone(rig: Rig, db: Db, topic: string, v: number, ctx = acme): Promise<void> {
  const r = await rig.pushes.publishAlone(db, ctx, must(pushOf(topic, "order.updated", { v })));
  assert.equal(r.ok, true, JSON.stringify(r));
}

describe("postgres driver", () => {
  it("a push goes outbox, relay, log, hub and stream; only after the commit", async () => {
    const env = await freshDb(FakeClock.atIso("2026-11-08T12:00:00Z"));
    const rig = await replica(env);
    try {
      const fr = new FrameReader(await openStream(rig, ["fulfil:order:1"]));
      await fr.take(2);
      await publishAlone(rig, env.db, "fulfil:order:1", 1);
      assert.equal(await count(env.db, "fw_push_outbox"), 1);
      env.clock.advanceMs(2500);
      assert.equal(await rig.pushes.relayOnce(), 1);
      assert.equal(await count(env.db, "fw_push_outbox"), 0);
      assert.equal(await count(env.db, "fw_push_log"), 1);
      await rig.pushes.catchUp();
      const [f] = await fr.take(1);
      assert.equal(f, 'id: 1\nevent: order.updated\ndata: {"topic":"fulfil:order:1","data":{"v":1}}\n\n');
      assert.equal(rig.pushes.cursor(), "1");
      assert.equal(metric(rig.metrics(), "fw_push_published_total"), 1);
      assert.equal(metric(rig.metrics(), "fw_push_relay_lag_seconds"), 1);
      assert.equal(metric(rig.metrics(), "fw_push_log_id"), 1);
      await fr.cancel();
    } finally {
      await rig.stop();
      await env.iso.drop();
    }
  });

  it("a rolled-back transaction pushes nothing", async () => {
    const env = await freshDb(FakeClock.atIso("2026-11-08T12:00:00Z"));
    const rig = await replica(env);
    try {
      const res = await withTransaction<void, string>(
        env.db,
        async (tx) => {
          const r = await rig.pushes.publish(tx, acme, must(pushOf("fulfil:order:1", "order.updated", { v: 1 })));
          assert.equal(r.ok, true);
          return err("rollback");
        },
        () => "db",
      );
      assert.equal(res.ok, false);
      assert.equal(await count(env.db, "fw_push_outbox"), 0);
      assert.equal(await rig.pushes.relayOnce(), 0);
      assert.equal(await count(env.db, "fw_push_log"), 0);
    } finally {
      await rig.stop();
      await env.iso.drop();
    }
  });

  it("commit order: a transaction that commits late is logged after the later one, nothing lost or reordered", async () => {
    const env = await freshDb(FakeClock.atIso("2026-11-08T12:00:00Z"));
    const rig = await replica(env);
    try {
      const fr = new FrameReader(await openStream(rig, ["fulfil:order:1"]));
      await fr.take(2);
      const a = must(await openTx(env.db));
      const pa = must(await rig.pushes.publish(a, acme, must(pushOf("fulfil:order:1", "order.updated", { who: "A" }))));
      await publishAlone(rig, env.db, "fulfil:order:1", 2); // B commits first
      assert.equal(await rig.pushes.relayOnce(), 1); // A's row is not visible yet
      await rig.pushes.catchUp();
      assert.deepEqual((await fr.take(1)).map(idOf), ["1"]);
      must(await a.commit());
      pa.afterCommit?.();
      assert.equal(await rig.pushes.relayOnce(), 1);
      await rig.pushes.catchUp();
      const [second] = await fr.take(1);
      assert.equal(idOf(second as string), "2");
      assert.match(second as string, /"who":"A"/);
      await fr.cancel();
    } finally {
      await rig.stop();
      await env.iso.drop();
    }
  });

  it("a relay whose commit is late keeps the next relay's ids above its own (the head row)", async () => {
    const env = await freshDb(FakeClock.atIso("2026-11-08T12:00:00Z"));
    const a = await replica(env);
    const b = await replica(env);
    try {
      await publishAlone(a, env.db, "fulfil:order:1", 1);
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => {
        release = r;
      });
      let reached: () => void = () => {};
      const atCommit = new Promise<void>((r) => {
        reached = r;
      });
      const relayA = a.pushes.relay;
      assert.ok(relayA);
      relayA.beforeCommit = async () => {
        reached();
        await gate;
      };
      const runA = relayA.once();
      await atCommit;
      // A has taken id 1 and not committed: no reader sees it
      assert.deepEqual(await a.pushes.log?.readAfter(0n, 10), []);
      await publishAlone(b, env.db, "fulfil:order:1", 2);
      const runB = b.pushes.relay?.once();
      release();
      assert.equal(await runA, 1);
      assert.equal(await runB, 1);
      const log = (await a.pushes.log?.readAfter(0n, 10)) as readonly Entry[];
      assert.deepEqual(log.map((e) => Number(e.id)), [1, 2]);
      assert.deepEqual(log.map((e) => JSON.parse(e.data).v), [1, 2]);
    } finally {
      await a.stop();
      await b.stop();
      await env.iso.drop();
    }
  });

  it("two replicas: concurrent relays log every push once with contiguous ids, and both hubs deliver all of them in order", async () => {
    const env = await freshDb(FakeClock.atIso("2026-11-08T12:00:00Z"));
    const a = await replica(env);
    const b = await replica(env);
    try {
      const sa = new FrameReader(await openStream(a, ["fulfil:order:1"]));
      const sb = new FrameReader(await openStream(b, ["fulfil:order:1"]));
      await sa.take(2);
      await sb.take(2);
      for (let round = 0; round < 4; round++) {
        for (let i = 0; i < 5; i++) await publishAlone(round % 2 === 0 ? a : b, env.db, "fulfil:order:1", round * 5 + i);
        const [x, y] = await Promise.all([a.pushes.relayOnce(), b.pushes.relayOnce()]);
        assert.equal(x + y, 5);
      }
      await Promise.all([a.pushes.catchUp(), b.pushes.catchUp()]);
      for (const s of [sa, sb]) {
        const frames = await s.take(20);
        assert.deepEqual(frames.map(idOf), Array.from({ length: 20 }, (_, i) => String(i + 1)));
        assert.deepEqual(
          frames.map((f) => JSON.parse(/^data: (.*)$/m.exec(f)?.[1] ?? "{}").data.v),
          Array.from({ length: 20 }, (_, i) => i),
        );
        await s.cancel();
      }
      assert.equal(await count(env.db, "fw_push_log"), 20);
    } finally {
      await a.stop();
      await b.stop();
      await env.iso.drop();
    }
  });

  it("endStreams on one replica ends the streams of that principal on the other", async () => {
    const env = await freshDb(FakeClock.atIso("2026-11-08T12:00:00Z"));
    const a = await replica(env);
    const b = await replica(env);
    try {
      const sb = new FrameReader(await openStream(b, ["fulfil:order:1"], {}, { authorization: "Bearer acme:prn_7" }));
      await sb.take(2);
      must(await a.pushes.endPrincipal("prn_7"));
      await a.pushes.relayOnce();
      await b.pushes.catchUp();
      assert.equal(await sb.next(), "event: auth-expired\ndata: {}\n\n");
      assert.equal(await sb.next(), undefined);
    } finally {
      await a.stop();
      await b.stop();
      await env.iso.drop();
    }
  });

  it("a restart serves Last-Event-ID from the log, and retention moves trimmed_id so an older cursor is reset", async () => {
    const env = await freshDb(FakeClock.atIso("2026-11-08T12:00:00Z"));
    const first = await replica(env, { PUSH_RETENTION: "10m" });
    try {
      await publishAlone(first, env.db, "fulfil:order:1", 1);
      await first.pushes.relayOnce();
      env.clock.advanceMs(2 * 3600_000);
      await publishAlone(first, env.db, "fulfil:order:1", 2);
      await first.pushes.relayOnce();
      assert.equal(await first.pushes.pruneOnce(), 1n);
      assert.equal(await first.pushes.log?.trimmed(), 1n);
      // a restarted instance: warm reads what is left
      const second = await replica(env, { PUSH_RETENTION: "10m" });
      try {
        const old = new FrameReader(await openStream(second, ["fulfil:order:1"], { "Last-Event-ID": "0" }));
        await old.take(2);
        assert.equal(await old.next(), 'id: 2\nevent: reset\ndata: {"reason":"retention","latest":2}\n\n');
        const ok1 = new FrameReader(await openStream(second, ["fulfil:order:1"], { "Last-Event-ID": "1" }));
        await ok1.take(2);
        assert.match((await ok1.next()) as string, /^id: 2\nevent: order.updated/);
        assert.equal(metric(second.metrics(), "fw_push_resets_total", { reason: "retention" }), 1);
        await old.cancel();
        await ok1.cancel();
      } finally {
        await second.stop();
      }
    } finally {
      await first.stop();
      await env.iso.drop();
    }
  });

  it("publish forms: batch keeps order, one bad item writes nothing, alone commits by itself", async () => {
    const env = await freshDb(FakeClock.atIso("2026-11-08T12:00:00Z"));
    const rig = await replica(env);
    try {
      const items = [1, 2, 3].map((v) => ({ context: acme, push: must(pushOf("fulfil:order:1", "order.updated", { v })) }));
      must(await rig.pushes.publishBatchAlone(env.db, items));
      assert.equal(await count(env.db, "fw_push_outbox"), 3);
      const big = must(pushOf("fulfil:order:1", "order.updated", { pad: "x".repeat(20000) }));
      const bad = await rig.pushes.publishBatchAlone(env.db, [items[0] as never, { context: acme, push: big }]);
      assert.equal(bad.ok, false);
      assert.equal(!bad.ok && "reason" in bad.error && bad.error.reason, "DATA_TOO_LARGE");
      assert.equal(await count(env.db, "fw_push_outbox"), 3);
      await rig.pushes.relayOnce();
      const log = (await rig.pushes.log?.readAfter(0n, 10)) as readonly Entry[];
      assert.deepEqual(log.map((e) => JSON.parse(e.data).v), [1, 2, 3]);
      // the platform client is stored as NULL and read as ""
      await publishAlone(rig, env.db, "fulfil:news", 4, ctxOf("_platform", null));
      await rig.pushes.relayOnce();
      const last = (await rig.pushes.log?.newest(1)) as readonly Entry[];
      assert.equal(last[0]?.client, "");
    } finally {
      await rig.stop();
      await env.iso.drop();
    }
  });

  it("the module refuses to start without fw_push_log registered with the partition manager, and reports every problem", async () => {
    const env = await freshDb(FakeClock.atIso("2026-11-08T12:00:00Z"));
    try {
      await assert.rejects(
        makeRig({ driver: "postgres", db: env.db, clock: env.clock, partitions: { tables: () => [] } }),
        (e: Error) => {
          assert.match(e.message, /"module":"push"/);
          assert.match(e.message, /"key":"fw_push_log"/);
          assert.match(e.message, /the table fw_push_log is not registered with the partition manager/);
          return true;
        },
      );
      await assert.rejects(
        makeRig({
          driver: "postgres",
          env: { PUSH_MAX_DATA_BYTES: "0", PUSH_RELAY_BATCH: "9999", PUSH_STREAM_SECRET: "short" },
        }),
        (e: Error) => {
          for (const m of ["push.max-data-bytes", "push.relay.batch", "push.stream.secret", "needs the default database", "fw_push_log"]) {
            assert.ok(e.message.includes(m), m);
          }
          return true;
        },
      );
    } finally {
      await env.iso.drop();
    }
  });
});

describe("use cases", () => {
  function useCase(
    rig: Rig,
    steps: (ctx: ReturnType<typeof ctxOf>) => ReturnType<Rig["pushes"]["push"]>[],
    events: Events,
    extra?: (plan: never) => never,
  ): UseCase<string, DomainEvent> {
    void extra;
    return {
      name: useCaseName("update-order"),
      auditData: auditNone(),
      authorize: () => ok(Grant.service()),
      async execute(ctx) {
        const ev = events.of(ctx, eventTypeCode("fulfil:order:order:updated"), "ord_1", { v: 1 });
        let plan = emit(ev);
        for (const s of steps(ctx as never)) plan = rig.pushes.andPush(plan, s);
        return ok(plan);
      },
    };
  }

  it("a use case commits its events, its audit row and its pushes together; a failed run pushes nothing", async () => {
    const env = await freshDb(FakeClock.atIso("2026-11-08T12:00:00Z"));
    const rig = await replica(env);
    try {
      const ids = rig.boot.ids;
      const runner = new UseCaseRunner({ db: env.db, clock: env.clock, ids, metrics: rig.boot.metrics });
      const events = new Events(ids, env.clock);
      const good = useCase(
        rig,
        (c) => [rig.pushes.push(c, "fulfil:order:1", "order.updated", { v: 1 }), rig.pushes.push(c, "fulfil:order:2", "order.updated", { v: 2 })],
        events,
      );
      const r = await runner.run(good, acme, "x");
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(await count(env.db, "fw_push_outbox"), 2);
      assert.equal(await count(env.db, "outbox_messages"), 2); // event + audit

      // refused before the transaction: INTERNAL / INVALID_PUSH, nothing written
      const refused = useCase(rig, (c) => [rig.pushes.push(c, "Bad Topic", "order.updated", {})], events);
      const r2 = await runner.run(refused, acme, "x");
      assert.equal(r2.ok, false);
      assert.equal(!r2.ok && r2.error.code, "INVALID_PUSH");
      assert.equal(!r2.ok && r2.error.kind, "INTERNAL");
      const r3 = await runner.run(useCase(rig, (c) => [rig.pushes.push(c, "fulfil:order:1", "reset", {})], events), acme, "x");
      assert.equal(!r3.ok && r3.error.code, "INVALID_PUSH");
      const r4 = await runner.run(useCase(rig, (c) => [rig.pushes.push(c, "fulfil:order:1", "order.updated", [1])], events), acme, "x");
      assert.equal(!r4.ok && r4.error.code, "INVALID_PUSH");
      assert.equal(await count(env.db, "fw_push_outbox"), 2);

      // fails after the push step wrote: the whole run rolls back
      const failing = useCase(
        rig,
        (c) => [
          rig.pushes.push(c, "fulfil:order:1", "order.updated", { v: 3 }),
          { client: c.client, stage: "push" as const, write: async () => err(internalUseCaseError("BOOM", "later step failed")) },
        ],
        events,
      );
      const r5 = await runner.run(failing, acme, "x");
      assert.equal(r5.ok, false);
      assert.equal(await count(env.db, "fw_push_outbox"), 2);
      assert.equal(await count(env.db, "outbox_messages"), 2);

      // the push is the client of the run: another client's step is refused
      const cross = useCase(rig, () => [rig.pushes.push(ctxOf("globex", "prn_1"), "fulfil:order:1", "order.updated", {})], events);
      const r6 = await runner.run(cross, acme, "x");
      assert.equal(r6.ok, false);
      assert.equal(await count(env.db, "fw_push_outbox"), 2);
    } finally {
      await rig.stop();
      await env.iso.drop();
    }
  });

  it("memory driver: the push is logged after the commit, never for a rolled-back run", async () => {
    const env = await freshDb(FakeClock.atIso("2026-11-08T12:00:00Z"));
    const rig = await makeRig({ driver: "memory", clock: env.clock, rules: RULES, authenticator: bearerAuth });
    try {
      const runner = new UseCaseRunner({ db: env.db, clock: env.clock, ids: rig.boot.ids });
      const events = new Events(rig.boot.ids, env.clock);
      const fr = new FrameReader(await openStream(rig, ["fulfil:order:1"]));
      await fr.take(2);
      const failing = useCase(
        rig,
        (c) => [
          rig.pushes.push(c, "fulfil:order:1", "order.updated", { v: 1 }),
          { client: c.client, stage: "push" as const, write: async () => err(internalUseCaseError("BOOM", "later step failed")) },
        ],
        events,
      );
      assert.equal((await runner.run(failing, acme, "x")).ok, false);
      await rig.pushes.catchUp();
      assert.equal(rig.pushes.cursor(), "0");
      const good = useCase(rig, (c) => [rig.pushes.push(c, "fulfil:order:1", "order.updated", { v: 2 })], events);
      assert.equal((await runner.run(good, acme, "x")).ok, true);
      await rig.pushes.catchUp();
      const [f] = await fr.take(1);
      assert.equal(idOf(f as string), "1");
      assert.match(f as string, /"v":2/);
      await fr.cancel();
    } finally {
      await rig.stop();
      await env.iso.drop();
    }
  });
});
