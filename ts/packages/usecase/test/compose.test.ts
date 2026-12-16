import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ClientId,
  CorrelationId,
  Ids,
  PrincipalId,
  createContext,
  err,
  eventTypeCode,
  ok,
  permission,
  useCaseName,
} from "@seroni/core";
import type { Db, DbClient, DbError, Tx } from "@seroni/db";
import { FakeClock } from "@seroni/testing";
import {
  Events,
  Grant,
  UseCaseRunner,
  andPlan,
  auditNone,
  command,
  committed,
  freshFor,
  noChange,
  requirePermission,
  retryOnConflict,
  save,
  validationUseCaseError,
  type AuditRow,
  type Authorized,
  type DomainEvent,
  type OutboxSink,
  type Repository,
  type UseCase,
} from "../src/index.ts";

interface Item {
  readonly id: string;
  readonly name: string;
}

function makeInMemoryDb(failCommitOnce = false): { db: Db; commits: number; rollbacks: number } {
  const state = { commits: 0, rollbacks: 0, failedOnce: false };
  const fakeTx = {
    query: async () => ok({ rows: [], rowCount: 0 }),
    execute: async () => ok({ rowCount: 1 }),
    execSimple: async () => ok(undefined),
    commit: async () => {
      if (failCommitOnce && !state.failedOnce) {
        state.failedOnce = true;
        return err({ kind: "serialization", message: "40001" } as DbError);
      }
      state.commits++;
      return ok(undefined);
    },
    rollback: async () => {
      state.rollbacks++;
      return ok(undefined);
    },
  };
  const client: DbClient = {
    query: async () => ok({ rows: [], rowCount: 0 }),
    execute: async () => ok({ rowCount: 1 }),
    execSimple: async () => ok(undefined),
    begin: async () => ok(fakeTx as unknown as Awaited<ReturnType<DbClient["begin"]>> extends { ok: true; value: infer V } ? V : never),
    close: async () => {},
  };
  const db: Db = {
    name: "main",
    _client: client,
    query: client.query,
    execute: client.execute,
    execSimple: client.execSimple,
  } as unknown as Db;
  return {
    db,
    get commits() {
      return state.commits;
    },
    get rollbacks() {
      return state.rollbacks;
    },
  };
}

describe("Seroni TS Plan composition & runner-owned conflict policy", () => {
  const clock = new FakeClock();
  const ids = new Ids(clock);
  const events = new Events(ids, clock);
  const FIRST = eventTypeCode("test:compose:first:created");
  const SECOND = eventTypeCode("test:compose:second:created");
  const SUB_PERM = permission("test:second:write");

  const ctx = createContext({
    client: ClientId.of("acme"),
    correlation: CorrelationId.of("corr-1"),
    principal: { id: PrincipalId.of("usr_1"), kind: "user", permissions: [] },
  });

  it("composes two use cases via runner.plan + andPlan in one transaction with one audit row", async () => {
    const written: Array<{ id: string; name: string }> = [];
    const emitted: DomainEvent[] = [];
    const audits: AuditRow[] = [];

    const repo: Repository<Item, string> = {
      entityType: "Item",
      async insert(_tx: Tx, _client: ClientId, agg: Item) {
        written.push(agg);
        return ok(undefined);
      },
      async update() {
        return ok(1);
      },
      async delete() {
        return ok(1);
      },
    };

    const sink: OutboxSink = {
      async writeEvents(_tx, _ctx, evs) {
        emitted.push(...evs);
        return ok(undefined);
      },
      async writeDispatchJobs() {
        return ok(undefined);
      },
      async writeAudit(_tx, _ctx, row) {
        audits.push(row);
        return ok(undefined);
      },
    };

    const mem = makeInMemoryDb();
    const runner = new UseCaseRunner({ db: mem.db, sink, clock, ids });

    const createFirst: UseCase<{ id: string; name: string }, DomainEvent> = {
      name: useCaseName("create-first"),
      authorize: () => ok(Grant.public()),
      auditData: auditNone(),
      async execute(c, auth) {
        const cmd = command(auth);
        const ev = events.of(c, FIRST, cmd.id, { id: cmd.id, name: cmd.name });
        return ok(save(freshFor(c, { id: cmd.id, name: cmd.name }), repo, ev));
      },
    };

    const createSecond: UseCase<{ id: string; name: string }, DomainEvent> = {
      name: useCaseName("create-second"),
      validate(_c, cmd) {
        if (!cmd.name) return err(validationUseCaseError("NAME_REQUIRED", "name required"));
        return ok(undefined);
      },
      authorize: (c) => requirePermission(c, SUB_PERM),
      auditData: auditNone(),
      async execute(c, auth) {
        const cmd = command(auth);
        if (cmd.name === "skip") return ok(noChange("skipped"));
        const ev = events.of(c, SECOND, cmd.id, { id: cmd.id, name: cmd.name });
        return ok(save(freshFor(c, { id: cmd.id, name: cmd.name }), repo, ev));
      },
    };

    const createPair: UseCase<{ a: string; b: string }, DomainEvent> = {
      name: useCaseName("create-pair"),
      authorize: () => ok(Grant.public()),
      auditData: auditNone(),
      async execute(c, auth) {
        const cmd = command(auth);
        const d1 = await runner.plan(createFirst, c, auth, { id: "i1", name: cmd.a });
        if (!d1.ok || d1.value.kind !== "plan") return d1;
        const enriched = `${String(d1.value.primaryEvent.data["name"])}-${cmd.b}`;
        const d2 = await runner.plan(createSecond, c, auth, {
          id: "i2",
          name: cmd.b === "skip" ? "skip" : enriched,
        });
        if (!d2.ok) return d2;
        return ok(andPlan(d1.value, d2.value));
      },
    };

    const res = await runner.run(createPair, ctx, { a: "alpha", b: "child" });
    assert.equal(res.ok, true, res.ok ? "" : JSON.stringify(res.error));
    if (!res.ok) return;
    assert.equal(committed(res.value).type, FIRST);
    assert.equal(mem.commits, 1);
    assert.deepEqual(written, [
      { id: "i1", name: "alpha" },
      { id: "i2", name: "alpha-child" },
    ]);
    assert.equal(emitted.length, 2);
    assert.equal(emitted[0]?.type, FIRST);
    assert.equal(emitted[1]?.type, SECOND);
    assert.equal(audits.length, 1);
    assert.equal(audits[0]?.operation, "create-pair");

    // Merging NoChange into a Plan keeps only the first write
    written.length = 0;
    const resSkip = await runner.run(createPair, ctx, { a: "solo", b: "skip" });
    assert.equal(resSkip.ok, true);
    assert.deepEqual(written, [{ id: "i1", name: "solo" }]);

    // Forged Authorized fails closed on runner.plan(...)
    const forged = await runner.plan(createSecond, ctx, {} as Authorized<unknown>, { id: "x", name: "y" });
    assert.equal(forged.ok, false);
    if (!forged.ok) assert.equal(forged.error.kind, "AUTHORIZATION");

    // planAuthorized enforces the sub-use-case's own authorize check
    const denied = await runner.planAuthorized(createSecond, ctx, { id: "x", name: "y" });
    assert.equal(denied.ok, false);
    if (!denied.ok) assert.equal(denied.error.code, "FORBIDDEN");
  });

  it("retries via RunOptions.conflict when commit hits serialization conflict", async () => {
    const mem = makeInMemoryDb(true);
    const sink: OutboxSink = {
      async writeEvents() { return ok(undefined); },
      async writeDispatchJobs() { return ok(undefined); },
      async writeAudit() { return ok(undefined); },
    };
    const runner = new UseCaseRunner({
      db: mem.db,
      sink,
      clock,
      ids,
      sleep: async () => true,
    });
    const repo: Repository<Item, string> = {
      async insert() { return ok(undefined); },
      async update() { return ok(1); },
      async delete() { return ok(1); },
    };
    let attempts = 0;
    const uc: UseCase<string, DomainEvent> = {
      name: useCaseName("retry-me"),
      authorize: () => ok(Grant.public()),
      auditData: auditNone(),
      async execute(c, auth) {
        attempts++;
        const id = command(auth);
        return ok(save(freshFor(c, { id, name: "n" }), repo, events.of(c, FIRST, id, { id })));
      },
    };
    const res = await runner.run(uc, ctx, "r1", { conflict: retryOnConflict(3, 1) });
    assert.equal(res.ok, true, res.ok ? "" : JSON.stringify(res.error));
    assert.equal(attempts, 2);
    assert.equal(mem.rollbacks, 1);
    assert.equal(mem.commits, 1);
  });
});
