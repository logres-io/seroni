import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
  App,
  ClientId,
  CorrelationId,
  LockKey,
  PrincipalId,
  childSpan,
  Ids,
  clientTurn,
  createContext,
  err,
  eventTypeCode,
  ok,
  permission,
  useCaseName,
  activeSpan,
  startChildSpan,
  withoutActiveSpan,
  type Boot,
  type Context,
  type EnvironmentPort,
  type FileSystemPort,
  type Principal,
} from "@seroni/core";
import { Databases, runMigrations, withTransaction, type Db, type DbError } from "@seroni/db";
import { compileApp } from "@seroni/http";
import {
  ServiceClient,
  noCircuitBreaker,
  type HttpTransport,
  type TransportRequest,
  type TransportResponse,
} from "@seroni/httpclient";
import { memoryLockStore } from "@seroni/locks";
import {
  DispatchResults,
  JobResults,
  Receivers,
  computeSignatureHex,
} from "@seroni/logres";
import { createSqlClient } from "@seroni/runtime";
import { FakeClock, acquireTestPostgres, createIsolatedDatabase } from "@seroni/testing";
import {
  Events,
  Grant,
  OUTBOX_MIGRATION_SET,
  UseCaseRunner,
  andDispatch,
  andStep,
  auditNone,
  command,
  createDispatchJob,
  freshFor,
  internalUseCaseError,
  businessRuleError,
  requirePermission,
  retryOnConflict,
  save,
  type DomainEvent,
  type Repository,
  type UseCase,
} from "@seroni/usecase";
import {
  MemoryExporter,
  SpanKind,
  TracingModule,
  Tracer,
  buildTracing,
  findSpanAttr,
  seededIdGenerator,
  traceMiddleware,
  type CompletedSpan,
  type TracingRuntime,
} from "../src/index.ts";

let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
before(async () => {
  pg = await acquireTestPostgres();
});
after(() => {
  pg?.release();
});

function memoryFs(): FileSystemPort {
  return {
    async readText() {
      return err("not-found" as const);
    },
    async readBytes() {
      return err("not-found" as const);
    },
    async listFiles() {
      return err("not-found" as const);
    },
    async exists() {
      return false;
    },
  };
}

function mapEnv(entries: Record<string, string>): EnvironmentPort {
  return { get: (name) => entries[name] };
}

const NOW_ISO = "2026-12-12T07:00:00Z";
const TS_HEADER = "2026-12-12T07:00:00.000Z";
const SECRET = "whsec-test-only";
const SVC: Principal = { id: PrincipalId.of("prn_0FAKEAPPSVC01"), kind: "service", permissions: [] };
const WRITE = permission("orders:widget:write");

interface Fixture {
  readonly boot: Boot;
  readonly clock: FakeClock;
  readonly rt: TracingRuntime;
  readonly recorder: MemoryExporter;
  readonly db: Db;
  readonly databases: Databases;
  readonly runner: UseCaseRunner;
  readonly events: Events;
  readonly ctx: Context;
  startHooks(): Promise<void>;
  /** Flushes the exporter and returns every span exported. */
  finish(): Promise<CompletedSpan[]>;
  dispose(): Promise<void>;
}

async function fixture(o: {
  readonly tracing?: boolean;
  readonly databaseSpans?: boolean;
  readonly ratio?: string;
  readonly seed?: number;
} = {}): Promise<Fixture> {
  const clock = FakeClock.atIso(NOW_ISO);
  const env: Record<string, string> = {
    APP_ENV: "test",
    TRACING_SAMPLE_RATIO: o.ratio ?? "1",
  };
  if (o.databaseSpans === false) env["TRACING_DATABASE"] = "false";
  const app = App.declare({ name: "orders", fs: memoryFs(), env: mapEnv(env), clock });
  const handles = app.module(TracingModule);
  const configured = await app.configure();
  assert.ok(configured.ok, JSON.stringify(configured));
  const { boot, startHooks, shutdownHooks } = configured.value;

  const recorder = new MemoryExporter();
  const rtRes = buildTracing(boot, handles, {
    ...(o.tracing === false ? {} : { exporter: recorder }),
    ids: seededIdGenerator(o.seed ?? 7),
  });
  assert.ok(rtRes.ok, JSON.stringify(rtRes));
  const rt = rtRes.value;

  const iso = await createIsolatedDatabase(pg.baseUrl, createSqlClient);
  const dbsRes = await Databases.connect(
    [{ name: "main", options: { url: iso.url } }],
    createSqlClient,
    { boot },
  );
  assert.ok(dbsRes.ok, JSON.stringify(dbsRes));
  const databases = dbsRes.value;
  const db = databases.defaultDb();
  const mig = await runMigrations(db, [OUTBOX_MIGRATION_SET]);
  assert.ok(mig.ok, JSON.stringify(mig));
  const ddl = await db._client.execSimple(
    "CREATE TABLE widgets (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, token UUID)",
  );
  assert.ok(ddl.ok, JSON.stringify(ddl));

  const ids = new Ids(clock);
  const runner = new UseCaseRunner({
    db,
    clock,
    ids,
    metrics: boot.metrics,
    sleep: async () => true,
  });
  const ctx = createContext({
    client: ClientId.of("acme"),
    correlation: CorrelationId.of("corr-1"),
    principal: { id: PrincipalId.of("usr_1"), kind: "user", permissions: [WRITE] },
  });
  return {
    boot,
    clock,
    rt,
    recorder,
    db,
    databases,
    runner,
    events: new Events(ids, clock),
    ctx,
    async startHooks() {
      for (const h of startHooks.filter((x) => x.name === "tracing")) await h.fn();
    },
    async finish() {
      for (const h of shutdownHooks.filter((x) => x.name === "tracing")) await h.fn();
      return recorder.spans();
    },
    async dispose() {
      await databases.close();
      await iso.drop();
    },
  };
}

const WIDGET_CREATED = eventTypeCode("orders:widget:widget:created");

interface WidgetCmd {
  readonly id: string;
  readonly name: string;
  readonly token?: string;
  readonly job?: boolean;
}
interface Widget {
  readonly id: string;
  readonly name: string;
  readonly token?: string;
}

const widgetRepo: Repository<Widget, string> = {
  entityType: "Widget",
  async insert(tx, _client, w) {
    const r = await tx.execute(
      "-- name: InsertWidget :exec\nINSERT INTO widgets (id, name, token) VALUES ($1, $2, $3::uuid)",
      [w.id, w.name, w.token ?? null],
    );
    return r.ok ? ok(undefined) : r;
  },
  async update() {
    return ok(1);
  },
  async delete() {
    return ok(1);
  },
};

function createWidget(f: Fixture, behaviour: { staleOnce?: boolean; internal?: boolean } = {}): UseCase<WidgetCmd, DomainEvent> {
  let attempts = 0;
  return {
    name: useCaseName("create-widget"),
    authorize: (c) => requirePermission(c, WRITE),
    auditData: auditNone(),
    async execute(c, auth) {
      const cmd = command(auth);
      if (cmd.name === "refuse") return err(businessRuleError("NAME_TAKEN", "that name is taken"));
      const ev = f.events.of(c, WIDGET_CREATED, cmd.id, { id: cmd.id });
      let plan = save(
        freshFor(c, { id: cmd.id, name: cmd.name, ...(cmd.token !== undefined ? { token: cmd.token } : {}) }),
        widgetRepo,
        ev,
      );
      if (behaviour.staleOnce) {
        plan = andStep(plan, {
          client: c.client,
          async write() {
            return attempts++ === 0 ? err({ kind: "serialization", sqlState: "40001", message: "stale" }) : ok(undefined);
          },
        });
      }
      if (behaviour.internal) {
        plan = andStep(plan, {
          client: c.client,
          async write() {
            return err(internalUseCaseError("PERSIST", "boom TOPSECRET-INTERNAL"));
          },
        });
      }
      if (cmd.job === true) {
        const job = createDispatchJob({
          code: "orders:ship",
          targetUrl: "https://hooks.example.com/ship",
          jsonPayload: { id: cmd.id },
        });
        assert.ok(job.ok, JSON.stringify(job));
        plan = andDispatch(plan, job.value);
      }
      return ok(plan);
    },
  };
}

const bigintSafe = (_k: string, v: unknown): unknown => (typeof v === "bigint" ? v.toString() : v);
const dump = (spans: readonly CompletedSpan[]): string => JSON.stringify(spans, bigintSafe);

function named(spans: readonly CompletedSpan[], name: string): CompletedSpan[] {
  return spans.filter((s) => s.name === name);
}
function one(spans: readonly CompletedSpan[], name: string): CompletedSpan {
  const hits = named(spans, name);
  assert.equal(hits.length, 1, `expected one span '${name}', have: ${spans.map((s) => s.name).join(", ")}`);
  return hits[0]!;
}
const av = (s: CompletedSpan, key: string): unknown => findSpanAttr(s, key)?.value;
const childrenOf = (spans: readonly CompletedSpan[], parent: CompletedSpan): CompletedSpan[] =>
  spans.filter((s) => s.parentSpanId === parent.spanId);

function inRequest<T>(f: Fixture, fn: () => Promise<T>, name = "GET /x"): Promise<T> {
  return f.rt.tracer.inRoot(SpanKind.SERVER, name, undefined, fn);
}

// ---------------------------------------------------------------------------

describe("database statement spans and metrics (contract 6.4, 10)", () => {
  it("makes a CLIENT span per statement with the generated name, never the bound values", async () => {
    const f = await fixture();
    try {
      await f.startHooks();
      await inRequest(f, async () => {
        const r = await f.db.query(
          "-- name: FindWidget :one\nSELECT id FROM widgets WHERE name = $1 AND id = 'LITERAL-SECRET'",
          ["BOUND-VALUE-12345"],
        );
        assert.ok(r.ok);
        await f.db.execute("INSERT INTO widgets (id, name) VALUES ($1, $2)", ["w0", "UNIQUE-NAME"]);
      });
      const spans = await f.finish();
      const root = one(spans, "GET /x");
      const find = one(spans, "db FindWidget");
      assert.equal(find.kind, "CLIENT");
      assert.equal(find.parentSpanId, root.spanId);
      assert.equal(av(find, "db.system.name"), "postgresql");
      assert.equal(av(find, "fw.db.instance"), "main");
      const text = String(av(find, "db.query.text"));
      assert.match(text, /WHERE name = \$1/);
      assert.equal(text.includes("LITERAL-SECRET"), false);
      const insert = one(spans, "db INSERT");
      assert.equal(insert.parentSpanId, root.spanId);
      assert.equal(find.status, "UNSET");
      assert.equal(dump(spans).includes("BOUND-VALUE-12345"), false);
      assert.equal(dump(spans).includes("UNIQUE-NAME"), false);
    } finally {
      await f.dispose();
    }
  });

  it("records BEGIN, COMMIT and ROLLBACK as statements beneath the active span", async () => {
    const f = await fixture();
    try {
      await f.startHooks();
      await inRequest(f, async () => {
        const committed = await withTransaction(
          f.db,
          async (tx) => tx.execute("INSERT INTO widgets (id, name) VALUES ('a', 'a')"),
          (e: DbError) => e,
        );
        assert.ok(committed.ok);
        const rolled = await withTransaction(
          f.db,
          async (tx) => {
            await tx.execute("INSERT INTO widgets (id, name) VALUES ('b', 'b')");
            return err({ kind: "other", message: "no" } as DbError);
          },
          (e: DbError) => e,
        );
        assert.equal(rolled.ok, false);
      });
      const spans = await f.finish();
      const root = one(spans, "GET /x");
      assert.equal(named(spans, "db BEGIN").length, 2);
      assert.equal(one(spans, "db COMMIT").parentSpanId, root.spanId);
      assert.equal(one(spans, "db ROLLBACK").parentSpanId, root.spanId);
      assert.equal(named(spans, "db INSERT").length, 2);
    } finally {
      await f.dispose();
    }
  });

  it("an error is a failed statement; a constraint violation and a refused cast are measured but only the first is an outcome", async () => {
    const f = await fixture();
    try {
      await f.startHooks();
      await inRequest(f, async () => {
        await f.db.execute("INSERT INTO widgets (id, name) VALUES ('1', 'dup')");
        const dup = await f.db.execute("INSERT INTO widgets (id, name) VALUES ('2', 'dup')");
        assert.equal(dup.ok, false);
        // the server's own message quotes the value; the span must say only the SQLSTATE
        const bad = await f.db.query("SELECT $1::uuid AS x", ["TOPSECRET-CAST-VALUE"]);
        assert.equal(bad.ok, false);
        if (!bad.ok) assert.ok(bad.error.message.includes("TOPSECRET-CAST-VALUE"));
      });
      const spans = await f.finish();
      const inserts = named(spans, "db INSERT");
      assert.equal(inserts.length, 2);
      const dupSpan = inserts.find((s) => s.attrs.some((a) => a.key === "db.response.status_code"));
      assert.ok(dupSpan);
      assert.equal(av(dupSpan, "db.response.status_code"), "23505");
      assert.equal(dupSpan.status, "UNSET");
      const sel = one(spans, "db SELECT");
      assert.equal(sel.status, "ERROR");
      assert.equal(sel.statusMessage, "SQLSTATE 22P02");
      assert.equal(av(sel, "db.response.status_code"), "22P02");
      assert.equal(dump(spans).includes("TOPSECRET-CAST-VALUE"), false);

      const text = JSON.stringify(f.boot.metrics.snapshot().families, bigintSafe);
      const fams = f.boot.metrics.snapshot().families;
      const dur = fams.find((x) => x.name === "fw_db_query_duration_seconds");
      const errs = fams.find((x) => x.name === "fw_db_query_errors_total");
      assert.ok(dur, text);
      assert.ok(errs, text);
      assert.deepEqual([...dur.labelNames], ["database", "query"]);
      const errSeries = errs.series.map((s) => `${s.labels["query"]}=${s.kind === "counter" ? s.value : "?"}`);
      assert.deepEqual(errSeries, ["SELECT=1"]); // the 23505 is not counted
    } finally {
      await f.dispose();
    }
  });

  it("tracing.database=false turns the spans off and leaves the metrics", async () => {
    const f = await fixture({ databaseSpans: false });
    try {
      await f.startHooks();
      assert.equal(f.rt.databaseTracing, false);
      await inRequest(f, async () => {
        await f.db.query("-- name: FindWidget :one\nSELECT id FROM widgets");
        await withTransaction(f.db, async (tx) => tx.execute("SELECT 1"), (e) => e);
      });
      const spans = await f.finish();
      assert.deepEqual(spans.map((s) => s.name), ["GET /x"]);
      const dur = f.boot.metrics.snapshot().families.find((x) => x.name === "fw_db_query_duration_seconds");
      assert.ok(dur);
      const queries = dur.series.map((s) => s.labels["query"]).sort();
      assert.deepEqual(queries, ["BEGIN", "COMMIT", "FindWidget", "SELECT"]);
    } finally {
      await f.dispose();
    }
  });
});

describe("use case span (contract 6.1, 5)", () => {
  it("one span per run with outcome attributes, nested statements and the trace context on the outbox rows", async () => {
    const f = await fixture();
    try {
      await f.startHooks();
      await inRequest(f, async () => {
        const res = await f.runner.run(createWidget(f), f.ctx, { id: "w1", name: "one", job: true });
        assert.ok(res.ok, JSON.stringify(res));
      });
      const spans = await f.finish();
      const root = one(spans, "GET /x");
      const uc = one(spans, "usecase create-widget");
      assert.equal(uc.kind, "INTERNAL");
      assert.equal(uc.parentSpanId, root.spanId);
      assert.equal(av(uc, "fw.usecase.outcome"), "committed");
      assert.equal(uc.status, "UNSET");
      const kids = childrenOf(spans, uc).map((s) => s.name);
      assert.deepEqual(kids, ["db BEGIN", "db InsertWidget", "db INSERT", "db INSERT", "db INSERT", "db COMMIT"]);

      const rows = await f.db.query("SELECT type, headers::text AS headers FROM outbox_messages ORDER BY type");
      assert.ok(rows.ok);
      const byType = new Map(rows.value.rows.map((r) => [String(r["type"]), r["headers"]]));
      for (const type of ["EVENT", "DISPATCH_JOB", "AUDIT_LOG"]) {
        const h = JSON.parse(String(byType.get(type))) as { traceparent: string; tracestate: string };
        assert.equal(h.traceparent, `00-${uc.traceId}-${uc.spanId}-01`);
        assert.match(h.tracestate, /^fw=t\d+/);
      }
    } finally {
      await f.dispose();
    }
  });

  it("a conflict retry is an event on the same span; a refusal is an outcome; an internal failure is an error without its text", async () => {
    const f = await fixture();
    try {
      await f.startHooks();
      await inRequest(f, async () => {
        const stale = await f.runner.run(createWidget(f, { staleOnce: true }), f.ctx, { id: "s1", name: "s" }, {
          conflict: retryOnConflict(3, 1),
        });
        assert.ok(stale.ok, JSON.stringify(stale));
        const refused = await f.runner.run(createWidget(f), f.ctx, { id: "r1", name: "refuse" });
        assert.equal(refused.ok, false);
        const internal = await f.runner.run(createWidget(f, { internal: true }), f.ctx, { id: "i1", name: "i" });
        assert.equal(internal.ok, false);
      });
      const spans = await f.finish();
      const ucs = named(spans, "usecase create-widget");
      assert.equal(ucs.length, 3);
      const [retried, refused, internal] = ucs as [CompletedSpan, CompletedSpan, CompletedSpan];
      assert.deepEqual(retried.events.map((e) => e.name), ["retry"]);
      assert.equal(retried.events[0]?.attrs.find((a) => a.key === "attempt")?.value.value, 1);
      assert.equal(retried.status, "UNSET");
      assert.equal(av(refused, "fw.usecase.outcome"), "business_rule");
      assert.equal(av(refused, "fw.usecase.code"), "NAME_TAKEN");
      assert.equal(refused.status, "UNSET");
      assert.equal(av(internal, "fw.usecase.outcome"), "internal");
      assert.equal(internal.status, "ERROR");
      assert.equal(internal.statusMessage, "the run failed");
      assert.equal(dump(spans).includes("TOPSECRET-INTERNAL"), false);
    } finally {
      await f.dispose();
    }
  });

  it("parallel use cases keep their own parents", async () => {
    const f = await fixture();
    try {
      await f.startHooks();
      await Promise.all(
        [0, 1, 2, 3, 4, 5].map((i) =>
          inRequest(
            f,
            async () => {
              const res = await f.runner.run(createWidget(f), f.ctx, { id: `p${i}`, name: `p${i}` });
              assert.ok(res.ok);
            },
            `GET /p${i}`,
          ),
        ),
      );
      const spans = await f.finish();
      for (let i = 0; i < 6; i++) {
        const root = one(spans, `GET /p${i}`);
        const uc = childrenOf(spans, root);
        assert.equal(uc.length, 1);
        assert.equal(uc[0]?.name, "usecase create-widget");
        assert.equal(uc[0]?.traceId, root.traceId);
        const kids = childrenOf(spans, uc[0]!);
        assert.equal(kids.length, 5);
        assert.ok(kids.every((k) => k.traceId === root.traceId));
      }
    } finally {
      await f.dispose();
    }
  });

  it("outside a trace nothing is added: no span, no headers, the plain insert", async () => {
    const f = await fixture();
    try {
      await f.startHooks();
      const res = await f.runner.run(createWidget(f), f.ctx, { id: "w9", name: "nine", job: true });
      assert.ok(res.ok);
      const rows = await f.db.query("SELECT count(*)::int AS n, count(headers)::int AS h FROM outbox_messages");
      assert.ok(rows.ok);
      assert.equal(rows.value.rows[0]?.["n"], 3);
      assert.equal(rows.value.rows[0]?.["h"], 0);
      assert.deepEqual(await f.finish(), []);
    } finally {
      await f.dispose();
    }
  });
});

// ---------------------------------------------------------------------------

function fakeTransport(script: Array<"connect" | number>): { transport: HttpTransport; seen: TransportRequest[] } {
  const seen: TransportRequest[] = [];
  let i = 0;
  return {
    seen,
    transport: {
      async send(req, meta) {
        seen.push(req);
        const step = script[i++] ?? 200;
        if (step === "connect") {
          return err({
            kind: "connect",
            service: meta.service,
            method: req.method,
            pathTemplate: meta.pathTemplate,
            message: "connect ECONNREFUSED 10.9.8.7:5432 TOPSECRET-ADDRESS",
          });
        }
        return ok<TransportResponse>({ status: step, headers: new Map(), body: new Uint8Array() });
      },
    },
  };
}

function billing(transport: HttpTransport): ServiceClient {
  return new ServiceClient({
    name: "billing",
    baseUrl: "https://billing.example.com/api",
    transport,
    retry: { maxAttempts: 3, initialBackoffMs: 1, maxBackoffMs: 2, retryOnStatuses: [503], maxRetryAfterMs: 10 },
    circuitBreaker: noCircuitBreaker(),
    sleep: async () => true,
  });
}

describe("outgoing call spans (contract 6.1)", () => {
  it("one CLIENT span per attempt; each attempt carries its own traceparent; an explicit one wins", async () => {
    const f = await fixture();
    try {
      await f.startHooks();
      const { transport, seen } = fakeTransport(["connect", 503, 200]);
      const client = billing(transport);
      await inRequest(f, async () => {
        const res = await client.post("/invoices/{id}", {
          pathParams: { id: "42" },
          query: { token: "QS-SECRET-VALUE" },
          json: { body: "BODY-SECRET" },
          idempotencyKey: "k1",
        });
        assert.ok(res.ok);
        const explicit = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
        await client.get("/ping", { traceparent: explicit });
        assert.equal(seen.at(-1)?.headers["traceparent"], explicit);
      });
      const spans = await f.finish();
      const root = one(spans, "GET /x");
      const attempts = named(spans, "POST billing");
      assert.equal(attempts.length, 3);
      for (const [i, s] of attempts.entries()) {
        assert.equal(s.kind, "CLIENT");
        assert.equal(s.parentSpanId, root.spanId);
        assert.equal(av(s, "fw.http.attempt"), i + 1);
        assert.equal(av(s, "fw.http.path"), "/invoices/{id}");
        assert.equal(av(s, "fw.http.service"), "billing");
        assert.equal(av(s, "http.request.method"), "POST");
        assert.equal(seen[i]?.headers["traceparent"], `00-${s.traceId}-${s.spanId}-01`);
      }
      assert.equal(attempts[0]?.status, "ERROR");
      assert.equal(attempts[0]?.statusMessage, "could not connect");
      assert.equal(attempts[1]?.status, "ERROR");
      assert.equal(attempts[1]?.statusMessage, "answered 503");
      assert.equal(av(attempts[1]!, "http.response.status_code"), 503);
      assert.equal(attempts[2]?.status, "UNSET");
      assert.equal(av(attempts[2]!, "http.request.resend_count"), 2);
      assert.equal(named(spans, "GET billing").length, 1);
      const all = dump(spans);
      for (const leak of ["TOPSECRET-ADDRESS", "10.9.8.7", "QS-SECRET-VALUE", "BODY-SECRET", "token=", "/invoices/42"]) {
        assert.equal(all.includes(leak), false, leak);
      }
    } finally {
      await f.dispose();
    }
  });

  it("sends no tracing headers and makes no span outside a trace", async () => {
    const { transport, seen } = fakeTransport([200]);
    const res = await billing(transport).get("/ping");
    assert.ok(res.ok);
    assert.equal(seen[0]?.headers["traceparent"], undefined);
    assert.equal(seen[0]?.headers["tracestate"], undefined);
  });
});

// ---------------------------------------------------------------------------

function signed(path: string, headers: Record<string, string>, body: string, secret = SECRET): Request {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: {
      "X-Logres-Signature": computeSignatureHex(secret, TS_HEADER, body),
      "X-Logres-Timestamp": TS_HEADER,
      ...headers,
    },
    body,
  });
}

function dispatchHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { "X-Dispatch-Job-Id": "dj_1", "X-Event-Type": "orders:billing:invoice:created", ...extra };
}

function receiverApp(f: Fixture, receivers: Receivers) {
  const app = compileApp({
    clock: f.clock,
    globalMiddleware: [traceMiddleware(f.rt.tracer, { application: "orders" })],
    routes: receivers.routes(),
  });
  assert.ok(app.ok, JSON.stringify(app));
  return app.value.handler;
}

function newReceivers(f: Fixture, gate: { requireSignature: boolean; withSecret: boolean }): Receivers {
  return new Receivers({
    application: "orders",
    gate: { ...(gate.withSecret ? { signingSecret: SECRET } : {}), requireSignature: gate.requireSignature, clock: f.clock },
    servicePrincipal: SVC,
    clock: f.clock,
    lockStore: memoryLockStore(f.clock).store,
  });
}

const INCOMING = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

describe("receiver spans (contract 5, 6.1, 7)", () => {
  it("a dispatch is a CONSUMER span inside the request, named by pattern and endpoint, with the result", async () => {
    const f = await fixture();
    try {
      await f.startHooks();
      const receivers = newReceivers(f, { requireSignature: true, withSecret: true });
      receivers.onDispatch("orders:billing:*", () => DispatchResults.ack());
      receivers.onDispatchNamed("partner", "orders:billing:invoice:created", () => DispatchResults.defer(5000));
      receivers.onDispatchNamed("partner", "orders:other:*", () => DispatchResults.reject("no thanks"));
      receivers.onDispatchNamed("partner", "orders:boom:*", () => {
        throw new Error("explosion TOPSECRET-THROW");
      });
      const handler = receiverApp(f, receivers);

      const r1 = await handler(signed("/fc/dispatch", dispatchHeaders({ traceparent: INCOMING }), "{}"), {});
      assert.equal(r1.status, 200);
      const r2 = await handler(signed("/fc/dispatch/partner", dispatchHeaders(), "{}"), {});
      assert.equal(r2.status, 200);
      const r3 = await handler(
        signed("/fc/dispatch/partner", dispatchHeaders({ "X-Event-Type": "orders:other:thing" }), "{}"),
        {},
      );
      assert.equal(r3.status, 422);
      const r4 = await handler(
        signed("/fc/dispatch/partner", dispatchHeaders({ "X-Event-Type": "orders:boom:thing", "X-Dispatch-Job-Id": "dj_9" }), "{}"),
        {},
      );
      assert.equal(r4.status, 503);

      const spans = await f.finish();
      const a = one(spans, "dispatch orders:billing:*");
      assert.equal(a.kind, "CONSUMER");
      assert.equal(a.traceId, "4bf92f3577b34da6a3ce929d0e0e4736");
      const reqA = spans.find((s) => s.spanId === a.parentSpanId);
      assert.equal(reqA?.name, "POST /fc/dispatch");
      assert.equal(reqA?.kind, "SERVER");
      assert.equal(reqA?.parentSpanId, "00f067aa0ba902b7");
      assert.equal(av(a, "fw.dispatch.result"), "ack");
      assert.equal(av(a, "fw.dispatch.job_id"), "dj_1");
      assert.equal(av(a, "fw.dispatch.event_type"), "orders:billing:invoice:created");
      assert.equal(av(a, "fw.client"), "_platform");
      assert.equal(av(a, "fw.principal"), "prn_0FAKEAPPSVC01");

      const b = one(spans, "dispatch partner orders:billing:invoice:created");
      assert.equal(av(b, "fw.dispatch.result"), "defer");
      const c = one(spans, "dispatch partner orders:other:*");
      assert.equal(av(c, "fw.dispatch.result"), "reject");
      assert.equal(c.status, "UNSET");
      const d = one(spans, "dispatch partner orders:boom:*");
      assert.equal(d.status, "ERROR");
      assert.equal(d.statusMessage, "the handler failed");
      assert.equal(av(d, "error.type"), "Error");
      assert.equal(dump(spans).includes("TOPSECRET-THROW"), false);
    } finally {
      await f.dispose();
    }
  });

  it("a scheduled job is a root that links to the request that delivered the firing, and outlives its 202", async () => {
    const f = await fixture();
    try {
      await f.startHooks();
      const receivers = newReceivers(f, { requireSignature: true, withSecret: true });
      let inJob: unknown;
      receivers.onScheduledJob("orders.sweep", async () => {
        inJob = activeSpan();
        await childSpan("INTERNAL", "sweep step", undefined, async () => {});
        return JobResults.success({ swept: 1 });
      });
      receivers.onScheduledJob("orders.fail", () => JobResults.failure("details TOPSECRET-JOB"));
      const handler = receiverApp(f, receivers);
      const envelope = (code: string, instance: string): string =>
        JSON.stringify({
          jobId: "j1",
          jobCode: code,
          instanceId: instance,
          firedAt: NOW_ISO,
          triggerKind: "CRON",
          tracksCompletion: false,
          concurrent: true,
        });
      const res = await handler(signed("/fc/scheduled-jobs", { traceparent: INCOMING }, envelope("orders.sweep", "i1")), {});
      assert.equal(res.status, 202);
      await receivers.drainBackground();
      const res2 = await handler(signed("/fc/scheduled-jobs", {}, envelope("orders.fail", "i2")), {});
      assert.equal(res2.status, 202);
      await receivers.drainBackground();
      assert.ok(inJob);

      const spans = await f.finish();
      const job = one(spans, "job orders.sweep");
      assert.equal(job.kind, "CONSUMER");
      assert.equal(job.parentSpanId, undefined);
      assert.notEqual(job.traceId, "4bf92f3577b34da6a3ce929d0e0e4736");
      const reqSpan = spans.find((s) => s.name === "POST /fc/scheduled-jobs" && s.traceId === "4bf92f3577b34da6a3ce929d0e0e4736");
      assert.ok(reqSpan);
      assert.deepEqual(job.links.map((l) => l.spanId), [reqSpan.spanId]);
      assert.equal(av(job, "fw.job.code"), "orders.sweep");
      assert.equal(av(job, "fw.job.instance_id"), "i1");
      assert.equal(av(job, "fw.job.outcome"), "success");
      assert.equal(job.status, "UNSET");
      assert.equal(one(spans, "sweep step").parentSpanId, job.spanId);

      const failed = one(spans, "job orders.fail");
      assert.equal(av(failed, "fw.job.outcome"), "failure");
      assert.equal(failed.status, "ERROR");
      assert.equal(failed.statusMessage, "the job failed");
      assert.equal(dump(spans).includes("TOPSECRET-JOB"), false);
    } finally {
      await f.dispose();
    }
  });

  it("honours the caller's sampled flag only for a verified delivery", async () => {
    // ratio 0: nothing is kept unless the caller keeps it and was verified
    const verified = await fixture({ ratio: "0" });
    try {
      await verified.startHooks();
      const receivers = newReceivers(verified, { requireSignature: true, withSecret: true });
      receivers.onDispatch("orders:billing:*", () => DispatchResults.ack());
      const handler = receiverApp(verified, receivers);
      const r = await handler(signed("/fc/dispatch", dispatchHeaders({ traceparent: INCOMING }), "{}"), {});
      assert.equal(r.status, 200);
      const spans = await verified.finish();
      assert.deepEqual(spans.map((s) => s.name).sort(), ["POST /fc/dispatch", "dispatch orders:billing:*"]);
    } finally {
      await verified.dispose();
    }

    const unsigned = await fixture({ ratio: "0" });
    try {
      await unsigned.startHooks();
      const receivers = newReceivers(unsigned, { requireSignature: false, withSecret: false });
      receivers.onDispatch("orders:billing:*", () => DispatchResults.ack());
      const handler = receiverApp(unsigned, receivers);
      const r = await handler(
        new Request("http://localhost/fc/dispatch", {
          method: "POST",
          headers: { ...dispatchHeaders({ traceparent: INCOMING }) },
          body: "{}",
        }),
        {},
      );
      assert.equal(r.status, 200);
      assert.deepEqual(await unsigned.finish(), []);
    } finally {
      await unsigned.dispose();
    }
  });
});

// ---------------------------------------------------------------------------

describe("loop, lock and client-turn spans (contract 6.1)", () => {
  it("a loop run is a root span; a skipped run makes none; a failing run is an error", async () => {
    const f = await fixture();
    try {
      await f.startHooks();
      let runs = 0;
      // started from inside a request: the loop must not become part of that trace
      await inRequest(f, async () => {
        f.boot.background.loop("sweep", { intervalMs: 20 }, async () => {
          runs++;
          await f.db.query("SELECT 1");
          if (runs === 2) throw new Error("kaboom TOPSECRET-LOOP");
        });
        f.boot.background.loop(
          "gated",
          {
            intervalMs: 20,
            gate: { run: async () => ({ kind: "skipped" as const, reason: "held" }) },
          },
          async () => {},
        );
        f.boot.background.startAll();
      });
      const deadline = Date.now() + 3000;
      while (runs < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      await f.boot.background.stopAll(1000);
      const spans = await f.finish();
      const loops = named(spans, "loop sweep");
      assert.ok(loops.length >= 3, `${loops.length} loop spans`);
      const request = one(spans, "GET /x");
      for (const l of loops) {
        assert.equal(l.kind, "INTERNAL");
        assert.equal(l.parentSpanId, undefined);
        assert.notEqual(l.traceId, request.traceId);
        assert.equal(av(l, "fw.loop"), "sweep");
      }
      const failed = loops.filter((l) => l.status === "ERROR");
      assert.equal(failed.length, 1);
      assert.equal(failed[0]?.statusMessage, "the run failed");
      assert.equal(av(failed[0]!, "error.type"), "Error");
      assert.equal(named(spans, "loop gated").length, 0);
      assert.equal(dump(spans).includes("TOPSECRET-LOOP"), false);
      const stmt = named(spans, "db SELECT")[0];
      assert.ok(stmt && loops.some((l) => l.spanId === stmt.parentSpanId));
    } finally {
      await f.dispose();
    }
  });

  it("a lock wait is a span only when the acquire waited, from its first refusal", async () => {
    const f = await fixture();
    try {
      await f.startHooks();
      const mem = memoryLockStore();
      const key = LockKey.service("orders.nightly");
      const first = await mem.store.tryAcquire(key, 60_000);
      assert.ok(first.ok && first.value.kind === "acquired");
      const held = first.ok && first.value.kind === "acquired" ? first.value.lease : undefined;
      await inRequest(f, async () => {
        const quick = await mem.store.acquire(LockKey.service("orders.free"), 60_000, 500);
        assert.ok(quick.ok && quick.value.kind === "acquired");
        setTimeout(() => void mem.store.release(held!), 40);
        const waited = await mem.store.acquire(key, 60_000, 2000);
        assert.ok(waited.ok && waited.value.kind === "acquired");
        const clientKey = LockKey.client(ClientId.of("acme"), "orders.nightly");
        const other = await mem.store.tryAcquire(clientKey, 60_000);
        assert.ok(other.ok && other.value.kind === "acquired");
        const timedOut = await mem.store.acquire(clientKey, 60_000, 30);
        assert.ok(timedOut.ok && timedOut.value.kind === "busy");
      });
      const spans = await f.finish();
      const root = one(spans, "GET /x");
      const svc = one(spans, "lock service");
      assert.equal(svc.kind, "INTERNAL");
      assert.equal(svc.parentSpanId, root.spanId);
      assert.equal(av(svc, "fw.lock.key"), "orders.nightly");
      assert.equal(av(svc, "fw.lock.acquired"), true);
      const cli = one(spans, "lock client");
      assert.equal(av(cli, "fw.lock.acquired"), false);
      assert.equal(spans.filter((s) => s.name.startsWith("lock ")).length, 2); // the free key made none
    } finally {
      await f.dispose();
    }
  });

  it("clientTurn makes the per-client span; TypeScript's each-client helper is in client-lifecycle, outside this lane", async () => {
    const f = await fixture();
    try {
      await f.startHooks();
      await inRequest(f, async () => {
        await clientTurn("acme", "corr-acme", async () => {
          await f.db.query("SELECT 1");
        });
        await clientTurn("beta", "corr-beta", async () => {});
      });
      const spans = await f.finish();
      const turns = named(spans, "client turn");
      assert.equal(turns.length, 2);
      assert.deepEqual(turns.map((t) => av(t, "fw.client")), ["acme", "beta"]);
      assert.equal(av(turns[0]!, "fw.correlation_id"), "corr-acme");
      assert.equal(one(spans, "db SELECT").parentSpanId, turns[0]!.spanId);
    } finally {
      await f.dispose();
    }
  });
});

// ---------------------------------------------------------------------------

describe("the whole tree, and what is never carried", () => {
  it("a signed delivery runs a use case that writes, then calls a service that fails once and succeeds", async () => {
    const f = await fixture();
    try {
      await f.startHooks();
      const { transport, seen } = fakeTransport(["connect", 200]);
      const client = billing(transport);
      // the use case needs a principal holding WRITE: grant it through the service principal
      const svcWithWrite: Principal = { ...SVC, permissions: [WRITE] };
      const withWrite = new Receivers({
        application: "orders",
        gate: { signingSecret: SECRET, requireSignature: true, clock: f.clock },
        servicePrincipal: svcWithWrite,
        clock: f.clock,
      });
      withWrite.onDispatch("orders:billing:invoice:created", async (ctx) => {
        const res = await f.runner.run(createWidget(f), ctx, { id: "e2e", name: "BOUND-NAME-777" });
        assert.ok(res.ok, JSON.stringify(res));
        const call = await client.post("/charge", {
          query: { card: "QS-4111" },
          json: { amount: 1 },
          idempotencyKey: "k-e2e",
          context: ctx,
        });
        assert.ok(call.ok);
        return DispatchResults.ack();
      });
      const handler = receiverApp(f, withWrite);
      const res = await handler(signed("/fc/dispatch", dispatchHeaders({ traceparent: INCOMING }), '{"v":"BODY-VALUE-1"}'), {});
      assert.equal(res.status, 200);
      assert.match(res.headers.get("traceparent") ?? "", /^00-4bf92f3577b34da6a3ce929d0e0e4736-/);

      const spans = await f.finish();
      // render the tree as "name > children" for one exact assertion
      const render = (s: CompletedSpan, depth = 0): string[] => [
        `${"  ".repeat(depth)}${s.kind} ${s.name}${s.status === "ERROR" ? " !" + s.statusMessage : ""}`,
        ...childrenOf(spans, s).flatMap((c) => render(c, depth + 1)),
      ];
      const top = spans.filter((s) => s.parentSpanId === "00f067aa0ba902b7");
      assert.equal(top.length, 1);
      assert.deepEqual(render(top[0]!), [
        "SERVER POST /fc/dispatch",
        "  CONSUMER dispatch orders:billing:invoice:created",
        "    INTERNAL usecase create-widget",
        "      CLIENT db BEGIN",
        "      CLIENT db InsertWidget",
        "      CLIENT db INSERT",
        "      CLIENT db INSERT",
        "      CLIENT db COMMIT",
        "    CLIENT POST billing !could not connect",
        "    CLIENT POST billing",
      ]);
      assert.equal(spans.length, 10);
      assert.ok(spans.every((s) => s.traceId === "4bf92f3577b34da6a3ce929d0e0e4736"));
      const dispatch = one(spans, "dispatch orders:billing:invoice:created");
      assert.equal(av(dispatch, "fw.dispatch.result"), "ack");
      const attempts = named(spans, "POST billing");
      assert.deepEqual(attempts.map((s) => seen.find((r) => r.headers["traceparent"]?.includes(s.spanId)) !== undefined), [true, true]);
      assert.equal(attempts.every((a) => a.parentSpanId === dispatch.spanId), true);

      // what a span never carries
      const all = dump(spans);
      for (const leak of ["BOUND-NAME-777", "BODY-VALUE-1", "QS-4111", "card=", "ECONNREFUSED", "10.9.8.7", "TOPSECRET", "/charge?"]) {
        assert.equal(all.includes(leak), false, `leaked ${leak}`);
      }
    } finally {
      await f.dispose();
    }
  });

  it("with tracing off nothing is exported and the behaviour is the same", async () => {
    const f = await fixture({ tracing: false });
    try {
      await f.startHooks();
      assert.equal(f.rt.queue, undefined);
      assert.equal(f.rt.tracer.isRecording(), false);
      const { transport, seen } = fakeTransport(["connect", 200]);
      const client = billing(transport);
      await inRequest(f, async () => {
        const res = await f.runner.run(createWidget(f), f.ctx, { id: "off", name: "off", job: true });
        assert.ok(res.ok);
        const call = await client.post("/charge", { idempotencyKey: "k" });
        assert.ok(call.ok);
        await withTransaction(f.db, async (tx) => tx.execute("SELECT 1"), (e) => e);
      });
      assert.deepEqual(await f.finish(), []);
      assert.equal(f.recorder.spans().length, 0);
      // ids still travel: the attempts carry a traceparent that is not sampled, as before any export
      assert.equal(seen.length, 2);
      assert.match(seen[0]?.headers["traceparent"] ?? "", /^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/);
      const rows = await f.db.query("SELECT count(*)::int AS n FROM widgets");
      assert.ok(rows.ok);
      assert.equal(rows.value.rows[0]?.["n"], 1);
      // the statements are still timed
      const dur = f.boot.metrics.snapshot().families.find((x) => x.name === "fw_db_query_duration_seconds");
      assert.ok(dur?.series.some((s) => s.labels["query"] === "COMMIT"));
    } finally {
      await f.dispose();
    }
  });

  it("the seam costs nothing to speak of and changes nothing without an active span", () => {
    assert.equal(activeSpan(), undefined);
    assert.equal(startChildSpan("INTERNAL", "x"), undefined);
    const seen: unknown[] = [];
    const r = childSpan("INTERNAL", "x", { a: 1 }, (s) => {
      seen.push(s);
      return 42;
    });
    assert.equal(r, 42);
    assert.deepEqual(seen, [undefined]);
    return childSpan("INTERNAL", "x", undefined, async () => 7).then((v) => {
      assert.equal(v, 7);
      assert.equal(withoutActiveSpan(() => activeSpan()), undefined);
    });
  });

  it("a Tracer from another package builds on the same storage (current/withSpan still agree)", async () => {
    const tracer = Tracer.noop(FakeClock.atIso(NOW_ISO));
    await tracer.inRoot(SpanKind.SERVER, "GET /y", undefined, async () => {
      assert.ok(activeSpan());
      const inner = startChildSpan("INTERNAL", "inner");
      assert.ok(inner);
      inner.end();
    });
    assert.equal(activeSpan(), undefined);
  });
});
