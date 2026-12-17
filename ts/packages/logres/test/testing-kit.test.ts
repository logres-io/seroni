import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  App,
  formatStartupError,
  memoryEnvironment,
  memoryFileSystem,
  memoryLogger,
  parseRfc3339,
  type Context,
  type Instant,
} from "@seroni/core";
import { PlatformLifecycleSource } from "@seroni/client-lifecycle";
import { TestClient, compileApp } from "@seroni/http";
import { ServiceClient, noRetry } from "@seroni/httpclient";
import { mailOutcomeEventType, mailOutcomeToDataJson, type MailOutcome } from "@seroni/mail";
import { FakeClock, readConformanceJson } from "@seroni/testing";
import {
  DispatchResults,
  FlowCatalystModule,
  JobResults,
  verifyReceiverGate,
  type DispatchDelivery,
  type FlowCatalystBuildOptions,
  type FlowCatalystBuilt,
} from "../src/index.ts";
import { onMailOutcomes } from "../src/mail.ts";
import {
  FAKE_SERVICE_PRINCIPAL,
  FakePlatform,
  announcementJob,
  deliver,
  fire,
  jobFromEvent,
  jobFromOutbox,
  mailOutcomeJob,
  type DeliveredJob,
  type DeliverySigning,
} from "../src/testing/index.ts";

const SECRET = "receivers-hunter2";
const at = (iso: string): Instant => {
  const r = parseRfc3339(iso);
  assert.ok(r.ok);
  return r.value;
};

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function startFake(): Promise<FakePlatform> {
  const fake = await FakePlatform.start();
  cleanups.push(() => fake.close());
  return fake;
}

interface Booted {
  readonly fake: FakePlatform;
  readonly built: FlowCatalystBuilt;
  readonly clock: FakeClock;
  readonly signing: DeliverySigning;
  readonly log: ReturnType<typeof memoryLogger>;
  /** The application served in process; make it after the handlers are registered. */
  client(): TestClient;
}

async function boot(env: Record<string, string> = {}, opts: FlowCatalystBuildOptions = {}): Promise<Booted> {
  const clock = FakeClock.atIso("2026-12-17T10:00:00Z");
  const log = memoryLogger(clock);
  const fake = await startFake();
  const app = App.declare({
    name: "kit",
    fs: memoryFileSystem({}),
    env: memoryEnvironment({ APP_ENV: "test", ...fake.environment("orders", SECRET), ...env }),
    logger: log,
    clock,
  });
  const mod = app.module(FlowCatalystModule);
  const cfg = await app.configure();
  if (!cfg.ok) return assert.fail(formatStartupError(cfg.error));
  const built = mod.build(cfg.value.boot, opts);
  if (!built.ok) return assert.fail(formatStartupError(built.error));
  cleanups.push(async () => {
    await cfg.value.boot.background.stopAll(1_000);
    for (const h of [...cfg.value.shutdownHooks].reverse()) await h.fn();
  });
  return {
    fake,
    built: built.value,
    clock,
    log,
    signing: { secret: SECRET, at: clock.now() },
    client() {
      const compiled = compileApp({ routes: built.value.routes, clock });
      assert.ok(compiled.ok);
      built.value.receivers.setReady(true);
      return new TestClient(compiled.value.handler);
    },
  };
}

interface SignatureVectors {
  readonly now: string;
  readonly hmacVectors: readonly { name: string; secret: string; timestamp: string; body: string; hex: string }[];
  readonly cases: readonly {
    name: string;
    setup: { signingSecret: string | null };
    headers: readonly (readonly [string, string])[];
    body: string;
    expect: { accepted: boolean };
  }[];
}

describe("signed deliveries", () => {
  const vectors = readConformanceJson<SignatureVectors>("receivers/signature.json");

  it("sign as conformance/receivers/signature.json does, in both header families", () => {
    const inMillis = vectors.hmacVectors.filter((v) => v.timestamp.endsWith("Z"));
    assert.equal(inMillis.length, 2);
    const valid = vectors.cases.find((c) => c.name === "valid signature");
    assert.ok(valid !== undefined);
    const header = (name: string): string => valid.headers.find(([n]) => n === name)?.[1] ?? "";
    const all = [
      ...inMillis,
      {
        name: valid.name,
        secret: valid.setup.signingSecret ?? "",
        timestamp: header("X-FlowCatalyst-Timestamp"),
        body: valid.body,
        hex: header("X-FlowCatalyst-Signature"),
      },
    ];
    for (const v of all) {
      const d = deliver({ secret: v.secret, at: at(v.timestamp) }, { id: "j1", code: "a:b:c:d", data: v.body, dataOnly: true });
      assert.equal(d.body, v.body, v.name);
      for (const family of ["X-Logres", "X-FlowCatalyst"]) {
        assert.equal(d.headers[`${family}-Signature`], v.hex, v.name);
        assert.equal(d.headers[`${family}-Timestamp`], v.timestamp, v.name);
      }
      assert.ok(verifyReceiverGate({ signingSecret: v.secret, clock: new FakeClock(at(v.timestamp)) }, new Headers(d.headers), d.body).ok);
    }
  });

  it("write the platform's envelope: sorted members, the data as it was written, the client in three places", () => {
    const d = deliver(
      { secret: SECRET, at: at("2026-12-17T10:00:00Z"), bearer: "gate", receivers: "http://127.0.0.1:8123/hooks/" },
      {
        id: "j1",
        code: "orders:sales:order:placed",
        client: "acme",
        source: "orders:sales",
        correlationId: "corr-1",
        data: '{"cents": 12345678901234567890}',
        contentType: "application/json",
        contextData: [{ key: "principalId", value: "prn_1" }],
      },
      "billing.v2",
    );
    assert.equal(d.url, "http://127.0.0.1:8123/hooks/dispatch/billing.v2");
    assert.equal(
      d.body,
      '{"attemptNumber":1,"clientCode":"acme","clientId":"clt_acme","contextData":[{"key":"principalId","value":"prn_1"}],' +
        '"correlationId":"corr-1","data":{"cents": 12345678901234567890},"dataContentType":"application/json","id":"j1",' +
        '"source":"orders:sales","time":"2026-12-17T10:00:00.000Z","type":"orders:sales:order:placed"}',
    );
    assert.equal(d.headers["X-Logres-Client"], "clt_acme:acme");
    assert.equal(d.headers["X-FlowCatalyst-Client"], "clt_acme:acme");
    assert.equal(d.headers["Authorization"], "Bearer gate");
    const text = deliver({ secret: SECRET, at: 0 as Instant }, { id: "j1", code: "x", data: "not json" });
    assert.equal((JSON.parse(text.body) as { data: unknown }).data, "not json");
    assert.equal("X-Logres-Client" in text.headers, false);
  });

  it("read every event and dispatch job of conformance/outbox/outbox.json back into a delivery", () => {
    interface Row {
      readonly type: string;
      readonly payloadText: string;
    }
    const { cases } = readConformanceJson<{ cases: readonly { rows: readonly Row[] }[] }>("outbox/outbox.json");
    let events = 0;
    let jobs = 0;
    for (const row of cases.flatMap((c) => c.rows)) {
      if (row.type === "AUDIT_LOG") continue;
      const item = JSON.parse(row.payloadText) as Record<string, unknown>;
      const s = { secret: SECRET, at: at("2026-12-17T10:00:00Z") };
      const d = deliver(s, row.type === "EVENT" ? jobFromEvent("dj_1", row.payloadText) : jobFromOutbox(row.payloadText));
      const client = typeof item["clientCode"] === "string" ? item["clientCode"] : undefined;
      assert.equal(d.headers["X-Logres-Client"], client === undefined ? undefined : `clt_${client}:${client}`);
      if (row.type !== "EVENT") {
        jobs++;
        if (item["dataOnly"] === true) {
          assert.equal(d.body, item["payload"]);
          continue;
        }
      } else {
        events++;
      }
      const body = JSON.parse(d.body) as Record<string, unknown>;
      assert.equal(body["type"], item["type"] ?? item["code"]);
      assert.equal(body["subject"], item["subject"]);
      assert.equal(body["correlationId"], item["correlationId"]);
      assert.deepEqual(body["contextData"], row.type === "EVENT" ? item["contextData"] : item["metadata"]);
      const data = String(item["data"] ?? item["payload"]);
      assert.deepEqual(body["data"], item["payloadContentType"] === "text/plain" ? data : JSON.parse(data));
    }
    assert.ok(events > 3 && jobs > 2, `${events} events, ${jobs} jobs`);
  });

  it("refuse what the platform would not send", () => {
    const s = { secret: SECRET, at: 0 as Instant };
    assert.throws(() => deliver({ ...s, secret: "" }, { id: "j", code: "c" }), /signing secret/);
    assert.throws(() => deliver(s, { id: "", code: "c" }), /an id and a code/);
    assert.throws(() => deliver(s, { id: "j", code: "c" }, "Bad Name"), /'Bad Name' is malformed/);
    assert.throws(() => fire(s, { jobCode: "", instanceId: "i" }), /a jobCode and an instanceId/);
    assert.throws(() => fire(s, { jobCode: "j", instanceId: "i", payload: "{" }), /not JSON/);
    assert.throws(() => jobFromEvent("j", "[]"), /not a JSON object/);
    assert.throws(() => jobFromOutbox('{"id":"j"}'), /no id or no code/);
  });
});

describe("an application tested against the fake platform", () => {
  it("receives an event, a dispatch job and a scheduled job, and reports the job's completion with its token", async () => {
    const b = await boot();
    const seen: string[] = [];
    const note = (ctx: Context, d: DispatchDelivery): void => {
      seen.push(`${d.jobId} ${d.eventType} ${ctx.client} ${ctx.principal?.id ?? ""} ${JSON.stringify(d.data)}`);
    };
    b.built.receivers.onDispatch("orders:*", async (ctx, d) => {
      note(ctx, d);
      return DispatchResults.ack();
    });
    b.built.receivers.onScheduledJob("nightly", async (_ctx, f) => JobResults.success({ got: f.payload }), { alwaysConcurrent: true });
    const app = b.client();

    const event = JSON.stringify({ type: "orders:sales:order:placed", source: "orders:sales", data: '{"n":1}', clientCode: "acme" });
    assert.equal((await app.send(deliver(b.signing, jobFromEvent("dj_1", event)))).status, 200);
    const job = JSON.stringify({ id: "dj_2", code: "orders:export", payload: "{}", payloadContentType: "application/json", dataOnly: true });
    assert.equal((await app.send(deliver(b.signing, jobFromOutbox(job)))).status, 200);
    assert.deepEqual(seen, [
      `dj_1 orders:sales:order:placed acme ${FAKE_SERVICE_PRINCIPAL} {"n":1}`,
      `dj_2 orders:export _platform ${FAKE_SERVICE_PRINCIPAL} {}`,
    ]);

    b.fake.route("POST", /\/api\/scheduled-jobs\/instances\/.+/, () => ({ json: {} }));
    const fired = fire(b.signing, { jobCode: "nightly", instanceId: "sji_1", payload: '{"day":3}', tracksCompletion: true, concurrent: true });
    assert.equal((await app.send(fired)).status, 202);
    await b.built.receivers.drainBackground();
    const done = b.fake.requests("POST", "/api/scheduled-jobs/instances/sji_1/complete");
    assert.equal(done.length, 1);
    assert.deepEqual(done[0]?.json(), { status: "SUCCESS", result: { got: { day: 3 } } });
    assert.ok(b.fake.tokenRequests > 0);
  });

  it("refuses the same delivery signed with another secret, changed after signing, or old", async () => {
    const b = await boot();
    b.built.receivers.onDispatch("orders:*", async () => DispatchResults.ack());
    const app = b.client();
    const job: DeliveredJob = { id: "dj_1", code: "orders:a", data: '{"n":1}' };
    const good = deliver(b.signing, job);
    assert.equal((await app.send(good)).status, 200);
    assert.equal((await app.send(deliver({ ...b.signing, secret: "other" }, job))).status, 401);
    assert.equal((await app.send({ ...good, body: good.body.replace('"n":1', '"n":2') })).status, 401);
    b.clock.advanceMs(301_000);
    assert.equal((await app.send(good)).status, 401);
  });

  it("syncs its definitions to the fake, which records them and refuses what it was told to", async () => {
    const eventTypes = [{ code: "orders:sales:order:placed", name: "Order placed" }];
    const b = await boot({}, { definitions: { eventTypes } as NonNullable<FlowCatalystBuildOptions["definitions"]> });
    b.fake.acceptSyncs();
    assert.equal(await b.built.sync([]), 0);
    const sent = b.fake.requests("POST", "/api/applications/orders/event-types/sync");
    assert.equal(sent.length, 1);
    assert.match(sent[0]?.body ?? "", /orders:sales:order:placed/);
    b.fake.respond("POST", "/api/applications/orders/event-types/sync", { status: 403, json: { error: "FORBIDDEN" } });
    assert.notEqual(await b.built.sync([]), 0);
    b.fake.clear();
    assert.equal(b.fake.requests().length, 0);
  });
});

describe("FakePlatform", () => {
  it("answers only with a token it issued, and 404 for what it has no answer for", async () => {
    const fake = await startFake();
    const get = (path: string, token?: string): Promise<Response> =>
      fetch(`${fake.baseUrl}${path}`, { headers: token === undefined ? {} : { Authorization: `Bearer ${token}` } });
    fake.respond("GET", "/api/thing", { json: { n: 1 } });
    assert.equal((await get("/api/thing")).status, 401);
    assert.equal((await get("/api/thing", "made-up")).status, 401);
    const token = async (secret: string): Promise<Response> =>
      fetch(`${fake.baseUrl}/oauth/token`, {
        method: "POST",
        body: new URLSearchParams({ grant_type: "client_credentials", client_id: "fake-client", client_secret: secret }),
      });
    assert.equal((await token("wrong")).status, 401);
    const { access_token } = (await (await token("fake-secret")).json()) as { access_token: string };
    const found = await get("/api/thing?x=1", access_token);
    assert.deepEqual(await found.json(), { n: 1 });
    assert.equal((await get("/api/other", access_token)).status, 404);
    assert.equal((await get("/api/%E0%A4%A", access_token)).status, 400);
    assert.equal(fake.requests("GET", "/api/thing").at(-1)?.query.get("x"), "1");
    assert.equal(fake.tokenRequests, 1);
  });

  it("serves the client-lifecycle routes as the client-lifecycle module reads them", async () => {
    const fake = await startFake();
    const clock = FakeClock.atIso("2026-12-17T10:00:00Z");
    const lifecycle = fake.clientLifecycle("orders", clock);
    const http = new ServiceClient({
      name: "platform",
      baseUrl: fake.baseUrl,
      retry: noRetry(),
      auth: {
        kind: "client-credentials",
        options: { tokenUrl: `${fake.baseUrl}/oauth/token`, clientId: "fake-client", clientSecret: () => "fake-secret" },
      },
    });
    const source = new PlatformLifecycleSource({ application: "orders", httpClient: http });
    const instant = "2026-12-01T00:00:00Z";
    lifecycle.set({
      clientId: "clt_1",
      identifier: "acme",
      status: "ACTIVE",
      enabled: true,
      entitledAt: instant,
      offboarding: { id: "off_1", announcedAt: instant, offboardDate: instant },
      revision: 4,
    });
    const listed = await source.list();
    assert.ok(listed.ok, JSON.stringify(listed));
    assert.deepEqual(listed.value.map((s) => [s.platformId, s.offboarding?.id]), [["clt_1", "off_1"]]);
    assert.equal((await source.claim("off_0")).ok && lifecycle.claims.length, 0);
    const claims = [await source.claim("off_1"), await source.claim("off_1")];
    assert.ok(claims.every((c) => c.ok));
    assert.deepEqual(lifecycle.claims, ["off_1"]);
    const now = clock.now();
    const reported = await source.report("off_1", { purgeStartedAt: now, purgedAt: now, noCopyAfter: now });
    assert.ok(reported.ok, JSON.stringify(reported));
    assert.deepEqual(lifecycle.reports.map((r) => r.offboardingId), ["off_1"]);
    const gone = await source.one("clt_1");
    assert.deepEqual(gone.ok && gone.value, undefined);
    assert.match(deliver({ secret: "s", at: now }, announcementJob("dj", "clt_1"), "client-lifecycle").body, /"data":\{"clientId":"clt_1"\}/);
  });
});

describe("onMailOutcomes", () => {
  const bounced: MailOutcome = {
    kind: "bounced",
    delivery: { messageId: "m1", mailType: "orders:billing:invoice:issued", recipient: "ada@example.test" },
    permanent: true,
  };
  const base = { FLOWCATALYST_SUBSCRIPTION_TARGET_BASE_URL: "https://orders.example.test" };

  it("gives the handler each decoded outcome, acknowledges an unknown type and rejects undecodable data", async () => {
    const b = await boot(base);
    const got: MailOutcome[] = [];
    const made = onMailOutcomes(b.built, (_ctx, outcome) => {
      got.push(outcome);
      return DispatchResults.ack();
    });
    assert.ok(made.ok);
    assert.equal(made.value.code, "mail-outcomes");
    assert.equal(b.built.hasSubscription("mail-outcomes"), true);
    const app = b.client();
    const send = async (job: DeliveredJob): Promise<number> => (await app.send(deliver(b.signing, job, "mail-outcomes"))).status;
    assert.equal(await send(mailOutcomeJob("dj_1", "acme", mailOutcomeEventType(bounced), mailOutcomeToDataJson(bounced))), 200);
    assert.deepEqual(got, [bounced]);
    const before = b.log.records.length;
    assert.equal(await send(mailOutcomeJob("dj_2", "acme", "platform:mail:delivery:opened", { recipient: "ada@example.test" })), 200);
    const warned = b.log.records.slice(before).filter((r) => r.level === "warn");
    assert.equal(warned.length, 1);
    assert.doesNotMatch(JSON.stringify(warned), /ada@/);
    assert.equal(await send(mailOutcomeJob("dj_3", "acme", "platform:mail:delivery:bounced", { messageId: 7 })), 422);
    assert.equal(got.length, 1);
  });

  it("is declared once per endpoint, and needs the address the subscription delivers to", async () => {
    const b = await boot(base);
    const ack = (): ReturnType<typeof DispatchResults.ack> => DispatchResults.ack();
    assert.ok(onMailOutcomes(b.built, ack).ok);
    const other = onMailOutcomes(b.built, ack, "ops-mail");
    assert.equal(other.ok && other.value.code, "mail-outcomes-ops-mail");
    const again = onMailOutcomes(b.built, ack);
    assert.match(again.ok ? "" : formatStartupError(again.error), /already declared: receive mail outcomes once per endpoint/);
    const bare = await boot();
    const refused = onMailOutcomes(bare.built, ack);
    assert.ok(!refused.ok);
    assert.equal(refused.error.problems[0]?.key, "flowcatalyst.subscription-target-base-url");
    assert.match(formatStartupError(refused.error), /required to receive mail outcomes/);
    assert.equal(bare.built.hasSubscription("mail-outcomes"), false);
  });
});
