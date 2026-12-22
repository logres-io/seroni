import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  App,
  ApplicationCode,
  ClientId,
  CorrelationId,
  HealthRegistry,
  MemoryMetrics,
  PLATFORM_CLIENT_ID,
  PrincipalId,
  createContext,
  err,
  memoryFileSystem,
  memoryLogger,
  ok,
  permission,
  type Context,
  type EnvironmentPort,
  type FileSystemPort,
} from "@seroni/core";
import { FakeClock } from "@seroni/testing";
import {
  ClauseOp,
  EvalReason,
  FlagErrorCode,
  Flags,
  FlagsAdminService,
  Governance,
  Lifecycle,
  MemoryFlagStore,
  TRACING_CAPTURE_FLAG,
  TRACING_CAPTURE_KEY,
  ValueType,
  adminManageClientPermission,
  adminManagePermission,
  adminSectionMetadata,
  adminViewPermission,
  buildFlags,
  createFakeFlags,
  createFlagsModule,
  defineBoolFlag,
  defineEnumFlag,
  evalContextFromContext,
  flagUnavailableError,
  memoryFlagsDriver,
  summarizeFlags,
  withAttr,
  withRoles,
  withTier,
  type Snapshot,
  type SnapshotSource,
} from "../src/index.ts";

function must<T>(res: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!res.ok) throw new Error(`Expected ok, got err: ${JSON.stringify(res.error)}`);
  return res.value;
}

const flagLocating = must(
  defineBoolFlag("locating.enabled", false, {
    description: "Enable live locating",
    lifecycle: Lifecycle.PERMANENT,
    governance: Governance.OPERATORS_ONLY,
    exposeToClient: true,
  }),
);

const flagPickupPin = must(
  defineBoolFlag("handover.pickup-pin", false, {
    description: "Require pickup PIN",
    lifecycle: Lifecycle.RELEASE,
    governance: Governance.CLIENT_MANAGED,
    exposeToClient: true,
    reviewAfter: "2026-06-01",
  }),
);

const flagSolver = must(
  defineEnumFlag("routing.solver", ["standard", "integral", "vroom"] as const, "standard", {
    description: "Routing solver variant",
    lifecycle: Lifecycle.EXPERIMENT,
    governance: Governance.CLIENT_MANAGED,
    reviewAfter: "2026-01-01",
  }),
);

const APP_CODE = ApplicationCode.of("haullink");
const ACME = ClientId.of("clt_0ACME");
const BETA = ClientId.of("clt_0BETA");
const CORR = CorrelationId.of("corr_1");

function operatorCtx(perms: readonly string[] = ["haullink:admin:flags:manage"]): Context {
  return createContext({
    client: PLATFORM_CLIENT_ID,
    correlation: CORR,
    tier: "ANCHOR",
    principal: {
      id: PrincipalId.of("prn_op1"),
      kind: "user",
      permissions: perms.map(permission),
    },
  });
}

function clientCtx(
  client: ClientId,
  perms: readonly string[] = ["haullink:admin:flags:view", "haullink:admin:flags:manage-client"],
): Context {
  return createContext({
    client,
    correlation: CORR,
    principal: {
      id: PrincipalId.of("prn_client1"),
      kind: "user",
      permissions: perms.map(permission),
    },
  });
}

function emptyFs(): FileSystemPort {
  return {
    exists: async () => false,
    readText: async () => err("not-found"),
    readBytes: async () => err("not-found"),
    listFiles: async () => err("not-found"),
  };
}

function envFrom(entries: Record<string, string>): EnvironmentPort {
  return {
    get: (name) => entries[name],
  };
}

describe("MemoryFlagStore and Flags runtime evaluator", () => {
  it("evaluates typed bool and enum flags, client overrides, kill switch, and tracingCaptureStats", async () => {
    const { flags, store } = must(
      await createFakeFlags([flagLocating, flagSolver, TRACING_CAPTURE_FLAG]),
    );

    const acmeCx = clientCtx(ACME);
    const betaCx = clientCtx(BETA);

    assert.equal(flags.enabled(acmeCx, flagLocating), false);
    assert.equal(flags.variant(acmeCx, flagSolver), "standard");
    assert.deepEqual(flags.tracingCaptureStats(), { clients: 0, all: false });

    store.setBoolForClient(flagLocating, ACME, true, "acme");
    store.setEnum(flagSolver, "vroom");
    store.setBoolForClient(TRACING_CAPTURE_FLAG, ACME, true);
    store.setBoolForClient(TRACING_CAPTURE_FLAG, BETA, false);
    must(await flags.refresh());

    assert.equal(flags.enabled(acmeCx, flagLocating), true);
    assert.equal(flags.enabled(betaCx, flagLocating), false);
    assert.equal(flags.isEnabled("locating.enabled", acmeCx), true);
    assert.equal(flags.isEnabled("unknown.key", acmeCx), false);
    assert.equal(flags.variant(betaCx, flagSolver), "vroom");
    assert.equal(flags.isEnabled(TRACING_CAPTURE_KEY, acmeCx), true);
    assert.equal(flags.isEnabled(TRACING_CAPTURE_KEY, betaCx), false);
    assert.deepEqual(flags.tracingCaptureStats(), { clients: 1, all: false });

    // Alias lookup via EvalContext
    const aliasRes = flags.evalBool({ client: "acme" }, flagLocating);
    assert.equal(aliasRes.value, true);
    assert.equal(aliasRes.reason, EvalReason.CLIENT_OVERRIDE);

    // Master kill switch overrides everything
    store.kill(flagLocating.key, true);
    store.kill(TRACING_CAPTURE_KEY, true);
    must(await flags.refresh());

    const killed = flags.evalBool(evalContextFromContext(acmeCx), flagLocating);
    assert.equal(killed.value, false);
    assert.equal(killed.reason, EvalReason.KILLED);
    assert.deepEqual(flags.tracingCaptureStats(), { clients: 0, all: false });

    // Global default on tracing-capture -> all = true
    store.setBool(TRACING_CAPTURE_FLAG, true);
    must(await flags.refresh());
    assert.deepEqual(flags.tracingCaptureStats(), { clients: 1, all: true });
  });

  it("live watch pushes MemoryFlagStore changes to running Flags loop", async () => {
    const store = new MemoryFlagStore();
    must(await store.syncDefinitions([flagLocating.definition]));
    const flags = must(
      Flags.create([flagLocating], store, {
        manager: store,
        driverName: "memory",
        pollIntervalMs: 60_000,
      }),
    );
    must(await flags.refresh());
    assert.equal(flags.enabled(clientCtx(ACME), flagLocating), false);

    flags.start();
    try {
      store.setBool(flagLocating, true);
      // Wait briefly for microtask watch callback + async refresh
      const deadline = Date.now() + 2000;
      while (!flags.enabled(clientCtx(ACME), flagLocating) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(flags.enabled(clientCtx(ACME), flagLocating), true);
    } finally {
      await flags.stop();
    }
  });

  it("tracks metrics, throttled fallback error logging, staleIfError, and informational health", async () => {
    const clock = new FakeClock(1_760_000_000_000);
    const logger = memoryLogger(clock);
    const metrics = new MemoryMetrics({ logger });

    let shouldFail = false;
    let currentSnap: Snapshot = {
      revision: "1",
      flags: [
        {
          key: flagLocating.key,
          valueType: ValueType.BOOL,
          killed: false,
          defaultValue: true,
        },
        {
          key: flagSolver.key,
          valueType: ValueType.ENUM,
          killed: false,
          defaultValue: "corrupt-variant",
        },
      ],
    };

    const flakySource: SnapshotSource = {
      driverName: "platform",
      async load(sinceRevision) {
        if (shouldFail) {
          return err(flagUnavailableError("platform unreachable"));
        }
        if (sinceRevision === currentSnap.revision) {
          return ok({ changed: false });
        }
        return ok({ changed: true, snapshot: currentSnap });
      },
      async watch() {
        return err({ kind: "unsupported" });
      },
    };

    const flags = must(
      Flags.create([flagLocating, flagSolver, TRACING_CAPTURE_FLAG], flakySource, {
        clock,
        logger,
        metrics,
        staleThresholdMs: 300_000,
        errorLogThrottleMs: 60_000,
      }),
    );
    flags.registerTracingCaptureGauges(metrics);

    const health = new HealthRegistry();
    health.add("flags", "informational", flags.healthCheck);

    // Before first load -> snapshotAge = -1, health DEGRADED (ready stays true)
    assert.equal(flags.snapshotAgeSeconds(), -1);
    const beforeReport = await health.check();
    assert.equal(beforeReport.status, "DEGRADED");
    assert.equal(beforeReport.ready, true);
    assert.equal(beforeReport.checks["flags"]?.status, "DOWN");

    // Successful load -> UP
    must(await flags.refresh());
    assert.equal(flags.snapshotAgeSeconds(), 0);
    const upReport = await health.check();
    assert.equal(upReport.status, "UP");

    // Evaluate valid + corrupt flag twice within throttle window
    const ec = withAttr(withTier(withRoles(evalContextFromContext(clientCtx(ACME)), ["admin"]), "ANCHOR"), "site", "jhb");
    assert.equal(flags.evalBool(ec, flagLocating).value, true);
    const fb1 = flags.evalEnum(ec, flagSolver);
    assert.equal(fb1.value, "standard");
    assert.equal(fb1.reason, EvalReason.FALLBACK_ERROR);
    const fb2 = flags.evalEnum(ec, flagSolver);
    assert.equal(fb2.reason, EvalReason.FALLBACK_ERROR);

    // Only 1 error log within 60s throttle window
    const errLogs1 = logger.records.filter((r) => r.level === "error");
    assert.equal(errLogs1.length, 1);

    // Advance 61s -> second fallback logs again
    clock.advanceMs(61_000);
    assert.equal(flags.evalEnum(ec, flagSolver).reason, EvalReason.FALLBACK_ERROR);
    const errLogs2 = logger.records.filter((r) => r.level === "error");
    assert.equal(errLogs2.length, 2);

    // Refresh failure keeps previous snapshot (staleIfError) and increments refresh error counter
    shouldFail = true;
    const failRes = await flags.refresh();
    assert.equal(failRes.ok, false);
    assert.equal(flags.evalBool(ec, flagLocating).value, true);

    // Advance past 5m stale threshold -> health degrades
    clock.advanceMs(301_000);
    assert.ok(flags.snapshotAgeSeconds() > 300);
    const staleReport = await health.check();
    assert.equal(staleReport.status, "DEGRADED");
    assert.equal(staleReport.checks["flags"]?.status, "DOWN");

    // Verify metrics families
    const snap = metrics.snapshot();
    const evalFam = snap.families.find((f) => f.name === "fw_flags_evaluations_total");
    const evalErrFam = snap.families.find((f) => f.name === "fw_flags_eval_errors_total");
    const refErrFam = snap.families.find((f) => f.name === "fw_flags_refresh_errors_total");
    const ageFam = snap.families.find((f) => f.name === "fw_flags_snapshot_age");
    const capClientsFam = snap.families.find((f) => f.name === "fw_tracing_capture_clients");
    const capAllFam = snap.families.find((f) => f.name === "fw_tracing_capture_all");

    assert.ok(evalFam && evalErrFam && refErrFam && ageFam && capClientsFam && capAllFam);
    const fallbackSeries = evalErrFam.series.find((s) => s.labels["flag"] === flagSolver.key);
    assert.ok(fallbackSeries && fallbackSeries.kind === "counter");
    assert.equal(fallbackSeries.value, 3);

    const refSeries = refErrFam.series.find((s) => s.labels["driver"] === "platform");
    assert.ok(refSeries && refSeries.kind === "counter");
    assert.equal(refSeries.value, 1);

    // Recover
    shouldFail = false;
    currentSnap = { revision: "2", flags: currentSnap.flags };
    must(await flags.refresh());
    assert.equal((await health.check()).status, "UP");
  });
});

describe("createFlagsModule and buildFlags startup invariants", () => {
  it("appends tracing-capture automatically and rejects duplicate or user-declared tracing-capture", async () => {
    // 1. N app flags -> N + 1 definitions
    const app = App.declare({
      name: "demo",
      fs: emptyFs(),
      env: envFrom({ APP_ENV: "test" }),
    });
    const handles = app.module(createFlagsModule([flagLocating, flagSolver], { registerMigrations: true }));
    const cfg = must(await app.configure());
    assert.equal(handles.definitions.length, 3);
    assert.ok(handles.definitions.some((d) => d.key === TRACING_CAPTURE_KEY));
    assert.equal(cfg.boot.migrationSets.some((m) => m.module === "flags"), true);

    const built = must(await buildFlags(cfg.boot, handles, { driver: memoryFlagsDriver() }));
    assert.equal(built.definitions().length, 3);

    // 2. Duplicate app key fails buildFlags with StartupError
    const appDup = App.declare({ name: "demo", fs: emptyFs(), env: envFrom({ APP_ENV: "test" }) });
    const dupHandles = appDup.module(createFlagsModule([flagLocating, flagLocating]));
    const dupCfg = must(await appDup.configure());
    const dupRes = await buildFlags(dupCfg.boot, dupHandles, { driver: memoryFlagsDriver() });
    assert.equal(dupRes.ok, false);
    assert.ok(dupRes.error.problems.some((p) => p.message.includes("duplicate feature flag key")));

    // 3. Declaring tracing-capture in app code fails buildFlags with StartupError
    const appCap = App.declare({ name: "demo", fs: emptyFs(), env: envFrom({ APP_ENV: "test" }) });
    const capHandles = appCap.module(createFlagsModule([TRACING_CAPTURE_FLAG]));
    const capCfg = must(await appCap.configure());
    const capRes = await buildFlags(capCfg.boot, capHandles, { driver: memoryFlagsDriver() });
    assert.equal(capRes.ok, false);
    assert.ok(capRes.error.problems.some((p) => p.key === TRACING_CAPTURE_KEY));

    // 4. Missing driver fails buildFlags with StartupError
    const noDriverRes = await buildFlags(cfg.boot, handles);
    assert.equal(noDriverRes.ok, false);
    assert.ok(noDriverRes.error.problems.some((p) => p.key === "flags.driver"));
  });

  it("honours cold-start policy use-defaults-and-retry vs fail-boot", async () => {
    const failingSource: SnapshotSource = {
      driverName: "failing",
      async load() {
        return err(flagUnavailableError("down"));
      },
    };

    // Default: use-defaults-and-retry succeeds at boot and serves code defaults
    const app1 = App.declare({ name: "demo", fs: emptyFs(), env: envFrom({ APP_ENV: "test" }) });
    const h1 = app1.module(createFlagsModule([flagLocating]));
    const c1 = must(await app1.configure());
    const f1 = must(
      await buildFlags(c1.boot, h1, { driver: { name: "failing", source: failingSource } }),
    );
    assert.equal(f1.enabled(clientCtx(ACME), flagLocating), false);
    assert.equal((await c1.boot.health.check()).status, "DEGRADED");

    // fail-boot aborts startup
    const app2 = App.declare({
      name: "demo",
      fs: emptyFs(),
      env: envFrom({ APP_ENV: "test" }),
    });
    const h2 = app2.module(createFlagsModule([flagLocating]));
    const c2 = must(await app2.configure());
    const f2 = await buildFlags(c2.boot, h2, {
      driver: { name: "failing", source: failingSource },
      bootError: "fail_boot",
    });
    assert.equal(f2.ok, false);
    assert.ok(f2.error.problems.some((p) => p.message.includes("initial refresh failed")));
  });

  it("has no configuration of its own: a key under flags fails start-up", async () => {
    for (const key of ["boot-error", "poll-interval", "stale-threshold"]) {
      const app = App.declare({
        name: "demo",
        fs: memoryFileSystem({ ".env": `FLAGS_${key.toUpperCase().replace(/-/g, "_")}=1\n` }),
        env: envFrom({ APP_ENV: "test" }),
      });
      app.module(createFlagsModule([flagLocating]));
      const cfg = await app.configure();
      assert.ok(!cfg.ok);
      assert.match(cfg.error.problems[0]!.message, new RegExp(`FLAGS_${key.toUpperCase().replace(/-/g, "_")}: not a setting; no setting is declared under FLAGS_`));
    }
  });

  it("refuses an interval that is not positive", async () => {
    const app = App.declare({ name: "demo", fs: emptyFs(), env: envFrom({ APP_ENV: "test" }) });
    const handles = app.module(createFlagsModule([flagLocating]));
    const cfg = must(await app.configure());
    const r = await buildFlags(cfg.boot, handles, { driver: memoryFlagsDriver(), pollIntervalMs: 0, staleThresholdMs: -1 });
    assert.ok(!r.ok);
    assert.deepEqual(
      r.error.problems.map((p) => p.message),
      ["flags: poll interval must be positive", "flags: stale threshold must be positive"],
    );
  });
});

describe("FlagsAdminService governance, permissions, and summary helpers", () => {
  it("enforces two-tier governance, client confinement, operator locks, simulate, orphans, and summary", async () => {
    assert.equal(adminViewPermission(APP_CODE), "haullink:admin:flags:view");
    assert.equal(adminManageClientPermission(APP_CODE), "haullink:admin:flags:manage-client");
    assert.equal(adminManagePermission(APP_CODE), "haullink:admin:flags:manage");

    const meta = adminSectionMetadata(APP_CODE);
    assert.equal(meta.id, "flags");
    assert.equal(meta.path, "/admin/flags");
    assert.deepEqual(meta.operatorsOnlyPermissions, ["haullink:admin:flags:manage"]);

    const metaOps = adminSectionMetadata(APP_CODE, { operatorsOnly: true });
    assert.equal(metaOps.operatorsOnlyPermissions.length, 3);

    const clock = new FakeClock(1_760_000_000_000);
    const { flags, store } = must(
      await createFakeFlags([flagLocating, flagPickupPin, flagSolver], { clock }),
    );
    const admin = new FlagsAdminService(flags, { application: APP_CODE });

    const op = operatorCtx();
    const acme = clientCtx(ACME);
    const beta = clientCtx(BETA);

    // The tier makes an operator, not the platform client
    assert.equal(evalContextFromContext(op).tier, "ANCHOR");
    const { tier: _tier, ...untiered } = op;
    assert.equal((await admin.update(untiered, flagPickupPin.key, { killed: true })).ok, false);

    // Operator sets global rule + overrides for both ACME and BETA
    must(
      await admin.update(op, flagPickupPin.key, {
        setRules: true,
        rules: [
          {
            id: "anchor-rule",
            clauses: [{ attribute: "tier", op: ClauseOp.EQ, values: ["ANCHOR"] }],
            value: true,
          },
        ],
      }),
    );
    must(
      await admin.setClientOverride(op, flagPickupPin.key, BETA, {
        value: true,
        setValue: true,
      }),
    );

    // Non-operator list sees only CLIENT_MANAGED flags, no global rules, and no other client's overrides
    const acmeList = must(await admin.list(acme));
    assert.deepEqual(
      acmeList.map((i) => i.key),
      [flagPickupPin.key, flagSolver.key],
    );
    const acmePin = acmeList.find((i) => i.key === flagPickupPin.key)!;
    assert.equal(acmePin.rules, undefined);
    assert.deepEqual(acmePin.clientOverrides, []);

    // Non-operator get on OPERATORS_ONLY returns 404 FLAG_NOT_FOUND
    const hiddenRes = await admin.get(acme, flagLocating.key);
    assert.equal(hiddenRes.ok, false);
    assert.equal(hiddenRes.error.httpStatus, 404);
    assert.equal(hiddenRes.error.code, FlagErrorCode.NOT_FOUND);

    // Non-operator cannot update global flag or simulate
    const updDenied = await admin.update(acme, flagPickupPin.key, { killed: true });
    assert.equal(updDenied.ok, false);
    assert.equal(updDenied.error.code, FlagErrorCode.OPERATORS_ONLY);

    const simDenied = admin.simulate(acme, flagPickupPin.key, { client: ACME });
    assert.equal(simDenied.ok, false);
    assert.equal(simDenied.error.code, FlagErrorCode.OPERATORS_ONLY);

    // Non-operator can set own client override on CLIENT_MANAGED flag
    const acmeSet = must(
      await admin.setClientOverride(acme, flagPickupPin.key, ACME, {
        value: true,
        setValue: true,
      }),
    );
    assert.equal(acmeSet.clientOverrides.length, 1);
    assert.equal(acmeSet.clientOverrides[0]?.value, true);
    assert.equal(flags.enabled(acme, flagPickupPin), true);

    // Non-operator cannot edit another client's override -> 403 CLIENT_FORBIDDEN
    const otherRes = await admin.setClientOverride(acme, flagPickupPin.key, BETA, {
      value: false,
      setValue: true,
    });
    assert.equal(otherRes.ok, false);
    assert.equal(otherRes.error.code, FlagErrorCode.CLIENT_FORBIDDEN);

    // Non-operator cannot edit OPERATORS_ONLY flag -> 403 FLAG_OPERATORS_ONLY
    const opsOnlyRes = await admin.setClientOverride(acme, flagLocating.key, ACME, {
      value: true,
      setValue: true,
    });
    assert.equal(opsOnlyRes.ok, false);
    assert.equal(opsOnlyRes.error.code, FlagErrorCode.OPERATORS_ONLY);

    // Non-operator cannot set locked -> 403 FLAG_OPERATORS_ONLY
    const lockAttempt = await admin.setClientOverride(acme, flagPickupPin.key, ACME, {
      locked: true,
    });
    assert.equal(lockAttempt.ok, false);
    assert.equal(lockAttempt.error.code, FlagErrorCode.OPERATORS_ONLY);

    // Operator locks ACME's override -> ACME can no longer modify or delete (403 FLAG_LOCKED)
    must(await admin.setClientOverride(op, flagPickupPin.key, ACME, { locked: true }));
    const lockedEdit = await admin.setClientOverride(acme, flagPickupPin.key, ACME, {
      value: false,
      setValue: true,
    });
    assert.equal(lockedEdit.ok, false);
    assert.equal(lockedEdit.error.code, FlagErrorCode.LOCKED);

    const lockedDel = await admin.deleteClientOverride(acme, flagPickupPin.key, ACME);
    assert.equal(lockedDel.ok, false);
    assert.equal(lockedDel.error.code, FlagErrorCode.LOCKED);

    // Operator simulates evaluation
    const sim = must(admin.simulate(op, flagPickupPin.key, { client: ACME }));
    assert.equal(sim.value, true);
    assert.equal(sim.reason, EvalReason.CLIENT_OVERRIDE);

    // Re-sync without flagSolver -> flagSolver becomes orphaned
    must(await store.syncDefinitions([flagLocating.definition, flagPickupPin.definition]));
    must(await admin.update(op, flagLocating.key, { killed: true }));

    // Summary helper
    const summary = must(await admin.summary(op, "2026-03-01"));
    assert.equal(summary.total, 3);
    assert.equal(summary.inCode, 2);
    assert.equal(summary.orphaned, 1);
    assert.deepEqual(summary.orphanedKeys, [flagSolver.key]);
    assert.equal(summary.killed, 1);
    assert.deepEqual(summary.killedKeys, [flagLocating.key]);
    assert.equal(summary.totalClientOverrides, 2);
    assert.equal(summary.lockedClientOverrides, 1);
    assert.deepEqual(summary.pastReviewDateKeys, [flagSolver.key]);

    // Pure summarizeFlags matches
    const allFlags = must(await store.listFlags());
    assert.deepEqual(summarizeFlags(allFlags, "2026-03-01"), summary);

    // Operator deletes orphaned flag; cannot delete in-code flag
    const delInCode = await admin.deleteOrphan(op, flagLocating.key);
    assert.equal(delInCode.ok, false);
    assert.equal(delInCode.error.code, FlagErrorCode.VALIDATION);

    must(await admin.deleteOrphan(op, flagSolver.key));
    assert.equal((await store.getFlag(flagSolver.key)).ok, false);
  });
});
