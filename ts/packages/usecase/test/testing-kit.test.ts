import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { ClientId, CorrelationId, Ids, PrincipalId, createContext, eventTypeCode, ok, parseRfc3339Precise } from "@seroni/core";
import { withTransaction, runMigrations, type Db, type DbError } from "@seroni/db";
import { createSqlClient } from "@seroni/runtime";
import { FakeClock, acquireTestPostgres, createIsolatedDatabase, type IsolatedDatabase } from "@seroni/testing";
import { Events, OUTBOX_MIGRATION_SET, OutboxWriter, createDispatchJob, loaded, type Repository } from "../src/index.ts";
import {
  assertEmitted,
  assertNoneEmitted,
  buildRepositoryContractCases,
  emittedEvents,
  writtenAuditLogs,
  writtenDispatchJobs,
} from "../src/testing/index.ts";

const PLACED = eventTypeCode("shop:sales:order:placed");
const CANCELLED = eventTypeCode("shop:sales:order:cancelled");

let postgres: Awaited<ReturnType<typeof acquireTestPostgres>>;
let iso: IsolatedDatabase;
before(async () => {
  postgres = await acquireTestPostgres();
});
after(() => postgres?.release());
beforeEach(async () => {
  iso = await createIsolatedDatabase(postgres.baseUrl, createSqlClient);
});
afterEach(() => iso?.drop());

const clock = FakeClock.atIso("2026-12-17T10:00:00Z");
const ids = new Ids(clock);
const ctx = createContext({
  client: ClientId.of("acme"),
  principal: { id: PrincipalId.of("prn_ada"), kind: "user", permissions: [] },
  correlation: CorrelationId.of("corr-1"),
});

describe("the outbox as a test reads it", () => {
  async function write(work: (w: OutboxWriter, tx: Parameters<Parameters<typeof withTransaction>[1]>[0]) => Promise<unknown>): Promise<void> {
    const done = await withTransaction(
      iso.db,
      async (tx) => {
        await work(new OutboxWriter(ids), tx);
        return ok<void>(undefined);
      },
      (e: DbError) => e,
    );
    assert.ok(done.ok);
  }
  const now = parseRfc3339Precise("2026-12-17T10:00:00.000Z");
  const at = now.ok ? now.value : assert.fail();
  beforeEach(async () => {
    assert.ok((await runMigrations(iso.db, [OUTBOX_MIGRATION_SET])).ok);
  });

  it("gives an event with its data decoded, the audit row and the dispatch job", async () => {
    const event = new Events(ids, clock).of(ctx, PLACED, "ord_1", { customer: "Ada", lines: [{ sku: "A" }] });
    const job = createDispatchJob({ code: "shop:billing:export", targetUrl: "https://billing.example.test/", jsonPayload: { n: 1 } });
    assert.ok(job.ok);
    await write(async (w, tx) => {
      assert.ok((await w.writeEvents(tx, ctx, [event], at)).ok);
      assert.ok((await w.writeDispatchJobs(tx, ctx, [job.value], at)).ok);
      assert.ok((await w.writeAudit(tx, ctx, { entityType: "Order", entityId: "ord_1", operation: "place-order", source: "shop:sales", data: { customer: "Ada" } }, at)).ok);
    });
    const placed = await assertEmitted<{ customer: string; lines: { sku: string }[] }>(iso.db, PLACED);
    assert.equal(placed.data.lines[0]?.sku, "A");
    assert.deepEqual(
      [placed.source, placed.subject, placed.clientCode, placed.correlationId, placed.contextData],
      ["shop:sales", "sales.order.ord_1", "acme", "corr-1", { principalId: "prn_ada" }],
    );
    assert.equal((JSON.parse(placed.payload) as { type: string }).type, PLACED);
    await assertNoneEmitted(iso.db, CANCELLED);
    const [audit] = await writtenAuditLogs(iso.db);
    assert.deepEqual(
      [audit?.entityType, audit?.entityId, audit?.operation, audit?.operationData, audit?.principalId],
      ["Order", "ord_1", "place-order", { customer: "Ada" }, "prn_ada"],
    );
    const [written] = await writtenDispatchJobs(iso.db);
    assert.deepEqual([written?.code, written?.clientCode, JSON.parse(written?.data ?? "")], ["shop:billing:export", "acme", { n: 1 }]);
  });

  it("says what the outbox holds when an event is missing, there twice or not wanted, and never its data", async () => {
    const events = new Events(ids, clock);
    await assert.rejects(assertEmitted(iso.db, PLACED), /^AssertionError.*expected one shop:sales:order:placed event and found 0: the outbox holds no event$/s);
    await assertNoneEmitted(iso.db);
    const placed = (id: string) => events.of(ctx, PLACED, id, { customer: "hunter2" });
    await write((w, tx) => w.writeEvents(tx, ctx, [placed("ord_1"), placed("ord_2"), events.of(ctx, CANCELLED, "ord_1", {})], at));
    const message = async (work: Promise<unknown>): Promise<string> => work.then(() => assert.fail("it passed"), (e: Error) => e.message);
    const twice = await message(assertEmitted(iso.db, PLACED));
    assert.equal(twice, "expected one shop:sales:order:placed event and found 2: the outbox holds 2 x shop:sales:order:placed, 1 x shop:sales:order:cancelled");
    assert.doesNotMatch(twice, /hunter2/);
    assert.match(await message(assertNoneEmitted(iso.db, CANCELLED)), /expected no shop:sales:order:cancelled event and found 1/);
    assert.match(await message(assertNoneEmitted(iso.db)), /expected no event and found 3/);
    assert.deepEqual((await emittedEvents(iso.db)).map((e) => e.subject), ["sales.order.ord_1", "sales.order.ord_2", "sales.order.ord_1"]);
  });

  it("fails with the database's answer when there is no outbox", async () => {
    assert.ok((await iso.db.execute("DROP TABLE outbox_messages")).ok);
    await assert.rejects(emittedEvents(iso.db), /the outbox could not be read/);
  });
});

interface Thing {
  readonly id: string;
  readonly name: string;
}

/** A repository whose rules can be broken one at a time. */
function things(broken?: "version" | "client" | "find" | "count" | "start" | "next" | "kept"): Repository<Thing, string> {
  const where = `id = $1${broken === "client" ? " AND $2 <> ''" : " AND client_id = $2"}${broken === "version" ? " AND $3 > 0" : " AND version = $3"}`;
  return {
    async find(db, client, id) {
      const r = await db.query(`SELECT * FROM things WHERE id = $1 AND ${broken === "find" ? "$2 <> ''" : "client_id = $2"}`, [id, client]);
      if (!r.ok) return r;
      const [row] = r.value.rows;
      return ok(row === undefined ? undefined : loaded(ClientId.of(String(row["client_id"])), Number(row["version"]), { id, name: String(row["name"]) }));
    },
    async insert(tx, client, t) {
      const r = await tx.execute("INSERT INTO things (id, client_id, version, name) VALUES ($1, $2, $3, $4)", [t.id, client, broken === "start" ? 3 : 1, t.name]);
      return r.ok ? ok(undefined) : r;
    },
    async update(tx, client, t, { expected, next }) {
      const r = await tx.execute(`UPDATE things SET name = $4, version = $5 WHERE ${where}`, [t.id, client, expected, t.name, broken === "next" ? expected : next]);
      return r.ok && broken === "count" ? ok(1) : r;
    },
    async delete(tx, client, t, { expected }) {
      const r = await tx.execute(`DELETE FROM things WHERE ${where}${broken === "kept" ? " AND false" : ""}`, [t.id, client, expected]);
      return r.ok && broken === "count" ? ok(1) : r;
    },
  };
}

describe("the repository contract", () => {
  let n = 0;
  const cases = (broken?: Parameters<typeof things>[0], db: () => Db = () => iso.db) =>
    buildRepositoryContractCases({
      name: "things",
      repository: things(broken),
      db,
      create: () => {
        const id = `t${++n}`;
        return { id, aggregate: { id, name: "first" } };
      },
      change: (t) => ({ ...t, name: "second" }),
    });
  beforeEach(async () => {
    assert.ok((await iso.db.execute("CREATE TABLE things (id TEXT PRIMARY KEY, client_id TEXT NOT NULL, version INT NOT NULL, name TEXT NOT NULL)")).ok);
  });

  for (const c of cases()) it(c.name, () => c.run());

  it("reports every way a repository breaks it", async () => {
    const reported: Record<string, number[]> = {};
    for (const broken of ["version", "client", "find", "count", "start", "next", "kept"] as const) {
      reported[broken] = [];
      for (const [i, c] of cases(broken).entries()) {
        await c.run().catch((e: unknown) => {
          assert.ok(e instanceof assert.AssertionError, String(e));
          reported[broken]?.push(i);
        });
      }
    }
    assert.deepEqual(reported, { version: [3], client: [4], find: [1], count: [3, 4], start: [0, 2, 3, 4, 5], next: [2], kept: [5] });
  });
});
