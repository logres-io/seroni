import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { describe, it } from "node:test";
import { err, ok, serviceError, type Context } from "@seroni/core";
import { TestClient, compileApp, type ContextResolver } from "@seroni/http";
import { MAX_TICKET_BODY, MAX_TICKET_TOPICS, TICKET_AUDIENCE, TicketRefusalReason, type Pushes } from "../src/index.ts";
import { RULES, ctxOf, makePushes, must } from "./helpers.ts";

// Push contract 6.4a: the checked mint and its route, POST {prefix}/push/ticket. The rules cases of
// topics.json run against the same function in vectors.test.ts.

/** A caller is `x-principal` (and `x-permissions`, comma-separated) of client acme; no header, no Context. */
const resolver: ContextResolver = {
  resolve: async (req) => {
    const principal = req.headers.get("x-principal");
    if (principal === null) return err(serviceError(401, "UNAUTHENTICATED", "authentication required"));
    const perms = (req.headers.get("x-permissions") ?? "").split(",").filter((p) => p !== "");
    return ok(ctxOf("acme", principal, perms));
  },
};

const ORDER_VIEWER = { "x-principal": "usr_1", "x-permissions": "fulfil:order:view" };

async function served(prefix?: string): Promise<{ client: TestClient; pushes: Pushes; logs: Awaited<ReturnType<typeof makePushes>>["logs"] }> {
  const { pushes, logs } = await makePushes({ rules: RULES });
  const app = compileApp({ routes: pushes.routes(prefix === undefined ? {} : { prefix }), resolver });
  if (!app.ok) throw new Error(JSON.stringify(app.error));
  return { client: new TestClient(app.value.handler), pushes, logs };
}

function claimsOf(ticket: string): Record<string, unknown> {
  const [, payload] = ticket.split(".");
  return JSON.parse(Buffer.from(payload ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
}

async function post(client: TestClient, body: unknown, headers: Record<string, string> = ORDER_VIEWER): Promise<Response> {
  return typeof body === "string"
    ? client.send({ method: "POST", path: "/api/push/ticket", headers: { ...headers, "content-type": "application/json" }, body })
    : client.send({ method: "POST", path: "/api/push/ticket", headers, json: body });
}

describe("the ticket route", () => {
  it("mints a ticket with the right claims for topics the rules allow, never to be stored", async () => {
    const { client } = await served();
    const res = await post(client, { topics: ["fulfil:order:42", "fulfil:user:usr_1"] });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = (await res.json()) as { ticket: string };
    assert.deepEqual(Object.keys(body), ["ticket"]);
    const c = claimsOf(body.ticket);
    assert.equal(c["iss"], "fulfil");
    assert.equal(c["aud"], TICKET_AUDIENCE);
    assert.equal(c["client"], "acme");
    assert.equal(c["sub"], "usr_1");
    assert.deepEqual(c["topics"], ["fulfil:order:42", "fulfil:user:usr_1"]);
    assert.equal((c["exp"] as number) - (c["iat"] as number), 120);
  });

  it("answers 401 without a Context, and signs nothing", async () => {
    const { client, logs } = await served();
    const res = await post(client, { topics: ["fulfil:order:42"] }, {});
    assert.equal(res.status, 401);
    assert.equal(JSON.stringify(await res.json()).includes("ticket\":"), false);
    assert.equal(logs.records.length, 0);
  });

  it("refuses the whole request when one topic among allowed ones is not allowed, naming no topic", async () => {
    const { client, logs } = await served();
    // fulfil:news needs fulfil:news:view; fulfil:user:usr_2 is another principal's
    for (const refused of ["fulfil:news", "fulfil:user:usr_2"]) {
      const res = await post(client, { topics: ["fulfil:order:42", refused, "fulfil:user:usr_1"] });
      assert.equal(res.status, 403, refused);
      const text = await res.text();
      assert.equal(JSON.parse(text).error, "TOPIC_FORBIDDEN");
      for (const t of ["fulfil:order:42", refused, "usr_1", "42"]) assert.equal(text.includes(t), false, `the answer names ${t}`);
    }
    // a refusal is logged with the caller and the count, never a topic's value
    const refusals = logs.records.filter((r) => r.msg === "push: a ticket was refused");
    assert.equal(refusals.length, 2);
    const logged = JSON.stringify(logs.records);
    for (const t of ["fulfil:order", "fulfil:news", "fulfil:user"]) assert.equal(logged.includes(t), false, `the log names ${t}`);
    assert.equal(refusals[0]?.fields?.["topics"], 3);
    assert.equal(refusals[0]?.fields?.["principal"], "usr_1");
    assert.equal(refusals[0]?.fields?.["reason"], "TOPIC_FORBIDDEN");
  });

  it("answers 400 for a topic of another application, a pattern or a placeholder, or a malformed topic", async () => {
    const { client } = await served();
    for (const t of ["globex:order:42", "fulfil:order:{id}", "fulfil:user:{principal}", "fulfil", "fulfil:order:4 2", ""]) {
      const res = await post(client, { topics: ["fulfil:order:42", t] });
      assert.equal(res.status, 400, t);
      assert.equal(((await res.json()) as { error: string }).error, "VALIDATION", t);
    }
  });

  it("answers 400 for no topic and for 101 topics", async () => {
    const { client } = await served();
    assert.equal((await post(client, { topics: [] })).status, 400);
    const many = Array.from({ length: MAX_TICKET_TOPICS + 1 }, (_, n) => `fulfil:order:${n}`);
    assert.equal((await post(client, { topics: many })).status, 400);
    assert.equal((await post(client, { topics: many.slice(0, MAX_TICKET_TOPICS) })).status, 200, "100 is allowed");
  });

  it("answers 400 for a malformed body", async () => {
    const { client } = await served();
    for (const body of ["not json", "{", '{"topics":"fulfil:order:42"}', "{}", '{"topics":[42]}', "[]"]) {
      const res = await post(client, body);
      assert.equal(res.status, 400, body);
      assert.equal(((await res.json()) as { error: string }).error, "VALIDATION", body);
    }
  });

  it("answers 413 for a body over 64 KiB, and takes one just under it", async () => {
    const { client } = await served();
    const over = await post(client, `{"topics":["fulfil:${"a".repeat(MAX_TICKET_BODY)}"]}`);
    assert.equal(over.status, 413);
    // a body at the limit is read (and refused for its topic, not its size)
    const under = await post(client, `{"topics":["fulfil:order:${"a".repeat(MAX_TICKET_BODY - 40)}"]}`);
    assert.notEqual(under.status, 413);
  });

  it("is mounted under the service's API prefix", async () => {
    const { pushes } = await makePushes({ rules: RULES });
    assert.deepEqual(
      pushes.routes().map((r) => `${r.method} ${r.path}`),
      ["POST /api/push/ticket"],
    );
    assert.deepEqual(
      pushes.routes({ prefix: "/v2/api" }).map((r) => `${r.method} ${r.path}`),
      ["POST /v2/api/push/ticket"],
    );
  });
});

describe("the checked mint", () => {
  const viewer: Context = ctxOf("acme", "usr_1", ["fulfil:order:view"]);

  it("signs what the plain mint signs for the same topics", async () => {
    const { pushes } = await makePushes({ rules: RULES });
    assert.equal(must(pushes.checkedTicket(viewer, ["fulfil:order:42"])), must(pushes.ticket(viewer, ["fulfil:order:42"])));
  });

  it("refuses with a typed reason: no rule, a missing permission, too few or too many topics, a pattern", async () => {
    const { pushes } = await makePushes({ rules: RULES });
    const reason = (ctx: Context, topics: readonly string[]): string | undefined => {
      const r = pushes.checkedTicket(ctx, topics);
      return r.ok ? undefined : r.error.reason;
    };
    assert.equal(reason(ctxOf("acme", "usr_1"), ["fulfil:order:42"]), TicketRefusalReason.TOPIC_FORBIDDEN);
    assert.equal(reason(viewer, ["fulfil:unruled:1"]), TicketRefusalReason.TOPIC_FORBIDDEN);
    assert.equal(reason(viewer, []), TicketRefusalReason.INVALID_TOPIC);
    assert.equal(reason(viewer, Array.from({ length: 101 }, (_, n) => `fulfil:order:${n}`)), TicketRefusalReason.INVALID_TOPIC);
    assert.equal(reason(viewer, ["fulfil:order:{id}"]), TicketRefusalReason.INVALID_TOPIC);
    assert.equal(reason(viewer, ["globex:order:1"]), TicketRefusalReason.INVALID_TOPIC);
    // no declared rule at all: nothing is allowed
    const { pushes: bare } = await makePushes();
    const r = bare.checkedTicket(viewer, ["fulfil:order:42"]);
    assert.equal(r.ok ? undefined : r.error.reason, TicketRefusalReason.TOPIC_FORBIDDEN);
  });
});
