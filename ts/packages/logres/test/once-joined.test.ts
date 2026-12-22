import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ClientId, CorrelationId, Ids, PrincipalId, createContext, err, eventTypeCode, ok, useCaseName, type Result } from "@seroni/core";
import { runMigrations, type Tx } from "@seroni/db";
import { FakeClock, acquireTestPostgres, createIsolatedDatabase, type IsolatedDatabase } from "@seroni/testing";
import {
  Events,
  Grant,
  OUTBOX_MIGRATION_SET,
  UseCaseRunner,
  andStep,
  auditNone,
  emit,
  type DomainEvent,
  type OutboxSink,
  type UseCase,
} from "@seroni/usecase";
import { LOGRES_MIGRATION_SET, runDispatchOnce } from "../src/index.ts";

// A use case joined to the transaction of a dispatch `once` (write-path contract section 4a item 7):
// its after-commit function runs after `once` commits, and not when the work fails.

let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
let iso: IsolatedDatabase;
before(async () => {
  pg = await acquireTestPostgres();
  iso = await createIsolatedDatabase(pg.baseUrl);
  const mig = await runMigrations(iso.db, [LOGRES_MIGRATION_SET, OUTBOX_MIGRATION_SET]);
  assert.equal(mig.ok, true);
});
after(async () => {
  await iso?.drop();
  pg?.release();
});

const clock = FakeClock.atIso("2026-12-20T12:00:00Z");
const ids = new Ids(clock);
const events = new Events(ids, clock);
const ctx = createContext({
  client: ClientId.of("acme"),
  correlation: CorrelationId.of("corr-once"),
  principal: { id: PrincipalId.of("usr_1"), kind: "user", permissions: [] },
});
const sink: OutboxSink = {
  writeEvents: async () => ok(undefined),
  writeDispatchJobs: async () => ok(undefined),
  writeAudit: async () => ok(undefined),
};

describe("a use case joined to a dispatch once", () => {
  function notify(log: string[]): UseCase<{ n: string }, DomainEvent> {
    return {
      name: useCaseName("notify"),
      auditData: auditNone(),
      authorize: () => ok(Grant.public()),
      async execute(c) {
        const ev = events.of(c, eventTypeCode("things:stock:thing:changed"), "t1", {});
        return ok(
          andStep(emit(ev), {
            client: c.client,
            async afterCommit() {
              log.push("after");
            },
          }),
        );
      },
    };
  }

  it("runs its after-commit function after the once commits, not when it resolves the run", async () => {
    const log: string[] = [];
    const runner = new UseCaseRunner({ db: iso.db, sink, clock, ids });
    const res = await runDispatchOnce(iso.db, "projector", "dj_joined_ok", async (tx) => {
      const run = await runner.runJoined(notify(log), ctx, { n: "1" }, tx);
      assert.equal(run.ok, true);
      assert.deepEqual(log, [], "the run has resolved and the owner has not committed");
      return ok("done");
    });
    assert.equal(res.ok && res.value.kind, "ran");
    assert.deepEqual(log, ["after"]);
  });

  it("never runs it when the once's work throws", async () => {
    const log: string[] = [];
    const runner = new UseCaseRunner({ db: iso.db, sink, clock, ids });
    await assert.rejects(
      runDispatchOnce(iso.db, "projector", "dj_joined_fail", async (tx) => {
        const run = await runner.runJoined(notify(log), ctx, { n: "2" }, tx);
        assert.equal(run.ok, true);
        throw new Error("the handler failed");
      }),
      /the handler failed/,
    );
    assert.deepEqual(log, []);
  });
});

describe("a dispatch once whose work failed", () => {
  it("rolls back an err, record included, returns it, and runs the work again", async () => {
    const made = await iso.db.execute("CREATE TABLE once_effects (x text NOT NULL)");
    assert.equal(made.ok, true);
    const rows = async (sql: string): Promise<unknown> => {
      const res = await iso.db.query(sql);
      return res.ok ? res.value.rows[0]?.["n"] : res;
    };
    let closed = true;
    const work = async (tx: Tx): Promise<Result<string, { readonly kind: "period-closed" }>> => {
      const wrote = await tx.execute("INSERT INTO once_effects VALUES ('partial')");
      assert.equal(wrote.ok, true);
      return closed ? err({ kind: "period-closed" }) : ok("done");
    };
    assert.deepEqual(await runDispatchOnce(iso.db, "projector", "dj_err", work), err({ kind: "period-closed" }));
    assert.equal(await rows("SELECT count(*)::int AS n FROM once_effects"), 0);
    assert.equal(await rows("SELECT count(*)::int AS n FROM fw_dispatch_once WHERE job_id = 'dj_err'"), 0);

    closed = false;
    assert.deepEqual(await runDispatchOnce(iso.db, "projector", "dj_err", work), ok({ kind: "ran", value: "done" }));
    assert.deepEqual(await runDispatchOnce(iso.db, "projector", "dj_err", work), ok({ kind: "already-done" }));
    assert.equal(await rows("SELECT count(*)::int AS n FROM once_effects"), 1);
  });
});
