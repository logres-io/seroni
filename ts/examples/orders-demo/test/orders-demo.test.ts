import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { TestLoginProvider } from "@seroni/auth/testing";
import { Ids, formatStartupError, memoryEnvironment, noopLogger, type Result } from "@seroni/core";
import { assertQueriesValid } from "@seroni/db";
import { TestClient } from "@seroni/http";
import { createSqlClient } from "@seroni/runtime";
import {
  FakeClock,
  HttpTestClient,
  acquireTestPostgres,
  createIsolatedDatabase,
  readConformanceJson,
  type IsolatedDatabase,
} from "@seroni/testing";
import { buildRepositoryContractCases } from "@seroni/usecase/testing";
import {
  Cents,
  CustomerName,
  LineId,
  OrderId,
  Quantity,
  Sku,
  declareOrdersDemo,
  orderQueries,
  orderRepository,
  type OrderLine,
  type OrdersDemo,
} from "../src/index.ts";
import { demoEnvironment, signIn, startProvider } from "./harness.ts";

// The HTTP behaviour of Go's orders-demo (go/examples/orders-demo/ordersweb/web_test.go), against a
// real PostgreSQL.

interface OrderBody {
  readonly id: string;
  readonly customer: string;
  readonly status: string;
  readonly version: number;
  readonly totalCents: number;
  readonly lines: readonly { readonly sku: string; readonly totalCents: number }[];
}
interface PageBody {
  readonly items: readonly { readonly id: string; readonly status: string; readonly firstSku?: string; readonly lineCount: number }[];
  readonly nextCursor?: string;
}
interface ErrorBody {
  readonly error: string;
  readonly message: string;
  readonly details?: Readonly<Record<string, string>>;
}

const clock = FakeClock.atIso("2026-01-05T08:00:00Z");
let postgres: Awaited<ReturnType<typeof acquireTestPostgres>>;
let database: IsolatedDatabase;
let provider: TestLoginProvider;
let demo: OrdersDemo;
let client: TestClient;
let shutdown: () => Promise<void> = async () => {};
let clerk: Readonly<Record<string, string>>;

before(async () => {
  postgres = await acquireTestPostgres();
  database = await createIsolatedDatabase(postgres.baseUrl, createSqlClient);
  provider = await startProvider({ clock });
  const declared = declareOrdersDemo({
    clock,
    logger: noopLogger(),
    env: memoryEnvironment(demoEnvironment(database, provider.issuer)),
  });
  const configured = await declared.app.configure();
  if (!configured.ok) throw new Error(formatStartupError(configured.error));
  const { boot, shutdownHooks } = configured.value;
  shutdown = async () => {
    for (const hook of [...shutdownHooks].reverse()) await hook.fn();
  };
  const built = await declared.build(boot);
  if (!built.ok) throw new Error(formatStartupError(built.error));
  demo = built.value;
  client = new TestClient(demo.http.app);
  clerk = await signIn(demo.auth, "demo", ["orders-demo:clerk"]);
});
after(async () => {
  await shutdown();
  await provider?.close();
  await database?.drop();
  postgres?.release();
});

const ids = new Ids(clock);
const value = <T>(parsed: Result<T, unknown>): T => (parsed.ok ? parsed.value : assert.fail("a fixture is malformed"));
const line = (sku: string): OrderLine => ({
  id: value(LineId.parse(ids.next("lin"))),
  sku: value(Sku.parse(sku)),
  quantity: value(Quantity.parse(2)),
  unitPrice: value(Cents.parse(150)),
});

const json = async <T>(answer: Response): Promise<T> => (await answer.json()) as T;

async function place(customer: string, headers = clerk): Promise<OrderBody> {
  const answer = await client.post("/api/orders", { customer }, headers);
  assert.equal(answer.status, 201);
  return json<OrderBody>(answer);
}

describe("the orders API", () => {
  it("has SQL that PostgreSQL prepares against the migrated schema", async () => {
    await assertQueriesValid(demo.db, orderQueries);
  });

  for (const c of buildRepositoryContractCases({
    name: "orders",
    repository: orderRepository,
    db: () => demo.db,
    create: () => {
      const id = value(OrderId.parse(ids.next("ord")));
      return { id, aggregate: { status: "OPEN" as const, id, customer: value(CustomerName.parse("Ada")), lines: [line("BOLT"), line("NUT")] } };
    },
    change: (order) => ({ ...order, customer: value(CustomerName.parse("Grace")), lines: [line("SCREW"), ...order.lines.slice(1)] }),
  })) {
    it(c.name, () => c.run());
  }

  it("places an order and adds lines to it", async () => {
    const placed = await client.post("/api/orders", { customer: " Ada Lovelace " }, clerk);
    assert.equal(placed.status, 201);
    const order = await json<OrderBody>(placed);
    assert.equal(placed.headers.get("location"), `/api/orders/${order.id}`);
    assert.deepEqual(order, {
      id: order.id,
      customer: "Ada Lovelace",
      status: "OPEN",
      version: 1,
      lines: [],
      totalCents: 0,
    });

    const added = await client.post(
      `/api/orders/${order.id}/lines`,
      { sku: "ENGINE", quantity: 2, unitPriceCents: 60_000 },
      clerk,
    );
    assert.equal(added.status, 200);
    const changed = await json<OrderBody>(added);
    assert.deepEqual([changed.version, changed.totalCents, changed.lines[0]?.totalCents], [2, 120_000, 120_000]);
    assert.deepEqual(await json(await client.get(`/api/orders/${order.id}`, clerk)), changed);

    // lines keep their order, and the largest price is stored as it is
    const last = await client.post(
      `/api/orders/${order.id}/lines`,
      { sku: "A-BOLT", quantity: 10_000, unitPriceCents: 100_000_000 },
      clerk,
    );
    const { lines, totalCents } = await json<OrderBody>(last);
    assert.deepEqual([lines.map((line) => line.sku), totalCents], [["ENGINE", "A-BOLT"], 1_000_000_120_000]);
  });

  it("keeps both of two lines added at once", async () => {
    const { id } = await place("Concurrent");
    const add = (sku: string): Promise<Response> =>
      client.post(`/api/orders/${id}/lines`, { sku, quantity: 1, unitPriceCents: 100 }, clerk);
    const answers = await Promise.all([add("BOLT-10"), add("NUT-10")]);
    assert.deepEqual(answers.map((a) => a.status), [200, 200]);
    const order = await json<OrderBody>(await client.get(`/api/orders/${id}`, clerk));
    assert.deepEqual([order.version, order.lines.length], [3, 2]);
  });

  it("reports every invalid field at once", async () => {
    const { id } = await place("Invalid");
    const answer = await client.post(
      `/api/orders/${id}/lines`,
      { sku: "lower case", quantity: 0, unitPriceCents: -5 },
      clerk,
    );
    assert.equal(answer.status, 400);
    assert.deepEqual((await json<ErrorBody>(answer)).details, {
      sku: "PATTERN: has an invalid format",
      quantity: "OUT_OF_RANGE: must be between 1 and 10000",
      unitPriceCents: "OUT_OF_RANGE: must be between 0 and 100000000",
    });
  });

  it("answers 404 for an order that is not there, a malformed id and another client's order", async () => {
    const { id } = await place("Private");
    const other = await signIn(demo.auth, "other", ["orders-demo:clerk"]);
    for (const [path, headers] of [
      ["/api/orders/ord_00000000000XX", clerk],
      ["/api/orders/nonsense", clerk],
      [`/api/orders/${id}`, other],
    ] as const) {
      const answer = await client.get(path, headers);
      assert.equal(answer.status, 404, path);
      assert.deepEqual(await json(answer), { error: "ORDER_NOT_FOUND", message: "There is no such order." });
    }
  });

  it("refuses to change a cancelled order", async () => {
    const { id } = await place("Grace");
    const cancelled = await client.post(`/api/orders/${id}/cancel`, { reason: "changed my mind" }, clerk);
    assert.equal(cancelled.status, 200);
    assert.equal((await json<OrderBody>(cancelled)).status, "CANCELLED");
    for (const answer of [
      await client.post(`/api/orders/${id}/lines`, { sku: "X", quantity: 1, unitPriceCents: 1 }, clerk),
      await client.post(`/api/orders/${id}/cancel`, { reason: "again" }, clerk),
    ]) {
      assert.equal(answer.status, 409);
      assert.deepEqual(await json(answer), {
        error: "ORDER_NOT_OPEN",
        message: "The order is cancelled and cannot change.",
      });
    }
  });

  it("lists a client's orders by page and by status", async () => {
    const headers = await signIn(demo.auth, "pages", ["orders-demo:clerk"]);
    const ids = [(await place("One", headers)).id, (await place("Two", headers)).id, (await place("Three", headers)).id];
    await client.post(`/api/orders/${ids[0]}/lines`, { sku: "B-1", quantity: 1, unitPriceCents: 5 }, headers);
    await client.post(`/api/orders/${ids[0]}/lines`, { sku: "A-1", quantity: 2, unitPriceCents: 5 }, headers);
    await client.post(`/api/orders/${ids[1]}/cancel`, { reason: "no" }, headers);
    const page = async (query: string): Promise<PageBody> => {
      const answer = await client.get(`/api/orders${query}`, headers);
      assert.equal(answer.status, 200);
      return json<PageBody>(answer);
    };

    const all = await page("");
    assert.deepEqual(all.items.map((o) => o.id), ids);
    assert.equal("nextCursor" in all, false);
    assert.deepEqual([all.items[0]?.firstSku, all.items[0]?.lineCount], ["A-1", 2]);
    assert.equal("firstSku" in (all.items[1] ?? {}), false);

    const first = await page("?limit=2");
    assert.deepEqual([first.items.map((o) => o.id), first.nextCursor], [ids.slice(0, 2), ids[1]]);
    const last = await page(`?limit=2&after=${first.nextCursor}`);
    assert.deepEqual([last.items.map((o) => o.id), "nextCursor" in last], [ids.slice(2), false]);
    assert.deepEqual((await page("?status=OPEN")).items.map((o) => o.id), [ids[0], ids[2]]);
    assert.deepEqual((await page(`?status=OPEN&after=${ids[0]}`)).items.map((o) => o.id), [ids[2]]);

    const bad = await client.get("/api/orders?status=PENDING&limit=many", headers);
    assert.equal(bad.status, 400);
    const { details } = await json<ErrorBody>(bad);
    assert.match(details?.["status"] ?? "", /must be one of: OPEN, CANCELLED/);
    assert.match(details?.["limit"] ?? "", /must be an integer/);
  });

  it("writes the events and audit rows the other languages write", async () => {
    const headers = await signIn(demo.auth, "outbox", ["orders-demo:clerk"]);
    const { id } = await place("Ada Lovelace", headers);
    clock.advanceMs(1); // the rows are read back by their time
    const added = await client.post(`/api/orders/${id}/lines`, { sku: "PUNCH", quantity: 5, unitPriceCents: 3 }, headers);
    const lineId = (await json<{ lines: { lineId: string }[] }>(added)).lines[0]?.lineId;
    clock.advanceMs(1);
    await client.post(`/api/orders/${id}/cancel`, { reason: "changed my mind" }, headers);

    const read = await demo.db.query(
      "SELECT * FROM outbox_messages WHERE client_id = 'outbox' ORDER BY created_at, type = 'AUDIT_LOG'",
    );
    assert.ok(read.ok);
    const rows = read.value.rows;
    const payloadOf = (row: Readonly<Record<string, unknown>>): Record<string, unknown> => {
      const { payload } = row;
      return (typeof payload === "string" ? JSON.parse(payload) : payload) as Record<string, unknown>;
    };
    const written = rows.map((row) => {
      const payload = payloadOf(row);
      return row["type"] === "EVENT" ? [payload["type"], payload["data"]] : [payload["operation"], payload["operationData"]];
    });
    // The data is text in the payload, so the order of its keys is part of what is compared.
    assert.deepEqual(written, [
      ["orders:sales:order:placed", `{"orderId":"${id}","customer":"Ada Lovelace"}`],
      ["place-order", `{"customer":"Ada Lovelace"}`],
      [
        "orders:sales:order:line-added",
        `{"orderId":"${id}","lineId":"${lineId}","sku":"PUNCH","quantity":5,"unitPriceCents":3,"lineCount":1}`,
      ],
      ["add-line", `{"orderId":"${id}","sku":"PUNCH","quantity":5}`],
      ["orders:sales:order:cancelled", `{"orderId":"${id}","reason":"changed my mind","lineCount":1}`],
      ["cancel-order", `{"orderId":"${id}","reason":"changed my mind"}`],
    ]);

    // The vector's first case is a placed order with its audit row: the same columns, and payloads
    // with the same members. The demo's context has no causation, execution or application.
    const vector = readConformanceJson<{
      cases: readonly { rows: readonly Readonly<Record<string, unknown>>[] }[];
    }>("outbox/outbox.json").cases[0]?.rows;
    assert.ok(vector);
    const absent = new Set(["causationId", "applicationCode"]);
    for (const [i, want] of vector.entries()) {
      const got = rows[i] ?? {};
      const columns = Object.keys(want).filter((c) => c !== "payloadText");
      assert.deepEqual(Object.keys(got).sort(), columns.sort());
      for (const same of ["type", "status", "retry_count", "headers", "error_message"]) {
        assert.equal(got[same], want[same], same);
      }
      const members = Object.keys(payloadOf(want)).filter((name) => !absent.has(name));
      assert.deepEqual(Object.keys(payloadOf(got)).sort(), members.sort());
    }
    const event = payloadOf(rows[0] ?? {});
    assert.deepEqual(
      [rows[0]?.["message_group"], event["messageGroup"], event["source"], event["subject"], event["clientCode"]],
      [`sales:order:${id}`, `sales:order:${id}`, "orders:sales", `sales.order.${id}`, "outbox"],
    );
    assert.equal(rows[1]?.["message_group"], null);
    const audit = payloadOf(rows[1] ?? {});
    assert.deepEqual(
      [audit["entityType"], audit["entityId"], audit["principalId"], audit["source"], audit["performedAt"]],
      ["Order", id, "prn_ada", "orders:sales", "2026-01-05T08:00:00Z"],
    );
  });

  it("records its migration as conformance/migrations/orders.json has it", async () => {
    const vector = readConformanceJson<{ module: string; rows: readonly unknown[] }>("migrations/orders.json");
    const history = await demo.db.query(
      `SELECT version::int AS version, description, checksum FROM fw_schema_history
       WHERE module = '${vector.module}' ORDER BY version`,
    );
    assert.ok(history.ok);
    assert.deepEqual(history.value.rows.map((row) => ({ ...row })), vector.rows);
  });
});

describe("sessions and roles", () => {
  it("answers 401 without a session and for a wrong token", async () => {
    const without = await client.get("/api/orders");
    assert.equal(without.status, 401);
    assert.equal((await json<ErrorBody>(without)).error, "UNAUTHENTICATED");
    assert.equal((await client.get("/api/orders", { Authorization: "Bearer nope" })).status, 401);
    // the header the demo once trusted opens nothing
    assert.equal((await client.get("/api/orders", { "X-Client-Id": "demo" })).status, 401);
  });

  it("takes an access token of the platform, for what its scopes allow", async () => {
    const token = provider.accessToken({
      sub: "prn_agent",
      tier: "CLIENT",
      clients: ["clt_demo:demo"],
      scope: "orders:order:read",
    });
    const headers = { Authorization: `Bearer ${token}` };
    assert.equal((await client.get("/api/orders", headers)).status, 200);
    assert.equal((await client.post("/api/orders", { customer: "X" }, headers)).status, 403);
  });

  it("lets a viewer read but not write, and a person without a role do neither", async () => {
    const viewer = await signIn(demo.auth, "demo", ["orders-demo:viewer"]);
    assert.equal((await client.get("/api/orders", viewer)).status, 200);
    const refused = await client.post("/api/orders", { customer: "X" }, viewer);
    assert.equal(refused.status, 403);
    assert.equal((await json<ErrorBody>(refused)).error, "FORBIDDEN");
    const none = await signIn(demo.auth, "demo", []);
    assert.equal((await client.get("/api/orders", none)).status, 403);
  });

  it("refuses a write with the cookie that is not from its own pages", async () => {
    const cookie = { Cookie: clerk["Cookie"] ?? "" };
    for (const sent of [cookie, { ...cookie, "Sec-Fetch-Site": "cross-site" }]) {
      const answer = await client.post("/api/orders", { customer: "X" }, sent);
      assert.equal(answer.status, 403);
      assert.equal((await json<ErrorBody>(answer)).error, "CROSS_ORIGIN_REQUEST");
    }
  });

  it("describes the session, or where to sign in", async () => {
    const anonymous = await client.get("/auth/session");
    assert.equal(anonymous.headers.get("cache-control"), "no-store");
    assert.deepEqual(await json(anonymous), { authenticated: false, loginUrl: "/auth/login" });
    const answer = await client.get("/auth/session", clerk);
    assert.deepEqual(await json(answer), {
      authenticated: true,
      principal: { id: "prn_ada", kind: "USER", name: "Ada Lovelace", email: "ada@example.com" },
      tier: "CLIENT",
      client: "demo",
      clients: ["clt_demo:demo"],
      applications: ["*"],
      roles: ["orders-demo:clerk"],
      permissions: ["orders:order:manage", "orders:order:read"],
      authTime: "2026-01-05T08:00:00Z",
      expiresAt: "2026-01-05T16:00:00Z",
      idleExpiresAt: "2026-01-05T08:30:00Z",
      csrf: { mode: "fetch-metadata", jsonBodies: true },
    });
  });

  it("signs out only a request of its own pages", async () => {
    const headers = await signIn(demo.auth, "demo", ["orders-demo:viewer"]);
    const cookie = { Cookie: headers["Cookie"] ?? "" };
    for (const sent of [cookie, { ...cookie, "Sec-Fetch-Site": "cross-site" }, { ...cookie, Origin: "http://evil.example" }]) {
      const forged = await client.post("/auth/logout", undefined, sent);
      assert.equal(forged.status, 403);
      assert.equal((await json<ErrorBody>(forged)).error, "CROSS_ORIGIN_REQUEST");
    }
    assert.equal((await client.get("/api/orders", headers)).status, 200);

    const out = await client.post("/auth/logout", undefined, { ...cookie, Origin: "http://localhost:8081" });
    assert.equal(out.status, 200);
    const body = await json<{ loggedOut: boolean; endSessionUrl: string }>(out);
    assert.equal(body.loggedOut, true);
    assert.equal(new URL(body.endSessionUrl).pathname, "/auth/oidc/session/end");
    assert.match(out.headers.get("set-cookie") ?? "", /^fw_session=; .*Max-Age=0/);
    assert.equal((await client.get("/api/orders", headers)).status, 401);

    const nobody = await client.post("/auth/logout");
    assert.deepEqual([nobody.status, nobody.headers.get("set-cookie")], [200, null]);
  });

  it("starts the sign-in at the platform", async () => {
    const answer = await client.get("/auth/login");
    assert.equal(answer.status, 302);
    assert.equal(answer.headers.get("location")?.startsWith(`${provider.issuer}/oauth/authorize?`), true);
  });

  it("signs a person in through the platform, and her roles open the orders", async () => {
    provider.signInAs({ sub: "prn_grace", tier: "CLIENT", clients: ["clt_demo:demo"], roles: ["orders-demo:viewer"] });
    const browser = new HttpTestClient(demo.http.app).sameOrigin();
    const started = await browser.get("/auth/login?returnTo=/orders");
    const finished = await browser.get(await provider.authorize(started.headers.get("location") ?? ""));
    assert.deepEqual([finished.status, finished.headers.get("location")], [302, "/orders"]);
    await (await browser.get("/api/orders")).expect(200);
    await (await browser.post("/api/orders", { customer: "X" })).refused(403, "FORBIDDEN");
  });

  it("refuses a sign-in whose id_token another key signed", async () => {
    provider.misbehave({ signature: "other-key" });
    const browser = new HttpTestClient(demo.http.app);
    const started = await browser.get("/auth/login");
    const finished = await browser.get(await provider.authorize(started.headers.get("location") ?? ""));
    provider.misbehave({});
    assert.equal(finished.status, 401);
    assert.equal(browser.cookies.has("fw_session"), false);
  });
});
