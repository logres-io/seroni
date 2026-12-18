import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import {
  App,
  ClientId,
  CorrelationId,
  Secret,
  createContext,
  memoryLogger,
  parseRfc3339,
  parseRfc3339Precise,
  type EnvironmentPort,
  type FileSystemPort,
  type Metrics,
} from "@seroni/core";
import { FakeClock, deterministicIds, readConformanceJson } from "@seroni/testing";
import type { Db } from "@seroni/db";
import {
  CODE_QUOTA_EXCEEDED,
  CODE_UNAVAILABLE,
  CheckCache,
  CheckOutcome,
  CheckReply,
  HttpMeteringPlatform,
  MAX_CACHE_ENTRIES,
  MAX_DESCRIPTION_LENGTH,
  MAX_NAME_LENGTH,
  MAX_QUANTITY,
  Meter,
  MeteringDriver,
  QuotaWindow,
  SYNC_CATEGORY,
  TestMeteringPlatform,
  UNKNOWN_CODE,
  WhenUnavailable,
  buildMeters,
  extractRefusalCode,
  formatUsagePayload,
  isMeterSyncEmpty,
  isValidMeterCode,
  isValidUnit,
  isValidUsageId,
  meterDefinitions,
  meteringModule,
  newMeter,
  parseCheckReply,
  platformRefusedError,
  platformUnavailableError,
  retryAfterSeconds,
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

function emptyFs(): FileSystemPort {
  return {
    async readText() {
      return { ok: false, error: "not-found" };
    },
    async readBytes() {
      return { ok: false, error: "not-found" };
    },
    async listFiles() {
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
  });
}

describe("Meter declaration, validation, and platform sync definitions", () => {
  it("validates meter codes, units, names, descriptions, and application prefixes", () => {
    assert.equal(isValidMeterCode("orders:fulfilment:shipment:dispatched"), true);
    assert.equal(isValidMeterCode("a:b:c:d"), true);
    assert.equal(isValidMeterCode("app-1:sub-2:agg-3:meter-4"), true);

    assert.equal(isValidMeterCode(""), false);
    assert.equal(isValidMeterCode("orders:fulfilment:shipment"), false);
    assert.equal(isValidMeterCode("orders:fulfilment:shipment:a:b"), false);
    assert.equal(isValidMeterCode("orders:Fulfilment:shipment:dispatched"), false);
    assert.equal(isValidMeterCode("orders:fulfilment:1shipment:dispatched"), false);
    assert.equal(isValidMeterCode("orders:fulfilment:ship_ment:dispatched"), false);
    assert.equal(isValidMeterCode(`a:b:c:${"x".repeat(250)}`), false);
    assert.equal(isValidMeterCode(`a:b:c:${"x".repeat(249)}`), true);

    assert.equal(isValidUnit("count"), true);
    assert.equal(isValidUnit("bytes"), true);
    assert.equal(isValidUnit("a"), true);
    assert.equal(isValidUnit(`a${"0".repeat(31)}`), true);

    assert.equal(isValidUnit(""), false);
    assert.equal(isValidUnit("Bytes"), false);
    assert.equal(isValidUnit("1count"), false);
    assert.equal(isValidUnit("byte_count"), false);
    assert.equal(isValidUnit(`a${"0".repeat(32)}`), false);

    const bad = new Meter(
      "billing:a:b:c",
      "BAD_UNIT",
      "x".repeat(MAX_NAME_LENGTH + 1),
      "x".repeat(MAX_DESCRIPTION_LENGTH + 1),
    );
    const problems = bad.problems("orders");
    assert.equal(problems.length, 4);
    assert.match(problems[0]!, /application 'billing', not this application's 'orders'/);
    assert.match(problems[1]!, /must match \[a-z\]\[a-z0-9-\]\{0,31\}/);
    assert.match(problems[2]!, /name is 1 to 100/);
    assert.match(problems[3]!, /description is at most 1000/);

    // Blank name refused; Unicode code point counting works for multi-byte chars
    const blankName = Meter.of("orders:a:b:c", "count", "   ", "");
    assert.equal(blankName.problems("orders").length, 1);

    const unicodeName = Meter.of("orders:a:b:c", "count", "🚀".repeat(MAX_NAME_LENGTH), "");
    assert.equal(unicodeName.problems("orders").length, 0);
    const unicodeTooLong = Meter.of("orders:a:b:c", "count", "🚀".repeat(MAX_NAME_LENGTH + 1), "");
    assert.equal(unicodeTooLong.problems("orders").length, 1);
  });

  it("exports platform sync definitions under category METERS in declaration order", () => {
    const sync = meterDefinitions([PAGES_RENDERED, SHIPMENTS_DISPATCHED]);
    assert.equal(sync.category, SYNC_CATEGORY);
    assert.equal(sync.category, "METERS");
    assert.equal(isMeterSyncEmpty(sync), false);
    assert.deepEqual(sync.meters, [
      {
        code: "orders:documents:document:pages-rendered",
        name: "Pages rendered",
        description: "",
        unit: "pages",
      },
      {
        code: "orders:fulfilment:shipment:dispatched",
        name: "Shipments dispatched",
        description: "One per shipment handed to a carrier.",
        unit: "count",
      },
    ]);

    const empty = meterDefinitions([]);
    assert.equal(isMeterSyncEmpty(empty), true);
  });
});

/** For tests that never reach the database the log driver is built with. */
const untouchedDb = {} as Db;

describe("Conformance vectors: conformance/outbox/outbox-usage.json", () => {
  interface UsageVectorFile {
    readonly cases: readonly {
      readonly name: string;
      readonly now: string;
      readonly writerClientCode: string;
      readonly usage: {
        readonly id?: string;
        readonly meter: string;
        readonly quantity: number;
        readonly occurredAt?: string;
        readonly clientCode?: string;
        readonly correlationId?: string;
        readonly reference?: string;
        readonly messageGroup?: string;
      };
      readonly row: {
        readonly id: string;
        readonly type: string;
        readonly messageGroup: string | null;
        readonly payload: string;
      };
    }[];
    readonly invalid: readonly {
      readonly name: string;
      readonly writerClientCode: string;
      readonly usage: {
        readonly id?: string;
        readonly meter: string;
        readonly quantity: number;
        readonly occurredAt?: string;
        readonly clientCode?: string;
        readonly correlationId?: string;
        readonly reference?: string;
      };
      readonly code: string;
    }[];
  }

  it("formats every valid USAGE payload byte-for-byte identically to the platform SDK", () => {
    const vec = readConformanceJson<UsageVectorFile>("outbox/outbox-usage.json");
    assert.ok(vec.cases.length > 0);
    assert.ok(vec.invalid.length > 0);

    for (const c of vec.cases) {
      const client =
        c.usage.clientCode !== undefined && c.usage.clientCode.length > 0
          ? c.usage.clientCode
          : c.writerClientCode;
      assert.ok(c.usage.occurredAt !== undefined);
      const occurred = parseRfc3339Precise(c.usage.occurredAt);
      assert.equal(occurred.ok, true, `parse occurredAt for ${c.name}`);
      if (!occurred.ok) continue;

      const got = formatUsagePayload({
        id: c.row.id,
        meter: c.usage.meter,
        quantity: c.usage.quantity,
        occurredAt: occurred.value,
        clientCode: client,
        correlationId: c.usage.correlationId ?? "",
        ...(c.usage.reference !== undefined ? { reference: c.usage.reference } : {}),
      });

      assert.equal(c.row.type, "USAGE");
      assert.equal(got, c.row.payload, `payload mismatch for case "${c.name}"`);
    }
  });

  it("refuses every invalid USAGE vector case matching the platform SDK", async () => {
    const vec = readConformanceJson<UsageVectorFile>("outbox/outbox-usage.json");
    const clock = FakeClock.atIso("2026-12-04T10:15:30Z");

    for (const c of vec.invalid) {
      if (c.code === "METER_INVALID") {
        const m = newMeter(c.usage.meter, "count", "A meter", "");
        assert.ok(m.problems().length > 0, `expected METER_INVALID for "${c.name}"`);
        continue;
      }

      if (c.code === "USAGE_ID_INVALID") {
        assert.ok(c.usage.id !== undefined);
        assert.equal(
          isValidUsageId(c.usage.id!),
          false,
          `expected USAGE_ID_INVALID for "${c.name}"`,
        );
        continue;
      }

      if (c.code === "OCCURRED_AT_INVALID") {
        // Framework always supplies occurredAt from the injected Clock.
        assert.equal(c.usage.occurredAt, undefined);
        continue;
      }

      const meter = newMeter(c.usage.meter, "count", "A meter", "");
      const app = App.declare({
        name: "shop",
        fs: emptyFs(),
        env: envOf({ APP_ENV: "test", METERING_DRIVER: "log" }),
        clock,
        logger: memoryLogger(clock),
      });
      const declared = app.module(meteringModule([meter]));
      const cfg = await app.configure();
      assert.equal(cfg.ok, true);
      if (!cfg.ok) continue;
      const built = buildMeters({ boot: cfg.value.boot, declared, db: untouchedDb });
      assert.equal(built.ok, true);
      if (!built.ok) continue;
      const meters = built.value;

      const rawClient =
        c.usage.clientCode !== undefined ? c.usage.clientCode : c.writerClientCode;
      const rawCorr = c.usage.correlationId ?? "";
      const ctx = {
        client: rawClient as ClientId,
        correlation: rawCorr as CorrelationId,
      };
      const res = meters.record(
        ctx,
        meter,
        c.usage.quantity,
        c.usage.reference !== undefined ? { reference: c.usage.reference } : undefined,
      );
      assert.equal(res.ok, false, `expected refusal (${c.code}) for "${c.name}"`);
      if (!res.ok) {
        assert.equal(res.error.code, c.code, `error code mismatch for "${c.name}"`);
      }
    }
  });
});

describe("USAGE payload escaping", () => {
  it("writes control characters with upper-case hex and leaves a backslash the text holds alone", () => {
    const reference = "C:\\u00ab\u001f";
    const payload = formatUsagePayload({
      id: "0ABCDEFGHJKMT",
      meter: SHIPMENTS_DISPATCHED.code,
      quantity: 1,
      occurredAt: FakeClock.atIso("2026-12-04T10:15:30Z").now(),
      clientCode: "acme",
      correlationId: "c",
      reference,
    });
    assert.equal((JSON.parse(payload) as { reference: string }).reference, reference);
    assert.ok(payload.includes("\\u001F"), payload);
  });
});

describe("Module startup validation and settings", () => {
  it("collects all startup problems together into one StartupError", async () => {
    const clock = FakeClock.atIso("2026-12-04T10:15:30Z");
    const app = App.declare({
      name: "orders",
      fs: emptyFs(),
      env: envOf({
        APP_ENV: "production",
        METERING_DRIVER: "platform",
        METERING_CHECK_CACHE_TTL: "10m",
        METERING_CHECK_TIMEOUT: "10ms",
        METERING_REFUSALS_INTERVAL: "5s",
      }),
      clock,
      logger: memoryLogger(clock),
    });
    const declared = app.module(
      meteringModule([
        newMeter("other:sub:agg:m", "count", "Wrong app", ""),
        SHIPMENTS_DISPATCHED,
        SHIPMENTS_DISPATCHED,
        newMeter("orders:sub:agg:bad-unit", "BAD", "", "x".repeat(1001)),
      ]),
    );
    const cfg = await app.configure();
    assert.equal(cfg.ok, true);
    if (!cfg.ok) return;

    const disabledPlatform = HttpMeteringPlatform.disabled("orders");
    const built = buildMeters({
      boot: cfg.value.boot,
      declared,
      platform: disabledPlatform,
    });
    assert.equal(built.ok, false);
    if (built.ok) return;

    const messages = built.error.problems.map((p) => `${p.key}: ${p.message}`);
    assert.ok(messages.some((m) => m.includes("metering.check.cache-ttl") && m.includes("0s to 5m")));
    assert.ok(messages.some((m) => m.includes("metering.check.timeout") && m.includes("50ms to 5s")));
    assert.ok(
      messages.some((m) => m.includes("metering.refusals.interval") && m.includes("0s (off) or from 10s to 1h")),
    );
    assert.ok(messages.some((m) => m.includes("metering.driver") && m.includes("enabled FlowCatalyst platform")));
    assert.ok(messages.some((m) => m.includes("metering.refusals.interval") && m.includes("db option")));
    assert.ok(messages.some((m) => m.includes("other:sub:agg:m") && m.includes("not this application's 'orders'")));
    assert.ok(messages.some((m) => m.includes("two meters have the code")));
    assert.ok(messages.some((m) => m.includes("bad-unit") && m.includes("unit")));
    assert.ok(messages.some((m) => m.includes("bad-unit") && m.includes("name is 1 to 100")));
    assert.ok(messages.some((m) => m.includes("bad-unit") && m.includes("description is at most 1000")));
  });

  it("refuses log driver outside local and test environments", async () => {
    const app = App.declare({
      name: "orders",
      fs: emptyFs(),
      env: envOf({ APP_ENV: "production", METERING_DRIVER: "log" }),
    });
    const declared = app.module(meteringModule([SHIPMENTS_DISPATCHED]));
    const cfg = await app.configure();
    assert.equal(cfg.ok, true);
    if (!cfg.ok) return;

    const built = buildMeters({ boot: cfg.value.boot, declared });
    assert.equal(built.ok, false);
    if (built.ok) return;
    assert.ok(
      built.error.problems.some((p) => p.message.includes("allowed only when APP_ENV is local or test")),
    );
  });

  it("allows platform driver without db when metering.refusals.interval=0s", async () => {
    const app = App.declare({
      name: "orders",
      fs: emptyFs(),
      env: envOf({
        APP_ENV: "production",
        METERING_DRIVER: "platform",
        METERING_REFUSALS_INTERVAL: "0s",
      }),
    });
    const declared = app.module(meteringModule([SHIPMENTS_DISPATCHED]));
    const cfg = await app.configure();
    assert.equal(cfg.ok, true);
    if (!cfg.ok) return;

    const platform = new TestMeteringPlatform("orders");
    const built = buildMeters({ boot: cfg.value.boot, declared, platform });
    assert.equal(built.ok, true);
    if (!built.ok) return;
    assert.equal(built.value.driver, MeteringDriver.PLATFORM);
    assert.equal(built.value.definitions().length, 1);
    assert.equal(built.value.meterDefinitions().category, "METERS");
  });

  it("validates meter application prefix against platform.application() under platform driver", async () => {
    const app = App.declare({
      name: "different-local-name",
      fs: emptyFs(),
      env: envOf({
        APP_ENV: "production",
        METERING_DRIVER: "platform",
        METERING_REFUSALS_INTERVAL: "0s",
      }),
    });
    const declared = app.module(meteringModule([SHIPMENTS_DISPATCHED]));
    const cfg = await app.configure();
    assert.equal(cfg.ok, true);
    if (!cfg.ok) return;

    const platform = new TestMeteringPlatform("orders");
    const built = buildMeters({ boot: cfg.value.boot, declared, platform });
    assert.equal(built.ok, true);
  });
});

describe("Recording validation, idempotency, and log driver", () => {
  it("validates context, meter equality, quantity, reference, correlation id, and idempotency", async () => {
    const clock = FakeClock.atIso("2026-12-04T10:15:30.120Z");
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

    const boot = cfg.value.boot;
    // Inject deterministic IDs to test uniqueness & formatting
    const detIds = deterministicIds(clock, 7);
    const built = buildMeters({
      boot: { ...boot, ids: detIds },
      declared,
      db: untouchedDb,
    });
    assert.equal(built.ok, true);
    if (!built.ok) return;
    const meters = built.value;

    // Platform client refused
    const platCtx = createContext({
      client: ClientId.PLATFORM,
      correlation: CorrelationId.of("corr-1"),
    });
    const platRes = meters.record(platCtx, SHIPMENTS_DISPATCHED, 1);
    assert.equal(platRes.ok, false);
    if (!platRes.ok) {
      assert.equal(platRes.error.kind, "platform-client");
      const ucErr = toUseCaseError(platRes.error);
      assert.equal(ucErr.kind, "INTERNAL");
      assert.equal(ucErr.code, "EXECUTE");
    }

    // Undeclared meter refused
    const undeclaredRes = meters.record(clientCtx(), PAGES_RENDERED, 1);
    assert.equal(undeclaredRes.ok, false);
    if (!undeclaredRes.ok) assert.equal(undeclaredRes.error.kind, "undeclared-meter");

    // Same code but different unit refused (value equality check)
    const alteredMeter = newMeter(
      SHIPMENTS_DISPATCHED.code,
      "bytes",
      SHIPMENTS_DISPATCHED.name,
      SHIPMENTS_DISPATCHED.description,
    );
    const alteredRes = meters.record(clientCtx(), alteredMeter, 1);
    assert.equal(alteredRes.ok, false);
    if (!alteredRes.ok) assert.equal(alteredRes.error.kind, "undeclared-meter");

    // Quantity bounds & non-integers
    for (const badQty of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_QUANTITY + 1]) {
      const r = meters.record(clientCtx(), SHIPMENTS_DISPATCHED, badQty);
      assert.equal(r.ok, false, `expected invalid quantity for ${badQty}`);
      if (!r.ok) assert.equal(r.error.kind, "invalid-quantity");
    }
    assert.equal(meters.record(clientCtx(), SHIPMENTS_DISPATCHED, 1).ok, true);
    assert.equal(meters.record(clientCtx(), SHIPMENTS_DISPATCHED, MAX_QUANTITY).ok, true);

    // Reference validation
    assert.equal(
      meters.record(clientCtx(), SHIPMENTS_DISPATCHED, 1, { reference: "" }).ok,
      false,
    );
    assert.equal(
      meters.record(clientCtx(), SHIPMENTS_DISPATCHED, 1, { reference: "   " }).ok,
      false,
    );
    assert.equal(
      meters.record(clientCtx(), SHIPMENTS_DISPATCHED, 1, { reference: "r".repeat(201) }).ok,
      false,
    );
    assert.equal(
      meters.record(clientCtx(), SHIPMENTS_DISPATCHED, 1, { reference: "é".repeat(200) }).ok,
      true,
    );

    // Correlation id validation
    const longCorrCtx = {
      client: ClientId.of("acme"),
      correlation: "c".repeat(101) as CorrelationId,
    };
    const longCorrRes = meters.record(longCorrCtx, SHIPMENTS_DISPATCHED, 1);
    assert.equal(longCorrRes.ok, false);
    if (!longCorrRes.ok) assert.equal(longCorrRes.error.kind, "invalid-correlation-id");

    // Successful record: unique generated id, idempotent afterCommit, INFO log without reference
    logger.clear();
    const s1 = meters.record(clientCtx("acme", "corr-a"), SHIPMENTS_DISPATCHED, 5, {
      reference: "ship_secret_ref_1",
    });
    const s2 = meters.record(clientCtx("acme", "corr-a"), SHIPMENTS_DISPATCHED, 5, {
      reference: "ship_secret_ref_2",
    });
    assert.equal(s1.ok, true);
    assert.equal(s2.ok, true);
    if (!s1.ok || !s2.ok) return;
    assert.notEqual(s1.value.id, s2.value.id);

    // Calling afterCommit twice only increments once (idempotent)
    s1.value.afterCommit();
    s1.value.afterCommit();
    assert.equal(
      counterValue(boot.metrics, "fw_usage_recorded_total", {
        meter: SHIPMENTS_DISPATCHED.code,
      }),
      1,
    );

    // The log driver's INFO line is the metering-log loop's, for a committed row.
    assert.equal(logger.records.length, 0);
  });
});

describe("Advisory quota checks, caching, timeouts, and refusals", () => {
  it("handles unlimited, limited headroom cache, exceeded window cache, and refusal mapping", async () => {
    const clock = FakeClock.atIso("2026-12-04T10:15:30Z");
    const logger = memoryLogger(clock);
    const app = App.declare({
      name: "orders",
      fs: emptyFs(),
      env: envOf({
        APP_ENV: "test",
        METERING_DRIVER: "platform",
        METERING_CHECK_CACHE_TTL: "10s",
        METERING_CHECK_TIMEOUT: "200ms",
        METERING_REFUSALS_INTERVAL: "0s",
      }),
      clock,
      logger,
    });
    const declared = app.module(meteringModule([SHIPMENTS_DISPATCHED, PAGES_RENDERED]));
    const cfg = await app.configure();
    assert.equal(cfg.ok, true);
    if (!cfg.ok) return;

    const platform = new TestMeteringPlatform("orders");
    const built = buildMeters({ boot: cfg.value.boot, declared, platform });
    assert.equal(built.ok, true);
    if (!built.ok) return;
    const meters = built.value;
    const metrics = cfg.value.boot.metrics;

    // 1. Unlimited allowed + cached hit
    const a1 = await meters.check(clientCtx("acme"), SHIPMENTS_DISPATCHED, 1, WhenUnavailable.REFUSE);
    assert.equal(a1.ok, true);
    if (!a1.ok) return;
    assert.equal(a1.value.kind, "allowed");
    assert.equal(a1.value.isAllowed, true);
    assert.equal(a1.value.refusal(), undefined);
    if (a1.value.kind === "allowed") {
      assert.equal(a1.value.limit, undefined);
      assert.equal(a1.value.cached, false);
      assert.equal(a1.value.notAsked, false);
    }

    const a2 = await meters.check(clientCtx("acme"), SHIPMENTS_DISPATCHED, 50, WhenUnavailable.REFUSE);
    assert.equal(a2.ok, true);
    if (a2.ok && a2.value.kind === "allowed") {
      assert.equal(a2.value.cached, true);
    }
    assert.equal(platform.questions().length, 1);

    // Advance past 10s TTL -> re-asks
    clock.advanceMs(10_000);

    // 2. Limited allowed with headroom: remaining=80 after quantity=20 => headroom=100
    const hourEnd = parseRfc3339("2026-12-04T11:00:00Z");
    assert.equal(hourEnd.ok, true);
    if (!hourEnd.ok) return;
    platform.answer("acme", SHIPMENTS_DISPATCHED.code, CheckReply.allowed(80, QuotaWindow.HOUR, hourEnd.value));

    const lim1 = await meters.check(clientCtx("acme"), SHIPMENTS_DISPATCHED, 20, WhenUnavailable.REFUSE);
    assert.equal(lim1.ok, true);
    if (lim1.ok && lim1.value.kind === "allowed") {
      assert.equal(lim1.value.cached, false);
      assert.equal(lim1.value.limit?.remaining, 80);
      assert.equal(lim1.value.limit?.window, QuotaWindow.HOUR);
    }
    assert.equal(platform.questions().length, 2);

    // Requesting quantity=60 <= headroom(100) hits cache, reporting remaining=40
    const lim2 = await meters.check(clientCtx("acme"), SHIPMENTS_DISPATCHED, 60, WhenUnavailable.REFUSE);
    assert.equal(lim2.ok, true);
    if (lim2.ok && lim2.value.kind === "allowed") {
      assert.equal(lim2.value.cached, true);
      assert.equal(lim2.value.limit?.remaining, 40);
    }
    assert.equal(platform.questions().length, 2);

    // Requesting quantity=101 > headroom(100) bypasses cache and asks platform!
    const lim3 = await meters.check(clientCtx("acme"), SHIPMENTS_DISPATCHED, 101, WhenUnavailable.REFUSE);
    assert.equal(lim3.ok, true);
    assert.equal(platform.questions().length, 3);

    // 3. Exceeded: quota=100, used=95, window ends in 4.2s (shorter than 10s TTL)
    const soonEnd = parseRfc3339("2026-12-04T10:15:44.200Z");
    assert.equal(soonEnd.ok, true);
    if (!soonEnd.ok) return;
    platform.answer(
      "acme",
      PAGES_RENDERED.code,
      CheckReply.exceeded(100, 95, QuotaWindow.DAY, soonEnd.value),
    );

    const ex1 = await meters.check(clientCtx("acme"), PAGES_RENDERED, 10, WhenUnavailable.ALLOW);
    assert.equal(ex1.ok, true);
    if (!ex1.ok || ex1.value.kind !== "exceeded") {
      assert.fail("expected exceeded");
    }
    assert.equal(ex1.value.cached, false);
    assert.equal(ex1.value.quota, 100);
    assert.equal(ex1.value.used, 95);
    assert.equal(ex1.value.retryAfterMs, 4200);
    const refusal = ex1.value.refusal();
    assert.equal(refusal.httpStatus, 429);
    assert.equal(refusal.code, CODE_QUOTA_EXCEEDED);
    assert.equal(refusal.retryAfterSeconds, 5);
    assert.equal(refusal.headers["Retry-After"], "5");
    assert.deepEqual(refusal.details, {
      meter: PAGES_RENDERED.code,
      window: "DAY",
      windowEndsAt: "2026-12-04T10:15:44.200Z",
    });
    // Quota and used must NEVER be leaked in HTTP details
    assert.equal("quota" in refusal.details, false);
    assert.equal("used" in refusal.details, false);

    // Info log for quota exceeded
    const exLogs = logger.records.filter((r) => r.msg === "usage check: quota exceeded");
    assert.equal(exLogs.length, 1);
    assert.equal(exLogs[0]!.level, "info");
    assert.equal(exLogs[0]!.fields["meter"], PAGES_RENDERED.code);
    assert.equal(exLogs[0]!.fields["window"], "DAY");
    assert.equal(exLogs[0]!.fields["client"], "acme");

    // Quantity=6 still exceeds (95 + 6 > 100) -> cache hit with updated retryAfterMs
    clock.advanceMs(1000);
    const ex2 = await meters.check(clientCtx("acme"), PAGES_RENDERED, 6, WhenUnavailable.ALLOW);
    assert.equal(ex2.ok, true);
    if (ex2.ok && ex2.value.kind === "exceeded") {
      assert.equal(ex2.value.cached, true);
      assert.equal(ex2.value.retryAfterMs, 3200);
    }

    // Quantity=5 fits (95 + 5 <= 100) -> bypasses cache and asks platform
    const qCountBefore = platform.questions().length;
    await meters.check(clientCtx("acme"), PAGES_RENDERED, 5, WhenUnavailable.ALLOW);
    assert.equal(platform.questions().length, qCountBefore + 1);

    // Advance past windowEndsAt (even though < 10s TTL) -> cache expired!
    clock.advanceMs(3500);
    const qCountBefore2 = platform.questions().length;
    await meters.check(clientCtx("acme"), PAGES_RENDERED, 10, WhenUnavailable.ALLOW);
    assert.equal(platform.questions().length, qCountBefore2 + 1);

    // Verify check outcome counters
    assert.equal(
      counterValue(metrics, "fw_usage_checks_total", {
        meter: SHIPMENTS_DISPATCHED.code,
        outcome: CheckOutcome.ALLOWED,
      }),
      3,
    );
    assert.equal(
      counterValue(metrics, "fw_usage_checks_total", {
        meter: SHIPMENTS_DISPATCHED.code,
        outcome: CheckOutcome.ALLOWED_CACHED,
      }),
      2,
    );
    assert.equal(
      counterValue(metrics, "fw_usage_checks_total", {
        meter: PAGES_RENDERED.code,
        outcome: CheckOutcome.EXCEEDED_CACHED,
      }),
      1,
    );
  });

  it("handles platform 4xx refusal (ERROR), 5xx/timeout (WARN), Allow vs Refuse, and never caches unavailable", async () => {
    const clock = FakeClock.atIso("2026-12-04T10:15:30Z");
    const logger = memoryLogger(clock);
    const app = App.declare({
      name: "orders",
      fs: emptyFs(),
      env: envOf({
        APP_ENV: "test",
        METERING_DRIVER: "platform",
        METERING_CHECK_TIMEOUT: "60ms",
        METERING_REFUSALS_INTERVAL: "0s",
      }),
      clock,
      logger,
    });
    const declared = app.module(meteringModule([SHIPMENTS_DISPATCHED]));
    const cfg = await app.configure();
    assert.equal(cfg.ok, true);
    if (!cfg.ok) return;

    const platform = new TestMeteringPlatform("orders");
    const built = buildMeters({ boot: cfg.value.boot, declared, platform });
    assert.equal(built.ok, true);
    if (!built.ok) return;
    const meters = built.value;

    // 1. 4xx Refused + WhenUnavailable.REFUSE -> 503 UNAVAILABLE, logged at ERROR
    platform.fail(platformRefusedError(404, "METER_NOT_FOUND"));
    const u1 = await meters.check(clientCtx(), SHIPMENTS_DISPATCHED, 1, WhenUnavailable.REFUSE);
    assert.equal(u1.ok, true);
    if (!u1.ok || u1.value.kind !== "unavailable") assert.fail("expected unavailable");
    assert.equal(u1.value.isAllowed, false);
    const ref = u1.value.refusal();
    assert.equal(ref.httpStatus, 503);
    assert.equal(ref.code, CODE_UNAVAILABLE);
    assert.equal(ref.retryAfterSeconds, 1);
    assert.equal(ref.headers["Retry-After"], "1");

    const errLogs = logger.records.filter(
      (r) => r.level === "error" && r.msg.includes("refused by the platform"),
    );
    assert.equal(errLogs.length, 1);
    assert.equal(errLogs[0]!.fields["status"], 404);
    assert.equal(errLogs[0]!.fields["code"], "METER_NOT_FOUND");
    assert.equal(errLogs[0]!.fields["allowed"], false);

    // 2. 5xx Unavailable + WhenUnavailable.ALLOW -> allowed with notAsked: true, logged at WARN
    platform.fail(platformUnavailableError("connection reset"));
    const u2 = await meters.check(clientCtx(), SHIPMENTS_DISPATCHED, 1, WhenUnavailable.ALLOW);
    assert.equal(u2.ok, true);
    if (!u2.ok || u2.value.kind !== "allowed") assert.fail("expected allowed");
    assert.equal(u2.value.notAsked, true);
    assert.equal(u2.value.cached, false);
    assert.equal(u2.value.refusal(), undefined);

    const warnLogs = logger.records.filter(
      (r) => r.level === "warn" && r.msg.includes("usage check unavailable"),
    );
    assert.equal(warnLogs.length, 1);
    assert.equal(warnLogs[0]!.fields["allowed"], true);

    // 3. Unavailable is never cached -> clearing failure succeeds immediately
    platform.fail(undefined);
    const okAgain = await meters.check(clientCtx(), SHIPMENTS_DISPATCHED, 1, WhenUnavailable.REFUSE);
    assert.equal(okAgain.ok, true);
    if (okAgain.ok && okAgain.value.kind === "allowed") {
      assert.equal(okAgain.value.notAsked, false);
      assert.equal(okAgain.value.cached, false);
    }

    // 4. Timeout triggers unavailable
    meters.clearCache();
    platform.setDelayMs(250);
    const timedOut = await meters.check(clientCtx(), SHIPMENTS_DISPATCHED, 1, WhenUnavailable.REFUSE);
    assert.equal(timedOut.ok, true);
    if (timedOut.ok) {
      assert.equal(timedOut.value.kind, "unavailable");
    }
    platform.setDelayMs(undefined);

    assert.equal(
      counterValue(cfg.value.boot.metrics, "fw_usage_checks_total", {
        meter: SHIPMENTS_DISPATCHED.code,
        outcome: CheckOutcome.UNAVAILABLE,
      }),
      3,
    );
  });

  it("allows every check under log driver and rejects invalid WhenUnavailable", async () => {
    const app = App.declare({
      name: "orders",
      fs: emptyFs(),
      env: envOf({ APP_ENV: "local", METERING_DRIVER: "log" }),
      logger: memoryLogger(),
    });
    const declared = app.module(meteringModule([SHIPMENTS_DISPATCHED]));
    const cfg = await app.configure();
    assert.equal(cfg.ok, true);
    if (!cfg.ok) return;

    const built = buildMeters({ boot: cfg.value.boot, declared, db: untouchedDb });
    assert.equal(built.ok, true);
    if (!built.ok) return;

    const ans = await built.value.check(clientCtx(), SHIPMENTS_DISPATCHED, 10, WhenUnavailable.REFUSE);
    assert.equal(ans.ok, true);
    if (ans.ok) {
      assert.equal(ans.value.kind, "allowed");
    }

    const badWhen = await built.value.check(
      clientCtx(),
      SHIPMENTS_DISPATCHED,
      1,
      "invalid" as WhenUnavailable,
    );
    assert.equal(badWhen.ok, false);
    if (!badWhen.ok) {
      assert.equal(badWhen.error.kind, "invalid-when-unavailable");
    }
  });

  it("enforces Retry-After rounding and CheckCache capacity bound", () => {
    assert.equal(retryAfterSeconds(0), 1);
    assert.equal(retryAfterSeconds(-500), 1);
    assert.equal(retryAfterSeconds(1), 1);
    assert.equal(retryAfterSeconds(1000), 1);
    assert.equal(retryAfterSeconds(1001), 2);
    assert.equal(retryAfterSeconds(59_500), 60);

    const cache = new CheckCache();
    const clock = FakeClock.atIso("2026-12-04T10:00:00Z");
    const now = clock.now();
    for (let i = 0; i < MAX_CACHE_ENTRIES; i++) {
      cache.store(`client-${i}`, SHIPMENTS_DISPATCHED.code, 1, CheckReply.unlimited(), 10_000, now);
    }
    assert.equal(cache.size, MAX_CACHE_ENTRIES);
    // Inserting one more when none are expired clears and keeps size bounded
    cache.store("overflow-client", SHIPMENTS_DISPATCHED.code, 1, CheckReply.unlimited(), 10_000, now);
    assert.equal(cache.size, 1);
  });
});

describe("HttpMeteringPlatform", () => {
  it("calls POST /api/usage/check and parses ALLOWED, EXCEEDED, 4xx, 5xx, 3xx, malformed, and timeout", async () => {
    let nextStatus = 200;
    let nextBody = JSON.stringify({ outcome: "ALLOWED" });
    let nextHeaders: Record<string, string> = { "Content-Type": "application/json" };
    let nextDelayMs = 0;
    let seenAuth: string | undefined;
    let seenBody: unknown;

    const server = http.createServer((req, res) => {
      if (req.method !== "POST" || req.url !== "/api/usage/check") {
        res.writeHead(404);
        res.end();
        return;
      }
      seenAuth = req.headers["authorization"];
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seenBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const respond = (): void => {
          if (res.destroyed) return;
          res.writeHead(nextStatus, nextHeaders);
          res.end(nextBody);
        };
        if (nextDelayMs > 0) {
          setTimeout(respond, nextDelayMs);
        } else {
          respond();
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as AddressInfo;

    try {
      const client = new HttpMeteringPlatform({
        application: "orders",
        baseUrl: `http://127.0.0.1:${addr.port}/`,
        bearerToken: Secret.of("tok-123"),
      });
      assert.equal(client.application(), "orders");
      assert.equal(client.enabled(), true);

      const q = {
        meter: SHIPMENTS_DISPATCHED.code,
        quantity: 3,
        clientCode: "acme",
      };

      // 1. Unlimited ALLOWED
      const r1 = await client.check(q, 2000);
      assert.equal(r1.ok, true);
      if (r1.ok) assert.deepEqual(r1.value, CheckReply.unlimited());
      assert.equal(seenAuth, "Bearer tok-123");
      assert.deepEqual(seenBody, q);

      // 2. Limited ALLOWED
      nextBody = JSON.stringify({
        outcome: "ALLOWED",
        remaining: 42,
        window: "MONTH",
        windowEndsAt: "2027-01-01T00:00:00Z",
      });
      const r2 = await client.check(q, 2000);
      assert.equal(r2.ok, true);
      const jan2027 = parseRfc3339("2027-01-01T00:00:00Z");
      assert.equal(jan2027.ok, true);
      if (r2.ok && jan2027.ok) {
        assert.deepEqual(r2.value, CheckReply.allowed(42, QuotaWindow.MONTH, jan2027.value));
      }

      // 3. EXCEEDED
      nextBody = JSON.stringify({
        outcome: "EXCEEDED",
        quota: 100,
        used: 99,
        window: "DAY",
        windowEndsAt: "2026-12-05T00:00:00Z",
      });
      const r3 = await client.check(q, 2000);
      assert.equal(r3.ok, true);
      const dec5 = parseRfc3339("2026-12-05T00:00:00Z");
      assert.equal(dec5.ok, true);
      if (r3.ok && dec5.ok) {
        assert.deepEqual(r3.value, CheckReply.exceeded(100, 99, QuotaWindow.DAY, dec5.value));
      }

      // 4. 404 METER_NOT_FOUND -> Refused
      nextStatus = 404;
      nextBody = JSON.stringify({ error: "METER_NOT_FOUND", message: "not found" });
      const r4 = await client.check(q, 2000);
      assert.equal(r4.ok, false);
      if (!r4.ok) {
        assert.equal(r4.error.kind, "refused");
        if (r4.error.kind === "refused") {
          assert.equal(r4.error.status, 404);
          assert.equal(r4.error.code, "METER_NOT_FOUND");
        }
      }

      // 5. 500 -> Unavailable
      nextStatus = 500;
      nextBody = JSON.stringify({ error: "INTERNAL" });
      const r5 = await client.check(q, 2000);
      assert.equal(r5.ok, false);
      if (!r5.ok) assert.equal(r5.error.kind, "unavailable");

      // 6. 302 redirect -> Unavailable (redirects refused)
      nextStatus = 302;
      nextHeaders = { Location: "http://127.0.0.1/other" };
      nextBody = "";
      const r6 = await client.check(q, 2000);
      assert.equal(r6.ok, false);
      if (!r6.ok) assert.equal(r6.error.kind, "unavailable");

      // 7. Malformed answer (EXCEEDED missing window) -> Unavailable
      nextStatus = 200;
      nextHeaders = { "Content-Type": "application/json" };
      nextBody = JSON.stringify({ outcome: "EXCEEDED", quota: 10, used: 10 });
      const r7 = await client.check(q, 2000);
      assert.equal(r7.ok, false);
      if (!r7.ok) assert.equal(r7.error.kind, "unavailable");

      // A byte order mark is not JSON, and an answer without an end is not read to the end
      for (const body of ['\ufeff{"outcome":"ALLOWED"}', `${" ".repeat(17 * 1024 * 1024)}{"outcome":"ALLOWED"}`]) {
        nextBody = body;
        const res = await client.check(q, 10_000);
        assert.ok(!res.ok && res.error.kind === "unavailable");
      }

      // 8. Timeout -> Unavailable
      nextStatus = 200;
      nextBody = JSON.stringify({ outcome: "ALLOWED" });
      nextDelayMs = 250;
      const r8 = await client.check(q, 50);
      assert.equal(r8.ok, false);
      if (!r8.ok) assert.equal(r8.error.kind, "unavailable");
      nextDelayMs = 0;

      // 9. Disabled client -> Unavailable
      const disabled = HttpMeteringPlatform.disabled("orders");
      assert.equal(disabled.enabled(), false);
      const r9 = await disabled.check(q, 2000);
      assert.equal(r9.ok, false);
      if (!r9.ok) assert.equal(r9.error.kind, "unavailable");
    } finally {
      server.close();
    }
  });

  it("rejects malformed check replies cleanly in parseCheckReply", () => {
    assert.equal(parseCheckReply("not json").ok, false);
    assert.equal(parseCheckReply(JSON.stringify({ outcome: "WEIRD" })).ok, false);
    assert.equal(
      parseCheckReply(JSON.stringify({ outcome: "ALLOWED", remaining: 5 })).ok,
      false,
    );
    assert.equal(
      parseCheckReply(
        JSON.stringify({
          outcome: "ALLOWED",
          remaining: 5,
          window: "WEEK",
          windowEndsAt: "2026-12-05T00:00:00Z",
        }),
      ).ok,
      false,
    );
    assert.equal(
      parseCheckReply(
        JSON.stringify({
          outcome: "ALLOWED",
          remaining: 5,
          window: "DAY",
          windowEndsAt: "not-a-timestamp",
        }),
      ).ok,
      false,
    );
  });
});

describe("Refusal code extraction", () => {
  it("extracts bounded uppercase codes behind up to 3 processor markers", () => {
    const long64 = "A".repeat(64);
    const long65 = "A".repeat(65);
    const cases: readonly [string, string][] = [
      ["[blocking] METER_NOT_FOUND: no meter orders:fulfilment:shipment:dispatched", "METER_NOT_FOUND"],
      ["[blocking] CLIENT_FORBIDDEN: the application does not serve the client", "CLIENT_FORBIDDEN"],
      ["[skipped by operator] INVALID_ITEM: quantity", "INVALID_ITEM"],
      ["[skipped by operator] [skipped before upgrade] METER_NOT_OWNED: x", "METER_NOT_OWNED"],
      ["[blocking] PAYLOAD_TOO_LARGE: the item (9 bytes as sent) is larger", "PAYLOAD_TOO_LARGE"],
      ["[blocking] SKIPPED: the platform did not store this item", "SKIPPED"],
      ["METER_NOT_FOUND: without a marker", "METER_NOT_FOUND"],
      ["[blocking] marshal: json: unsupported value", UNKNOWN_CODE],
      ["[blocking] ", UNKNOWN_CODE],
      ["", UNKNOWN_CODE],
      ["[blocking] METER_NOT_FOUND without a colon", UNKNOWN_CODE],
      ["[blocking] Meter_Not_Found: mixed case", UNKNOWN_CODE],
      [`[blocking] ${long64}: ok`, long64],
      [`[blocking] ${long65}: too long`, UNKNOWN_CODE],
    ];
    for (const [msg, want] of cases) {
      assert.equal(extractRefusalCode(msg), want, `message=${JSON.stringify(msg)}`);
    }
  });
});
