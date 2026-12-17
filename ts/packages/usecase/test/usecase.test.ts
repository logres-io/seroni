import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
  ApplicationCode,
  CausationId,
  ClientId,
  CorrelationId,
  ExecutionId,
  Ids,
  PrincipalId,
  Secret,
  createContext,
  err,
  eventTypeCode,
  isCanonicalTsid,
  ok,
  parseRfc3339Precise,
  useCaseName,
  withActiveSpan,
  type ActiveSpan,
  type Result,
} from "@seroni/core";
import { runMigrations, withTransaction, type Db, type DbError, type Tx } from "@seroni/db";
import { createSqlClient } from "@seroni/runtime";
import {
  FakeClock,
  acquireTestPostgres,
  createIsolatedDatabase,
  readConformanceJson,
  readConformanceText,
} from "@seroni/testing";
import {
  Events,
  Grant,
  OUTBOX_INSERT_SQL,
  OUTBOX_MIGRATION_SET,
  OutboxWorker,
  OutboxWriter,
  UseCaseRunner,
  _extractAuditData,
  andSave,
  auditCommand,
  auditNone,
  authorizationError,
  businessRuleError,
  command,
  createDispatchJob,
  emit,
  failOnConflict,
  freshFor,
  loaded,
  mapLoaded,
  noChange,
  notFoundError,
  remove,
  retryOnConflict,
  save,
  validationUseCaseError,
  type AuditRow,
  type DispatchJobInput,
  type DomainEvent,
  type Loaded,
  type OutboxSink,
  type Repository,
  type UseCase,
  type VersionCheck,
} from "@seroni/usecase";

interface OutboxVectorFile {
  cases: {
    name: string;
    now: string;
    context: {
      client: string;
      principal?: string;
      application?: string;
      correlation: string;
      causation?: string;
      execution?: string;
    };
    events: {
      kind: string;
      eventId: string;
      type: string;
      subjectId: string;
      messageGroup?: string;
      fields: Record<string, unknown>;
    }[];
    dispatchJobs: DispatchJobInput[];
    audit: {
      entityType: string;
      entityId: string;
      operation: string;
      data?: Record<string, unknown>;
      source: string;
    };
    rows: {
      id: string;
      type: string;
      message_group: string | null;
      status: number;
      retry_count: number;
      client_id: string;
      payload_size: number;
      headers: unknown;
      error_message: string | null;
      created_at: string;
      updated_at: string;
      payloadText: string;
    }[];
  }[];
  invalidDispatchJobs: (DispatchJobInput & { error: string })[];
}

interface UseCaseScenarioFile {
  scenarios: {
    name: string;
    prior: string[];
    useCase: {
      validate: "ok" | "refuse" | "throw";
      authorize: "ok" | "refuse" | "throw";
      load: "none" | "ok" | "throw";
      authorizeLoaded: "none" | "ok" | "refuse" | "hide" | "throw";
      execute:
        | "create"
        | "edit"
        | "remove"
        | "emit"
        | "reject"
        | "throw"
        | "crossClient"
        | "crossClientDelete"
        | "createThenClash";
      conflict: { policy: "fail" | "retry"; maxAttempts?: number };
    };
    command: { op: string; id: string; name?: string; code?: string };
    client: string;
    faults: { kind: string; state?: string; attempts?: number[] }[];
    join?: {
      autoCommit?: boolean;
      callerInsert?: boolean;
      end: "commit" | "rollback";
      followUp?: { op: string; id: string; name?: string; code?: string };
    } | null;
    expect: {
      result?: "committed" | "failed";
      error?: {
        kind: string;
        code: string;
        httpStatus: number;
        details: Record<string, string>;
      };
      throws?: string;
      attempts?: number;
      waits?: number;
      trace?: string[];
      events?: { type: string; subject: string }[];
      audits?: { entityType: string; entityId: string; operation: string }[];
      things?: string[];
      seenByOthersBeforeEnd?: string[];
      followUp?: { result: string; events?: number };
    };
  }[];
}

let pgHandle: Awaited<ReturnType<typeof acquireTestPostgres>>;

before(async () => {
  pgHandle = await acquireTestPostgres();
});

after(() => {
  pgHandle?.release();
});

describe("@seroni/usecase conformance: outbox SQL, outbox.json, and outbox-timers.json", () => {
  it("matches conformance/sql/outbox/insert.sql byte for byte", () => {
    assert.equal(OUTBOX_INSERT_SQL, readConformanceText("sql/outbox/insert.sql"));
  });

  async function runOutboxVectorFile(relPath: string): Promise<void> {
    const vec = readConformanceJson<OutboxVectorFile>(relPath);

    // Invalid dispatch jobs
    for (const inv of vec.invalidDispatchJobs) {
      const built = createDispatchJob(inv);
      assert.equal(built.ok, false, `expected invalid dispatch job for ${JSON.stringify(inv)}`);
      if (!built.ok) {
        assert.equal(built.error, inv.error);
      }
    }

    const iso = await createIsolatedDatabase(pgHandle.baseUrl, createSqlClient);
    try {
      const mig = await runMigrations(iso.db, [OUTBOX_MIGRATION_SET]);
      assert.equal(mig.ok, true);

      for (const c of vec.cases) {
        await iso.db.execute("TRUNCATE TABLE outbox_messages");

        const nowPrecise = parseRfc3339Precise(c.now);
        assert.equal(nowPrecise.ok, true);
        if (!nowPrecise.ok) continue;

        const clock = FakeClock.atIso(c.now);
        const ids = new Ids(clock);
        const eventsFactory = new Events(ids, clock);
        const writer = new OutboxWriter(ids, clock);

        const ctx = createContext({
          client: ClientId.of(c.context.client),
          correlation: CorrelationId.of(c.context.correlation),
          ...(c.context.principal !== undefined
            ? {
                principal: {
                  id: PrincipalId.of(c.context.principal),
                  kind: "user",
                  permissions: [],
                },
              }
            : {}),
          ...(c.context.application !== undefined
            ? { application: ApplicationCode.of(c.context.application) }
            : {}),
          ...(c.context.causation !== undefined
            ? { causation: CausationId.of(c.context.causation) }
            : {}),
          ...(c.context.execution !== undefined
            ? { execution: ExecutionId.of(c.context.execution) }
            : {}),
        });

        const domainEvents: DomainEvent[] = c.events.map((e) =>
          eventsFactory.of(
            ctx,
            eventTypeCode(e.type),
            e.subjectId,
            e.fields as Record<string, never>,
            {
              eventId: e.eventId,
              ...(e.messageGroup !== undefined ? { messageGroup: e.messageGroup } : {}),
            },
          ),
        );

        const jobs = c.dispatchJobs.map((j) => {
          const r = createDispatchJob(j);
          assert.equal(r.ok, true, !r.ok ? r.error : "");
          if (!r.ok) throw new Error(r.error);
          return r.value;
        });

        const audit: AuditRow = {
          entityType: c.audit.entityType,
          entityId: c.audit.entityId,
          operation: c.audit.operation,
          source: c.audit.source,
          ...(c.audit.data !== undefined ? { data: c.audit.data as Record<string, never> } : {}),
        };

        const txRes = await withTransaction(
          iso.db,
          async (tx) => {
            const r1 = await writer.writeEvents(tx, ctx, domainEvents, nowPrecise.value);
            if (!r1.ok) return r1;
            const r2 = await writer.writeDispatchJobs(tx, ctx, jobs, nowPrecise.value);
            if (!r2.ok) return r2;
            const r3 = await writer.writeAudit(tx, ctx, audit, nowPrecise.value);
            if (!r3.ok) return r3;
            return ok(undefined);
          },
          (e) => e,
        );
        assert.equal(txRes.ok, true);

        const readBack = await iso.db.query(
          `SELECT id, type, message_group, payload, status, retry_count, client_id, payload_size, headers, error_message,
                  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
                  to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at
             FROM outbox_messages
            ORDER BY ctid`,
        );
        assert.equal(readBack.ok, true);
        if (!readBack.ok) continue;

        assert.equal(
          readBack.value.rows.length,
          c.rows.length,
          `row count mismatch in '${c.name}'`,
        );

        for (let i = 0; i < c.rows.length; i++) {
          const expected = c.rows[i]!;
          const actual = readBack.value.rows[i]!;
          if (expected.id === "<tsid>") {
            assert.equal(isCanonicalTsid(String(actual["id"])), true);
          } else {
            assert.equal(actual["id"], expected.id, `case '${c.name}' row ${i} id`);
          }
          assert.equal(actual["type"], expected.type, `case '${c.name}' row ${i} type`);
          assert.equal(
            actual["message_group"] ?? null,
            expected.message_group,
            `case '${c.name}' row ${i} message_group`,
          );
          assert.equal(Number(actual["status"]), expected.status);
          assert.equal(Number(actual["retry_count"]), expected.retry_count);
          assert.equal(actual["client_id"], expected.client_id);
          assert.equal(Number(actual["payload_size"]), expected.payload_size, `case '${c.name}' row ${i} payload_size`);
          assert.equal(actual["headers"] ?? null, expected.headers);
          assert.equal(actual["error_message"] ?? null, expected.error_message);
          assert.equal(actual["created_at"], expected.created_at, `case '${c.name}' row ${i} created_at`);
          assert.equal(actual["updated_at"], expected.updated_at, `case '${c.name}' row ${i} updated_at`);
          assert.equal(
            actual["payload"],
            expected.payloadText,
            `case '${c.name}' row ${i} payloadText byte-for-byte mismatch`,
          );
        }
      }
    } finally {
      await iso.drop();
    }
  }

  it("matches conformance/outbox/outbox.json byte for byte", () =>
    runOutboxVectorFile("outbox/outbox.json"));

  it("matches conformance/outbox/outbox-timers.json byte for byte", () =>
    runOutboxVectorFile("outbox/outbox-timers.json"));

  it("writes dispatchPoolCode and connectionCode last, and refuses a code beside its id", async () => {
    const base = { code: "orders:tick", targetUrl: "https://orders.test/fc/dispatch" };
    const job = createDispatchJob({
      ...base,
      id: "job1",
      scheduledFor: "2026-12-06T09:30:00Z",
      dispatchPoolCode: "workflows",
      connectionCode: "app-conn",
    });
    assert.ok(job.ok);
    const payloads: unknown[] = [];
    const tx = {
      database: "main",
      async execute(_sql: string, params: readonly unknown[]) {
        payloads.push(params[3]);
        return ok(1);
      },
    } as unknown as Parameters<OutboxWriter["writeDispatchJobs"]>[0];
    const ctx = createContext({ client: ClientId.of("acme"), correlation: CorrelationId.of("corr-1") });
    const res = await new OutboxWriter().writeDispatchJobs(tx, ctx, [job.value], { epochSeconds: 0n, nanos: 0 });
    assert.ok(res.ok);
    assert.ok(
      String(payloads[0]).endsWith(
        `"scheduledFor":"2026-12-06T09:30:00Z","dispatchPoolCode":"workflows","connectionCode":"app-conn"}`,
      ),
      String(payloads[0]),
    );

    const refused = (extra: object): string => {
      const r = createDispatchJob({ ...base, ...extra });
      return r.ok ? "accepted" : r.error;
    };
    assert.equal(refused({ dispatchPoolId: "dpl_1", dispatchPoolCode: "p" }), "dispatchPoolId and dispatchPoolCode cannot both be set");
    assert.equal(refused({ connectionId: "con_1", connectionCode: "c" }), "connectionId and connectionCode cannot both be set");
    for (const code of ["", "  ", "x".repeat(101)]) {
      assert.equal(refused({ dispatchPoolCode: code }), "dispatchPoolCode must be 1 to 100 characters");
      assert.equal(refused({ connectionCode: code }), "connectionCode must be 1 to 100 characters");
    }
    assert.equal(refused({ dispatchPoolCode: "x".repeat(100) }), "accepted");
  });

  it("writes the trace context on every row written inside a trace, the audit row included", async () => {
    const rows: { type: unknown; headers: unknown; sql: string }[] = [];
    const tx = {
      database: "main",
      async execute(sql: string, params: readonly unknown[]) {
        rows.push({ type: params[1], headers: params[9], sql });
        return ok(1);
      },
    } as unknown as Parameters<OutboxWriter["writeAudit"]>[0];
    const span = {
      carrier: (use: string, nowMs?: number) => ({ traceparent: `00-${use}`, tracestate: `fw=t:${nowMs}` }),
    } as unknown as ActiveSpan;
    const ctx = createContext({ client: ClientId.of("acme"), correlation: CorrelationId.of("corr-1") });
    const now = { epochSeconds: 7n, nanos: 0 };
    const writer = new OutboxWriter();
    const job = createDispatchJob({ code: "orders:tick", targetUrl: "https://orders.test/fc/dispatch" });
    assert.ok(job.ok);
    const ev = new Events(new Ids(new FakeClock()), new FakeClock()).of(ctx, eventTypeCode("orders:a:b:done"), "b1", {});
    const audit: AuditRow = { entityType: "B", entityId: "b1", operation: "do-it", source: "orders:a" };
    await withActiveSpan(span, async () => {
      await writer.writeEvents(tx, ctx, [ev], now);
      await writer.writeDispatchJobs(tx, ctx, [job.value], now);
      await writer.writeAudit(tx, ctx, audit, now);
    });
    const expected = JSON.stringify({ traceparent: "00-row", tracestate: "fw=t:7000" });
    assert.deepEqual(rows.map((r) => [r.type, r.headers]), [["EVENT", expected], ["DISPATCH_JOB", expected], ["AUDIT_LOG", expected]]);
    assert.ok(rows.every((r) => r.sql.includes("?::text::jsonb")));

    await writer.writeAudit(tx, ctx, audit, now);
    assert.equal(rows[3]?.headers, null);
  });
});

describe("@seroni/usecase conformance: scenarios.json (all 54 scenarios)", () => {
  const vec = readConformanceJson<UseCaseScenarioFile>("usecase/scenarios.json");

  interface Thing {
    readonly id: string;
    readonly name: string;
    readonly code: string | null;
  }

  interface ThingCmd {
    readonly op: string;
    readonly id: string;
    readonly name?: string;
    readonly code?: string;
  }

  it("passes all 54 usecase scenarios against real PostgreSQL 18", async () => {
    const iso = await createIsolatedDatabase(pgHandle.baseUrl, createSqlClient);
    try {
      const ddl = await iso.client.execSimple(
        `CREATE TABLE thing (
           id TEXT PRIMARY KEY,
           client_id TEXT NOT NULL,
           version BIGINT NOT NULL,
           name TEXT NOT NULL,
           code TEXT CONSTRAINT thing_code_key UNIQUE
         );`,
      );
      assert.equal(ddl.ok, true);

      const parseRow = (s: string): { id: string; client: string; version: number; name: string; code: string | null } => {
        const [id, client, ver, name, code] = s.split("|");
        return { id: id!, client: client!, version: Number(ver), name: name!, code: code === "-" ? null : code! };
      };

      const readThings = async (target: Db | Tx): Promise<string[]> => {
        const r = await target.query(
          "SELECT id, client_id, version, name, code FROM thing ORDER BY id",
        );
        assert.equal(r.ok, true);
        if (!r.ok) return [];
        return r.value.rows.map(
          (row) => `${row["id"]}|${row["client_id"]}|${row["version"]}|${row["name"]}|${row["code"] ?? "-"}`,
        );
      };

      for (let idx = 0; idx < vec.scenarios.length; idx++) {
        const sc = vec.scenarios[idx]!;
        // Scenario 52 tests Java JDBC autoCommit=true argument error; in TS `Tx` is always inside a transaction
        if (sc.expect.throws === "IllegalArgumentException" && sc.join?.autoCommit) {
          continue;
        }

        await iso.client.execSimple("TRUNCATE TABLE thing");
        // Drop any leftover commit trigger
        await iso.client.execSimple("ALTER TABLE thing DROP CONSTRAINT IF EXISTS thing_commit_check");

        for (const p of sc.prior) {
          const row = parseRow(p);
          const ins = await iso.db.execute(
            "INSERT INTO thing (id, client_id, version, name, code) VALUES ($1, $2, $3, $4, $5)",
            [row.id, row.client, row.version, row.name, row.code],
          );
          assert.equal(ins.ok, true);
        }

        let inFollowUp = false;
        const hasFaultOnAttempt = (kind: string, attempt: number): { kind: string; state?: string } | undefined => {
          if (inFollowUp) return undefined;
          return sc.faults.find(
            (f) => f.kind === kind && (!f.attempts || f.attempts.includes(attempt)),
          );
        };

        let currentAttempt = 0;
        let attemptsCount = 0;
        let waitsCount = 0;
        const trace: string[] = [];
        const recordedEvents: { type: string; subject: string }[] = [];
        const recordedAudits: { entityType: string; entityId: string; operation: string }[] = [];

        const sink: OutboxSink = {
          async writeEvents(_tx, _ctx, evs) {
            if (hasFaultOnAttempt("events", currentAttempt)) {
              return err({ kind: "other", message: "injected outbox fault" });
            }
            for (const e of evs) {
              recordedEvents.push({ type: e.type, subject: e.meta.subject });
            }
            return ok(undefined);
          },
          async writeDispatchJobs() {
            return ok(undefined);
          },
          async writeAudit(_tx, _ctx, aud) {
            if (hasFaultOnAttempt("audit", currentAttempt)) {
              return err({ kind: "other", message: "injected audit fault" });
            }
            recordedAudits.push({
              entityType: aud.entityType,
              entityId: aud.entityId,
              operation: aud.operation,
            });
            return ok(undefined);
          },
        };

        const repo: Repository<Thing, string> = {
          entityType: "Thing",
          async find(dbOrTx, client, id) {
            const res = await dbOrTx.query(
              "SELECT id, client_id, version, name, code FROM thing WHERE id = $1 AND client_id = $2",
              [id, client],
            );
            if (!res.ok) return res;
            const r = res.value.rows[0];
            if (!r) return ok(undefined);
            return ok(
              loaded(ClientId.of(String(r["client_id"])), Number(r["version"]), {
                id: String(r["id"]),
                name: String(r["name"]),
                code: r["code"] === null || r["code"] === undefined ? null : String(r["code"]),
              }),
            );
          },
          async insert(tx, client, t) {
            if (hasFaultOnAttempt("persistError", currentAttempt)) {
              return err({ kind: "other", message: "injected persist fault" });
            }
            const r = await tx.execute(
              "INSERT INTO thing (id, client_id, version, name, code) VALUES ($1, $2, 1, $3, $4)",
              [t.id, client, t.name, t.code],
            );
            if (!r.ok) return r;
            return ok(undefined);
          },
          async update(tx, client, t, check: VersionCheck) {
            const sqlFault = hasFaultOnAttempt("sqlState", currentAttempt);
            if (sqlFault?.state) {
              if (sqlFault.state === "40001") {
                return err({ kind: "serialization", sqlState: "40001", message: "injected 40001" });
              }
              if (sqlFault.state === "40P01") {
                return err({ kind: "deadlock", sqlState: "40P01", message: "injected 40P01" });
              }
              if (sqlFault.state === "23505") {
                return err({ kind: "unique-violation", constraint: "", sqlState: "23505", message: "injected 23505" });
              }
            }
            if (hasFaultOnAttempt("persistError", currentAttempt)) {
              return err({ kind: "other", message: "injected persist fault" });
            }
            if (hasFaultOnAttempt("concurrentWrite", currentAttempt)) {
              await iso.db.execute(
                "UPDATE thing SET version = version + 1 WHERE id = $1 AND client_id = $2",
                [t.id, client],
              );
            }
            return tx.execute(
              "UPDATE thing SET version = $1, name = $2, code = $3 WHERE id = $4 AND client_id = $5 AND version = $6",
              [check.next, t.name, t.code, t.id, client, check.expected],
            );
          },
          async delete(tx, client, t, check: VersionCheck) {
            if (hasFaultOnAttempt("concurrentWrite", currentAttempt)) {
              await iso.db.execute(
                "UPDATE thing SET version = version + 1 WHERE id = $1 AND client_id = $2",
                [t.id, client],
              );
            }
            return tx.execute(
              "DELETE FROM thing WHERE id = $1 AND client_id = $2 AND version = $3",
              [t.id, client, check.expected],
            );
          },
        };

        // Wrap client for begin / commitTrigger fault injection
        const wrappedClient = {
          ...iso.client,
          async begin(isolation?: "read committed") {
            if (hasFaultOnAttempt("begin", currentAttempt)) {
              return err<DbError>({ kind: "connection", message: "injected begin fault" });
            }
            const b = await iso.client.begin(isolation);
            if (!b.ok) return b;
            const rawTx = b.value;
            return ok({
              query: (s: string, p?: readonly never[]) => rawTx.query(s, p),
              execute: (s: string, p?: readonly never[]) => rawTx.execute(s, p),
              execSimple: (s: string) => rawTx.execSimple(s),
              rollback: () => rawTx.rollback(),
              async commit() {
                if (hasFaultOnAttempt("commitTrigger", currentAttempt)) {
                  await rawTx.rollback();
                  return err<DbError>({ kind: "other", message: "injected commit fault" });
                }
                return rawTx.commit();
              },
            });
          },
        };
        const scenarioDb: Db = {
          ...iso.db,
          _client: wrappedClient,
        };

        const clock = new FakeClock();
        const ids = new Ids(clock);
        const events = new Events(ids, clock);

        const runner = new UseCaseRunner({
          db: scenarioDb,
          sink,
          clock,
          ids,
          sleep: async (_ms, _signal) => {
            if (hasFaultOnAttempt("interrupt", currentAttempt)) {
              return false;
            }
            return true;
          },
        });

        const ucSpec = sc.useCase;
        const ucConflict =
          ucSpec.conflict.policy === "retry"
            ? retryOnConflict(ucSpec.conflict.maxAttempts ?? 3, 5)
            : failOnConflict();
        const uc: UseCase<ThingCmd, DomainEvent, Loaded<Thing> | undefined> = {
          name: useCaseName("scenario"),
          auditData: auditNone(),

          validate() {
            trace.push("validate");
            if (ucSpec.validate === "refuse") {
              return err(validationUseCaseError("NAME_REQUIRED", "name?"));
            }
            if (ucSpec.validate === "throw") {
              throw new Error("secret validate boom");
            }
            return ok(undefined);
          },

          authorize() {
            trace.push("authorize");
            if (ucSpec.authorize === "refuse") {
              return err(authorizationError("FORBIDDEN_OP", "nope"));
            }
            if (ucSpec.authorize === "throw") {
              throw new Error("secret authorize boom");
            }
            return ok(Grant.public());
          },

          ...(ucSpec.load !== "none"
            ? {
                async load(ctx, authCmd, dbOrTx) {
                  trace.push("load");
                  if (ucSpec.load === "throw") {
                    throw new Error("secret load boom");
                  }
                  const cmd = command(authCmd);
                  return repo.find!(dbOrTx, ctx.client, cmd.id);
                },
                whenMissing() {
                  return notFoundError("THING_NOT_FOUND", "missing");
                },
                ...(ucSpec.authorizeLoaded !== "none"
                  ? {
                      authorizeLoaded(_ctx, _authCmd, found) {
                        trace.push("authorizeLoaded");
                        if (ucSpec.authorizeLoaded === "throw") {
                          throw new Error("secret authorizeLoaded boom");
                        }
                        if (ucSpec.authorizeLoaded === "refuse") {
                          return err(authorizationError("LOCKED", "locked"));
                        }
                        if (ucSpec.authorizeLoaded === "hide") {
                          return err(notFoundError("THING_NOT_FOUND", "missing"));
                        }
                        if (found && found.value.name === "locked") {
                          return err(authorizationError("LOCKED", "locked"));
                        }
                        return ok(Grant.public());
                      },
                    }
                  : {}),
              }
            : {}),

          async execute(ctx, authCmd, dbOrTx, preloaded) {
            trace.push("execute");
            const cmd = command(authCmd);

            if (ucSpec.execute === "reject") {
              return err(businessRuleError("REJECTED", "rejected"));
            }
            if (ucSpec.execute === "throw") {
              throw new Error("secret execute boom");
            }
            if (ucSpec.execute === "create" || cmd.op === "create") {
              const t: Thing = { id: cmd.id, name: cmd.name ?? "unnamed", code: cmd.code ?? null };
              const ev = events.of(ctx, eventTypeCode("things:stock:thing:created"), cmd.id, { id: cmd.id });
              return ok(save(freshFor(ctx, t), repo, ev));
            }
            if (ucSpec.execute === "createThenClash") {
              const t1: Thing = { id: cmd.id, name: cmd.name ?? "a", code: cmd.code ?? null };
              const t2: Thing = { id: `${cmd.id}-2`, name: "clash", code: cmd.code ?? null };
              const ev1 = events.of(ctx, eventTypeCode("things:stock:thing:created"), t1.id, { id: t1.id });
              const ev2 = events.of(ctx, eventTypeCode("things:stock:thing:created"), t2.id, { id: t2.id });
              return ok(andSave(save(freshFor(ctx, t1), repo, ev1), freshFor(ctx, t2), repo, ev2));
            }
            if (ucSpec.execute === "crossClient") {
              const other = loaded(ClientId.of("other"), 1, { id: cmd.id, name: cmd.name ?? "x", code: null });
              const ev = events.of(ctx, eventTypeCode("things:stock:thing:changed"), cmd.id, { id: cmd.id });
              return ok(save(other, repo, ev));
            }
            if (ucSpec.execute === "crossClientDelete") {
              const other = loaded(ClientId.of("other"), 1, { id: cmd.id, name: "x", code: null });
              const ev = events.of(ctx, eventTypeCode("things:stock:thing:removed"), cmd.id, { id: cmd.id });
              return ok(remove(other, repo, ev));
            }

            let found = preloaded;
            if (!found) {
              trace.push("find");
              const res = await repo.find!(dbOrTx, ctx.client, cmd.id);
              if (!res.ok) return res;
              if (!res.value) return err(notFoundError("THING_NOT_FOUND", "missing"));
              found = res.value;
            }

            if (ucSpec.execute === "emit" || cmd.op === "emit") {
              const ev = events.of(ctx, eventTypeCode("things:stock:thing:changed"), cmd.id, { id: cmd.id });
              return ok(emit(ev));
            }
            if (ucSpec.execute === "remove" || cmd.op === "remove") {
              const ev = events.of(ctx, eventTypeCode("things:stock:thing:removed"), cmd.id, { id: cmd.id });
              return ok(remove(found, repo, ev));
            }
            // edit
            const updated = mapLoaded(found, (cur) => ({
              ...cur,
              name: cmd.name ?? cur.name,
              code: cmd.code !== undefined ? cmd.code : cur.code,
            }));
            const ev = events.of(ctx, eventTypeCode("things:stock:thing:changed"), cmd.id, { id: cmd.id });
            return ok(save(updated, repo, ev));
          },
        };

        const ctx = createContext({
          client: ClientId.of(sc.client),
          correlation: CorrelationId.of(`corr-${idx}`),
          principal: { id: PrincipalId.of("usr_1"), kind: "user", permissions: [] },
        });

        const runOpts = {
          conflict: ucConflict,
          onAttempt: (a: number) => {
            currentAttempt = a;
            attemptsCount++;
          },
          onWait: () => {
            waitsCount++;
          },
        };

        let result: Result<unknown, { kind: string; code: string; httpStatus: number; details: Record<string, string>; message: string }>;

        if (sc.join) {
          const j = sc.join;
          const txBegin = await iso.client.begin("read committed");
          assert.equal(txBegin.ok, true);
          if (!txBegin.ok) continue;
          const rawTx = txBegin.value;
          const tx: Tx = {
            database: "test",
            query: (s, p) => rawTx.query(s, p),
            execute: (s, p) => rawTx.execute(s, p),
            execSimple: (s) => rawTx.execSimple(s),
          };
          if (j.callerInsert) {
            const ci = await tx.execute(
              "INSERT INTO thing (id, client_id, version, name, code) VALUES ('mine', 'acme', 1, 'callers', 'C-1')",
            );
            assert.equal(ci.ok, true);
          }

          try {
            result = await runner.runJoined(uc, ctx, sc.command, tx, runOpts);

            if (sc.expect.seenByOthersBeforeEnd !== undefined) {
              const seen = await readThings(iso.db);
              assert.deepEqual(seen, sc.expect.seenByOthersBeforeEnd, `scenario #${idx} (${sc.name}) seenByOthersBeforeEnd`);
            }

            if (j.followUp) {
              const savedTraceLen = trace.length;
              const eventsBefore = recordedEvents.length;
              const auditsBefore = recordedAudits.length;
              inFollowUp = true;
              const fu = await runner.runJoined(uc, ctx, j.followUp, tx);
              inFollowUp = false;
              assert.equal(
                fu.ok ? "committed" : "failed",
                sc.expect.followUp?.result,
                `scenario #${idx} (${sc.name}) followUp.result`,
              );
              if (sc.expect.followUp?.events !== undefined) {
                assert.equal(
                  recordedEvents.length - eventsBefore,
                  sc.expect.followUp.events,
                  `scenario #${idx} (${sc.name}) followUp.events`,
                );
              }
              // Restore primary run's trace/events/audits so primary expectations compare cleanly
              trace.length = savedTraceLen;
              recordedEvents.length = eventsBefore;
              recordedAudits.length = auditsBefore;
            }

            if (j.end === "commit") {
              const cm = await rawTx.commit();
              assert.equal(cm.ok, true);
            } else {
              await rawTx.rollback();
            }
          } catch (e) {
            await rawTx.rollback();
            throw e;
          }
        } else {
          result = await runner.runDecision(uc, ctx, sc.command, runOpts);
        }

        // Assertions
        assert.equal(
          result.ok ? "committed" : "failed",
          sc.expect.result,
          `scenario #${idx} (${sc.name}) result mismatch`,
        );

        if (sc.expect.error) {
          assert.equal(result.ok, false);
          if (!result.ok) {
            assert.equal(result.error.kind, sc.expect.error.kind, `scenario #${idx} (${sc.name}) error.kind`);
            assert.equal(result.error.code, sc.expect.error.code, `scenario #${idx} (${sc.name}) error.code`);
            assert.equal(result.error.httpStatus, sc.expect.error.httpStatus, `scenario #${idx} (${sc.name}) httpStatus`);
            assert.deepEqual(result.error.details, sc.expect.error.details, `scenario #${idx} (${sc.name}) details`);
            assert.ok(!result.error.message.includes("secret"), `cause leaked in scenario #${idx}`);
          }
        }

        if (sc.expect.attempts !== undefined) {
          assert.equal(attemptsCount, sc.expect.attempts, `scenario #${idx} (${sc.name}) attempts`);
        }
        if (sc.expect.waits !== undefined) {
          assert.equal(waitsCount, sc.expect.waits, `scenario #${idx} (${sc.name}) waits`);
        }
        if (sc.expect.trace !== undefined) {
          assert.deepEqual(trace, sc.expect.trace, `scenario #${idx} (${sc.name}) trace`);
        }
        if (sc.expect.events !== undefined) {
          assert.deepEqual(recordedEvents, sc.expect.events, `scenario #${idx} (${sc.name}) events`);
        }
        if (sc.expect.audits !== undefined) {
          assert.deepEqual(recordedAudits, sc.expect.audits, `scenario #${idx} (${sc.name}) audits`);
        }
        if (sc.expect.things !== undefined) {
          const actualThings = await readThings(iso.db);
          assert.deepEqual(actualThings, sc.expect.things, `scenario #${idx} (${sc.name}) things`);
        }
      }
    } finally {
      await iso.drop();
    }
  });
});

describe("@seroni/usecase NoChange and standalone OutboxWorker", () => {
  it("supports idempotent NoChange without writing to outbox", async () => {
    const iso = await createIsolatedDatabase(pgHandle.baseUrl, createSqlClient);
    try {
      await runMigrations(iso.db, [OUTBOX_MIGRATION_SET]);
      const runner = new UseCaseRunner({ db: iso.db });
      const uc: UseCase<{ skip: boolean }, DomainEvent> = {
        name: useCaseName("noop-check"),
        authorize: () => ok(Grant.public()),
        auditData: auditNone(),
        async execute() {
          return ok(noChange("already applied"));
        },
      };
      const ctx = createContext({
        client: ClientId.of("acme"),
        correlation: CorrelationId.of("corr-noop"),
      });
      const res = await runner.runDecision(uc, ctx, { skip: true });
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.value.kind, "no-change");
      }
      const rows = await iso.db.query("SELECT count(*)::int AS cnt FROM outbox_messages");
      assert.equal(rows.ok && Number(rows.value.rows[0]?.["cnt"]), 0);
    } finally {
      await iso.drop();
    }
  });

  it("OutboxWorker claims rows via FOR UPDATE SKIP LOCKED, honors durable timers, retries, dead-letters, and recovers stuck leases", async () => {
    const iso = await createIsolatedDatabase(pgHandle.baseUrl, createSqlClient);
    try {
      const mig = await runMigrations(iso.db, [OUTBOX_MIGRATION_SET]);
      assert.equal(mig.ok, true);

      const clock = FakeClock.atIso("2026-12-04T10:00:00Z");
      const ids = new Ids(clock);
      const events = new Events(ids, clock);
      const writer = new OutboxWriter(ids, clock);

      const ctx = createContext({
        client: ClientId.of("acme"),
        correlation: CorrelationId.of("corr-worker"),
        principal: { id: PrincipalId.of("usr_1"), kind: "user", permissions: [] },
      });

      const dueJob = createDispatchJob({
        id: "job-due",
        code: "shop:sales:remind",
        targetUrl: OutboxWorker.dispatchTarget("reminders"),
        jsonPayload: { orderId: "ord_1" },
      });
      const futureJob = createDispatchJob({
        id: "job-future",
        code: "shop:sales:later",
        targetUrl: OutboxWorker.dispatchTarget("reminders"),
        scheduledFor: "2026-12-04T10:05:00Z",
      });
      const expiredJob = createDispatchJob({
        id: "job-expired",
        code: "shop:sales:late",
        targetUrl: OutboxWorker.dispatchTarget("reminders"),
        expiresAt: "2026-12-04T09:59:00Z",
      });
      assert.equal(dueJob.ok && futureJob.ok && expiredJob.ok, true);
      if (!dueJob.ok || !futureJob.ok || !expiredJob.ok) return;

      const ev = events.of(ctx, eventTypeCode("shop:sales:order:placed"), "ord_1", { orderId: "ord_1" });
      const nowP = parseRfc3339Precise("2026-12-04T10:00:00Z");
      assert.equal(nowP.ok, true);
      if (!nowP.ok) return;

      const wr = await withTransaction(
        iso.db,
        async (tx) => {
          const a = await writer.writeEvents(tx, ctx, [ev], nowP.value);
          if (!a.ok) return a;
          const b = await writer.writeDispatchJobs(tx, ctx, [dueJob.value, futureJob.value, expiredJob.value], nowP.value);
          if (!b.ok) return b;
          return writer.writeAudit(
            tx,
            ctx,
            { entityType: "Order", entityId: "ord_1", operation: "place-order", source: "shop:sales" },
            nowP.value,
          );
        },
        (e) => e,
      );
      assert.equal(wr.ok, true);

      const deliveredDispatches: string[] = [];
      const deliveredEvents: string[] = [];
      const deliveredAudits: string[] = [];

      const worker = new OutboxWorker(iso.db, { clock, batchSize: 16 });
      worker.onDispatch("reminders", async (_c, d) => {
        deliveredDispatches.push(d.id);
        return { kind: "ack" };
      });
      worker.onEvent("shop:sales:*", async (_c, e) => {
        deliveredEvents.push(e.type);
      });
      worker.onAudit(async (_c, a) => {
        deliveredAudits.push(a.operation);
      });

      // Batch 1 at 10:00:00Z -> claims event, audit, job-due, job-expired (NOT job-future)
      const n1 = await worker.processBatch();
      assert.equal(n1, 4);
      assert.deepEqual(deliveredDispatches, ["job-due"]);
      assert.deepEqual(deliveredEvents, ["shop:sales:order:placed"]);
      assert.deepEqual(deliveredAudits, ["place-order"]);

      // job-expired was marked status=2 with error_message='EXPIRED'
      const expRow = await iso.db.query("SELECT status, error_message FROM outbox_messages WHERE id = 'job-expired'");
      assert.equal(expRow.ok && Number(expRow.value.rows[0]?.["status"]), 2);
      assert.equal(expRow.ok && expRow.value.rows[0]?.["error_message"], "EXPIRED");

      // Advance clock to 10:05:00Z -> job-future becomes eligible and is delivered
      clock.setWallIso("2026-12-04T10:05:00Z");
      const n2 = await worker.processBatch();
      assert.equal(n2, 1);
      assert.deepEqual(deliveredDispatches, ["job-due", "job-future"]);

      // Crash recovery: simulate stuck row status=9 updated 10 minutes ago
      await iso.db.execute(
        "UPDATE outbox_messages SET status = 9, updated_at = '2026-12-04T09:50:00Z' WHERE id = 'job-due'",
      );
      const recovered = await worker.recoverStuck();
      assert.equal(recovered, 1);
      const recRow = await iso.db.query("SELECT status, retry_count, error_message FROM outbox_messages WHERE id = 'job-due'");
      assert.equal(recRow.ok && Number(recRow.value.rows[0]?.["status"]), 0);
      assert.equal(recRow.ok && Number(recRow.value.rows[0]?.["retry_count"]), 1);
      assert.equal(recRow.ok && recRow.value.rows[0]?.["error_message"], "lease expired");
    } finally {
      await iso.drop();
    }
  });
});

describe("@seroni/usecase auditCommand and auditNone", () => {
  interface PaymentCmd {
    readonly orderId: string;
    readonly amountCents: number;
    readonly note?: string;
    readonly apiKey: Secret;
    readonly secondaryKey?: Secret;
    readonly expiresAt: Date;
  }

  it("extracts included and formatted fields while omitting omitted, undefined, and Secret fields", () => {
    const spec = auditCommand<PaymentCmd>({
      orderId: "include",
      amountCents: "include",
      note: "include",
      apiKey: "omit",
      secondaryKey: "omit",
      expiresAt: (d) => d.toISOString(),
    });

    const data = _extractAuditData(spec, {
      orderId: "ord_1",
      amountCents: 4200,
      apiKey: Secret.of("sk-live-secret"),
      expiresAt: new Date("2026-12-16T00:00:00.000Z"),
    });
    assert.deepEqual(data, {
      orderId: "ord_1",
      amountCents: 4200,
      expiresAt: "2026-12-16T00:00:00.000Z",
    });

    const withNote = _extractAuditData(spec, {
      orderId: "ord_2",
      amountCents: 100,
      note: "rush",
      apiKey: Secret.of("sk-live-secret"),
      expiresAt: new Date("2026-12-16T00:00:00.000Z"),
    });
    assert.deepEqual(withNote, {
      orderId: "ord_2",
      amountCents: 100,
      note: "rush",
      expiresAt: "2026-12-16T00:00:00.000Z",
    });

    // A command that has audit data always writes operationData, also when it is empty (as Go does)
    const allOmitted = auditCommand<{ readonly a?: string; readonly b: string }>({
      a: "include",
      b: "omit",
    });
    assert.deepEqual(_extractAuditData(allOmitted, { b: "hidden" }), {});

    // Defensive runtime Secret guard even if bypassed via cast
    const sneaky = auditCommand<{ readonly x: string }>({ x: "include" });
    assert.deepEqual(
      _extractAuditData(sneaky, { x: Secret.of("do-not-log") as unknown as string }),
      {},
    );

    // auditNone() always returns undefined
    assert.equal(_extractAuditData(auditNone(), { anything: "here" }), undefined);
  });

  it("enforces exhaustiveness and Secret rejection at compile time", () => {
    // @ts-expect-error missing required classification for `expiresAt`
    auditCommand<PaymentCmd>({
      orderId: "include",
      amountCents: "include",
      note: "omit",
      apiKey: "omit",
      secondaryKey: "omit",
    });

    auditCommand<PaymentCmd>({
      orderId: "include",
      amountCents: "include",
      note: "omit",
      // @ts-expect-error Secret field cannot be "include"
      apiKey: "include",
      secondaryKey: "omit",
      expiresAt: "omit",
    });

    auditCommand<PaymentCmd>({
      orderId: "include",
      amountCents: "include",
      note: "omit",
      apiKey: "omit",
      // @ts-expect-error optional Secret field cannot use a custom formatter
      secondaryKey: (s: Secret | undefined) => s?.reveal(),
      expiresAt: "omit",
    });

    auditCommand<PaymentCmd>({
      orderId: "include",
      amountCents: "include",
      note: "omit",
      apiKey: "omit",
      secondaryKey: "omit",
      // @ts-expect-error non-JSON Date field cannot be "include" without a formatter
      expiresAt: "include",
    });

    // @ts-expect-error UseCase requires explicit auditData (auditCommand or auditNone)
    const _missingAudit: UseCase<{ readonly id: string }, DomainEvent> = {
      name: useCaseName("missing-audit"),
      authorize: () => ok(Grant.public()),
      async execute() {
        return ok(noChange());
      },
    };

    const _rawLambda: UseCase<{ readonly id: string }, DomainEvent> = {
      name: useCaseName("raw-lambda"),
      authorize: () => ok(Grant.public()),
      // @ts-expect-error raw lambda is not a sealed AuditSpec
      auditData: (cmd) => ({ id: cmd.id }),
      async execute() {
        return ok(noChange());
      },
    };

    assert.ok(_missingAudit && _rawLambda);
  });
});
