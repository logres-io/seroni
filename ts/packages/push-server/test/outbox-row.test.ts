import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ClientId, err, eventTypeCode, ok, useCaseName, type Clock, type Context, type Ids } from "@seroni/core";
import { runMigrations, withTransaction, type Db, type Tx } from "@seroni/db";
import {
  FakeClock,
  acquireTestPostgres,
  createIsolatedDatabase,
  deterministicIds,
  readConformanceJson,
  writtenPushes,
  type IsolatedDatabase,
} from "@seroni/testing";
import {
  Events,
  Grant,
  OUTBOX_MIGRATION_SET,
  UseCaseRunner,
  andStep,
  auditNone,
  emit,
  internalUseCaseError,
  type DomainEvent,
  type UseCase,
} from "@seroni/usecase";
import { pushOf, pushOfJson, type PushOptions, type Pushes } from "../src/index.ts";
import { ctxOf, makePushes, must } from "./helpers.ts";

let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
before(async () => {
  pg = await acquireTestPostgres();
});
after(() => pg.release());

async function withDb(fn: (iso: IsolatedDatabase) => Promise<void>): Promise<void> {
  const iso = await createIsolatedDatabase(pg.baseUrl);
  try {
    const mig = await runMigrations(iso.db, [OUTBOX_MIGRATION_SET]);
    assert.ok(mig.ok, JSON.stringify(mig));
    await fn(iso);
  } finally {
    await iso.drop();
  }
}

/** Runs `fn` in a transaction that commits when `keep`, and is rolled back otherwise. */
const inTx = (db: Db, fn: (tx: Tx) => Promise<{ ok: boolean }>, keep: boolean) =>
  withTransaction<void, string>(
    db,
    async (tx) => {
      const r = await fn(tx);
      assert.ok(r.ok, JSON.stringify(r));
      return keep ? ok(undefined) : err("rolled back on purpose");
    },
    (e) => e.message,
  );

async function rows(db: Db) {
  const r = await writtenPushes(db);
  assert.ok(r.ok, JSON.stringify(r));
  return r.value;
}

interface PushVec {
  cases: {
    name: string;
    now: string;
    context: { client: string; correlation: string };
    pushes: { id: string; topic: string; type: string; data: unknown; clientCode?: string; ungrouped?: boolean; messageGroup?: string }[];
    rows: Record<string, unknown>[];
  }[];
  invalidPushes: { topic: string; type: string; data?: unknown; dataText?: string; padBytes?: number; code: string }[];
}
const vec = readConformanceJson<PushVec>("outbox/outbox-push.json");

describe("conformance/outbox/outbox-push.json", () => {
  it("writes the PUSH rows byte for byte", async () => {
    for (const c of vec.cases) {
      await withDb(async (iso) => {
        const { pushes } = await makePushes({ clock: FakeClock.atIso(c.now) });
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
        await inTx(iso.db, (tx) => pushes.publishBatch(tx, items), true);
        const got = await iso.db.query(
          `SELECT id, type, message_group, payload, status, retry_count, client_id, payload_size, headers, error_message,
                  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
                  to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at
             FROM outbox_messages WHERE type = 'PUSH' ORDER BY ctid`,
        );
        assert.ok(got.ok);
        const want = c.rows.filter((r) => r["type"] === "PUSH");
        assert.equal(got.value.rows.length, want.length, c.name);
        for (const [i, e] of want.entries()) {
          const a = got.value.rows[i] as Record<string, unknown>;
          for (const k of ["id", "type", "message_group", "client_id", "created_at", "updated_at"]) {
            assert.equal(a[k] ?? null, e[k], `${c.name} row ${i} ${k}`);
          }
          assert.equal(Number(a["status"]), e["status"]);
          assert.equal(Number(a["retry_count"]), e["retry_count"]);
          assert.equal(Number(a["payload_size"]), e["payload_size"], `${c.name} row ${i} payload_size`);
          assert.equal(a["headers"] ?? null, e["headers"]);
          assert.equal(a["payload"], e["payloadText"], `${c.name} row ${i} payloadText`);
        }
      });
    }
  });

  it("refuses the invalid pushes with their code", async () => {
    const { pushes } = await makePushes();
    for (const p of vec.invalidPushes) {
      const data = p.padBytes !== undefined ? { pad: "x".repeat(p.padBytes - 10) } : p.data;
      const made = p.dataText !== undefined ? pushOfJson(p.topic, p.type, p.dataText) : pushOf(p.topic, p.type, data);
      if (made.ok) {
        // too large for push.max-data-bytes: refused before the transaction opens
        const checked = pushes.pushOf(ctxOf("acme", null), made.value).check?.();
        assert.equal(checked?.ok, false, JSON.stringify(p));
        assert.match(checked !== undefined && !checked.ok ? String(checked.error.cause) : "", new RegExp(p.code));
      } else {
        assert.equal(made.error.reason, p.code, JSON.stringify(p));
      }
    }
  });
});

const ACME = ctxOf("acme", "usr_ann");
const ORDER = must(pushOf("fulfil:order:1", "order.updated", { v: 1 }));

describe("publishing outside a use case", () => {
  it("writes in the caller's transaction, and nothing when it rolls back", () =>
    withDb(async (iso) => {
      const { pushes } = await makePushes();
      await inTx(iso.db, (tx) => pushes.publish(tx, ACME, ORDER), false);
      assert.deepEqual(await rows(iso.db), []);
      await inTx(iso.db, (tx) => pushes.publish(tx, ACME, ORDER), true);
      const [row, ...rest] = await rows(iso.db);
      assert.deepEqual(rest, []);
      assert.ok(row);
      assert.deepEqual([row.messageGroup, row.clientId, row.push], [
        "fulfil:order:1",
        "acme",
        { topic: "fulfil:order:1", type: "order.updated", data: { v: 1 }, clientCode: "acme", pushId: row.id },
      ]);
    }));

  it("each option: no group, a group, the push's id, another client", () =>
    withDb(async (iso) => {
      const { pushes } = await makePushes();
      const opts: PushOptions[] = [{ ungrouped: true }, { messageGroup: "fulfil:orders" }, { pushId: "push_1" }, { clientCode: "beta" }];
      for (const o of opts) must(await pushes.publishAlone(iso.db, ACME, ORDER, o));
      const got = await rows(iso.db);
      const own = got.find((r) => r.id === "push_1");
      assert.deepEqual([own?.push.pushId, own?.messageGroup, own?.push.clientCode], ["push_1", "fulfil:order:1", "acme"]);
      assert.deepEqual(
        got.filter((r) => r !== own).map((r) => [r.messageGroup, r.push.clientCode]),
        [
          [undefined, "acme"],
          ["fulfil:orders", "acme"],
          ["fulfil:order:1", "beta"],
        ],
      );
      const bad = await pushes.publishAlone(iso.db, ACME, ORDER, { pushId: "not valid!" });
      assert.deepEqual(!bad.ok && "reason" in bad.error ? bad.error.reason : undefined, "PUSH_ID_INVALID");
      const bad2 = await pushes.publishAlone(iso.db, ACME, ORDER, { clientCode: "" });
      assert.deepEqual(!bad2.ok && "reason" in bad2.error ? bad2.error.reason : undefined, "CLIENT_INVALID");
    }));

  it("the platform client's push names no clientCode", () =>
    withDb(async (iso) => {
      const { pushes } = await makePushes();
      must(await pushes.publishAlone(iso.db, ctxOf(ClientId.PLATFORM, null), ORDER));
      const [row] = await rows(iso.db);
      assert.equal(row?.push.clientCode, undefined);
    }));

  it("a batch is all or nothing: one invalid push writes no row", () =>
    withDb(async (iso) => {
      const { pushes } = await makePushes();
      const big = must(pushOf("fulfil:order:2", "order.updated", { pad: "x".repeat(20_000) }));
      const r = await pushes.publishBatchAlone(iso.db, [
        { context: ACME, push: ORDER },
        { context: ACME, push: big },
      ]);
      assert.equal(r.ok, false);
      assert.deepEqual(await rows(iso.db), []);
      // in the caller's transaction: every push is checked before the first row, so a caller that
      // commits anyway still has no row of a refused batch
      const kept = await withTransaction<void, string>(
        iso.db,
        async (tx) => {
          const refused = await pushes.publishBatch(tx, [
            { context: ACME, push: ORDER },
            { context: ACME, push: big },
          ]);
          assert.equal(refused.ok, false);
          return ok(undefined);
        },
        (e) => e.message,
      );
      assert.ok(kept.ok);
      assert.deepEqual(await rows(iso.db), []);
      must(
        await pushes.publishBatchAlone(iso.db, [
          { context: ACME, push: ORDER },
          { context: ctxOf("beta", null), push: ORDER },
        ]),
      );
      assert.deepEqual((await rows(iso.db)).map((x) => x.clientId), ["acme", "beta"]);
    }));
});

function pushingUseCase(pushes: Pushes, ids: Ids, clock: Clock, failAfter: boolean): UseCase<object, DomainEvent> {
  const events = new Events(ids, clock);
  return {
    name: useCaseName("push-order"),
    auditData: auditNone(),
    authorize: () => ok(Grant.public()),
    async execute(cx: Context) {
      const changed = emit(events.of(cx, eventTypeCode("fulfil:test:order:changed"), "o1", {}));
      const plan = pushes.andPush(changed, pushes.push(cx, "fulfil:order:1", "order.updated", { v: 1 }));
      if (!failAfter) return ok(plan);
      return ok(
        andStep(plan, {
          client: cx.client,
          write: async () => err(internalUseCaseError("LATER_STEP", "a later step fails")),
        }),
      );
    },
  };
}

describe("the plan step", () => {
  it("writes the PUSH row in the run's transaction; a run that fails after it leaves none", () =>
    withDb(async (iso) => {
      const { pushes, clock } = await makePushes();
      const ids = deterministicIds(clock);
      const runner = new UseCaseRunner({ db: iso.db, clock, ids });
      const failed = await runner.run(pushingUseCase(pushes, ids, clock, true), ACME, {});
      assert.equal(failed.ok, false);
      assert.deepEqual(await rows(iso.db), []);
      const done = await runner.run(pushingUseCase(pushes, ids, clock, false), ACME, {});
      assert.ok(done.ok, JSON.stringify(done));
      assert.deepEqual((await rows(iso.db)).map((r) => r.push.topic), ["fulfil:order:1"]);
    }));

  it("a refused push fails the run as INTERNAL / INVALID_PUSH before the transaction opens", async () => {
    const { pushes } = await makePushes();
    const step = pushes.push(ACME, "Not A Topic", "order.updated", {});
    const checked = step.check?.();
    assert.ok(checked !== undefined && !checked.ok);
    assert.deepEqual([checked.error.kind, checked.error.code], ["INTERNAL", "INVALID_PUSH"]);
    assert.equal(step.write, undefined);
  });
});
