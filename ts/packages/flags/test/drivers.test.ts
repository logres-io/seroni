import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import {
  ApplicationCode,
  ClientId,
  CorrelationId,
  PLATFORM_CLIENT_ID,
  PrincipalId,
  createContext,
  ok,
  type Context,
  type ServiceError,
} from "@seroni/core";
import { readSchemaHistory, runMigrations, withTransaction, type DbError } from "@seroni/db";
import { ServiceClient, noRetry } from "@seroni/httpclient";
import { createSqlClient } from "@seroni/runtime";
import { OUTBOX_MIGRATION_SET } from "@seroni/usecase";
import {
  FakeClock,
  acquireTestPostgres,
  acquireTestRedis,
  createIsolatedDatabase,
} from "@seroni/testing";
import {
  ClauseOp,
  EvalReason,
  FLAGS_MIGRATION_SET,
  FLAGS_NOTIFY_CHANNEL,
  FlagErrorCode,
  Flags,
  Governance,
  Lifecycle,
  PlatformFlagStore,
  PostgresFlagStore,
  RedisFlagStore,
  ValueType,
  defineBoolFlag,
  defineEnumFlag,
  evalContextFromContext,
  platformFlagsDriver,
  postgresFlagsDriver,
  redisFlagsDriver,
  type FlagState,
  type Snapshot,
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
    reviewAfter: "2027-06-30",
  }),
);

const flagSolver = must(
  defineEnumFlag("routing.solver", ["standard", "integral", "vroom"] as const, "standard", {
    description: "Routing solver",
    lifecycle: Lifecycle.RELEASE,
    governance: Governance.CLIENT_MANAGED,
    exposeToClient: true,
  }),
);

const ACME = ClientId.of("clt_0ACME");
const BETA = ClientId.of("clt_0BETA");
const APP_CODE = ApplicationCode.of("haullink");

function opContext(): Context {
  return createContext({
    client: PLATFORM_CLIENT_ID,
    correlation: CorrelationId.of("corr_drv"),
    principal: {
      id: PrincipalId.of("prn_operator_42"),
      kind: "user",
      permissions: [],
    },
  });
}

let pgHandle: Awaited<ReturnType<typeof acquireTestPostgres>>;
let redisHandle: Awaited<ReturnType<typeof acquireTestRedis>>;

before(async () => {
  [pgHandle, redisHandle] = await Promise.all([acquireTestPostgres(), acquireTestRedis()]);
});

after(() => {
  pgHandle?.release();
  redisHandle?.release();
});

describe("PostgresFlagStore (PostgreSQL 18)", () => {
  it("runs shared V0001 migration, syncs definitions, performs CRUD, caches revisions, and evaluates", async () => {
    const iso = await createIsolatedDatabase(pgHandle.baseUrl, createSqlClient);
    try {
      const mig1 = must(await runMigrations(iso.db, [FLAGS_MIGRATION_SET]));
      assert.equal(mig1.length, 1);
      assert.equal(mig1[0]?.module, "flags");
      assert.equal(mig1[0]?.version, 1);

      // Idempotent re-run
      const mig2 = must(await runMigrations(iso.db, [FLAGS_MIGRATION_SET]));
      assert.equal(mig2.length, 0);

      const history = must(await readSchemaHistory(iso.db, "flags"));
      assert.equal(history.length, 1);

      const clock = new FakeClock(1_760_000_000_000);
      const drv = postgresFlagsDriver(iso.db, { clock });
      const store = drv.source as PostgresFlagStore;

      // Sync definitions
      must(await store.syncDefinitions([flagLocating.definition, flagSolver.definition]));

      const loaded1 = must(await store.load(""));
      assert.equal(loaded1.changed, true);
      assert.equal(loaded1.snapshot.flags.length, 2);
      const rev1 = loaded1.snapshot.revision;

      // Unchanged revision returns changed: false
      const loadedSame = must(await store.load(rev1));
      assert.equal(loadedSame.changed, false);

      // Verify reviewAfter date round-trip
      const gotLoc = must(await store.getFlag(flagLocating.key));
      assert.equal(gotLoc.definition.reviewAfter, "2027-06-30");
      assert.equal(gotLoc.inCode, true);
      assert.equal(gotLoc.version, 1);

      // Update global default, rules, and kill switch
      const op = opContext();
      const updSolver = must(
        await store.updateFlag(op, flagSolver.key, {
          defaultValue: "integral",
          setDefault: true,
          rules: [
            {
              id: "r-anchor",
              clauses: [{ attribute: "tier", op: ClauseOp.EQ, values: ["ANCHOR"] }],
              value: "vroom",
            },
          ],
          setRules: true,
        }),
      );
      assert.equal(updSolver.state.defaultValue, "integral");
      assert.equal(updSolver.state.rules?.length, 1);
      assert.equal(updSolver.version, 2);

      // Reject invalid value on write
      const badVal = await store.updateFlag(op, flagSolver.key, {
        defaultValue: "bogus",
        setDefault: true,
      });
      assert.equal(badVal.ok, false);
      assert.equal(badVal.error.code, FlagErrorCode.VALIDATION);

      // Set client override (including explicit boolean false and subRules)
      const ovRes = must(
        await store.setClientOverride(op, flagLocating.key, ACME, {
          value: true,
          setValue: true,
          locked: true,
          subRules: [
            {
              id: "sub-site",
              clauses: [{ attribute: "attr.site", op: ClauseOp.EQ, values: ["cpt"] }],
              value: false,
            },
          ],
          setSubRules: true,
        }),
      );
      assert.equal(ovRes.state.clientOverrides?.[ACME]?.value, true);
      assert.equal(ovRes.state.clientOverrides?.[ACME]?.locked, true);
      assert.equal(ovRes.state.clientOverrides?.[ACME]?.subRules?.length, 1);

      // Evaluate through Flags runtime backed by PostgresFlagStore
      const flags = must(Flags.create([flagLocating, flagSolver], store, { manager: store }));
      must(await flags.refresh());

      assert.equal(flags.evalBool({ client: ACME, attrs: { site: "jhb" } }, flagLocating).value, true);
      const subHit = flags.evalBool({ client: ACME, attrs: { site: "cpt" } }, flagLocating);
      assert.equal(subHit.value, false);
      assert.equal(subHit.reason, EvalReason.CLIENT_RULE);
      assert.equal(subHit.ruleId, "sub-site");

      assert.equal(flags.evalEnum({ client: BETA, tier: "ANCHOR" }, flagSolver).value, "vroom");
      assert.equal(flags.evalEnum({ client: BETA, tier: "CLIENT" }, flagSolver).value, "integral");

      // Go writes null for the empty clauses of a rollout-only rule
      const nullClauses = `[{"id":"all","clauses":null,"rollout":{"percent":100},"value":true}]`;
      must(
        await iso.db.execute(
          `UPDATE fw_feature_flag_overrides SET sub_rules = $1::text::jsonb WHERE flag_key = $2`,
          [nullClauses, flagLocating.key],
        ),
      );
      must(await store.updateFlag(op, flagLocating.key, { killed: false }));
      must(await flags.refresh());
      assert.equal(flags.evalBool({ client: ACME }, flagLocating).ruleId, "all");

      // Re-syncing preserves runtime overrides and marks removed flag as orphaned
      must(await store.syncDefinitions([flagLocating.definition]));
      const afterSyncLoc = must(await store.getFlag(flagLocating.key));
      assert.equal(afterSyncLoc.state.clientOverrides?.[ACME]?.value, true);

      const afterSyncSolver = must(await store.getFlag(flagSolver.key));
      assert.equal(afterSyncSolver.inCode, false);

      // Delete client override + clear default
      must(await store.deleteClientOverride(op, flagLocating.key, ACME));
      assert.equal((must(await store.getFlag(flagLocating.key))).state.clientOverrides?.[ACME], undefined);

      must(await store.updateFlag(op, flagSolver.key, { clearDefault: true }));
      assert.equal((must(await store.getFlag(flagSolver.key))).state.defaultValue, undefined);

      // Delete orphan works; deleting in-code fails
      assert.equal((await store.deleteOrphan(op, flagLocating.key)).ok, false);
      must(await store.deleteOrphan(op, flagSolver.key));
      assert.equal((await store.getFlag(flagSolver.key)).ok, false);

      // Default watch without listen hook returns unsupported
      const ac = new AbortController();
      const watchRes = await store.watch(() => {}, ac.signal);
      assert.equal(watchRes.ok, false);
      if (!watchRes.ok) assert.equal(watchRes.error.kind, "unsupported");

      // Custom listen hook wires into watch
      let listenedChannel = "";
      let notified = 0;
      const storeWithListen = new PostgresFlagStore(iso.db, {
        listen: async (ch, onNotify) => {
          listenedChannel = ch;
          onNotify("99");
        },
      });
      const w2 = await storeWithListen.watch(() => {
        notified++;
      }, ac.signal);
      assert.equal(w2.ok, true);
      assert.equal(listenedChannel, FLAGS_NOTIFY_CHANNEL);
      assert.equal(notified, 1);
    } finally {
      await iso.drop();
    }
  });

  it("writes an audit row with every change, and never passes a lock set at the same moment", async () => {
    const iso = await createIsolatedDatabase(pgHandle.baseUrl, createSqlClient);
    try {
      must(await runMigrations(iso.db, [FLAGS_MIGRATION_SET, OUTBOX_MIGRATION_SET]));
      const store = postgresFlagsDriver(iso.db, { application: "orders" }).source as PostgresFlagStore;
      const photos = must(defineBoolFlag("orders.photos", false, { governance: "CLIENT_MANAGED" })).definition;
      const archive = must(defineBoolFlag("orders.archive", false, {})).definition;
      must(await store.syncDefinitions([photos, archive]));
      const op = createContext({ client: PLATFORM_CLIENT_ID, correlation: CorrelationId.of("corr_audit"), principal: { id: must(PrincipalId.parse("prn_op")), kind: "user", permissions: [] }, tier: "ANCHOR" });
      const theirs = createContext({ client: ACME, correlation: CorrelationId.of("corr_audit"), principal: { id: must(PrincipalId.parse("prn_acme")), kind: "user", permissions: [] }, tier: "CLIENT" });
      const on = { setValue: true, value: true, asClient: true };

      must(await store.updateFlag(op, "orders.photos", { killed: true, setDefault: true, defaultValue: true }));
      must(await store.updateFlag(op, "orders.photos", { clearDefault: true }));
      must(await store.setClientOverride(theirs, "orders.photos", ACME, on));
      must(await store.setClientOverride(op, "orders.photos", ACME, { locked: true }));
      must(await store.deleteClientOverride(op, "orders.photos", ACME));
      must(await store.syncDefinitions([archive]));
      must(await store.deleteOrphan(op, "orders.photos"));
      const rows = must(
        await iso.db.query(
          `SELECT concat_ws(' ', p->>'entityType', p->>'entityId', p->>'operation', p->>'principalId',
             p->>'applicationCode', coalesce(p->>'clientCode', '-'), coalesce(p->>'operationData', '-')) AS line
             FROM (SELECT id, payload::jsonb AS p FROM outbox_messages WHERE type = 'AUDIT_LOG') x ORDER BY id`,
        ),
      ).rows.map((r) => String(r["line"]));
      const acme = String(ACME);
      assert.deepEqual(rows, [
        'FeatureFlag orders.photos UpdateFeatureFlag prn_op orders - {"killed":true,"defaultOverride":true}',
        'FeatureFlag orders.photos UpdateFeatureFlag prn_op orders - {"defaultOverride":null}',
        `FeatureFlag orders.photos SetFeatureFlagClientOverride prn_acme orders ${acme} {"clientId":"${acme}","value":true}`,
        `FeatureFlag orders.photos SetFeatureFlagClientOverride prn_op orders - {"clientId":"${acme}","locked":true}`,
        `FeatureFlag orders.photos DeleteFeatureFlagClientOverride prn_op orders - {"clientId":"${acme}"}`,
        "FeatureFlag orders.photos DeleteFeatureFlag prn_op orders - -",
      ]);

      // No audit row, no change.
      must(await iso.db.execute("ALTER TABLE outbox_messages RENAME TO hidden"));
      assert.ok(!(await store.updateFlag(op, "orders.archive", { killed: true })).ok);
      assert.equal(must(await store.getFlag("orders.archive")).state.killed, false);
      must(await iso.db.execute("ALTER TABLE hidden RENAME TO outbox_messages"));

      const theirsNot = await store.setClientOverride(theirs, "orders.archive", ACME, on);
      assert.ok(!theirsNot.ok && theirsNot.error.code === "FLAG_OPERATORS_ONLY");
      must(await store.syncDefinitions([photos, archive]));
      must(await store.setClientOverride(theirs, "orders.photos", ACME, on));
      const changes = await withTransaction<Promise<{ ok: boolean; error?: ServiceError }>[], DbError>(
        iso.db,
        async (tx) => {
          must(await tx.query("SELECT 1 FROM fw_feature_flags WHERE flag_key = 'orders.photos' FOR UPDATE"));
          must(await tx.execute("UPDATE fw_feature_flag_overrides SET locked = TRUE WHERE flag_key = 'orders.photos'"));
          const waiting = [
            store.setClientOverride(theirs, "orders.photos", ACME, on),
            store.deleteClientOverride(theirs, "orders.photos", ACME, { asClient: true }),
          ];
          for (;;) {
            const n = must(await iso.db.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'"));
            if (Number(n.rows[0]?.["n"]) === 2) return ok(waiting);
            await new Promise((r) => setTimeout(r, 10));
          }
        },
        (e) => e,
      );
      for (const change of must(changes)) {
        const r = await change;
        assert.ok(!r.ok && r.error?.code === "FLAG_LOCKED", JSON.stringify(r));
      }
    } finally {
      await iso.drop();
    }
  });
});

describe("RedisFlagStore (Redis 7 RESP2 + Pub/Sub)", () => {
  it("validates prefix, performs full CRUD, caches revisions, and delivers live Pub/Sub watch", async () => {
    const client = redisHandle.connect();
    const prefix = `fw:testflags:${Date.now()}:`;
    try {
      // Prefix validation
      assert.equal(RedisFlagStore.create(client, { prefix: "   " }).ok, false);
      assert.equal(RedisFlagStore.create(client).ok, false);
      assert.equal(must(RedisFlagStore.create(client, { application: "orders" })).hashKey, "fw:flags:orders:flags");
      assert.equal(RedisFlagStore.create(client, { prefix: "a".repeat(101) }).ok, false);

      const drv = must(redisFlagsDriver(client, { prefix, subscriberUrl: redisHandle.url }));
      const store = drv.source as RedisFlagStore;
      const op = opContext();

      // Sync + Load + Revision cache
      must(await store.syncDefinitions([flagLocating.definition, flagSolver.definition]));
      const l1 = must(await store.load(""));
      assert.equal(l1.changed, true);
      assert.equal(l1.snapshot.flags.length, 2);
      const lSame = must(await store.load(l1.snapshot.revision));
      assert.equal(lSame.changed, false);

      // CRUD
      must(
        await store.updateFlag(op, flagSolver.key, {
          defaultValue: "vroom",
          setDefault: true,
        }),
      );
      must(
        await store.setClientOverride(op, flagLocating.key, ACME, {
          clientIdentifier: "acme",
          value: true,
          setValue: true,
          locked: true,
        }),
      );

      // Live Pub/Sub watch via Flags.start()
      const flags = must(
        Flags.create([flagLocating, flagSolver], store, {
          manager: store,
          pollIntervalMs: 60_000,
        }),
      );
      must(await flags.refresh());
      assert.equal(flags.evalBool({ client: "acme" }, flagLocating).value, true);
      assert.equal(flags.evalEnum({ client: BETA }, flagSolver).value, "vroom");

      flags.start();
      try {
        // Give subscriber socket a moment to finish SUBSCRIBE handshake
        await new Promise((r) => setTimeout(r, 150));

        // Mutate using a second Redis client (simulating another replica)
        const writerClient = redisHandle.connect();
        try {
          const writerStore = must(RedisFlagStore.create(writerClient, { prefix }));
          must(
            await writerStore.updateFlag(op, flagLocating.key, {
              killed: true,
            }),
          );
        } finally {
          await writerClient.close();
        }

        // Wait for Pub/Sub invalidation to propagate to Flags
        const deadline = Date.now() + 3000;
        while (
          flags.evalBool({ client: "acme" }, flagLocating).reason !== EvalReason.KILLED &&
          Date.now() < deadline
        ) {
          await new Promise((r) => setTimeout(r, 25));
        }
        const afterKill = flags.evalBool({ client: "acme" }, flagLocating);
        assert.equal(afterKill.value, false);
        assert.equal(afterKill.reason, EvalReason.KILLED);
      } finally {
        await flags.stop();
      }

      // Delete override, orphan, deleteOrphan
      must(await store.deleteClientOverride(op, flagLocating.key, ACME));
      must(await store.syncDefinitions([flagLocating.definition]));
      assert.equal((must(await store.getFlag(flagSolver.key))).inCode, false);
      assert.equal((await store.deleteOrphan(op, flagLocating.key)).ok, false);
      must(await store.deleteOrphan(op, flagSolver.key));
      assert.equal((await store.getFlag(flagSolver.key)).ok, false);

      // Store without subscriberUrl returns unsupported from watch
      const pollOnly = must(RedisFlagStore.create(client, { prefix }));
      const wRes = await pollOnly.watch(() => {}, new AbortController().signal);
      assert.equal(wRes.ok, false);
      if (!wRes.ok) assert.equal(wRes.error.kind, "unsupported");
    } finally {
      await client.del(`${prefix}flags`, `${prefix}rev`);
      await client.close();
    }
  });
});

describe("RedisFlagStore writers at the same moment", () => {
  it("loses no operator's change to another writer or to a start-up sync", async () => {
    const [one, two] = [redisHandle.connect(), redisHandle.connect()];
    const prefix = `fw:test:race:${Date.now()}:`;
    const op = opContext();
    try {
      const [a, b] = [must(RedisFlagStore.create(one, { prefix })), must(RedisFlagStore.create(two, { prefix }))];
      must(await a.syncDefinitions([flagLocating.definition]));
      const work: Promise<unknown>[] = [];
      for (let i = 0; i < 20; i++) {
        const input = { value: true, setValue: true };
        work.push((i % 2 === 0 ? a : b).setClientOverride(op, flagLocating.key, `clt_${i}`, input).then(must));
        if (i % 5 === 0) work.push(b.syncDefinitions([flagLocating.definition]).then(must));
      }
      await Promise.all(work);
      const kept = must(await a.getFlag(flagLocating.key));
      assert.equal(Object.keys(kept.state.clientOverrides ?? {}).length, 20);
      assert.equal(kept.version, 21);
    } finally {
      await one.del(`${prefix}flags`, `${prefix}rev`);
      await one.close();
      await two.close();
    }
  });
});

describe("PlatformFlagStore (HTTP sync, ETag 304, SSE watch, X-On-Behalf-Of, error mapping)", () => {
  it("syncs definitions, caches ETag 304, streams SSE invalidations, proxies writes, and maps errors", async () => {
    let revision = 1;
    let snapshotFlags: FlagState[] = [
      {
        key: flagLocating.key,
        valueType: ValueType.BOOL,
        killed: false,
        defaultValue: false,
        salt: "s1",
        rules: [],
        clientOverrides: {
          [ACME]: { clientIdentifier: "acme", value: true, locked: false, subRules: [] },
        },
      },
      {
        key: flagSolver.key,
        valueType: ValueType.ENUM,
        killed: false,
        defaultValue: "standard",
        salt: "s1",
        rules: [],
        clientOverrides: {},
      },
    ];

    let forcedError: { status: number; code: string; message: string } | undefined;
    const seenOnBehalfOf: string[] = [];
    const seenWatchAuth: string[] = [];
    const seenSyncBodies: unknown[] = [];
    const sseClients = new Set<http.ServerResponse>();

    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = url.pathname;

      if (req.method === "GET" && pathname === "/api/applications/haullink/flags/watch") {
        seenWatchAuth.push(req.headers["authorization"] ?? "");
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(": heartbeat\n\n");
        res.write(`event: other\ndata: {"ignored":true}\n\n`);
        res.write(`event: rev\ndata: {"revision":"${revision}"}\n\n`);
        sseClients.add(res);
        req.on("close", () => {
          sseClients.delete(res);
        });
        return;
      }

      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        const body = rawBody.length > 0 ? (JSON.parse(rawBody) as Record<string, unknown>) : undefined;
        const obo = req.headers["x-on-behalf-of"];
        if (typeof obo === "string") seenOnBehalfOf.push(obo);

        if (forcedError) {
          res.writeHead(forcedError.status, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ code: forcedError.code, message: forcedError.message }));
          return;
        }

        if (req.method === "POST" && pathname === "/api/applications/haullink/flags/sync") {
          seenSyncBodies.push(body);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              applicationCode: "haullink",
              created: 2,
              updated: 0,
              orphaned: 0,
              syncedKeys: [flagLocating.key, flagSolver.key],
              revision: String(revision),
            }),
          );
          return;
        }

        if (req.method === "GET" && pathname === "/api/applications/haullink/flags/snapshot") {
          const inm = req.headers["if-none-match"];
          const currentEtag = `"${revision}"`;
          if (inm === currentEtag) {
            res.writeHead(304, { ETag: currentEtag });
            res.end();
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json", ETag: currentEtag });
          res.end(
            JSON.stringify({
              application: "haullink",
              revision: String(revision),
              flags: snapshotFlags,
            }),
          );
          return;
        }

        if (req.method === "PATCH" && pathname.startsWith("/api/applications/haullink/flags/")) {
          const key = decodeURIComponent(pathname.slice("/api/applications/haullink/flags/".length));
          const st = snapshotFlags.find((f) => f.key === key);
          if (!st) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ code: "FLAG_NOT_FOUND", message: "not found" }));
            return;
          }
          const next: FlagState = {
            ...st,
            killed: typeof body?.["killed"] === "boolean" ? body["killed"] : (st.killed ?? false),
            defaultValue: body?.["clearDefaultOverride"]
              ? undefined
              : "defaultOverride" in (body ?? {})
                ? body?.["defaultOverride"]
                : st.defaultValue,
          };
          snapshotFlags = snapshotFlags.map((f) => (f.key === key ? next : f));
          revision++;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        if (
          (req.method === "PUT" || req.method === "DELETE") &&
          pathname.includes("/clients/")
        ) {
          const rest = pathname.slice("/api/applications/haullink/flags/".length);
          const [keyPart, , clientPart] = rest.split("/");
          const key = decodeURIComponent(keyPart ?? "");
          const cid = decodeURIComponent(clientPart ?? "");
          const st = snapshotFlags.find((f) => f.key === key);
          if (!st) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ code: "FLAG_NOT_FOUND", message: "not found" }));
            return;
          }
          const nextOverrides = { ...(st.clientOverrides ?? {}) };
          if (req.method === "DELETE") {
            delete nextOverrides[cid];
          } else {
            nextOverrides[cid] = {
              ...(nextOverrides[cid] ?? {}),
              value: body?.["clearValue"] ? undefined : body?.["value"],
              locked: typeof body?.["locked"] === "boolean" ? body["locked"] : false,
            };
          }
          snapshotFlags = snapshotFlags.map((f) =>
            f.key === key ? { ...st, clientOverrides: nextOverrides } : f,
          );
          revision++;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        if (req.method === "DELETE" && pathname.startsWith("/api/applications/haullink/flags/")) {
          const key = decodeURIComponent(pathname.slice("/api/applications/haullink/flags/".length));
          snapshotFlags = snapshotFlags.filter((f) => f.key !== key);
          revision++;
          res.writeHead(204);
          res.end();
          return;
        }

        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const httpClient = new ServiceClient({
      name: "platform",
      baseUrl,
      retry: noRetry(),
    });

    const learnedAliases = new Map<string, string>();
    const drv = platformFlagsDriver({
      client: httpClient,
      application: APP_CODE,
      definitions: [flagLocating, flagSolver],
      streamHeaders: () => ({ Authorization: "Bearer test-token" }),
      onClientAlias: (alias, cid) => learnedAliases.set(alias, cid),
    });
    const store = drv.source as PlatformFlagStore;

    try {
      // 1. Sync definitions
      const syncRes = must(await store.syncFeatureFlags([flagLocating.definition, flagSolver.definition]));
      assert.equal(syncRes.created, 2);
      assert.equal(seenSyncBodies.length, 1);

      // 2. Conditional GET with ETag / 304 + client alias learning
      const l1 = must(await store.load(""));
      assert.equal(l1.changed, true);
      assert.equal(l1.snapshot.revision, "1");
      assert.equal(learnedAliases.get("acme"), ACME);

      const l304 = must(await store.load("1"));
      assert.equal(l304.changed, false);

      // 3. Live SSE watch with Flags.start()
      const flags = must(
        Flags.create([flagLocating, flagSolver], store, {
          manager: store,
          pollIntervalMs: 60_000,
        }),
      );
      must(await flags.refresh());
      assert.equal(flags.evalEnum(evalContextFromContext(opContext()), flagSolver).value, "standard");

      flags.start();
      try {
        // Wait for SSE client connection
        const connDeadline = Date.now() + 2000;
        while (sseClients.size === 0 && Date.now() < connDeadline) {
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.ok(sseClients.size >= 1);
        assert.ok(seenWatchAuth.length >= 1);
        assert.ok(seenWatchAuth.every((a) => a === "Bearer test-token"));

        // Mutate server snapshot and push SSE rev event
        snapshotFlags = snapshotFlags.map((f) =>
          f.key === flagSolver.key ? { ...f, defaultValue: "vroom" } : f,
        );
        revision++;
        for (const sseRes of sseClients) {
          sseRes.write(`event: rev\ndata: {"revision":"${revision}"}\n\n`);
        }

        const evalDeadline = Date.now() + 2000;
        while (
          flags.evalEnum({ client: BETA }, flagSolver).value !== "vroom" &&
          Date.now() < evalDeadline
        ) {
          await new Promise((r) => setTimeout(r, 20));
        }
        assert.equal(flags.evalEnum({ client: BETA }, flagSolver).value, "vroom");
      } finally {
        await flags.stop();
      }

      // 4. Management write proxying + X-On-Behalf-Of forwarding + explicit false
      const op = opContext();
      const updated = must(
        await store.updateFlag(op, flagLocating.key, { defaultValue: false, setDefault: true }),
      );
      assert.equal(updated.state.defaultValue, false);

      const ovSet = must(
        await store.setClientOverride(op, flagSolver.key, BETA, {
          value: "integral",
          setValue: true,
          locked: true,
        }),
      );
      assert.equal(ovSet.state.clientOverrides?.[BETA]?.value, "integral");
      assert.equal(ovSet.state.clientOverrides?.[BETA]?.locked, true);

      const ovDel = must(await store.deleteClientOverride(op, flagSolver.key, BETA));
      assert.equal(ovDel.state.clientOverrides?.[BETA], undefined);

      assert.ok(seenOnBehalfOf.length >= 3);
      assert.ok(seenOnBehalfOf.every((h) => h === "prn_operator_42"));

      // 5. Error mapping (FLAG_LOCKED, FLAG_OPERATORS_ONLY, 404, 409, 400)
      forcedError = { status: 403, code: "FLAG_LOCKED", message: "locked by op" };
      const eLocked = await store.setClientOverride(op, flagLocating.key, ACME, { value: false, setValue: true });
      assert.equal(eLocked.ok, false);
      assert.equal(eLocked.error.code, FlagErrorCode.LOCKED);

      forcedError = { status: 403, code: "FLAG_OPERATORS_ONLY", message: "ops only" };
      const eOps = await store.updateFlag(op, flagLocating.key, { killed: true });
      assert.equal(eOps.ok, false);
      assert.equal(eOps.error.code, FlagErrorCode.OPERATORS_ONLY);

      forcedError = { status: 409, code: "CONFLICT", message: "stale version" };
      const eConflict = await store.updateFlag(op, flagLocating.key, { killed: true });
      assert.equal(eConflict.ok, false);
      assert.equal(eConflict.error.code, FlagErrorCode.CONFLICT);

      forcedError = { status: 400, code: "VALIDATION", message: "bad rule" };
      const eVal = await store.updateFlag(op, flagLocating.key, { killed: true });
      assert.equal(eVal.ok, false);
      assert.equal(eVal.error.code, FlagErrorCode.VALIDATION);

      forcedError = undefined;
    } finally {
      httpClient.close();
      for (const sseRes of sseClients) {
        sseRes.end();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("PlatformFlagStore SSE watch credentials", () => {
  it("does not open an unauthenticated stream unless asked; no request reaches the server", async () => {
    let watchRequests = 0;
    const server = http.createServer((_req, res) => {
      watchRequests++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    try {
      const client = new ServiceClient({ name: "platform", baseUrl: `http://127.0.0.1:${port}`, retry: noRetry() });
      const ac = new AbortController();
      const safe = new PlatformFlagStore({ client, application: APP_CODE });
      const res = await safe.watch(() => {}, ac.signal);
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.error.kind, "unsupported");
      assert.equal(watchRequests, 0);

      const open = new PlatformFlagStore({ client, application: APP_CODE, unauthenticatedStream: true });
      await open.watch(() => {}, ac.signal);
      assert.equal(watchRequests, 1);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("ignores a first line that a byte order mark hides, and ends a stream whose line has no end", async () => {
    const answers = ['\ufeffdata: {"revision":"r1"}\n\n', 'data: {"revision":"r2"}\n\n'];
    let closed = false;
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const next = answers.shift();
      if (next !== undefined) return void res.end(next);
      res.on("close", () => {
        closed = true;
      });
      const more = (): void => {
        while (!closed && res.write("x".repeat(16_384)));
        if (!closed) res.once("drain", more);
      };
      more();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    try {
      const client = new ServiceClient({ name: "platform", baseUrl: `http://127.0.0.1:${port}`, retry: noRetry() });
      const store = new PlatformFlagStore({ client, application: APP_CODE, unauthenticatedStream: true });
      let changes = 0;
      const watch = () => store.watch(() => void changes++, new AbortController().signal);
      await watch();
      assert.equal(changes, 0);
      await watch();
      assert.equal(changes, 1);
      const endless = await watch();
      assert.ok(!endless.ok && endless.error.kind === "error");
      assert.match(JSON.stringify(endless.error), /too long/);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
