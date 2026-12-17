import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
  App,
  ClientId,
  CorrelationId,
  PrincipalId,
  createContext,
  err,
  eventTypeCode,
  memoryLogger,
  ok,
  permission,
  useCaseName,
  type EnvironmentPort,
  type FileSystemPort,
  type LoopGate,
  type Metrics,
  type Result,
} from "@seroni/core";
import { runMigrations, type Db, type DbError, type Tx } from "@seroni/db";
import { createSqlClient } from "@seroni/runtime";
import {
  FakeClock,
  acquireTestPostgres,
  createIsolatedDatabase,
  deterministicIds,
  type IsolatedDatabase,
} from "@seroni/testing";
import {
  Events,
  Grant,
  OUTBOX_MIGRATION_SET,
  UseCaseRunner,
  andPlan,
  auditNone,
  command,
  emit,
  freshFor,
  loaded,
  noChange,
  retryOnConflict,
  save,
  type DomainEvent,
  type Loaded,
  type Repository,
  type UseCase,
  type VersionCheck,
} from "@seroni/usecase";
import {
  OUTBOX_TYPE_USAGE,
  REFUSALS_PER_PASS,
  REFUSAL_COUNTED_KEY,
  TestMeteringPlatform,
  UNDECLARED_METER,
  UNKNOWN_CODE,
  andRecordUsage,
  buildMeters,
  meteringModule,
  newMeter,
  recordedUsage,
  toUseCaseError,
} from "../src/index.ts";

const SHIPMENTS_DISPATCHED = newMeter(
  "orders:fulfilment:shipment:dispatched",
  "count",
  "Shipments dispatched",
  "One per shipment handed to a carrier.",
);

const PAGES_RENDERED = newMeter(
  "orders:documents:document:pages-rendered",
  "pages",
  "Pages rendered",
  "",
);

const SHIPMENT_EVENT_TYPE = eventTypeCode("orders:fulfilment:shipment:dispatched");

function emptyFs(): FileSystemPort {
  return {
    async readText() {
      return { ok: false, error: "not-found" };
    },
    async exists() {
      return false;
    },
  };
}

function envOf(entries: Record<string, string>): EnvironmentPort {
  return {
    get(name: string): string | undefined {
      return entries[name];
    },
  };
}

function counterValue(metrics: Metrics, name: string, labels: Record<string, string>): number {
  const snap = metrics.snapshot();
  for (const fam of snap.families) {
    if (fam.name !== name) continue;
    for (const s of fam.series) {
      if (s.kind !== "counter") continue;
      let match = true;
      for (const [k, v] of Object.entries(labels)) {
        if (s.labels[k] !== v) {
          match = false;
          break;
        }
      }
      if (match && Object.keys(s.labels).length === Object.keys(labels).length) {
        return s.value;
      }
    }
  }
  return 0;
}

function clientCtx(client = "acme", corr = "corr-1") {
  return createContext({
    client: ClientId.of(client),
    correlation: CorrelationId.of(corr),
    principal: {
      id: PrincipalId.of("usr_1"),
      kind: "user",
      permissions: [permission("orders:fulfilment:shipment:dispatch")],
    },
  });
}

interface Shipment {
  readonly id: string;
  readonly note: string;
}

class ShipmentRepo implements Repository<Shipment, string> {
  readonly entityType = "Shipment";
  failInsert = false;
  failFirstUpdate = false;
  #updateCount = 0;

  async find(
    db: Db | Tx,
    client: ClientId,
    id: string,
  ): Promise<Result<Loaded<Shipment> | undefined, DbError>> {
    const res = await db.query(
      "SELECT note, version FROM shipments WHERE id = $1 AND client_id = $2",
      [id, client],
    );
    if (!res.ok) return res;
    const row = res.value.rows[0];
    if (!row) return ok(undefined);
    return ok(
      loaded(client, Number(row["version"]), {
        id,
        note: String(row["note"]),
      }),
    );
  }

  async insert(tx: Tx, client: ClientId, aggregate: Shipment): Promise<Result<void, DbError>> {
    if (this.failInsert) {
      return err({ kind: "other", message: "simulated disk full" });
    }
    const res = await tx.execute(
      "INSERT INTO shipments (id, client_id, note, version) VALUES ($1, $2, $3, 1)",
      [aggregate.id, client, aggregate.note],
    );
    if (!res.ok) return res;
    return ok(undefined);
  }

  async update(
    tx: Tx,
    client: ClientId,
    aggregate: Shipment,
    check: VersionCheck,
  ): Promise<Result<number, DbError>> {
    this.#updateCount += 1;
    if (this.failFirstUpdate && this.#updateCount === 1) {
      // Simulate concurrent modification (0 rows updated -> STALE_AGGREGATE)
      return ok(0);
    }
    return tx.execute(
      "UPDATE shipments SET note = $1, version = $2 WHERE id = $3 AND client_id = $4 AND version = $5",
      [aggregate.note, check.next, aggregate.id, client, check.expected],
    );
  }

  async delete(
    tx: Tx,
    client: ClientId,
    aggregate: Shipment,
    check: VersionCheck,
  ): Promise<Result<number, DbError>> {
    return tx.execute(
      "DELETE FROM shipments WHERE id = $1 AND client_id = $2 AND version = $3",
      [aggregate.id, client, check.expected],
    );
  }
}

describe("PostgreSQL 18 integration: outbox recording, UseCaseRunner, log driver, and refusals", () => {
  let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;

  before(async () => {
    pg = await acquireTestPostgres();
  });

  after(() => {
    pg.release();
  });

  async function freshDb(): Promise<IsolatedDatabase> {
    const iso = await createIsolatedDatabase(pg.baseUrl, createSqlClient);
    const migRes = await runMigrations(iso.db, [OUTBOX_MIGRATION_SET]);
    assert.equal(migRes.ok, true, migRes.ok ? "" : migRes.error.message);
    const tblRes = await iso.client.execSimple(
      "CREATE TABLE shipments (id VARCHAR(64) PRIMARY KEY, client_id VARCHAR(100) NOT NULL, note TEXT NOT NULL, version INTEGER NOT NULL)",
    );
    assert.equal(tblRes.ok, true);
    return iso;
  }

  it("writes USAGE outbox rows atomically via recordCommitted and recordBatch", async () => {
    const iso = await freshDb();
    try {
      const clock = FakeClock.atIso("2026-12-04T10:15:30.120Z");
      const app = App.declare({
        name: "orders",
        fs: emptyFs(),
        env: envOf({
          APP_ENV: "test",
          METERING_DRIVER: "platform",
          METERING_REFUSALS_INTERVAL: "0s",
        }),
        clock,
        logger: memoryLogger(clock),
      });
      const declared = app.module(meteringModule([SHIPMENTS_DISPATCHED, PAGES_RENDERED]));
      const cfg = await app.configure();
      assert.equal(cfg.ok, true);
      if (!cfg.ok) return;

      const boot = { ...cfg.value.boot, ids: deterministicIds(clock, 1) };
      const built = buildMeters({
        boot,
        declared,
        platform: new TestMeteringPlatform("orders"),
        db: iso.db,
      });
      assert.equal(built.ok, true);
      if (!built.ok) return;
      const meters = built.value;

      // Single committed record with traceparent header
      const recRes = await meters.recordCommitted(iso.db, clientCtx("acme", "corr-42"), SHIPMENTS_DISPATCHED, 3, {
        reference: "ship_<7>&",
        headers: { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" },
      });
      assert.equal(recRes.ok, true);
      if (!recRes.ok) return;

      // Verify raw row columns (message_group NULL, traceparent in headers JSONB object and NOT in payload)
      const rawRow = await iso.db.query(
        "SELECT id, type, message_group, status, client_id, payload_size, headers, jsonb_typeof(headers) AS headers_type, payload FROM outbox_messages WHERE id = $1",
        [recRes.value.id],
      );
      assert.equal(rawRow.ok, true);
      if (!rawRow.ok) return;
      const row = rawRow.value.rows[0]!;
      assert.equal(row["type"], OUTBOX_TYPE_USAGE);
      assert.equal(row["message_group"], null);
      assert.equal(Number(row["status"]), 0);
      assert.equal(row["client_id"], "acme");
      assert.equal(Number(row["payload_size"]), Buffer.byteLength(recRes.value.payload, "utf8"));
      assert.equal(String(row["payload"]).includes("traceparent"), false);
      assert.equal(row["headers_type"], "object");
      const hdrs =
        typeof row["headers"] === "string"
          ? (JSON.parse(row["headers"]) as Record<string, unknown>)
          : (row["headers"] as Record<string, unknown>);
      assert.equal(
        hdrs["traceparent"],
        "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
      );

      // Invalid batch item writes ZERO rows (all-or-nothing upfront validation)
      const badBatch = await meters.recordBatch(iso.db, clientCtx("acme", "corr-bad"), [
        { meter: SHIPMENTS_DISPATCHED, quantity: 2 },
        { meter: PAGES_RENDERED, quantity: 0 },
      ]);
      assert.equal(badBatch.ok, false);

      // Valid batch writes all rows in one transaction
      const goodBatch = await meters.recordBatch(iso.db, clientCtx("globex", "corr-batch"), [
        { meter: SHIPMENTS_DISPATCHED, quantity: 2, options: { reference: "ord-1" } },
        { meter: PAGES_RENDERED, quantity: 14, options: { reference: "doc-9" } },
      ]);
      assert.equal(goodBatch.ok, true);

      const all = await recordedUsage(iso.db);
      assert.equal(all.ok, true);
      if (!all.ok) return;
      assert.equal(all.value.length, 3);
      assert.equal(all.value[0]!.meter, SHIPMENTS_DISPATCHED.code);
      assert.equal(all.value[0]!.quantity, 3);
      assert.equal(all.value[0]!.reference, "ship_<7>&");
      assert.equal(all.value[1]!.clientCode, "globex");
      assert.equal(all.value[1]!.quantity, 2);
      assert.equal(all.value[2]!.meter, PAGES_RENDERED.code);
      assert.equal(all.value[2]!.quantity, 14);

      assert.equal(
        counterValue(boot.metrics, "fw_usage_recorded_total", { meter: SHIPMENTS_DISPATCHED.code }),
        2,
      );
      assert.equal(
        counterValue(boot.metrics, "fw_usage_recorded_total", { meter: PAGES_RENDERED.code }),
        1,
      );
    } finally {
      await iso.drop();
    }
  });

  it("integrates atomically with UseCaseRunner: commit, rollback, conflict retry, NoChange, andPlan, and cross-client guard", async () => {
    const iso = await freshDb();
    try {
      const clock = FakeClock.atIso("2026-12-04T10:15:30Z");
      const app = App.declare({
        name: "orders",
        fs: emptyFs(),
        env: envOf({
          APP_ENV: "test",
          METERING_DRIVER: "platform",
          METERING_REFUSALS_INTERVAL: "0s",
        }),
        clock,
        logger: memoryLogger(clock),
      });
      const declared = app.module(meteringModule([SHIPMENTS_DISPATCHED, PAGES_RENDERED]));
      const cfg = await app.configure();
      assert.equal(cfg.ok, true);
      if (!cfg.ok) return;

      const boot = { ...cfg.value.boot, ids: deterministicIds(clock, 10) };
      const built = buildMeters({
        boot,
        declared,
        platform: new TestMeteringPlatform("orders"),
        db: iso.db,
      });
      assert.equal(built.ok, true);
      if (!built.ok) return;
      const meters = built.value;
      const events = new Events(boot.ids, clock);
      const runner = new UseCaseRunner({
        db: iso.db,
        clock,
        ids: boot.ids,
        metrics: boot.metrics,
        logger: boot.logger,
      });
      const repo = new ShipmentRepo();

      interface DispatchCmd {
        readonly id: string;
        readonly note: string;
        readonly pages: number;
        readonly noop?: boolean;
      }

      const dispatchUc: UseCase<DispatchCmd, DomainEvent> = {
        name: useCaseName("dispatch-shipment"),
        auditData: auditNone(),
        authorize() {
          return ok(Grant.service());
        },
        async execute(ctx, auth) {
          const cmd = command(auth);
          if (cmd.noop) return ok(noChange("already dispatched"));
          const ev = events.of(ctx, SHIPMENT_EVENT_TYPE, cmd.id, { shipmentId: cmd.id });
          const s1 = meters.record(ctx, SHIPMENTS_DISPATCHED, 1, { reference: cmd.id });
          if (!s1.ok) return err(toUseCaseError(s1.error));
          const s2 = meters.record(ctx, PAGES_RENDERED, cmd.pages, { reference: cmd.id });
          if (!s2.ok) return err(toUseCaseError(s2.error));
          return ok(
            andRecordUsage(save(freshFor(ctx, { id: cmd.id, note: cmd.note }), repo, ev), s1.value, s2.value),
          );
        },
      };

      // 1. Atomic commit writes aggregate + EVENT + AUDIT_LOG + 2 USAGE rows
      const r1 = await runner.run(dispatchUc, clientCtx("acme", "corr-uc-1"), {
        id: "shp_1",
        note: "initial",
        pages: 4,
      });
      assert.equal(r1.ok, true);
      let rows = await recordedUsage(iso.db);
      assert.equal(rows.ok, true);
      assert.equal(rows.ok ? rows.value.length : -1, 2);
      assert.equal(
        counterValue(boot.metrics, "fw_usage_recorded_total", { meter: SHIPMENTS_DISPATCHED.code }),
        1,
      );
      assert.equal(
        counterValue(boot.metrics, "fw_usage_recorded_total", { meter: PAGES_RENDERED.code }),
        1,
      );

      // 2. Persist failure rolls back USAGE rows AND does not increment metric
      repo.failInsert = true;
      const rFail = await runner.run(dispatchUc, clientCtx("acme", "corr-uc-fail"), {
        id: "shp_fail",
        note: "boom",
        pages: 2,
      });
      repo.failInsert = false;
      assert.equal(rFail.ok, false);
      rows = await recordedUsage(iso.db);
      assert.equal(rows.ok && rows.value.length, 2);
      assert.equal(
        counterValue(boot.metrics, "fw_usage_recorded_total", { meter: SHIPMENTS_DISPATCHED.code }),
        1,
      );

      // 3. NoChange writes nothing and counts nothing
      const rNoop = await runner.runDecision(dispatchUc, clientCtx("acme", "corr-noop"), {
        id: "shp_noop",
        note: "none",
        pages: 1,
        noop: true,
      });
      assert.equal(rNoop.ok, true);
      assert.equal(rNoop.ok && rNoop.value.kind, "no-change");
      rows = await recordedUsage(iso.db);
      assert.equal(rows.ok && rows.value.length, 2);

      // 4. Optimistic lock conflict + retryOnConflict(3): attempt 1 rolls back, attempt 2 commits ONCE!
      repo.failFirstUpdate = true;
      const updateUc: UseCase<{ readonly id: string; readonly note: string }, DomainEvent, Loaded<Shipment>> = {
        name: useCaseName("update-shipment"),
        auditData: auditNone(),
        authorize() {
          return ok(Grant.service());
        },
        load(ctx, auth, db) {
          return repo.find(db, ctx.client, command(auth).id);
        },
        async execute(ctx, auth, _db, loadedShip) {
          const cmd = command(auth);
          const ev = events.of(ctx, SHIPMENT_EVENT_TYPE, cmd.id, { note: cmd.note });
          const rec = meters.record(ctx, SHIPMENTS_DISPATCHED, 1, { reference: cmd.id });
          if (!rec.ok) return err(toUseCaseError(rec.error));
          const updated: Loaded<Shipment> = loaded(loadedShip.client, loadedShip.version, {
            id: loadedShip.value.id,
            note: cmd.note,
          });
          return ok(andRecordUsage(save(updated, repo, ev), rec.value));
        },
      };

      const attempts: number[] = [];
      const rRetry = await runner.run(updateUc,
        clientCtx("acme", "corr-retry"),
        { id: "shp_1", note: "retried" },
        {
          conflict: retryOnConflict(3, 5),
          onAttempt: (a) => attempts.push(a),
        },
      );
      assert.equal(rRetry.ok, true);
      assert.deepEqual(attempts, [1, 2]);
      rows = await recordedUsage(iso.db);
      assert.equal(rows.ok && rows.value.length, 3); // 2 from before + EXACTLY 1 from retry!
      assert.equal(
        counterValue(boot.metrics, "fw_usage_recorded_total", { meter: SHIPMENTS_DISPATCHED.code }),
        2, // 1 from before + EXACTLY 1 from retry!
      );

      // 5. Composed plan via andPlan preserves and counts UsageSteps from both plans
      const composedUc: UseCase<{ readonly id: string }, DomainEvent> = {
        name: useCaseName("composed-meter"),
        auditData: auditNone(),
        authorize() {
          return ok(Grant.service());
        },
        async execute(ctx, auth) {
          const id = command(auth).id;
          const evA = events.of(ctx, SHIPMENT_EVENT_TYPE, id, { part: "a" });
          const evB = events.of(ctx, SHIPMENT_EVENT_TYPE, id, { part: "b" });
          const recA = meters.record(ctx, SHIPMENTS_DISPATCHED, 1, { reference: `${id}-a` });
          const recB = meters.record(ctx, PAGES_RENDERED, 7, { reference: `${id}-b` });
          if (!recA.ok || !recB.ok) return err(toUseCaseError(!recA.ok ? recA.error : recB.error));
          const planA = andRecordUsage(emit(evA), recA.value);
          const planB = andRecordUsage(emit(evB), recB.value);
          return ok(andPlan(planA, planB));
        },
      };
      const rComp = await runner.run(composedUc, clientCtx("acme", "corr-comp"), {
        id: "cmp_1",
      });
      assert.equal(rComp.ok, true);
      rows = await recordedUsage(iso.db);
      assert.equal(rows.ok && rows.value.length, 5);
      assert.equal(
        counterValue(boot.metrics, "fw_usage_recorded_total", { meter: SHIPMENTS_DISPATCHED.code }),
        3,
      );
      assert.equal(
        counterValue(boot.metrics, "fw_usage_recorded_total", { meter: PAGES_RENDERED.code }),
        2,
      );

      // 6. Cross-client invariant check refuses attaching another client's UsageStep
      const crossClientUc: UseCase<Record<string, never>, DomainEvent> = {
        name: useCaseName("cross-client-usage"),
        auditData: auditNone(),
        authorize() {
          return ok(Grant.service());
        },
        async execute(ctx) {
          const ev = events.of(ctx, SHIPMENT_EVENT_TYPE, "x1", {});
          const otherRec = meters.record(clientCtx("globex", "corr-other"), SHIPMENTS_DISPATCHED, 1);
          if (!otherRec.ok) return err(toUseCaseError(otherRec.error));
          return ok(andRecordUsage(emit(ev), otherRec.value));
        },
      };
      const rCross = await runner.run(crossClientUc, clientCtx("acme", "corr-cross"), {});
      assert.equal(rCross.ok, false);
      if (!rCross.ok) {
        assert.equal(rCross.error.code, "CROSS_CLIENT_WRITE");
      }
      rows = await recordedUsage(iso.db);
      assert.equal(rows.ok && rows.value.length, 5);
    } finally {
      await iso.drop();
    }
  });

  it("runs log driver DB delivery pass (metering-log) marking rows handled and logging INFO without reference", async () => {
    const iso = await freshDb();
    try {
      const clock = FakeClock.atIso("2026-12-04T10:15:30Z");
      const logger = memoryLogger(clock);
      const app = App.declare({
        name: "orders",
        fs: emptyFs(),
        env: envOf({ APP_ENV: "test", METERING_DRIVER: "log" }),
        clock,
        logger,
      });
      const declared = app.module(meteringModule([SHIPMENTS_DISPATCHED]));
      const cfg = await app.configure();
      assert.equal(cfg.ok, true);
      if (!cfg.ok) return;

      const built = buildMeters({
        boot: cfg.value.boot,
        declared,
        db: iso.db,
      });
      assert.equal(built.ok, true);
      if (!built.ok) return;
      const meters = built.value;

      const rec = await meters.recordCommitted(iso.db, clientCtx("acme", "corr-log"), SHIPMENTS_DISPATCHED, 9, {
        reference: "private-ref-99",
      });
      assert.equal(rec.ok, true);
      if (!rec.ok) return;

      // Before pass: status = 0
      const before = await recordedUsage(iso.db);
      assert.equal(before.ok, true);
      assert.equal(before.ok && before.value[0]!.status, 0);

      // Run log pass -> marks status 1 and logs INFO (without reference)
      logger.clear();
      const pass1 = await meters.runLogPass(iso.db);
      assert.equal(pass1.ok, true);
      assert.equal(pass1.ok && pass1.value, 1);

      const after = await recordedUsage(iso.db);
      assert.equal(after.ok, true);
      assert.equal(after.ok && after.value[0]!.status, 1);

      const infoLogs = logger.records.filter((r) => r.msg === "usage recorded (log driver)");
      assert.equal(infoLogs.length, 1);
      assert.equal(infoLogs[0]!.fields["meter"], SHIPMENTS_DISPATCHED.code);
      assert.equal(infoLogs[0]!.fields["quantity"], 9);
      assert.equal(infoLogs[0]!.fields["client"], "acme");
      assert.equal(infoLogs[0]!.fields["id"], rec.value.id);
      assert.equal(infoLogs[0]!.fields["reference"], undefined);

      // Second pass finds 0 pending rows
      const pass2 = await meters.runLogPass(iso.db);
      assert.equal(pass2.ok && pass2.value, 0);
    } finally {
      await iso.drop();
    }
  });

  it("counts and logs refused USAGE rows once per row, preserves trace headers and platform columns, and bounds per pass", async () => {
    const iso = await freshDb();
    try {
      const clock = FakeClock.atIso("2026-12-04T10:20:00Z");
      const logger = memoryLogger(clock);
      const app = App.declare({
        name: "orders",
        fs: emptyFs(),
        env: envOf({
          APP_ENV: "test",
          METERING_DRIVER: "platform",
          METERING_REFUSALS_INTERVAL: "30s",
        }),
        clock,
        logger,
      });
      const declared = app.module(meteringModule([SHIPMENTS_DISPATCHED]));
      const cfg = await app.configure();
      assert.equal(cfg.ok, true);
      if (!cfg.ok) return;

      const gate: LoopGate = {
        async run(_signal, fn) {
          await fn();
          return { kind: "ran" };
        },
      };
      const built = buildMeters({
        boot: cfg.value.boot,
        declared,
        platform: new TestMeteringPlatform("orders"),
        db: iso.db,
        lockGate: gate,
      });
      assert.equal(built.ok, true);
      if (!built.ok) return;
      const meters = built.value;
      const metrics = cfg.value.boot.metrics;

      // Verify background:metering-refusals health check was registered
      const healthReport = await cfg.value.boot.health.check();
      assert.equal(
        healthReport.checks["background:metering-refusals"]?.status,
        "UP",
        "expected background:metering-refusals health check to be registered and UP",
      );

      const insertRow = async (
        id: string,
        type: string,
        status: number,
        retryCount: number,
        errorMessage: string | null,
        payload: string,
        clientId: string,
        headers: string | null,
        createdAt = "2026-12-04T10:00:00Z",
      ): Promise<void> => {
        const res = await iso.db.execute(
          "INSERT INTO outbox_messages (id, type, message_group, payload, status, retry_count, created_at, updated_at, error_message, client_id, payload_size, headers) " +
            "VALUES ($1, $2, NULL, $3, $4, $5, $6::timestamptz, $6::timestamptz, $7, $8, $9, $10::text::jsonb)",
          [
            id,
            type,
            payload,
            status,
            retryCount,
            createdAt,
            errorMessage,
            clientId,
            Buffer.byteLength(payload, "utf8"),
            headers,
          ],
        );
        assert.equal(res.ok, true, res.ok ? "" : res.error.message);
      };

      // Refused status 2 (BAD_REQUEST) with existing traceparent header & reference in payload
      await insertRow(
        "ref_bad_req",
        "USAGE",
        2,
        3,
        "[blocking] METER_NOT_FOUND: no meter orders:fulfilment:shipment:dispatched secret-text",
        JSON.stringify({
          id: "ref_bad_req",
          meter: SHIPMENTS_DISPATCHED.code,
          quantity: 77,
          occurredAt: "2026-12-04T10:00:00Z",
          clientCode: "acme",
          correlationId: "c1",
          reference: "secret-ref-never-logged",
        }),
        "acme",
        JSON.stringify({ traceparent: "00-1111-2222-01" }),
      );

      // Refused status 5 (FORBIDDEN) with undeclared meter & operator skip marker
      await insertRow(
        "ref_forbid",
        "USAGE",
        5,
        1,
        "[skipped by operator] CLIENT_FORBIDDEN: not served",
        JSON.stringify({
          id: "ref_forbid",
          meter: "orders:legacy:old:retired",
          quantity: 1,
          occurredAt: "2026-12-04T10:00:00Z",
          clientCode: "globex",
          correlationId: "c2",
        }),
        "globex",
        null,
      );

      // Refused status 2 with processor marshal error -> UNKNOWN code
      await insertRow(
        "ref_unknown",
        "USAGE",
        2,
        0,
        "[blocking] marshal: json: invalid",
        "not-json",
        "acme",
        null,
      );

      // Rows that MUST be ignored: status 0 (pending), status 1 (delivered), EVENT status 2
      await insertRow("ign_pending", "USAGE", 0, 0, null, "{}", "acme", null);
      await insertRow("ign_done", "USAGE", 1, 0, null, "{}", "acme", null);
      await insertRow("ign_event", "EVENT", 2, 0, "[blocking] BAD: x", "{}", "acme", null);

      logger.clear();
      const pass1 = await meters.runRefusalsPass(iso.db);
      assert.equal(pass1.ok, true);
      assert.equal(pass1.ok && pass1.value, 3);

      // Verify platform-owned columns untouched and traceparent preserved alongside mark
      const checkRow = await iso.db.query(
        "SELECT status, retry_count, error_message, updated_at, headers FROM outbox_messages WHERE id = $1",
        ["ref_bad_req"],
      );
      assert.equal(checkRow.ok, true);
      if (!checkRow.ok) return;
      const r0 = checkRow.value.rows[0]!;
      assert.equal(Number(r0["status"]), 2);
      assert.equal(Number(r0["retry_count"]), 3);
      assert.equal(
        r0["error_message"],
        "[blocking] METER_NOT_FOUND: no meter orders:fulfilment:shipment:dispatched secret-text",
      );
      const hdrs =
        typeof r0["headers"] === "string"
          ? (JSON.parse(r0["headers"]) as Record<string, unknown>)
          : (r0["headers"] as Record<string, unknown>);
      assert.equal(hdrs["traceparent"], "00-1111-2222-01");
      assert.equal(hdrs[REFUSAL_COUNTED_KEY], "2026-12-04T10:20:00Z");

      // Verify bounded metrics
      assert.equal(
        counterValue(metrics, "fw_usage_refused_total", {
          meter: SHIPMENTS_DISPATCHED.code,
          code: "METER_NOT_FOUND",
        }),
        1,
      );
      assert.equal(
        counterValue(metrics, "fw_usage_refused_total", {
          meter: UNDECLARED_METER,
          code: "CLIENT_FORBIDDEN",
        }),
        1,
      );
      assert.equal(
        counterValue(metrics, "fw_usage_refused_total", {
          meter: UNDECLARED_METER,
          code: UNKNOWN_CODE,
        }),
        1,
      );

      // Verify ERROR log lines: never log reference, quantity, or rest of error_message
      const errLogs = logger.records.filter((r) => r.level === "error");
      assert.equal(errLogs.length, 3);
      const badReqLog = errLogs.find((r) => r.fields["id"] === "ref_bad_req")!;
      assert.equal(badReqLog.fields["meter"], SHIPMENTS_DISPATCHED.code);
      assert.equal(badReqLog.fields["code"], "METER_NOT_FOUND");
      assert.equal(badReqLog.fields["status"], "BAD_REQUEST");
      assert.equal(badReqLog.fields["client"], "acme");
      assert.equal(badReqLog.fields["reference"], undefined);
      assert.equal(badReqLog.fields["quantity"], undefined);
      assert.equal(JSON.stringify(badReqLog).includes("secret-ref-never-logged"), false);
      assert.equal(JSON.stringify(badReqLog).includes("secret-text"), false);

      const forbidLog = errLogs.find((r) => r.fields["id"] === "ref_forbid")!;
      assert.equal(forbidLog.fields["status"], "FORBIDDEN");
      assert.equal(forbidLog.fields["meter"], UNDECLARED_METER);
      assert.equal(forbidLog.fields["code"], "CLIENT_FORBIDDEN");

      // Second pass counts 0 rows (idempotent!)
      const pass2 = await meters.runRefusalsPass(iso.db);
      assert.equal(pass2.ok && pass2.value, 0);

      // Bounded per pass (REFUSALS_PER_PASS = 200): insert 205 refused rows
      for (let i = 0; i < REFUSALS_PER_PASS + 5; i++) {
        const id = `bulk_${String(i).padStart(4, "0")}`;
        await insertRow(
          id,
          "USAGE",
          2,
          0,
          "[blocking] INVALID_ITEM: bad",
          JSON.stringify({ meter: SHIPMENTS_DISPATCHED.code }),
          "acme",
          null,
          "2026-12-04T10:05:00Z",
        );
      }

      const bulk1 = await meters.runRefusalsPass(iso.db);
      assert.equal(bulk1.ok && bulk1.value, REFUSALS_PER_PASS);

      const bulk2 = await meters.runRefusalsPass(iso.db);
      assert.equal(bulk2.ok && bulk2.value, 5);

      const bulk3 = await meters.runRefusalsPass(iso.db);
      assert.equal(bulk3.ok && bulk3.value, 0);

      assert.equal(
        counterValue(metrics, "fw_usage_refused_total", {
          meter: SHIPMENTS_DISPATCHED.code,
          code: "INVALID_ITEM",
        }),
        REFUSALS_PER_PASS + 5,
      );
    } finally {
      await iso.drop();
    }
  });
});
