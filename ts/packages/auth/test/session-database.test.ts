import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import {
  AUTH_MIGRATION_SET,
  CookieKeys,
  SessionManager,
  cookieSessionStore,
  databaseSessionStore,
  encodeBase64Url,
  handleHash,
  isWellFormedHandle,
  memorySessionStore,
  redisSessionStore,
  type AuthPrincipal,
  type SessionStore,
} from "../src/index.ts";
import { runMigrations } from "@seroni/db";
import {
  FakeClock,
  acquireTestPostgres,
  acquireTestRedis,
  createIsolatedDatabase,
} from "@seroni/testing";

const T0 = Date.UTC(2026, 9, 13, 8, 0, 0);

const principal: AuthPrincipal = {
  id: "prn_0001",
  kind: "USER",
  name: "Ada \"Quoted\" caf\u00e9 \u{1F600}",
  email: "ada@example.test",
  tier: "ANCHOR",
  homeClient: "clt_0001",
  clients: ["*"],
  applications: ["orders:orders"],
  roles: ["orders:operator"],
  scopes: ["ignored:never-stored"],
};

// What Go's manager writes (contract 6.1): this literal is the documented format, not our encoder's output.
const GO_RECORD = JSON.stringify({
  v: 1,
  principal: { id: "prn_0001", kind: "USER", name: "Ada", email: "ada@example.test" },
  tier: "ANCHOR",
  homeClient: "clt_0001",
  clients: ["*"],
  applications: ["*"],
  roles: ["ingestor:operator"],
  authTime: "2026-10-13T08:00:00Z",
  createdAt: "2026-10-13T08:00:03Z",
  lastSeenAt: "2026-10-13T08:00:03Z",
  absoluteExpiresAt: "2026-10-13T16:00:03Z",
});

const GO_KEYS = [
  "v", "principal", "tier", "homeClient", "clients", "applications", "roles",
  "authTime", "createdAt", "lastSeenAt", "absoluteExpiresAt",
];

function expectedHash(handle: string): string {
  return encodeBase64Url(new Uint8Array(createHash("sha256").update(handle, "ascii").digest()));
}

async function shapeAndRoundTrip(manager: SessionManager, handle: string): Promise<void> {
  const live = await manager.session(handle);
  assert.ok(live.ok && live.value !== null, JSON.stringify(live));
  assert.equal(live.value.record.principal.name, principal.name);
  assert.deepEqual(live.value.record.principal.roles, ["orders:operator"]);
  assert.deepEqual(live.value.record.principal.scopes, [], "permissions are never stored");
}

describe("session handles", () => {
  it("hashes as base64url of SHA-256 and rejects malformed handles", () => {
    const h = "A".repeat(43);
    assert.equal(handleHash(h), expectedHash(h));
    assert.equal(handleHash(h).length, 43);
    assert.equal(isWellFormedHandle(h), true);
    for (const bad of ["", "A".repeat(42), "A".repeat(44), "A".repeat(42) + "=", "A".repeat(42) + "+"]) {
      assert.equal(isWellFormedHandle(bad), false, bad);
    }
  });
});

describe("databaseSessionStore against PostgreSQL (Go's fw_session)", () => {
  it("stores Go's record shape as a jsonb object under the base64url hash, and reads a Go-written row", async () => {
    const pg = await acquireTestPostgres();
    const iso = await createIsolatedDatabase(pg.baseUrl);
    try {
      assert.equal((await runMigrations(iso.db, [AUTH_MIGRATION_SET])).ok, true);
      const clock = new FakeClock(T0);
      const store = databaseSessionStore(iso.db, { clock });
      const manager = new SessionManager(store, { clock, idleMs: 60_000, absoluteMs: 3_600_000 });

      const created = await manager.createSession(principal, T0);
      assert.ok(created.ok, JSON.stringify(created));
      const handle = created.value;
      assert.equal(isWellFormedHandle(handle), true);

      const raw = await iso.db.query(
        `SELECT id_hash, kind, jsonb_typeof(data) AS t, data::text AS txt, expires_at FROM fw_session`,
      );
      assert.ok(raw.ok, JSON.stringify(raw));
      assert.equal(raw.value.rows.length, 1);
      const row = raw.value.rows[0]!;
      assert.equal(row["id_hash"], expectedHash(handle), "only the base64url SHA-256 of the handle is stored");
      assert.equal(row["kind"], "session");
      assert.equal(row["t"], "object", `jsonb holds a ${String(row["t"])}: double encoding`);
      const data = JSON.parse(String(row["txt"])) as Record<string, unknown>;
      assert.deepEqual(Object.keys(data).sort(), [...GO_KEYS].sort());
      assert.equal(data["v"], 1);
      assert.deepEqual(data["principal"], { id: "prn_0001", kind: "USER", name: principal.name, email: principal.email });
      assert.equal(data["authTime"], "2026-10-13T08:00:00Z");
      assert.equal(data["absoluteExpiresAt"], "2026-10-13T09:00:00Z");
      assert.equal(new Date(String(row["expires_at"])).getTime(), T0 + 60_000, "expiry is the earlier of idle and absolute");
      await shapeAndRoundTrip(manager, handle);

      // A row written the way Go writes it is read here.
      const goHandle = "G".repeat(43);
      const ins = await iso.db.execute(
        `INSERT INTO fw_session (id_hash, kind, data, expires_at) VALUES ($1, 'session', $2::text::jsonb, $3::timestamptz)`,
        [expectedHash(goHandle), GO_RECORD, new Date(T0 + 30_000).toISOString()],
      );
      assert.ok(ins.ok, JSON.stringify(ins));
      const clockLate = new FakeClock(Date.UTC(2026, 9, 13, 8, 0, 4));
      const goManager = new SessionManager(databaseSessionStore(iso.db, { clock: clockLate }), {
        clock: clockLate,
        idleMs: 60_000,
        absoluteMs: 3_600_000,
      });
      const live = await goManager.session(goHandle);
      assert.ok(live.ok && live.value !== null, JSON.stringify(live));
      assert.equal(live.value.record.principal.id, "prn_0001");
      assert.deepEqual(live.value.record.principal.roles, ["ingestor:operator"]);
      assert.equal(live.value.record.principal.tier, "ANCHOR");
      assert.equal(live.value.record.principal.homeClient, "clt_0001");
      assert.equal(live.value.record.createdAtMs, Date.UTC(2026, 9, 13, 8, 0, 3));
    } finally {
      await iso.drop();
      pg.release();
    }
  });

  it("is atomic and clock-driven: take once, update only while live, expiry by the injected clock, purge in batches", async () => {
    const pg = await acquireTestPostgres();
    const iso = await createIsolatedDatabase(pg.baseUrl);
    try {
      assert.equal((await runMigrations(iso.db, [AUTH_MIGRATION_SET])).ok, true);
      const clock = new FakeClock(T0);
      const store = databaseSessionStore(iso.db, { clock });
      const made = await store.create("login", '{"a":1}', T0 + 10_000);
      assert.ok(made.ok);
      const other = await store.read("session", made.value);
      assert.ok(other.ok && other.value === null, "another kind is none");
      const malformed = await store.read("login", "short");
      assert.ok(malformed.ok && malformed.value === null, "a malformed handle is none");
      const first = await store.take("login", made.value);
      assert.ok(first.ok && first.value !== null);
      assert.equal((JSON.parse(first.value) as { a: number }).a, 1);
      const second = await store.take("login", made.value);
      assert.ok(second.ok && second.value === null, "a login completes once");

      const s = await store.create("session", '{"n":1}', T0 + 10_000);
      assert.ok(s.ok);
      const upd = await store.update("session", s.value, '{"n":2}', T0 + 20_000);
      assert.ok(upd.ok && upd.value === s.value, "server stores keep the handle");
      clock.advanceMs(25_000);
      const gone = await store.read("session", s.value);
      assert.ok(gone.ok && gone.value === null, "expired records are refused whatever the purge did");
      const stale = await store.update("session", s.value, '{"n":3}', T0 + 90_000);
      assert.ok(stale.ok, "updating a record that is gone is a no-op, as in Go");
      const stillGone = await store.read("session", s.value);
      assert.ok(stillGone.ok && stillGone.value === null, "an expired record is not brought back");

      for (let i = 0; i < 3; i++) assert.ok((await store.create("session", "{}", T0 + 1)).ok);
      const purged = await store.purgeExpired?.(2);
      assert.ok(purged?.ok);
      assert.equal(purged.value, 2);
      const left = await iso.db.query(`SELECT count(*)::int AS n FROM fw_session`);
      assert.ok(left.ok);
      assert.equal(left.value.rows[0]!["n"], 2);
    } finally {
      await iso.drop();
      pg.release();
    }
  });
});

describe("redisSessionStore (Go's key and value)", () => {
  it("writes fw:sess:{kind}:{hash} = '{expiresAtMs}\\n{json}' with a PX ttl, and reads a Go-written value", async () => {
    const rd = await acquireTestRedis();
    const redis = rd.connect();
    try {
      const clock = new FakeClock(T0);
      // Go's default prefix is "fw:sess:"; a random segment keeps this test apart from other workers.
      const prefix = `fw:sess:${randomUUID()}:`;
      const store = redisSessionStore(redis, { keyPrefix: prefix, clock });
      const manager = new SessionManager(store, { clock, idleMs: 60_000, absoluteMs: 3_600_000 });
      const created = await manager.createSession(principal, T0);
      assert.ok(created.ok, JSON.stringify(created));
      const key = `${prefix}session:${expectedHash(created.value)}`;
      const value = await redis.command("GET", key);
      assert.ok(value.ok, JSON.stringify(value));
      const text = String(value.value);
      const nl = text.indexOf("\n");
      assert.equal(text.slice(0, nl), String(T0 + 60_000), "the application's clock decides expiry");
      const data = JSON.parse(text.slice(nl + 1)) as Record<string, unknown>;
      assert.deepEqual(Object.keys(data).sort(), [...GO_KEYS].sort());
      const ttl = await redis.command("PTTL", key);
      assert.ok(ttl.ok && Number(ttl.value) > 0 && Number(ttl.value) <= 60_000, `ttl ${String(ttl.ok ? ttl.value : "")}`);
      await shapeAndRoundTrip(manager, created.value);

      // A value written the way Go writes it.
      const goHandle = "H".repeat(43);
      const set = await redis.command(
        "SET",
        `${prefix}session:${expectedHash(goHandle)}`,
        `${T0 + 30_000}\n${GO_RECORD}`,
        "PX",
        "30000",
      );
      assert.ok(set.ok, JSON.stringify(set));
      const live = await manager.session(goHandle);
      assert.ok(live.ok && live.value !== null, JSON.stringify(live));
      assert.equal(live.value.record.principal.id, "prn_0001");

      // take is GETDEL; update does not bring a deleted record back (XX).
      const login = await store.create("login", '{"x":1}', T0 + 10_000);
      assert.ok(login.ok);
      assert.ok((await store.take("login", login.value)).ok);
      const again = await store.take("login", login.value);
      assert.ok(again.ok && again.value === null);
      const dead = await store.update("login", login.value, '{"x":2}', T0 + 10_000);
      assert.ok(dead.ok, "a gone record is a no-op, as in Go");
      const still = await redis.command("GET", `${prefix}login:${expectedHash(login.value)}`);
      assert.ok(still.ok && still.value === null, "XX: nothing was written");

      clock.advanceMs(61_000);
      const expired = await manager.session(created.value);
      assert.ok(expired.ok && expired.value === null);
    } finally {
      await redis.close();
      rd.release();
    }
  });
});

describe("cookie and memory stores", () => {
  it("the cookie store seals the record, reads it back, and refuses a record too big for a cookie", async () => {
    const clock = new FakeClock(T0);
    const keys = CookieKeys.of("k1:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8");
    const store = cookieSessionStore(keys, { clock });
    assert.equal(store.revocable, false);
    const manager = new SessionManager(store, { clock, idleMs: 60_000, absoluteMs: 3_600_000 });
    const created = await manager.createSession(principal, T0);
    assert.ok(created.ok, JSON.stringify(created));
    assert.ok(!created.value.includes("ada@example.test"), "sealed, not readable");
    await shapeAndRoundTrip(manager, created.value);
    const tampered = created.value.slice(0, -2) + (created.value.endsWith("AA") ? "BB" : "AA");
    const bad = await store.read("session", tampered);
    assert.ok(bad.ok && bad.value === null);
    const huge = await store.create("session", JSON.stringify({ pad: "x".repeat(5000) }), T0 + 1000);
    assert.equal(huge.ok, false);
    clock.advanceMs(61_000);
    const old = await store.read("session", created.value);
    assert.ok(old.ok && old.value === null);
  });

  it("the memory store drops what expired and a taken record is gone", async () => {
    const clock = new FakeClock(T0);
    const store: SessionStore = memorySessionStore({ clock });
    const a = await store.create("login", "{}", T0 + 1000);
    assert.ok(a.ok && isWellFormedHandle(a.value));
    assert.ok((await store.take("login", a.value)).ok);
    const b = await store.take("login", a.value);
    assert.ok(b.ok && b.value === null);
    const c = await store.create("session", "{}", T0 + 1000);
    assert.ok(c.ok);
    clock.advanceMs(1000);
    const d = await store.read("session", c.value);
    assert.ok(d.ok && d.value === null);
  });
});
