import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  App,
  decodeTsid,
  err,
  instantFromMillis,
  parseRfc3339,
  type Instant,
} from "@seroni/core";
import { FakeClock, deterministicIds, readConformanceJson } from "@seroni/testing";
import {
  Interval,
  PARTITIONS_MIGRATIONS,
  PARTITIONS_MIGRATION_SET,
  PARTITIONS_MODULE_ID,
  archiveKey,
  archivePartKey,
  archiveThenDropAfter,
  byColumn,
  byDateColumn,
  byId,
  byIdColumn,
  dropAfter,
  formatIsoDuration,
  formatPartitionKey,
  idBound,
  idRange,
  intervalCode,
  intervalNext,
  intervalSpanMs,
  intervalStart,
  isPartitionDue,
  keepForever,
  keyBound,
  lockKey,
  parsePartitionName,
  partitionName,
  partitionsModule,
  projectTableDetail,
  projectTableSummary,
  removalDue,
  validateTableDeclaration,
  type Interval as IntervalType,
  type PartitionKey,
  type Position,
  type StepStatus,
  type TableStatus,
} from "../src/index.ts";

interface BoundsVector {
  readonly interval: IntervalType;
  readonly by: "id" | "column" | "date";
  readonly table: string;
  readonly instant: string;
  readonly partition: string;
  readonly lower: string;
  readonly upper: string;
  readonly prefix?: string;
  readonly column?: string;
}

interface IdBoundVector {
  readonly prefix: string;
  readonly instant: string;
  readonly bound: string;
}

interface LockKeyVector {
  readonly schema: string;
  readonly table: string;
  readonly key: string;
}

interface BoundsConformanceFile {
  readonly bounds: readonly BoundsVector[];
  readonly idBounds: readonly IdBoundVector[];
  readonly lockKeys: readonly LockKeyVector[];
}

interface AdminDurationVector {
  readonly seconds: number;
  readonly iso: string;
}

interface AdminProjectionInput {
  readonly name: string;
  readonly database: string | null;
  readonly key:
    | { readonly kind: "ID"; readonly column: string; readonly prefix: string }
    | { readonly kind: "COLUMN"; readonly column: string; readonly type: "TIMESTAMPTZ" | "DATE" };
  readonly interval: "DAY" | "WEEK" | "MONTH" | "YEAR";
  readonly ahead: number;
  readonly retention: {
    readonly kind: "DROP" | "ARCHIVE_THEN_DROP" | "KEEP";
    readonly afterSeconds?: number;
    readonly store?: string;
  };
  readonly healthy: boolean;
  readonly lastPass: {
    readonly endedAt: string;
    readonly ensure: StepStatus;
    readonly retention: StepStatus;
    readonly archive: StepStatus;
    readonly created: number;
    readonly dropped: number;
    readonly archived: number;
    readonly trigger: "LOOP" | "MANUAL" | null;
    readonly actor: string | null;
  } | null;
  readonly partitions: readonly {
    readonly name: string;
    readonly from: string;
    readonly to: string;
    readonly position: Position;
    readonly bytes: number;
    readonly rows: number | null;
    readonly removalDue: string | null;
    readonly archived: {
      readonly objects: number;
      readonly rows: number;
      readonly bytes: number;
      readonly archivedAt: string;
    } | null;
  }[];
  readonly detached: readonly string[];
  readonly strays: readonly string[];
  readonly bytes: number;
  readonly rows: number | null;
  readonly partitionsWithoutEstimate: number;
}

interface AdminProjectionCase {
  readonly name: string;
  readonly input: AdminProjectionInput;
  readonly expect: {
    readonly summary: unknown;
    readonly table: unknown;
  };
}

interface AdminPartitionsConformanceFile {
  readonly durations: readonly AdminDurationVector[];
  readonly projection: readonly AdminProjectionCase[];
}

function mustParseInstant(iso: string): Instant {
  const res = parseRfc3339(iso);
  assert.equal(res.ok, true, `expected valid RFC 3339: ${iso}`);
  return res.value;
}

describe("conformance/partitions/bounds.json", () => {
  const vectors = readConformanceJson<BoundsConformanceFile>("partitions/bounds.json");

  it(`verifies all ${vectors.bounds.length} partition bound vectors`, () => {
    assert.equal(vectors.bounds.length, 80);
    for (const v of vectors.bounds) {
      const instant = mustParseInstant(v.instant);
      const start = intervalStart(v.interval, instant);
      const next = intervalNext(v.interval, start);
      const key: PartitionKey =
        v.by === "id"
          ? byId(v.prefix ?? "rdg")
          : v.by === "date"
            ? byDateColumn(v.column ?? "service_day")
            : byColumn(v.column ?? "recorded_at");

      const pname = partitionName(v.table, start);
      assert.equal(
        pname,
        v.partition,
        `partition name mismatch for ${v.interval}/${v.by}/${v.instant}`,
      );
      assert.equal(
        keyBound(key, start),
        v.lower,
        `lower bound mismatch for ${v.interval}/${v.by}/${v.instant}`,
      );
      assert.equal(
        keyBound(key, next),
        v.upper,
        `upper bound mismatch for ${v.interval}/${v.by}/${v.instant}`,
      );

      // Round-trip partition name parsing
      assert.equal(parsePartitionName(v.table, v.interval, pname), start);
    }
  });

  it(`verifies all ${vectors.idBounds.length} idBounds vectors`, () => {
    assert.equal(vectors.idBounds.length, 15);
    for (const v of vectors.idBounds) {
      const instant = mustParseInstant(v.instant);
      assert.equal(idBound(v.prefix, instant), v.bound, `idBound mismatch for ${v.instant}`);
    }
  });

  it(`verifies all ${vectors.lockKeys.length} advisory lockKeys vectors`, () => {
    assert.equal(vectors.lockKeys.length, 3);
    for (const v of vectors.lockKeys) {
      assert.equal(
        lockKey(v.schema, v.table).toString(),
        v.key,
        `lockKey mismatch for ${v.schema}.${v.table}`,
      );
    }
  });
});

describe("conformance/admin/partitions.json (durations & projections)", () => {
  const vectors = readConformanceJson<AdminPartitionsConformanceFile>("admin/partitions.json");

  it(`verifies all ${vectors.durations.length} ISO-8601 duration vectors`, () => {
    assert.equal(vectors.durations.length, 8);
    for (const v of vectors.durations) {
      assert.equal(formatIsoDuration(v.seconds * 1000), v.iso, `duration mismatch for ${v.seconds}s`);
    }
  });

  it(`verifies all ${vectors.projection.length} status-to-wire projection vectors`, () => {
    assert.equal(vectors.projection.length, 4);
    for (const c of vectors.projection) {
      const inp = c.input;
      const key: PartitionKey =
        inp.key.kind === "ID"
          ? byIdColumn(inp.key.column, inp.key.prefix)
          : inp.key.type === "DATE"
            ? byDateColumn(inp.key.column)
            : byColumn(inp.key.column);

      const status: TableStatus = {
        name: inp.name,
        database: inp.database ?? "",
        key,
        interval: inp.interval.toLowerCase() as IntervalType,
        ahead: inp.ahead,
        retention: {
          kind: inp.retention.kind,
          afterMs: (inp.retention.afterSeconds ?? 0) * 1000,
          store: inp.retention.store ?? "",
        },
        healthy: inp.healthy,
        lastPass:
          inp.lastPass === null
            ? null
            : {
                endedAt: mustParseInstant(inp.lastPass.endedAt),
                ensure: inp.lastPass.ensure,
                retention: inp.lastPass.retention,
                archive: inp.lastPass.archive,
                created: inp.lastPass.created,
                dropped: inp.lastPass.dropped,
                archived: inp.lastPass.archived,
                ...(inp.lastPass.trigger !== null ? { trigger: inp.lastPass.trigger } : {}),
                ...(inp.lastPass.actor !== null ? { actor: inp.lastPass.actor } : {}),
              },
        partitions: inp.partitions.map((p) => ({
          name: p.name,
          from: mustParseInstant(p.from),
          to: mustParseInstant(p.to),
          position: p.position,
          bytes: p.bytes,
          rows: p.rows,
          removalDue: p.removalDue !== null ? mustParseInstant(p.removalDue) : null,
          archived:
            p.archived === null
              ? null
              : {
                  objects: p.archived.objects,
                  rows: p.archived.rows,
                  bytes: p.archived.bytes,
                  archivedAt: mustParseInstant(p.archived.archivedAt),
                },
        })),
        detached: inp.detached,
        strays: inp.strays,
        bytes: inp.bytes,
        rows: inp.rows,
        partitionsWithoutEstimate: inp.partitionsWithoutEstimate,
      };

      assert.deepEqual(projectTableSummary(status), c.expect.summary, `summary mismatch: ${c.name}`);
      assert.deepEqual(projectTableDetail(status), c.expect.table, `detail mismatch: ${c.name}`);
    }
  });
});

describe("@seroni/partitions pure helpers", () => {
  it("clamps pre-1970 instants to epoch 0 for idBound", () => {
    const beforeEpoch = mustParseInstant("1969-12-31T23:59:59.999Z");
    assert.equal(idBound("rdg", beforeEpoch), "rdg_0000000000000");
  });

  it("idRange produces lo/hi matching idBound", () => {
    const from = mustParseInstant("2026-11-01T00:00:00Z");
    const to = mustParseInstant("2026-12-01T00:00:00Z");
    const range = idRange("rdg", from, to);
    assert.equal(range.lo, idBound("rdg", from));
    assert.equal(range.hi, idBound("rdg", to));
    assert.ok(range.lo < range.hi);
  });

  it("every generated TSID sorts into its own millisecond interval including borrowed-ms rollover", () => {
    // 2026-11-30T23:59:59.999Z is the last ms of November 2026
    const lastMsOfNov = mustParseInstant("2026-11-30T23:59:59.999Z");
    const clock = new FakeClock(lastMsOfNov);
    // Start sequence near 0xfff so the generator borrows the next millisecond (Dec 1 00:00:00.000Z)
    const ids = deterministicIds(clock, 0xffe);

    const novStart = intervalStart(Interval.MONTH, lastMsOfNov);
    const decStart = intervalNext(Interval.MONTH, novStart);
    const janStart = intervalNext(Interval.MONTH, decStart);

    const novLo = idBound("rdg", novStart);
    const decLo = idBound("rdg", decStart);
    const janLo = idBound("rdg", janStart);

    let sawNov = 0;
    let sawDec = 0;
    for (let i = 0; i < 10; i++) {
      const id = ids.next("rdg");
      const raw = decodeTsid(id.slice(4));
      assert.notEqual(raw, null);
      const idMs = Number(raw! >> 22n);

      if (idMs < decStart) {
        assert.ok(id >= novLo && id < decLo, `${id} should fall in Nov`);
        assert.ok(!(id >= decLo && id < janLo), `${id} must not fall in Dec`);
        sawNov++;
      } else {
        assert.ok(id >= decLo && id < janLo, `${id} (borrowed ms) should fall in Dec`);
        assert.ok(!(id >= novLo && id < decLo), `${id} must not fall in Nov`);
        sawDec++;
      }
    }
    assert.ok(sawNov >= 2, "expected ids in Nov before rollover");
    assert.ok(sawDec >= 2, "expected borrowed-ms ids sorting into Dec");
  });

  it("parsePartitionName accepts only real interval starts and rejects malformed/other-table names", () => {
    assert.equal(
      parsePartitionName("readings", Interval.DAY, "readings_p20261114"),
      mustParseInstant("2026-11-14T00:00:00Z"),
    );
    assert.equal(
      parsePartitionName("readings", Interval.WEEK, "readings_p20261109"),
      mustParseInstant("2026-11-09T00:00:00Z"),
    );
    // 2026-11-10 is Tuesday, not Monday
    assert.equal(parsePartitionName("readings", Interval.WEEK, "readings_p20261110"), null);
    // Month requires day 01
    assert.equal(parsePartitionName("readings", Interval.MONTH, "readings_p20261102"), null);
    // Year requires Jan 01
    assert.equal(
      parsePartitionName("readings", Interval.YEAR, "readings_p20260101"),
      mustParseInstant("2026-01-01T00:00:00Z"),
    );
    assert.equal(parsePartitionName("readings", Interval.YEAR, "readings_p20260201"), null);
    // Invalid calendar date (Feb 30)
    assert.equal(parsePartitionName("readings", Interval.DAY, "readings_p20260230"), null);
    // Another table sharing prefix
    assert.equal(parsePartitionName("readings", Interval.DAY, "readings_v2_p20261114"), null);
    // Wrong suffix
    assert.equal(parsePartitionName("readings", Interval.DAY, "readings_legacy"), null);
  });

  it("archiveKey and archivePartKey format object keys per contract section 5", () => {
    assert.equal(
      archiveKey("public", "readings", "readings_p20261101"),
      "partitions/public.readings/readings_p20261101.ndjson.gz",
    );
    assert.equal(
      archivePartKey("public", "readings", "readings_p20261101", 1),
      "partitions/public.readings/readings_p20261101.ndjson.gz",
    );
    assert.equal(
      archivePartKey("telemetry", "readings", "readings_p20261101", 3),
      "partitions/telemetry.readings/readings_p20261101.part3.ndjson.gz",
    );
  });

  it("formatPartitionKey and intervalCode format contract representations", () => {
    assert.equal(formatPartitionKey(byId("rdg")), 'ByID("rdg") on id');
    assert.equal(formatPartitionKey(byIdColumn("event_id", "evt")), 'ByID("evt") on event_id');
    assert.equal(formatPartitionKey(byColumn("recorded_at")), 'ByColumn("recorded_at")');
    assert.equal(formatPartitionKey(byDateColumn("service_day")), 'ByDateColumn("service_day")');
    assert.equal(intervalCode(Interval.DAY), "DAY");
    assert.equal(intervalCode(Interval.WEEK), "WEEK");
    assert.equal(intervalCode(Interval.MONTH), "MONTH");
    assert.equal(intervalCode(Interval.YEAR), "YEAR");
  });

  it("validateTableDeclaration reports every static declaration error", () => {
    const empty = validateTableDeclaration({});
    assert.ok(empty.length >= 5, `expected multiple errors, got: ${empty.join("; ")}`);

    // Name > 53 bytes (54 + 10 = 64 > 63)
    const longTable = "a".repeat(54);
    const longErrs = validateTableDeclaration({
      name: longTable,
      by: byId("rdg"),
      interval: Interval.DAY,
      ahead: 2,
      retention: keepForever(),
    });
    assert.ok(longErrs.some((m) => m.includes("63")));

    // Exactly 53 bytes is valid
    const okLong = validateTableDeclaration({
      name: "a".repeat(53),
      by: byId("rdg"),
      interval: Interval.DAY,
      ahead: 2,
      retention: keepForever(),
    });
    assert.equal(okLong.length, 0);

    // Invalid prefix, ahead out of range, retention shorter than interval, empty store
    const bad = validateTableDeclaration({
      name: "telemetry.readings",
      by: byId("BAD_PREFIX"),
      interval: Interval.MONTH,
      ahead: 25,
      retention: archiveThenDropAfter(7 * 24 * 3600_000, ""),
    });
    assert.ok(bad.some((m) => m.includes("prefix")));
    assert.ok(bad.some((m) => m.includes("Ahead")));
    assert.ok(bad.some((m) => m.includes("shorter than one month")));
    assert.ok(bad.some((m) => m.includes("object store")));
  });

  it("isPartitionDue and removalDue enforce exact boundary and skew guard", () => {
    const start = mustParseInstant("2026-09-01T00:00:00Z"); // upper = 2026-10-01T00:00:00Z
    const decl = {
      interval: Interval.MONTH,
      retention: dropAfter(90 * 24 * 3600_000),
    };
    const dueAt = removalDue(decl, start);
    assert.notEqual(dueAt, null);
    assert.equal(dueAt, instantFromMillis(mustParseInstant("2026-10-01T00:00:00Z") + 90 * 24 * 3600_000));
    assert.equal(isPartitionDue(decl, start, dueAt!), true);
    assert.equal(isPartitionDue(decl, start, instantFromMillis(dueAt! - 1)), false);

    // KeepForever is never due
    const keepDecl = { interval: Interval.MONTH, retention: keepForever() };
    assert.equal(removalDue(keepDecl, start), null);
    assert.equal(isPartitionDue(keepDecl, start, mustParseInstant("2099-01-01T00:00:00Z")), false);

    // Skew guard: even if retention were 0ms, a partition ending less than 1 nominal span ago is NOT due
    const skewedDecl = { interval: Interval.DAY, retention: dropAfter(0) };
    const dayStart = mustParseInstant("2026-11-14T00:00:00Z"); // upper = 2026-11-15T00:00:00Z
    const oneHourAfterEnd = mustParseInstant("2026-11-15T01:00:00Z");
    assert.equal(isPartitionDue(skewedDecl, dayStart, oneHourAfterEnd), false);
    const oneSpanAfterEnd = instantFromMillis(
      mustParseInstant("2026-11-15T00:00:00Z") + intervalSpanMs(Interval.DAY),
    );
    assert.equal(isPartitionDue(skewedDecl, dayStart, oneSpanAfterEnd), true);
  });

  it("partitionsModule registers migrations with no config settings", async () => {
    assert.equal(PARTITIONS_MODULE_ID, "partitions");
    assert.equal(PARTITIONS_MIGRATION_SET.module, "partitions");
    assert.equal(PARTITIONS_MIGRATIONS.length, 3);
    assert.deepEqual(
      PARTITIONS_MIGRATIONS.map((m) => m.version),
      [1, 2, 3],
    );

    const app = App.declare({
      name: "test-app",
      env: { get: () => undefined, keys: () => [] },
      fs: {
        exists: async () => false,
        readText: async () => err("not-found" as const),
        readBytes: async () => err("not-found" as const),
        listDir: async () => err("not-found" as const),
      },
    });
    app.module(partitionsModule);
    const cfg = await app.configure();
    assert.equal(cfg.ok, true);
    if (cfg.ok) {
      const partSet = cfg.value.boot.migrationSets.find((s) => s.module === "partitions");
      assert.ok(partSet);
      assert.equal(partSet.migrations.length, 3);
    }
  });
});
