import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ClientId, eventTypeCode, instantFromMillis, ok, parseRfc3339, useCaseName, type Boot, type Context } from "@seroni/core";
import { runMigrations, type Db, type MigrationSet } from "@seroni/db";
import {
  CLIENT_LIFECYCLE_MIGRATION_SET,
  ClientLifecycleModule,
  ClientLifecycleTestPlatform,
  ClientRegistry,
} from "@seroni/client-lifecycle";
import { FLAGS_MIGRATION_SET, Flags, defineBoolFlag, postgresFlagsDriver, type PostgresFlagStore } from "@seroni/flags";
import { LONGRUN_MIGRATION_SET, longRunModule, table as longRunTable } from "@seroni/longrun";
import { MemoryObjectStore, ObjectStores } from "@seroni/objectstore";
import {
  Interval,
  PARTITIONS_MIGRATION_SET,
  archiveThenDropAfter,
  MemoryArchiveStore,
  buildPartitions,
  byColumn,
  byDateColumn,
  byId,
  byIdColumn,
  dropAfter,
  type TableStatus,
} from "@seroni/partitions";
import { acquireTestPostgres, createIsolatedDatabase, readConformanceJson } from "@seroni/testing";
import { Events, Grant, OUTBOX_MIGRATION_SET, UseCaseRunner, auditNone, emit, type DomainEvent, type UseCase } from "@seroni/usecase";
import { WORKFLOW_MIGRATION_SET, WorkflowTestPlatform, defineKind, defineToken, tables as workflowTables, workflowModule } from "@seroni/workflow";
import { declareAdmin } from "../src/index.ts";
import { clientsAdmin } from "../src/clients.ts";
import { flagsAdmin } from "../src/flags.ts";
import { partitionsAdmin, type PartitionsReads } from "../src/partitions.ts";
import { workflowsAdmin } from "../src/workflows.ts";
import { boot, code, contextOf, logging, must, serve, type Caller, type Server } from "./helpers.ts";

const DAY = 24 * 3_600_000;
const orders = code("orders");
const nothing = (): undefined => undefined;
const grant = (section: string, ...actions: string[]): string[] => actions.map((a) => `orders:admin:${section}:${a}`);

let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
before(async () => {
  pg = await acquireTestPostgres();
});
after(() => pg.release());

async function database(sets: readonly MigrationSet[], run: (db: Db) => Promise<void>): Promise<void> {
  const isolated = await createIsolatedDatabase(pg.baseUrl);
  try {
    must(await runMigrations(isolated.db, sets));
    await run(isolated.db);
  } finally {
    await isolated.drop();
  }
}

interface AuditRow {
  readonly entityType: string;
  readonly operation: string;
  readonly text: string;
}

/** The audit rows in the outbox, as the platform will receive them. */
async function auditRows(db: Db): Promise<readonly AuditRow[]> {
  const found = must(await db.query("SELECT payload::text AS p FROM outbox_messages WHERE type = 'AUDIT_LOG' ORDER BY id"));
  return found.rows.map((r) => {
    const text = String(r["p"]);
    const p = JSON.parse(text) as Record<string, unknown>;
    return { entityType: String(p["entityType"]), operation: String(p["operation"]), text };
  });
}

async function refuses(s: Server, caller: Caller, method: string, path: string, want: RegExp, body?: unknown): Promise<void> {
  const a = await s.send(caller, method, path, body);
  assert.equal(a.status, 403, `${method} ${path}: ${a.text}`);
  assert.equal(a.code, "FORBIDDEN");
  assert.match(a.message ?? "", want);
}

describe("the flags section", () => {
  it("lists, changes, overrides, simulates and deletes, each behind its own permission", () =>
    database([FLAGS_MIGRATION_SET], async (db) => {
      const { boot: b, clock } = await boot(nothing);
      const store = postgresFlagsDriver(db, { clock }).source as PostgresFlagStore;
      const declare = (key: string) =>
        must(defineBoolFlag(key, false, { description: "A switch.", lifecycle: "RELEASE", governance: "CLIENT_MANAGED", reviewAfter: "2027-06-30" }));
      const live = declare("locating");
      const gone = declare("old-flag");
      must(await store.syncDefinitions([live.definition, gone.definition]));
      must(await store.syncDefinitions([live.definition]));
      const flags = must(Flags.create([live], store, { manager: store, clock }));
      must(await flags.refresh());
      const part = flagsAdmin(orders);
      const { logger } = logging();
      const s = await serve(declareAdmin({ application: orders, sections: [part.section] }), b, part.bind(flags, logger));

      const operator: Caller = { tier: "ANCHOR", client: "_platform", permissions: grant("flags", "view", "manage", "manage-client") };
      const own: Caller = { tier: "CLIENT", client: "acme", permissions: grant("flags", "view", "manage-client") };
      const all = await s.send(operator, "GET", "/api/admin/flags");
      assert.equal(all.status, 200, all.text);
      assert.deepEqual((all.json["items"] as { key: string; inCode: boolean }[]).map((f) => [f.key, f.inCode]), [["locating", true], ["old-flag", false]]);

      const killed = await s.send(operator, "PATCH", "/api/admin/flags/locating", { killed: true });
      assert.equal(killed.status, 200, killed.text);
      assert.equal(killed.json["killed"], true);
      assert.equal((await s.send(operator, "PATCH", "/api/admin/flags/nope", { killed: true })).code, "FLAG_NOT_FOUND");
      await s.send(operator, "PATCH", "/api/admin/flags/locating", { killed: false });

      const mine = await s.send(own, "PUT", "/api/admin/flags/locating/clients/acme", { value: true, setValue: true });
      assert.equal(mine.status, 200, mine.text);
      assert.deepEqual((mine.json["clientOverrides"] as { clientId: string; value: boolean }[]).map((o) => [o.clientId, o.value]), [["acme", true]]);
      assert.equal((await s.send(own, "PUT", "/api/admin/flags/locating/clients/globex", { value: true, setValue: true })).code, "CLIENT_FORBIDDEN");
      const locked = await s.send(operator, "PUT", "/api/admin/flags/locating/clients/acme", { value: false, setValue: true, locked: true });
      assert.equal(locked.status, 200, locked.text);
      assert.equal((await s.send(own, "DELETE", "/api/admin/flags/locating/clients/acme")).code, "FLAG_LOCKED");

      const seen = await s.send(operator, "POST", "/api/admin/flags/locating/simulate", { client: "acme" });
      assert.equal(seen.status, 200, seen.text);
      assert.equal(seen.json["value"], false);
      assert.equal((await s.send(operator, "DELETE", "/api/admin/flags/old-flag")).status, 204);
      assert.equal((await s.send(operator, "POST", "/api/admin/flags/locating/simulate", { client: " " })).code, "VALIDATION");
      // a rule without a value decodes (Go's zero FlagValue) and the flag's own check refuses it
      const valueless = await s.send(operator, "PATCH", "/api/admin/flags/locating", { rules: [{ id: "r1", clauses: [] }], setRules: true });
      assert.deepEqual([valueless.status, valueless.code], [400, "VALIDATION"], valueless.text);
      assert.match(valueless.text, /rule 'r1': value null is invalid for flag 'locating'/);

      const everything: Caller = { tier: "CLIENT", client: "acme", permissions: ["orders:admin:*:*"] };
      await refuses(s, everything, "PATCH", "/api/admin/flags/locating", /platform operators/, { killed: true });
      await refuses(s, own, "PATCH", "/api/admin/flags/locating", /orders:admin:flags:manage/, { killed: true });
      await refuses(s, { permissions: [] }, "GET", "/api/admin/flags", /orders:admin:flags:view/);
    }));
});

describe("the workflows section", () => {
  const approval = defineToken<{ readonly approved: boolean }>("approval");
  interface Data {
    readonly ref: string;
    readonly note: string;
  }
  const kind = defineKind<Data, Data, { readonly done: string }>("approve", {
    description: "Waits for an approval.",
    initialState: "wait",
    defaultTimeoutMs: 30 * DAY,
    allowOperatorSignal: true,
  });

  it("lists, reveals with an audit row, signals and cancels, for the caller's client or for every client", () =>
    database([PARTITIONS_MIGRATION_SET, OUTBOX_MIGRATION_SET, WORKFLOW_MIGRATION_SET], async (db) => {
      const { logger, lines } = logging();
      const { boot: b, handles, clock } = await boot((d) => d.module(workflowModule()), { logger, env: { WORKFLOW_REPAIR_INTERVAL: "0s" } });
      const partitions = must(await buildPartitions({ databases: db, tables: workflowTables(), boot: b }));
      const wf = must(await handles.build(b, { db, partitions }));
      must(
        wf.register(
          kind
            .define((i) => i)
            .waitState("wait", { label: "Wait", transitionsTo: ["end"], timeoutTo: "end" }, (_run, data, w) =>
              w.onSignal(approval.for(data.ref), (s) => s.goto("end", s.data)).timeout(DAY, "end", (d) => d),
            )
            .txState("end", { label: "End", terminal: true }, (s) => s.complete({ done: s.data.ref }, s.data)),
        ) as never,
      );
      must(wf.deliverTo("orders", "https://orders.test/fc/dispatch/workflows"));
      const runner = new UseCaseRunner({ db, clock, ids: b.ids, metrics: b.metrics, logger });
      const events = new Events(b.ids, clock);
      const start = async (ctx: Context, ref: string): Promise<string> => {
        let id = "";
        const uc: UseCase<Record<string, never>, DomainEvent> = {
          name: useCaseName("ask"),
          auditData: auditNone(),
          authorize: () => ok(Grant.public()),
          async execute(cx) {
            const started = wf.start(cx, kind, { ref, note: "PAYLOAD-TEXT" });
            if (!started.ok) return started;
            id = started.value.id;
            return ok(started.value.addTo(emit(events.of(cx, eventTypeCode("orders:test:thing:asked"), ref, {}))));
          },
        };
        must(await runner.run(uc, ctx, {}));
        return id;
      };
      const mine = await start(contextOf({ permissions: [], client: "acme" }), "ref-1");
      const theirs = await start(contextOf({ permissions: [], client: "globex" }), "ref-2");
      must(await new WorkflowTestPlatform(wf, db, clock).run());

      const part = workflowsAdmin(orders);
      const s = await serve(declareAdmin({ application: orders, sections: [part.section] }), b, part.bind(wf, logger));
      const base = "/api/admin/workflows";
      const own: Caller = { tier: "CLIENT", client: "acme", permissions: ["orders:admin:workflows:*"] };
      const operator: Caller = { ...own, tier: "ANCHOR", principal: "usr_op" };
      const ids = (a: { json: Readonly<Record<string, unknown>> }): string[] => (a.json["items"] as { id: string }[]).map((r) => r.id).sort();

      const listed = await s.send(own, "GET", `${base}?state=WAITING&workflow=approve`);
      assert.equal(listed.status, 200, listed.text);
      assert.deepEqual(ids(listed), [mine]);
      assert.ok(!listed.text.includes("PAYLOAD-TEXT"), "a list shows no payload");
      assert.deepEqual(ids(await s.send(operator, "GET", base)), [mine, theirs].sort());
      const paged = await s.send(operator, "GET", `${base}?limit=1`);
      const rest = await s.send(operator, "GET", `${base}?limit=1&after=${encodeURIComponent(String(paged.json["nextCursor"]))}`);
      assert.deepEqual([...ids(paged), ...ids(rest)].sort(), [mine, theirs].sort());
      assert.equal(rest.json["nextCursor"], undefined);

      const one = await s.send(own, "GET", `${base}/${mine}`);
      assert.equal(one.status, 200, one.text);
      assert.equal((one.json["run"] as { currentState: string }).currentState, "wait");
      for (const path of [`${base}/${theirs}`, `${base}/${theirs}/payload`]) {
        const a = await s.send(own, "GET", path);
        assert.deepEqual([a.status, a.code], [404, "NOT_FOUND"], path);
      }
      assert.equal((await s.send(own, "POST", `${base}/${theirs}/retry`, { reason: "x" })).code, "WORKFLOW_NOT_FOUND");
      const defs = await s.send(own, "GET", `${base}/definitions`);
      assert.deepEqual((defs.json["items"] as { name: string }[]).map((d) => d.name), ["approve"]);

      const before1 = (await auditRows(db)).length;
      const payload = await s.send(own, "GET", `${base}/${mine}/payload`);
      assert.deepEqual(payload.json["input"], { ref: "ref-1", note: "PAYLOAD-TEXT" });
      assert.equal(payload.headers.get("Cache-Control"), "no-store");
      assert.deepEqual((await auditRows(db)).slice(before1).map((r) => r.operation), ["InspectWorkflowPayload"]);

      assert.equal((await s.send(own, "POST", `${base}/${mine}/retry`, { reason: "again" })).code, "WORKFLOW_NOT_FAILED");
      const signal = { token: "approval:ref-1", payload: { approved: true }, reason: "Phoned the manager." };
      const signalled = await s.send(own, "POST", `${base}/${mine}/signal`, signal);
      assert.equal(signalled.status, 200, signalled.text);
      assert.equal((await s.send(own, "POST", `${base}/${mine}/signal`, { ...signal, reason: " " })).code, "VALIDATION");
      const cancelled = await s.send(operator, "POST", `${base}/${theirs}/cancel`, { reason: "Not needed." });
      assert.equal(cancelled.status, 200, cancelled.text);
      assert.equal(cancelled.json["cancelRequested"] === true || cancelled.json["state"] === "CANCELLED", true);
      const written = (await auditRows(db)).slice(before1 + 1);
      assert.deepEqual(written.map((r) => r.operation), ["OperatorSignalWorkflow", "OperatorCancelWorkflow"]);
      assert.ok(written[1]?.text.includes("usr_op"), written[1]?.text);
      assert.ok(!JSON.stringify(lines).includes("PAYLOAD-TEXT"));

      const viewer: Caller = { client: "acme", permissions: grant("workflows", "view") };
      for (const [action, body] of [["retry", { reason: "x" }], ["cancel", { reason: "x" }], ["signal", signal], ["wake", undefined]] as const) {
        await refuses(s, viewer, "POST", `${base}/${mine}/${action}`, /orders:admin:workflows:/, body);
      }
      await refuses(s, viewer, "GET", `${base}/${mine}/payload`, /inspect-payload/);
      await refuses(s, { permissions: [] }, "GET", base, /orders:admin:workflows:view/);
    }));
});

describe("the partitions section", () => {
  interface Vector {
    readonly application: string;
    readonly operations: readonly { method: string; path: string; permission: "view" | "manage" }[];
    readonly gate: readonly { name: string; tier?: string; permissions: string[]; view: boolean; manage: boolean; navigation: boolean }[];
    readonly projection: readonly { name: string; input: Input; expect: { summary: unknown; table: unknown } }[];
    readonly refusals: readonly { name: string; method: string; path: string; body?: unknown; expect: { status: number; error?: string } }[];
  }
  interface Input {
    readonly name: string;
    readonly database: string | null;
    readonly key: { kind: string; column: string; prefix?: string; type?: string };
    readonly interval: string;
    readonly ahead: number;
    readonly retention: { kind: TableStatus["retention"]["kind"]; afterSeconds?: number; store?: string };
    readonly healthy: boolean;
    readonly lastPass: (Record<string, unknown> & { endedAt: string; trigger: string | null; actor: string | null }) | null;
    readonly partitions: readonly (Record<string, unknown> & { from: string; to: string; removalDue: string | null; archived: (Record<string, unknown> & { archivedAt: string }) | null })[];
    readonly detached: readonly string[];
    readonly strays: readonly string[];
    readonly bytes: number;
    readonly rows: number | null;
    readonly partitionsWithoutEstimate: number;
  }
  const v = readConformanceJson<Vector>("admin/partitions.json");
  const acme = code(v.application);
  const body = (method: string, path: string): unknown =>
    method !== "POST" ? undefined : path.endsWith("/ensure") ? { from: "2026-12-01T00:00:00Z", to: "2026-12-20T00:00:00Z" } : {};

  const withTables = (run: (s: Server, db: Db, b: Boot) => Promise<void>): Promise<void> =>
    database([PARTITIONS_MIGRATION_SET], async (db) => {
      must(await db.execute('CREATE TABLE readings (id text COLLATE "C" PRIMARY KEY, payload text) PARTITION BY RANGE (id)'));
      must(await db.execute("CREATE TABLE samples (id text NOT NULL, recorded_at timestamptz NOT NULL, payload text, PRIMARY KEY (id, recorded_at)) PARTITION BY RANGE (recorded_at)"));
      const { boot: b } = await boot(nothing, { application: v.application });
      const partitions = must(
        await buildPartitions({
          databases: db,
          boot: b,
          objectStores: new Map([["archive", new MemoryArchiveStore()]]),
          tables: [
            { name: "readings", by: byId("rdg"), interval: Interval.MONTH, ahead: 2, retention: archiveThenDropAfter(90 * DAY, "archive") },
            { name: "samples", by: byColumn("recorded_at"), interval: Interval.WEEK, ahead: 1, retention: dropAfter(30 * DAY) },
          ],
        }),
      );
      const part = partitionsAdmin(acme);
      const { logger } = logging();
      await run(await serve(declareAdmin({ application: acme, sections: [part.section] }), b, part.bind(partitions, logger)), db, b);
    });

  it("lets only an operator with the permission through (gate vectors)", () =>
    withTables(async (s) => {
      assert.equal(v.gate.length, 12);
      for (const c of v.gate) {
        const caller: Caller = { permissions: c.permissions, tier: c.tier };
        for (const op of v.operations) {
          const path = op.path.replace("{table}", "readings");
          const a = await s.send(caller, op.method, path, body(op.method, path));
          if (c[op.permission]) assert.equal(a.status, 200, `${c.name} ${path}: ${a.text}`);
          else assert.deepEqual([a.status, a.code], [403, "FORBIDDEN"], `${c.name} ${path}`);
        }
        const nav = await s.send(caller, "GET", "/api/admin/navigation");
        assert.equal((nav.json["sections"] as { id: string }[]).some((x) => x.id === "partitions"), c.navigation, c.name);
      }
    }));

  it("answers the refusals of the vectors", () =>
    withTables(async (s) => {
      const operator: Caller = { tier: "ANCHOR", permissions: ["acme:admin:partitions:*"] };
      for (const c of v.refusals) {
        const a = await s.send(operator, c.method, c.path, c.body);
        assert.equal(a.status, c.expect.status, `${c.name}: ${a.text}`);
        assert.equal(a.code, c.expect.error, c.name);
      }
    }));

  it("lists, runs a pass that records who asked, and creates the partitions of a range", () =>
    withTables(async (s, db) => {
      const operator: Caller = { tier: "ANCHOR", principal: "usr_op", permissions: ["acme:admin:partitions:*"] };
      const ran = await s.send(operator, "POST", "/api/admin/partitions/passes", { table: "readings" });
      assert.equal(ran.status, 200, ran.text);
      const one = await s.send(operator, "GET", "/api/admin/partitions/readings");
      const last = one.json["lastPass"] as { trigger: string; actor: string };
      assert.deepEqual([last.trigger, last.actor], ["MANUAL", "usr_op"]);
      const made = await s.send(operator, "POST", "/api/admin/partitions/readings/ensure", { from: "2027-06-01T00:00:00Z", to: "2027-07-15T00:00:00Z" });
      assert.deepEqual(made.json, { created: 2, alreadyDue: 0 }, made.text);
      const found = must(await db.query("SELECT count(*)::int AS n FROM pg_inherits WHERE inhparent = 'readings'::regclass"));
      const listed = await s.send(operator, "GET", "/api/admin/partitions");
      const readings = (listed.json["tables"] as { name: string; partitionCount: number }[]).find((t) => t.name === "public.readings");
      assert.equal(readings?.partitionCount, Number(found.rows[0]?.["n"]));
    }));

  it("pages the archives, also at the largest page", async () => {
    const record = (i: number) => ({
      table: "public.readings",
      partition: `readings_p${String(99_999 - i).padStart(8, "0")}`,
      from: null,
      to: null,
      objects: 1,
      rows: 1,
      bytes: 1,
      archivedAt: instantFromMillis(0),
      key: "k",
    });
    const all = Array.from({ length: 401 }, (_, i) => record(i));
    const stub = {
      archives: async (_t: string, o: { limit: number; after?: string }) => {
        const from = o.after === undefined ? 0 : all.findIndex((r) => r.partition === o.after) + 1;
        return ok(all.slice(from, from + Math.min(o.limit, 200)));
      },
    } as unknown as PartitionsReads;
    const { boot: b } = await boot(nothing, { application: v.application });
    const part = partitionsAdmin(acme);
    const s = await serve(declareAdmin({ application: acme, sections: [part.section] }), b, part.bind(stub, logging().logger));
    const operator: Caller = { tier: "ANCHOR", permissions: ["acme:admin:partitions:view"] };
    const sizes: number[] = [];
    let after = "";
    do {
      const a = await s.send(operator, "GET", `/api/admin/partitions/readings/archives?limit=999${after}`);
      sizes.push((a.json["items"] as unknown[]).length);
      after = a.json["nextCursor"] === undefined ? "" : `&after=${String(a.json["nextCursor"])}`;
    } while (after !== "");
    assert.deepEqual(sizes, [200, 200, 1]);
  });

  it("writes the documents of the projection vectors", async () => {
    const at = (t: string) => must(parseRfc3339(t));
    assert.equal(v.projection.length, 4);
    for (const c of v.projection) {
      const i = c.input;
      const status = {
        ...i,
        database: i.database ?? "",
        key: i.key.kind === "ID" ? byIdColumn(i.key.column, i.key.prefix as string) : i.key.type === "DATE" ? byDateColumn(i.key.column) : byColumn(i.key.column),
        interval: i.interval.toLowerCase(),
        retention: { kind: i.retention.kind, afterMs: (i.retention.afterSeconds ?? 0) * 1000, store: i.retention.store ?? "" },
        lastPass:
          i.lastPass === null
            ? null
            : Object.fromEntries(Object.entries({ ...i.lastPass, endedAt: at(i.lastPass.endedAt) }).filter(([, x]) => x !== null)),
        partitions: i.partitions.map((p) => ({
          ...p,
          from: at(p.from),
          to: at(p.to),
          removalDue: p.removalDue === null ? null : at(p.removalDue),
          archived: p.archived === null ? null : { ...p.archived, archivedAt: at(p.archived.archivedAt) },
        })),
      } as unknown as TableStatus;
      const stub = { status: async () => ok([status]), tableStatus: async () => ok(status) } as unknown as PartitionsReads;
      const { boot: b } = await boot(nothing, { application: v.application });
      const part = partitionsAdmin(acme);
      const s = await serve(declareAdmin({ application: acme, sections: [part.section] }), b, part.bind(stub, logging().logger));
      const operator: Caller = { tier: "ANCHOR", permissions: ["acme:admin:partitions:view"] };
      const listed = await s.send(operator, "GET", "/api/admin/partitions");
      assert.deepEqual(listed.json, { tables: [c.expect.summary] }, c.name);
      assert.deepEqual((await s.send(operator, "GET", "/api/admin/partitions/t")).json, c.expect.table, c.name);
    }
  });
});

describe("the clients section", () => {
  it("lists, starts an export, reads it, and changes a client only for an operator", () =>
    database([PARTITIONS_MIGRATION_SET, OUTBOX_MIGRATION_SET, LONGRUN_MIGRATION_SET, CLIENT_LIFECYCLE_MIGRATION_SET], async (db) => {
      const { logger, lines } = logging();
      const { boot: b, handles, clock } = await boot(
        (d) => ({ lifecycle: d.module(ClientLifecycleModule), longRuns: d.module(longRunModule()) }),
        { logger, env: { LONGRUN_REPAIR_INTERVAL: "0s" } },
      );
      const partitions = must(await buildPartitions({ databases: db, tables: [longRunTable(dropAfter(90 * DAY))], boot: b }));
      const stores = ObjectStores.single("files", new MemoryObjectStore("files"));
      const runs = must(await handles.longRuns.build(b, { db, partitions, stores }));
      const runner = new UseCaseRunner({ db, clock, ids: b.ids, metrics: b.metrics, logger });
      const registry = must(
        await ClientRegistry.builder().declared(handles.lifecycle).db(db).longRuns(runs).runner(runner).exportStore(stores, "files").build(b),
      );
      let onboard = 0;
      must(
        registry.onOnboard("seed", async (s) => {
          onboard++;
          return s.done(1);
        }),
      );
      must(
        registry.onExport("orders", async (s) => {
          must(await s.write("orders.json", "application/json", '[{"id":"o1"}]'));
          return s.done(1);
        }),
      );
      const platform = must(ClientLifecycleTestPlatform.create({ registry, db, clock, application: "orders" }));
      const acme = ClientId.of("acme");
      platform.serve(acme);
      must(await platform.announce());
      must(await platform.run());
      assert.equal(onboard, 1);

      const part = clientsAdmin(orders);
      const s = await serve(declareAdmin({ application: orders, sections: [part.section] }), b, part.bind(registry, logger), part.fileRoutes(registry, logger));
      const base = "/api/admin/clients";
      const operator: Caller = { tier: "ANCHOR", client: "_platform", principal: "usr_op", permissions: ["orders:admin:clients:*"] };

      const listed = await s.send(operator, "GET", base);
      assert.equal(listed.status, 200, listed.text);
      assert.deepEqual((listed.json["items"] as { client: string; state: string }[]).map((c) => [c.client, c.state]), [["acme", "ACTIVE"]]);
      assert.deepEqual((await s.send(operator, "GET", `${base}/acme`)).json["proofs"], []);
      for (const name of ["nobody", "_platform"]) {
        const a = await s.send(operator, "GET", `${base}/${name}`);
        assert.deepEqual([a.status, a.code], [404, "NOT_FOUND"], a.text);
      }

      assert.equal((await s.send(operator, "POST", `${base}/nobody/retry`)).code, "CLIENT_NOT_FOUND");
      assert.equal((await s.send(operator, "POST", `${base}/_platform/retry`)).code, "NOT_FOUND");

      const none = await s.send(operator, "GET", `${base}/acme/export`);
      assert.deepEqual([none.status, none.code], [404, "NOT_FOUND"]);
      const before1 = (await auditRows(db)).length;
      const started = await s.send(operator, "POST", `${base}/acme/export`);
      assert.equal(started.status, 202, started.text);
      assert.equal(started.headers.get("Location"), runs.path(String(started.json["id"])));
      const written = (await auditRows(db)).slice(before1);
      assert.ok(written.length >= 1, "the export request left no audit row");
      assert.ok(written.some((r) => r.text.includes("usr_op")), JSON.stringify(written));
      must(await platform.run());
      const ready = await s.send(operator, "GET", `${base}/acme/export`);
      assert.equal((ready.json["run"] as { state: string }).state, "SUCCEEDED", ready.text);
      assert.deepEqual((ready.json["files"] as { hook: string; name: string }[]).map((f) => `${f.hook}/${f.name}`), ["orders/orders.json"]);
      const file = `${base}/acme/export/files/orders/orders.json`;
      const got = await s.send(operator, "GET", file);
      assert.ok(got.status === 302 || (got.status === 200 && got.text === '[{"id":"o1"}]'), `${got.status} ${got.text}`);
      assert.equal(got.headers.get("Cache-Control"), "private, no-store");
      assert.equal((await s.send(operator, "GET", `${base}/acme/export/files/orders/none.json`)).status, 404);

      for (const [act, code] of [["retry", "NOTHING_TO_RESTART"], ["confirm-date", "NOTHING_TO_CONFIRM"]] as const) {
        const a = await s.send(operator, "POST", `${base}/acme/${act}`, act === "confirm-date" ? { confirm: "acme" } : undefined);
        assert.deepEqual([a.status, a.code], [409, code]);
        const op = part.section.operations.find((o) => o.path === `${base}/{client}/${act}`);
        assert.ok(op?.errors?.some((e) => e.status === 409 && e.code === code), `the document of ${act}`);
      }
      assert.equal((await s.send(operator, "POST", `${base}/acme/confirm-date`, { confirm: "acm" })).code, "CONFIRMATION_MISMATCH");
      assert.equal((await s.send(operator, "POST", `${base}/acme/purge-without-export`, { confirm: "acm" })).code, "CONFIRMATION_MISMATCH");
      assert.equal((await s.send(operator, "POST", `${base}/acme/purge-without-export`, { confirm: "acme" })).code, "NOTHING_TO_FORCE");
      const reconciled = await s.send(operator, "POST", `${base}/reconcile`);
      assert.deepEqual(reconciled.json, { listed: 1, differences: 0, failures: 0, purges: 0, reports: 0 }, reconciled.text);

      const user: Caller = { tier: "CLIENT", client: "acme", permissions: ["orders:admin:*:*"] };
      for (const [method, path, sent] of [
        ["GET", base], ["GET", `${base}/acme`], ["POST", `${base}/acme/retry`], ["POST", `${base}/acme/confirm-date`, { confirm: "acme" }],
        ["POST", `${base}/reconcile`], ["POST", `${base}/acme/export`], ["GET", `${base}/acme/export`], ["GET", file],
        ["POST", `${base}/acme/purge-without-export`, { confirm: "acme" }],
      ] as const) {
        await refuses(s, user, method, path, /platform operators/, sent);
      }
      const viewer: Caller = { tier: "ANCHOR", permissions: grant("clients", "view") };
      for (const path of [`${base}/acme/export`, file]) await refuses(s, viewer, "GET", path, /orders:admin:clients:manage/);
      assert.deepEqual(lines.filter((l) => l.level === "error"), []);
    }));
});
