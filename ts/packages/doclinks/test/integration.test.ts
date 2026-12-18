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
  instantFromMillis,
  instantToMillis,
  ok,
  useCaseName,
  type Boot,
  type Context,
  type Logger,
  type Metrics,
  type Result,
} from "@seroni/core";
import { runMigrations, withTransaction, type Db } from "@seroni/db";
import { TestClient, compileApp, type CompiledHttpApp, type HttpMiddleware } from "@seroni/http";
import {
  ObjectStores,
  ObjectStoresModule,
  memoryStore,
  objectStoreRoutes,
  storeFailureError,
  unsupportedError,
  type ObjectStore,
  type ObjectStoreError,
} from "@seroni/objectstore";
import { PARTITIONS_MIGRATION_SET, buildPartitions, type Partitions } from "@seroni/partitions";
import {
  KeyResolvers,
  MemoryRateLimiter,
  createRateLimitPolicy,
  rateLimitMiddleware,
} from "@seroni/ratelimit";
import {
  FakeClock,
  acquireTestPostgres,
  createIsolatedDatabase,
  type IsolatedDatabase,
} from "@seroni/testing";
import {
  Tracer,
  findSpanAttr,
  traceMiddleware,
  type CompletedSpan,
} from "@seroni/trace";
import {
  Events,
  Grant,
  OUTBOX_MIGRATION_SET,
  UseCaseRunner,
  auditNone,
  emit,
  type DomainEvent,
  type UseCase,
} from "@seroni/usecase";
import {
  DOCLINKS_MIGRATION_SET,
  InvalidLinkReason,
  LinkOutcome,
  MAX_EXPIRY_MS,
  MAX_USES_LIMIT,
  MIN_EXPIRY_MS,
  REDIRECT_EXPIRY_MS,
  RefusalReason,
  Revocation,
  TABLE_NAME,
  doclinkstest,
  documentLinksModule,
  table,
  type ClientGate,
  type ClientPrefixFn,
  type Document,
  type DocumentLink,
  type LinkOptions,
  type Links,
  type RefusalPageFn,
} from "../src/index.ts";

const BASE_URL = "https://app.example.test";
const INVOICE_KEY = "clients/acme/invoices/inv-1.pdf";
const T0_ISO = "2026-12-04T12:00:00.000Z";

interface LogEntry {
  readonly level: string;
  readonly msg: string;
  readonly fields?: Readonly<Record<string, unknown>>;
}

function captureLogger(): { readonly logger: Logger; readonly entries: LogEntry[]; text(): string } {
  const entries: LogEntry[] = [];
  const push = (
    level: string,
    msg: string,
    fields?: Readonly<Record<string, unknown>>,
  ): void => {
    entries.push({ level, msg, ...(fields !== undefined ? { fields } : {}) });
  };
  const logger: Logger = {
    debug: (m, f) => push("debug", m, f),
    info: (m, f) => push("info", m, f),
    warn: (m, f) => push("warn", m, f),
    error: (m, f) => push("error", m, f),
  };
  return {
    logger,
    entries,
    text: () => JSON.stringify(entries),
  };
}

function getCounterValue(
  metrics: Metrics,
  name: string,
  labels: Readonly<Record<string, string>> = {},
): number {
  const fam = metrics.snapshot().families.find((f) => f.name === name);
  if (!fam) return 0;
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
  return 0;
}

function makeCtx(client: string, corr = "corr-1", principal?: string): Context {
  return createContext({
    client: ClientId.of(client),
    correlation: CorrelationId.of(corr),
    ...(principal !== undefined
      ? {
          principal: {
            id: PrincipalId.of(principal),
            kind: "user" as const,
            permissions: [],
          },
        }
      : {}),
  });
}

let pgAdminUrl = "";
let pgRelease: () => void = () => {};

interface RigOptions {
  readonly env?: Readonly<Record<string, string>>;
  readonly declareAuthBaseUrl?: boolean;
  readonly clientPrefix?: ClientPrefixFn;
  readonly clients?: ClientGate;
  readonly refusalPage?: RefusalPageFn;
  readonly rateLimitBurst?: number;
  readonly extraStores?: Readonly<Record<string, (boot: Boot, name: string) => ObjectStore>>;
  readonly noTable?: boolean;
  readonly noLimit?: boolean;
  readonly noStores?: boolean;
  readonly noDb?: boolean;
}

interface Rig {
  readonly iso: IsolatedDatabase;
  readonly db: Db;
  readonly clock: FakeClock;
  readonly boot: Boot;
  readonly stores: ObjectStores;
  readonly partitions: Partitions;
  readonly links: Links;
  readonly app: CompiledHttpApp;
  readonly client: TestClient;
  readonly runner: UseCaseRunner;
  readonly events: Events;
  readonly logs: ReturnType<typeof captureLogger>;
  readonly capturedSpans: readonly CompletedSpan[];
  put(key: string, content: string, storeName?: string): Promise<void>;
  createAndCommit(
    ctx: Context,
    doc: Document,
    reference: string,
    opts?: LinkOptions,
  ): Promise<DocumentLink>;
  revoke(ctx: Context, which: Revocation): Promise<void>;
  close(): Promise<void>;
}

async function buildRig(opts: RigOptions = {}): Promise<
  Result<Rig, { readonly problems: readonly { readonly message: string; readonly key?: string }[] }>
> {
  const iso = await createIsolatedDatabase(pgAdminUrl);
  const clock = FakeClock.atIso(T0_ISO);
  const logs = captureLogger();

  const envMap = new Map<string, string>([
    ["APP_ENV", "test"],
    ["DOCUMENT_LINKS_PUBLIC_BASE_URL", BASE_URL],
    ["OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL", BASE_URL],
  ]);
  for (const [k, v] of Object.entries(opts.env ?? {})) {
    envMap.set(k, v);
  }

  const declaring = App.declare({
    name: "doclinks-test",
    clock,
    logger: logs.logger,
    env: { get: (k) => envMap.get(k) },
    fs: {
      readText: async () => ({ ok: false, error: "not-found" }),
      readBytes: async () => ({ ok: false, error: "not-found" }),
      listFiles: async () => ({ ok: false, error: "not-found" }),
      exists: async () => false,
    },
  });

  if (opts.declareAuthBaseUrl) {
    const { Setting } = await import("@seroni/core");
    declaring.module({
      id: "auth",
      declare(d) {
        d.setting(Setting.string("auth.public-base-url", "Auth public base URL").optional());
      },
    });
  }

  const objDeclared = declaring.module(ObjectStoresModule);
  const dlDeclared = declaring.module(
    documentLinksModule(
      opts.clientPrefix !== undefined ? { clientPrefix: opts.clientPrefix } : undefined,
    ),
  );

  const cfgRes = await declaring.configure();
  if (!cfgRes.ok) {
    await iso.drop();
    return err({ problems: cfgRes.error.problems });
  }
  const boot = cfgRes.value.boot;

  const migRes = await runMigrations(iso.db, [
    PARTITIONS_MIGRATION_SET,
    OUTBOX_MIGRATION_SET,
    DOCLINKS_MIGRATION_SET,
  ]);
  if (!migRes.ok) {
    await iso.drop();
    return err({ problems: migRes.error.problems });
  }

  const partTables = opts.noTable ? [] : [table()];
  const partRes = await buildPartitions({
    databases: iso.db,
    tables: partTables,
    boot,
  });
  if (!partRes.ok) {
    await iso.drop();
    return err({ problems: partRes.error.problems });
  }
  const parts = partRes.value;

  const storesBuilder = ObjectStores.builder()
    .declared(objDeclared)
    .store("invoices", memoryStore({ clock }))
    .defaultStore("invoices");
  for (const [name, factory] of Object.entries(opts.extraStores ?? {})) {
    storesBuilder.store(name, (b, n) => ok(factory(b, n)));
  }
  const storesRes = await storesBuilder.build(boot);
  if (!storesRes.ok) {
    await iso.drop();
    return err({ problems: storesRes.error.problems });
  }
  const stores = storesRes.value;

  const burst = opts.rateLimitBurst ?? 100;
  const limiter = MemoryRateLimiter.create(
    "doclinks-test",
    createRateLimitPolicy(burst, 1_000_000_000n, burst),
    { clock },
  );
  const limitMw: HttpMiddleware = rateLimitMiddleware({
    limiter,
    keyResolver: KeyResolvers.clientAddress(),
    metrics: boot.metrics,
    logger: boot.logger,
  });

  // the `no*` options leave out what `build` requires, to see it refuse: hence the cast
  const linksRes = await dlDeclared.build(boot, {
    ...(opts.noDb ? {} : { db: iso.db }),
    partitions: parts,
    ...(opts.noStores ? {} : { stores }),
    ...(opts.noLimit ? {} : { limit: limitMw }),
    ...(opts.clients !== undefined ? { clients: opts.clients } : {}),
    ...(opts.refusalPage !== undefined ? { refusalPage: opts.refusalPage } : {}),
  } as Parameters<typeof dlDeclared.build>[1]);
  if (!linksRes.ok) {
    await iso.drop();
    return err({ problems: linksRes.error.problems });
  }
  const links = linksRes.value;

  const capturedSpans: CompletedSpan[] = [];
  const tracerRes = Tracer.create({
    clock,
    sampleRatio: 1.0,
    sink: (spans) => {
      capturedSpans.push(...spans);
    },
  });
  assert.ok(tracerRes.ok);
  const tracer = tracerRes.value;

  const appRes = compileApp({
    routes: [...objectStoreRoutes(stores), ...links.routes()],
    globalMiddleware: [traceMiddleware(tracer)],
    clock,
    ids: boot.ids,
    metrics: boot.metrics,
    logger: boot.logger,
  });
  assert.ok(appRes.ok);
  const app = appRes.value;
  const client = new TestClient(app);

  const runner = new UseCaseRunner({
    db: iso.db,
    clock,
    ids: boot.ids,
    metrics: boot.metrics,
    logger: boot.logger,
  });
  const events = new Events(boot.ids, clock);

  const put = async (key: string, content: string, storeName = "invoices"): Promise<void> => {
    const s = stores.get(storeName);
    assert.ok(s !== undefined);
    const res = await s.putObject(key, new TextEncoder().encode(content), "application/pdf");
    assert.ok(res.ok);
  };

  const createAndCommit = async (
    ctx: Context,
    doc: Document,
    reference: string,
    linkOpts?: LinkOptions,
  ): Promise<DocumentLink> => {
    let created: DocumentLink | undefined;
    const uc: UseCase<Record<string, never>, DomainEvent> = {
      name: useCaseName("issue-document"),
      auditData: auditNone(),
      authorize: () => ok(Grant.public()),
      async execute(cx) {
        const res = links.newLink(cx, doc, reference, linkOpts);
        assert.ok(res.ok, res.ok ? "" : res.error.message);
        created = res.value;
        const ev = events.of(cx, eventTypeCode("billing:invoice:invoice:issued"), reference, {
          linkId: res.value.id,
        });
        return ok(res.value.addTo(emit(ev)));
      },
    };
    const runRes = await runner.run(uc, ctx, {});
    assert.ok(runRes.ok, runRes.ok ? "" : runRes.error.message);
    assert.ok(created !== undefined);
    return created;
  };

  const revoke = async (ctx: Context, which: Revocation): Promise<void> => {
    const uc: UseCase<Record<string, never>, DomainEvent> = {
      name: useCaseName("revoke-doc"),
      auditData: auditNone(),
      authorize: () => ok(Grant.public()),
      async execute(cx) {
        const stepRes = links.revoke(cx, which);
        assert.ok(stepRes.ok);
        const ev = events.of(cx, eventTypeCode("billing:invoice:invoice:revoked"), "1", {});
        return ok(stepRes.value.addTo(emit(ev)));
      },
    };
    const r = await runner.run(uc, ctx, {});
    assert.ok(r.ok);
  };

  return ok({
    iso,
    db: iso.db,
    clock,
    boot,
    stores,
    partitions: parts,
    links,
    app,
    client,
    runner,
    events,
    logs,
    capturedSpans,
    put,
    createAndCommit,
    revoke,
    async close() {
      await stores.close();
      await iso.drop();
    },
  });
}

describe("doclinks integration (PostgreSQL 18 + HTTP + ObjectStore)", () => {
  before(async () => {
    const pg = await acquireTestPostgres();
    pgAdminUrl = pg.baseUrl;
    pgRelease = pg.release;
  });

  after(() => {
    pgRelease();
  });

  it("reports every start-up problem at once", async () => {
    const res = await buildRig({
      env: {
        DOCUMENT_LINKS_PUBLIC_BASE_URL: "ftp://files.example.test",
        DOCUMENT_LINKS_PATH: "/links/",
      },
      clientPrefix: (c) => `clients/${c}`,
      noTable: true,
      noLimit: true,
      noStores: true,
      noDb: true,
    });
    assert.equal(res.ok, false);
    const joined = res.error.problems.map((p) => `${p.key ?? ""}: ${p.message}`).join("\n");
    for (const expected of [
      "document-links.public-base-url",
      "must be an https URL",
      "document-links.path",
      "no rate limit",
      "build needs the database fw_document_links",
      "fw_document_links is not registered with the partition manager",
      "no object stores",
      "must answer a prefix that ends with /",
    ]) {
      assert.ok(joined.includes(expected), `expected '${expected}' in:\n${joined}`);
    }
  });

  it("validates base URL rules and falls back to auth.public-base-url", async () => {
    // Missing base URL
    const missing = await buildRig({ env: { DOCUMENT_LINKS_PUBLIC_BASE_URL: "" } });
    assert.equal(missing.ok, false);
    assert.ok(missing.error.problems.some((p) => p.message.includes("no public base URL")));

    // Query in base URL
    const withQuery = await buildRig({
      env: { DOCUMENT_LINKS_PUBLIC_BASE_URL: "https://app.example.test/?x=1" },
    });
    assert.equal(withQuery.ok, false);
    assert.ok(withQuery.error.problems.some((p) => p.message.includes("without user, query or fragment")));

    // http refused outside local/test
    const prodHttp = await buildRig({
      env: {
        APP_ENV: "prod",
        DOCUMENT_LINKS_PUBLIC_BASE_URL: "http://app.example.test",
        OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL: "https://app.example.test",
        OBJECT_STORES_SIGNED_URLS_KEY:
          "k1:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
      },
    });
    assert.equal(prodHttp.ok, false);
    assert.ok(prodHttp.error.problems.some((p) => p.message.includes("must be https")));

    // Fallback to auth.public-base-url when declared
    const fallback = await buildRig({
      declareAuthBaseUrl: true,
      env: {
        DOCUMENT_LINKS_PUBLIC_BASE_URL: "",
        AUTH_PUBLIC_BASE_URL: "https://auth.example.test/",
      },
    });
    assert.ok(fallback.ok);
    try {
      const linkRes = fallback.value.links.newLink(
        makeCtx("acme"),
        { store: "invoices", key: INVOICE_KEY },
        "ref:1",
      );
      assert.ok(linkRes.ok);
      assert.ok(linkRes.value.url().startsWith("https://auth.example.test/document-links/dl_"));
    } finally {
      await fallback.value.close();
    }
  });

  it("supports custom route path and custom client prefix", async () => {
    const rigRes = await buildRig({
      env: {
        DOCUMENT_LINKS_PATH: "/d",
        DOCUMENT_LINKS_PUBLIC_BASE_URL: `${BASE_URL}/`,
      },
      clientPrefix: (c) => `tenants/${c}/docs/`,
    });
    assert.ok(rigRes.ok);
    const rig = rigRes.value;
    try {
      const acme = makeCtx("acme");
      const bad = rig.links.newLink(acme, { store: "invoices", key: INVOICE_KEY }, "r");
      assert.equal(bad.ok, false);
      assert.equal(bad.error.reason, InvalidLinkReason.KEY_OUTSIDE_CLIENT);

      await rig.put("tenants/acme/docs/a.pdf", "hello pdf");
      const link = await rig.createAndCommit(
        acme,
        { store: "invoices", key: "tenants/acme/docs/a.pdf" },
        "r",
      );
      assert.ok(link.url().startsWith(`${BASE_URL}/d/dl_`));
      const ans = await doclinkstest.visit(rig.client, link.url());
      assert.equal(ans.status, 303);
    } finally {
      await rig.close();
    }
  });

  it("creates links atomically in a use case, redirects to fresh 1-min signed URLs, tracks uses, metrics, traces, and never logs secrets", async () => {
    const rigRes = await buildRig();
    assert.ok(rigRes.ok);
    const rig = rigRes.value;
    try {
      await rig.put(INVOICE_KEY, "%PDF invoice");
      const acme = makeCtx("acme", "corr-issue-1", "usr_ann");
      const link = await rig.createAndCommit(
        acme,
        { store: "invoices", key: INVOICE_KEY, downloadAs: "invoice-2026-11.pdf" },
        "invoice:inv-1",
        { expiresMs: 30 * 24 * 60 * 60 * 1000 },
      );

      assert.ok(link.url().startsWith(`${BASE_URL}/document-links/${link.id}?k=`));
      assert.deepEqual(doclinkstest.find(`Click: <a href="${link.url()}">invoice</a>`), [
        link.url(),
      ]);

      const recsRes = await doclinkstest.records(rig.db);
      assert.ok(recsRes.ok);
      assert.equal(recsRes.value.length, 1);
      const rec = recsRes.value[0]!;
      assert.equal(rec.id, link.id);
      assert.equal(rec.clientId, "acme");
      assert.equal(rec.store, "invoices");
      assert.equal(rec.objectKey, INVOICE_KEY);
      assert.equal(rec.downloadName, "invoice-2026-11.pdf");
      assert.equal(rec.reference, "invoice:inv-1");
      assert.equal(rec.createdAt, instantFromMillis(Date.parse(T0_ISO)));
      assert.equal(
        rec.expiresAt,
        instantFromMillis(Date.parse(T0_ISO) + 30 * 24 * 60 * 60 * 1000),
      );
      assert.equal(rec.maxUses, undefined);
      assert.equal(rec.uses, 0);
      assert.equal(rec.firstUsedAt, undefined);
      assert.equal(rec.lastUsedAt, undefined);
      assert.equal(rec.revokedAt, undefined);
      assert.equal(rec.principalId, "usr_ann");
      assert.equal(rec.correlationId, "corr-issue-1");

      // Advance clock 1h and visit with extra analytics query params and ignored auth headers
      rig.clock.advanceMs(60 * 60 * 1000);
      const firstUseTime = rig.clock.now();
      const visit1 = await doclinkstest.visitWith(rig.client, {
        url: `${link.url()}&utm_source=mail`,
        headers: {
          Cookie: "session=should-be-ignored",
          Authorization: "Bearer should-be-ignored",
        },
      });
      assert.equal(visit1.status, 303);
      assert.equal(visit1.body.byteLength, 0);
      assert.equal(visit1.headers.get("Cache-Control"), "private, no-store");
      assert.equal(visit1.headers.get("Referrer-Policy"), "no-referrer");
      assert.equal(visit1.headers.get("X-Robots-Tag"), "noindex, nofollow");
      assert.equal(visit1.headers.get("X-Content-Type-Options"), "nosniff");
      assert.ok(visit1.location !== undefined);
      assert.ok(visit1.location.startsWith(`${BASE_URL}/object-stores/invoices?`));

      const locUrl = new URL(visit1.location);
      const expectedExp = Math.floor((instantToMillis(firstUseTime) + REDIRECT_EXPIRY_MS) / 1000);
      assert.equal(locUrl.searchParams.get("exp"), String(expectedExp));

      // Follow the signed URL to fetch the document
      const docResp = await doclinkstest.visit(rig.client, visit1.location);
      assert.equal(docResp.status, 200);
      assert.equal(new TextDecoder().decode(docResp.body), "%PDF invoice");
      assert.equal(
        docResp.headers.get("Content-Disposition"),
        'attachment; filename="invoice-2026-11.pdf"',
      );

      // Second visit 1s later gets a fresh distinct signed URL
      rig.clock.advanceMs(1000);
      const secondUseTime = rig.clock.now();
      const visit2 = await doclinkstest.visit(rig.client, link.url());
      assert.equal(visit2.status, 303);
      assert.notEqual(visit2.location, visit1.location);

      const recs2 = await doclinkstest.records(rig.db);
      assert.ok(recs2.ok);
      assert.equal(recs2.value[0]!.uses, 2);
      assert.equal(recs2.value[0]!.firstUsedAt, firstUseTime);
      assert.equal(recs2.value[0]!.lastUsedAt, secondUseTime);

      // Metrics check
      assert.equal(getCounterValue(rig.boot.metrics, "fw_document_links_created_total"), 1);
      assert.equal(
        getCounterValue(rig.boot.metrics, "fw_document_links_requests_total", {
          outcome: LinkOutcome.REDIRECTED,
          reason: "",
        }),
        2,
      );

      // Tracing check: span attributes set, no secret anywhere
      const spans = rig.capturedSpans;
      const linkSpan = spans.find(
        (s) => findSpanAttr(s, "fw.document_link.id")?.kind === "string",
      );
      assert.ok(linkSpan !== undefined);
      assert.deepEqual(findSpanAttr(linkSpan, "fw.document_link.id"), {
        kind: "string",
        value: link.id,
      });
      assert.deepEqual(findSpanAttr(linkSpan, "fw.document_link.outcome"), {
        kind: "string",
        value: LinkOutcome.REDIRECTED,
      });

      const secret = link.url().slice(link.url().indexOf("?k=") + 3);
      const allLogs = rig.logs.text();
      assert.ok(!allLogs.includes(secret), "secret must never appear in logs");
      assert.ok(!allLogs.includes(visit1.location), "signed URL must never appear in logs");
      assert.ok(!allLogs.includes(INVOICE_KEY), "object key must never appear in logs");
      assert.ok(!JSON.stringify(spans).includes(secret), "secret must never appear on spans");
    } finally {
      await rig.close();
    }
  });

  it("refuses invalid link creation and revocation arguments without leaking values", async () => {
    const unsignableStore: ObjectStore = {
      name: "readonly",
      put: async () => ok(undefined),
      putObject: async () => ok(undefined),
      get: async () => ok(undefined),
      getObject: async () => ok(undefined),
      delete: async () => ok(undefined),
    };
    const rigRes = await buildRig({
      extraStores: { readonly: () => unsignableStore },
    });
    assert.ok(rigRes.ok);
    const rig = rigRes.value;
    try {
      const acme = makeCtx("acme");
      const platform = makeCtx("_platform");

      const check = (
        res: Result<unknown, { readonly reason: string; readonly message: string }>,
        wantReason: string,
        secretNeedle?: string,
      ): void => {
        assert.equal(res.ok, false);
        assert.equal(res.error.reason, wantReason);
        if (secretNeedle) {
          assert.ok(!res.error.message.includes(secretNeedle));
        }
      };

      check(
        rig.links.newLink(platform, { store: "invoices", key: INVOICE_KEY }, "ref"),
        InvalidLinkReason.NO_CLIENT,
      );
      check(
        rig.links.newLink(acme, { store: "missing-store", key: INVOICE_KEY }, "ref"),
        InvalidLinkReason.UNKNOWN_STORE,
        "missing-store",
      );
      check(
        rig.links.newLink(acme, { store: "readonly", key: INVOICE_KEY }, "ref"),
        InvalidLinkReason.CANNOT_SIGN,
        "readonly",
      );
      check(
        rig.links.newLink(acme, { store: "invoices", key: "../escape" }, "ref"),
        InvalidLinkReason.INVALID_KEY,
        "escape",
      );
      check(
        rig.links.newLink(acme, { store: "invoices", key: "clients/acme2/inv.pdf" }, "ref"),
        InvalidLinkReason.KEY_OUTSIDE_CLIENT,
        "acme2",
      );
      check(
        rig.links.newLink(
          acme,
          { store: "invoices", key: INVOICE_KEY, downloadAs: "bad/name.pdf" },
          "ref",
        ),
        InvalidLinkReason.INVALID_DOWNLOAD_NAME,
        "bad/name.pdf",
      );
      check(
        rig.links.newLink(acme, { store: "invoices", key: INVOICE_KEY }, ""),
        InvalidLinkReason.INVALID_REFERENCE,
      );
      check(
        rig.links.newLink(acme, { store: "invoices", key: INVOICE_KEY }, "ref\x00bad"),
        InvalidLinkReason.INVALID_REFERENCE,
        "bad",
      );
      check(
        rig.links.newLink(acme, { store: "invoices", key: INVOICE_KEY }, "ref", {
          expiresMs: MIN_EXPIRY_MS - 1,
        }),
        InvalidLinkReason.INVALID_EXPIRY,
      );
      check(
        rig.links.newLink(acme, { store: "invoices", key: INVOICE_KEY }, "ref", {
          expiresMs: MAX_EXPIRY_MS + 1,
        }),
        InvalidLinkReason.INVALID_EXPIRY,
      );
      check(
        rig.links.newLink(acme, { store: "invoices", key: INVOICE_KEY }, "ref", { maxUses: 0 }),
        InvalidLinkReason.INVALID_MAX_USES,
      );
      check(
        rig.links.newLink(acme, { store: "invoices", key: INVOICE_KEY }, "ref", {
          maxUses: MAX_USES_LIMIT + 1,
        }),
        InvalidLinkReason.INVALID_MAX_USES,
      );
      check(
        rig.links.newLink(acme, { store: "invoices", key: INVOICE_KEY }, "ref", {
          maxUses: 1.5,
        }),
        InvalidLinkReason.INVALID_MAX_USES,
      );

      // Revocation validation
      check(
        rig.links.revoke(platform, Revocation.byReference("ref")),
        InvalidLinkReason.NO_CLIENT,
      );
      check(
        rig.links.revoke(acme, Revocation.byId("not-an-id")),
        InvalidLinkReason.INVALID_ID,
        "not-an-id",
      );
      check(
        rig.links.revoke(acme, Revocation.byReference("")),
        InvalidLinkReason.INVALID_REFERENCE,
      );
    } finally {
      await rig.close();
    }
  });

  it("writes links in a caller-owned transaction and refuses foreign links", async () => {
    const rig1Res = await buildRig();
    const rig2Res = await buildRig();
    assert.ok(rig1Res.ok && rig2Res.ok);
    const rig1 = rig1Res.value;
    const rig2 = rig2Res.value;
    try {
      await rig1.put(INVOICE_KEY, "pdf-direct");
      const acme = makeCtx("acme");
      const link1Res = rig1.links.newLink(acme, { store: "invoices", key: INVOICE_KEY }, "direct:1");
      const link2Res = rig2.links.newLink(acme, { store: "invoices", key: INVOICE_KEY }, "direct:2");
      assert.ok(link1Res.ok && link2Res.ok);

      // Write link1 inside a committed transaction
      const txRes = await withTransaction(
        rig1.db,
        (tx) => rig1.links.write(tx, link1Res.value),
        (dbErr) => ({ kind: "database" as const, id: link1Res.value.id, dbError: dbErr, message: dbErr.message }),
      );
      assert.ok(txRes.ok);

      const ans = await doclinkstest.visit(rig1.client, link1Res.value.url());
      assert.equal(ans.status, 303);

      // Foreign link refused
      const foreignRes = await withTransaction(
        rig1.db,
        (tx) => rig1.links.write(tx, link2Res.value),
        (dbErr) => ({ kind: "database" as const, id: link2Res.value.id, dbError: dbErr, message: dbErr.message }),
      );
      assert.equal(foreignRes.ok, false);
      assert.equal(foreignRes.error.kind, "foreign-link");
    } finally {
      await rig1.close();
      await rig2.close();
    }
  });

  it("enforces expiry boundary, one-time use limit, and concurrent use race", async () => {
    const rigRes = await buildRig();
    assert.ok(rigRes.ok);
    const rig = rigRes.value;
    try {
      await rig.put(INVOICE_KEY, "pdf-limits");
      const acme = makeCtx("acme");

      // Expiry boundary
      const expLink = await rig.createAndCommit(
        acme,
        { store: "invoices", key: INVOICE_KEY },
        "invoice:exp",
        { expiresMs: MIN_EXPIRY_MS },
      );
      rig.clock.advanceMs(MIN_EXPIRY_MS - 1);
      assert.equal((await doclinkstest.visit(rig.client, expLink.url())).status, 303);
      rig.clock.advanceMs(1); // exactly at expires_at -> refused!
      const expiredAns = await doclinkstest.visit(rig.client, expLink.url());
      assert.equal(doclinkstest.refused(expiredAns), true);

      // One-time use limit with 5 concurrent visits
      const oneUseLink = await rig.createAndCommit(
        acme,
        { store: "invoices", key: INVOICE_KEY },
        "invoice:once",
        { maxUses: 1 },
      );
      const parallel = await Promise.all(
        Array.from({ length: 5 }, () => doclinkstest.visit(rig.client, oneUseLink.url())),
      );
      const redirects = parallel.filter((a) => a.status === 303);
      const refusals = parallel.filter((a) => doclinkstest.refused(a));
      assert.equal(redirects.length, 1);
      assert.equal(refusals.length, 4);

      const recsRes = await doclinkstest.records(rig.db);
      assert.ok(recsRes.ok);
      const oneRec = recsRes.value.find((r) => r.id === oneUseLink.id);
      assert.ok(oneRec !== undefined);
      assert.equal(oneRec.uses, 1);

      // Subsequent visit is refused with used_up
      const afterUsed = await doclinkstest.visit(rig.client, oneUseLink.url());
      assert.equal(doclinkstest.refused(afterUsed), true);
      assert.ok(
        getCounterValue(rig.boot.metrics, "fw_document_links_requests_total", {
          outcome: LinkOutcome.REFUSED,
          reason: RefusalReason.USED_UP,
        }) >= 1,
      );
    } finally {
      await rig.close();
    }
  });

  it("revokes by id and reference with client isolation and same-plan replacement order", async () => {
    const rigRes = await buildRig();
    assert.ok(rigRes.ok);
    const rig = rigRes.value;
    try {
      await rig.put(INVOICE_KEY, "acme-pdf");
      await rig.put("clients/beta/invoices/inv-1.pdf", "beta-pdf");

      const acme = makeCtx("acme", "corr-a1");
      const beta = makeCtx("beta", "corr-b1");

      const a1 = await rig.createAndCommit(acme, { store: "invoices", key: INVOICE_KEY }, "invoice:1");
      const a2 = await rig.createAndCommit(acme, { store: "invoices", key: INVOICE_KEY }, "invoice:2");
      const b1 = await rig.createAndCommit(
        beta,
        { store: "invoices", key: "clients/beta/invoices/inv-1.pdf" },
        "invoice:1",
      );

      // Beta cannot revoke Acme's link by id or by shared reference
      await rig.revoke(beta, Revocation.byId(a1.id));
      assert.equal((await doclinkstest.visit(rig.client, a1.url())).status, 303);
      assert.equal(getCounterValue(rig.boot.metrics, "fw_document_links_revoked_total"), 0);

      // Acme revokes a2 by id
      await rig.revoke(makeCtx("acme", "corr-revoke-id"), Revocation.byId(a2.id));
      assert.equal(doclinkstest.refused(await doclinkstest.visit(rig.client, a2.url())), true);
      assert.equal(getCounterValue(rig.boot.metrics, "fw_document_links_revoked_total"), 1);

      // Same-plan replacement: revoke old "invoice:1" links, then create a new one under "invoice:1"
      let replacement: DocumentLink | undefined;
      const replaceUc: UseCase<Record<string, never>, DomainEvent> = {
        name: useCaseName("replace-invoice"),
        auditData: auditNone(),
        authorize: () => ok(Grant.public()),
        async execute(cx) {
          const revRes = rig.links.revoke(cx, Revocation.byReference("invoice:1"));
          assert.ok(revRes.ok);
          const newRes = rig.links.newLink(cx, { store: "invoices", key: INVOICE_KEY }, "invoice:1");
          assert.ok(newRes.ok);
          replacement = newRes.value;
          const ev = rig.events.of(cx, eventTypeCode("billing:invoice:invoice:replaced"), "1", {});
          return ok(newRes.value.addTo(revRes.value.addTo(emit(ev))));
        },
      };
      const repRun = await rig.runner.run(replaceUc, makeCtx("acme", "corr-replace"), {});
      assert.ok(repRun.ok);
      assert.ok(replacement !== undefined);

      // Old acme link is revoked, new acme link works, beta's link with same reference still works!
      assert.equal(doclinkstest.refused(await doclinkstest.visit(rig.client, a1.url())), true);
      assert.equal((await doclinkstest.visit(rig.client, replacement.url())).status, 303);
      assert.equal((await doclinkstest.visit(rig.client, b1.url())).status, 303);
      assert.equal(getCounterValue(rig.boot.metrics, "fw_document_links_revoked_total"), 2);

      const recsRes = await doclinkstest.records(rig.db);
      assert.ok(recsRes.ok);
      const a1Rec = recsRes.value.find((r) => r.id === a1.id)!;
      assert.ok(a1Rec.revokedAt !== undefined);
      assert.equal(a1Rec.revokedCorrelationId, "corr-replace");
    } finally {
      await rig.close();
    }
  });

  it("enforces client gate, uniform indistinguishable 404 across all refusal reasons, and custom refusalPage", async () => {
    let gateMode: "active" | "suspended" | "fail" = "active";
    const gate: ClientGate = {
      async onlyActive(clients) {
        if (gateMode === "fail") {
          return err({ message: "registry unavailable" });
        }
        return gateMode === "active" ? ok(clients) : ok([]);
      },
    };

    const rigRes = await buildRig({ clients: gate });
    assert.ok(rigRes.ok);
    const rig = rigRes.value;
    try {
      await rig.put(INVOICE_KEY, "pdf-uniform");
      const acme = makeCtx("acme");

      const activeLink = await rig.createAndCommit(acme, { store: "invoices", key: INVOICE_KEY }, "r:active");
      const expiredLink = await rig.createAndCommit(
        acme,
        { store: "invoices", key: INVOICE_KEY },
        "r:expired",
        { expiresMs: MIN_EXPIRY_MS },
      );
      const usedUpLink = await rig.createAndCommit(
        acme,
        { store: "invoices", key: INVOICE_KEY },
        "r:usedup",
        { maxUses: 1 },
      );
      const revokedLink = await rig.createAndCommit(acme, { store: "invoices", key: INVOICE_KEY }, "r:revoked");
      const missingObjLink = await rig.createAndCommit(
        acme,
        { store: "invoices", key: "clients/acme/invoices/does-not-exist.pdf" },
        "r:missing",
      );

      // Spend usedUpLink once
      assert.equal((await doclinkstest.visit(rig.client, usedUpLink.url())).status, 303);

      // Revoke revokedLink
      await rig.revoke(acme, Revocation.byId(revokedLink.id));

      // Advance past expiredLink's expiry
      rig.clock.advanceMs(MIN_EXPIRY_MS + 1000);

      // Gather answers for EVERY refusal reason
      const malformed = await doclinkstest.visit(rig.client, `${BASE_URL}/document-links/bad-id?k=short`);
      const unknownId = await doclinkstest.visit(
        rig.client,
        `${BASE_URL}/document-links/dl_0000000000001?k=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8`,
      );
      const wrongSecret = await doclinkstest.visit(
        rig.client,
        `${BASE_URL}/document-links/${activeLink.id}?k=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`,
      );
      const expired = await doclinkstest.visit(rig.client, expiredLink.url());
      const usedUp = await doclinkstest.visit(rig.client, usedUpLink.url());
      const revoked = await doclinkstest.visit(rig.client, revokedLink.url());
      const missing = await doclinkstest.visit(rig.client, missingObjLink.url());

      gateMode = "suspended";
      const notServed = await doclinkstest.visit(rig.client, activeLink.url());

      // Every single refusal is the one answer and pairwise indistinguishable!
      const allRefusals = [malformed, unknownId, wrongSecret, expired, usedUp, revoked, missing, notServed];
      for (const ans of allRefusals) {
        assert.equal(doclinkstest.refused(ans), true);
        assert.equal(doclinkstest.alike(malformed, ans), true);
      }

      // Gate failure -> 503 with Retry-After and protective headers, no use spent
      gateMode = "fail";
      const gateFailed = await doclinkstest.visit(rig.client, activeLink.url());
      assert.equal(gateFailed.status, 503);
      assert.equal(gateFailed.headers.get("Retry-After"), "1");
      assert.equal(gateFailed.headers.get("Cache-Control"), "private, no-store");
      assert.equal(gateFailed.headers.get("Referrer-Policy"), "no-referrer");

      // Client becomes ACTIVE again -> link works and uses === 1 (nothing spent while suspended/failing)
      gateMode = "active";
      const recovered = await doclinkstest.visit(rig.client, activeLink.url());
      assert.equal(recovered.status, 303);
      const recsRes = await doclinkstest.records(rig.db);
      assert.ok(recsRes.ok);
      assert.equal(recsRes.value.find((r) => r.id === activeLink.id)!.uses, 1);
    } finally {
      await rig.close();
    }

    // Custom refusalPage per language
    const frenchHtml = "<!DOCTYPE html><p>Lien invalide</p>";
    const customPage: RefusalPageFn = (lang) => (lang.startsWith("fr") ? frenchHtml : "");
    const rig2Res = await buildRig({ refusalPage: customPage });
    assert.ok(rig2Res.ok);
    const rig2 = rig2Res.value;
    try {
      const frAns = await doclinkstest.visitWith(rig2.client, {
        url: `${BASE_URL}/document-links/bad?k=x`,
        headers: { "Accept-Language": "fr-CA,fr;q=0.9,en;q=0.5" },
      });
      assert.equal(doclinkstest.refusedWith(frAns, frenchHtml), true);

      // Empty answer falls back to framework default page
      const enAns = await doclinkstest.visitWith(rig2.client, {
        url: `${BASE_URL}/document-links/bad?k=x`,
        headers: { "Accept-Language": "en-US" },
      });
      assert.equal(doclinkstest.refused(enAns), true);
    } finally {
      await rig2.close();
    }
  });

  it("answers 405 Allow: GET for all non-GET methods before rate limit, and 429 with protective headers when limited", async () => {
    const rigRes = await buildRig({ rateLimitBurst: 2 });
    assert.ok(rigRes.ok);
    const rig = rigRes.value;
    try {
      await rig.put(INVOICE_KEY, "pdf-methods");
      const link = await rig.createAndCommit(
        makeCtx("acme"),
        { store: "invoices", key: INVOICE_KEY },
        "inv:methods",
        { maxUses: 1 },
      );

      for (const method of ["HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const) {
        const ans = await doclinkstest.visitWith(rig.client, { method, url: link.url() });
        assert.equal(ans.status, 405, `method ${method} must answer 405`);
        assert.equal(ans.headers.get("Allow"), "GET");
        assert.equal(ans.headers.get("Cache-Control"), "private, no-store");
        assert.equal(ans.headers.get("Referrer-Policy"), "no-referrer");
        if (method === "HEAD") {
          assert.equal(ans.body.byteLength, 0);
        }
      }

      // None of the 6 non-GET calls consumed rate-limit budget OR link uses!
      const g1 = await doclinkstest.visit(rig.client, link.url());
      assert.equal(g1.status, 303);

      // Second GET hits used_up (404), consuming 2nd rate-limit token
      const g2 = await doclinkstest.visit(rig.client, link.url());
      assert.equal(doclinkstest.refused(g2), true);

      // Third GET hits 429 RATE_LIMITED with protective headers
      const g3 = await doclinkstest.visit(rig.client, link.url());
      assert.equal(g3.status, 429);
      assert.equal(g3.headers.get("Cache-Control"), "private, no-store");
      assert.equal(g3.headers.get("Referrer-Policy"), "no-referrer");
      assert.ok(g3.headers.get("Retry-After") !== null);
      assert.equal(g3.headers.get("RateLimit-Remaining"), "0");
    } finally {
      await rig.close();
    }
  });

  it("returns 503 without spending a use or leaking object key when object store fails, and falls back when store cannot list", async () => {
    let failMode: "none" | "lookup" | "sign" = "none";
    const stored = new Map<string, Uint8Array>();

    // Custom store without Lister (forces openStream/get fallback) that can inject failures with key in message
    const flakyStore: ObjectStore = {
      name: "flaky",
      put: async (k, c) => {
        stored.set(k, new Uint8Array(c));
        return ok(undefined);
      },
      putObject: async (k, c) => {
        stored.set(k, new Uint8Array(c));
        return ok(undefined);
      },
      get: async (k) => {
        if (failMode === "lookup") {
          return err(
            storeFailureError("flaky", `backend outage reading secret-key ${k}`, { key: k }),
          );
        }
        return ok(stored.get(k));
      },
      getObject: async (k) => {
        const c = stored.get(k);
        return ok(c ? { content: c, contentType: "application/pdf" } : undefined);
      },
      delete: async (k) => {
        stored.delete(k);
        return ok(undefined);
      },
      asLister: () => undefined,
      asStreamer: () => undefined,
      asPresigner: () => ({
        async presignRead(k) {
          if (failMode === "sign") {
            return err(
              storeFailureError("flaky", `signing outage for secret-key ${k}`, { key: k }),
            );
          }
          const { SignedUrl } = await import("@seroni/objectstore");
          return ok(
            new SignedUrl({
              method: "GET",
              url: `${BASE_URL}/signed-flaky/${encodeURIComponent(k)}`,
              expiresAt: instantFromMillis(Date.parse(T0_ISO) + 60_000),
            }),
          );
        },
        async presignWrite() {
          return err(unsupportedError("flaky", "sign writes"));
        },
      }),
    };

    const rigRes = await buildRig({
      extraStores: { flaky: () => flakyStore },
    });
    assert.ok(rigRes.ok);
    const rig = rigRes.value;
    try {
      const secretKey = "clients/acme/sensitive-object-key-999.pdf";
      await rig.put(secretKey, "hello", "flaky");
      const link = await rig.createAndCommit(
        makeCtx("acme"),
        { store: "flaky", key: secretKey },
        "inv:flaky",
        { maxUses: 1 },
      );

      // Lookup failure -> 503, no use spent, key withheld from logs and body
      failMode = "lookup";
      const f1 = await doclinkstest.visit(rig.client, link.url());
      assert.equal(f1.status, 503);
      assert.equal(f1.headers.get("Retry-After"), "1");
      assert.equal(f1.headers.get("Cache-Control"), "private, no-store");
      assert.equal(f1.headers.get("Referrer-Policy"), "no-referrer");
      assert.ok(!new TextDecoder().decode(f1.body).includes(secretKey));

      // Sign failure -> 503, no use spent, key withheld
      failMode = "sign";
      const f2 = await doclinkstest.visit(rig.client, link.url());
      assert.equal(f2.status, 503);
      assert.ok(!new TextDecoder().decode(f2.body).includes(secretKey));

      assert.ok(
        !rig.logs.text().includes(secretKey),
        "object store error text containing key must be withheld from logs",
      );
      assert.equal(
        getCounterValue(rig.boot.metrics, "fw_document_links_requests_total", {
          outcome: LinkOutcome.FAILED,
          reason: "",
        }),
        2,
      );

      // Store recovers -> the single use is still available and fallback get() works!
      failMode = "none";
      const okAns = await doclinkstest.visit(rig.client, link.url());
      assert.equal(okAns.status, 303);
      const recsRes = await doclinkstest.records(rig.db);
      assert.ok(recsRes.ok);
      assert.equal(recsRes.value[0]!.uses, 1);
    } finally {
      await rig.close();
    }
  });

  it("refuses duplicate/percent-encoded k over HTTP, refuses missing store with WARN log, and rolls back links when a use case fails", async () => {
    const rigRes = await buildRig();
    assert.ok(rigRes.ok);
    const rig = rigRes.value;
    try {
      await rig.put(INVOICE_KEY, "pdf-edge");
      const acme = makeCtx("acme");
      const link = await rig.createAndCommit(
        acme,
        { store: "invoices", key: INVOICE_KEY },
        "inv:edge",
      );
      const secret = link.url().slice(link.url().indexOf("?k=") + 3);

      // Duplicate k over HTTP -> refused (malformed)
      const dup = await doclinkstest.visit(
        rig.client,
        `${BASE_URL}/document-links/${link.id}?k=${secret}&k=${secret}`,
      );
      assert.equal(doclinkstest.refused(dup), true);

      // Percent-encoded first char of secret -> refused (malformed)
      const pctHex = secret.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0");
      const pct = await doclinkstest.visit(
        rig.client,
        `${BASE_URL}/document-links/${link.id}?k=%${pctHex}${secret.slice(1)}`,
      );
      assert.equal(doclinkstest.refused(pct), true);

      // Uppercase K -> refused (malformed)
      const upper = await doclinkstest.visit(
        rig.client,
        `${BASE_URL}/document-links/${link.id}?K=${secret}`,
      );
      assert.equal(doclinkstest.refused(upper), true);

      assert.equal(
        getCounterValue(rig.boot.metrics, "fw_document_links_requests_total", {
          outcome: LinkOutcome.REFUSED,
          reason: RefusalReason.MALFORMED,
        }),
        3,
      );

      // Row naming a store no longer configured -> refused (missing) + WARN log
      const updRes = await rig.db.execute(
        "UPDATE fw_document_links SET store = 'retired-store' WHERE id = $1",
        [link.id],
      );
      assert.ok(updRes.ok);
      const retiredAns = await doclinkstest.visit(rig.client, link.url());
      assert.equal(doclinkstest.refused(retiredAns), true);
      assert.equal(
        getCounterValue(rig.boot.metrics, "fw_document_links_requests_total", {
          outcome: LinkOutcome.REFUSED,
          reason: RefusalReason.MISSING,
        }),
        1,
      );
      assert.ok(
        rig.logs.entries.some(
          (e) =>
            e.level === "warn" &&
            e.msg.includes("does not have") &&
            e.fields?.["store"] === "retired-store",
        ),
      );

      // Use case failure rolls back the link insert atomically
      const failingUc: UseCase<Record<string, never>, DomainEvent> = {
        name: useCaseName("failing-issue"),
        auditData: auditNone(),
        authorize: () => ok(Grant.public()),
        async execute(cx) {
          const made = rig.links.newLink(cx, { store: "invoices", key: INVOICE_KEY }, "inv:rollback");
          assert.ok(made.ok);
          const ev = rig.events.of(cx, eventTypeCode("billing:invoice:invoice:issued"), "rollback", {});
          // Adding the same link twice violates PRIMARY KEY on the second insert -> tx rolls back!
          return ok(made.value.addTo(made.value.addTo(emit(ev))));
        },
      };
      const createdBefore = getCounterValue(rig.boot.metrics, "fw_document_links_created_total");
      const failRun = await rig.runner.run(failingUc, acme, {});
      assert.equal(failRun.ok, false);
      assert.equal(getCounterValue(rig.boot.metrics, "fw_document_links_created_total"), createdBefore);

      const recsAfter = await doclinkstest.records(rig.db);
      assert.ok(recsAfter.ok);
      assert.equal(recsAfter.value.filter((r) => r.reference === "inv:rollback").length, 0);
    } finally {
      await rig.close();
    }
  });
});
