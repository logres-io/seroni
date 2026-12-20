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
  type Context,
  type Logger,
} from "@seroni/core";
import type { Db, SqlClient, DbError, Tx } from "@seroni/db";
import { FakeClock } from "@seroni/testing";
import {
  Events,
  Grant,
  UseCaseRunner,
  andAppend,
  andPlan,
  andSave,
  planAuditSubject,
  andStep,
  businessRuleError,
  emit,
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
  type ModuleStep,
  type OutboxSink,
  type Plan,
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
    execute: async () => ok(1),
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
  const client = {
    query: async () => ok({ rows: [], rowCount: 0 }),
    execute: async () => ok(1),
    execSimple: async () => ok(undefined),
    begin: async () => ok(fakeTx as unknown as Awaited<ReturnType<SqlClient["begin"]>> extends { ok: true; value: infer V } ? V : never),
    close: async () => {},
  } satisfies Partial<SqlClient>;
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
    if (!denied.ok) assert.deepEqual(
      [denied.error.code, denied.error.message],
      ["PERMISSION_REQUIRED", "The permission test:second:write is required."],
    );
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

  describe("module steps (write-path contract section 7)", () => {
    const repo: Repository<Item, string> = {
      entityType: "Item",
      async insert() { log.push("insert"); return ok(undefined); },
      async update() { return ok(1); },
      async delete() { return ok(1); },
    };
    const log: string[] = [];
    const audits: AuditRow[] = [];
    const sink: OutboxSink = {
      async writeEvents() { log.push("events"); return ok(undefined); },
      async writeDispatchJobs() { log.push("jobs"); return ok(undefined); },
      async writeAudit(_tx, _ctx, row) { log.push("audit"); audits.push(row); return ok(undefined); },
    };

    async function runWith(steps: readonly ModuleStep[], withSave = false, conflict = false) {
      log.length = 0;
      audits.length = 0;
      const mem = makeInMemoryDb(conflict);
      const errors: Array<{ msg: string; fields: Record<string, unknown> }> = [];
      const logger = {
        debug() {}, info() {}, warn() {},
        error(msg: string, fields: Record<string, unknown>) { errors.push({ msg, fields }); },
      } as unknown as Logger;
      const runner = new UseCaseRunner({ db: mem.db, sink, clock, ids, logger, sleep: async () => true });
      const uc: UseCase<string, DomainEvent> = {
        name: useCaseName("with-steps"),
        authorize: () => ok(Grant.public()),
        auditData: auditNone(),
        async execute(c) {
          const ev = events.of(c, FIRST, "i1", {});
          const steps1 = steps.reduce((p, s) => andStep(p, s), emit(ev));
          return ok(
            withSave
              ? andPlan(steps1, save(freshFor(c, { id: "saved-1", name: "n" }), repo, events.of(c, SECOND, "saved-1", {})))
              : steps1,
          );
        },
      };
      const res = await runner.run(uc, ctx, "x", { conflict: retryOnConflict(3, 1) });
      return { res, mem, errors };
    }
    const step = (name: string, over: Partial<ModuleStep> = {}): ModuleStep => ({
      client: ctx.client,
      async write() { log.push(name); return ok(undefined); },
      afterCommit() { log.push(`${name}:after`); },
      ...over,
    });

    it("writes every step in plan order, pushes too, before the events, and calls back after the commit", async () => {
      const { res, mem } = await runWith([step("push", { stage: "push" }), step("a"), step("b")], true);
      assert.equal(res.ok, true);
      assert.equal(mem.commits, 1);
      assert.deepEqual(log, ["push", "a", "b", "insert", "events", "audit", "push:after", "a:after", "b:after"]);
    });

    it("is not the audit subject without an auditEntity, also when a plan with an aggregate is merged after it", async () => {
      await runWith([step("a")], true);
      assert.deepEqual(audits.map((a) => [a.entityType, a.entityId]), [["Item", "saved-1"]]);
      await runWith([step("a")]);
      assert.deepEqual(audits.map((a) => a.entityId), ["i1"]);
    });

    it("the audit row names the aggregate by its own id when the repository does not, not by the event's subject", () => {
      const about = events.of(ctx, FIRST, "another-record", {});
      assert.equal(save(freshFor(ctx, { id: "s1", name: "n" }), repo, about).auditEntityId, "s1");
      const named = { ...repo, entityId: (i: Item) => `item-${i.id}` };
      assert.equal(save(freshFor(ctx, { id: "s1", name: "n" }), named, about).auditEntityId, "item-s1");
      const anonymous = repo as unknown as Repository<{ name: string }, string>;
      assert.equal(save(freshFor(ctx, { name: "n" }), anonymous, about).auditEntityId, "another-record");
    });

    const named = (type: string, id: string): ModuleStep => step(`${type}-${id}`, { auditEntity: { type, id } });
    const aggregate = (c: Context) => save(freshFor(c, { id: "s1", name: "n" }), repo, events.of(c, SECOND, "s1", {}));

    async function auditOf(build: (c: Context) => Plan<DomainEvent>) {
      log.length = 0;
      audits.length = 0;
      const runner = new UseCaseRunner({ db: makeInMemoryDb().db, sink, clock, ids, sleep: async () => true });
      const uc: UseCase<string, DomainEvent> = {
        name: useCaseName("with-steps"),
        authorize: () => ok(Grant.public()),
        auditData: auditNone(),
        async execute(c) { return ok(build(c)); },
      };
      const res = await runner.run(uc, ctx, "x");
      return { res, audit: audits.map((a) => [a.entityType, a.entityId]) };
    }

    it("is the audit subject when it names its record and the plan has no aggregate write; the first naming step wins", async () => {
      const run = named("LongRun", "lr_1");
      const later = named("Other", "o_1");
      await runWith([step("plain"), run, later]);
      assert.deepEqual(audits.map((a) => [a.entityType, a.entityId, a.operation]), [["LongRun", "lr_1", "with-steps"]]);
      const merged = andPlan(emit(events.of(ctx, FIRST, "e1", {})), andStep(emit(events.of(ctx, FIRST, "e2", {})), run));
      assert.equal(planAuditSubject(merged).type, "LongRun");
    });

    it("an aggregate write is the audit subject whether a naming step is added before or after it", async () => {
      const run = named("LongRun", "lr_1");
      const ev = (c: Context) => events.of(c, FIRST, "i1", {});
      const expected = { audit: [["Item", "s1"]] };
      assert.deepEqual((await auditOf((c) => andStep(aggregate(c), run))).audit, expected.audit);
      assert.deepEqual((await auditOf((c) => andSave(andStep(emit(ev(c)), run), freshFor(c, { id: "s1", name: "n" }), repo))).audit, expected.audit);
      // through andPlan, in both orders
      assert.deepEqual((await auditOf((c) => andPlan(andStep(emit(ev(c)), run), aggregate(c)))).audit, expected.audit);
      assert.deepEqual((await auditOf((c) => andPlan(aggregate(c), andStep(emit(ev(c)), run)))).audit, expected.audit);
      assert.deepEqual((await auditOf((c) => andPlan(andStep(aggregate(c), run), andStep(emit(ev(c)), named("X", "x"))))).audit, expected.audit);
      // the first aggregate wins among aggregates
      const second = save(freshFor(ctx, { id: "s2", name: "n" }), repo, events.of(ctx, SECOND, "s2", {}));
      assert.deepEqual((await auditOf((c) => andPlan(andStep(emit(ev(c)), run), andPlan(aggregate(c), second)))).audit, expected.audit);
    });

    it("a use case with only a naming step is audited by that step, and with none by its event's subject", async () => {
      assert.deepEqual((await auditOf((c) => andStep(emit(events.of(c, FIRST, "i1", {})), named("LongRun", "lr_9")))).audit, [["LongRun", "lr_9"]]);
      assert.deepEqual((await auditOf((c) => andStep(emit(events.of(c, FIRST, "i1", {})), step("plain")))).audit, [["first", "i1"]]);
    });

    it("an append is allowed beside a naming step and refused beside a module step that names nothing", async () => {
      const appender = { async append() { return ok(undefined); } };
      const withAppend = (s: ModuleStep) => (c: Context) => andAppend(andStep(emit(events.of(c, FIRST, "i1", {})), s), "row", appender);
      const allowed = await auditOf(withAppend(named("LongRun", "lr_1")));
      assert.equal(allowed.res.ok, true);
      assert.deepEqual(allowed.audit, [["LongRun", "lr_1"]]);
      const refused = await auditOf(withAppend(step("plain")));
      assert.equal(refused.res.ok, false);
      assert.equal(!refused.res.ok && refused.res.error.code, "APPEND_ONLY_PLAN");
    });

    it("refuses a naming step with an empty type or id as INVALID_STATEMENT, before the transaction", async () => {
      for (const bad of [named("", "x"), named("LongRun", "")]) {
        const out = await runWith([bad]);
        assert.equal(out.res.ok, false);
        assert.equal(!out.res.ok && out.res.error.code, "INVALID_STATEMENT");
        assert.equal(out.mem.commits, 0);
        assert.deepEqual(log, []);
      }
    });

    it("returns a refusal from a write as the result, rolled back, not retried and not logged", async () => {
      const refused = businessRuleError("LIMIT_REACHED", "too many");
      const { res, mem, errors } = await runWith([step("a"), step("b", { write: async () => err(refused) })]);
      assert.deepEqual(res, err(refused));
      assert.equal(mem.rollbacks, 1);
      assert.equal(mem.commits, 0);
      assert.deepEqual(log, ["a"]);
      assert.deepEqual(errors, []);
    });

    it("maps a database error by its stage, and retries a serialization failure", async () => {
      const broken: DbError = { kind: "other", message: "boom" };
      const a = await runWith([step("a", { write: async () => err(broken) })]);
      assert.equal(!a.res.ok && a.res.error.code, "PERSIST");
      const p = await runWith([step("p", { stage: "push", write: async () => err(broken) })]);
      assert.equal(!p.res.ok && p.res.error.code, "PUSH");
      assert.equal(p.errors.length, 1);
      assert.ok(!p.res.ok && !p.res.error.message.includes("boom"));

      const retried = await runWith([step("a")], false, true);
      assert.equal(retried.res.ok, true);
      assert.deepEqual(log, ["a", "events", "audit", "a", "events", "audit", "a:after"]);
    });

    it("refuses before the transaction: a failing check, and another client's step", async () => {
      const bad = { kind: "INTERNAL", httpStatus: 500, code: "INVALID_PUSH", message: "m", details: {} } as const;
      const c = await runWith([step("a", { check: () => err(bad) })]);
      assert.equal(!c.res.ok && c.res.error.code, "INVALID_PUSH");
      assert.equal(c.errors.length, 1);
      const x = await runWith([step("a", { client: ClientId.of("globex") })]);
      assert.equal(!x.res.ok && x.res.error.code, "CROSS_CLIENT_WRITE");
      assert.deepEqual(log, []);
      assert.equal(c.mem.rollbacks + x.mem.rollbacks, 0);
    });

    it("stays committed when an after-commit function throws, and runs the next one", async () => {
      const { res, errors } = await runWith([
        step("a", { afterCommit() { throw new Error("late"); } }),
        step("b"),
      ]);
      assert.equal(res.ok, true);
      assert.equal(log.at(-1), "b:after");
      assert.equal(errors.length, 1);
    });
  });
});
