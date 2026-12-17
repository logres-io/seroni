import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { gunzipSync } from "node:zlib";
import {
  Background,
  ClientId,
  CorrelationId,
  HealthRegistry,
  LockKey,
  MemoryMetrics,
  PrincipalId,
  createContext,
  err,
  instantFromMillis,
  memoryLogger,
  ok,
  parseRfc3339,
  type Instant,
} from "@seroni/core";
import { Databases, runMigrations } from "@seroni/db";
import { LOCKS_MIGRATION_SET, databaseLockStore, memoryLockStore } from "@seroni/locks";
import { createSqlClient } from "@seroni/runtime";
import {
  FakeClock,
  acquireTestPostgres,
  createIsolatedDatabase,
  deterministicIds,
} from "@seroni/testing";
import {
  Interval,
  LOCK_NAME,
  MemoryArchiveStore,
  PARTITIONS_MIGRATION_SET,
  PARTITIONS_V0002_SQL,
  PassTrigger,
  PartitionErrorReason,
  Position,
  Step,
  StepStatus,
  archiveThenDropAfter,
  buildPartitions,
  byColumn,
  byDateColumn,
  byId,
  dropAfter,
  idRange,
  keepForever,
  type ArchiveObject,
  type ArchiveObjectStore,
} from "../src/index.ts";

function mustInstant(iso: string): Instant {
  const res = parseRfc3339(iso);
  assert.equal(res.ok, true);
  return res.value;
}

const DAY_MS = 24 * 60 * 60 * 1000;

let pgHandle: Awaited<ReturnType<typeof acquireTestPostgres>>;

before(async () => {
  pgHandle = await acquireTestPostgres();
});

after(() => {
  pgHandle?.release();
});

describe("@seroni/partitions PostgreSQL 18 integration", () => {
  it("validates startup catalog rules and collects all StartupError problems", async () => {
    const iso = await createIsolatedDatabase(pgHandle.baseUrl, createSqlClient);
    try {
      const setup = await iso.client.execSimple(`
        CREATE TABLE plain_table (id text COLLATE "C" PRIMARY KEY);
        CREATE TABLE hash_table (id text COLLATE "C" PRIMARY KEY) PARTITION BY HASH (id);
        CREATE TABLE bad_collation (id text PRIMARY KEY) PARTITION BY RANGE (id);
        CREATE TABLE key_only_c (id text, ts timestamptz) PARTITION BY RANGE (id COLLATE "C");
        CREATE TABLE date_table (id text, service_day date NOT NULL, PRIMARY KEY (id, service_day)) PARTITION BY RANGE (service_day);
        CREATE TABLE ts_table (id text, recorded_at timestamptz NOT NULL, PRIMARY KEY (id, recorded_at)) PARTITION BY RANGE (recorded_at);
        CREATE TABLE naive_ts (id text, ts timestamp NOT NULL, PRIMARY KEY (id, ts)) PARTITION BY RANGE (ts);
        CREATE TABLE has_default (id text COLLATE "C" PRIMARY KEY) PARTITION BY RANGE (id);
        CREATE TABLE has_default_def PARTITION OF has_default DEFAULT;
        CREATE TABLE valid_dup (id text COLLATE "C" PRIMARY KEY) PARTITION BY RANGE (id);
        CREATE TABLE needs_manifest (id text COLLATE "C" PRIMARY KEY) PARTITION BY RANGE (id);
      `);
      assert.equal(setup.ok, true);

      const store = new MemoryArchiveStore();
      const res = await buildPartitions({
        databases: iso.db,
        objectStores: new Map([["archive", store]]),
        tables: [
          {
            name: "missing_table",
            by: byId("mis"),
            interval: Interval.MONTH,
            ahead: 2,
            retention: keepForever(),
          },
          {
            name: "plain_table",
            by: byId("pln"),
            interval: Interval.MONTH,
            ahead: 2,
            retention: keepForever(),
          },
          {
            name: "hash_table",
            by: byId("hsh"),
            interval: Interval.MONTH,
            ahead: 2,
            retention: keepForever(),
          },
          {
            name: "bad_collation",
            by: byId("bdc"),
            interval: Interval.MONTH,
            ahead: 2,
            retention: keepForever(),
          },
          {
            name: "key_only_c",
            by: byId("koc"),
            interval: Interval.MONTH,
            ahead: 2,
            retention: keepForever(),
          },
          {
            name: "date_table",
            by: byColumn("service_day"),
            interval: Interval.MONTH,
            ahead: 2,
            retention: keepForever(),
          },
          {
            name: "ts_table",
            by: byDateColumn("recorded_at"),
            interval: Interval.MONTH,
            ahead: 2,
            retention: keepForever(),
          },
          {
            name: "naive_ts",
            by: byColumn("ts"),
            interval: Interval.MONTH,
            ahead: 2,
            retention: keepForever(),
          },
          {
            name: "has_default",
            by: byId("def"),
            interval: Interval.MONTH,
            ahead: 2,
            retention: keepForever(),
          },
          {
            name: "valid_dup",
            by: byId("dup"),
            interval: Interval.MONTH,
            ahead: 2,
            retention: keepForever(),
          },
          {
            name: "public.valid_dup",
            by: byId("dup"),
            interval: Interval.MONTH,
            ahead: 2,
            retention: keepForever(),
          },
          {
            name: "needs_manifest",
            by: byId("mnf"),
            interval: Interval.MONTH,
            ahead: 2,
            retention: archiveThenDropAfter(60 * DAY_MS, "archive"),
          },
        ],
      });

      assert.equal(res.ok, false);
      if (!res.ok) {
        const byKey = new Map<string, string[]>();
        for (const p of res.error.problems) {
          const k = p.key ?? "";
          byKey.set(k, [...(byKey.get(k) ?? []), p.message]);
        }
        assert.ok(byKey.get("table missing_table")?.some((m) => m.includes("does not exist")));
        assert.ok(byKey.get("table plain_table")?.some((m) => m.includes("not a partitioned table")));
        assert.ok(byKey.get("table hash_table")?.some((m) => m.includes("PARTITION BY RANGE")));
        assert.ok(byKey.get("table bad_collation")?.some((m) => m.includes('COLLATE "C"')));
        assert.ok(byKey.get("table key_only_c")?.some((m) => m.includes("does not prune")));
        assert.ok(byKey.get("table date_table")?.some((m) => m.includes("byDateColumn")));
        assert.ok(byKey.get("table ts_table")?.some((m) => m.includes("byColumn")));
        assert.ok(byKey.get("table naive_ts")?.some((m) => m.includes("timestamptz")));
        assert.ok(byKey.get("table has_default")?.some((m) => m.includes("DEFAULT partition")));
        assert.ok(byKey.get("table public.valid_dup")?.some((m) => m.includes("declared twice")));
        assert.ok(
          byKey.get("table needs_manifest")?.some((m) => m.includes("fw_partition_archives")),
        );
      }
    } finally {
      await iso.drop();
    }
  });

  it("creates ahead partitions for ByID/ByColumn/ByDateColumn, prunes EXPLAIN plans, drops expired partitions, and checks health", async () => {
    const iso = await createIsolatedDatabase(pgHandle.baseUrl, createSqlClient);
    try {
      const mig = await runMigrations(iso.db, [PARTITIONS_MIGRATION_SET]);
      assert.equal(mig.ok, true);

      const ddl = await iso.client.execSimple(`
        CREATE TABLE readings (
          id text COLLATE "C" PRIMARY KEY,
          val int NOT NULL
        ) PARTITION BY RANGE (id);

        CREATE TABLE samples (
          id text NOT NULL,
          recorded_at timestamptz NOT NULL,
          PRIMARY KEY (id, recorded_at)
        ) PARTITION BY RANGE (recorded_at);

        CREATE TABLE ledger (
          id text NOT NULL,
          service_day date NOT NULL,
          PRIMARY KEY (id, service_day)
        ) PARTITION BY RANGE (service_day);
      `);
      assert.equal(ddl.ok, true);

      const clock = FakeClock.atIso("2026-11-14T10:00:00Z");
      const health = new HealthRegistry();
      const metrics = new MemoryMetrics();
      const logger = memoryLogger(clock);

      const built = await buildPartitions({
        databases: iso.db,
        clock,
        health,
        metrics,
        logger,
        tables: [
          {
            name: "readings",
            by: byId("rdg"),
            interval: Interval.MONTH,
            ahead: 2,
            retention: dropAfter(31 * DAY_MS),
          },
          {
            name: "samples",
            by: byColumn("recorded_at"),
            interval: Interval.WEEK,
            ahead: 2,
            retention: dropAfter(14 * DAY_MS),
          },
          {
            name: "ledger",
            by: byDateColumn("service_day"),
            interval: Interval.YEAR,
            ahead: 1,
            retention: keepForever(),
          },
        ],
      });
      assert.equal(built.ok, true, built.ok ? "" : JSON.stringify(built.error));
      const ps = built.value;

      assert.deepEqual(ps.tables(), ["readings", "samples", "ledger"]);

      // Initial startup ensure created current + ahead partitions
      const st0 = await ps.tableStatus("readings");
      assert.equal(st0.ok, true);
      assert.ok(st0.ok && st0.value);
      assert.deepEqual(
        st0.value.partitions.map((p) => p.name),
        ["readings_p20261101", "readings_p20261201", "readings_p20270101"],
      );
      assert.deepEqual(
        st0.value.partitions.map((p) => p.position),
        [Position.CURRENT, Position.FUTURE, Position.FUTURE],
      );
      assert.equal(st0.value.healthy, true);
      // Unanalysed partitions -> rows is null, partitionsWithoutEstimate = 3
      assert.equal(st0.value.rows, null);
      assert.equal(st0.value.partitionsWithoutEstimate, 3);

      // Idempotency: running a pass immediately creates 0 and drops 0
      const pass0 = await ps.pass();
      assert.equal(pass0.ok, true);
      if (pass0.ok) {
        for (const r of pass0.value) {
          assert.equal(r.created, 0);
          assert.equal(r.dropped, 0);
          assert.equal(r.passed, true);
        }
      }

      // Insert rows into all 3 tables across current & next intervals
      const ids = deterministicIds(clock, 1);
      const idNov = ids.next("rdg");
      clock.setWallIso("2026-12-10T12:00:00Z");
      const idDec = ids.next("rdg");
      clock.setWallIso("2026-11-14T10:00:00Z");

      const ins1 = await iso.db.execute("INSERT INTO readings (id, val) VALUES ($1, 1), ($2, 2)", [
        idNov,
        idDec,
      ]);
      assert.equal(ins1.ok, true);

      const ins2 = await iso.db.execute(
        "INSERT INTO samples (id, recorded_at) VALUES ('s1', '2026-11-14T10:00:00Z'), ('s2', '2026-11-18T10:00:00Z')",
      );
      assert.equal(ins2.ok, true);

      const ins3 = await iso.db.execute(
        "INSERT INTO ledger (id, service_day) VALUES ('l1', '2026-11-14'), ('l2', '2027-03-01')",
      );
      assert.equal(ins3.ok, true);

      // Verify EXPLAIN prunes to only the matching partition for id lookup AND idRange window!
      const explainPoint = await iso.db.query("EXPLAIN SELECT * FROM readings WHERE id = $1", [
        idNov,
      ]);
      assert.equal(explainPoint.ok, true);
      if (explainPoint.ok) {
        const plan = explainPoint.value.rows.map((r) => String(Object.values(r)[0])).join("\n");
        assert.ok(plan.includes("readings_p20261101"), `expected Nov partition in plan:\n${plan}`);
        assert.ok(!plan.includes("readings_p20261201"), `Dec partition should be pruned:\n${plan}`);
        assert.ok(!plan.includes("readings_p20270101"), `Jan partition should be pruned:\n${plan}`);
      }

      const decWin = idRange(
        "rdg",
        mustInstant("2026-12-01T00:00:00Z"),
        mustInstant("2027-01-01T00:00:00Z"),
      );
      const explainRange = await iso.db.query(
        "EXPLAIN SELECT * FROM readings WHERE id >= $1 AND id < $2",
        [decWin.lo, decWin.hi],
      );
      assert.equal(explainRange.ok, true);
      if (explainRange.ok) {
        const plan = explainRange.value.rows.map((r) => String(Object.values(r)[0])).join("\n");
        assert.ok(plan.includes("readings_p20261201"), `expected Dec partition in plan:\n${plan}`);
        assert.ok(!plan.includes("readings_p20261101"), `Nov partition should be pruned:\n${plan}`);
        assert.ok(!plan.includes("readings_p20270101"), `Jan partition should be pruned:\n${plan}`);
      }

      // ANALYZE one partition only -> partial estimate reported
      await iso.db.execute("ANALYZE readings_p20261101");
      const stPartial = await ps.tableStatus("readings");
      assert.equal(stPartial.ok, true);
      if (stPartial.ok && stPartial.value) {
        assert.equal(stPartial.value.rows, 1);
        assert.equal(stPartial.value.partitionsWithoutEstimate, 2);
      }

      // Health check is UP
      const h1 = await health.check();
      assert.equal(h1.status, "UP");
      assert.equal(h1.checks["partitions:readings"]?.status, "UP");

      // Drop next partition by hand -> health check goes DOWN naming 2026-12-01
      await iso.db.execute("DROP TABLE public.readings_p20261201");
      const h2 = await health.check();
      assert.equal(h2.status, "DOWN");
      assert.equal(h2.ready, false);
      assert.equal(h2.checks["partitions:readings"]?.status, "DOWN");
      assert.ok(h2.checks["partitions:readings"]?.reason?.includes("2026-12-01"));

      // Pass recreates missing next partition -> health returns UP
      const passHeal = await ps.pass();
      assert.equal(passHeal.ok, true);
      const h3 = await health.check();
      assert.equal(h3.status, "UP");

      // Advance clock to 2027-01-02 (Nov partition upper bound = 2026-12-01, retention = 31d -> due at 2027-01-01)
      clock.setWallIso("2027-01-02T00:00:00Z");
      const passDrop = await ps.pass();
      assert.equal(passDrop.ok, true);
      if (passDrop.ok) {
        const readingsRes = passDrop.value.find((r) => r.table === "public.readings")!;
        assert.equal(readingsRes.created, 2); // 2027-02, 2027-03
        assert.equal(readingsRes.dropped, 1); // 2026-11 dropped!
        const ledgerRes = passDrop.value.find((r) => r.table === "public.ledger")!;
        assert.equal(ledgerRes.created, 1); // 2028
        assert.equal(ledgerRes.dropped, 0); // KeepForever!
      }

      const stAfterDrop = await ps.tableStatus("public.readings");
      assert.equal(stAfterDrop.ok, true);
      if (stAfterDrop.ok && stAfterDrop.value) {
        assert.deepEqual(
          stAfterDrop.value.partitions.map((p) => p.name),
          ["readings_p20261201", "readings_p20270101", "readings_p20270201", "readings_p20270301"],
        );
        assert.equal(stAfterDrop.value.lastPass?.trigger, PassTrigger.LOOP);
        assert.equal(stAfterDrop.value.lastPass?.actor, undefined);
        assert.equal(stAfterDrop.value.lastPass?.ensure, StepStatus.OK);
        assert.equal(stAfterDrop.value.lastPass?.retention, StepStatus.OK);
        assert.equal(stAfterDrop.value.lastPass?.archive, StepStatus.SKIPPED);
      }

      // KeepForever table kept 2026 partition and recorded retention=SKIPPED
      const ledgerSt = await ps.tableStatus("ledger");
      assert.equal(ledgerSt.ok, true);
      if (ledgerSt.ok && ledgerSt.value) {
        assert.deepEqual(
          ledgerSt.value.partitions.map((p) => p.name),
          ["ledger_p20260101", "ledger_p20270101", "ledger_p20280101"],
        );
        assert.equal(ledgerSt.value.lastPass?.retention, StepStatus.SKIPPED);
      }
    } finally {
      await iso.drop();
    }
  });

  it("archives due partitions as verified multi-part gzip NDJSON, recovers from failure/corruption, and lists archives paged", async () => {
    const iso = await createIsolatedDatabase(pgHandle.baseUrl, createSqlClient);
    try {
      const mig = await runMigrations(iso.db, [PARTITIONS_MIGRATION_SET]);
      assert.equal(mig.ok, true);

      const ddl = await iso.client.execSimple(`
        CREATE TABLE events (
          id text COLLATE "C" PRIMARY KEY,
          payload text NOT NULL
        ) PARTITION BY RANGE (id);
      `);
      assert.equal(ddl.ok, true);

      const clock = FakeClock.atIso("2026-10-15T00:00:00Z");
      const backingStore = new MemoryArchiveStore();
      let failPuts = false;
      let corruptRead = false;

      const store: ArchiveObjectStore = {
        async putObject(key: string, object: ArchiveObject) {
          if (failPuts) return err("simulated store outage");
          return backingStore.putObject(key, object);
        },
        async getObject(key: string) {
          const got = await backingStore.getObject(key);
          if (!got.ok || !got.value) return got;
          if (corruptRead) {
            const mutated = new Uint8Array(got.value.content);
            mutated[0] = (mutated[0] ?? 0) ^ 0xff;
            return ok({ content: mutated, contentType: got.value.contentType });
          }
          return got;
        },
        deleteObject(key: string) {
          return backingStore.deleteObject(key);
        },
      };

      const metrics = new MemoryMetrics();
      const built = await buildPartitions({
        databases: iso.db,
        clock,
        metrics,
        objectStores: new Map([["cold", store]]),
        archiveSegmentBytes: 120, // Force multi-part gzip segments
        tables: [
          {
            name: "events",
            by: byId("evt"),
            interval: Interval.MONTH,
            ahead: 1,
            retention: archiveThenDropAfter(31 * DAY_MS, "cold"),
          },
        ],
      });
      assert.equal(built.ok, true);
      const ps = built.value;

      // Insert 15 distinct rows into October 2026 partition (leave Nov empty to test empty archive too)
      const ids = deterministicIds(clock, 7);
      const inserted: { id: string; payload: string }[] = [];
      for (let i = 0; i < 15; i++) {
        const id = ids.next("evt");
        const payload = `event-payload-${i}-${"x".repeat(40)}-${i * 7919}`;
        inserted.push({ id, payload });
        const ins = await iso.db.execute("INSERT INTO events (id, payload) VALUES ($1, $2)", [
          id,
          payload,
        ]);
        assert.equal(ins.ok, true);
      }

      // Advance clock past Oct retention (upper = 2026-11-01; +31d = 2026-12-02)
      clock.setWallIso("2026-12-05T00:00:00Z");

      // 1) Simulate archive store outage -> partition is detached, NOT dropped, archive step FAILED
      failPuts = true;
      const failPass = await ps.pass();
      assert.equal(failPass.ok, false);

      // Verify partition is detached and visible in TableStatus.detached
      const stDetached = await ps.tableStatus("events");
      assert.equal(stDetached.ok, true);
      assert.ok(stDetached.ok && stDetached.value);
      assert.deepEqual(stDetached.value.detached, ["public.events_p20261001"]);
      assert.equal(stDetached.value.lastPass?.archive, StepStatus.FAILED);

      // Verify a write into Oct range fails immediately (detached table cannot receive writes through parent)
      const octId = inserted[0]!.id;
      const lateWrite = await iso.db.execute("INSERT INTO events (id, payload) VALUES ($1, 'late')", [
        `${octId.slice(0, -1)}Z`,
      ]);
      assert.equal(lateWrite.ok, false);

      // 2) Simulate corrupt read-back verification -> still detached, NOT dropped
      failPuts = false;
      corruptRead = true;
      const corruptPass = await ps.pass();
      assert.equal(corruptPass.ok, false);
      const stStillDetached = await ps.tableStatus("events");
      assert.ok(stStillDetached.ok && stStillDetached.value);
      assert.deepEqual(stStillDetached.value.detached, ["public.events_p20261001"]);

      // 3) Store recovers -> recovery finds marked detached table, archives it (multi-part) and drops it!
      corruptRead = false;
      const recoverPass = await ps.pass();
      assert.equal(recoverPass.ok, true, recoverPass.ok ? "" : recoverPass.error.message);
      if (recoverPass.ok) {
        assert.equal(recoverPass.value[0]?.archived, 1);
        assert.equal(recoverPass.value[0]?.dropped, 1);
      }

      const stRecovered = await ps.tableStatus("events");
      assert.ok(stRecovered.ok && stRecovered.value);
      assert.deepEqual(stRecovered.value.detached, []);

      // Verify archived NDJSON objects decompress cleanly and match inserted rows row-for-row
      const keys = backingStore.keys();
      assert.ok(keys.length >= 2, `expected multi-part archive, got ${keys.length} object(s)`);
      assert.equal(keys[0], "partitions/public.events/events_p20261001.ndjson.gz");

      const restoredRows: { id: string; payload: string }[] = [];
      for (const k of keys) {
        const obj = backingStore.getRaw(k)!;
        assert.equal(obj.contentType, "application/gzip");
        const text = gunzipSync(obj.content).toString("utf8").trim();
        if (text.length > 0) {
          for (const line of text.split("\n")) {
            restoredRows.push(JSON.parse(line) as { id: string; payload: string });
          }
        }
      }
      restoredRows.sort((a, b) => a.id.localeCompare(b.id));
      const expectedRows = [...inserted].sort((a, b) => a.id.localeCompare(b.id));
      assert.deepEqual(restoredRows, expectedRows);

      // Advance clock so empty Nov 2026 partition is also archived & dropped
      clock.setWallIso("2027-01-05T00:00:00Z");
      const emptyArchivePass = await ps.pass();
      assert.equal(emptyArchivePass.ok, true);

      // Verify archives() returns newest first with keyset pagination
      const page1 = await ps.archives("events", { limit: 1 });
      assert.equal(page1.ok, true);
      assert.ok(page1.ok);
      assert.equal(page1.value.length, 1);
      assert.equal(page1.value[0]!.partition, "events_p20261101");
      assert.equal(page1.value[0]!.rows, 0);
      assert.equal(page1.value[0]!.objects, 1);
      assert.equal(page1.value[0]!.key, "partitions/public.events/events_p20261101.ndjson.gz");

      const page2 = await ps.archives("events", { after: page1.value[0]!.partition, limit: 1 });
      assert.equal(page2.ok, true);
      assert.ok(page2.ok);
      assert.equal(page2.value.length, 1);
      assert.equal(page2.value[0]!.partition, "events_p20261001");
      assert.equal(page2.value[0]!.rows, 15);
      assert.ok(page2.value[0]!.objects >= 2);
    } finally {
      await iso.drop();
    }
  });

  it("archives a partition larger than one fetch, each row once and in one object", async () => {
    const iso = await createIsolatedDatabase(pgHandle.baseUrl, createSqlClient);
    try {
      assert.equal((await runMigrations(iso.db, [PARTITIONS_MIGRATION_SET])).ok, true);
      const ddl = await iso.client.execSimple(
        "CREATE TABLE readings (id int NOT NULL, at timestamptz NOT NULL, PRIMARY KEY (id, at)) PARTITION BY RANGE (at);",
      );
      assert.equal(ddl.ok, true);
      const clock = FakeClock.atIso("2026-10-15T00:00:00Z");
      const store = new MemoryArchiveStore();
      const metrics = new MemoryMetrics();
      const built = await buildPartitions({
        databases: iso.db,
        clock,
        metrics,
        objectStores: new Map([["cold", store]]),
        tables: [
          {
            name: "readings",
            by: byColumn("at"),
            interval: Interval.MONTH,
            ahead: 1,
            retention: archiveThenDropAfter(31 * DAY_MS, "cold"),
          },
        ],
      });
      assert.ok(built.ok);
      const ins = await iso.db.execute(
        "INSERT INTO readings SELECT g, '2026-10-02T00:00:00Z' FROM generate_series(1, 1000) g",
      );
      assert.equal(ins.ok, true);
      clock.setWallIso("2026-12-05T00:00:00Z");
      const passed = await built.value.pass();
      assert.ok(passed.ok, passed.ok ? "" : passed.error.message);
      assert.deepEqual(store.keys(), ["partitions/public.readings/readings_p20261001.ndjson.gz"]);
      const text = gunzipSync(store.getRaw(store.keys()[0]!)!.content).toString("utf8");
      const got = text.trimEnd().split("\n").map((l) => (JSON.parse(l) as { id: number }).id);
      assert.deepEqual(got.sort((a, b) => a - b), Array.from({ length: 1000 }, (_, i) => i + 1));
      const listed = await built.value.archives("readings");
      assert.ok(listed.ok);
      assert.equal(listed.value[0]!.rows, 1000);

      // Series carry the qualified name only
      for (const f of metrics.snapshot().families) {
        for (const series of f.series) assert.equal(series.labels["table"], "public.readings", f.name);
      }
    } finally {
      await iso.drop();
    }
  });

  it("supports ensure/ensureAs with alreadyDue, refusals, stray detection, manual runPass, V0002 fallback, and lock-gated background loop", async () => {
    const iso = await createIsolatedDatabase(pgHandle.baseUrl, createSqlClient);
    const isoSecondary = await createIsolatedDatabase(pgHandle.baseUrl, createSqlClient);
    try {
      const mig1 = await runMigrations(iso.db, [PARTITIONS_MIGRATION_SET, LOCKS_MIGRATION_SET]);
      assert.equal(mig1.ok, true);

      // Create V0002-only fw_partition_passes (no V0003 columns) on secondary DB
      const secSetup = await isoSecondary.client.execSimple(`
        ${PARTITIONS_V0002_SQL}
        CREATE TABLE audit_logs (
          id text COLLATE "C" PRIMARY KEY
        ) PARTITION BY RANGE (id);
      `);
      assert.equal(secSetup.ok, true);

      const primarySetup = await iso.client.execSimple(`
        CREATE TABLE metrics_log (
          id text COLLATE "C" PRIMARY KEY
        ) PARTITION BY RANGE (id);
        -- Attach a stray partition not matching framework naming
        CREATE TABLE metrics_log_legacy PARTITION OF metrics_log
          FOR VALUES FROM ('mlg_0000000000000') TO ('mlg_0000000000001');
        -- Create an unmarked detached leftover table in a future range (2026-08)
        CREATE TABLE metrics_log_p20260801 (id text COLLATE "C" PRIMARY KEY);
      `);
      assert.equal(primarySetup.ok, true);

      const dbs = new Databases(
        [
          { name: "default", db: iso.db },
          { name: "secondary", db: isoSecondary.db },
        ],
        "default",
      );

      const clock = FakeClock.atIso("2026-11-14T10:00:00Z");
      const logger = memoryLogger(clock);
      const lockStore = databaseLockStore(iso.db);

      const built = await buildPartitions({
        databases: dbs,
        locks: lockStore,
        clock,
        logger,
        tables: [
          {
            name: "metrics_log",
            by: byId("mlg"),
            interval: Interval.MONTH,
            ahead: 2,
            retention: dropAfter(31 * DAY_MS),
          },
          {
            name: "audit_logs",
            database: "secondary",
            by: byId("aud"),
            interval: Interval.MONTH,
            ahead: 1,
            retention: keepForever(),
          },
        ],
      });
      assert.equal(built.ok, true, built.ok ? "" : JSON.stringify(built.error));
      const ps = built.value;

      // V0002 warning logged once for secondary instance
      assert.ok(
        logger.records.some(
          (r) => r.level === "warn" && r.msg.includes("has no pass_trigger and actor columns"),
        ),
      );

      const opCtx = createContext({
        client: ClientId.PLATFORM,
        correlation: CorrelationId.of("corr-123"),
        tier: "ANCHOR",
        principal: {
          id: PrincipalId.of("prn_OP1"),
          kind: "user",
          permissions: [],
        },
      });

      // Typed refusals on ensure / ensureAs
      const notFound = await ps.ensure("nope", mustInstant("2026-05-01T00:00:00Z"), mustInstant("2026-06-01T00:00:00Z"));
      assert.equal(notFound.ok, false);
      if (!notFound.ok) {
        assert.equal(notFound.error.reason, PartitionErrorReason.TABLE_NOT_DECLARED);
        assert.equal(notFound.error.httpStatus, 404);
      }

      const revRange = await ps.ensure("metrics_log", mustInstant("2026-06-10T00:00:00Z"), mustInstant("2026-06-01T00:00:00Z"));
      assert.equal(revRange.ok, false);
      if (!revRange.ok) {
        assert.equal(revRange.error.reason, PartitionErrorReason.RANGE_INVALID);
        assert.equal(revRange.error.httpStatus, 400);
      }

      const pre1970 = await ps.ensure("metrics_log", mustInstant("1969-12-31T00:00:00Z"), mustInstant("2026-06-01T00:00:00Z"));
      assert.equal(pre1970.ok, false);
      if (!pre1970.ok) {
        assert.equal(pre1970.error.reason, PartitionErrorReason.RANGE_INVALID);
      }

      const tooLarge = await ps.ensure("metrics_log", mustInstant("1990-01-01T00:00:00Z"), mustInstant("2026-01-01T00:00:00Z"));
      assert.equal(tooLarge.ok, false);
      if (!tooLarge.ok) {
        assert.equal(tooLarge.error.reason, PartitionErrorReason.RANGE_TOO_LARGE);
        assert.equal(tooLarge.error.httpStatus, 400);
      }

      // Detached leftover table in ensured range is refused loudly (409 DETACHED_LEFTOVER)
      const leftover = await ps.ensureAs(
        opCtx,
        "metrics_log",
        mustInstant("2026-08-01T00:00:00Z"),
        mustInstant("2026-08-15T00:00:00Z"),
      );
      assert.equal(leftover.ok, false);
      if (!leftover.ok) {
        assert.equal(leftover.error.reason, PartitionErrorReason.DETACHED_LEFTOVER);
        assert.equal(leftover.error.httpStatus, 409);
      }

      // Valid backfill ensure reports alreadyDue for past-retention months
      const backfill = await ps.ensureAs(
        opCtx,
        "metrics_log",
        mustInstant("2026-09-01T00:00:00Z"),
        mustInstant("2026-10-15T00:00:00Z"),
      );
      assert.equal(backfill.ok, true);
      if (backfill.ok) {
        assert.equal(backfill.value.created, 2); // 2026-09, 2026-10
        // 2026-09 upper=2026-10-01 <= 2026-11-14 - 31d (2026-10-14) -> alreadyDue=1
        assert.equal(backfill.value.alreadyDue, 1);
      }

      // Hold the service lock from another replica -> manual runPass is refused immediately (409 PASS_RUNNING)
      const held = await lockStore.tryAcquire(LockKey.service(LOCK_NAME), 10_000);
      assert.equal(held.ok && held.value.kind, "acquired");

      const refusedPass = await ps.runPass(opCtx, "metrics_log");
      assert.equal(refusedPass.ok, false);
      if (!refusedPass.ok) {
        assert.equal(refusedPass.error.reason, PartitionErrorReason.PASS_RUNNING);
        assert.equal(refusedPass.error.httpStatus, 409);
      }

      // Release lock -> manual runPass runs across all tables, records MANUAL + actor on default and V0002 row on secondary
      if (held.ok && held.value.kind === "acquired") {
        await lockStore.release(held.value.lease);
      }
      const manualPass = await ps.runPass(opCtx);
      assert.equal(manualPass.ok, true);
      if (manualPass.ok) {
        assert.equal(manualPass.value.length, 2);
        const mlRes = manualPass.value.find((r) => r.table === "public.metrics_log")!;
        assert.equal(mlRes.dropped, 1); // 2026-09 dropped
        assert.equal(mlRes.passed, true);
      }

      // Check status: stray listed, manual lastPass recorded on primary, V0002 lastPass (no trigger/actor) on secondary
      const allSt = await ps.status();
      assert.equal(allSt.ok, true);
      if (allSt.ok) {
        const ml = allSt.value[0]!;
        assert.deepEqual(ml.strays, ["public.metrics_log_legacy"]);
        assert.equal(ml.lastPass?.trigger, PassTrigger.MANUAL);
        assert.equal(ml.lastPass?.actor, "prn_OP1");

        const aud = allSt.value[1]!;
        assert.equal(aud.database, "secondary");
        assert.notEqual(aud.lastPass, null);
        assert.equal(aud.lastPass?.trigger, undefined);
        assert.equal(aud.lastPass?.actor, undefined);
      }

      // Verify operator audit log lines were written at INFO
      assert.ok(
        logger.records.some(
          (r) =>
            r.level === "info" &&
            r.msg === "partitions: manual pass" &&
            r.fields["principal"] === "prn_OP1" &&
            r.fields["principal_kind"] === "USER" &&
            r.fields["tier"] === "ANCHOR" &&
            r.fields["outcome"] === "ok",
        ),
      );
      assert.ok(
        logger.records.some(
          (r) =>
            r.level === "info" &&
            r.msg === "partitions: manual ensure" &&
            r.fields["principal"] === "prn_OP1" &&
            r.fields["outcome"] === "ok",
        ),
      );

      // Concurrent ensure calls on the same table serialize cleanly via pg_advisory_xact_lock
      const [c1, c2] = await Promise.all([
        ps.ensure("metrics_log", mustInstant("2027-04-01T00:00:00Z"), mustInstant("2027-06-01T00:00:00Z")),
        ps.ensure("metrics_log", mustInstant("2027-04-01T00:00:00Z"), mustInstant("2027-06-01T00:00:00Z")),
      ]);
      assert.equal(c1.ok, true);
      assert.equal(c2.ok, true);
      if (c1.ok && c2.ok) {
        assert.equal(c1.value.created + c2.value.created, 3);
      }
    } finally {
      await iso.drop();
      await isoSecondary.drop();
    }
  });

  it("wires Background loop gated by lockStore so held lock skips DDL and release executes pass", async () => {
    const iso = await createIsolatedDatabase(pgHandle.baseUrl, createSqlClient);
    try {
      const mig = await runMigrations(iso.db, [PARTITIONS_MIGRATION_SET]);
      assert.equal(mig.ok, true);
      const ddl = await iso.client.execSimple(`
        CREATE TABLE telemetry (id text COLLATE "C" PRIMARY KEY) PARTITION BY RANGE (id);
      `);
      assert.equal(ddl.ok, true);

      const clock = FakeClock.atIso("2026-11-14T10:00:00Z");
      const memLock = memoryLockStore();
      const held = await memLock.store.tryAcquire(LockKey.service(LOCK_NAME), 10_000);
      assert.equal(held.ok && held.value.kind, "acquired");

      const health = new HealthRegistry();
      const metrics = new MemoryMetrics();
      const background = new Background({ health, metrics, clock });

      const built = await buildPartitions({
        databases: iso.db,
        locks: memLock.store,
        clock,
        health,
        metrics,
        background,
        everyMs: 25,
        initialDelayMs: 10,
        tables: [
          {
            name: "telemetry",
            by: byId("tel"),
            interval: Interval.DAY,
            ahead: 1,
            retention: dropAfter(2 * DAY_MS),
          },
        ],
      });
      assert.equal(built.ok, true);
      const ps = built.value;

      // Advance clock by 2 days while another replica holds the lock -> loop ticks must skip and do no DDL
      clock.advanceMs(2 * DAY_MS);
      background.startAll();
      await new Promise((r) => setTimeout(r, 90));

      const beforeRelease = await ps.tableStatus("telemetry");
      assert.ok(beforeRelease.ok && beforeRelease.value);
      assert.equal(beforeRelease.value.lastPass, null, "loop should have skipped while lock held");
      assert.deepEqual(
        beforeRelease.value.partitions.map((p) => p.name),
        ["telemetry_p20261114", "telemetry_p20261115"],
      );

      // Release lock -> loop acquires it, runs pass, creates 2026-11-16 & 2026-11-17, records LOOP pass
      if (held.ok && held.value.kind === "acquired") {
        await memLock.store.release(held.value.lease);
      }
      await new Promise((r) => setTimeout(r, 120));
      await background.stopAll(2000);

      const afterRelease = await ps.tableStatus("telemetry");
      assert.ok(afterRelease.ok && afterRelease.value);
      assert.equal(afterRelease.value.lastPass?.trigger, PassTrigger.LOOP);
      assert.equal(afterRelease.value.healthy, true);
      assert.ok(afterRelease.value.partitions.some((p) => p.name === "telemetry_p20261117"));
    } finally {
      await iso.drop();
    }
  });

  it("warns once when fw_partition_passes is absent and reports rows=0 (not null) for a table with no partitions", async () => {
    const iso = await createIsolatedDatabase(pgHandle.baseUrl, createSqlClient);
    try {
      const ddl = await iso.client.execSimple(`
        CREATE TABLE logs_a (id text COLLATE "C" PRIMARY KEY) PARTITION BY RANGE (id);
        CREATE TABLE logs_b (id text COLLATE "C" PRIMARY KEY) PARTITION BY RANGE (id);
      `);
      assert.equal(ddl.ok, true);

      const clock = FakeClock.atIso("2026-11-14T10:00:00Z");
      const logger = memoryLogger(clock);
      const built = await buildPartitions({
        databases: iso.db,
        clock,
        logger,
        tables: [
          {
            name: "logs_a",
            by: byId("lga"),
            interval: Interval.MONTH,
            ahead: 1,
            retention: keepForever(),
          },
          {
            name: "logs_b",
            by: byId("lgb"),
            interval: Interval.MONTH,
            ahead: 1,
            retention: keepForever(),
          },
        ],
      });
      assert.equal(built.ok, true);
      const ps = built.value;

      // Missing fw_partition_passes warned exactly once for the database instance
      const warns = logger.records.filter(
        (r) => r.level === "warn" && r.msg.includes("table fw_partition_passes does not exist"),
      );
      assert.equal(warns.length, 1);

      // Passes still succeed without fw_partition_passes
      const passRes = await ps.pass();
      assert.equal(passRes.ok, true);

      // Drop all partitions of logs_a by hand -> status reports rows === 0 (not null), healthy === false
      await iso.db.execute("DROP TABLE public.logs_a_p20261101");
      await iso.db.execute("DROP TABLE public.logs_a_p20261201");
      const emptySt = await ps.tableStatus("logs_a");
      assert.equal(emptySt.ok, true);
      if (emptySt.ok && emptySt.value) {
        assert.equal(emptySt.value.partitions.length, 0);
        assert.equal(emptySt.value.rows, 0);
        assert.equal(emptySt.value.partitionsWithoutEstimate, 0);
        assert.equal(emptySt.value.healthy, false);
        assert.equal(emptySt.value.lastPass, null);
      }
    } finally {
      await iso.drop();
    }
  });
});
