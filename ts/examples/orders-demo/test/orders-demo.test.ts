import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { assertQueriesValid, checkQueries } from "@seroni/db";
import { createSqlClient } from "@seroni/runtime";
import { acquireTestPostgres, createIsolatedDatabase } from "@seroni/testing";
import { buildOrdersApp, migrateOrdersDemo, orderQueries } from "../src/index.ts";

let pgHandle: Awaited<ReturnType<typeof acquireTestPostgres>>;

before(async () => {
  pgHandle = await acquireTestPostgres();
});

after(() => {
  pgHandle?.release();
});

describe("@seroni/orders-demo end-to-end integration", () => {
  it("verifies all orderQueries against the migrated PostgreSQL 18 schema via PREPARE", async () => {
    const iso = await createIsolatedDatabase(pgHandle.baseUrl, createSqlClient);
    try {
      const mig = await migrateOrdersDemo(iso.db);
      assert.equal(mig.ok, true);

      const checked = await checkQueries(iso.db, orderQueries);
      assert.equal(
        checked.ok,
        true,
        !checked.ok ? checked.error.map((e) => `${e.queryName}: ${e.message}`).join("; ") : "",
      );
      await assertQueriesValid(iso.db, orderQueries);
    } finally {
      await iso.drop();
    }
  });

  it("runs place-order, add-line, get-order, list-orders, cancel-order, optimistic retry, tenant isolation, and outbox rows over real HTTP + PostgreSQL 18", async () => {
    const iso = await createIsolatedDatabase(pgHandle.baseUrl, createSqlClient);
    try {
      const mig = await migrateOrdersDemo(iso.db);
      assert.equal(mig.ok, true);

      const appRes = buildOrdersApp({ db: iso.db });
      assert.equal(appRes.ok, true);
      if (!appRes.ok) return;
      const app = appRes.value;

      const srvRes = await app.listen(0, "127.0.0.1");
      assert.equal(srvRes.ok, true);
      if (!srvRes.ok) return;
      const server = srvRes.value;

      try {
        const acmeHeaders = {
          "Content-Type": "application/json",
          "X-Client-Id": "acme",
          "X-Principal-Id": "usr_alice",
          "X-Permissions": "orders:orders:read,orders:orders:write",
        };
        const betaHeaders = {
          "Content-Type": "application/json",
          "X-Client-Id": "beta",
          "X-Principal-Id": "usr_bob",
          "X-Permissions": "orders:orders:read,orders:orders:write",
        };

        // 1. Health endpoint
        const h = await fetch(`${server.url}/health/ready`);
        assert.equal(h.status, 200);
        assert.equal(((await h.json()) as { status: string }).status, "UP");

        // 2. Unauthenticated -> 401
        const unauth = await fetch(`${server.url}/api/orders`);
        assert.equal(unauth.status, 401);

        // 3. Validation error on blank customer -> 400 VALIDATION
        const badPlace = await fetch(`${server.url}/api/orders`, {
          method: "POST",
          headers: acmeHeaders,
          body: JSON.stringify({ customer: "   " }),
        });
        assert.equal(badPlace.status, 400);
        const badBody = (await badPlace.json()) as { error: string; details: Record<string, string> };
        assert.equal(badBody.error, "VALIDATION");
        assert.ok(badBody.details["customer"]?.startsWith("CUSTOMER_REQUIRED:"));

        // 4. Place order -> 201
        const placed = await fetch(`${server.url}/api/orders`, {
          method: "POST",
          headers: acmeHeaders,
          body: JSON.stringify({ customer: "Acme Corp" }),
        });
        assert.equal(placed.status, 201);
        const placedBody = (await placed.json()) as { orderId: string; customer: string };
        assert.ok(placedBody.orderId.startsWith("ord_"));
        assert.equal(placedBody.customer, "Acme Corp");
        const orderId = placedBody.orderId;

        // 5. Add two lines concurrently (exercises optimistic concurrency retry policy!)
        const [l1, l2] = await Promise.all([
          fetch(`${server.url}/api/orders/${orderId}/lines`, {
            method: "POST",
            headers: acmeHeaders,
            body: JSON.stringify({ sku: "BOLT-10", quantity: 3, unitPriceCents: 250 }),
          }),
          fetch(`${server.url}/api/orders/${orderId}/lines`, {
            method: "POST",
            headers: acmeHeaders,
            body: JSON.stringify({ sku: "NUT-10", quantity: 5, unitPriceCents: 100 }),
          }),
        ]);
        assert.equal(l1.status, 200);
        assert.equal(l2.status, 200);

        // 6. Get order via Kysely read query -> version 3, both lines, totalCents = 1250
        const got = await fetch(`${server.url}/api/orders/${orderId}`, { headers: acmeHeaders });
        assert.equal(got.status, 200);
        const orderView = (await got.json()) as {
          orderId: string;
          version: number;
          status: string;
          totalCents: number;
          lines: { sku: string }[];
        };
        assert.equal(orderView.orderId, orderId);
        assert.equal(orderView.version, 3);
        assert.equal(orderView.status, "open");
        assert.equal(orderView.totalCents, 1250);
        assert.equal(orderView.lines.length, 2);

        // 7. Tenant isolation: beta cannot see acme's order -> 404
        const cross = await fetch(`${server.url}/api/orders/${orderId}`, { headers: betaHeaders });
        assert.equal(cross.status, 404);

        // 8. List orders for acme
        const listed = await fetch(`${server.url}/api/orders`, { headers: acmeHeaders });
        assert.equal(listed.status, 200);
        const listBody = (await listed.json()) as { orders: { id: string }[] };
        assert.equal(listBody.orders.length, 1);
        assert.equal(listBody.orders[0]?.id, orderId);

        // 9. Cancel order -> 200, then adding a line to cancelled order -> 409 ORDER_NOT_OPEN
        const cancelled = await fetch(`${server.url}/api/orders/${orderId}/cancel`, {
          method: "POST",
          headers: acmeHeaders,
          body: JSON.stringify({ reason: "customer request" }),
        });
        assert.equal(cancelled.status, 200);

        const afterCancel = await fetch(`${server.url}/api/orders/${orderId}/lines`, {
          method: "POST",
          headers: acmeHeaders,
          body: JSON.stringify({ sku: "LATE-1", quantity: 1, unitPriceCents: 50 }),
        });
        assert.equal(afterCancel.status, 409);
        const rejBody = (await afterCancel.json()) as { error: string };
        assert.equal(rejBody.error, "ORDER_NOT_OPEN");

        // 10. Verify outbox_messages has 4 EVENT rows + 4 AUDIT_LOG rows for acme
        const outboxRows = await iso.db.query(
          "SELECT type, client_id, payload FROM outbox_messages ORDER BY created_at, id",
        );
        assert.equal(outboxRows.ok, true);
        if (outboxRows.ok) {
          const eventRows = outboxRows.value.rows.filter((r) => r["type"] === "EVENT");
          const auditRows = outboxRows.value.rows.filter((r) => r["type"] === "AUDIT_LOG");
          assert.equal(eventRows.length, 4);
          assert.equal(auditRows.length, 4);
          for (const r of outboxRows.value.rows) {
            assert.equal(r["client_id"], "acme");
          }
        }
      } finally {
        await server.close(1000);
      }
    } finally {
      await iso.drop();
    }
  });
});
