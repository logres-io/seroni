import assert from "node:assert/strict";
import { test } from "node:test";
import { readConformanceJson } from "@seroni/testing";
import { pushOf, type Entry } from "../src/index.ts";
import {
  FixtureLog,
  FrameReader,
  RULES,
  bearerAuth,
  ctxOf,
  eventOf,
  idOf,
  makeRig,
  metric,
  must,
  openStream,
  subscribe,
} from "./helpers.ts";

interface ReplayVec {
  trimmed: number;
  latest: number;
  log: { id: number; topic: string; type: string; client: string | null; data: unknown }[];
  cases: {
    name: string;
    topics: string[];
    client: string;
    lastEventId: number | string | null;
    expect: { ids?: number[]; reset?: { reason: string; id: number } };
  }[];
}

const replay = readConformanceJson<ReplayVec>("push/replay.json");

function entriesOf(v: ReplayVec): Entry[] {
  return v.log.map((r) => ({
    id: BigInt(r.id),
    topic: r.topic,
    type: r.type,
    client: r.client ?? "",
    data: JSON.stringify(r.data),
    loggedAtMs: 0,
    outboxId: 0n,
  }));
}

test("replay: every vector, from memory and from the log", async () => {
  for (const recent of ["10000", "0"]) {
    for (const c of replay.cases) {
      const log = new FixtureLog(entriesOf(replay), BigInt(replay.trimmed));
      const rig = await makeRig({ rules: RULES, authenticator: bearerAuth, log, env: { PUSH_RECENT: recent } });
      try {
        const res = await openStream(
          rig,
          c.topics,
          c.lastEventId === null ? {} : { "Last-Event-ID": String(c.lastEventId) },
          { authorization: `Bearer ${c.client}` },
        );
        assert.equal(res.status, 200, c.name);
        const fr = new FrameReader(res);
        assert.equal(await fr.next(), "retry: 3000\n\n");
        const sub = await fr.next();
        assert.match(sub ?? "", /^event: subscribed\ndata: \{"granted":\[.*\],"latest":12\}\n\n$/, c.name);
        const want = c.expect.ids ?? [];
        const got: number[] = [];
        let reset: { reason: string; id: number } | undefined;
        const take = c.expect.reset !== undefined ? 1 : want.length;
        for (let i = 0; i < take; i++) {
          const f = (await fr.next()) as string;
          if (eventOf(f) === "reset") {
            const d = JSON.parse(/^data: (.*)$/m.exec(f)?.[1] ?? "{}") as { reason: string; latest: number };
            reset = { reason: d.reason, id: d.latest };
            assert.equal(idOf(f), String(d.latest), c.name);
          } else got.push(Number(idOf(f)));
        }
        // nothing else before the first live push or heartbeat
        rig.timers.advance(25_000);
        assert.equal(await fr.next(), ": ping\n\n", `${c.name} (recent=${recent})`);
        assert.deepEqual(got, want, `${c.name} (recent=${recent})`);
        assert.deepEqual(reset, c.expect.reset, `${c.name} (recent=${recent})`);
        await fr.cancel();
      } finally {
        await rig.stop();
      }
    }
  }
});

test("replay: the source is counted (memory when the ring holds it, log otherwise)", async () => {
  const log = new FixtureLog(entriesOf(replay), BigInt(replay.trimmed));
  const rig = await makeRig({ rules: RULES, authenticator: bearerAuth, log });
  const a = new FrameReader(await openStream(rig, ["fulfil:order:1"], { "Last-Event-ID": "4" }));
  await a.take(2);
  assert.equal(metric(rig.metrics(), "fw_push_replay_source_total", { source: "memory" }), 1);
  const rig2 = await makeRig({ rules: RULES, authenticator: bearerAuth, log, env: { PUSH_RECENT: "0" } });
  const b = new FrameReader(await openStream(rig2, ["fulfil:order:1"], { "Last-Event-ID": "4" }));
  await b.take(2);
  assert.equal(metric(rig2.metrics(), "fw_push_replay_source_total", { source: "log" }), 1);
  await a.cancel();
  await b.cancel();
  await rig.stop();
  await rig2.stop();
});

test("live delivery: a push committed after subscribed reaches the stream, once, in order", async () => {
  const rig = await makeRig({ rules: RULES, authenticator: bearerAuth });
  const fr = new FrameReader(await openStream(rig, ["fulfil:order:1"]));
  assert.equal((await fr.take(2)).length, 2);
  const cx = ctxOf("acme", null);
  for (let i = 1; i <= 3; i++) {
    rig.pushes.publishMemory(cx, must(pushOf("fulfil:order:1", "order.updated", { v: i })));
  }
  rig.pushes.publishMemory(cx, must(pushOf("fulfil:order:2", "order.updated", { v: 9 })));
  await rig.pushes.catchUp();
  const frames = await fr.take(3);
  assert.deepEqual(frames.map(idOf), ["1", "2", "3"]);
  assert.equal(frames[0], 'id: 1\nevent: order.updated\ndata: {"topic":"fulfil:order:1","data":{"v":1}}\n\n');
  assert.equal(metric(rig.metrics(), "fw_push_delivered_total"), 3);
  await fr.cancel();
  await rig.stop();
});

test("tenant isolation: client A never receives client B's push; platform pushes reach everyone", async () => {
  const rig = await makeRig({ rules: RULES, authenticator: bearerAuth });
  const a = new FrameReader(await openStream(rig, ["fulfil:order:1"], {}, { authorization: "Bearer acme" }));
  const b = new FrameReader(await openStream(rig, ["fulfil:order:1"], {}, { authorization: "Bearer globex" }));
  const p = new FrameReader(await openStream(rig, ["fulfil:order:1"], {}, { authorization: "Bearer _platform" }));
  for (const r of [a, b, p]) await r.take(2);
  rig.pushes.publishMemory(ctxOf("acme", null), must(pushOf("fulfil:order:1", "order.updated", { for: "acme" })));
  rig.pushes.publishMemory(ctxOf("globex", null), must(pushOf("fulfil:order:1", "order.updated", { for: "globex" })));
  rig.pushes.publishMemory(ctxOf("_platform", null), must(pushOf("fulfil:order:1", "order.updated", { for: "all" })));
  await rig.pushes.catchUp();
  const text = async (r: FrameReader, n: number): Promise<string[]> => (await r.take(n)).map((f) => /"for":"(\w+)"/.exec(f)?.[1] ?? "?");
  assert.deepEqual(await text(a, 2), ["acme", "all"]);
  assert.deepEqual(await text(b, 2), ["globex", "all"]);
  assert.deepEqual(await text(p, 3), ["acme", "globex", "all"]);
  for (const r of [a, b, p]) await r.cancel();
  await rig.stop();
});

test("heartbeat every 25 seconds of silence; the stream expires with auth-expired", async () => {
  const rig = await makeRig({ rules: RULES, authenticator: bearerAuth });
  const fr = new FrameReader(await openStream(rig, ["fulfil:order:1"]));
  await fr.take(2);
  rig.timers.advance(25_000);
  assert.equal(await fr.next(), ": ping\n\n");
  rig.clock.advanceMs(3600_000);
  rig.timers.advance(3600_000);
  assert.equal(await fr.next(), "event: auth-expired\ndata: {}\n\n");
  assert.equal(await fr.next(), undefined);
  assert.equal(metric(rig.metrics(), "fw_push_streams_ended_total", { reason: "expired" }), 1);
  assert.equal(rig.pushes.openStreams, 0);
  await rig.stop();
});

test("revocation: endStreams(holder) sends auth-expired to that principal's streams only", async () => {
  const rig = await makeRig({ rules: RULES, authenticator: bearerAuth });
  const mine = new FrameReader(await openStream(rig, ["fulfil:order:1"], {}, { authorization: "Bearer acme:prn_1" }));
  const other = new FrameReader(await openStream(rig, ["fulfil:order:1"], {}, { authorization: "Bearer acme:prn_2" }));
  await mine.take(2);
  await other.take(2);
  must(await rig.pushes.endPrincipal("prn_1"));
  assert.equal(await mine.next(), "event: auth-expired\ndata: {}\n\n");
  assert.equal(await mine.next(), undefined);
  assert.equal(metric(rig.metrics(), "fw_push_streams_ended_total", { reason: "revoked" }), 1);
  assert.equal(rig.pushes.openStreams, 1);
  await other.cancel();
  await rig.stop();
});

test("drain ends every stream silently and refuses new ones with 503", async () => {
  const rig = await makeRig({ rules: RULES, authenticator: bearerAuth });
  const fr = new FrameReader(await openStream(rig, ["fulfil:order:1"]));
  await fr.take(2);
  rig.pushes.drain();
  assert.equal(await fr.next(), undefined);
  assert.equal(metric(rig.metrics(), "fw_push_streams_ended_total", { reason: "drain" }), 1);
  const res = await subscribe(rig, { topics: ["fulfil:order:1"] }, { authorization: "Bearer acme" });
  assert.equal(res.status, 503);
  assert.equal(((await res.json()) as { error: string }).error, "UNAVAILABLE");
  await rig.stop();
});

test("a client that does not read is ended as slow and holds bounded memory", async () => {
  const rig = await makeRig({ rules: RULES, authenticator: bearerAuth, env: { PUSH_STREAM_BUFFER: "16" } });
  const res = await openStream(rig, ["fulfil:order:1"]);
  assert.equal(res.status, 200); // never read: the body is not touched
  const cx = ctxOf("acme", null);
  for (let i = 0; i < 400; i++) {
    rig.pushes.publishMemory(cx, must(pushOf("fulfil:order:1", "order.updated", { v: i })));
    await rig.pushes.catchUp();
  }
  assert.equal(metric(rig.metrics(), "fw_push_streams_ended_total", { reason: "slow" }), 1);
  assert.equal(rig.pushes.openStreams, 0);
  await res.body?.cancel();
  await rig.stop();
});

test("limits: 429 PUSH_LIMIT at the per-principal and host caps", async () => {
  const rig = await makeRig({
    rules: RULES,
    authenticator: bearerAuth,
    env: { PUSH_MAX_STREAMS_PER_PRINCIPAL: "2", PUSH_MAX_STREAMS: "3" },
  });
  const open = async (who: string): Promise<Response> => openStream(rig, ["fulfil:order:1"], {}, { authorization: `Bearer ${who}` });
  const r1 = await open("acme:prn_1");
  const r2 = await open("acme:prn_1");
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  const sub = await subscribe(rig, { topics: ["fulfil:order:1"] }, { authorization: "Bearer acme:prn_1" });
  assert.equal(sub.status, 429);
  assert.equal(((await sub.json()) as { error: string }).error, "PUSH_LIMIT");
  const r3 = await open("acme:prn_2");
  assert.equal(r3.status, 200);
  const sub2 = await subscribe(rig, { topics: ["fulfil:order:1"] }, { authorization: "Bearer acme:prn_3" });
  assert.equal(sub2.status, 429);
  for (const r of [r1, r2, r3]) await r.body?.cancel();
  await rig.stop();
});

test("subscribe: answer shape, validation errors, keys route", async () => {
  const rig = await makeRig({ rules: RULES, authenticator: bearerAuth });
  const ok = await subscribe(rig, { topics: ["fulfil:order:1", "fulfil:secret:1", "fulfil:order:1"] }, { authorization: "Bearer acme" });
  assert.equal(ok.status, 200);
  const body = (await ok.json()) as { streamToken: string; expiresAt: string; granted: string[]; denied: { topic: string; code: string }[] };
  assert.deepEqual(body.granted, ["fulfil:order:1"]);
  assert.deepEqual(body.denied, [{ topic: "fulfil:secret:1", code: "TOPIC_FORBIDDEN" }]);
  assert.equal(body.expiresAt, "2026-11-08T13:00:00Z");
  const bad = [
    { topics: [] },
    { topics: ["nope"] },
    { topics: "x" },
    { topics: ["fulfil:order:1"], client: "a b" },
    { topics: ["fulfil:order:1"], tickets: ["x.y"] },
  ];
  for (const b of bad) {
    const r = await subscribe(rig, b, { authorization: "Bearer acme" });
    assert.equal(r.status, 400, JSON.stringify(b));
    assert.equal(((await r.json()) as { error: string }).error, "VALIDATION");
  }
  const none = await subscribe(rig, { topics: ["fulfil:order:1"] });
  assert.equal(none.status, 401);
  const forbidden = await subscribe(rig, { topics: ["fulfil:order:1"], client: "globex" }, { authorization: "Bearer acme" });
  assert.equal(forbidden.status, 403);
  assert.equal(((await forbidden.json()) as { error: string }).error, "CLIENT_FORBIDDEN");
  const noTopics = await subscribe(rig, { topics: ["fulfil:secret:1"] }, { authorization: "Bearer acme" });
  assert.equal(noTopics.status, 403);
  assert.equal(((await noTopics.json()) as { error: string }).error, "NO_TOPICS");
  const keys = await rig.req("/push/keys");
  assert.equal(keys.headers.get("cache-control"), "public, max-age=300");
  assert.equal(((await keys.json()) as { keys: { kid: string }[] }).keys[0]?.kid, "test-2026-a");
  const stream = await rig.req(`/push/stream?st=nope`);
  assert.equal(stream.status, 401);
  assert.equal(((await stream.json()) as { error: string }).error, "STREAM_TOKEN_INVALID");
  await rig.stop();
});

test("stream response headers", async () => {
  const rig = await makeRig({ rules: RULES, authenticator: bearerAuth });
  const res = await openStream(rig, ["fulfil:order:1"]);
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  assert.equal(res.headers.get("cache-control"), "no-cache");
  assert.equal(res.headers.get("x-accel-buffering"), "no");
  await res.body?.cancel();
  await rig.stop();
});
