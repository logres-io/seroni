import { formatUtcMicros, type Instant, type Result } from "@seroni/core";
import type { Db, DbError } from "@seroni/db";

/** One key of one caller. */
export interface KeyScope {
  readonly client: string;
  readonly principal: string;
  readonly key: string;
}

/** A key's row. `status` is null while the first request still runs. */
export interface KeptRow {
  readonly hash: string;
  readonly status: number | null;
  readonly contentType: string | null;
  readonly body: Uint8Array;
}

export interface KeptAnswer {
  readonly status: number;
  readonly contentType: string;
  readonly body: Uint8Array;
}

export interface ReserveCutoffs {
  readonly now: Instant;
  /** A row created before this is expired (kept answer or not). */
  readonly expiredBefore: Instant;
  /** An unfinished row created before this is abandoned. */
  readonly abandonedBefore: Instant;
}

/** The SQL of the key table: Go's statements, character for character in meaning. */
export interface KeyStore {
  reserve(sc: KeyScope, hash: string, token: string, cut: ReserveCutoffs): Promise<Result<boolean, DbError>>;
  find(sc: KeyScope): Promise<Result<KeptRow | undefined, DbError>>;
  complete(sc: KeyScope, token: string, answer: KeptAnswer, now: Instant): Promise<Result<void, DbError>>;
  release(sc: KeyScope, token: string): Promise<Result<void, DbError>>;
  prune(before: Instant): Promise<Result<number, DbError>>;
}

const ts = (i: Instant): string => formatUtcMicros(i);

function toBytes(v: unknown): Uint8Array {
  if (v === null || v === undefined) return new Uint8Array(0);
  if (v instanceof Uint8Array) return new Uint8Array(v);
  if (typeof v === "string") return new TextEncoder().encode(v);
  return new Uint8Array(0);
}

export function databaseKeyStore(db: Db): KeyStore {
  return {
    async reserve(sc, hash, token, cut) {
      const res = await db.execute(
        `INSERT INTO fw_idempotency_keys (client_id, principal_id, idempotency_key, request_hash, token, created_at)
VALUES ($1, $2, $3, $4, $5, $6::timestamptz)
ON CONFLICT (client_id, principal_id, idempotency_key) DO UPDATE
   SET request_hash = EXCLUDED.request_hash, token = EXCLUDED.token, status = NULL, content_type = NULL,
       response_body = NULL, created_at = EXCLUDED.created_at, completed_at = NULL
 WHERE fw_idempotency_keys.created_at < $7::timestamptz
    OR (fw_idempotency_keys.status IS NULL AND fw_idempotency_keys.created_at < $8::timestamptz)`,
        [sc.client, sc.principal, sc.key, hash, token, ts(cut.now), ts(cut.expiredBefore), ts(cut.abandonedBefore)],
      );
      return res.ok ? { ok: true, value: res.value === 1 } : res;
    },

    async find(sc) {
      const res = await db.query(
        `SELECT request_hash, status, content_type, response_body FROM fw_idempotency_keys
 WHERE client_id = $1 AND principal_id = $2 AND idempotency_key = $3`,
        [sc.client, sc.principal, sc.key],
      );
      if (!res.ok) return res;
      const row = res.value.rows[0];
      if (row === undefined) return { ok: true, value: undefined };
      return {
        ok: true,
        value: {
          hash: String(row["request_hash"]),
          status: row["status"] === null || row["status"] === undefined ? null : Number(row["status"]),
          contentType: row["content_type"] === null || row["content_type"] === undefined ? null : String(row["content_type"]),
          body: toBytes(row["response_body"]),
        },
      };
    },

    async complete(sc, token, answer, now) {
      const res = await db.execute(
        `UPDATE fw_idempotency_keys SET status = $5::int, content_type = $6, response_body = $7::bytea, completed_at = $8::timestamptz
 WHERE client_id = $1 AND principal_id = $2 AND idempotency_key = $3 AND token = $4`,
        [sc.client, sc.principal, sc.key, token, answer.status, answer.contentType, answer.body, ts(now)],
      );
      return res.ok ? { ok: true, value: undefined } : res;
    },

    async release(sc, token) {
      const res = await db.execute(
        `DELETE FROM fw_idempotency_keys
 WHERE client_id = $1 AND principal_id = $2 AND idempotency_key = $3 AND token = $4 AND status IS NULL`,
        [sc.client, sc.principal, sc.key, token],
      );
      return res.ok ? { ok: true, value: undefined } : res;
    },

    async prune(before) {
      return db.execute(`DELETE FROM fw_idempotency_keys WHERE created_at < $1::timestamptz`, [ts(before)]);
    },
  };
}
