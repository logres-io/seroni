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
  parseRfc3339Precise,
  permission,
  useCaseName,
  type Logger,
  type Result,
} from "@seroni/core";
import type { Db, DbError, Tx } from "@seroni/db";
import { FakeClock } from "@seroni/testing";
import {
  Events,
  Grant,
  OutboxWriter,
  UseCaseRunner,
  andAppend,
  andEmit,
  andSave,
  andStep,
  auditNone,
  committed,
  committedEvent,
  createDispatchJob,
  emit,
  freshFor,
  internalUseCaseError,
  loaded,
  noChange,
  notFoundError,
  requirePermission,
  requireService,
  requireVersion,
  retryOnConflict,
  save,
  serializeJson,
  type AuditRow,
  type DispatchJobInput,
  type DomainEvent,
  type ExecutionDecision,
  type ModuleStep,
  type OutboxSink,
  type Repository,
  type UseCase,
  type UseCaseError,
} from "../src/index.ts";

const clock = new FakeClock();
const ids = new Ids(clock);
const events = new Events(ids, clock);
const THING = eventTypeCode("test:outcomes:thing:changed");
const ctx = createContext({ client: ClientId.of("acme"), correlation: CorrelationId.of("corr-1") });

const SERIALIZATION: DbError = { kind: "serialization", sqlState: "40001", message: "secret 40001" };
const DEADLOCK: DbError = { kind: "deadlock", sqlState: "40P01", message: "secret 40P01" };
const UNIQUE: DbError = { kind: "unique-violation", sqlState: "23505", constraint: "things_code_key", message: "secret 23505" };
const BROKEN: DbError = { kind: "connection", message: "secret boom" };

const STALE = "The record was changed by someone else; reload it and try again.";

type Step = "VALIDATE" | "AUTHORIZE" | "LOAD" | "EXECUTE" | "BEGIN" | "PERSIST" | "PUSH" | "OUTBOX" | "AUDIT" | "COMMIT" | "SAVEPOINT";

interface Thing {
  readonly id: string;
}

interface LogLine {
  readonly level: string;
  readonly msg: string;
  readonly fields: Record<string, unknown>;
}

/**
 * Runs one use case in which `failure` happens at `step`, `times` times; `undo` is how the release of
 * a savepoint rolled back to ends.
 */
function rig(step?: Step, failure?: DbError, times = Number.POSITIVE_INFINITY, undo?: DbError) {
  let left = step === undefined ? 0 : times;
  const at = <T>(here: Step, value: T): Result<T, DbError> => {
    if (here !== step || left <= 0) return ok(value);
    left--;
    return err(failure!);
  };
  const sql: string[] = [];
  const audits: AuditRow[] = [];
  const logs: LogLine[] = [];
  const line = (level: string) => (msg: string, fields: Record<string, unknown> = {}) => {
    logs.push({ level, msg, fields });
  };
  const logger = { debug() {}, info: line("info"), warn: line("warn"), error: line("error") } as unknown as Logger;

  const simple = async (text: string) => {
    const afterRollback = sql.at(-1)?.startsWith("ROLLBACK TO") === true;
    sql.push(text);
    if (text.startsWith("SAVEPOINT")) return at("BEGIN", undefined);
    if (text.startsWith("RELEASE") && afterRollback) return undo === undefined ? ok(undefined) : err(undo);
    if (text.startsWith("RELEASE")) return at("SAVEPOINT", undefined);
    return ok(undefined);
  };
  const tx = {
    query: async () => ok({ rows: [], rowCount: 0 }),
    execute: async () => ok(1),
    execSimple: simple,
    commit: async () => at("COMMIT", undefined),
    rollback: async () => ok(undefined),
    _afterCommit: () => {},
  } as unknown as Tx;
  const db = { name: "main", _client: { begin: async () => at("BEGIN", tx) } } as unknown as Db;
  const sink: OutboxSink = {
    writeEvents: async () => at("OUTBOX", undefined),
    writeDispatchJobs: async () => ok(undefined),
    async writeAudit(_tx, _ctx, row) {
      audits.push(row);
      return at("AUDIT", undefined);
    },
  };
  const repo: Repository<Thing, string> = {
    entityType: "Thing",
    entityId: (t) => t.id,
    insert: async () => at("PERSIST", undefined),
    update: async () => ok(1),
    delete: async () => ok(1),
  };
  const runner = new UseCaseRunner({ db, sink, clock, ids, logger, sleep: async () => true });

  let attempts = 0;
  const uc = (
    execute?: () => Result<ExecutionDecision<DomainEvent>, UseCaseError>,
  ): UseCase<string, DomainEvent, Thing> => ({
    name: useCaseName("try-it"),
    validate: () => {
      attempts++;
      return at("VALIDATE", undefined) as Result<void, UseCaseError>;
    },
    authorize: () => at("AUTHORIZE", Grant.public()) as Result<Grant, UseCaseError>,
    load: async () => at("LOAD", { id: "t1" }),
    whenMissing: () => notFoundError("THING_NOT_FOUND", "There is no such thing."),
    auditData: auditNone(),
    async execute(c) {
      if (execute !== undefined) return execute();
      const executed = at("EXECUTE", undefined);
      if (!executed.ok) return executed;
      const push: ModuleStep = { client: c.client, stage: "push", write: async () => at("PUSH", undefined) };
      return ok(andStep(save(freshFor(c, { id: "t1" }), repo, events.of(c, THING, "t1", {})), push));
    },
  });
  return { runner, uc, tx, sql, audits, logs, repo, attempts: () => attempts };
}

const failed = (r: Result<unknown, UseCaseError>): UseCaseError => {
  assert.equal(r.ok, false);
  return (r as { error: UseCaseError }).error;
};

const STEPS: readonly Step[] = [
  "VALIDATE", "AUTHORIZE", "LOAD", "EXECUTE", "BEGIN", "PERSIST", "OUTBOX", "PUSH", "AUDIT", "COMMIT",
];

describe("the outcome of a failed step (write-path contract section 4)", () => {
  for (const step of [...STEPS, "SAVEPOINT"] as const) {
    it(`${step}: names the step, keeps the cause for the log, and classifies the database's own codes`, async () => {
      const joined = step === "SAVEPOINT";
      const go = (r: ReturnType<typeof rig>, attempts: number): Promise<Result<unknown, UseCaseError>> => {
        const opts = { conflict: retryOnConflict(attempts, 1) };
        return joined ? r.runner.runJoined(r.uc(), ctx, "x", r.tx, opts) : r.runner.run(r.uc(), ctx, "x", opts);
      };

      const broken = rig(step, BROKEN);
      const e = failed(await go(broken, 3));
      assert.deepEqual(
        [e.kind, e.httpStatus, e.code, e.message, e.logged],
        ["INTERNAL", 500, step, `The operation could not be completed (${step}).`, true],
      );
      assert.equal(e.cause, BROKEN);
      assert.ok(!JSON.stringify(e).includes("boom") && !JSON.stringify({ ...e }).includes("boom"));
      assert.equal(broken.attempts(), 1);
      const errors = broken.logs.filter((l) => l.level === "error");
      assert.deepEqual(errors, [
        {
          level: "error",
          msg: "use case failed",
          fields: { usecase: "try-it", step, error: "secret boom", error_type: "DbError" },
        },
      ]);

      const unique = rig(step, UNIQUE);
      const u = failed(await go(unique, 3));
      assert.deepEqual(
        [u.kind, u.code, u.message, u.details],
        ["CONFLICT", "UNIQUE_VIOLATION", "A record with the same unique value already exists.", { constraint: "things_code_key" }],
      );
      assert.equal(unique.attempts(), 1);

      for (const conflict of [SERIALIZATION, DEADLOCK]) {
        const always = rig(step, conflict);
        const c = failed(await go(always, 3));
        assert.deepEqual([c.kind, c.code, c.message, c.details], ["CONFLICT", "STALE_AGGREGATE", STALE, {}]);
        assert.equal(always.attempts(), 3);
        assert.deepEqual(always.logs.map((l) => l.msg), ["use case conflicted; giving up"]);

        const once = rig(step, conflict, 1);
        assert.equal((await go(once, 3)).ok, true);
        assert.equal(once.attempts(), 2);
      }
    });
  }

  it("rolls a joined run back to its savepoint when the release fails", async () => {
    const r = rig("SAVEPOINT", BROKEN, 1);
    await r.runner.runJoined(r.uc(), ctx, "x", r.tx);
    assert.deepEqual(r.sql.map((s) => s.replace(/ fw_sp_\d+$/, "")), [
      "SAVEPOINT", "RELEASE SAVEPOINT", "ROLLBACK TO SAVEPOINT", "RELEASE SAVEPOINT",
    ]);
  });

  it("logs a savepoint it rolled back to and could not give back, as Go logs a failed rollback", async () => {
    const r = rig("SAVEPOINT", BROKEN, 1, BROKEN);
    await r.runner.runJoined(r.uc(), ctx, "x", r.tx);
    const warned = r.logs.filter((l) => l.level === "warn");
    assert.deepEqual(warned.map((l) => [l.msg, l.fields["usecase"], l.fields["error"]]), [
      ["rollback to savepoint failed", "try-it", "secret boom"],
    ]);
  });

  it("does not run again a STALE_AGGREGATE or CONFLICT the use case made itself", async () => {
    const r = rig();
    const version = requireVersion(2, loaded(ctx.client, 3, { id: "t1" }));
    const e = failed(await r.runner.run(r.uc(() => err(failed(version))), ctx, "x", { conflict: retryOnConflict(5, 1) }));
    assert.equal(r.attempts(), 1);
    assert.deepEqual(
      [e.httpStatus, e.code, e.message, e.details],
      [
        409,
        "STALE_AGGREGATE",
        "The record changed since version 2 (current version is 3); reload and try again.",
        { expected: "2", current: "3" },
      ],
    );
  });

  it("does not run again what a nested run already gave up on", async () => {
    const inner = rig("COMMIT", SERIALIZATION);
    const r = rig();
    const uc = r.uc();
    const e = failed(
      await r.runner.run(
        { ...uc, execute: async () => err(failed(await inner.runner.run(inner.uc(), ctx, "x"))) },
        ctx,
        "x",
        { conflict: retryOnConflict(5, 1) },
      ),
    );
    assert.equal(e.code, "STALE_AGGREGATE");
    assert.deepEqual([inner.attempts(), r.attempts()], [1, 1]);
  });

  it("logs an INTERNAL a use case returned once, with its cause, and shows only the code", async () => {
    const r = rig();
    const made = internalUseCaseError("RATES_UNAVAILABLE", new TypeError("secret rates"));
    const e = failed(await r.runner.run(r.uc(() => err(made)), ctx, "x"));
    assert.deepEqual([e.code, e.message, e.logged], [
      "RATES_UNAVAILABLE", "The operation could not be completed (RATES_UNAVAILABLE).", true,
    ]);
    assert.ok(!JSON.stringify(e).includes("secret"));
    const { error_origin: origin, ...fields } = r.logs[0]?.fields ?? {};
    assert.match(String(origin), /outcomes\.test\.ts:\d+/);
    assert.deepEqual([{ ...r.logs[0], fields }, ...r.logs.slice(1)], [
      {
        level: "error",
        msg: "use case failed",
        fields: {
          usecase: "try-it",
          step: "EXECUTE",
          error: "INTERNAL RATES_UNAVAILABLE: The operation could not be completed (RATES_UNAVAILABLE).",
          error_type: "UseCaseError",
          error_kind: "INTERNAL",
          error_code: "RATES_UNAVAILABLE",
          error_cause: "secret rates",
          error_cause_type: "TypeError",
        },
      },
    ]);
    // returned again by an outer run it is not logged twice
    const outer = rig();
    failed(await outer.runner.run(outer.uc(() => err(e)), ctx, "x"));
    assert.deepEqual(outer.logs, []);
  });

  it("names OUTBOX for a module step that writes an outbox row of its own", async () => {
    const r = rig();
    const item: ModuleStep = { client: ctx.client, stage: "outbox", write: async () => err(BROKEN) };
    const e = failed(await r.runner.run(r.uc(() => ok(andStep(emit(events.of(ctx, THING, "t1", {})), item))), ctx, "x"));
    assert.equal(e.code, "OUTBOX");
  });
});

describe("a run that changes nothing", () => {
  it("succeeds through run(), with no event, the reason, and nothing written", async () => {
    const r = rig("BEGIN", BROKEN);
    const res = await r.runner.run(r.uc(() => ok(noChange("already so"))), ctx, "x");
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.value.changed, false);
    assert.equal(res.value.noChangeReason, "already so");
    assert.equal(committedEvent(res.value), undefined);
    assert.throws(() => committed(res.value), /changed nothing/);
    assert.deepEqual([r.logs, r.audits, r.sql], [[], [], []]);
  });

  it("a committed run says it changed something", async () => {
    const r = rig();
    const res = await r.runner.run(r.uc(), ctx, "x");
    assert.equal(res.ok && res.value.changed, true);
    assert.equal(res.ok && committedEvent(res.value)?.type, THING);
    assert.equal(res.ok && committed(res.value).type, THING);
  });
});

describe("access checks and loading", () => {
  const WRITE = permission("test:outcomes:thing:write");
  const as = (kind: "user" | "service", ...held: string[]) =>
    createContext({
      client: ctx.client,
      correlation: ctx.correlation,
      principal: { id: PrincipalId.of("prn_1"), kind, permissions: held.map((p) => permission(p)) },
    });

  it("requirePermission answers PERMISSION_REQUIRED with Go's message", () => {
    assert.equal(requirePermission(as("user", WRITE), WRITE).ok, true);
    const e = failed(requirePermission(as("user"), WRITE));
    assert.deepEqual([e.kind, e.httpStatus, e.code, e.message], [
      "AUTHORIZATION", 403, "PERMISSION_REQUIRED", "The permission test:outcomes:thing:write is required.",
    ]);
  });

  it("requireService grants a service only", () => {
    assert.equal(requireService(as("service")).ok, true);
    for (const c of [ctx, as("user", WRITE)]) {
      const e = failed(requireService(c));
      assert.deepEqual([e.code, e.message], ["SERVICE_REQUIRED", "Only a service may do this."]);
    }
  });

  it("refuses a check that returned neither a Grant nor an error", async () => {
    const r = rig();
    const bad = ok(undefined) as unknown as Result<Grant, UseCaseError>;
    for (const over of [{ authorize: () => bad }, { authorizeLoaded: () => bad }]) {
      const e = failed(await r.runner.run({ ...r.uc(), ...over }, ctx, "x"));
      assert.deepEqual([e.httpStatus, e.code, e.message], [403, "NOT_AUTHORIZED", "Not authorized."]);
    }
  });

  it("a missing record is the use case's own error; load without whenMissing is refused before it runs", async () => {
    const r = rig();
    const missing = { ...r.uc(), load: async () => ok(undefined) };
    assert.equal(failed(await r.runner.run(missing, ctx, "x")).code, "THING_NOT_FOUND");

    const { whenMissing: _none, ...without } = missing;
    const before = r.attempts();
    for (const res of [
      await r.runner.run(without, ctx, "x"),
      await r.runner.runJoined(without, ctx, "x", r.tx),
      await r.runner.planAuthorized(without, ctx, "x"),
    ]) {
      const e = failed(res);
      assert.deepEqual([e.kind, e.httpStatus, e.code], ["INTERNAL", 500, "USECASE_MISCONFIGURED"]);
    }
    assert.equal(r.attempts(), before);
  });

  it("requireVersion reads a missing record as version 0 and no expectation as no check", () => {
    assert.equal(requireVersion(undefined, undefined).ok, true);
    assert.equal(requireVersion(0, undefined).ok, true);
    assert.equal(requireVersion(3, loaded(ctx.client, 3, {})).ok, true);
    const e = failed(requireVersion(4, undefined));
    assert.deepEqual([e.message, e.details], [
      "The record does not exist yet (expected version 4).", { expected: "4", current: "0" },
    ]);
  });
});

describe("the audit subject and appended rows", () => {
  it("names the first aggregate by its own id, not by what the event is about", async () => {
    const r = rig();
    const about = events.of(ctx, THING, "other", {});
    const plans = [
      save(freshFor(ctx, { id: "t9" }), r.repo, about),
      andSave(emit(about), freshFor(ctx, { id: "t9" }), r.repo),
      andSave(andSave(emit(about), freshFor(ctx, { id: "t9" }), r.repo), freshFor(ctx, { id: "t10" }), r.repo),
    ];
    for (const p of plans) await r.runner.run(r.uc(() => ok(p)), ctx, "x");
    await r.runner.run(r.uc(() => ok(emit(about))), ctx, "x");
    assert.deepEqual(r.audits.map((a) => [a.entityType, a.entityId]), [
      ["Thing", "t9"], ["Thing", "t9"], ["Thing", "t9"], ["thing", "other"],
    ]);
  });

  it("writes appended rows in plan order beside an aggregate, and refuses a plan of appends only", async () => {
    const r = rig();
    const rows: string[] = [];
    const appender = { append: async (_tx: Tx, row: string) => (rows.push(row), ok(undefined)) };
    const ev = events.of(ctx, THING, "t1", {});
    const plan = andAppend(andAppend(save(freshFor(ctx, { id: "t1" }), r.repo, ev), "a", appender), "b", appender);
    assert.equal((await r.runner.run(r.uc(() => ok(plan)), ctx, "x")).ok, true);
    assert.deepEqual(rows, ["a", "b"]);

    const only = failed(await r.runner.run(r.uc(() => ok(andAppend(andEmit(emit(ev), ev), "c", appender))), ctx, "x"));
    assert.deepEqual([only.httpStatus, only.code], [500, "APPEND_ONLY_PLAN"]);

    const clash = { append: async () => err(UNIQUE) };
    const e = failed(await r.runner.run(r.uc(() => ok(andAppend(plan, "d", clash))), ctx, "x"));
    assert.equal(e.code, "UNIQUE_VIOLATION");
    assert.deepEqual(rows, ["a", "b", "a", "b"]);
  });
});

describe("the text of the stored payloads", () => {
  it("escapes and formats as Go and Java do", () => {
    assert.equal(
      serializeJson({ "k\u001f": 'q" b\\ \\u001f \u001f\u0000\t\u007f\u2028 <é>' }),
      '{"k\\u001F":"q\\" b\\\\ \\\\u001f \\u001F\\u0000\\t\u007f\u2028 <é>"}',
    );
    assert.equal(
      serializeJson([1, -7, 1e10, 100.5, 0.1, 0.001, 0.00015, 12345678.9, 0.0001]),
      "[1,-7,10000000000,100.5,0.1,0.001,1.5E-4,1.23456789E7,1.0E-4]",
    );
    assert.throws(() => serializeJson({ n: Number.NaN }), TypeError);
  });

  it("writes operationData for a command whose audit data is empty, and none for a command without", async () => {
    const payloads: string[] = [];
    const tx = {
      execute: async (_sql: string, params: readonly unknown[]) => (payloads.push(String(params[3])), ok(1)),
    } as unknown as Tx;
    const now = parseRfc3339Precise("2026-12-17T10:00:00Z");
    assert.ok(now.ok);
    const row = { entityType: "Thing", entityId: "t1", operation: "try-it", source: "test:outcomes" };
    const writer = new OutboxWriter(ids, clock);
    await writer.writeAudit(tx, ctx, { ...row, data: {} }, now.value);
    await writer.writeAudit(tx, ctx, row, now.value);
    assert.deepEqual(payloads.map((p) => (JSON.parse(p) as Record<string, unknown>)["operationData"]), ["{}", undefined]);
  });
});

describe("createDispatchJob refuses what Go's NewDispatchJob refuses", () => {
  const base: DispatchJobInput = { code: "shop:x", targetUrl: "https://a.example.com" };
  const long = "x".repeat(256);
  const CASES: readonly (readonly [Record<string, unknown>, string])[] = [
    [{ code: "shop: x" }, "dispatch job code must be {application}:{rest} (application [a-z][a-z0-9-]*), at most 255 characters: shop: x"],
    [{ targetUrl: "https:a.example.com" }, "dispatch job targetUrl must be an absolute http(s) URL with a host and no user info"],
    [{ targetUrl: "https://@a.example.com" }, "dispatch job targetUrl must be an absolute http(s) URL with a host and no user info"],
    [{ subject: long }, "subject must be 1 to 255 characters"],
    [{ externalId: " " }, "externalId must be 1 to 255 characters"],
    [{ messageGroup: long }, "messageGroup must be 1 to 255 characters"],
    [{ descriptor: "\u2003" }, "descriptor must be 1 to 255 characters"],
    [{ eventId: "a b" }, "eventId must match [0-9A-Za-z_-]{1,17}"],
    [{ platformClientId: "x".repeat(18) }, "platformClientId must match [0-9A-Za-z_-]{1,17}"],
    [{ subscriptionId: "é" }, "subscriptionId must match [0-9A-Za-z_-]{1,17}"],
    [{ serviceAccountId: "a/b" }, "serviceAccountId must match [0-9A-Za-z_-]{1,17}"],
    [{ dispatchPoolId: "a:b" }, "dispatchPoolId must match [0-9A-Za-z_-]{1,17}"],
    [{ timeoutSeconds: 0 }, "timeoutSeconds must be at least 1 (the platform turns 0 into its default)"],
    [{ maxRetries: 0 }, "maxRetries must be at least 1 (the platform turns 0 into its default)"],
    [{ kind: "JOB" }, "dispatch job kind must be EVENT or TASK: JOB"],
    [{ mode: "LATER" }, "dispatch job mode must be IMMEDIATE, NEXT_ON_ERROR or BLOCK_ON_ERROR: LATER"],
    [{ queue: "LOW" }, "dispatch job queue must be DEFAULT or HIGH_PRIORITY: LOW"],
    [{ metadata: Array.from({ length: 101 }, (_, i) => [`k${i}`, "v"]) }, "at most 100 metadata entries"],
    [{ jsonPayload: { n: Number.POSITIVE_INFINITY } }, "dispatch job payload: NaN and infinities cannot be written as JSON"],
  ];
  for (const [over, message] of CASES) {
    it(`${Object.keys(over).join()}: ${message.slice(0, 60)}`, () => {
      assert.deepEqual(createDispatchJob({ ...base, ...over }), err(message));
    });
  }

  it("accepts the limits themselves, and a metadata key given again keeps its place and takes the new value", () => {
    const made = createDispatchJob({
      ...base,
      subject: "x".repeat(255),
      descriptor: "\u00a0",
      mode: "BLOCK_ON_ERROR",
      queue: "HIGH_PRIORITY",
      timeoutSeconds: 1,
      metadata: [["a", "1"], ["b", "2"], ["a", "3"]],
    });
    assert.ok(made.ok, made.ok ? "" : made.error);
    assert.deepEqual(made.value.metadata, [{ key: "a", value: "3" }, { key: "b", value: "2" }]);
  });
});
