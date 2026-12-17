import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { runMigrations, type Db } from "@seroni/db";
import { FakeClock, acquireTestPostgres, acquireTestRedis, createIsolatedDatabase, type IsolatedDatabase } from "@seroni/testing";
import { PUSH_MIGRATION_SET, RedisLog, idToLog, logToId, pushOf, type Entry } from "../src/index.ts";
import { FrameReader, RULES, bearerAuth, ctxOf, idOf, makeRig, metric, must, openStream, type Rig } from "./helpers.ts";

let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
let redis: Awaited<ReturnType<typeof acquireTestRedis>>;
before(async () => {
  pg = await acquireTestPostgres();
  redis = await acquireTestRedis();
});
after(() => {
  pg.release();
  redis.release();
});

const acme = ctxOf("acme", "prn_1");

async function setup(): Promise<{ iso: IsolatedDatabase; db: Db; clock: FakeClock; prefix: string; clients: { close(): Promise<void> }[] }> {
  const iso = await createIsolatedDatabase(pg.baseUrl);
  const mig = await runMigrations(iso.db, [PUSH_MIGRATION_SET]);
  assert.equal(mig.ok, true);
  return { iso, db: iso.db, clock: FakeClock.atIso("2026-11-08T12:00:00Z"), prefix: `fwt:${randomUUID()}:`, clients: [] };
}

async function replica(s: Awaited<ReturnType<typeof setup>>, env: Record<string, string> = {}): Promise<Rig> {
  const client = redis.connect();
  s.clients.push(client);
  return makeRig({ driver: "redis", db: s.db, redis: client, redisPrefix: s.prefix, clock: s.clock, rules: RULES, authenticator: bearerAuth, env });
}

async function done(s: Awaited<ReturnType<typeof setup>>, ...rigs: Rig[]): Promise<void> {
  for (const r of rigs) await r.stop();
  for (const c of s.clients) await c.close();
  const cleaner = redis.connect();
  const keys = await cleaner.command("KEYS", `${s.prefix}*`);
  if (keys.ok && Array.isArray(keys.value) && keys.value.length > 0) await cleaner.del(...(keys.value as string[]));
  await cleaner.close();
  await s.iso.drop();
}

async function publish(rig: Rig, db: Db, topic: string, v: number): Promise<void> {
  const r = await rig.pushes.publishAlone(db, acme, must(pushOf(topic, "order.updated", { v })));
  assert.equal(r.ok, true, JSON.stringify(r));
}

describe("redis driver", () => {
  it("ids are ms * 2^20 + seq and exceed 2^53: carried as bigint and as the exact decimal on the wire", async () => {
    assert.equal(idToLog("1700000000000-5"), 1700000000000n * 1048576n + 5n);
    assert.equal(logToId(idToLog("1700000000000-5")), "1700000000000-5");
    assert.ok(idToLog("1700000000000-0") > BigInt(Number.MAX_SAFE_INTEGER));
    const s = await setup();
    const rig = await replica(s);
    try {
      const fr = new FrameReader(await openStream(rig, ["fulfil:order:1"]));
      const [, subscribed] = await fr.take(2);
      assert.match(subscribed as string, /"latest":0\}/);
      await publish(rig, s.db, "fulfil:order:1", 1);
      assert.equal(await rig.pushes.relayOnce(), 1);
      await rig.pushes.catchUp();
      const [f] = await fr.take(1);
      const id = BigInt(idOf(f as string) as string);
      assert.ok(id > BigInt(Number.MAX_SAFE_INTEGER));
      assert.equal(rig.pushes.cursor(), String(id));
      assert.match(f as string, /^id: \d+\nevent: order.updated\ndata: \{"topic":"fulfil:order:1","data":\{"v":1\}\}\n\n$/);
      // a reconnect with that id resumes from memory: nothing twice
      const again = new FrameReader(await openStream(rig, ["fulfil:order:1"], { "Last-Event-ID": String(id) }));
      await again.take(2);
      await publish(rig, s.db, "fulfil:order:1", 2);
      await rig.pushes.relayOnce();
      await rig.pushes.catchUp();
      const [g] = await again.take(1);
      assert.match(g as string, /"v":2/);
      assert.ok(BigInt(idOf(g as string) as string) > id);
      await fr.cancel();
      await again.cancel();
    } finally {
      await done(s, rig);
    }
  });

  it("log operations: readAfter, newest, latest, trimmed, prune keeps the newest", async () => {
    const s = await setup();
    const client = redis.connect();
    s.clients.push(client);
    const log = new RedisLog(client, s.prefix, () => s.clock.now());
    try {
      assert.equal(await log.latest(), 0n);
      assert.equal(await log.trimmed(), 0n);
      assert.deepEqual(await log.newest(5), []);
      const rows = [1, 2, 3, 4].map((n) => ({ id: BigInt(n), topic: "fulfil:order:1", type: "t", client: n === 2 ? "acme" : "", data: `{"n":${n}}`, createdAtMs: 0 }));
      await log.append(rows, s.clock.now(), undefined as never);
      const all = await log.readAfter(0n, 10);
      assert.equal(all.length, 4);
      assert.deepEqual(all.map((e) => e.client), ["", "acme", "", ""]);
      assert.deepEqual(all.map((e) => e.outboxId), [1n, 2n, 3n, 4n]);
      assert.equal(await log.latest(), (all[3] as Entry).id);
      const page = await log.readAfter((all[1] as Entry).id, 10);
      assert.deepEqual(page.map((e) => e.data), ['{"n":3}', '{"n":4}']);
      assert.deepEqual((await log.newest(2)).map((e) => e.data), ['{"n":3}', '{"n":4}']);
      const removed = await log.prune(2_000_000_000_000);
      assert.equal(removed, 3n);
      assert.equal(await log.trimmed(), (all[2] as Entry).id);
      assert.deepEqual((await log.readAfter(0n, 10)).map((e) => e.data), ['{"n":4}']);
      assert.equal(await log.latest(), (all[3] as Entry).id);
      await log.ping();
    } finally {
      await done(s);
    }
  });

  it("a relay that dies between the append and the commit logs the rows again; the hub delivers each push once", async () => {
    const s = await setup();
    const rig = await replica(s);
    try {
      const fr = new FrameReader(await openStream(rig, ["fulfil:order:1"]));
      await fr.take(2);
      await publish(rig, s.db, "fulfil:order:1", 1);
      await publish(rig, s.db, "fulfil:order:1", 2);
      const relay = rig.pushes.relay;
      assert.ok(relay);
      relay.beforeCommit = async () => {
        throw new Error("relay died");
      };
      await assert.rejects(relay.once(), /relay died/);
      relay.beforeCommit = undefined;
      assert.equal((await rig.pushes.log?.readAfter(0n, 10))?.length, 2); // Redis already holds them
      assert.equal(await rig.pushes.relayOnce(), 2); // and again
      assert.equal((await rig.pushes.log?.readAfter(0n, 10))?.length, 4);
      await rig.pushes.catchUp();
      const frames = await fr.take(2);
      assert.deepEqual(frames.map((f) => JSON.parse(/^data: (.*)$/m.exec(f)?.[1] ?? "{}").data.v), [1, 2]);
      // nothing else arrives: the next frame is the heartbeat
      rig.timers.advance(25_000);
      assert.equal(await fr.next(), ": ping\n\n");
      await fr.cancel();
    } finally {
      await done(s, rig);
    }
  });

  it("a replay from the log drops the duplicate rows too, and an older cursor than retention is reset", async () => {
    const s = await setup();
    const a = await replica(s);
    try {
      await publish(a, s.db, "fulfil:order:1", 1);
      const relay = a.pushes.relay;
      assert.ok(relay);
      relay.beforeCommit = async () => {
        throw new Error("relay died");
      };
      await assert.rejects(relay.once());
      relay.beforeCommit = undefined;
      await a.pushes.relayOnce();
      await publish(a, s.db, "fulfil:order:1", 2);
      await a.pushes.relayOnce();
      // a new instance with no memory of it: warm reads the log, replay reads the log
      const b = await replica(s, { PUSH_RECENT: "0" });
      try {
        const fr = new FrameReader(await openStream(b, ["fulfil:order:1"], { "Last-Event-ID": "1" }));
        await fr.take(2);
        const frames = await fr.take(2);
        assert.deepEqual(frames.map((f) => JSON.parse(/^data: (.*)$/m.exec(f)?.[1] ?? "{}").data.v), [1, 2]);
        assert.equal(metric(b.metrics(), "fw_push_replay_source_total", { source: "log" }), 1);
        await fr.cancel();
        await a.pushes.log?.prune(2_000_000_000_000);
        const c = await replica(s, { PUSH_RECENT: "0" });
        try {
          const old = new FrameReader(await openStream(c, ["fulfil:order:1"], { "Last-Event-ID": "1" }));
          await old.take(2);
          const [reset] = await old.take(1);
          assert.match(reset as string, /event: reset\ndata: \{"reason":"retention"/);
          await old.cancel();
        } finally {
          await c.stop();
        }
      } finally {
        await b.stop();
      }
    } finally {
      await done(s, a);
    }
  });

  it("two replicas share one log; endStreams reaches the other replica", async () => {
    const s = await setup();
    const a = await replica(s);
    const b = await replica(s);
    try {
      const sa = new FrameReader(await openStream(a, ["fulfil:order:1"], {}, { authorization: "Bearer acme:prn_5" }));
      const sb = new FrameReader(await openStream(b, ["fulfil:order:1"], {}, { authorization: "Bearer acme:prn_5" }));
      await sa.take(2);
      await sb.take(2);
      await publish(a, s.db, "fulfil:order:1", 1);
      await publish(b, s.db, "fulfil:order:1", 2);
      await Promise.all([a.pushes.relayOnce(), b.pushes.relayOnce()]);
      await Promise.all([a.pushes.catchUp(), b.pushes.catchUp()]);
      const ga = (await sa.take(2)).map(idOf);
      const gb = (await sb.take(2)).map(idOf);
      assert.deepEqual(ga, gb);
      must(await a.pushes.endPrincipal("prn_5"));
      await a.pushes.relayOnce();
      await Promise.all([a.pushes.catchUp(), b.pushes.catchUp()]);
      assert.equal(await sb.next(), "event: auth-expired\ndata: {}\n\n");
      assert.equal(await sa.next(), "event: auth-expired\ndata: {}\n\n");
    } finally {
      await done(s, a, b);
    }
  });
});
