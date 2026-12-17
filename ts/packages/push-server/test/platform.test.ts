import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { runMigrations, withTransaction } from "@seroni/db";
import { ok } from "@seroni/core";
import { FakeClock, acquireTestPostgres, createIsolatedDatabase, readConformanceJson } from "@seroni/testing";
import { OUTBOX_MIGRATION_SET } from "@seroni/usecase";
import { InvalidPushReason, PUSH_MIGRATION_SET, encodeDataText, pushOf, pushOfJson, type PushOptions } from "../src/index.ts";
import { RULES, ctxOf, makeRig, must } from "./helpers.ts";

let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
before(async () => {
  pg = await acquireTestPostgres();
});
after(() => pg.release());

interface PushVec {
  cases: {
    name: string;
    now: string;
    context: { client: string; correlation: string };
    pushes: {
      id: string;
      topic: string;
      type: string;
      data: unknown;
      clientCode?: string;
      ungrouped?: boolean;
      messageGroup?: string;
    }[];
    rows: Record<string, unknown>[];
  }[];
  invalidPushes: { topic: string; type: string; data?: unknown; dataText?: string; padBytes?: number; code: string }[];
}
const vec = readConformanceJson<PushVec>("outbox/outbox-push.json");

describe("platform driver", () => {
  it("writes PUSH rows exactly as conformance/outbox/outbox-push.json says", async () => {
    for (const c of vec.cases) {
      const iso = await createIsolatedDatabase(pg.baseUrl);
      try {
        assert.equal((await runMigrations(iso.db, [OUTBOX_MIGRATION_SET, PUSH_MIGRATION_SET])).ok, true);
        const rig = await makeRig({ driver: "platform", db: iso.db, clock: FakeClock.atIso(c.now) });
        const ctx = ctxOf(c.context.client, null);
        const items = c.pushes.map((p) => {
          const options: PushOptions = {
            pushId: p.id,
            ...(p.clientCode !== undefined ? { clientCode: p.clientCode } : {}),
            ...(p.ungrouped === true ? { ungrouped: true } : {}),
            ...(p.messageGroup !== undefined ? { messageGroup: p.messageGroup } : {}),
          };
          return { context: ctx, push: must(pushOf(p.topic, p.type, p.data)), options };
        });
        const w = await withTransaction(
          iso.db,
          async (tx) => {
            const r = await rig.pushes.publishBatch(tx, items);
            return r.ok ? ok(r.value) : r;
          },
          (e) => e,
        );
        assert.equal(w.ok, true, JSON.stringify(w));
        const rows = await iso.db.query(
          `SELECT id, type, message_group, payload, status, retry_count, client_id, payload_size, headers, error_message,
                  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
                  to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at
             FROM outbox_messages WHERE type = 'PUSH' ORDER BY ctid`,
        );
        assert.equal(rows.ok, true);
        if (!rows.ok) continue;
        const want = c.rows.filter((r) => r["type"] === "PUSH");
        assert.equal(rows.value.rows.length, want.length, c.name);
        for (const [i, e] of want.entries()) {
          const a = rows.value.rows[i] as Record<string, unknown>;
          for (const k of ["id", "type", "message_group", "client_id", "created_at", "updated_at"]) {
            assert.equal(a[k] ?? null, e[k], `${c.name} row ${i} ${k}`);
          }
          assert.equal(Number(a["status"]), e["status"]);
          assert.equal(Number(a["retry_count"]), e["retry_count"]);
          assert.equal(Number(a["payload_size"]), e["payload_size"], `${c.name} row ${i} payload_size`);
          assert.equal(a["headers"] ?? null, e["headers"]);
          assert.equal(a["payload"], e["payloadText"], `${c.name} row ${i} payloadText`);
        }
        // and no fw_push_outbox row: the platform's gateway owns the log
        const own = await iso.db.query("SELECT count(*)::int AS c FROM fw_push_outbox");
        assert.equal(own.ok && Number(own.value.rows[0]?.["c"]), 0);
        await rig.stop();
      } finally {
        await iso.drop();
      }
    }
  });

  it("the invalid pushes of the vector are refused with their code", async () => {
    const rig = await makeRig({ driver: "platform", db: (await createIsolatedDatabase(pg.baseUrl)).db });
    for (const p of vec.invalidPushes) {
      let data = p.data;
      let text = p.dataText;
      if (p.padBytes !== undefined) data = { pad: "x".repeat(p.padBytes - 10) };
      const made = text !== undefined ? pushOfJson(p.topic, p.type, text) : pushOf(p.topic, p.type, data);
      if (made.ok) {
        // too large for push.max-data-bytes: caught when the push is written
        const step = rig.pushes.pushOf(ctxOf("acme", null), made.value);
        const checked = step.check?.();
        assert.equal(checked?.ok, false, JSON.stringify(p));
        assert.match(checked && !checked.ok ? String(checked.error.cause) : "", new RegExp(p.code));
      } else {
        assert.equal(made.error.reason, p.code, JSON.stringify(p));
      }
    }
    const ctx = ctxOf("acme", null);
    const bad = rig.pushes.pushOf(ctx, must(pushOf("fulfil:order:1", "order.updated", {})), { pushId: "not valid!" });
    assert.match(String(bad.check?.().ok === false && (bad.check() as { error: { cause: string } }).error.cause), /PUSH_ID_INVALID/);
    const bad2 = rig.pushes.pushOf(ctx, must(pushOf("fulfil:order:1", "order.updated", {})), { clientCode: "" });
    assert.match(String(bad2.check?.().ok === false && (bad2.check() as { error: { cause: string } }).error.cause), /CLIENT_INVALID/);
    assert.equal(InvalidPushReason.PUSH_ID_INVALID, "PUSH_ID_INVALID");
    await rig.stop();
  });

  it("serves no routes, has no cursor or watch, needs no stream secret, and hands the gateway its rules and keys", async () => {
    const iso = await createIsolatedDatabase(pg.baseUrl);
    try {
      const rig = await makeRig({
        driver: "platform",
        db: iso.db,
        rules: RULES,
        env: { PUSH_STREAM_SECRET: "" },
      }).catch(() => undefined);
      assert.ok(rig);
      assert.deepEqual(rig.pushes.routes(), []);
      assert.equal(rig.pushes.hasCursor, false);
      assert.equal(rig.pushes.cursor(), "");
      const w = await rig.pushes.watch(ctxOf("acme", null), ["fulfil:order:1"], () => {});
      assert.deepEqual(!w.ok && w.error, { kind: "platform-driver" });
      const sync = rig.pushes.gatewaySync();
      assert.deepEqual(sync?.rules, [
        { pattern: "fulfil:order:{id}", requires: ["fulfil:order:view"] },
        { pattern: "fulfil:news", requires: ["fulfil:news:view"] },
        { pattern: "fulfil:user:{principal}" },
      ]);
      assert.equal((sync?.keys as { keys: { kid: string }[] }).keys[0]?.kid, "test-2026-a");
      assert.equal((await rig.pushes.endPrincipal("prn_1")).ok, false);
      const t = must(rig.pushes.ticket(ctxOf("acme", "prn_1"), ["fulfil:order:{id}"]));
      assert.equal(t.split(".").length, 3);
      await rig.stop();
    } finally {
      await iso.drop();
    }
  });

  it("hosted drivers refuse the platform-only options", async () => {
    const rig = await makeRig({ driver: "memory" });
    const step = rig.pushes.pushOf(ctxOf("acme", null), must(pushOf("fulfil:order:1", "order.updated", {})), { pushId: "abc" });
    const r = step.check?.();
    assert.equal(r?.ok, false);
    assert.match(r && !r.ok ? String(r.error.cause) : "", /OPTION_UNSUPPORTED/);
    assert.equal(encodeDataText("{}", 10).ok, true);
    await rig.stop();
  });
});
