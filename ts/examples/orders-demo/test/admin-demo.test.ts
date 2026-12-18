import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { TestLoginProvider } from "@seroni/auth/testing";
import { formatStartupError, memoryEnvironment, noopLogger, ok } from "@seroni/core";
import { TestClient } from "@seroni/http";
import { createSqlClient } from "@seroni/runtime";
import { FakeClock, acquireTestPostgres, createIsolatedDatabase, type IsolatedDatabase } from "@seroni/testing";
import type { AdminPlatformPort } from "@seroni/admin/platform";
import { declareOrdersDemo, type OrdersDemo } from "../src/index.ts";
import { demoEnvironment, signIn, startProvider } from "./harness.ts";

// The admin area of the demo against a real PostgreSQL and a stand-in platform: the application's
// own section (counted from its orders) and one platform-backed section (served from the platform's
// answer). The full platform fake is a later step.

const clock = FakeClock.atIso("2026-01-05T08:00:00Z");
let postgres: Awaited<ReturnType<typeof acquireTestPostgres>>;
let database: IsolatedDatabase;
let provider: TestLoginProvider;
let demo: OrdersDemo;
let client: TestClient;
let shutdown: () => Promise<void> = async () => {};
let admin: Readonly<Record<string, string>>;
let clerk: Readonly<Record<string, string>>;

const platform: AdminPlatformPort = {
  enabled: true,
  application: "orders-demo",
  exchange: async (method, template) =>
    method === "GET" && template === "/api/event-types"
      ? ok(
          JSON.stringify({
            items: [
              {
                id: "et1",
                code: "orders-demo:orders:order:placed",
                name: "Order placed",
                application: "orders-demo",
                subdomain: "orders",
                aggregate: "order",
                eventName: "placed",
                status: "CURRENT",
                specVersions: [],
              },
            ],
          }),
        )
      : ok("{}"),
} as AdminPlatformPort;

before(async () => {
  postgres = await acquireTestPostgres();
  database = await createIsolatedDatabase(postgres.baseUrl, createSqlClient);
  provider = await startProvider({ clock });
  const declared = declareOrdersDemo({
    admin: true,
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
  const built = await declared.build(boot, { platform });
  if (!built.ok) throw new Error(formatStartupError(built.error));
  demo = built.value;
  client = new TestClient(demo.http.app);
  admin = await signIn(demo.auth, "demo", ["orders-demo:admin", "orders-demo:clerk"]);
  clerk = await signIn(demo.auth, "demo", ["orders-demo:clerk"]);
});
after(async () => {
  await shutdown();
  await provider?.close();
  await database?.drop();
  postgres?.release();
});

const json = async <T>(answer: Response): Promise<T> => (await answer.json()) as T;

describe("the orders demo with its admin area", () => {
  it("counts the client's orders by status in the orders overview", async () => {
    const place = async (customer: string): Promise<string> =>
      (await json<{ id: string }>(await client.post("/api/orders", { customer }, admin))).id;
    const first = await place("Ada");
    await place("Grace");
    await client.post(`/api/orders/${first}/lines`, { sku: "BOLT", quantity: 3, unitPriceCents: 150 }, admin);
    const cancelled = await place("Alan");
    await client.post(`/api/orders/${cancelled}/cancel`, { reason: "changed mind" }, admin);

    const answer = await client.get("/api/admin/orders/overview", admin);
    assert.equal(answer.status, 200);
    assert.deepEqual(await json(answer), { open: 2, cancelled: 1, openTotalCents: 450 });
  });

  it("serves a platform section from the platform's answer, and the section list to an administrator", async () => {
    const types = await client.get("/api/admin/event-types", admin);
    assert.equal(types.status, 200);
    const page = await json<{ items: readonly { code: string }[] }>(types);
    assert.deepEqual(page.items.map((i) => i.code), ["orders-demo:orders:order:placed"]);

    const nav = await json<{ sections: readonly { id: string }[] }>(await client.get("/api/admin/navigation", admin));
    assert.deepEqual(nav.sections.map((s) => s.id), ["about", "config", "event-types", "roles", "users", "activity", "orders"]);
  });

  it("refuses the admin area to a clerk", async () => {
    assert.equal((await client.get("/api/admin/orders/overview", clerk)).status, 403);
    assert.equal((await client.get("/api/admin/event-types", clerk)).status, 403);
  });
});
