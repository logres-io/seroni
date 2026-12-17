import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ClientId, CorrelationId, Ids, PrincipalId, createContext, eventTypeCode, ok, type Actor } from "@seroni/core";
import type { SqlValue, Tx } from "@seroni/db";
import { FakeClock } from "@seroni/testing";
import { Events, OutboxWriter, useCaseError } from "../src/index.ts";

// go/usecase/operator_test.go
describe("the operator behind an impersonated principal", () => {
  const clock = FakeClock.atIso("2026-12-17T10:00:00Z");
  const ids = new Ids(clock);
  const now = { epochSeconds: 0n, nanos: 0 };
  const worker = { id: PrincipalId.of("fwu_7"), kind: "user" as const, permissions: [] };
  const contextOf = (actor?: Actor) =>
    createContext({
      client: ClientId.of("acme"),
      correlation: CorrelationId.of("corr-1"),
      principal: worker,
      ...(actor !== undefined ? { actor } : {}),
    });

  async function payloads(actor: Actor | undefined, data?: Record<string, number>) {
    const rows: Record<string, unknown>[] = [];
    const tx = {
      execute: async (_sql: string, params: readonly SqlValue[]) => (rows.push(JSON.parse(String(params[3]))), ok(1)),
    } as unknown as Tx;
    const ctx = contextOf(actor);
    const out = new OutboxWriter(ids, clock);
    const ev = new Events(ids, clock).of(ctx, eventTypeCode("orders:gate:visit:opened"), "1", {});
    await out.writeEvents(tx, ctx, [ev], now);
    const audit = { entityType: "visit", entityId: "1", operation: "open", source: "orders:gate" };
    await out.writeAudit(tx, ctx, { ...audit, ...(data !== undefined ? { data } : {}) }, now);
    return { context: rows[0]!["contextData"], operation: rows[1]!["operationData"], principal: rows[1]!["principalId"] };
  }

  it("is written beside the principal: in the event's contextData and the audit row's operationData", async () => {
    const operator = { id: "prn_admin", type: "principal", name: "Admin" };
    assert.deepEqual(await payloads(operator, { n: 1 }), {
      context: [
        { key: "principalId", value: "fwu_7" },
        { key: "operatorId", value: "prn_admin" },
        { key: "operatorType", value: "principal" },
      ],
      operation: '{"n":1,"operatorId":"prn_admin","operatorType":"principal"}',
      principal: "fwu_7",
    });
    assert.equal((await payloads(operator)).operation, '{"operatorId":"prn_admin","operatorType":"principal"}');
  });

  it("is absent when nobody acts as the principal, and for a blank id", async () => {
    for (const actor of [undefined, { id: " ", type: "principal" }]) {
      const p = await payloads(actor);
      assert.deepEqual(p.context, [{ key: "principalId", value: "fwu_7" }]);
      assert.equal(p.operation, undefined);
    }
  });

  it("needs the principal it acts as", () => {
    const base = { client: ClientId.of("acme"), correlation: CorrelationId.of("c") };
    assert.throws(() => createContext({ ...base, actor: { id: "prn_admin", type: "principal" } }), /needs the principal/);
  });
});

describe("an error code", () => {
  it("is UPPER_SNAKE, and UNSPECIFIED when none is given", () => {
    assert.equal(useCaseError("CONFLICT", "ORDER_2_CLOSED", "m").code, "ORDER_2_CLOSED");
    assert.equal(useCaseError("CONFLICT", "", "m").code, "UNSPECIFIED");
    for (const bad of ["order_closed", "Closed", "_CLOSED", "2_CLOSED", "ORDER-CLOSED", "ORDER CLOSED"]) {
      assert.throws(() => useCaseError("CONFLICT", bad, "m"), /UPPER_SNAKE/, bad);
    }
  });
});
