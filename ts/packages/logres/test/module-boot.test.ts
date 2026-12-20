import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import {
  App,
  LockKey,
  formatStartupError,
  memoryEnvironment,
  memoryFileSystem,
  memoryLogger,
  ok,
  type HealthReport,
  type MemoryLogger,
  type StartupError,
} from "@seroni/core";
import { runMigrations, type Db, type MigrationSet, type SqlValue } from "@seroni/db";
import { TestClient, compileApp } from "@seroni/http";
import type { HttpTransport, TransportResponse } from "@seroni/httpclient";
import { memoryLockStore } from "@seroni/locks";
import {
  DispatchResults,
  FlowCatalystModule,
  JobResults,
  LOGRES_MIGRATION_SET,
  computeSignatureHex,
  type FlowCatalystBuildOptions,
  type FlowCatalystBuilt,
  type PushGatewaySource,
  type Receivers,
} from "@seroni/logres";
import { FakeClock, acquireTestPostgres, createIsolatedDatabase, type IsolatedDatabase } from "@seroni/testing";
import { defineBoolFlag } from "@seroni/flags";
import type { Runs } from "@seroni/longrun";
import { platformFlags } from "@seroni/logres/flags";
import { serveLongRuns } from "@seroni/logres/longrun";
import { OUTBOX_MIGRATION_SET } from "@seroni/usecase";

const NOW = "2026-12-17T10:00:00Z";
const TS = "2026-12-17T10:00:00.000Z";
const SHARED = "shared-hunter1";
const EVENT = "orders:billing:invoice:created";
const JOB = "nightly-close";

const tokenOf = (claims: Record<string, unknown>): string => {
  const part = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString("base64url");
  return `${part({ alg: "none" })}.${part(claims)}.x`;
};
const serviceToken = tokenOf({ type: "SERVICE", sub: "prn_orders" });

interface Call {
  readonly path: string;
  readonly body: string;
}

class FakePlatform implements HttpTransport {
  readonly calls: Call[] = [];
  /** What `/oauth/token` gives. */
  token = serviceToken;
  /** Status per last path segments, e.g. `push/sync`; 200 otherwise. */
  readonly statuses = new Map<string, number>();

  async send(req: Parameters<HttpTransport["send"]>[0]): ReturnType<HttpTransport["send"]> {
    const path = new URL(req.url).pathname;
    const body = typeof req.body === "string" ? req.body : req.body instanceof Uint8Array ? new TextDecoder().decode(req.body) : "";
    if (path !== "/oauth/token") this.calls.push({ path, body });
    const status = [...this.statuses].find(([k]) => path.endsWith(k))?.[1] ?? 200;
    const answer = path === "/oauth/token" ? { access_token: this.token, expires_in: 3600, token_type: "Bearer" } : {};
    return ok<TransportResponse>({
      status,
      headers: new Map<string, readonly string[]>([["content-type", ["application/json"]]]),
      body: new TextEncoder().encode(JSON.stringify(answer)),
    });
  }

  syncs(): readonly string[] {
    return this.calls.map((c) => c.path).filter((p) => p.endsWith("/sync"));
  }
}

interface Booted {
  readonly built: FlowCatalystBuilt;
  readonly platform: FakePlatform;
  readonly log: MemoryLogger;
  readonly clock: FakeClock;
  health(): Promise<HealthReport>;
  startLoops(): void;
  dispatch(secret: string, headers?: Record<string, string>): Promise<number>;
  fire(secret: string, headers?: Record<string, string>): Promise<number>;
  post(path: string, body: string, headers?: Record<string, string>): Promise<Response>;
  stop(): Promise<void>;
}

interface BootOptions {
  readonly env?: Record<string, string>;
  /** Give only `env`, not the default `LOGRES_*` credentials. */
  readonly bare?: boolean;
  readonly register?: (r: Receivers) => void;
  readonly build?: Partial<FlowCatalystBuildOptions>;
  readonly platform?: FakePlatform;
  readonly clock?: FakeClock;
}

/** Stops what a failed test left running: a loop's timer would keep the process alive. */
const running = new Set<() => Promise<void>>();
afterEach(async () => {
  for (const stop of running) await stop();
});

/** Declares, configures, builds and runs the start-up hooks, as `launch` does, over a fake platform. */
async function tryBoot(o: BootOptions = {}): Promise<Booted | StartupError> {
  const clock = o.clock ?? FakeClock.atIso(NOW);
  const log = memoryLogger(clock);
  const platform = o.platform ?? new FakePlatform();
  const app = App.declare({
    name: "fctest",
    fs: memoryFileSystem({}),
    env: memoryEnvironment({
      APP_ENV: "test",
      ...(o.bare === true
        ? {}
        : {
            LOGRES_BASE_URL: "https://platform.example.test",
            LOGRES_APPLICATION: "orders",
            LOGRES_CLIENT_ID: "orders-sa",
            LOGRES_CLIENT_SECRET: "client-hunter2",
            LOGRES_RECEIVERS_SIGNING_SECRET: SHARED,
          }),
      ...(o.env ?? {}),
    }),
    logger: log,
    clock,
  });
  const mod = app.module(FlowCatalystModule);
  const cfg = await app.configure();
  if (!cfg.ok) return cfg.error;
  const built = mod.build(cfg.value.boot, { transport: platform, ...(o.build ?? {}) });
  if (!built.ok) return built.error;
  const compiled = compileApp({ routes: built.value.routes, clock });
  assert.ok(compiled.ok);
  const http = new TestClient(compiled.value.handler);
  o.register?.(built.value.receivers);
  const stop = async (): Promise<void> => {
    running.delete(stop);
    await cfg.value.boot.background.stopAll(1_000);
    for (const h of [...cfg.value.shutdownHooks].reverse()) await h.fn();
  };
  running.add(stop);
  for (const h of cfg.value.startHooks) {
    const r = await h.fn();
    if (!r.ok) {
      await stop();
      return r.error;
    }
  }
  const post = (path: string, body: string, headers: Record<string, string> = {}): Promise<Response> =>
    http.send({ method: "POST", path, body, headers: { "content-type": "application/json", ...headers } });
  const signed = (secret: string, body: string): Record<string, string> => ({
    "X-Logres-Signature": computeSignatureHex(secret, TS, body),
    "X-Logres-Timestamp": TS,
  });
  return {
    built: built.value,
    platform,
    log,
    clock,
    health: () => cfg.value.boot.health.check(),
    startLoops: () => cfg.value.boot.background.startAll(),
    dispatch: async (secret, headers = {}) => {
      const body = '{"invoice":"inv_1"}';
      const id = { "X-Dispatch-Job-Id": "dj_1", "X-Event-Type": EVENT };
      return (await post("/fc/dispatch", body, { ...signed(secret, body), ...id, ...headers })).status;
    },
    fire: async (secret, headers = {}) => {
      const body = JSON.stringify({
        jobId: "sj_1",
        jobCode: JOB,
        instanceId: "sji_1",
        firedAt: NOW,
        triggerKind: "CRON",
        tracksCompletion: true,
        concurrent: true,
      });
      return (await post("/fc/scheduled-jobs", body, { ...signed(secret, body), ...headers })).status;
    },
    post,
    stop,
  };
}

async function boot(o: BootOptions = {}): Promise<Booted> {
  const b = await tryBoot(o);
  if (!("built" in b)) return assert.fail(formatStartupError(b));
  return b;
}

async function refused(o: BootOptions): Promise<StartupError> {
  const b = await tryBoot(o);
  if ("built" in b) return assert.fail("start-up did not fail");
  return b;
}

const onDispatch = (r: Receivers): void => void r.onDispatch(EVENT, async () => DispatchResults.ack());
const onJob = (r: Receivers): void =>
  void r.onScheduledJob(JOB, async () => JobResults.success(), { alwaysConcurrent: true });
const both = (r: Receivers): void => {
  onDispatch(r);
  onJob(r);
};
const bearer = (t: string): Record<string, string> => ({ Authorization: `Bearer ${t}` });

const DISPATCH_SECRET = "LOGRES_RECEIVERS_DISPATCH_SIGNING_SECRET";
const JOBS_SECRET = "LOGRES_RECEIVERS_SCHEDULED_JOBS_SIGNING_SECRET";
const SHARED_SECRET = "LOGRES_RECEIVERS_SIGNING_SECRET";
const DISPATCH_KEY = "logres.receivers.dispatch.signing-secret";
const JOBS_KEY = "logres.receivers.scheduled-jobs.signing-secret";

async function statuses(b: Booted, calls: readonly (() => Promise<number>)[]): Promise<readonly number[]> {
  const out: number[] = [];
  for (const c of calls) out.push(await c());
  await b.stop();
  return out;
}

describe("the receivers' secrets", () => {
  it("the shared secret serves both receivers; a signed delivery reaches its handler as the service principal", async () => {
    const seen: string[] = [];
    const b = await boot({
      register: (r) => {
        r.onDispatch(EVENT, async (ctx, d) => {
          seen.push(`${d.jobId} ${JSON.stringify(d.data)} ${ctx.principal?.id}`);
          return DispatchResults.ack();
        });
        r.onScheduledJob(JOB, async () => JobResults.success({ closed: 3 }), { alwaysConcurrent: true });
      },
    });
    const got = await statuses(b, [
      () => b.dispatch(SHARED),
      () => b.fire(SHARED),
      () => b.dispatch("other"),
      () => b.fire("other"),
    ]);
    assert.deepEqual(got, [200, 202, 401, 401]);
    assert.deepEqual(seen, ['dj_1 {"invoice":"inv_1"} prn_orders']);
    const done = b.platform.calls.filter((c) => c.path === "/api/scheduled-jobs/instances/sji_1/complete");
    assert.equal(done.length, 1);
    assert.deepEqual(JSON.parse(done[0]?.body ?? ""), { status: "SUCCESS", result: { closed: 3 } });
  });

  it("an own secret replaces the shared one for that receiver only", async () => {
    const d = await boot({ register: both, env: { [DISPATCH_SECRET]: "d-hunter3" } });
    assert.deepEqual(
      await statuses(d, [
        () => d.dispatch("d-hunter3"),
        () => d.dispatch(SHARED),
        () => d.fire(SHARED),
        () => d.fire("d-hunter3"),
      ]),
      [200, 401, 202, 401],
    );
    const j = await boot({ register: both, env: { [JOBS_SECRET]: "j-hunter4" } });
    assert.deepEqual(
      await statuses(j, [
        () => j.fire("j-hunter4"),
        () => j.fire(SHARED),
        () => j.dispatch(SHARED),
        () => j.dispatch("j-hunter4"),
      ]),
      [202, 401, 200, 401],
    );
  });

  it("two own secrets need no shared one, and a blank own secret falls back", async () => {
    const own = await boot({ register: both, env: { [SHARED_SECRET]: "", [DISPATCH_SECRET]: "d", [JOBS_SECRET]: "j" } });
    assert.deepEqual(await statuses(own, [() => own.dispatch("d"), () => own.fire("j")]), [200, 202]);
    const blank = await boot({ register: both, env: { [DISPATCH_SECRET]: "   " } });
    assert.deepEqual(await statuses(blank, [() => blank.dispatch(SHARED)]), [200]);
  });

  it("bearer tokens fall back in the same way", async () => {
    const shared = "LOGRES_RECEIVERS_BEARER_TOKEN";
    const a = await boot({ register: both, env: { [shared]: "gate" } });
    assert.deepEqual(
      await statuses(a, [
        () => a.dispatch(SHARED, bearer("gate")),
        () => a.fire(SHARED, bearer("gate")),
        () => a.dispatch(SHARED),
        () => a.fire(SHARED),
      ]),
      [200, 202, 401, 401],
    );
    const b = await boot({
      register: both,
      env: { [shared]: "gate", LOGRES_RECEIVERS_DISPATCH_BEARER_TOKEN: "d-gate" },
    });
    assert.deepEqual(
      await statuses(b, [
        () => b.dispatch(SHARED, bearer("d-gate")),
        () => b.dispatch(SHARED, bearer("gate")),
        () => b.fire(SHARED, bearer("gate")),
      ]),
      [200, 401, 202],
    );
    const c = await boot({ register: both, env: { LOGRES_RECEIVERS_SCHEDULED_JOBS_BEARER_TOKEN: "j-gate" } });
    assert.deepEqual(
      await statuses(c, [() => c.fire(SHARED), () => c.fire(SHARED, bearer("j-gate")), () => c.dispatch(SHARED)]),
      [401, 202, 200],
    );
  });

  it("start-up fails for each receiver that has handlers and no secret, all at once, under its own key", async () => {
    const none = { [SHARED_SECRET]: "  " };
    const d = await refused({ register: onDispatch, env: none });
    assert.deepEqual(d.problems.map((p) => [p.key, p.message]), [
      [
        DISPATCH_KEY,
        "required while dispatch handlers are registered and logres.receivers.require-signature is true (or set the shared logres.receivers.signing-secret)",
      ],
    ]);
    const j = await refused({ register: onJob, env: none });
    assert.deepEqual(j.problems.map((p) => p.key), [JOBS_KEY]);
    assert.match(j.problems[0]?.message ?? "", /^required while scheduled-job handlers are registered/);
    const b = await refused({ register: both, env: none });
    assert.deepEqual(b.problems.map((p) => p.key), [DISPATCH_KEY, JOBS_KEY]);
  });

  it("a receiver without handlers needs no secret and answers 404 before any signature work", async () => {
    const b = await boot({ register: onDispatch, env: { [SHARED_SECRET]: "", [DISPATCH_SECRET]: "d" } });
    const r = await b.post("/fc/scheduled-jobs", "{}");
    assert.equal(r.status, 404);
    assert.match(await r.text(), /"NOT_FOUND"/);
    await b.stop();
    const empty = await boot({ env: { [SHARED_SECRET]: "" } });
    assert.equal((await empty.post("/fc/dispatch", "{}")).status, 404);
    await empty.stop();
  });

  it("no secret is needed with require-signature false (warned), nor while the receivers are off (warned)", async () => {
    const open = await boot({
      register: both,
      env: { [SHARED_SECRET]: "", LOGRES_RECEIVERS_REQUIRE_SIGNATURE: "false" },
    });
    assert.equal((await open.post("/fc/dispatch", "{}", { "X-Dispatch-Job-Id": "dj_1", "X-Event-Type": EVENT })).status, 200);
    assert.ok(open.log.records.some((r) => r.level === "warn" && /require-signature is false/.test(r.msg)));
    await open.stop();
    const off = await boot({ register: both, env: { [SHARED_SECRET]: "", LOGRES_RECEIVERS_ENABLED: "false" } });
    assert.deepEqual(off.built.routes, []);
    const w = off.log.records.find((r) => /receivers\.enabled is false/.test(r.msg));
    assert.deepEqual([w?.level, w?.fields["dispatch"], w?.fields["scheduled_jobs"]], ["warn", EVENT, JOB]);
    await off.stop();
  });

  it("a job that may not overlap needs a lock store", async () => {
    const register = (r: Receivers): void => void r.onScheduledJob(JOB, async () => JobResults.success());
    const e = await refused({ register });
    assert.match(e.problems[0]?.message ?? "", /scheduled-job handlers \[nightly-close\] need the overlap lock/);
    await (await boot({ register, build: { lockStore: memoryLockStore().store } })).stop();
  });

  it("no secret reaches the log or a start-up error", async () => {
    const env = { [DISPATCH_SECRET]: "d-hunter3", LOGRES_RECEIVERS_BEARER_TOKEN: "b-hunter5" };
    const b = await boot({ register: both, env });
    await b.dispatch("wrong");
    await b.stop();
    assert.ok(b.log.records.some((r) => r.level === "warn"));
    assert.equal(JSON.stringify(b.log.records).includes("hunter"), false);
  });
});

const ROLES = { roles: [{ name: "clerk", displayName: "Clerk", permissions: [] }] };

function pushes(): PushGatewaySource {
  return {
    gatewaySync: () => ({
      rules: [{ pattern: "orders:order:{id}", requires: ["orders:sales:order:view"] }, { pattern: "orders:news", public: true }],
      keys: { keys: [{ kty: "OKP", crv: "Ed25519", kid: "k1", x: "abc" }] },
    }),
  };
}

describe("sync on boot and the push gateway", () => {
  const env = { LOGRES_SYNC_ON_BOOT: "true" };

  it("does not sync unless asked; asked, it sends the definitions, then the push rules and public keys", async () => {
    const quiet = await boot({ build: { definitions: ROLES, pushes: pushes() } });
    assert.deepEqual(quiet.platform.syncs(), []);
    await quiet.stop();
    const b = await boot({ env, build: { definitions: ROLES, pushes: pushes() } });
    assert.deepEqual(b.platform.syncs(), ["/api/applications/orders/roles/sync", "/api/applications/orders/push/sync"]);
    assert.deepEqual(JSON.parse(b.platform.calls.find((c) => c.path.endsWith("/push/sync"))?.body ?? ""), {
      rules: [{ pattern: "orders:order:{id}", requires: ["orders:sales:order:view"] }, { pattern: "orders:news", public: true }],
      keys: { keys: [{ kty: "OKP", crv: "Ed25519", kid: "k1", x: "abc" }] },
    });
    assert.ok(b.log.records.some((r) => r.level === "info" && r.msg === "logres: synced on boot"));
    await b.stop();
  });

  it("a failed sync is logged with its category and start-up goes on", async () => {
    const platform = new FakePlatform();
    platform.statuses.set("/push/sync", 400);
    const b = await boot({ env, platform, register: onDispatch, build: { definitions: ROLES, pushes: pushes() } });
    const e = b.log.records.filter((r) => r.level === "error");
    assert.equal(e.length, 1);
    assert.equal(e[0]?.msg, "logres: sync on boot failed; the application continues");
    assert.match(String(e[0]?.fields["problems"]), /^push: /);
    assert.equal(await b.dispatch(SHARED), 200);
    await b.stop();
  });

  it("the sync command sends the push category, a dry run sends nothing, and a refusal exits 1", async () => {
    const b = await boot({ build: { pushes: pushes() } });
    assert.equal(await b.built.sync(["--dry-run"]), 0);
    assert.deepEqual(b.platform.syncs(), []);
    assert.equal(await b.built.sync(), 0);
    assert.deepEqual(b.platform.syncs(), ["/api/applications/orders/push/sync"]);
    b.platform.statuses.set("/push/sync", 400);
    assert.equal(await b.built.sync(), 1);
    await b.stop();
  });

  it("no push module syncs no push; a disabled module warns; rules given twice are refused", async () => {
    const none = await boot({ env, build: { definitions: ROLES } });
    assert.deepEqual(none.platform.syncs(), ["/api/applications/orders/roles/sync"]);
    await none.stop();
    const off = { LOGRES_ENABLED: "false" };
    const warned = (b: Booted): boolean => b.log.records.some((r) => r.level === "warn" && /not synced to the gateway/.test(r.msg));
    const disabled = await boot({ env: off, build: { pushes: pushes() } });
    assert.equal(warned(disabled), true);
    await disabled.stop();
    const disabledNone = await boot({ env: off, build: {} });
    assert.equal(warned(disabledNone), false);
    await disabledNone.stop();
    const twice = await refused({
      build: { pushes: pushes(), definitions: { push: { rules: [], keys: { keys: [] } } } },
    });
    assert.match(twice.problems[0]?.message ?? "", /push rules are given twice/);
  });
});

describe("the outbox check and the purge of fw_dispatch_once", () => {
  let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
  before(async () => {
    pg = await acquireTestPostgres();
  });
  after(() => pg.release());

  async function withDb(sets: readonly MigrationSet[], fn: (iso: IsolatedDatabase) => Promise<void>): Promise<void> {
    const iso = await createIsolatedDatabase(pg.baseUrl);
    try {
      const mig = await runMigrations(iso.db, sets);
      assert.ok(mig.ok, JSON.stringify(mig));
      await fn(iso);
    } finally {
      await iso.drop();
    }
  }

  const exec = async (db: Db, sql: string, params: readonly SqlValue[] = []): Promise<void> => {
    const r = await db.execute(sql, params);
    assert.ok(r.ok, JSON.stringify(r));
  };
  const jobs = async (db: Db): Promise<readonly string[]> => {
    const r = await db.query("SELECT job_id FROM fw_dispatch_once ORDER BY job_id");
    assert.ok(r.ok);
    return r.value.rows.map((x) => String(x["job_id"]));
  };
  async function until(what: string, cond: () => boolean | Promise<boolean>): Promise<void> {
    for (let i = 0; i < 1_000; i++) {
      if (await cond()) return;
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.fail(`timed out: ${what}`);
  }

  it("the outbox check is down only for an undelivered row strictly older than stale-after", async () => {
    await withDb([LOGRES_MIGRATION_SET, OUTBOX_MIGRATION_SET], async ({ db }) => {
      const b = await boot({ build: { db }, env: { LOGRES_OUTBOX_STALE_AFTER: "2m" } });
      const status = async (): Promise<string | undefined> => (await b.health()).checks["outbox"]?.status;
      assert.equal(await status(), "UP");
      const put = (id: string, st: number): Promise<void> =>
        exec(
          db,
          `INSERT INTO outbox_messages (id, type, message_group, payload, status, created_at, updated_at, client_id, payload_size)
           VALUES ($1, 'EVENT', 'g', '{}', $2, '2026-12-17T09:58:00Z', '2026-12-17T09:58:00Z', 'acme', 2)`,
          [id, st],
        );
      await put("pending", 0);
      assert.equal(await status(), "UP", "exactly stale-after old");
      b.clock.advanceMs(1);
      const report = await b.health();
      assert.equal(report.checks["outbox"]?.status, "DOWN");
      assert.equal(report.checks["outbox"]?.informational, true);
      for (const [st, want] of [[9, "DOWN"], [1, "UP"], [3, "UP"]] as const) {
        await exec(db, "UPDATE outbox_messages SET status = $1", [st]);
        assert.equal(await status(), want, `status ${st}`);
      }
      await b.stop();
    });
  });

  it("without the tables there is neither check nor loop, and the log says so", async () => {
    await withDb([], async ({ db }) => {
      const b = await boot({ build: { db } });
      const names = Object.keys((await b.health()).checks);
      assert.deepEqual(names, ["flowcatalyst"]);
      assert.ok(b.log.records.some((r) => /no outbox_messages table/.test(r.msg)));
      assert.ok(b.log.records.some((r) => /no fw_dispatch_once table/.test(r.msg)));
      await b.stop();
    });
  });

  it("the purge runs at start-up and every interval, by the application's clock, and skips while another replica holds the lock", async () => {
    await withDb([LOGRES_MIGRATION_SET], async ({ db }) => {
      const at = (job: string, iso: string): Promise<void> =>
        exec(db, "INSERT INTO fw_dispatch_once (handler, job_id, processed_at) VALUES ('h', $1, $2::timestamptz)", [job, iso]);
      await at("old", "2026-12-16T09:59:59Z");
      await at("edge", "2026-12-16T10:00:00Z");
      await at("new", "2026-12-17T09:00:00Z");
      const clock = FakeClock.atIso(NOW);
      const locks = memoryLockStore(clock);
      const b = await boot({
        clock,
        build: { db, lockStore: locks.store },
        env: { LOGRES_RECEIVERS_ONCE_RETENTION: "1d", LOGRES_RECEIVERS_ONCE_PURGE_INTERVAL: "1m" },
      });
      assert.deepEqual(await jobs(db), ["edge", "new", "old"], "nothing before the loops start");
      b.startLoops();
      await until("first purge", async () => (await jobs(db)).length === 2);
      assert.deepEqual(await jobs(db), ["edge", "new"]);
      const line = b.log.records.find((r) => /purged old fw_dispatch_once rows/.test(r.msg));
      assert.equal(line?.fields["rows"], 1);
      await b.stop();

      clock.advanceMs(1);
      const held = await locks.store.withLock(LockKey.service("fw-dispatch-once-purge"), 60_000, 0, async () => {
        const other = await boot({
          clock,
          build: { db, lockStore: locks.store },
          env: { LOGRES_RECEIVERS_ONCE_RETENTION: "1d" },
        });
        other.startLoops();
        await new Promise((r) => setTimeout(r, 50));
        await other.stop();
        return jobs(db);
      });
      assert.ok(held.ok, JSON.stringify(held));
      assert.match(JSON.stringify(held), /"edge"/, "purged while the lock was held elsewhere");

      const after = await boot({ clock, build: { db }, env: { LOGRES_RECEIVERS_ONCE_RETENTION: "1d" } });
      after.startLoops();
      await until("purge without a lock store", async () => (await jobs(db)).length === 1);
      assert.deepEqual(await jobs(db), ["new"]);
      await after.stop();
    });
  });

  it("a failing purge is logged and the loop stays up", async () => {
    await withDb([LOGRES_MIGRATION_SET], async ({ db }) => {
      const b = await boot({ build: { db } });
      await exec(db, "ALTER TABLE fw_dispatch_once RENAME COLUMN processed_at TO gone");
      b.startLoops();
      await until("the warning", () => b.log.records.some((r) => /purging fw_dispatch_once failed/.test(r.msg)));
      assert.equal((await b.health()).checks["background:flowcatalyst-once-purge"]?.status, "UP");
      await b.stop();
    });
  });
});

describe("the platform's credentials", () => {
  const withToken = (token: string): FakePlatform => Object.assign(new FakePlatform(), { token });
  const logged = (b: Booted): readonly string[] =>
    b.log.records.filter((r) => /platform not usable|credentials accepted|receiver handlers/.test(r.msg)).map((r) => `${r.level} ${r.msg}`);
  const check = async (b: Booted): Promise<readonly unknown[]> => {
    const c = (await b.health()).checks["flowcatalyst"];
    return [c?.status, c?.informational];
  };

  it("good ones are logged with the principal handlers run as; without handlers there is none to name", async () => {
    const b = await boot({ register: onDispatch });
    assert.deepEqual(await check(b), ["UP", true]);
    await b.stop();
    assert.deepEqual(logged(b), [
      "info logres: platform reachable, credentials accepted",
      "info logres: receiver handlers run as the application's service principal",
    ]);
    assert.ok(b.log.records.some((r) => r.fields["principal"] === "prn_orders"));
    const none = await boot();
    await none.stop();
    assert.equal(logged(none).length, 1);
  });

  it("a token that names no service principal: the check is down while there are handlers, and says why", async () => {
    const user = tokenOf({ type: "USER", sub: "prn_ann" });
    const b = await boot({ register: onDispatch, platform: withToken(user) });
    assert.deepEqual(await check(b), ["DOWN", true]);
    assert.equal(await b.dispatch(SHARED), 503);
    await b.stop();
    assert.match(logged(b)[1] ?? "", /^warn logres: cannot run receiver handlers yet/);
    assert.equal(JSON.stringify(b.log.records).includes(user), false);
    const none = await boot({ platform: withToken(user) });
    assert.deepEqual(await check(none), ["UP", true], "nothing here runs as it");
    await none.stop();
  });

  it("refused ones never stop the start-up: a warning and the health check", async () => {
    const platform = new FakePlatform();
    platform.statuses.set("/oauth/token", 401);
    const b = await boot({ register: onDispatch, platform });
    assert.deepEqual(await check(b), ["DOWN", true]);
    await b.stop();
    assert.match(logged(b)[0] ?? "", /^warn logres: platform not usable at start-up/);
    assert.equal(JSON.stringify(b.log.records).includes("hunter"), false);
  });
});

describe("connecting a module", () => {
  /** What `serveLongRuns` uses of the built runs. */
  function runs(local = false) {
    const targets: string[] = [];
    const fake = {
      module: "longrun",
      endpoint: "long-runs",
      jobPattern: (app: string) => `${app}:long-run:*`,
      deliversLocally: () => local,
      deliverTo: (app: string, target: string) => (targets.push(`${app} ${target}`), ok(undefined)),
      consume: async () => ok({ kind: "defer", delayMs: 5_000 }),
    };
    return { targets, runs: fake as unknown as Runs };
  }
  const BASE = { LOGRES_SUBSCRIPTION_TARGET_BASE_URL: "https://orders.example.test" };

  it("long runs: their jobs' target, the deliveries, and the end event in the sync", async () => {
    const b = await boot({ env: BASE, build: { definitions: ROLES } });
    const r = runs();
    const served = serveLongRuns(b.built, r.runs);
    assert.ok(served.ok, JSON.stringify(served));
    assert.deepEqual(r.targets, ["orders https://orders.example.test/fc/dispatch/long-runs"]);
    const body = "{}";
    const res = await b.post("/fc/dispatch/long-runs", body, {
      "X-Logres-Signature": computeSignatureHex(SHARED, TS, body),
      "X-Logres-Timestamp": TS,
      "X-Dispatch-Job-Id": "dj_1",
      "X-Event-Type": "orders:long-run:run:step",
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ack: false, delaySeconds: 5 });
    assert.equal(await b.built.sync(), 0);
    const sent = b.platform.calls.find((c) => c.path.endsWith("/event-types/sync"));
    assert.match(sent?.body ?? "", /"orders:long-run:run:ended"/);
    const again = serveLongRuns(b.built, runs().runs);
    assert.ok(!again.ok);
    await b.stop();
  });

  it("is refused with all missing settings at once, and for a module that delivers its own jobs", async () => {
    const b = await boot({ env: { LOGRES_RECEIVERS_ENABLED: "false" } });
    const res = serveLongRuns(b.built, runs().runs);
    assert.ok(!res.ok);
    assert.deepEqual(res.error.problems.map((p) => p.key), [
      "logres.subscription-target-base-url",
      "logres.receivers.enabled",
    ]);
    const local = serveLongRuns(b.built, runs(true).runs);
    assert.ok(!local.ok);
    assert.match(local.error.problems[0]?.message ?? "", /localDelivery/);
    await b.stop();
  });

  it("with the platform disabled nothing is registered, and the log says who delivers", async () => {
    const off = { LOGRES_ENABLED: "false" };
    for (const [local, want] of [[true, "info"], [false, "warn"]] as const) {
      const b = await boot({ env: off });
      const r = runs(local);
      assert.ok(serveLongRuns(b.built, r.runs).ok);
      assert.deepEqual(r.targets, []);
      assert.equal(b.log.records.find((l) => /dispatch jobs of long-running operations/.test(l.msg))?.level, want);
      await b.stop();
    }
  });

  it("pushBaseUrl is the platform's API, for the UI module's push gateway; a disabled module has none (Go PushBaseURL)", async () => {
    const b = await boot({ env: { LOGRES_BASE_URL: "https://platform.example.test//" } }); // trailing slashes are not kept
    assert.equal(b.built.pushBaseUrl, "https://platform.example.test/api");
    await b.stop();
    const disabled = await boot({ env: { LOGRES_ENABLED: "false" } });
    assert.equal(disabled.built.pushBaseUrl, undefined);
    await disabled.stop();
  });

  it("platformFlags is the flags module's platform driver over the module's client; a disabled module refuses it", async () => {
    const b = await boot();
    const driver = platformFlags(b.built);
    assert.ok(driver.ok);
    assert.equal(driver.value.name, "platform");
    const flag = defineBoolFlag("checkout.v2", false);
    assert.ok(flag.ok);
    const synced = await driver.value.manager?.syncDefinitions([flag.value.definition]);
    assert.equal(synced?.ok, true, JSON.stringify(synced));
    assert.deepEqual(b.platform.syncs(), ["/api/applications/orders/flags/sync"]);
    await b.stop();
    const disabled = await boot({ env: { LOGRES_ENABLED: "false" } });
    const refusal = platformFlags(disabled.built);
    assert.ok(!refusal.ok);
    assert.equal(refusal.error.problems[0]?.key, "logres.enabled");
    await disabled.stop();
  });
});

describe("a deployment that sets only the legacy spelling (config-and-code section 8a)", () => {
  const legacyEnv = {
    FLOWCATALYST_BASE_URL: "https://platform.example.test",
    FLOWCATALYST_APPLICATION: "orders",
    FLOWCATALYST_CLIENT_ID: "orders-sa",
    FLOWCATALYST_CLIENT_SECRET: "client-hunter2",
    FLOWCATALYST_RECEIVERS_SIGNING_SECRET: SHARED,
  };

  it("still starts, serves a signed delivery, and warns once per setting without a value", async () => {
    const b = await boot({ bare: true, env: legacyEnv, register: onDispatch });
    assert.equal(await b.dispatch(SHARED), 200);
    await b.stop();
    const warned = b.log.records.filter((r) => r.level === "warn" && r.fields["legacyKey"] !== undefined);
    assert.deepEqual(
      warned.map((r) => [r.fields["legacyKey"], r.fields["key"]]),
      [
        ["flowcatalyst.base-url", "logres.base-url"],
        ["flowcatalyst.application", "logres.application"],
        ["flowcatalyst.client-id", "logres.client-id"],
        ["flowcatalyst.client-secret", "logres.client-secret"],
        ["flowcatalyst.receivers.signing-secret", "logres.receivers.signing-secret"],
      ],
    );
    assert.equal(JSON.stringify(warned).includes("orders"), false, "a warning never names a value");
    const everything = JSON.stringify(b.log.records);
    for (const v of ["client-hunter2", SHARED]) assert.equal(everything.includes(v), false, `${v} is not logged`);
  });

  it("the same settings in the canonical spelling start without a warning", async () => {
    const b = await boot({ register: onDispatch });
    await b.stop();
    assert.deepEqual(b.log.records.filter((r) => r.fields["legacyKey"] !== undefined), []);
  });

  it("naming both spellings of one setting refuses start-up, naming the canonical key", async () => {
    const e = await refused({ env: { FLOWCATALYST_APPLICATION: "orders" } });
    assert.equal(e.problems.length, 1);
    assert.equal(e.problems[0]?.key, "logres.application");
  });
});
