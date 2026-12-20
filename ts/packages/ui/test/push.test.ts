import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { test } from "node:test";
import { route } from "@seroni/http";
import { h, render } from "@seroni/views";
import { MAX_PUSH_TOPICS } from "@seroni/kit";
import { TICKET_AUDIENCE } from "@seroni/push-server";
import { PushListeners, PUSH_SCRIPT, type Ui } from "../src/index.ts";
import { built, makePushes, pagePolicyOf, serve } from "./helpers.ts";

const GATEWAY = "https://platform.example.com/api";
const ANN = { "x-principal": "prn_ann", "x-permissions": "orders:board:read" };
const BOB = { "x-principal": "prn_bob" };

async function rig(gateway: string): Promise<{ ui: Ui; live: PushListeners; client: ReturnType<typeof serve> }> {
  const { ui } = built("test", { pushGateway: gateway });
  const pushes = await makePushes();
  const live = PushListeners.create(ui, pushes);
  if (!live.ok) throw new Error(live.error);
  const page = route({
    method: "GET",
    path: "/board",
    module: "pages",
    auth: { context: true },
    // a page that asks for itself again when the client's board changes
    handler: (req, c) => ui.views.page(req, "Board", live.value.listener("board-live", "/board", `orders:client:${c.ctx.client}:board`), { ctx: c.ctx }),
  });
  return { ui, live: live.value, client: serve([...ui.routes(), ...live.value.routes(), page]) };
}

/** Asks the ticket route as the element does: a JSON body. */
function ticket(client: ReturnType<typeof serve>, headers: Record<string, string>, topics: unknown, path = "/ui/push/ticket"): Promise<Response> {
  return client.send({ method: "POST", path, headers, json: { topics } });
}

function claimsOf(ticketText: string): Record<string, unknown> {
  const parts = ticketText.split(".");
  assert.equal(parts.length, 3, "a compact JWS");
  return JSON.parse(Buffer.from(parts[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
}

// Contract section 21 rule 4: a signed-in reader gets a ticket for the topics the declared rules allow her, minted
// for her client and principal.
test("the ticket route mints for the topics the rules allow", async () => {
  const { client, live } = await rig(GATEWAY);
  const topics = ["orders:user:prn_ann", "orders:client:acme:board", "orders:announcements"];
  const res = await ticket(client, ANN, topics);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.ok((res.headers.get("content-type") ?? "").startsWith("application/json"));
  const c = claimsOf(((await res.json()) as { ticket: string }).ticket);
  assert.equal(c["iss"], "orders");
  assert.equal(c["aud"], TICKET_AUDIENCE);
  assert.equal(c["client"], "acme");
  assert.equal(c["sub"], "prn_ann");
  assert.deepEqual(c["topics"], topics);
  assert.equal((c["exp"] as number) - (c["iat"] as number), 120);
  // bob holds no permission: his own topic and the public one, nothing else
  const bob = await ticket(client, BOB, ["orders:user:prn_bob", "orders:announcements"]);
  assert.equal(bob.status, 200);
  assert.equal(claimsOf(((await bob.json()) as { ticket: string }).ticket)["sub"], "prn_bob");
  // the route is fixed and is a POST
  assert.equal((await client.send({ method: "GET", path: "/ui/push/ticket", headers: ANN })).status, 405);
  assert.equal(live.ticketPath(), "/ui/push/ticket");
});

test("the ticket route refuses without a Context", async () => {
  const { client } = await rig(GATEWAY);
  const res = await ticket(client, {}, ["orders:announcements"]);
  assert.equal(res.status, 401);
  assert.ok(!(await res.text()).includes("ticket"));
});

// One topic no rule allows refuses the whole request: nothing is minted, and the refusal never repeats a topic.
test("the ticket route refuses a topic the rules do not allow", async () => {
  const { client } = await rig(GATEWAY);
  const cases: Record<string, [Record<string, string>, string[]]> = {
    "another principal's topic": [ANN, ["orders:user:prn_bob"]],
    "a permission she lacks": [BOB, ["orders:client:acme:board"]],
    "another client's topic": [ANN, ["orders:client:globex:board"]],
    "a topic no rule names": [ANN, ["orders:order:ord_1"]],
    "a rule's shape, longer": [ANN, ["orders:user:prn_ann:extra"]],
    "one allowed and one forbidden": [ANN, ["orders:user:prn_ann", "orders:user:prn_bob"]],
    "forbidden among the public": [BOB, ["orders:announcements", "orders:client:acme:board"]],
  };
  for (const [name, [headers, topics]] of Object.entries(cases)) {
    const res = await ticket(client, headers, topics);
    const body = await res.text();
    assert.equal(res.status, 403, name);
    assert.ok(body.includes('"TOPIC_FORBIDDEN"') && !body.includes('"ticket"'), `${name}: ${body}`);
    for (const topic of topics) assert.ok(!body.includes(topic), `${name}: the refusal names ${topic}`);
  }
});

test("the ticket route refuses what is not a topic of this application", async () => {
  const { client } = await rig(GATEWAY);
  const cases: Record<string, string[]> = {
    "no topics": [],
    "too many": Array.from({ length: MAX_PUSH_TOPICS + 1 }, () => "orders:announcements"),
    "a pattern": ["orders:user:{principal}"],
    "a wildcard": ["orders:*"],
    "another application": ["billing:user:prn_ann"],
    "the application alone": ["orders"],
    "an empty segment": ["orders::board"],
    "a space": ["orders:user:prn ann"],
    empty: [""],
    "a prefix of the app code": ["orders-eu:announcements"],
  };
  for (const [name, topics] of Object.entries(cases)) {
    const res = await ticket(client, ANN, topics);
    const body = await res.text();
    assert.equal(res.status, 400, `${name}: ${body}`);
    assert.ok(body.includes('"VALIDATION"'), name);
  }
  const bodies: Record<string, string> = {
    "not JSON": "topics=orders:announcements",
    "topics not a list": '{"topics":"orders:announcements"}',
    "an unknown member": '{"topics":["orders:announcements"],"ttl":86400}',
    "no topics member": "{}",
    "an empty body": "",
  };
  for (const [name, body] of Object.entries(bodies)) {
    const res = await client.send({ method: "POST", path: "/ui/push/ticket", headers: { ...ANN, "content-type": "application/json" }, body });
    assert.equal(res.status, 400, `${name}: ${await res.text()}`);
  }
});

// Contract section 21 rules 5 and 6: with a gateway the page policy lets scripts reach its origin, every document
// loads the element's script, and a listener carries the gateway and the ticket route.
test("a gateway widens connect-src, loads the script and renders the listener", async () => {
  const { client, ui, live } = await rig(GATEWAY);
  const res = await client.send({ method: "GET", path: "/board", headers: ANN });
  const body = await res.text();
  assert.equal(res.status, 200);
  const csp = res.headers.get("content-security-policy") ?? "";
  assert.equal(csp, pagePolicyOf({ connectSources: ["https://platform.example.com"] }));
  assert.ok(csp.includes("; connect-src 'self' https://platform.example.com; frame-ancestors 'none';"));
  assert.ok(body.includes(`<script type="module" src="${ui.assets.url(PUSH_SCRIPT)}"></script>`));
  const element = '<fc-push id="board-live" hidden data-gateway="https://platform.example.com/api" data-topics="orders:client:acme:board" data-ticket-url="/ui/push/ticket" data-event="fc-push"';
  assert.ok(body.includes(element), body);
  assert.ok(body.includes('data-refresh-url="/board"') && body.includes('data-on:fc-push="@get(el.dataset.refreshUrl)"'));
  // what the element's event fetches: the page again, as one patch of the page fragment, and the answer ends
  const patch = await client.send({ method: "GET", path: "/board", headers: { ...ANN, "datastar-request": "true" } });
  const text = await patch.text();
  assert.equal(patch.status, 200);
  assert.ok((patch.headers.get("content-type") ?? "").startsWith("text/event-stream"));
  assert.equal(text.split("event: datastar-patch-elements").length - 1, 1);
  assert.ok(text.includes(element));
  assert.ok(live.enabled());
  assert.equal(ui.pushGateway, GATEWAY);
  const p = live.props("x", "", "orders:announcements");
  assert.ok(p !== undefined && p.gateway === GATEWAY && p.ticketUrl === "/ui/push/ticket" && p.refresh === "");
});

// Contract section 21 rules 5 and 6: in local and test the platform may be on the developer's own machine.
test("a loopback gateway is listened to in test", async () => {
  const gateway = "http://localhost:8080/api";
  const { client, ui, live } = await rig(gateway);
  const res = await client.send({ method: "GET", path: "/board", headers: ANN });
  const body = await res.text();
  const csp = res.headers.get("content-security-policy") ?? "";
  assert.equal(csp, pagePolicyOf({ connectSources: ["http://localhost:8080"], loopbackConnectSources: true }));
  assert.ok(csp.includes("; connect-src 'self' http://localhost:8080; frame-ancestors 'none';"));
  assert.ok(body.includes('<fc-push id="board-live" hidden data-gateway="http://localhost:8080/api" data-topics="orders:client:acme:board" data-ticket-url="/ui/push/ticket" data-event="fc-push"'));
  assert.ok(body.includes(`src="${ui.assets.url(PUSH_SCRIPT)}"`));
  const p = live.props("x", "", "orders:announcements");
  assert.ok(p !== undefined && p.gateway === gateway && p.allowLoopback === true);
  assert.equal((await ticket(client, ANN, ["orders:client:acme:board"])).status, 200);
  // an https gateway's listeners do not carry the choice
  assert.equal((await rig(GATEWAY)).live.props("x", "", "orders:announcements")?.allowLoopback, false);
});

// Without a gateway nothing changes: the policy, the scripts, and a listener renders nothing. The ticket route is
// still there (it is the service's, whatever the pages do).
test("without a gateway nothing changes", async () => {
  const { client, live, ui } = await rig("");
  const res = await client.send({ method: "GET", path: "/board", headers: ANN });
  const body = await res.text();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-security-policy"), pagePolicyOf({}));
  assert.ok(!body.includes("fc-push"), body);
  assert.ok(!live.enabled() && ui.pushGateway === "");
  assert.equal(live.props("x", "/board", "orders:announcements"), undefined);
  assert.equal(live.gatewayMode(), undefined);
  assert.equal((await ticket(client, ANN, ["orders:announcements"])).status, 200);
});

test("PushListeners.create needs both modules and a literal prefix", async () => {
  const { ui } = built("test", { pushGateway: GATEWAY });
  const pushes = await makePushes();
  assert.ok(!PushListeners.create(ui, undefined).ok);
  assert.ok(!PushListeners.create(undefined, pushes).ok);
  for (const bad of ["ui", "/ui/", "/ui/{id}", "/a b", "//ui"]) {
    const r = PushListeners.create(ui, pushes, { prefix: bad });
    assert.ok(!r.ok && r.error.includes("literal path segments"), bad);
  }
  const other = PushListeners.create(ui, pushes, { prefix: "/app/ui" });
  assert.ok(other.ok);
  if (other.ok) {
    const p = other.value.props("x", "/app", "orders:announcements");
    assert.equal(other.value.ticketPath(), "/app/ui/push/ticket");
    assert.equal(p?.ticketUrl, "/app/ui/push/ticket");
    assert.deepEqual(other.value.gatewayMode(), { gateway: GATEWAY, ticketPath: "/app/ui/push/ticket", loopback: false });
    // the route answers where the path says
    const client = serve(other.value.routes());
    assert.equal((await ticket(client, ANN, ["orders:announcements"], "/app/ui/push/ticket")).status, 200);
  }
  const root = PushListeners.create(ui, pushes, { prefix: "" });
  assert.ok(root.ok && root.value.ticketPath() === "/push/ticket");
});

test("a listener is the kit's element, or nothing", async () => {
  const { live, ui } = await rig(GATEWAY);
  const { live: none } = await rig("");
  const cx = ui.views.context(new Request("http://localhost/"));
  assert.ok(render(h("div", null, live.listener("a-b", "/x", "orders:announcements")), cx).includes("<fc-push"));
  assert.equal(render(none.listener("a-b", "/x", "orders:announcements"), cx), "");
});
