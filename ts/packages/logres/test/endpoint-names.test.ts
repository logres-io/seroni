import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PrincipalId } from "@seroni/core";
import { TestClient, compileApp } from "@seroni/http";
import { FakeClock } from "@seroni/testing";
import { DispatchResults, Receivers } from "../src/index.ts";
import { deliver, jobFromEvent } from "../src/testing/index.ts";

// Contract (flowcatalyst.md, named dispatch endpoints) and Go: the name matches [a-z0-9][a-z0-9._-]{0,63}.
describe("the name of a dispatch endpoint", () => {
  const clock = FakeClock.atIso("2026-12-17T12:00:00Z");
  const secret = "whsec-test-only";
  const receivers = (): Receivers =>
    new Receivers({
      application: "orders",
      subscriptionTargetBaseUrl: "https://orders.example.test",
      gate: { signingSecret: secret, requireSignature: true, clock },
      servicePrincipal: { id: PrincipalId.of("svc_orders"), kind: "service", permissions: [] },
      clock,
    });

  it("may hold dots, and a delivery to it reaches its handler", async () => {
    const r = receivers();
    const seen: string[] = [];
    r.onDispatchNamed("orders.v2_sync-1", "orders:sales:order:*", (_ctx, d) => {
      seen.push(d.eventType);
      return DispatchResults.ack();
    });
    assert.equal(r.dispatchTarget("orders.v2_sync-1"), "https://orders.example.test/fc/dispatch/orders.v2_sync-1");
    const app = compileApp({ routes: r.routes(), clock });
    if (!app.ok) return assert.fail("compile");
    const job = jobFromEvent("dj_1", JSON.stringify({ type: "orders:sales:order:placed", data: { orderId: "ord_1" } }));
    const answer = await new TestClient(app.value).send(deliver({ secret, at: clock.now() }, job, "orders.v2_sync-1"));
    assert.equal(answer.status, 200, await answer.text());
    assert.deepEqual(seen, ["orders:sales:order:placed"]);
    assert.equal(r.dispatchTarget("a".repeat(64)).endsWith(`/dispatch/${"a".repeat(64)}`), true);
  });

  it("is refused at registration otherwise, with the contract's words", () => {
    const r = receivers();
    for (const bad of [".orders", "-orders", "_orders", "Orders", "a/b", "a b", "", "a".repeat(65)]) {
      const words = `dispatch endpoint '${bad}' is malformed: use [a-z0-9][a-z0-9._-]{0,63}`;
      assert.throws(() => r.onDispatchNamed(bad, "orders:*", () => DispatchResults.ack()), { message: words }, bad);
      if (bad !== "") assert.throws(() => r.dispatchTarget(bad), { message: words }, bad);
    }
  });
});
