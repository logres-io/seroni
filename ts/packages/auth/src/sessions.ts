import { createHash, randomBytes } from "node:crypto";
import { err, ok, systemClock, type Clock, type Result } from "@seroni/core";
import type { Db, MigrationSet } from "@seroni/db";
import type { RedisClient } from "@seroni/redis";
import { encodeBase64Url } from "./base64url.ts";
import type { CookieKeys } from "./cookie-keys.ts";

/** The module id is the one Go and Java record in their history, so a shared database is migrated once. */
export const AUTH_MIGRATION_SET: MigrationSet = {
  module: "auth-database",
  migrations: [
    {
      version: 1,
      description: "create_session_table",
      sql: `CREATE TABLE fw_session (
    id_hash    text        PRIMARY KEY,
    kind       text        NOT NULL,
    data       jsonb       NOT NULL,
    expires_at timestamptz NOT NULL
);
CREATE INDEX fw_session_expires_at ON fw_session (expires_at);
`,
    },
  ],
};

/** What a stored record is: a browser session or a login in flight (contract 6.3). */
export type RecordKind = "session" | "login";

/**
 * The session store of contract 6.3. A record is JSON text; the store never reads it. Expiry is
 * an epoch millisecond decided by the injected clock. A failure is an `err`, never "none".
 */
export interface SessionStore {
  readonly driver: "cookie" | "database" | "redis" | "memory";
  /** False for the cookie store: logout cannot revoke a copy of the cookie. */
  readonly revocable: boolean;
  /** Stores a new record; the result is the handle (the cookie value). */
  create(kind: RecordKind, json: string, expiresAtMs: number): Promise<Result<string, string>>;
  /** `null` when absent, expired, of another kind, or the handle is malformed. */
  read(kind: RecordKind, handle: string): Promise<Result<string | null, string>>;
  /** Read and delete in one atomic step (not atomic for the cookie store). */
  take(kind: RecordKind, handle: string): Promise<Result<string | null, string>>;
  /** Replaces a record that still exists; the result is the handle to send from now on. */
  update(kind: RecordKind, handle: string, json: string, expiresAtMs: number): Promise<Result<string, string>>;
  /** Absent is not an error. */
  delete(kind: RecordKind, handle: string): Promise<Result<void, string>>;
  /** Deletes expired records, at most `limit`, and returns how many. */
  purgeExpired?(limit?: number): Promise<Result<number, string>>;
}

export interface SessionStoreOptions {
  readonly clock?: Clock;
}

export const PURGE_BATCH = 1000;
const HANDLE_RE = /^[A-Za-z0-9_-]{43}$/;
const MAX_COOKIE_VALUE = 3_800;

/** 32 random bytes, base64url without padding. */
export function newHandle(): string {
  return encodeBase64Url(new Uint8Array(randomBytes(32)));
}

export function isWellFormedHandle(handle: string): boolean {
  return HANDLE_RE.test(handle);
}

/** What a server store keeps in place of the handle: base64url of SHA-256 of its ASCII bytes. */
export function handleHash(handle: string): string {
  return encodeBase64Url(new Uint8Array(createHash("sha256").update(handle, "utf8").digest()));
}

/** Java's `Instant.toString`: seconds, then a fraction of 3, 6 or 9 digits only when needed. */
export function javaInstant(ms: number): string {
  const iso = new Date(ms).toISOString();
  return ms % 1000 === 0 ? `${iso.slice(0, 19)}Z` : iso;
}

export function generateSessionId(): string {
  return newHandle();
}

// ---------------------------------------------------------------------------
// memory
// ---------------------------------------------------------------------------

/** Records kept in this process only: for tests and a single replica. Every 1024 creations the expired ones go. */
export function memorySessionStore(opts: SessionStoreOptions = {}): SessionStore {
  const clock = opts.clock ?? systemClock();
  const entries = new Map<string, { json: string; expiresAtMs: number }>();
  let creates = 0;
  const key = (kind: RecordKind, handle: string): string => `${kind}:${handle}`;
  const now = (): number => Number(clock.now());
  return {
    driver: "memory",
    revocable: true,
    async create(kind, json, expiresAtMs) {
      const handle = newHandle();
      entries.set(key(kind, handle), { json, expiresAtMs });
      creates++;
      if (creates % 1024 === 0) {
        const t = now();
        for (const [k, e] of entries) if (t >= e.expiresAtMs) entries.delete(k);
      }
      return ok(handle);
    },
    async read(kind, handle) {
      if (!isWellFormedHandle(handle)) return ok(null);
      const k = key(kind, handle);
      const e = entries.get(k);
      if (e === undefined) return ok(null);
      if (now() >= e.expiresAtMs) {
        entries.delete(k);
        return ok(null);
      }
      return ok(e.json);
    },
    async take(kind, handle) {
      if (!isWellFormedHandle(handle)) return ok(null);
      const k = key(kind, handle);
      const e = entries.get(k);
      entries.delete(k);
      return ok(e === undefined || now() >= e.expiresAtMs ? null : e.json);
    },
    async update(kind, handle, json, expiresAtMs) {
      if (isWellFormedHandle(handle)) {
        const k = key(kind, handle);
        if (entries.has(k)) entries.set(k, { json, expiresAtMs });
      }
      return ok(handle);
    },
    async delete(kind, handle) {
      if (isWellFormedHandle(handle)) entries.delete(key(kind, handle));
      return ok(undefined);
    },
    async purgeExpired() {
      const t = now();
      let n = 0;
      for (const [k, e] of entries) {
        if (t >= e.expiresAtMs) {
          entries.delete(k);
          n++;
        }
      }
      return ok(n);
    },
  };
}

// ---------------------------------------------------------------------------
// cookie (sealed, section 6.5)
// ---------------------------------------------------------------------------

/** The record travels in the cookie, sealed with `auth.cookie-keys`. Nothing is kept on the server. */
export function cookieSessionStore(cookieKeys: CookieKeys, opts: SessionStoreOptions = {}): SessionStore {
  const clock = opts.clock ?? systemClock();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const seal = (kind: RecordKind, json: string, expiresAtMs: number): Result<string, string> => {
    let data: unknown;
    try {
      data = JSON.parse(json);
    } catch {
      return err("a session record is not JSON");
    }
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
      return err("a session record is not a JSON object");
    }
    const sealed = cookieKeys.seal(kind, JSON.stringify({ exp: javaInstant(expiresAtMs), data }));
    if (sealed.length > MAX_COOKIE_VALUE) {
      return err(
        `a sealed ${kind} record is ${sealed.length} characters, over ${MAX_COOKIE_VALUE}; use the database or redis store`,
      );
    }
    return ok(sealed);
  };
  const open = (kind: RecordKind, handle: string): string | null => {
    const opened = cookieKeys.open(kind, handle);
    if (!opened.ok) return null;
    try {
      const env = JSON.parse(decoder.decode(opened.value)) as { exp?: unknown; data?: unknown };
      if (typeof env.exp !== "string") return null;
      const exp = Date.parse(env.exp);
      if (!Number.isFinite(exp) || Number(clock.now()) >= exp) return null;
      if (typeof env.data !== "object" || env.data === null || Array.isArray(env.data)) return null;
      return JSON.stringify(env.data);
    } catch {
      return null;
    }
  };
  return {
    driver: "cookie",
    revocable: false,
    async create(kind, json, expiresAtMs) {
      return seal(kind, json, expiresAtMs);
    },
    async read(kind, handle) {
      return ok(open(kind, handle));
    },
    async take(kind, handle) {
      return ok(open(kind, handle));
    },
    async update(kind, _handle, json, expiresAtMs) {
      return seal(kind, json, expiresAtMs);
    },
    async delete() {
      return ok(undefined);
    },
  };
}

// ---------------------------------------------------------------------------
// database (fw_session)
// ---------------------------------------------------------------------------

// `$n::text::jsonb`: Bun.SQL would otherwise JSON-encode the string a second time.
const CREATE_SQL = `INSERT INTO fw_session (id_hash, kind, data, expires_at) VALUES ($1, $2, $3::text::jsonb, $4::timestamptz)`;
const READ_SQL = `SELECT data::text AS data FROM fw_session WHERE id_hash = $1 AND kind = $2 AND expires_at > $3::timestamptz`;
const TAKE_SQL = `DELETE FROM fw_session WHERE id_hash = $1 AND kind = $2 RETURNING data::text AS data, expires_at <= $3::timestamptz AS expired`;
const UPDATE_SQL = `UPDATE fw_session SET data = $1::text::jsonb, expires_at = $2::timestamptz WHERE id_hash = $3 AND kind = $4 AND expires_at > $5::timestamptz`;
const DELETE_SQL = `DELETE FROM fw_session WHERE id_hash = $1 AND kind = $2`;
const PURGE_SQL = `DELETE FROM fw_session WHERE id_hash IN (SELECT id_hash FROM fw_session WHERE expires_at <= $1::timestamptz LIMIT $2)`;

/** Table `fw_session` in the default database; the same rows as the Go store, so replicas of either language share them. */
export function databaseSessionStore(db: Db, opts: SessionStoreOptions = {}): SessionStore {
  const clock = opts.clock ?? systemClock();
  const nowIso = (): string => new Date(Number(clock.now())).toISOString();
  const iso = (ms: number): string => new Date(ms).toISOString();
  return {
    driver: "database",
    revocable: true,
    async create(kind, json, expiresAtMs) {
      const handle = newHandle();
      const res = await db.execute(CREATE_SQL, [handleHash(handle), kind, json, iso(expiresAtMs)]);
      return res.ok ? ok(handle) : err(`the session store could not create: ${res.error.message}`);
    },
    async read(kind, handle) {
      if (!isWellFormedHandle(handle)) return ok(null);
      const res = await db.query(READ_SQL, [handleHash(handle), kind, nowIso()]);
      if (!res.ok) return err(`the session store could not read: ${res.error.message}`);
      const row = res.value.rows[0];
      return ok(row === undefined ? null : String(row["data"]));
    },
    async take(kind, handle) {
      if (!isWellFormedHandle(handle)) return ok(null);
      const res = await db.query(TAKE_SQL, [handleHash(handle), kind, nowIso()]);
      if (!res.ok) return err(`the session store could not take: ${res.error.message}`);
      const row = res.value.rows[0];
      if (row === undefined || row["expired"] === true) return ok(null);
      return ok(String(row["data"]));
    },
    async update(kind, handle, json, expiresAtMs) {
      if (!isWellFormedHandle(handle)) return ok(handle);
      const res = await db.execute(UPDATE_SQL, [json, iso(expiresAtMs), handleHash(handle), kind, nowIso()]);
      return res.ok ? ok(handle) : err(`the session store could not update: ${res.error.message}`);
    },
    async delete(kind, handle) {
      if (!isWellFormedHandle(handle)) return ok(undefined);
      const res = await db.execute(DELETE_SQL, [handleHash(handle), kind]);
      return res.ok ? ok(undefined) : err(`the session store could not delete: ${res.error.message}`);
    },
    async purgeExpired(limit = PURGE_BATCH) {
      const res = await db.execute(PURGE_SQL, [nowIso(), limit]);
      return res.ok ? ok(res.value) : err(`the session store could not purge: ${res.error.message}`);
    },
  };
}

// ---------------------------------------------------------------------------
// redis (fw:sess:{kind}:{hash}, value "{expiresAt ms}\n{json}")
// ---------------------------------------------------------------------------

export const DEFAULT_REDIS_SESSION_PREFIX = "fw:sess:";

export function redisSessionStore(
  redis: RedisClient,
  opts: SessionStoreOptions & { readonly keyPrefix?: string } = {},
): SessionStore {
  const clock = opts.clock ?? systemClock();
  const prefix = opts.keyPrefix ?? DEFAULT_REDIS_SESSION_PREFIX;
  const key = (kind: RecordKind, handle: string): string => `${prefix}${kind}:${handle === "" ? "" : handleHash(handle)}`;
  const value = (json: string, expiresAtMs: number): string => `${Math.trunc(expiresAtMs)}\n${json}`;
  const ttl = (expiresAtMs: number): string =>
    String(Math.max(1, Math.trunc(expiresAtMs - Number(clock.now()))));
  const live = (v: string | null | undefined): string | null => {
    if (v === null || v === undefined) return null;
    const nl = v.indexOf("\n");
    if (nl < 0) return null;
    const expires = Number(v.slice(0, nl));
    if (!Number.isFinite(expires) || Number(clock.now()) >= expires) return null;
    return v.slice(nl + 1);
  };
  return {
    driver: "redis",
    revocable: true,
    async create(kind, json, expiresAtMs) {
      const handle = newHandle();
      const res = await redis.command("SET", key(kind, handle), value(json, expiresAtMs), "PX", ttl(expiresAtMs));
      return res.ok ? ok(handle) : err(`the redis session store could not create: ${res.error.message}`);
    },
    async read(kind, handle) {
      if (!isWellFormedHandle(handle)) return ok(null);
      const res = await redis.get(key(kind, handle));
      return res.ok ? ok(live(res.value)) : err(`the redis session store could not read: ${res.error.message}`);
    },
    async take(kind, handle) {
      if (!isWellFormedHandle(handle)) return ok(null);
      const res = await redis.command("GETDEL", key(kind, handle));
      if (!res.ok) return err(`the redis session store could not take: ${res.error.message}`);
      return ok(live(typeof res.value === "string" ? res.value : null));
    },
    async update(kind, handle, json, expiresAtMs) {
      if (!isWellFormedHandle(handle)) return ok(handle);
      // XX: a deleted record is not brought back (a nil reply is not an error)
      const res = await redis.command("SET", key(kind, handle), value(json, expiresAtMs), "PX", ttl(expiresAtMs), "XX");
      return res.ok ? ok(handle) : err(`the redis session store could not update: ${res.error.message}`);
    },
    async delete(kind, handle) {
      if (!isWellFormedHandle(handle)) return ok(undefined);
      const res = await redis.del(key(kind, handle));
      return res.ok ? ok(undefined) : err(`the redis session store could not delete: ${res.error.message}`);
    },
  };
}
