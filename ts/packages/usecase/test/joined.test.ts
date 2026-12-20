import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
  ClientId,
  CorrelationId,
  Ids,
  PrincipalId,
  createContext,
  err,
  eventTypeCode,
  ok,
  useCaseName,
  type Logger,
  type Result,
} from "@seroni/core";
import { createDbHandle, openTx, withTransaction, type Db, type DbError, type OwnedTx, type Tx } from "@seroni/db";
import { createSqlClient } from "@seroni/runtime";
import { FakeClock, acquireTestPostgres, createIsolatedDatabase, type IsolatedDatabase } from "@seroni/testing";
import {
  Events,
  command,
  Grant,
  UseCaseRunner,
  andStep,
  auditNone,
  authorizationError,
  loaded,
  mapLoaded,
  noChange,
  notFoundError,
  save,
  type DomainEvent,
  type Loaded,
  type ModuleStep,
  type OutboxSink,
  type Repository,
  type RunOutcome,
  type UseCase,
  type UseCaseError,
} from "../src/index.ts";

// Joined runs (write-path contract section 4a, amended 2026-12-20): the savepoint comes first, reads
// join the caller's transaction, no second connection is taken, and the after-commit functions wait
// for the caller's commit.

interface Thing {
  readonly id: string;
  readonly name: string;
}

interface EditCmd {
  readonly id: string;
  readonly name: string;
}

const CHANGED = eventTypeCode("things:stock:thing:changed");

let postgres: Awaited<ReturnType<typeof acquireTestPostgres>>;
let iso: IsolatedDatabase;
before(async () => {
  postgres = await acquireTestPostgres();
  iso = await createIsolatedDatabase(postgres.baseUrl, createSqlClient);
  const ddl = await iso.client.execSimple(
    "CREATE TABLE thing (id TEXT PRIMARY KEY, client_id TEXT NOT NULL, version BIGINT NOT NULL, name TEXT NOT NULL)",
  );
  assert.equal(ddl.ok, true);
});
after(async () => {
  await iso?.drop();
  postgres?.release();
});

const clock = new FakeClock();
const ids = new Ids(clock);
const events = new Events(ids, clock);
const ctx = createContext({
  client: ClientId.of("acme"),
  correlation: CorrelationId.of("corr-joined"),
  principal: { id: PrincipalId.of("usr_1"), kind: "user", permissions: [] },
});

interface LogLine {
  readonly level: string;
  readonly msg: string;
  readonly fields: Record<string, unknown>;
}

function newLogger(): { readonly logger: Logger; readonly lines: LogLine[] } {
  const lines: LogLine[] = [];
  const line = (level: string) => (msg: string, fields: Record<string, unknown> = {}) => {
    lines.push({ level, msg, fields });
  };
  const logger = { debug() {}, info: line("info"), warn: line("warn"), error: line("error") } as unknown as Logger;
  return { logger, lines };
}

const sink: OutboxSink = {
  async writeEvents() {
    return ok(undefined);
  },
  async writeDispatchJobs() {
    return ok(undefined);
  },
  async writeAudit() {
    return ok(undefined);
  },
};

const repo: Repository<Thing, string> = {
  entityType: "Thing",
  async find(target, client, id) {
    const res = await target.query("SELECT id, client_id, version, name FROM thing WHERE id = $1 AND client_id = $2", [id, client]);
    if (!res.ok) return res;
    const r = res.value.rows[0];
    if (r === undefined) return ok(undefined);
    return ok(loaded(ClientId.of(String(r["client_id"])), Number(r["version"]), { id: String(r["id"]), name: String(r["name"]) }));
  },
  async insert(tx, client, t) {
    const r = await tx.execute("INSERT INTO thing (id, client_id, version, name) VALUES ($1, $2, 1, $3)", [t.id, client, t.name]);
    return r.ok ? ok(undefined) : r;
  },
  async update(tx, client, t, check) {
    return tx.execute("UPDATE thing SET version = $1, name = $2 WHERE id = $3 AND client_id = $4 AND version = $5", [
      check.next,
      t.name,
      t.id,
      client,
      check.expected,
    ]);
  },
  async delete(tx, client, t, check) {
    return tx.execute("DELETE FROM thing WHERE id = $1 AND client_id = $2 AND version = $3", [t.id, client, check.expected]);
  },
};

interface EditOptions {
  /** What `load` runs on the connection it is handed, instead of the record's own read. */
  readonly loadSql?: string;
  /** What `execute` runs on the connection it is handed before it plans. */
  readonly executeSql?: string;
  readonly refuseLoaded?: boolean;
  readonly unchanged?: boolean;
  readonly steps?: readonly ModuleStep[];
  readonly seen?: string[];
}

/** Edits the name of a thing: load it, plan an update, and add the given module steps. */
function edit(opts: EditOptions = {}): UseCase<EditCmd, DomainEvent, Loaded<Thing>> {
  return {
    name: useCaseName("edit-thing"),
    auditData: auditNone(),
    authorize: () => ok(Grant.public()),
    async load(c, cmd, target) {
      opts.seen?.push("load");
      if (opts.loadSql !== undefined) {
        const r = await target.query(opts.loadSql);
        if (!r.ok) return r;
      }
      return repo.find!(target, c.client, command(cmd).id);
    },
    whenMissing: () => notFoundError("THING_NOT_FOUND", "There is no such thing."),
    authorizeLoaded() {
      opts.seen?.push("authorizeLoaded");
      return opts.refuseLoaded === true ? err(authorizationError("LOCKED", "locked")) : ok(Grant.public());
    },
    async execute(c, cmd, target, found) {
      opts.seen?.push("execute");
      if (opts.executeSql !== undefined) {
        const r = await target.query(opts.executeSql);
        if (!r.ok) return r;
      }
      if (opts.unchanged === true) return ok(noChange("nothing to do"));
      const updated = mapLoaded(found, (t) => ({ ...t, name: command(cmd).name }));
      const ev = events.of(c, CHANGED, found.value.id, { id: found.value.id });
      let plan = save(updated, repo, ev);
      for (const s of opts.steps ?? []) plan = andStep(plan, s);
      return ok(plan);
    },
  };
}

function runner(db: Db = iso.db): { readonly runner: UseCaseRunner; readonly lines: LogLine[] } {
  const { logger, lines } = newLogger();
  return { runner: new UseCaseRunner({ db, sink, clock, ids, logger, sleep: async () => true }), lines };
}

async function reset(): Promise<void> {
  assert.equal((await iso.client.execSimple("TRUNCATE TABLE thing")).ok, true);
}

async function insertThing(target: Db | Tx, id: string, name: string): Promise<void> {
  const r = await target.execute("INSERT INTO thing (id, client_id, version, name) VALUES ($1, 'acme', 1, $2)", [id, name]);
  assert.equal(r.ok, true);
}

async function things(target: Db | Tx = iso.db): Promise<string[]> {
  const r = await target.query("SELECT id, version, name FROM thing ORDER BY id");
  assert.equal(r.ok, true);
  return r.ok ? r.value.rows.map((row) => `${row["id"]}|${row["version"]}|${row["name"]}`) : [];
}

async function opened(db: Db = iso.db): Promise<OwnedTx> {
  const r = await openTx(db);
  assert.equal(r.ok, true);
  if (!r.ok) throw new Error("no transaction");
  return r.value;
}

/** The caller's transaction with every statement it is asked to run written to `log`. */
function recording(tx: OwnedTx, log: string[]): OwnedTx {
  return {
    ...tx,
    query: (s, p) => {
      log.push(s);
      return tx.query(s, p);
    },
    execute: (s, p) => {
      log.push(s);
      return tx.execute(s, p);
    },
    execSimple: (s) => {
      log.push(s);
      return tx.execSimple(s);
    },
  };
}

const failed = (r: Result<RunOutcome<DomainEvent>, UseCaseError>): UseCaseError => {
  assert.equal(r.ok, false);
  return (r as { error: UseCaseError }).error;
};

describe("a joined run reads inside the caller's transaction (contract 4a item 5)", () => {
  it("loads a row the caller inserted earlier in the same transaction", async () => {
    await reset();
    const tx = await opened();
    await insertThing(tx, "mine", "callers");
    const { runner: r } = runner();
    const res = await r.runJoined(edit(), ctx, { id: "mine", name: "washer" }, tx);
    assert.equal(res.ok, true);
    assert.deepEqual(await things(), []); // nobody else sees any of it yet
    assert.equal((await tx.commit()).ok, true);
    assert.deepEqual(await things(), ["mine|2|washer"]);
  });

  it("lets two joined runs edit one record in one transaction: the second finds the version the first left", async () => {
    await reset();
    await insertThing(iso.db, "t1", "bolt");
    const tx = await opened();
    const { runner: r } = runner();
    assert.equal((await r.runJoined(edit(), ctx, { id: "t1", name: "washer" }, tx)).ok, true);
    assert.equal((await r.runJoined(edit(), ctx, { id: "t1", name: "nut" }, tx)).ok, true);
    assert.equal((await tx.commit()).ok, true);
    assert.deepEqual(await things(), ["t1|3|nut"]);
  });
});

describe("the savepoint comes first (contract 4a item 2)", () => {
  it("is taken before load and before execute reads anything", async () => {
    await reset();
    await insertThing(iso.db, "t1", "bolt");
    const tx = await opened();
    const log: string[] = [];
    const { runner: r } = runner();
    const res = await r.runJoined(edit({ executeSql: "SELECT 'in-execute'" }), ctx, { id: "t1", name: "washer" }, recording(tx, log));
    assert.equal(res.ok, true);
    const savepoint = log.findIndex((s) => s.startsWith("SAVEPOINT"));
    const load = log.findIndex((s) => s.includes("FROM thing WHERE id"));
    const execute = log.indexOf("SELECT 'in-execute'");
    const release = log.findIndex((s) => s.startsWith("RELEASE SAVEPOINT"));
    assert.ok(savepoint >= 0 && savepoint < load, `SAVEPOINT before load: ${JSON.stringify(log)}`);
    assert.ok(load < execute && execute < release, `load, execute, then the release: ${JSON.stringify(log)}`);
    await tx.rollback();
  });

  it("takes no savepoint when validate or authorize refuses, and touches no database", async () => {
    await reset();
    const tx = await opened();
    const log: string[] = [];
    const { runner: r } = runner();
    const refusing: UseCase<EditCmd, DomainEvent> = {
      name: useCaseName("refusing"),
      auditData: auditNone(),
      authorize: () => err(authorizationError("NOPE", "no")),
      execute: async () => ok(noChange("never")),
    };
    const res = await r.runJoined(refusing, ctx, { id: "x", name: "y" }, recording(tx, log));
    assert.equal(failed(res).kind, "AUTHORIZATION");
    assert.deepEqual(log, []);
    await tx.rollback();
  });

  for (const [name, opts, kind] of [
    ["a refusal by authorizeLoaded", { refuseLoaded: true }, "AUTHORIZATION"],
    ["a use case that changes nothing", { unchanged: true }, "no-change"],
    ["a plan whose own write fails", { steps: [{ client: ctx.client, write: async () => err({ kind: "other", message: "boom" } as DbError) }] }, "INTERNAL"],
  ] as const) {
    it(`rolls ${name} back to the savepoint, keeps the caller's earlier work and leaves the transaction usable`, async () => {
      await reset();
      const tx = await opened();
      await insertThing(tx, "mine", "callers");
      const log: string[] = [];
      const { runner: r } = runner();
      const res = await r.runJoined(edit(opts), ctx, { id: "mine", name: "washer" }, recording(tx, log));
      if (kind === "no-change") assert.equal(res.ok && res.value.kind, "no-change");
      else assert.equal(failed(res).kind, kind);
      assert.ok(log.some((s) => s.startsWith("ROLLBACK TO SAVEPOINT")), JSON.stringify(log));
      assert.ok(log.some((s) => s.startsWith("RELEASE SAVEPOINT")));
      assert.deepEqual(await things(tx), ["mine|1|callers"]);
      assert.equal((await r.runJoined(edit(), ctx, { id: "mine", name: "washer" }, tx)).ok, true);
      assert.equal((await tx.commit()).ok, true);
      assert.deepEqual(await things(), ["mine|2|washer"]);
    });
  }
});

describe("a read that fails in a joined run (contract 4a item 3)", () => {
  for (const where of ["load", "execute"] as const) {
    it(`in ${where} rolls back to the savepoint: the caller's transaction is not aborted and a following joined run succeeds`, async () => {
      await reset();
      const tx = await opened();
      await insertThing(tx, "mine", "callers");
      const { runner: r, lines } = runner();
      const broken = where === "load" ? { loadSql: "SELECT * FROM no_such_table" } : { executeSql: "SELECT * FROM no_such_table" };
      const res = await r.runJoined(edit(broken), ctx, { id: "mine", name: "washer" }, tx);
      const e = failed(res);
      assert.deepEqual([e.kind, e.code], ["INTERNAL", where === "load" ? "LOAD" : "EXECUTE"]);
      assert.equal(lines.filter((l) => l.level === "error").length, 1);

      // PostgreSQL would answer "current transaction is aborted" here without the rollback to the savepoint
      assert.deepEqual(await things(tx), ["mine|1|callers"]);
      assert.equal((await r.runJoined(edit(), ctx, { id: "mine", name: "washer" }, tx)).ok, true);
      assert.equal((await tx.commit()).ok, true);
      assert.deepEqual(await things(), ["mine|2|washer"]);
    });
  }
});

describe("a joined run takes no second connection (contract 4a item 5)", () => {
  it("completes against a pool whose one connection is the caller's", async () => {
    await reset();
    await insertThing(iso.db, "t1", "bolt");
    const client = await createSqlClient({ url: iso.url, maxConnections: 1, connectTimeoutMs: 1500 });
    try {
      const small = createDbHandle("small", client);
      const tx = await opened(small);
      const { runner: r } = runner(small);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const limit = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), 5000);
      });
      const done = await Promise.race([r.runJoined(edit(), ctx, { id: "t1", name: "washer" }, tx), limit]);
      clearTimeout(timer);
      assert.notEqual(done, "timeout");
      assert.equal(typeof done === "string" ? false : done.ok, true);
      assert.equal((await tx.commit()).ok, true);
      assert.deepEqual(await things(), ["t1|2|washer"]);
    } finally {
      await client.close();
    }
  });
});

describe("after-commit functions wait for the caller's commit (contract 4a item 7)", () => {
  /** A module step that writes nothing and notes its after-commit function in `log`. */
  function noting(name: string, log: string[], over: Partial<ModuleStep> = {}): ModuleStep {
    return {
      client: ctx.client,
      async afterCommit() {
        log.push(`${name}:after`);
      },
      ...over,
    };
  }

  it("runs once, in the order the runs were applied, after the caller commits and not before", async () => {
    await reset();
    await insertThing(iso.db, "t1", "bolt");
    const log: string[] = [];
    const tx = await opened();
    const { runner: r } = runner();
    const seenByOthers: string[][] = [];
    const step = (n: string): ModuleStep =>
      noting(n, log, {
        async afterCommit() {
          // the commit is behind us: another connection sees the rows
          seenByOthers.push(await things());
          log.push(`${n}:after`);
        },
      });
    assert.equal((await r.runJoined(edit({ steps: [step("a1"), step("a2")] }), ctx, { id: "t1", name: "washer" }, tx)).ok, true);
    assert.equal((await r.runJoined(edit({ steps: [step("b")] }), ctx, { id: "t1", name: "nut" }, tx)).ok, true);
    assert.deepEqual(log, [], "nothing ran when the runs resolved");

    assert.equal((await tx.commit()).ok, true);
    assert.deepEqual(log, ["a1:after", "a2:after", "b:after"]);
    assert.deepEqual(seenByOthers, [["t1|3|nut"], ["t1|3|nut"], ["t1|3|nut"]]);
  });

  it("never runs when the caller rolls back", async () => {
    await reset();
    await insertThing(iso.db, "t1", "bolt");
    const log: string[] = [];
    const tx = await opened();
    const { runner: r } = runner();
    assert.equal((await r.runJoined(edit({ steps: [noting("a", log)] }), ctx, { id: "t1", name: "washer" }, tx)).ok, true);
    await tx.rollback();
    assert.deepEqual(log, []);
    assert.deepEqual(await things(), ["t1|1|bolt"]);
  });

  it("never runs for a run rolled back to its savepoint, and the caller's other runs still do", async () => {
    await reset();
    await insertThing(iso.db, "t1", "bolt");
    const log: string[] = [];
    const tx = await opened();
    const { runner: r } = runner();
    const failing = noting("lost", log, { write: async () => err({ kind: "other", message: "boom" } as DbError) });
    const lost = await r.runJoined(edit({ steps: [noting("lost-first", log), failing] }), ctx, { id: "t1", name: "washer" }, tx);
    assert.equal(lost.ok, false);
    assert.equal((await r.runJoined(edit({ steps: [noting("kept", log)] }), ctx, { id: "t1", name: "nut" }, tx)).ok, true);
    assert.equal((await tx.commit()).ok, true);
    assert.deepEqual(log, ["kept:after"]);
  });

  it("logs a function that throws at error and still runs the rest", async () => {
    await reset();
    await insertThing(iso.db, "t1", "bolt");
    const log: string[] = [];
    const tx = await opened();
    const { runner: r, lines } = runner();
    const boom = noting("boom", log, {
      afterCommit() {
        throw new Error("late");
      },
    });
    assert.equal((await r.runJoined(edit({ steps: [boom, noting("next", log)] }), ctx, { id: "t1", name: "washer" }, tx)).ok, true);
    assert.equal((await tx.commit()).ok, true);
    assert.deepEqual(log, ["next:after"]);
    const errors = lines.filter((l) => l.level === "error");
    assert.deepEqual(errors.map((l) => [l.msg, l.fields["usecase"]]), [["an after-commit function threw; the run stays committed", "edit-thing"]]);
  });

  it("drops them when the caller's commit fails", async () => {
    await reset();
    await insertThing(iso.db, "t1", "bolt");
    const log: string[] = [];
    const client = iso.client;
    const failingCommit: Db = {
      ...iso.db,
      _client: {
        ...client,
        async begin(isolation?: "read committed") {
          const b = await client.begin(isolation);
          if (!b.ok) return b;
          const raw = b.value;
          return ok({
            query: (s: string, p?: readonly never[]) => raw.query(s, p),
            execute: (s: string, p?: readonly never[]) => raw.execute(s, p),
            execSimple: (s: string) => raw.execSimple(s),
            rollback: () => raw.rollback(),
            async commit() {
              await raw.rollback();
              return err<DbError>({ kind: "other", message: "injected commit fault" });
            },
          });
        },
      },
    };
    const tx = await opened(failingCommit);
    const { runner: r } = runner();
    assert.equal((await r.runJoined(edit({ steps: [noting("a", log)] }), ctx, { id: "t1", name: "washer" }, tx)).ok, true);
    assert.equal((await tx.commit()).ok, false);
    assert.deepEqual(log, []);
  });

  it("keeps the run's own after-commit behaviour: before run resolves, after its own commit", async () => {
    await reset();
    await insertThing(iso.db, "t1", "bolt");
    const log: string[] = [];
    const { runner: r } = runner();
    const res = await r.run(edit({ steps: [noting("a", log)] }), ctx, { id: "t1", name: "washer" });
    assert.equal(res.ok, true);
    assert.deepEqual(log, ["a:after"]);
  });

  it("runs when the owner is withTransaction and the owner's work succeeds, and not when it fails", async () => {
    await reset();
    await insertThing(iso.db, "t1", "bolt");
    const log: string[] = [];
    const { runner: r } = runner();
    const onFailure = await withTransaction<void, DbError | string>(
      iso.db,
      async (tx) => {
        const res = await r.runJoined(edit({ steps: [noting("a", log)] }), ctx, { id: "t1", name: "washer" }, tx);
        assert.equal(res.ok, true);
        return err("the owner's work failed");
      },
      (e) => e,
    );
    assert.equal(onFailure.ok, false);
    assert.deepEqual(log, []);

    const onSuccess = await withTransaction<void, DbError>(
      iso.db,
      async (tx) => {
        const res = await r.runJoined(edit({ steps: [noting("b", log)] }), ctx, { id: "t1", name: "washer" }, tx);
        assert.equal(res.ok, true);
        assert.deepEqual(log, []);
        return ok(undefined);
      },
      (e) => e,
    );
    assert.equal(onSuccess.ok, true);
    assert.deepEqual(log, ["b:after"]);
  });
});

describe("a joined run on a transaction that cannot run after-commit functions (contract 4a item 7)", () => {
  it("is refused as INTERNAL / BEGIN, logged as a bug, and nothing runs", async () => {
    await reset();
    await insertThing(iso.db, "t1", "bolt");
    const real = await opened();
    const log: string[] = [];
    const seen: string[] = [];
    // a hand-made Tx: the three statements and nothing else
    const handMade: Tx = {
      database: "test",
      query: (s, p) => {
        log.push(s);
        return real.query(s, p);
      },
      execute: (s, p) => {
        log.push(s);
        return real.execute(s, p);
      },
      execSimple: (s) => {
        log.push(s);
        return real.execSimple(s);
      },
    };
    const { runner: r, lines } = runner();
    const res = await r.runJoined(edit({ seen }), ctx, { id: "t1", name: "washer" }, handMade);
    const e = failed(res);
    assert.deepEqual([e.kind, e.code, e.httpStatus], ["INTERNAL", "BEGIN", 500]);
    const errors = lines.filter((l) => l.level === "error");
    assert.equal(errors.length, 1);
    assert.ok(errors[0]!.msg.startsWith("BUG:"), errors[0]!.msg);
    assert.deepEqual(log, [], "no statement reached the transaction");
    assert.deepEqual(seen, [], "load did not run");
    assert.deepEqual(await things(real), ["t1|1|bolt"]);
    await real.rollback();
  });
});
