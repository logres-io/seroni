import { createHash, randomBytes } from "node:crypto";
import {
  err,
  ok,
  systemClock,
  type ClientId,
  type Clock,
  type Principal,
  type Result,
} from "@seroni/core";
import type { Db, MigrationSet } from "@seroni/db";
import type { RedisClient } from "@seroni/redis";
import { encodeBase64Url } from "./base64url.ts";
import type { CookieKeys } from "./cookie-keys.ts";

export const AUTH_MIGRATION_SET: MigrationSet = {
  module: "auth",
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

export interface SessionData {
  readonly sessionId: string;
  readonly principal: Principal;
  readonly clientId: ClientId;
  readonly clients: readonly string[];
  readonly createdAtSec: number;
  readonly lastActivitySec: number;
  readonly expiresAtSec: number;
  readonly csrfToken: string;
  readonly refreshToken?: string;
  readonly idToken?: string;
}

export interface SessionStoreOptions {
  readonly clock?: Clock;
  /** Idle timeout in milliseconds (default: 30m). */
  readonly idleTtlMs?: number;
  /** Absolute session lifetime in milliseconds (default: 8h). */
  readonly absoluteTtlMs?: number;
}

export interface SessionStore {
  readonly driver: "cookie" | "database" | "redis";
  get(cookieValue: string): Promise<Result<SessionData | null, string>>;
  put(session: SessionData): Promise<Result<string, string>>;
  rotate(oldCookieValue: string | null, nextSession: SessionData): Promise<Result<string, string>>;
  delete(cookieValue: string): Promise<Result<void, string>>;
  purgeExpired?(): Promise<Result<number, string>>;
}

const DEFAULT_IDLE_TTL_MS = 30 * 60 * 1000;
const DEFAULT_ABSOLUTE_TTL_MS = 8 * 60 * 60 * 1000;

export function generateSessionId(): string {
  return encodeBase64Url(new Uint8Array(randomBytes(32)));
}

export function generateCsrfToken(): string {
  return encodeBase64Url(new Uint8Array(randomBytes(24)));
}

function hashSessionId(id: string): string {
  return createHash("sha256").update(id, "utf8").digest("hex");
}

function isSessionExpired(session: SessionData, nowSec: number, idleTtlSec: number, absoluteTtlSec: number): boolean {
  if (nowSec >= session.expiresAtSec) return true;
  if (nowSec - session.createdAtSec >= absoluteTtlSec) return true;
  if (nowSec - session.lastActivitySec >= idleTtlSec) return true;
  return false;
}

function computeHardExpirySec(session: SessionData, idleTtlSec: number, absoluteTtlSec: number): number {
  const byAbsolute = session.createdAtSec + absoluteTtlSec;
  const byIdle = session.lastActivitySec + idleTtlSec;
  return Math.min(session.expiresAtSec, byAbsolute, byIdle);
}

// ---------------------------------------------------------------------------
// Driver 1: Sealed Cookie (`__Host-fw_session` via CookieKeys AES-256-GCM)
// ---------------------------------------------------------------------------

export function cookieSessionStore(
  cookieKeys: CookieKeys,
  opts: SessionStoreOptions = {},
): SessionStore {
  const clock = opts.clock ?? systemClock();
  const idleTtlSec = Math.max(1, Math.floor((opts.idleTtlMs ?? DEFAULT_IDLE_TTL_MS) / 1000));
  const absoluteTtlSec = Math.max(1, Math.floor((opts.absoluteTtlMs ?? DEFAULT_ABSOLUTE_TTL_MS) / 1000));
  const decoder = new TextDecoder("utf-8", { fatal: true });

  return {
    driver: "cookie",
    async get(cookieValue: string): Promise<Result<SessionData | null, string>> {
      const opened = cookieKeys.open("session", cookieValue);
      if (!opened.ok) return ok(null);
      try {
        const parsed = JSON.parse(decoder.decode(opened.value)) as SessionData;
        if (!parsed || typeof parsed !== "object" || typeof parsed.sessionId !== "string") {
          return ok(null);
        }
        const nowSec = Math.floor(Number(clock.now()) / 1000);
        if (isSessionExpired(parsed, nowSec, idleTtlSec, absoluteTtlSec)) {
          return ok(null);
        }
        return ok(parsed);
      } catch {
        return ok(null);
      }
    },
    async put(session: SessionData): Promise<Result<string, string>> {
      const sealed = cookieKeys.seal("session", JSON.stringify(session));
      return ok(sealed);
    },
    async rotate(_oldCookieValue: string | null, nextSession: SessionData): Promise<Result<string, string>> {
      const sealed = cookieKeys.seal("session", JSON.stringify(nextSession));
      return ok(sealed);
    },
    async delete(_cookieValue: string): Promise<Result<void, string>> {
      // Cookie cleared by response Set-Cookie header
      return ok(undefined);
    },
  };
}

// ---------------------------------------------------------------------------
// Driver 2: PostgreSQL (`fw_session`)
// ---------------------------------------------------------------------------

export function databaseSessionStore(db: Db, opts: SessionStoreOptions = {}): SessionStore {
  const clock = opts.clock ?? systemClock();
  const idleTtlSec = Math.max(1, Math.floor((opts.idleTtlMs ?? DEFAULT_IDLE_TTL_MS) / 1000));
  const absoluteTtlSec = Math.max(1, Math.floor((opts.absoluteTtlMs ?? DEFAULT_ABSOLUTE_TTL_MS) / 1000));

  const saveSession = async (session: SessionData): Promise<Result<string, string>> => {
    const idHash = hashSessionId(session.sessionId);
    const expiresAtSec = computeHardExpirySec(session, idleTtlSec, absoluteTtlSec);
    const expiresIso = new Date(expiresAtSec * 1000).toISOString();
    const res = await db.execute(
      `INSERT INTO fw_session (id_hash, kind, data, expires_at)
       VALUES ($1, 'session', $2::jsonb, $3::timestamptz)
       ON CONFLICT (id_hash) DO UPDATE SET data = EXCLUDED.data, expires_at = EXCLUDED.expires_at`,
      [idHash, JSON.stringify(session), expiresIso],
    );
    if (!res.ok) return err(res.error.message);
    return ok(session.sessionId);
  };

  return {
    driver: "database",
    async get(cookieValue: string): Promise<Result<SessionData | null, string>> {
      if (!cookieValue) return ok(null);
      const idHash = hashSessionId(cookieValue);
      const res = await db.query(
        `SELECT data FROM fw_session WHERE id_hash = $1 AND kind = 'session'`,
        [idHash],
      );
      if (!res.ok) return err(res.error.message);
      const row = res.value.rows[0];
      if (!row) return ok(null);
      const rawData = row["data"];
      let parsed: SessionData;
      try {
        parsed =
          typeof rawData === "string"
            ? (JSON.parse(rawData) as SessionData)
            : (rawData as SessionData);
      } catch {
        return ok(null);
      }
      if (!parsed || typeof parsed !== "object" || typeof parsed.sessionId !== "string") {
        return ok(null);
      }
      const nowSec = Math.floor(Number(clock.now()) / 1000);
      if (isSessionExpired(parsed, nowSec, idleTtlSec, absoluteTtlSec)) {
        await db.execute(`DELETE FROM fw_session WHERE id_hash = $1`, [idHash]);
        return ok(null);
      }
      return ok(parsed);
    },
    put: saveSession,
    async rotate(oldCookieValue: string | null, nextSession: SessionData): Promise<Result<string, string>> {
      if (oldCookieValue) {
        const oldHash = hashSessionId(oldCookieValue);
        await db.execute(`DELETE FROM fw_session WHERE id_hash = $1`, [oldHash]);
      }
      return saveSession(nextSession);
    },
    async delete(cookieValue: string): Promise<Result<void, string>> {
      if (!cookieValue) return ok(undefined);
      const res = await db.execute(`DELETE FROM fw_session WHERE id_hash = $1`, [hashSessionId(cookieValue)]);
      if (!res.ok) return err(res.error.message);
      return ok(undefined);
    },
    async purgeExpired(): Promise<Result<number, string>> {
      const nowIso = new Date(Number(clock.now())).toISOString();
      const res = await db.execute(`DELETE FROM fw_session WHERE expires_at <= $1::timestamptz`, [nowIso]);
      if (!res.ok) return err(res.error.message);
      return ok(res.value);
    },
  };
}

// ---------------------------------------------------------------------------
// Driver 3: Redis
// ---------------------------------------------------------------------------

export function redisSessionStore(
  redis: RedisClient,
  opts: SessionStoreOptions & { readonly keyPrefix?: string } = {},
): SessionStore {
  const clock = opts.clock ?? systemClock();
  const idleTtlSec = Math.max(1, Math.floor((opts.idleTtlMs ?? DEFAULT_IDLE_TTL_MS) / 1000));
  const absoluteTtlSec = Math.max(1, Math.floor((opts.absoluteTtlMs ?? DEFAULT_ABSOLUTE_TTL_MS) / 1000));
  const prefix = opts.keyPrefix ?? "fw:session:";

  const redisKey = (sessionId: string): string => `${prefix}${hashSessionId(sessionId)}`;

  const saveSession = async (session: SessionData): Promise<Result<string, string>> => {
    const nowSec = Math.floor(Number(clock.now()) / 1000);
    const expiresAtSec = computeHardExpirySec(session, idleTtlSec, absoluteTtlSec);
    const ttlMs = Math.max(1000, (expiresAtSec - nowSec) * 1000);
    const res = await redis.set(redisKey(session.sessionId), JSON.stringify(session), { pxMs: ttlMs });
    if (!res.ok) return err(res.error.message);
    return ok(session.sessionId);
  };

  return {
    driver: "redis",
    async get(cookieValue: string): Promise<Result<SessionData | null, string>> {
      if (!cookieValue) return ok(null);
      const res = await redis.get(redisKey(cookieValue));
      if (!res.ok) return err(res.error.message);
      if (res.value === null) return ok(null);
      try {
        const parsed = JSON.parse(res.value) as SessionData;
        const nowSec = Math.floor(Number(clock.now()) / 1000);
        if (isSessionExpired(parsed, nowSec, idleTtlSec, absoluteTtlSec)) {
          await redis.del(redisKey(cookieValue));
          return ok(null);
        }
        return ok(parsed);
      } catch {
        return ok(null);
      }
    },
    put: saveSession,
    async rotate(oldCookieValue: string | null, nextSession: SessionData): Promise<Result<string, string>> {
      if (oldCookieValue) {
        await redis.del(redisKey(oldCookieValue));
      }
      return saveSession(nextSession);
    },
    async delete(cookieValue: string): Promise<Result<void, string>> {
      if (!cookieValue) return ok(undefined);
      const res = await redis.del(redisKey(cookieValue));
      if (!res.ok) return err(res.error.message);
      return ok(undefined);
    },
  };
}
