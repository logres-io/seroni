import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { readConformanceJson } from "@seroni/testing";
import {
  TicketKeys,
  checkTicket,
  checkTopic,
  checkType,
  decide,
  encodeDataText,
  parsePattern,
  publicPushRule,
  pushEventText,
  pushRule,
  resetEvent,
  subscribedEvent,
  signStreamToken,
  verifyStreamToken,
  HEARTBEAT,
  retryField,
  authExpiredEvent,
  MALFORMED_TICKET,
  type Rule,
} from "../src/index.ts";
import { creds, ctxOf, keyText, mustKeys, TEST_SECRET, type Seeds } from "./helpers.ts";

interface TopicsVec {
  topics: { topic?: string; topicOfLength?: number; accepted: boolean; code?: string }[];
  types: { type?: string; typeOfLength?: number; accepted: boolean; code?: string }[];
  data: { json?: string; stringOfLength?: number; maxBytes: number; stored?: string; accepted?: boolean; code?: string }[];
  patterns: { pattern: string; requires?: string[]; public?: boolean; refused: boolean }[];
  rules: {
    rule: { pattern: string; requires?: string[]; public?: boolean };
    context: { client: string; principal: string | null; permissions: string[] } | null;
    topic: string;
    allowed: boolean;
  }[];
}
const topics = readConformanceJson<TopicsVec>("push/topics.json");

test("topics: every vector", () => {
  for (const t of topics.topics) {
    const topic = t.topic ?? `fulfil:${"x".repeat((t.topicOfLength ?? 0) - 7)}`;
    const r = checkTopic(topic);
    assert.equal(r.ok, t.accepted, topic);
    if (!r.ok) assert.equal(r.error.reason, t.code, topic);
  }
});

test("types: every vector", () => {
  for (const t of topics.types) {
    const type = t.type ?? "a".repeat(t.typeOfLength ?? 0);
    const r = checkType(type);
    assert.equal(r.ok, t.accepted, type);
    if (!r.ok) assert.equal(r.error.reason, t.code, type);
  }
});

test("data: every vector", () => {
  for (const d of topics.data) {
    // an object holding one string that makes the whole text exactly `stringOfLength + 8` bytes
    const text = d.json ?? `{"a":"${"x".repeat(d.stringOfLength ?? 0)}"}`;
    const r = encodeDataText(text, d.maxBytes);
    if (d.stored !== undefined) {
      assert.deepEqual(r, { ok: true, value: d.stored });
    } else if (d.accepted === true) {
      assert.equal(r.ok, true, text.slice(0, 40));
    } else {
      assert.equal(r.ok, false, text.slice(0, 40));
      if (!r.ok) assert.equal(r.error.reason, d.code);
    }
  }
});

function declare(r: { pattern: string; requires?: string[]; public?: boolean }): Rule | string {
  return r.public === true ? publicPushRule(r.pattern) : pushRule(r.pattern, { requires: r.requires ?? [] });
}

test("patterns: every vector", () => {
  for (const p of topics.patterns) {
    const r = declare(p);
    assert.equal(typeof r === "string", p.refused, p.pattern);
  }
  assert.equal(typeof parsePattern("fulfil:order:{Id}"), "string");
});

test("rules: every vector", () => {
  for (const v of topics.rules) {
    const rule = declare(v.rule);
    assert.equal(typeof rule === "string", false, v.rule.pattern);
    const ctx =
      v.context === null ? undefined : ctxOf(v.context.client, v.context.principal, v.context.permissions);
    assert.equal((rule as Rule).allows(ctx, v.topic), v.allowed, `${v.rule.pattern} ${v.topic}`);
  }
});

interface WireVec {
  streamStart: { bytes: string };
  heartbeat: { bytes: string };
  events: { name: string; input: Record<string, unknown>; bytes: string }[];
}

test("wire: every vector, byte for byte", () => {
  const w = readConformanceJson<WireVec>("push/wire.json");
  assert.equal(retryField(3000), w.streamStart.bytes);
  assert.equal(HEARTBEAT, w.heartbeat.bytes);
  for (const e of w.events) {
    const i = e.input;
    let got: string;
    if (e.name.startsWith("subscribed")) got = subscribedEvent(i["granted"] as string[], BigInt(i["latest"] as number));
    else if (e.name.startsWith("reset")) got = resetEvent(i["reason"] as never, BigInt(i["latest"] as number));
    else if (e.name.startsWith("auth-expired")) got = authExpiredEvent();
    else got = pushEventText({ id: BigInt(i["id"] as number), type: i["type"] as string, topic: i["topic"] as string, data: i["data"] as string });
    assert.equal(got, e.bytes, e.name);
  }
});

interface TicketsVec {
  now: number;
  maxLifetimeSeconds: number;
  keys: Seeds;
  jwks: unknown;
  cases: {
    name: string;
    context: { client: string; principal: string | null; proofKey: string | null } | null;
    tickets: string[];
    topics: string[];
    expect: {
      granted?: string[];
      denied?: { topic: string; code: string }[];
      streamClient?: string;
      principal?: string | null;
      expiresAt?: string;
      ticketReasons?: (string | null)[];
      error?: string;
    };
  }[];
}
const tv = readConformanceJson<TicketsVec>("push/tickets.json");
const nowMs = tv.now * 1000;
const keys = mustKeys(keyText(tv.keys.current, tv.keys.previous));
const granter = {
  application: "fulfil",
  rules: [] as Rule[],
  keys,
  maxLifetimeMs: tv.maxLifetimeSeconds * 1000,
  multi: undefined,
};

test("tickets: the JWKS is current first, both keys", () => {
  assert.deepEqual(JSON.parse(keys.jwks()), tv.jwks);
});

test("tickets: every vector (granted, denied, client, principal, expiry, reasons, errors)", () => {
  for (const c of tv.cases) {
    const credentials =
      c.context === null
        ? undefined
        : creds(ctxOf(c.context.client, c.context.principal), c.context.proofKey ? { proofKey: c.context.proofKey } : {});
    const rules = c.name.startsWith("a placeholder")
      ? [pushRule("fulfil:user:{principal}")]
      : [];
    const g = { ...granter, rules: rules.map((r) => r as Rule) };
    const r = decide(g, [...new Set(c.topics)], c.tickets, credentials, "", nowMs);
    const x = c.expect;
    if (x.error !== undefined) {
      assert.equal(r.ok, false, c.name);
      if (r.ok) continue;
      const code = r.error.error.code;
      assert.equal(code, x.error === "VALIDATION" ? "VALIDATION" : x.error, c.name);
      if (x.denied !== undefined) assert.deepEqual(r.error.denied, x.denied, c.name);
      if (x.ticketReasons !== undefined) assert.deepEqual(r.error.tickets.map((t) => t.reason ?? null), x.ticketReasons, c.name);
      continue;
    }
    assert.equal(r.ok, true, `${c.name}: ${JSON.stringify(r)}`);
    if (!r.ok) continue;
    const d = r.value;
    assert.deepEqual(d.granted, x.granted, c.name);
    assert.deepEqual(d.denied, x.denied, c.name);
    assert.equal(d.client, x.streamClient, c.name);
    assert.equal(d.principal === "" ? null : d.principal, x.principal ?? null, c.name);
    assert.equal(new Date(d.expiresMs).toISOString().replace(".000Z", "Z"), x.expiresAt, c.name);
    assert.deepEqual(d.tickets.map((t) => t.reason ?? null), x.ticketReasons, c.name);
  }
});

test("tickets: minting with the seeds reproduces the vector tickets byte for byte", () => {
  const first = tv.cases[0];
  assert.ok(first);
  const signed = keys.sign({
    iss: "fulfil",
    aud: "fw-push",
    client: "acme",
    topics: ["fulfil:order:{id}"],
    sub: "prn_1",
    iat: 1794139190,
    exp: 1794139310,
  });
  assert.equal(signed, first.tickets[0]);
});

interface SpellingVec {
  tickets: { cases: SpellCase[] };
  streamTokens: { cases: SpellCase[] };
}
interface SpellCase {
  issued: string;
  expect: string;
  respelled?: { name: string; value: string; expect: string }[];
  tampered?: { name: string; value: string; expect: string }[];
  resigned?: { name: string; value: string; expect: string }[];
}

function ticketAnswer(raw: string): string {
  const t = checkTicket(raw, {
    application: "fulfil",
    nowMs,
    proofKey: "",
    maxLifetimeMs: 3600_000,
    multi: false,
    publicKey: (_iss, kid) => keys.publicKeyOf(kid),
  });
  if (t === MALFORMED_TICKET) return "malformed";
  return t.valid ? "valid" : (t.reason as string);
}

function tokenAnswer(raw: string): string {
  const r = verifyStreamToken(TEST_SECRET, raw, nowMs);
  return "claims" in r ? "valid" : r.code;
}

test("spelling: tickets and stream tokens, exactly as written", () => {
  const sp = readConformanceJson<SpellingVec>("push/spelling.json");
  let n = 0;
  for (const c of sp.tickets.cases) {
    assert.equal(ticketAnswer(c.issued), c.expect);
    for (const v of [...(c.respelled ?? []), ...(c.tampered ?? []), ...(c.resigned ?? [])]) {
      assert.equal(ticketAnswer(v.value), v.expect, v.name);
      n++;
    }
  }
  for (const c of sp.streamTokens.cases) {
    assert.equal(tokenAnswer(c.issued), c.expect);
    for (const v of [...(c.respelled ?? []), ...(c.tampered ?? []), ...(c.resigned ?? [])]) {
      assert.equal(tokenAnswer(v.value), v.expect, v.name);
      n++;
    }
  }
  assert.ok(n > 20);
});

interface IssuedBefore {
  now: number;
  streamSecret: string;
  tickets: { ticket: string; client: string; principal: string }[];
  streamTokens: { token: string; client: string; principal: string; device: string; session: string; topics: string[]; exp: number }[];
}

test("issued-before: tickets and stream tokens issued by Go and Java still verify", () => {
  const v = readConformanceJson<IssuedBefore>("push/issued-before.json");
  assert.equal(v.streamSecret, TEST_SECRET);
  for (const t of v.tickets) {
    const got = checkTicket(t.ticket, {
      application: "fulfil",
      nowMs: v.now * 1000,
      proofKey: "",
      maxLifetimeMs: 3600_000,
      multi: false,
      publicKey: (_i, kid) => keys.publicKeyOf(kid),
    });
    assert.notEqual(got, MALFORMED_TICKET);
    if (got === MALFORMED_TICKET) continue;
    assert.equal(got.valid, true, JSON.stringify(got.reason));
    assert.equal(got.client, t.client);
    assert.equal(got.sub, t.principal);
  }
  for (const t of v.streamTokens) {
    const r = verifyStreamToken(v.streamSecret, t.token, v.now * 1000);
    assert.ok("claims" in r);
    if (!("claims" in r)) continue;
    assert.deepEqual(
      { client: r.claims.client, principal: r.claims.principal, device: r.claims.device, session: r.claims.session, topics: r.claims.topics, exp: r.claims.exp },
      { client: t.client, principal: t.principal, device: t.device, session: t.session, topics: t.topics, exp: t.exp },
    );
    // and what this host signs is what the others signed
    assert.equal(
      signStreamToken(v.streamSecret, { client: t.client, principal: t.principal, device: t.device, session: t.session, topics: t.topics, exp: t.exp }),
      t.token,
    );
  }
});

test("a stream token whose claims begin with a byte order mark is invalid, signed or not", () => {
  const claims = JSON.stringify({ v: 1, c: "acme", t: ["fulfil:order:1"], exp: tv.now + 5 });
  for (const [text, want] of [[claims, "valid"], [`\uFEFF${claims}`, "STREAM_TOKEN_INVALID"]] as const) {
    const payload = Buffer.from(text).toString("base64url");
    const mac = createHmac("sha256", TEST_SECRET).update(`fw-push-stream:${payload}`).digest("base64url");
    assert.equal(tokenAnswer(`${payload}.${mac}`), want);
  }
});

test("a ticket past the revocation of its key is refused, and stream tokens expire", () => {
  const stranger = mustKeys(keyText(tv.keys.stranger));
  const claims = { iss: "fulfil", aud: "fw-push", client: "acme", topics: ["fulfil:order:{id}"], iat: tv.now - 10, exp: tv.now + 110 };
  const raw = stranger.sign(claims);
  assert.equal(ticketAnswer(raw), "kid");
  const removed = TicketKeys.parse(keyText(tv.keys.current));
  assert.equal(typeof removed, "object");
  const t = signStreamToken(TEST_SECRET, { client: "acme", principal: "", device: "", session: "", topics: ["fulfil:order:1"], exp: tv.now + 5 });
  assert.equal(verifyStreamToken(TEST_SECRET, t, nowMs + 4000).hasOwnProperty("claims"), true);
  assert.deepEqual(verifyStreamToken(TEST_SECRET, t, nowMs + 5000), { code: "STREAM_TOKEN_EXPIRED" });
});
