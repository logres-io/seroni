import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, describe, it } from "node:test";
import {
  ClientId,
  PrincipalId,
  createContext,
  instantFromMillis,
  instantToMillis,
  ok,
  permission,
} from "@seroni/core";
import {
  TestClient,
  compileApp,
  json,
  route,
  type ContextResolver,
} from "@seroni/http";
import { DispatchResults, Receivers } from "@seroni/logres";
import { serveClientLifecycle } from "@seroni/logres/client-lifecycle";
import { MemoryObjectStore, ObjectStores, memoryStore } from "@seroni/objectstore";
import {
  ProtectedField,
  ProtectedValue,
  createProtector,
  memoryKeyStore,
  memoryProtectLock,
} from "@seroni/protect";
import { acquireTestPostgres, type IsolatedDatabase } from "@seroni/testing";
import {
  ANNOUNCEMENT_TYPE,
  CODE_CLOSED,
  CODE_NOT_READY,
  CODE_NOT_SERVED,
  CODE_SUSPENDED,
  ClientLifecycleTestPlatform,
  ClientRegistry,
  ClientStates,
  ENDPOINT_NAME,
  FAILURE_CLAIM_REFUSED,
  FAILURE_DATE_TOO_NEAR,
  FAILURE_EXPORT_NOT_DONE,
  FAILURE_GONE_WITHOUT_OFFBOARDING,
  HookOutcomes,
  adminRoutes,
  clientGateMiddleware,
  exportRoutes,
  forClient,
  gateContextResolver,
  isRouteOpenToHeldClients,
  managePermission,
  viewPermission,
  withOperatorTier,
} from "../src/index.ts";
import { bootApp, freshDatabase, operatorContext, userContext, type Process } from "./rig.ts";

// The suite builds the module from `../src`; `@seroni/logres/client-lifecycle` is compiled against the package's `dist`, whose
// class with `#private` fields is a different type to the checker. The same code runs; the cast only bridges the two.
const distRegistry = (reg: unknown): Parameters<typeof serveClientLifecycle>[1] => reg as Parameters<typeof serveClientLifecycle>[1];

function signDispatch(
  secret: string,
  timestampSec: number,
  rawBody: string,
): { readonly headers: Record<string, string>; readonly bodyBytes: Uint8Array } {
  const sig = createHmac("sha256", secret)
    .update(`${timestampSec}${rawBody}`)
    .digest("hex");
  return {
    headers: {
      "X-FlowCatalyst-Signature": sig,
      "X-FlowCatalyst-Timestamp": String(timestampSec),
    },
    bodyBytes: new TextEncoder().encode(rawBody),
  };
}

describe("client-lifecycle live PostgreSQL 18 integration", () => {
  let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
  const dbs: IsolatedDatabase[] = [];

  before(async () => {
    pg = await acquireTestPostgres();
  });

  after(async () => {
    for (const isolated of dbs) {
      await isolated.drop();
    }
    pg.release();
  });

  async function freshDb(): Promise<IsolatedDatabase> {
    const isolated = await freshDatabase(pg.baseUrl);
    dbs.push(isolated);
    return isolated;
  }

  it("reports all startup validation problems together", async () => {
    const isolated = await freshDb();
    const { boot, declared } = await bootApp(isolated.db, {
      env: {
        APP_ENV: "production",
        CLIENT_LIFECYCLE_MIN_WAIT: "0s",
        CLIENT_LIFECYCLE_BACKUP_RETENTION: "744h",
        CLIENT_LIFECYCLE_TRANSITION_ATTEMPTS: "0",
        CLIENT_LIFECYCLE_CACHE_TTL: "10m",
      },
    });
    const stores = ObjectStores.single("docs", new MemoryObjectStore("docs"));

    const bad = await ClientRegistry.builder()
      .declared(declared)
      .basePath("not-a-leading-slash/")
      .objectStores(stores)
      .exportStore(stores, "missing-store")
      .purgePrefix("docs", (c) => `clients/${c}`) // missing trailing '/'
      .purgePrefix("docs", () => "clients/static/") // missing client segment
      .staticClients([ClientId.of("acme")])
      .platformEnabled(true)
      .build(boot);

    assert.ok(!bad.ok);
    const msgs = bad.error.problems.map((p) => `${p.key ?? ""}: ${p.message}`).join("\n");
    assert.match(msgs, /base path/);
    assert.match(msgs, /database/);
    assert.match(msgs, /needs the use-case runner/);
    assert.match(msgs, /built without the long-run module/);
    assert.match(msgs, /min-wait/);
    assert.match(msgs, /backup-retention/);
    assert.match(msgs, /transition-attempts/);
    assert.match(msgs, /cache-ttl/);
    assert.match(msgs, /static_clients/);
    assert.match(msgs, /missing-store/);
    assert.match(msgs, /must end with '\/'/);
    assert.match(msgs, /whole segment/);

    // Hook registration validations
    const okBoot = await bootApp(isolated.db);
    const built = await okBoot.registry().build(okBoot.boot);
    assert.ok(built.ok);
    const reg = built.value;

    const badName = reg.onOnboard("Bad_Name", () => HookOutcomes.done(0));
    assert.ok(!badName.ok);
    const noExportStore = reg.onExport("orders", () => HookOutcomes.done(0));
    assert.ok(!noExportStore.ok);
    const first = reg.onOnboard("seed", () => HookOutcomes.done(0));
    assert.ok(first.ok);
    const dup = reg.onOnboard("seed", () => HookOutcomes.done(0));
    assert.ok(!dup.ok);
    reg.seal();
    const afterSeal = reg.onOnboard("late", () => HookOutcomes.done(0));
    assert.ok(!afterSeal.ok);
  });

  it("drives a client from arrival through suspend, resume, offboard, export, wait, purge, proof, and report", async () => {
    const isolated = await freshDb();
    const process = await bootApp(isolated.db);
    const { boot, clock } = process;

    // Create application table & sample framework tables to verify deletion & isolation
    const ddl = await isolated.db._client.execSimple(`
      CREATE TABLE app_orders (
        id TEXT PRIMARY KEY,
        client_id VARCHAR(100) NOT NULL,
        customer_email TEXT NOT NULL,
        is_invoice BOOLEAN NOT NULL DEFAULT FALSE
      );
      CREATE TABLE fw_client_settings (
        client_id VARCHAR(100) NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL
      );
      CREATE TABLE fw_idempotency_keys (
        client_id VARCHAR(100) NOT NULL,
        key TEXT NOT NULL
      );
    `);
    assert.ok(ddl.ok);

    // Build ObjectStores with memory store + Protector with memory key store
    const storesRes = await ObjectStores.builder()
      .store("files", memoryStore())
      .build(boot);
    assert.ok(storesRes.ok);
    const stores = storesRes.value;
    const filesStore = stores.get("files")!;

    const emailField = ProtectedField.of("order.customer-email");
    const protectorRes = createProtector({
      keyStore: memoryKeyStore(),
      fields: [emailField],
      lock: memoryProtectLock(),
      isMemoryLock: true,
      appEnv: "test",
      clock,
    });
    assert.ok(protectorRes.ok);
    const protector = protectorRes.value;

    const regRes = await process
      .registry()
      .exportStore(stores, "files")
      .purgePrefix("files", (c) => `clients/${c}/docs/`)
      .withProtector(protector)
      .exportPermission(permission("orders:client:export"))
      .build(boot);
    assert.ok(regRes.ok);
    const reg = regRes.value;

    const hookOrder: string[] = [];
    const revealedInBeforeErase: string[] = [];

    // Multi-step onboarding hook with checkpoint
    assert.ok(
      reg.onOnboard<{ step: number }>("seed-defaults", async (s) => {
        hookOrder.push(`onboard:${String(s.ctx.client)}:${s.first ? 1 : 2}`);
        if (s.first) {
          return s.continue({ step: 2 });
        }
        assert.equal(s.checkpoint?.step, 2);
        return s.done(1);
      }).ok,
    );
    assert.ok(
      reg.onSuspend("pause-work", async () => {
        hookOrder.push("suspend");
        return HookOutcomes.done(1);
      }).ok,
    );
    assert.ok(
      reg.onResume("resume-work", async () => {
        hookOrder.push("resume");
        return HookOutcomes.done(1);
      }).ok,
    );
    assert.ok(
      reg.onExport("orders", async (s) => {
        hookOrder.push("export");
        const w = await s.write("orders.json", "application/json", JSON.stringify([{ id: "o1" }]));
        assert.ok(w.ok);
        return s.done(1);
      }).ok,
    );
    assert.ok(
      reg.beforeErase("notify-third-party", async (s) => {
        hookOrder.push("before-erase");
        const rows = await s.tx.query(
          "SELECT customer_email FROM app_orders WHERE client_id = $1",
          [s.ctx.client],
        );
        assert.ok(rows.ok);
        for (const r of rows.value.rows) {
          const opened = await protector.open(s.ctx, emailField, String(r["customer_email"]));
          assert.ok(opened.ok);
          assert.equal(opened.value.kind, "opened");
          revealedInBeforeErase.push(opened.value.value.reveal());
        }
        return s.done(rows.value.rows.length);
      }).ok,
    );
    // Register two purge hooks to verify REVERSE registration order!
    assert.ok(
      reg.onPurge("base-records", async (s) => {
        hookOrder.push("purge:base-records");
        const del = await s.tx.execute(
          "DELETE FROM app_orders WHERE client_id = $1 AND NOT is_invoice",
          [s.ctx.client],
        );
        assert.ok(del.ok);
        const keptRows = await s.tx.query(
          "SELECT count(*) AS cnt FROM app_orders WHERE client_id = $1 AND is_invoice",
          [s.ctx.client],
        );
        assert.ok(keptRows.ok);
        const keptCount = Number(keptRows.value.rows[0]?.["cnt"] ?? 0);
        const retainUntil = instantFromMillis(
          instantToMillis(clock.now()) + 7 * 365 * 24 * 3600 * 1000,
        );
        return s.done(del.value, {
          kept: { count: keptCount, basis: "invoices-7y", until: retainUntil },
          remaining: keptCount,
        });
      }).ok,
    );
    assert.ok(
      reg.onPurge("child-records", async (s) => {
        hookOrder.push("purge:child-records");
        return s.done(0);
      }).ok,
    );

    const platformRes = ClientLifecycleTestPlatform.create({
      registry: reg,
      db: isolated.db,
      clock,
      application: "orders",
    });
    assert.ok(platformRes.ok);
    const platform = platformRes.value;

    const c1 = ClientId.of("c1");
    const c10 = ClientId.of("c10"); // prefix-collision canary!

    // Before initial fill, critical health check is DOWN
    const hBefore = await boot.health.check();
    assert.equal(hBefore.checks["client-lifecycle"]?.status, "DOWN");

    // Serve c1 and c10
    platform.serve(c1);
    platform.serve(c10);
    const annRes = await platform.announce();
    assert.ok(annRes.ok);

    // During ONBOARDING, HTTP gate returns 503 CLIENT_NOT_READY with Retry-After: 5
    const checkOnboarding = await reg.check(userContext(c1), false);
    assert.ok(!checkOnboarding.ok);
    assert.equal(checkOnboarding.error.status, 503);
    assert.equal(checkOnboarding.error.code, CODE_NOT_READY);
    assert.equal(checkOnboarding.error.retryAfterSeconds, 5);

    // Run onboarding steps to completion
    const run1 = await platform.run();
    assert.ok(run1.ok);
    for (const c of ["c1", "c10"]) assert.deepEqual(hookOrder.filter((h) => h.startsWith(`onboard:${c}:`)), [`onboard:${c}:1`, `onboard:${c}:2`]);

    const st1 = await reg.state(c1);
    assert.ok(st1.ok);
    assert.equal(st1.value?.state, ClientStates.ACTIVE);
    assert.ok(st1.value?.onboardedAt !== undefined);

    // Reconcile marks registry filled -> critical health check UP
    const recRes = await reg.reconcile();
    assert.ok(recRes.ok);
    const hAfter = await boot.health.check();
    assert.equal(hAfter.checks["client-lifecycle"]?.status, "UP");

    // Seed protected data, framework rows, and object-store files for c1 and c10
    const sealedC1 = await protector.seal(
      userContext(c1),
      emailField,
      ProtectedValue.of("alice@c1.example"),
    );
    assert.ok(sealedC1.ok);
    const sealedC10 = await protector.seal(
      userContext(c10),
      emailField,
      ProtectedValue.of("bob@c10.example"),
    );
    assert.ok(sealedC10.ok);

    await isolated.db.execute(
      "INSERT INTO app_orders (id, client_id, customer_email, is_invoice) VALUES ($1, $2, $3, $4)",
      ["ord_1", c1, sealedC1.value, false],
    );
    await isolated.db.execute(
      "INSERT INTO app_orders (id, client_id, customer_email, is_invoice) VALUES ($1, $2, $3, $4)",
      ["inv_1", c1, sealedC1.value, true],
    );
    await isolated.db.execute(
      "INSERT INTO app_orders (id, client_id, customer_email, is_invoice) VALUES ($1, $2, $3, $4)",
      ["ord_10", c10, sealedC10.value, false],
    );
    await isolated.db.execute(
      "INSERT INTO fw_client_settings (client_id, key, value) VALUES ($1, 'tz', 'UTC'), ($2, 'tz', 'UTC')",
      [c1, c10],
    );
    await isolated.db.execute(
      "INSERT INTO fw_idempotency_keys (client_id, key) VALUES ($1, 'k1'), ($2, 'k10')",
      [c1, c10],
    );
    await filesStore.putObject("clients/c1/docs/a.txt", new TextEncoder().encode("c1-doc"), "text/plain");
    await filesStore.putObject("clients/c10/docs/a.txt", new TextEncoder().encode("c10-doc"), "text/plain");

    // Suspend c1 -> check gates -> resume c1
    platform.suspend(c1);
    assert.ok((await platform.run()).ok);
    const stSusp = await reg.state(c1);
    assert.ok(stSusp.ok && stSusp.value?.state === ClientStates.SUSPENDED);

    const checkSuspUser = await reg.check(userContext(c1), false);
    assert.ok(!checkSuspUser.ok && checkSuspUser.error.code === CODE_SUSPENDED);
    assert.ok((await reg.check(operatorContext(c1), false)).ok);
    assert.ok((await reg.check(userContext(c1), true)).ok);

    const activeWhileSusp = await reg.active();
    assert.ok(activeWhileSusp.ok);
    assert.deepEqual(activeWhileSusp.value, [c10]);

    const onlyAct = await reg.onlyActive([c1, c10]);
    assert.ok(onlyAct.ok);
    assert.deepEqual(onlyAct.value, [c10]);

    const eachRes = await reg.each(userContext(ClientId.PLATFORM), async (cx) => ok(cx.client));
    assert.ok(eachRes.ok);
    assert.equal(eachRes.value.length, 1);
    assert.equal(eachRes.value[0]?.client, c10);

    platform.serve(c1);
    assert.ok((await platform.run()).ok);
    const stResumed = await reg.state(c1);
    assert.ok(stResumed.ok && stResumed.value?.state === ClientStates.ACTIVE);

    // Offboard c1 with offboardDate = now + 45 days (so purgeAt = now + 42d >= minWait 30d)
    const offboardDate = instantFromMillis(
      instantToMillis(clock.now()) + 45 * 24 * 3600 * 1000,
    );
    const offId = platform.offboard(c1, offboardDate);
    assert.ok((await platform.run()).ok);

    const stOff = await reg.state(c1);
    assert.ok(stOff.ok && stOff.value?.state === ClientStates.OFFBOARDING);
    assert.equal(stOff.value?.offboardingId, offId);
    assert.ok(stOff.value?.exportedAt !== undefined);
    assert.ok(stOff.value?.exportRunId !== undefined);

    // Verify export view & manifest
    const expView = await reg.latestExport(userContext(c1));
    assert.ok(expView.ok && expView.value !== undefined);
    assert.equal(expView.value.run.state, "SUCCEEDED");
    assert.equal(expView.value.files.length, 1);
    assert.equal(expView.value.files[0]?.name, "orders.json");

    // Advance clock past purge_at (42 days + 1s) and deliver durable timer
    await process.advance(42 * 24 * 3600 * 1000 + 1_000);
    assert.ok((await platform.run()).ok);

    // Verify PURGED state
    const stPurged = await reg.state(c1);
    assert.ok(stPurged.ok && stPurged.value?.state === ClientStates.PURGED);
    assert.ok(stPurged.value?.keyDestroyedAt !== undefined);
    assert.ok(stPurged.value?.purgedAt !== undefined);

    // Verify BeforeErase ran BEFORE key destruction (decrypted plaintext!), and OnPurge ran in REVERSE order
    assert.equal(revealedInBeforeErase.length, 2);
    assert.equal(revealedInBeforeErase[0], "alice@c1.example");
    const purgeSequence = hookOrder.slice(hookOrder.indexOf("before-erase"));
    assert.deepEqual(purgeSequence, ["before-erase", "purge:child-records", "purge:base-records"]);

    // Verify c1's key is destroyed, while c10's data still opens
    const openC1After = await protector.open(userContext(c1), emailField, sealedC1.value);
    assert.ok(openC1After.ok && openC1After.value.kind === "erased");
    const openC10After = await protector.open(userContext(c10), emailField, sealedC10.value);
    assert.ok(openC10After.ok && openC10After.value.kind === "opened");
    assert.equal(openC10After.value.value.reveal(), "bob@c10.example");

    // Verify rows: c1's non-invoice order gone, invoice kept, c10 untouched; framework tables purged for c1 only
    const c1Orders = await isolated.db.query("SELECT id FROM app_orders WHERE client_id = $1", [c1]);
    assert.ok(c1Orders.ok);
    assert.deepEqual(c1Orders.value.rows.map((r) => r["id"]), ["inv_1"]);

    const c10Orders = await isolated.db.query("SELECT id FROM app_orders WHERE client_id = $1", [c10]);
    assert.ok(c10Orders.ok);
    assert.equal(c10Orders.value.rows.length, 1);

    const c1Settings = await isolated.db.query(
      "SELECT count(*) AS cnt FROM fw_client_settings WHERE client_id = $1",
      [c1],
    );
    assert.ok(c1Settings.ok && Number(c1Settings.value.rows[0]?.["cnt"]) === 0);
    const c10Settings = await isolated.db.query(
      "SELECT count(*) AS cnt FROM fw_client_settings WHERE client_id = $1",
      [c10],
    );
    assert.ok(c10Settings.ok && Number(c10Settings.value.rows[0]?.["cnt"]) === 1);

    // Verify object store: c1's docs & export gone, c10's docs untouched!
    const c1Doc = await filesStore.getObject("clients/c1/docs/a.txt");
    assert.ok(c1Doc.ok && c1Doc.value === undefined);
    const c10Doc = await filesStore.getObject("clients/c10/docs/a.txt");
    assert.ok(c10Doc.ok && c10Doc.value !== undefined);

    // Verify proof row & platform claim + report
    assert.deepEqual(platform.claims(), [offId]);
    assert.equal(platform.reports().length, 1);
    assert.equal(platform.reports()[0]?.offboardingId, offId);

    const proofsRes = await reg.proofs(c1);
    assert.ok(proofsRes.ok);
    assert.equal(proofsRes.value.length, 1);
    const proof = proofsRes.value[0]!;
    assert.ok(proof.id.startsWith("cpg_"));
    assert.equal(proof.offboardingId, offId);
    assert.ok(proof.reportedAt !== undefined);
    const baseHookProof = proof.hooks.find((h) => h.name === "base-records");
    assert.ok(baseHookProof);
    assert.equal(baseHookProof.count, 1);
    assert.equal(baseHookProof.kept, 1);
    assert.equal(baseHookProof.basis, "invoices-7y");

    // Gate for PURGED client refuses even operators and openToHeld routes
    const checkPurgedOp = await reg.check(operatorContext(c1), true);
    assert.ok(!checkPurgedOp.ok && checkPurgedOp.error.code === CODE_CLOSED);
    const admitPurged = await reg.admit(userContext(c1));
    assert.ok(admitPurged.ok && admitPurged.value.kind === "drop");

    // Returning client after PURGED with newer entitledAt onboards fresh
    clock.advanceMs(60_000);
    platform.serve(c1);
    assert.ok((await platform.run()).ok);
    const stReturned = await reg.state(c1);
    assert.ok(stReturned.ok && stReturned.value?.state === ClientStates.ACTIVE);
    // Earlier proof stays forever
    const proofsAfterReturn = await reg.proofs(c1);
    assert.ok(proofsAfterReturn.ok && proofsAfterReturn.value.length === 1);
  });

  it("handles offboarding cancellation, near date confirmation, missing export force purge, and failed transition retry", async () => {
    const isolated = await freshDb();
    const process = await bootApp(isolated.db);
    const { boot, clock } = process;
    const stores = ObjectStores.single("exp", new MemoryObjectStore("exp"));
    const expStore = stores.get("exp")!;

    const regRes = await process
      .registry()
      .exportStore(stores, "exp")
      .build(boot);
    assert.ok(regRes.ok);
    const reg = regRes.value;

    let failExport = false;
    let failOnboard = false;

    assert.ok(
      reg.onOnboard("setup", async (s) => {
        if (failOnboard) {
          return s.fail("SETUP_BROKEN", "setup failed");
        }
        return s.done(1);
      }).ok,
    );
    assert.ok(
      reg.onExport("dump", async (s) => {
        if (failExport) {
          return s.fail("EXPORT_BROKEN", "export failed");
        }
        const w = await s.write("data.txt", "text/plain", "hello");
        assert.ok(w.ok);
        return s.done(1);
      }).ok,
    );

    const platformRes = ClientLifecycleTestPlatform.create({
      registry: reg,
      db: isolated.db,
      clock,
      application: "orders",
    });
    assert.ok(platformRes.ok);
    const platform = platformRes.value;

    const opCtx = operatorContext(ClientId.PLATFORM, ["orders:admin:clients:manage"]);

    // 1) Offboarding cancelled -> returns to ACTIVE and deletes export objects
    const cCancel = ClientId.of("cancel-co");
    platform.serve(cCancel);
    assert.ok((await platform.run()).ok);
    const future45d = instantFromMillis(instantToMillis(clock.now()) + 45 * 24 * 3600 * 1000);
    platform.offboard(cCancel, future45d);
    assert.ok((await platform.run()).ok);
    const state_cCancel = await reg.state(cCancel);
    assert.equal(state_cCancel.ok && state_cCancel.value?.state, ClientStates.OFFBOARDING);

    assert.equal(platform.cancelOffboarding(cCancel), true);
    assert.ok((await platform.run()).ok);
    const stCancelled = await reg.state(cCancel);
    assert.ok(stCancelled.ok && stCancelled.value?.state === ClientStates.ACTIVE);
    assert.equal(stCancelled.value?.offboardingId, undefined);
    // Export files deleted by cleanup job
    const expAfterCancel = await expStore.asLister?.()?.listPage({
      prefix: `clients/${cCancel}/exports/`,
      after: "",
      limit: 100,
    });
    assert.ok(expAfterCancel?.ok && expAfterCancel.value.entries.length === 0);

    // 2) Near offboarding date -> DATE_TOO_NEAR, operator confirms -> purges on confirmed date
    const cNear = ClientId.of("near-co");
    platform.serve(cNear);
    assert.ok((await platform.run()).ok);
    const nearDate = instantFromMillis(instantToMillis(clock.now()) + 10 * 24 * 3600 * 1000); // < 30d min-wait
    platform.offboard(cNear, nearDate);
    assert.ok((await platform.run()).ok);
    const stNear = await reg.state(cNear);
    assert.ok(stNear.ok && stNear.value?.failureCode === FAILURE_DATE_TOO_NEAR);

    // Advancing 10d without confirmation does NOT start purge
    await process.advance(10 * 24 * 3600 * 1000);
    assert.ok((await platform.run()).ok);
    const state_cNear = await reg.state(cNear);
    assert.equal(state_cNear.ok && state_cNear.value?.state, ClientStates.OFFBOARDING);

    // Operator confirms date -> timer runs and purges
    const confRes = await reg.confirmPurgeDate(opCtx, cNear);
    assert.ok(confRes.ok);
    assert.ok((await platform.run()).ok);
    const stNearPurged = await reg.state(cNear);
    assert.ok(stNearPurged.ok && stNearPurged.value?.state === ClientStates.PURGED);
    const nearProofs = await reg.proofs(cNear);
    assert.ok(nearProofs.ok && nearProofs.value[0]?.forcedBy === "op_admin");

    // 3) Missing export -> EXPORT_NOT_DONE -> operator forces purge without export
    const cNoExp = ClientId.of("noexp-co");
    platform.serve(cNoExp);
    assert.ok((await platform.run()).ok);
    failExport = true;
    const future45d2 = instantFromMillis(instantToMillis(clock.now()) + 45 * 24 * 3600 * 1000);
    platform.offboard(cNoExp, future45d2);
    assert.ok((await platform.run()).ok);
    await process.advance(43 * 24 * 3600 * 1000);
    assert.ok((await platform.run()).ok);

    const stNoExp = await reg.state(cNoExp);
    assert.ok(stNoExp.ok && stNoExp.value?.state === ClientStates.OFFBOARDING);
    assert.equal(stNoExp.value?.failureCode, FAILURE_EXPORT_NOT_DONE);

    // Freshness health check reports DOWN because purge is overdue
    const hOverdue = await boot.health.check();
    assert.equal(hOverdue.checks["client-lifecycle-freshness"]?.status, "DOWN");

    failExport = false;
    const forceRes = await reg.purgeWithoutExport(opCtx, cNoExp);
    assert.ok(forceRes.ok);
    assert.ok((await platform.run()).ok);
    const stForced = await reg.state(cNoExp);
    assert.ok(stForced.ok && stForced.value?.state === ClientStates.PURGED);
    const forcedProofs = await reg.proofs(cNoExp);
    assert.ok(forcedProofs.ok && forcedProofs.value[0]?.exportedAt === undefined);
    assert.equal(forcedProofs.value[0]?.forcedBy, "op_admin");

    // 4) Failed onboarding transition -> reconcile retries up to transitionAttempts (5), then waits for operator
    const cFail = ClientId.of("fail-co");
    failOnboard = true;
    platform.serve(cFail);
    for (let i = 0; i < 5; i++) {
      assert.ok((await platform.run()).ok);
      const r = await reg.reconcile();
      assert.ok(r.ok);
    }
    const stStuck = await reg.state(cFail);
    assert.ok(stStuck.ok);
    assert.equal(stStuck.value?.state, ClientStates.ONBOARDING);
    assert.equal(stStuck.value?.failures, 5);
    assert.equal(stStuck.value?.runId, undefined);
    assert.equal(stStuck.value?.failureCode, "SETUP_BROKEN");

    // Fix hook and operator restarts transition -> succeeds to ACTIVE
    failOnboard = false;
    const retryRes = await reg.retryTransition(opCtx, cFail);
    assert.ok(retryRes.ok);
    assert.ok((await platform.run()).ok);
    const stRecovered = await reg.state(cFail);
    assert.ok(stRecovered.ok && stRecovered.value?.state === ClientStates.ACTIVE);
    assert.equal(stRecovered.value?.failures, 0);
  });

  it("handles purge incomplete remainder, deleted-without-offboarding hold, adoptExisting, unknown recheck, and static clients", async () => {
    const isolated = await freshDb();
    const process = await bootApp(isolated.db);
    const { boot, clock } = process;

    const regRes = await process
      .registry()
      .adoptExisting()
      .build(boot);
    assert.ok(regRes.ok);
    const reg = regRes.value;

    let leaveRemainder = true;
    assert.ok(
      reg.onPurge("leaky", async (s) => {
        return s.done(1, { remaining: leaveRemainder ? 3 : 0 });
      }).ok,
    );

    const platformRes = ClientLifecycleTestPlatform.create({
      registry: reg,
      db: isolated.db,
      clock,
      application: "orders",
    });
    assert.ok(platformRes.ok);
    const platform = platformRes.value;

    // 1) adoptExisting: first listing writes ACTIVE immediately
    const cAdopt = ClientId.of("adopted");
    platform.serve(cAdopt);
    platform.dropAnnouncements();
    const rec1 = await reg.reconcile();
    assert.ok(rec1.ok);
    assert.equal(rec1.value.differences, 1);
    const stAdopted = await reg.state(cAdopt);
    assert.ok(stAdopted.ok && stAdopted.value?.state === ClientStates.ACTIVE);

    // 2) Delete client on platform without offboarding -> SUSPENDED + GONE_WITHOUT_OFFBOARDING (never purged!)
    platform.delete(cAdopt);
    assert.ok((await platform.run()).ok);
    const stGone = await reg.state(cAdopt);
    assert.ok(stGone.ok);
    assert.equal(stGone.value?.state, ClientStates.SUSPENDED);
    assert.equal(stGone.value?.failureCode, FAILURE_GONE_WITHOUT_OFFBOARDING);

    // 2b) The platform finds it again at the same revision -> served again, by announcement and by reconcile
    for (const announced of [true, false]) {
      platform.delete(cAdopt);
      assert.ok((await platform.run()).ok);
      platform.restore(cAdopt);
      if (!announced) {
        platform.dropAnnouncements();
        assert.ok((await reg.reconcile()).ok);
      }
      assert.ok((await platform.run()).ok);
      const stBack = await reg.state(cAdopt);
      assert.ok(stBack.ok);
      assert.equal(stBack.value?.state, ClientStates.ACTIVE);
      assert.equal(stBack.value?.failureCode, undefined);
    }

    // 3) Unknown client recheck via HTTP gate & dispatch admit
    const cHidden = ClientId.of("hidden");
    platform.serve(cHidden);
    platform.dropAnnouncements();
    const checkHidden = await reg.check(userContext(cHidden), false);
    // Found on platform -> onboarded (no onboard hooks -> immediately ACTIVE, but recheck returns served -> 503 NOT_READY)
    assert.ok(!checkHidden.ok && checkHidden.error.code === CODE_NOT_READY);
    // Now row exists in ACTIVE -> next request succeeds!
    assert.ok((await reg.check(userContext(cHidden), false)).ok);

    // Truly unknown client -> 403 CLIENT_NOT_SERVED on HTTP, Refuse on dispatch
    const cNever = ClientId.of("never-heard");
    const checkNever = await reg.check(userContext(cNever), false);
    assert.ok(!checkNever.ok && checkNever.error.code === CODE_NOT_SERVED);
    clock.advanceMs(61_000); // expire unknown-recheck cooldown
    const admitNever = await reg.admit(userContext(cNever));
    assert.ok(admitNever.ok && admitNever.value.kind === "refuse");

    // 4) Purge hook leaving unaccounted remainder -> fails with PURGE_INCOMPLETE, stays PURGING
    const offDate = instantFromMillis(instantToMillis(clock.now()) + 40 * 24 * 3600 * 1000);
    platform.offboard(cHidden, offDate);
    assert.ok((await platform.run()).ok);
    await process.advance(38 * 24 * 3600 * 1000);
    assert.ok((await platform.run()).ok);
    const recFail = await reg.reconcile();
    assert.ok(recFail.ok);
    const stPurging = await reg.state(cHidden);
    assert.ok(stPurging.ok && stPurging.value?.state === ClientStates.PURGING);
    assert.equal(stPurging.value?.failureCode, "PURGE_INCOMPLETE");

    // Fix hook so retry finishes purge
    leaveRemainder = false;
    assert.ok((await platform.run()).ok);
    const stNowPurged = await reg.state(cHidden);
    assert.ok(stNowPurged.ok && stNowPurged.value?.state === ClientStates.PURGED);

    // 5) Static clients mode on its own isolated DB
    const staticDb = await freshDb();
    const staticBoot = await bootApp(staticDb.db);
    const staticRegRes = await staticBoot
      .registry()
      .staticClients([ClientId.of("solo")])
      .build(staticBoot.boot);
    assert.ok(staticRegRes.ok);
    const staticReg = staticRegRes.value;
    let staticSteps = 0;
    assert.ok(
      staticReg.onOnboard<{ n: number }>("init", async (s) => {
        staticSteps += 1;
        return s.first ? s.continue({ n: 2 }) : s.done(2);
      }).ok,
    );
    const startRes = await staticReg.startStatic();
    assert.ok(startRes.ok);
    assert.equal(staticSteps, 2);
    const soloSt = await staticReg.state(ClientId.of("solo"));
    assert.ok(soloSt.ok && soloSt.value?.state === ClientStates.ACTIVE);
    assert.ok(!staticReg.connectPlatform(platform.source, "orders", "https://orders.test/fc/dispatch/client-lifecycle").ok);
  });

  it("integrates HTTP gate middleware, export routes, admin routes, dispatch receivers, and metrics", async () => {
    const isolated = await freshDb();
    const process = await bootApp(isolated.db);
    const { boot, clock } = process;
    const stores = ObjectStores.single("exports", new MemoryObjectStore("exports"));

    const regRes = await process
      .registry()
      .exportStore(stores, "exports")
      .exportPermission(permission("orders:client:export"))
      .build(boot);
    assert.ok(regRes.ok);
    const reg = regRes.value;

    assert.ok(
      reg.onExport("orders", async (s) => {
        const w = await s.write("summary.csv", "text/csv", "id,total\n1,42\n");
        assert.ok(w.ok);
        return s.done(1);
      }).ok,
    );

    const platformRes = ClientLifecycleTestPlatform.create({
      registry: reg,
      db: isolated.db,
      clock,
      application: "orders",
    });
    assert.ok(platformRes.ok);
    const platform = platformRes.value;

    const acme = ClientId.of("acme");
    platform.serve(acme);
    assert.ok((await platform.run()).ok);

    // Header-driven test ContextResolver
    const rawResolver: ContextResolver = {
      async resolve(req, correlationId) {
        const client = ClientId.of(req.headers.get("x-test-client") ?? "acme");
        const isOp = req.headers.get("x-test-operator") === "true";
        const perms = (req.headers.get("x-test-perms") ?? "")
          .split(",")
          .filter((s) => s.length > 0)
          .map(permission);
        const base = createContext({
          client,
          correlation: correlationId,
          principal: { id: PrincipalId.of(isOp ? "op_1" : "usr_1"), kind: "user", permissions: perms },
        });
        return ok(isOp ? withOperatorTier(base) : base);
      },
    };

    const appRes = compileApp({
      resolver: rawResolver,
      routes: [
        route({
          method: "GET",
          path: "/api/orders",
          auth: { context: true },
          middleware: [clientGateMiddleware(reg)],
          handler: () => json(200, { ok: true }),
        }),
        route({
          method: "GET",
          path: "/api/account",
          auth: { context: true },
          openToHeldClients: true,
          middleware: [clientGateMiddleware(reg)],
          handler: () => json(200, { ok: true }),
        }),
        ...exportRoutes(reg),
        ...adminRoutes(reg, "orders"),
      ],
    });
    assert.ok(appRes.ok);
    const client = new TestClient(appRes.value);

    // Active client allowed on /api/orders
    const rActive = await client.get("/api/orders", { "x-test-client": "acme" });
    assert.equal(rActive.status, 200);

    // Suspend acme -> /api/orders returns 403 CLIENT_SUSPENDED, export routes STILL OPEN!
    platform.suspend(acme);
    assert.ok((await platform.run()).ok);

    const rSusp = await client.get("/api/orders", { "x-test-client": "acme" });
    assert.equal(rSusp.status, 403);
    const suspBody = (await rSusp.json()) as { error: string };
    assert.equal(suspBody.error, CODE_SUSPENDED);

    // a route declared open to held clients lets a suspended client through
    assert.equal((await client.get("/api/account", { "x-test-client": "acme" })).status, 200);
    assert.ok(exportRoutes(reg).every(isRouteOpenToHeldClients));

    // Operator passes gate on /api/orders even when suspended
    const rSuspOp = await client.get("/api/orders", {
      "x-test-client": "acme",
      "x-test-operator": "true",
    });
    assert.equal(rSuspOp.status, 200);

    // Client with export permission can start & download export while SUSPENDED
    const rStartExp = await client.post("/api/client-export", undefined, {
      "x-test-client": "acme",
      "x-test-perms": "orders:client:export",
    });
    assert.equal(rStartExp.status, 202);
    assert.ok((await platform.run()).ok);

    const rGetExp = await client.get("/api/client-export", {
      "x-test-client": "acme",
      "x-test-perms": "orders:client:export",
    });
    assert.equal(rGetExp.status, 200);
    const expJson = (await rGetExp.json()) as { files: { name: string }[] };
    assert.equal(expJson.files[0]?.name, "summary.csv");

    const rFile = await client.get("/api/client-export/files/orders/summary.csv", {
      "x-test-client": "acme",
      "x-test-perms": "orders:client:export",
    });
    // MemoryStore without signer serves bytes directly (contract §21 item 10)
    assert.equal(rFile.status, 200);
    assert.equal(await rFile.text(), "id,total\n1,42\n");
    assert.equal(rFile.headers.get("cache-control"), "private, no-store");
    assert.equal(rFile.headers.get("referrer-policy"), "no-referrer");

    // Admin routes: non-operator gets 403 OPERATORS_ONLY
    const rAdminNonOp = await client.get("/api/admin/clients", {
      "x-test-client": "_platform",
      "x-test-perms": viewPermission("orders"),
    });
    assert.equal(rAdminNonOp.status, 403);
    assert.deepEqual(await rAdminNonOp.json(), { error: "FORBIDDEN", message: "this is for platform operators only" });

    // Admin list & detail for operator
    const rAdminList = await client.get("/api/admin/clients", {
      "x-test-client": "_platform",
      "x-test-operator": "true",
      "x-test-perms": viewPermission("orders"),
    });
    assert.equal(rAdminList.status, 200);
    const listBody = (await rAdminList.json()) as { items: { client: string; state: string }[] };
    assert.equal(listBody.items[0]?.client, "acme");
    assert.equal(listBody.items[0]?.state, ClientStates.SUSPENDED);

    const rAdminDetail = await client.get("/api/admin/clients/acme", {
      "x-test-client": "_platform",
      "x-test-operator": "true",
      "x-test-perms": viewPermission("orders"),
    });
    assert.equal(rAdminDetail.status, 200);

    // Admin purge-without-export rejects wrong confirmation code with 422 CONFIRMATION_MISMATCH
    const rBadConfirm = await client.post(
      "/api/admin/clients/acme/purge-without-export",
      { confirm: "wrong" },
      {
        "x-test-client": "_platform",
        "x-test-operator": "true",
        "x-test-perms": managePermission("orders"),
      },
    );
    assert.equal(rBadConfirm.status, 422);
    assert.equal(((await rBadConfirm.json()) as { error: string }).error, "CONFIRMATION_MISMATCH");
    const op = { "x-test-client": "_platform", "x-test-operator": "true", "x-test-perms": managePermission("orders") };
    const purge = "/api/admin/clients/acme/purge-without-export";
    // the typed operation's reading (Go's PurgeWithoutExportBody, MaxLength(100)) and http contract 7.1:
    // a missing or null confirm, or a null document, is "", which is not the client's code
    const send = (body: string, contentType = "application/json") =>
      client.send({ method: "POST", path: purge, body, headers: { ...op, "Content-Type": contentType } });
    const answer = async (r: Response) => [r.status, (await r.json()) as { error: string; details?: Record<string, string> }] as const;
    for (const body of ["{}", '{"confirm":null}', "null"]) {
      const [status, b] = await answer(await send(body));
      assert.deepEqual([status, b.error], [422, "CONFIRMATION_MISMATCH"], body);
    }
    const codes = (b: { details?: Record<string, string> }) =>
      Object.fromEntries(Object.entries(b.details ?? {}).map(([k, v]) => [k, v.split(":")[0]]));
    for (const [body, key, code] of [
      ['{"confirm":7}', "confirm", "INVALID_JSON"],
      ['{"confirm":"acme","extra":1}', "extra", "INVALID_JSON"],
      ['["acme"]', "body", "INVALID_JSON"],
      ["{", "body", "INVALID_JSON"],
      [JSON.stringify({ confirm: "x".repeat(101) }), "confirm", "TOO_LONG"],
    ] as const) {
      const [status, b] = await answer(await send(body));
      assert.deepEqual([status, b.error, codes(b)], [400, "VALIDATION", { [key]: code }], body);
    }
    assert.equal((await answer(await send(JSON.stringify({ confirm: "x".repeat(100) }))))[0], 422);
    const [plain, plainBody] = await answer(await send('{"confirm":"acme"}', "text/plain"));
    assert.deepEqual([plain, plainBody.error], [415, "UNSUPPORTED_MEDIA_TYPE"]);
    // the date of a near purge asks for the code too
    const date = "/api/admin/clients/acme/confirm-date";
    for (const body of [{}, { confirm: "globex" }]) {
      const [status, b] = await answer(await client.post(date, body, op));
      assert.deepEqual([status, b.error], [422, "CONFIRMATION_MISMATCH"]);
    }
    const [none, noneBody] = await answer(await client.post(date, { confirm: "acme" }, op));
    assert.deepEqual([none, noneBody.error], [409, "NOTHING_TO_CONFIRM"]);
    // the body is checked before the client is looked up, as a typed operation does
    const unknown = await client.post("/api/admin/clients/globex/purge-without-export", { confirm: "globex" }, op);
    // the use case's code, as Go's; a read of the row is the plain NOT_FOUND
    assert.deepEqual(await unknown.json(), { error: "CLIENT_NOT_FOUND", message: "There is no such client." });
    const view = { ...op, "x-test-perms": viewPermission("orders") };
    assert.deepEqual(await (await client.get("/api/admin/clients/globex", view)).json(), { error: "NOT_FOUND", message: "There is no such client." });
    assert.deepEqual(await (await client.get("/api/admin/clients/_platform", view)).json(), { error: "NOT_FOUND", message: "There is no such client." });

    // gateContextResolver seam also gates requests
    const gatedResolver = gateContextResolver(rawResolver, reg);
    // a route open to held clients passes the resolver's gate too
    const heldApp = compileApp({
      resolver: gatedResolver,
      routes: [route({ method: "GET", path: "/api/held", auth: { context: true }, openToHeldClients: true, handler: () => json(200, {}) })],
    });
    assert.ok(heldApp.ok);
    assert.equal((await new TestClient(heldApp.value).get("/api/held", { "x-test-client": "acme" })).status, 200);
    const gatedApp = compileApp({
      resolver: gatedResolver,
      routes: [
        route({
          method: "GET",
          path: "/api/gated",
          auth: { context: true },
          handler: () => json(200, { ok: true }),
        }),
      ],
    });
    assert.ok(gatedApp.ok);
    const gatedClient = new TestClient(gatedApp.value);
    const rGatedSusp = await gatedClient.get("/api/gated", { "x-test-client": "acme" });
    assert.equal(rGatedSusp.status, 403);

    // FlowCatalyst Receivers integration: serveClientLifecycle, which also gates every other handler
    const signingSecret = "test-signing-secret-0123456789";
    const receivers = new Receivers({
      application: "orders",
      subscriptionTargetBaseUrl: "https://orders.test",
      gate: {
        signingSecret,
        clock,
      },
      servicePrincipal: {
        id: PrincipalId.of("svc_orders"),
        kind: "service",
        permissions: [],
      },
      clock,
    });

    const served = serveClientLifecycle({ receivers, source: platform.source }, distRegistry(reg));
    assert.ok(served.ok);
    assert.equal(served.value.subscription.code, "client-lifecycle");

    let appHandlerRan = 0;
    receivers.onDispatch("orders:order:created", () => {
      appHandlerRan += 1;
      return DispatchResults.ack();
    });

    const nowSec = Math.floor(instantToMillis(clock.now()) / 1000);
    // Dispatch for SUSPENDED client -> deferred (ack: false, delaySeconds: 900)
    const suspPayload = JSON.stringify({ orderId: "o1" });
    const signedSusp = signDispatch(signingSecret, nowSec, suspPayload);
    const dispSuspRes = await receivers.handleDispatch(
      new Headers({
        ...signedSusp.headers,
        "X-Dispatch-Job-Id": "job_1",
        "X-Event-Type": "orders:order:created",
        "X-FlowCatalyst-Client": "clt_0000000000001:acme",
      }),
      signedSusp.bodyBytes,
    );
    assert.equal(dispSuspRes.status, 200);
    const dispSuspJson = (await dispSuspRes.json()) as { ack: boolean; delaySeconds: number };
    assert.equal(dispSuspJson.ack, false);
    assert.equal(dispSuspJson.delaySeconds, 900);
    assert.equal(appHandlerRan, 0);

    // Announcement via client-lifecycle named endpoint resumes acme -> app dispatch now runs!
    const pid = platform.serve(acme);
    platform.dropAnnouncements();
    const annPayload = JSON.stringify({ clientId: pid });
    const signedAnn = signDispatch(signingSecret, nowSec, annPayload);
    const dispAnnRes = await receivers.handleDispatch(
      new Headers({
        ...signedAnn.headers,
        "X-Dispatch-Job-Id": "job_ann_1",
        "X-Event-Type": ANNOUNCEMENT_TYPE,
      }),
      signedAnn.bodyBytes,
      ENDPOINT_NAME,
    );
    assert.equal(dispAnnRes.status, 200);
    assert.deepEqual(await dispAnnRes.json(), { ack: true });

    const dispActiveRes = await receivers.handleDispatch(
      new Headers({
        ...signedSusp.headers,
        "X-Dispatch-Job-Id": "job_2",
        "X-Event-Type": "orders:order:created",
        "X-FlowCatalyst-Client": `${pid}:acme`,
      }),
      signedSusp.bodyBytes,
    );
    assert.equal(dispActiveRes.status, 200);
    assert.deepEqual(await dispActiveRes.json(), { ack: true });
    assert.equal(appHandlerRan, 1);

    // Verify all 8 contract metrics are registered with no client label!
    const snap = boot.metrics.snapshot();
    const names = new Set(snap.families.map((f) => f.name));
    for (const metricName of [
      "fw_client_lifecycle_clients",
      "fw_client_lifecycle_transitions_total",
      "fw_client_lifecycle_refused_total",
      "fw_client_lifecycle_reconcile_total",
      "fw_client_lifecycle_reconcile_differences_total",
      "fw_client_lifecycle_stuck",
      "fw_client_lifecycle_purge_overdue",
      "fw_client_lifecycle_platform_age",
    ]) {
      assert.ok(names.has(metricName), `missing metric ${metricName}`);
      const fam = snap.families.find((f) => f.name === metricName)!;
      assert.ok(
        !fam.labelNames.includes("client") && !fam.labelNames.includes("client_id"),
        `metric ${metricName} must not carry a client label`,
      );
    }
  });

  it("handles claim refusal when offboarding is cancelled on platform before claim", async () => {
    const isolated = await freshDb();
    const process = await bootApp(isolated.db);
    const { boot, clock } = process;

    const regRes = await process
      .registry()
      .build(boot);
    assert.ok(regRes.ok);
    const reg = regRes.value;

    const platformRes = ClientLifecycleTestPlatform.create({
      registry: reg,
      db: isolated.db,
      clock,
      application: "orders",
    });
    assert.ok(platformRes.ok);
    const platform = platformRes.value;

    const acme = ClientId.of("claim-race");
    platform.serve(acme);
    assert.ok((await platform.run()).ok);

    const offDate = instantFromMillis(instantToMillis(clock.now()) + 40 * 24 * 3600 * 1000);
    platform.offboard(acme, offDate);
    assert.ok((await platform.run()).ok);

    // Platform cancels offboarding, but announcement is lost
    assert.equal(platform.cancelOffboarding(acme), true);
    platform.dropAnnouncements();

    // Timer fires -> claim is CANCELLED -> purge does NOT start, client returns to ACTIVE!
    await process.advance(38 * 24 * 3600 * 1000);
    assert.ok((await platform.run()).ok);

    const st = await reg.state(acme);
    assert.ok(st.ok);
    assert.equal(st.value?.state, ClientStates.ACTIVE);
    assert.equal(platform.claims().length, 0);
    assert.equal(platform.reports().length, 0);
    // Ensure FAILURE_CLAIM_REFUSED constant exported & unused check
    assert.equal(FAILURE_CLAIM_REFUSED, "CLAIM_REFUSED");
  });

  it("lets two replicas apply the same announcement and start the same purge once", async () => {
    const isolated = await freshDb();
    const a = await bootApp(isolated.db);
    const b = await bootApp(isolated.db);
    const build = async (x: Process) => {
      const r = await x.registry().build(x.boot);
      assert.ok(r.ok);
      return r.value;
    };
    const regA = await build(a);
    const regB = await build(b);
    const platformRes = ClientLifecycleTestPlatform.create({ registry: regA, db: isolated.db, clock: a.clock, application: "orders" });
    assert.ok(platformRes.ok);
    const platform = platformRes.value;
    assert.ok(b.runs.deliverTo("orders", ClientLifecycleTestPlatform.longRunTarget("orders")).ok);
    assert.ok(regB.connectPlatform(platform.source, "orders", "https://orders.test/fc/dispatch/client-lifecycle").ok);

    const acme = ClientId.of("acme");
    platform.serve(acme);
    const both = await Promise.all([regA.reconcile(), regB.reconcile()]);
    assert.ok(both.every((r) => r.ok), JSON.stringify(both));
    const rows = await isolated.db.query("SELECT client_id FROM fw_clients");
    assert.ok(rows.ok);
    assert.equal(rows.value.rows.length, 1);

    platform.dropAnnouncements();
    platform.offboard(acme, instantFromMillis(instantToMillis(a.clock.now()) + 45 * 24 * 3600 * 1000));
    assert.ok((await regA.reconcile()).ok);
    await a.advance(42 * 24 * 3600 * 1000 + 1_000);
    await b.advance(42 * 24 * 3600 * 1000 + 1_000);
    const st = await regA.state(acme);
    assert.ok(st.ok && st.value?.offboardingId !== undefined);
    const job = { kind: "purge", offboardingId: st.value.offboardingId };
    const cx = userContext(acme);
    const races = await Promise.all([regA.deliver(cx, job), regB.deliver(cx, job)]);
    assert.ok(races.every((r) => r.ok), JSON.stringify(races));
    const purgeStarted = await isolated.db.query(
      "SELECT count(*)::int AS n FROM outbox_messages WHERE payload LIKE '%purge-started%'",
    );
    assert.ok(purgeStarted.ok);
    assert.equal(Number(purgeStarted.value.rows[0]?.["n"]), 1);
    const after = await regA.state(acme);
    assert.ok(after.ok && after.value?.state === ClientStates.PURGING, JSON.stringify(after));
  });
});

describe("forClient", () => {
  it("changes the client and nothing else: the operator behind the principal stays", () => {
    const ctx = createContext({
      client: ClientId.of("acme"),
      correlation: "corr-1" as never,
      principal: { id: PrincipalId.of("fwu_1"), kind: "user", permissions: [] },
      actor: { id: "prn_admin", type: "principal" },
      tier: "PARTNER",
    });
    assert.deepEqual(forClient(ctx, ClientId.of("globex")), { ...ctx, client: "globex" });
  });
});
