import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { test } from "node:test";
import { FakeClock, readConformanceJson } from "@seroni/testing";
import {
  checkTopic,
  checkType,
  encodeDataText,
  parsePattern,
  publicPushRule,
  pushOf,
  pushRule,
  ruleAllows,
  type Rule,
} from "../src/index.ts";
import { ctxOf, makePushes } from "./helpers.ts";

// The vectors a service runs (push contract section 18, item 9, and 6.4a): topics.json's topic, type,
// data, rule-declaration and rule cases (the checked mint evaluates the rules), the JWKS case of
// tickets.json, and mint.json. The rest are the host's.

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
  for (const reserved of ["reset", "auth-expired", "subscribed", "fw.end"]) {
    assert.equal(pushOf("fulfil:order:1", reserved, {}).ok, false, `the stream's own event ${reserved} is never a push`);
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

test("rule declarations: every pattern vector", () => {
  for (const p of topics.patterns) {
    const r = declare(p);
    assert.equal(typeof r === "string", p.refused, p.pattern);
  }
  assert.equal(typeof parsePattern("fulfil:order:{Id}"), "string");
});

test("rules: every vector, through the function the checked mint uses", () => {
  assert.ok(topics.rules.length > 0);
  for (const v of topics.rules) {
    const rule = declare(v.rule);
    assert.equal(typeof rule === "string", false, v.rule.pattern);
    const ctx = v.context === null ? undefined : ctxOf(v.context.client, v.context.principal, v.context.permissions);
    assert.equal(ruleAllows(rule as Rule, ctx, v.topic), v.allowed, `${v.rule.pattern} ${v.topic}`);
  }
});

interface Key {
  kid: string;
  seed: string;
}
interface TicketsVec {
  keys: { current: Key; previous: Key };
  jwks: unknown;
}
const tv = readConformanceJson<TicketsVec>("push/tickets.json");

test("tickets.json JWKS: push.ticket.key with two keys gives the JWKS, current first, to the gateway", async () => {
  const k = tv.keys;
  const { pushes } = await makePushes({
    env: { PUSH_TICKET_KEY: `${k.current.kid}:${k.current.seed},${k.previous.kid}:${k.previous.seed}` },
  });
  assert.deepEqual(JSON.parse(pushes.jwks()), tv.jwks);
  assert.deepEqual(pushes.gatewaySync().keys, tv.jwks);
});

interface MintVec {
  application: string;
  now: number;
  keys: { current: Key };
  cases: {
    name: string;
    client: string;
    principal: string | null;
    topics: string[] | { generate: string };
    proofKey: string | null;
    streamExpiry: number | null;
    expect: { refused: true } | { token: string; header: string; payload: string };
  }[];
}

function topicsOf(t: string[] | { generate: string }): string[] {
  if (Array.isArray(t)) return t;
  assert.equal(t.generate, "fulfil:order:o<i> for i in 0..100");
  return Array.from({ length: 101 }, (_, i) => `fulfil:order:o${i}`);
}

test("mint.json: every ticket byte for byte, and no ticket for a refused case", async () => {
  const mv = readConformanceJson<MintVec>("push/mint.json");
  const { pushes } = await makePushes({
    application: mv.application,
    clock: new FakeClock(mv.now * 1000),
    env: { PUSH_TICKET_KEY: `${mv.keys.current.kid}:${mv.keys.current.seed}` },
  });
  for (const c of mv.cases) {
    const minted = pushes.ticket(ctxOf(c.client, c.principal), topicsOf(c.topics), {
      ...(c.proofKey !== null ? { proofKey: c.proofKey } : {}),
      ...(c.streamExpiry !== null ? { streamExpiryMs: c.streamExpiry * 1000 } : {}),
    });
    if ("refused" in c.expect) {
      assert.equal(minted.ok, false, c.name);
      continue;
    }
    assert.ok(minted.ok, `${c.name}: ${JSON.stringify(minted)}`);
    const [header, payload] = minted.value.split(".");
    assert.equal(Buffer.from(header ?? "", "base64url").toString("utf8"), c.expect.header, `${c.name}: header`);
    assert.equal(Buffer.from(payload ?? "", "base64url").toString("utf8"), c.expect.payload, `${c.name}: payload`);
    assert.equal(minted.value, c.expect.token, `${c.name}: token`);
  }
});
