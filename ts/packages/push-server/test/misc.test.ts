import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { conformancePath } from "@seroni/testing";
import {
  PUSH_V0001_SQL,
  PUSH_V0002_SQL,
  pushOf,
  pushRule,
  publicPushRule,
  TicketKeys,
  pushPartitionTable,
  type MultiApplication,
} from "../src/index.ts";
import {
  FrameReader,
  RULES,
  TICKET_KEY,
  bearerAuth,
  ctxOf,
  eventOf,
  idOf,
  makeRig,
  mustRule,
  must,
  openStream,
  subscribe,
} from "./helpers.ts";

test("the migrations are byte-identical to the Go files", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../go/push/migrations");
  void conformancePath;
  assert.equal(PUSH_V0001_SQL, readFileSync(path.join(root, "V0001__create_push_tables.sql"), "utf8"));
  assert.equal(PUSH_V0002_SQL, readFileSync(path.join(root, "V0002__partition_push_log.sql"), "utf8"));
});

test("the partition table declaration of the log", () => {
  const t = pushPartitionTable();
  assert.equal(t.name, "fw_push_log");
  assert.equal(t.interval, "day");
  assert.equal(t.ahead, 3);
});

test("ticket flow over HTTP: a minted ticket opens a stream without credentials; expired, other-topic and removed-key tickets grant nothing", async () => {
  const rig = await makeRig({ rules: RULES, authenticator: bearerAuth });
  const ticket = must(rig.pushes.ticket(ctxOf("acme", "prn_1"), ["fulfil:order:{id}"]));
  const ok = await subscribe(rig, { topics: ["fulfil:order:7"], tickets: [ticket] });
  assert.equal(ok.status, 200);
  const body = (await ok.json()) as { streamToken: string; granted: string[] };
  assert.deepEqual(body.granted, ["fulfil:order:7"]);
  const stream = await rig.req(`/push/stream?st=${body.streamToken}`);
  assert.equal(stream.status, 200);
  const fr = new FrameReader(stream);
  await fr.take(2);
  // a ticket never opens a topic of another shape
  const other = await subscribe(rig, { topics: ["fulfil:news"], tickets: [ticket] });
  assert.equal(other.status, 403);
  assert.equal(((await other.json()) as { error: string }).error, "NO_TOPICS");
  // expired after 2 minutes
  rig.clock.advanceMs(121_000);
  const late = await subscribe(rig, { topics: ["fulfil:order:7"], tickets: [ticket] });
  assert.equal(late.status, 401);
  // a ticket minted by a key this host no longer holds
  const stranger = TicketKeys.parse("test-other:akpj827cS1gLGxwkstCQeVk6M-4kmfcyq47WcTCGpr0") as TicketKeys;
  const now = Math.floor(rig.clock.now() / 1000);
  const forged = stranger.sign({ iss: "fulfil", aud: "fw-push", client: "acme", topics: ["fulfil:dock:{id}"], iat: now, exp: now + 60 });
  const removed = await subscribe(rig, { topics: ["fulfil:dock:7"], tickets: [forged] }, { authorization: "Bearer acme" });
  assert.equal(removed.status, 403);
  // minting is for this application's topics only, and needs at most 100 patterns
  assert.equal(rig.pushes.ticket(ctxOf("acme", null), ["orders:order:{id}"]).ok, false);
  assert.equal(rig.pushes.ticket(ctxOf("acme", null), []).ok, false);
  await fr.cancel();
  await rig.stop();
});

test("the ring is bounded: a cursor older than push.recent is replayed from the log", async () => {
  const rig = await makeRig({ rules: RULES, authenticator: bearerAuth, env: { PUSH_RECENT: "16" } });
  const cx = ctxOf("acme", null);
  for (let i = 1; i <= 40; i++) rig.pushes.publishMemory(cx, must(pushOf("fulfil:order:1", "order.updated", { v: i })));
  await rig.pushes.catchUp();
  const fr = new FrameReader(await openStream(rig, ["fulfil:order:1"], { "Last-Event-ID": "30" }));
  await fr.take(2);
  assert.deepEqual((await fr.take(10)).map(idOf), ["31", "32", "33", "34", "35", "36", "37", "38", "39", "40"]);
  const old = new FrameReader(await openStream(rig, ["fulfil:order:1"], { "Last-Event-ID": "5" }));
  await old.take(2);
  assert.equal((await old.take(1)).map(idOf)[0], "6"); // the memory driver keeps the whole log: no reset
  await fr.cancel();
  await old.cancel();
  await rig.stop();
});

test("watch: onOpen runs once before the first entry; same isolation, limits, revocation and drain as the stream", async () => {
  const rig = await makeRig({ rules: RULES, env: { PUSH_MAX_STREAMS: "2" } });
  const order: string[] = [];
  const got: string[] = [];
  let opened: () => void = () => {};
  const open = new Promise<void>((r) => {
    opened = r;
  });
  const stop = new AbortController();
  const run = rig.pushes.watch(
    ctxOf("acme", "prn_1"),
    ["fulfil:order:1"],
    (e) => {
      order.push("entry");
      got.push(`${e.id}:${e.data}`);
    },
    { onOpen: () => { order.push("open"); opened(); }, signal: stop.signal },
  );
  await open;
  rig.pushes.publishMemory(ctxOf("acme", null), must(pushOf("fulfil:order:1", "order.updated", { v: 1 })));
  rig.pushes.publishMemory(ctxOf("globex", null), must(pushOf("fulfil:order:1", "order.updated", { v: 2 })));
  rig.pushes.publishMemory(ctxOf("_platform", null), must(pushOf("fulfil:order:1", "order.updated", { v: 3 })));
  rig.pushes.publishMemory(ctxOf("acme", null), must(pushOf("fulfil:order:2", "order.updated", { v: 4 })));
  await rig.pushes.catchUp();
  stop.abort();
  const res = await run;
  assert.equal(res.ok, true);
  assert.deepEqual(order, ["open", "entry", "entry"]);
  assert.deepEqual(got, ['1:{"v":1}', '3:{"v":3}']);
  assert.equal(rig.pushes.openStreams, 0);

  // a watch that cannot open never calls onOpen
  let called = 0;
  const bad = await rig.pushes.watch(ctxOf("acme", null), ["nope"], () => {}, { onOpen: () => { called++; } });
  assert.equal(!bad.ok && bad.error.kind, "invalid");
  assert.equal(called, 0);
  const a = rig.pushes.watch(ctxOf("acme", null), ["fulfil:order:1"], () => {});
  const b = rig.pushes.watch(ctxOf("acme", null), ["fulfil:order:1"], () => {});
  const c = await rig.pushes.watch(ctxOf("acme", null), ["fulfil:order:1"], () => {}, { onOpen: () => { called++; } });
  assert.deepEqual(!c.ok && c.error, { kind: "limit" });
  assert.equal(called, 0);
  rig.pushes.drain();
  assert.equal((await a).ok && (await b).ok, true);
  const d = await rig.pushes.watch(ctxOf("acme", null), ["fulfil:order:1"], () => {});
  assert.deepEqual(!d.ok && d.error, { kind: "draining" });
  await rig.stop();
});

test("multi-application hosting: rules and keys per application, per-application limits, a stranger's rules are ignored", async () => {
  const rulesOf: Record<string, ReturnType<typeof mustRule>[]> = {
    fulfil: [mustRule(publicPushRule("fulfil:board"))],
    orders: [mustRule(publicPushRule("orders:board")), mustRule(publicPushRule("fulfil:sneaky"))],
  };
  const fulfilKeys = TicketKeys.parse(TICKET_KEY);
  assert.equal(typeof fulfilKeys, "object");
  const multi: MultiApplication = {
    rules: (app) => rulesOf[app] ?? [],
    publicKey: (iss, kid) => (iss === "fulfil" ? (fulfilKeys as TicketKeys).publicKeyOf(kid) : undefined),
  };
  const rig = await makeRig({
    multi,
    authenticator: bearerAuth,
    appLimits: (app) => (app === "orders" ? { maxStreams: 1 } : {}),
  });
  const sub = async (topics: string[]): Promise<Response> =>
    subscribe(rig, { topics, client: "acme" }, { authorization: "Bearer acme" });
  const r = await sub(["fulfil:board", "orders:board", "fulfil:sneaky", "ghost:board"]);
  assert.equal(r.status, 200);
  const body = (await r.json()) as { granted: string[]; denied: { topic: string; code: string }[] };
  assert.deepEqual(body.granted, ["fulfil:board", "orders:board"]);
  assert.deepEqual(body.denied.map((d) => d.topic), ["fulfil:sneaky", "ghost:board"]);
  const s1 = await openStream(rig, ["orders:board"]);
  assert.equal(s1.status, 200);
  const limited = await sub(["orders:board"]);
  assert.equal(limited.status, 429);
  const lb = (await limited.json()) as { error: string; details: { scope: string; application: string } };
  assert.equal(lb.error, "PUSH_LIMIT");
  assert.deepEqual(lb.details, { scope: "application", application: "orders" });
  // another application is not affected by orders' limit
  const f = await sub(["fulfil:board"]);
  assert.equal(f.status, 200);
  await s1.body?.cancel();
  await rig.stop();
});

test("health push:log is up, and a rule set is data a gateway can read", async () => {
  const rig = await makeRig({ rules: RULES });
  const h = await rig.boot.health.check();
  assert.equal(h.checks["push:log"]?.status, "UP");
  assert.equal(h.checks["push:log"]?.informational, true);
  assert.equal(typeof pushRule("fulfil:order:{id}"), "string");
  await rig.stop();
});

test("events other than pushes are never sent on a stream: the reserved types cannot be published", async () => {
  const rig = await makeRig({ rules: RULES, authenticator: bearerAuth });
  for (const t of ["reset", "auth-expired", "subscribed", "fw.end"]) {
    assert.equal(pushOf("fulfil:order:1", t, {}).ok, false, t);
  }
  const fr = new FrameReader(await openStream(rig, ["fulfil:order:1"]));
  const [, sub] = await fr.take(2);
  assert.equal(eventOf(sub as string), "subscribed");
  await fr.cancel();
  await rig.stop();
});
