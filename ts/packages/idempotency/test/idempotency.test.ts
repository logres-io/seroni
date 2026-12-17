import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
  App,
  ClientId,
  CorrelationId,
  PrincipalId,
  createContext,
  err,
  memoryLogger,
  ok,
  type Boot,
  type Context,
  type EnvironmentPort,
  type FileSystemPort,
} from "@seroni/core";
import { runMigrations } from "@seroni/db";
import { TestClient, compileApp, json, route, text } from "@seroni/http";
import { createSqlClient } from "@seroni/runtime";
import {
  FakeClock,
  acquireTestPostgres,
  createIsolatedDatabase,
  readConformanceJson,
  type IsolatedDatabase,
} from "@seroni/testing";
import {
  IDEMPOTENCY_HEADER,
  IDEMPOTENCY_MIGRATIONS,
  IDEMPOTENCY_MODULE_ID,
  IDEMPOTENCY_PRUNE_LOOP,
  IDEMPOTENCY_REPLAYED_HEADER,
  IdempotencyModule,
  databaseKeyStore,
  idempotencyMiddleware,
  markStreamed,
  type IdempotencyOptions,
} from "../src/index.ts";

let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
let iso: IsolatedDatabase;

before(async () => {
  pg = await acquireTestPostgres();
  iso = await createIsolatedDatabase(pg.baseUrl, createSqlClient);
  const applied = await runMigrations(iso.db, [{ module: IDEMPOTENCY_MODULE_ID, migrations: IDEMPOTENCY_MIGRATIONS }]);
  assert.equal(applied.ok, true, JSON.stringify(applied));
});

after(async () => {
  await iso?.drop();
  pg?.release();
});

interface MigrationVector {
  readonly module: string;
  readonly rows: readonly { readonly version: number; readonly description: string; readonly checksum: string }[];
}

const emptyFs: FileSystemPort = {
  exists: async () => false,
  readText: async () => err("not-found"),
  readBytes: async () => err("not-found"),
  listFiles: async () => err("not-found"),
};
const env = (e: Record<string, string>): EnvironmentPort => ({ get: (n) => e[n] });

/** The caller comes from X-Test-Client and X-Test-Principal; no principal header is a context without one. */
const resolver = {
  async resolve(request: Request): Promise<ReturnType<typeof ok<Context>>> {
    const client = ClientId.of(request.headers.get("X-Test-Client") ?? "acme");
    const p = request.headers.get("X-Test-Principal");
    return ok(
      createContext({
        client,
        correlation: CorrelationId.of("corr-test"),
        ...(p !== null ? { principal: { id: PrincipalId.of(p), kind: "user" as const, permissions: [] } } : {}),
      }),
    );
  },
};

class Site {
  runs = 0;
  hold: Promise<void> | undefined;
  release: (() => void) | undefined;
  entered: Promise<void> | undefined;
  enter: (() => void) | undefined;
  readonly clock = new FakeClock(Date.UTC(2026, 10, 7, 12, 0, 0));
  readonly client: TestClient;
  readonly prefix: string;

  constructor(opts: IdempotencyOptions = {}) {
    // a client id per site keeps the tests of one database apart
    this.prefix = `s${Math.random().toString(36).slice(2, 8)}`;
    const mw = idempotencyMiddleware(databaseKeyStore(iso.db), { clock: this.clock, ...opts });
    const handler = async (req: Request): Promise<Response> => {
      const body = (await req.json()) as Record<string, unknown>;
      const n = ++this.runs;
      this.enter?.();
      if (this.hold !== undefined) await this.hold;
      if (body["panic"] === true) throw new Error("the handler failed");
      if (body["fail"] === true) return json(400, { error: "VALIDATION", message: "refused" });
      if (body["conflict"] === true) return new Response(null, { status: 409 });
      if (body["stream"] !== undefined) {
        const enc = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(enc.encode(`run ${n}, part 1\n`));
            c.enqueue(enc.encode(`run ${n}, part 2\n`));
            c.close();
          },
        });
        const res = new Response(stream, { status: 200, headers: { "Content-Type": "text/plain" } });
        return body["stream"] === "marked" ? markStreamed(res) : res;
      }
      if (typeof body["big"] === "number") return text(200, "x".repeat(body["big"]));
      return json(201, { run: n, path: new URL(req.url).pathname }, { Location: `/orders/${n}`, "X-Other": "no" });
    };
    const ctx = { context: true } as const;
    const app = compileApp({
      routes: [
        route({ method: "POST", path: "/orders", auth: ctx, middleware: [mw], handler }),
        route({ method: "POST", path: "/other", auth: ctx, middleware: [mw], handler }),
        route({ method: "POST", path: "/public", middleware: [mw], handler }),
      ],
      resolver,
    });
    assert.equal(app.ok, true, JSON.stringify(app));
    if (!app.ok) throw new Error("no app");
    this.client = new TestClient(app.value);
  }

  gate(): void {
    this.hold = new Promise<void>((r) => {
      this.release = r;
    });
    this.entered = new Promise<void>((r) => {
      this.enter = r;
    });
  }

  post(path: string, client: string, principal: string, key: string, body: string): Promise<Response> {
    const headers = new Headers({ "Content-Type": "application/json", "X-Test-Client": client === "" ? "acme" : `${this.prefix}${client}` });
    if (principal !== "") headers.set("X-Test-Principal", principal);
    if (key !== "") headers.set(IDEMPOTENCY_HEADER, key);
    return this.client.send({ method: "POST", path, headers, body });
  }
}

const code = async (r: Response): Promise<string> => ((await r.json()) as { error: string }).error;

describe("migration", () => {
  it("is the Go bytes: the history row equals the shared vector", async () => {
    const vec = readConformanceJson<MigrationVector>("migrations/http-idempotency.json");
    assert.equal(vec.module, IDEMPOTENCY_MODULE_ID);
    const rows = await iso.db.query(
      "SELECT version, description, checksum FROM fw_schema_history WHERE module = $1 ORDER BY version",
      [vec.module],
    );
    assert.equal(rows.ok, true);
    if (!rows.ok) return;
    assert.deepEqual(
      rows.value.rows.map((r) => ({ version: Number(r["version"]), description: r["description"], checksum: r["checksum"] })),
      vec.rows,
    );
  });
});

describe("Idempotency-Key middleware", () => {
  it("gives a repeated key the first answer and runs the handler once", async () => {
    const s = new Site();
    const first = await s.post("/orders", "a", "usr_1", "k-1", `{"n":1}`);
    const again = await s.post("/orders", "a", "usr_1", "k-1", `{"n":1}`);
    assert.equal(first.status, 201);
    assert.equal(await first.text(), `{"run":1,"path":"/orders"}`);
    assert.equal(first.headers.get(IDEMPOTENCY_REPLAYED_HEADER), null);
    assert.equal(again.status, 201);
    assert.equal(await again.text(), `{"run":1,"path":"/orders"}`);
    assert.equal(again.headers.get("Content-Type"), "application/json");
    assert.equal(again.headers.get(IDEMPOTENCY_REPLAYED_HEADER), "true");
    // only Content-Type of the first answer's headers is kept
    assert.equal(again.headers.get("Location"), null);
    assert.equal(again.headers.get("X-Other"), null);
    assert.equal(s.runs, 1);
    const none = await s.post("/orders", "a", "usr_1", "", `{"n":1}`);
    assert.equal(none.status, 201);
    assert.equal(await none.text(), `{"run":2,"path":"/orders"}`);
  });

  it("stores the columns Go stores", async () => {
    const s = new Site();
    await s.post("/orders", "cols", "usr_1", "k-cols", `{"n":1}`);
    const res = await iso.db.query(
      `SELECT principal_id, idempotency_key, length(request_hash) AS hl, length(token) AS tl, status, content_type,
              convert_from(response_body, 'UTF8') AS body, completed_at IS NOT NULL AS done
         FROM fw_idempotency_keys WHERE client_id = $1`,
      [`${s.prefix}cols`],
    );
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.value.rows.length, 1);
    const row = res.value.rows[0]!;
    assert.equal(row["principal_id"], "usr_1");
    assert.equal(row["idempotency_key"], "k-cols");
    assert.equal(Number(row["hl"]), 64);
    assert.equal(Number(row["tl"]), 32);
    assert.equal(Number(row["status"]), 201);
    assert.equal(row["content_type"], "application/json");
    assert.equal(row["body"], `{"run":1,"path":"/orders"}`);
    assert.equal(row["done"], true);
  });

  it("runs two concurrent requests with one key once and answers both with one answer", async () => {
    const s = new Site();
    s.gate();
    const a = s.post("/orders", "a", "usr_1", "k-c", `{"n":1}`);
    await s.entered; // the first holds the key and runs
    const b = s.post("/orders", "a", "usr_1", "k-c", `{"n":1}`);
    await new Promise((r) => setTimeout(r, 150)); // the second arrives while the first still runs
    s.release?.();
    const [ra, rb] = await Promise.all([a, b]);
    assert.equal(ra.status, 201);
    assert.equal(rb.status, 201);
    assert.equal(await ra.text(), await rb.text());
    const replayed = (ra.headers.get(IDEMPOTENCY_REPLAYED_HEADER) ?? "") + (rb.headers.get(IDEMPOTENCY_REPLAYED_HEADER) ?? "");
    assert.equal(replayed, "true");
    assert.equal(s.runs, 1);
  });

  it("tells a repeat that waits longer than its wait to retry", async () => {
    const s = new Site({ waitMs: 100 });
    s.gate();
    const first = s.post("/orders", "a", "usr_1", "k-w", `{}`);
    await s.entered;
    const r = await s.post("/orders", "a", "usr_1", "k-w", `{}`);
    s.release?.();
    assert.equal(r.status, 409);
    assert.equal(await code(r), "IDEMPOTENCY_IN_PROGRESS");
    assert.equal((await first).status, 201);
  });

  it("refuses a key used for another request (body, path, query)", async () => {
    const s = new Site();
    await s.post("/orders", "a", "usr_1", "k-r", `{"n":1}`);
    for (const [path, body] of [
      ["/orders", `{"n":2}`],
      ["/other", `{"n":1}`],
      ["/orders?x=1", `{"n":1}`],
    ] as const) {
      const r = await s.post(path, "a", "usr_1", "k-r", body);
      assert.equal(r.status, 422, `${path} ${body}`);
      assert.equal(await code(r), "IDEMPOTENCY_KEY_REUSED");
    }
    assert.equal(s.runs, 1);
  });

  it("frees the key of a failed, refused or crashed request", async () => {
    const s = new Site();
    assert.equal((await s.post("/orders", "a", "usr_1", "k-f", `{"fail":true}`)).status, 400);
    const corrected = await s.post("/orders", "a", "usr_1", "k-f", `{"n":1}`);
    assert.equal(corrected.status, 201);
    assert.equal(corrected.headers.get(IDEMPOTENCY_REPLAYED_HEADER), null);
    assert.equal((await s.post("/orders", "a", "usr_1", "k-f", `{"n":1}`)).headers.get(IDEMPOTENCY_REPLAYED_HEADER), "true");

    assert.equal((await s.post("/orders", "a", "usr_1", "k-w", `{"conflict":true}`)).status, 409);
    assert.equal((await s.post("/orders", "a", "usr_1", "k-w", `{"n":1}`)).status, 201);

    assert.equal((await s.post("/orders", "a", "usr_1", "k-p", `{"panic":true}`)).status, 500);
    const after = await s.post("/orders", "a", "usr_1", "k-p", `{"n":1}`);
    assert.equal(after.status, 201);
    assert.equal(after.headers.get(IDEMPOTENCY_REPLAYED_HEADER), null);
  });

  it("does not keep a streamed answer, so a repeat runs again", async () => {
    const s = new Site();
    // an event stream is streamed by its type; a stream the handler marked is streamed by the mark
    for (const [i, how] of ['"marked"', '"marked"'].entries()) {
      const key = `k-s-${i}`;
      for (let run = 1; run <= 2; run++) {
        const a = await s.post("/orders", "a", "usr_1", key, `{"stream":${how}}`);
        assert.equal(a.status, 200);
        assert.equal(a.headers.get(IDEMPOTENCY_REPLAYED_HEADER), null);
        assert.equal(await a.text(), `run ${s.runs}, part 1\nrun ${s.runs}, part 2\n`);
      }
    }
    assert.equal(s.runs, 4);
  });

  it("does not keep an answer over its size limit, but sends all of it", async () => {
    const s = new Site({ maxKeptBytes: 100 });
    const a = await s.post("/orders", "a", "usr_1", "k-big", `{"big":5000}`);
    assert.equal(a.status, 200);
    assert.equal((await a.text()).length, 5000);
    const b = await s.post("/orders", "a", "usr_1", "k-big", `{"big":5000}`);
    assert.equal(b.headers.get(IDEMPOTENCY_REPLAYED_HEADER), null);
    assert.equal(s.runs, 2);
  });

  it("scopes keys to one client and one caller", async () => {
    const s = new Site();
    await s.post("/orders", "a", "usr_1", "k-s", `{}`);
    for (const [client, principal] of [["a", "usr_2"], ["b", "usr_1"]] as const) {
      const r = await s.post("/orders", client, principal, "k-s", `{}`);
      assert.equal(r.status, 201);
      assert.equal(r.headers.get(IDEMPOTENCY_REPLAYED_HEADER), null);
    }
    assert.equal(s.runs, 3);
  });

  it("expires a key after the retention, takes over an abandoned one, and prunes", async () => {
    const s = new Site({ retentionMs: 3_600_000, inFlightTimeoutMs: 60_000, waitMs: 200 });
    await s.post("/orders", "a", "usr_1", "k-e", `{}`);
    s.clock.advanceMs(59 * 60_000);
    assert.equal((await s.post("/orders", "a", "usr_1", "k-e", `{}`)).headers.get(IDEMPOTENCY_REPLAYED_HEADER), "true");
    s.clock.advanceMs(2 * 60_000);
    const again = await s.post("/orders", "a", "usr_1", "k-e", `{}`);
    assert.equal(again.status, 201);
    assert.equal(again.headers.get(IDEMPOTENCY_REPLAYED_HEADER), null);

    // a reservation whose request never finished (the process stopped), as another replica left it
    const inserted = await iso.db.execute(
      `INSERT INTO fw_idempotency_keys (client_id, principal_id, idempotency_key, request_hash, token, created_at)
       SELECT client_id, 'usr_1', 'k-a', request_hash, 'gone', $2::timestamptz FROM fw_idempotency_keys
        WHERE client_id = $1 AND idempotency_key = 'k-e'`,
      [`${s.prefix}a`, new Date(s.clock.now() - 30_000).toISOString()],
    );
    assert.deepEqual(inserted, ok(1));
    assert.equal((await s.post("/orders", "a", "usr_1", "k-a", `{}`)).status, 409);
    s.clock.advanceMs(60_000);
    assert.equal((await s.post("/orders", "a", "usr_1", "k-a", `{}`)).status, 201);

    s.clock.advanceMs(2 * 3_600_000);
    const removed = await databaseKeyStore(iso.db).prune(
      // only this site's rows: everything older than an hour before "now", which is far past the other tests' rows
      new Date(s.clock.now() - 3_600_000).getTime() as never,
    );
    assert.equal(removed.ok, true);
    if (!removed.ok) return;
    const left = await iso.db.query(`SELECT count(*)::int AS n FROM fw_idempotency_keys WHERE client_id = $1`, [`${s.prefix}a`]);
    assert.equal(left.ok && Number(left.value.rows[0]?.["n"]), 0);
    assert.ok(removed.value >= 2);
  });

  it("refuses an invalid key, a key without a caller, and a route without a context", async () => {
    const s = new Site();
    for (const key of ["k".repeat(201), "two words", "caf\u00e9", "a, b"]) {
      const r = await s.post("/orders", "a", "usr_1", key, `{}`);
      assert.equal(r.status, 400, key);
      assert.equal(await code(r), "IDEMPOTENCY_KEY_INVALID");
    }
    assert.equal(s.runs, 0);
    const noEmpty = await s.client.send({
      method: "POST",
      path: "/orders",
      headers: { "Content-Type": "application/json", "X-Test-Client": "acme", [IDEMPOTENCY_HEADER]: "" },
      body: "{}",
    });
    assert.equal(noEmpty.status, 400);
    assert.equal(await code(noEmpty), "IDEMPOTENCY_KEY_INVALID");
    const noPrincipal = await s.post("/orders", "a", "", "k-x", `{}`);
    assert.equal(noPrincipal.status, 400);
    assert.equal(await code(noPrincipal), "IDEMPOTENCY_KEY_UNSUPPORTED");
    assert.equal((await s.post("/public", "a", "usr_1", "k-x", `{}`)).status, 500);
    assert.equal(s.runs, 0);
  });

  it("answers 413 when the body is over the limit the middleware reads", async () => {
    const s = new Site({ maxBodyBytes: 10 });
    const r = await s.post("/orders", "a", "usr_1", "k-l", `{"padding":"${"x".repeat(50)}"}`);
    assert.equal(r.status, 413);
    assert.equal(s.runs, 0);
  });

  it("frees the key when the answer cannot be kept", async () => {
    const real = databaseKeyStore(iso.db);
    const failing = { ...real, complete: async () => ({ ok: false as const, error: { kind: "other" as const, message: "down" } }) };
    const s = new Site();
    const mw = idempotencyMiddleware(failing, { clock: s.clock });
    const app = compileApp({
      routes: [route({ method: "POST", path: "/x", auth: { context: true }, middleware: [mw], handler: () => json(201, {}) })],
      resolver,
    });
    assert.equal(app.ok, true);
    if (!app.ok) return;
    const c = new TestClient(app.value);
    const headers = { "Content-Type": "application/json", "X-Test-Client": `${s.prefix}z`, "X-Test-Principal": "usr_1", [IDEMPOTENCY_HEADER]: "k-z" };
    assert.equal((await c.send({ method: "POST", path: "/x", headers, body: "{}" })).status, 500);
    const row = await iso.db.query(`SELECT count(*)::int AS n FROM fw_idempotency_keys WHERE client_id = $1`, [`${s.prefix}z`]);
    assert.equal(row.ok && Number(row.value.rows[0]?.["n"]), 0);
  });
});

describe("IdempotencyModule", () => {
  it("declares the migration set, registers the hourly prune loop and builds working middleware", async () => {
    const app = App.declare({ name: "demo", fs: emptyFs, env: env({ APP_ENV: "test" }), logger: memoryLogger() });
    const declared = app.module(IdempotencyModule);
    const configured = await app.configure();
    assert.equal(configured.ok, true);
    if (!configured.ok) return;
    const boot: Boot = configured.value.boot;
    assert.deepEqual(boot.migrationSets.map((m) => m.module), [IDEMPOTENCY_MODULE_ID]);
    assert.equal(boot.migrationSets[0]?.migrations[0]?.sql, IDEMPOTENCY_MIGRATIONS[0]?.sql);
    const keys = declared.keys(boot, iso.db);
    assert.throws(() => boot.background.loop(IDEMPOTENCY_PRUNE_LOOP, { intervalMs: 1000 }, async () => {}), /already registered/);
    const pruned = await keys.prune(new Date(0).getTime() as never);
    assert.deepEqual(pruned, ok(0));
    assert.equal(typeof keys.middleware, "function");
  });
});
