import type { Db, Tx } from "@seroni/db";
import { END_TOPIC, END_TYPE } from "./hub.ts";
import { holderIsEmpty, type Entry, type Follower, type Holder, type Log, type OutboxRow } from "./log.ts";

/** The notification channels of A1. */
export const CHANNEL_OUTBOX = "fw_push_outbox";
export const CHANNEL_LOG = "fw_push_log";
export const CHANNEL_END = "fw_push_end";

/** The A1 log's table, and the name it is registered under with the partition manager. */
export const LOG_TABLE = "fw_push_log";

/** The statements of the A1 log, as the push contract's amendment 18 gives them to every port. */
export const TAKE_IDS_SQL = `UPDATE fw_push_log_head
SET last_id = GREATEST(last_id, (SELECT coalesce(max(id), 0) FROM fw_push_log)) + $1
RETURNING last_id`;

export const READ_AFTER_SQL = `SELECT id, topic, type, coalesce(client, ''), data, logged_at FROM fw_push_log
WHERE id > GREATEST($1::bigint, (SELECT trimmed_id FROM fw_push_log_head)) ORDER BY id LIMIT $2`;

export const NEWEST_SQL = `SELECT id, topic, type, client, data, logged_at FROM (
SELECT id, topic, type, coalesce(client, '') AS client, data, logged_at FROM fw_push_log
WHERE id > (SELECT trimmed_id FROM fw_push_log_head) ORDER BY id DESC LIMIT $1
) newest ORDER BY id`;

export const LATEST_SQL = "SELECT last_id FROM fw_push_log_head";

export const TRIMMED_SQL = `SELECT GREATEST(trimmed_id, coalesce((SELECT min(id) FROM fw_push_log) - 1, last_id))
FROM fw_push_log_head`;

export const PRUNE_SQL = `WITH head AS (SELECT trimmed_id FROM fw_push_log_head FOR UPDATE),
     newest AS (SELECT coalesce(max(id), 0) AS id FROM fw_push_log)
UPDATE fw_push_log_head h
SET trimmed_id = GREATEST(head.trimmed_id, LEAST(newest.id - 1, GREATEST(
    coalesce((SELECT max(l.id) FROM fw_push_log l
              WHERE l.logged_at < date_trunc('day', $1::timestamptz, 'UTC')), 0),
    coalesce((SELECT min(l.id) FROM fw_push_log l
              WHERE l.id > head.trimmed_id AND l.logged_at >= $1), newest.id) - 1)))
FROM head, newest
RETURNING h.trimmed_id - head.trimmed_id`;

/** What a driver needs from a connection that LISTENs (PostgreSQL's notifications). */
export interface PgListener {
  /**
   * Listens on `channels` until `signal` aborts, calling `onNotify` for each notification. Resolves
   * when stopped; rejects when the connection is lost (the hub calls it again after a pause).
   */
  listen(
    channels: readonly string[],
    onNotify: (channel: string, payload: string) => void,
    signal: AbortSignal,
  ): Promise<void>;
}

export function toBigInt(v: unknown): bigint {
  if (typeof v === "bigint") return v;
  if (typeof v === "number") return BigInt(Math.trunc(v));
  return BigInt(String(v));
}

function toMs(v: unknown): number {
  if (v instanceof Date) return v.getTime();
  const ms = Date.parse(String(v));
  return Number.isNaN(ms) ? 0 : ms;
}

export class PostgresLogError extends Error {
  constructor(what: string, cause: { readonly message: string }) {
    super(`push: ${what}: ${cause.message}`);
    this.name = "PostgresLogError";
  }
}

function entryOf(row: Readonly<Record<string, unknown>>): Entry {
  const client = row["client"] ?? row["coalesce"] ?? "";
  return {
    id: toBigInt(row["id"]),
    topic: String(row["topic"]),
    type: String(row["type"]),
    client: client === null ? "" : String(client),
    data: String(row["data"]),
    loggedAtMs: toMs(row["logged_at"]),
    outboxId: 0n,
  };
}

/**
 * The A1 log driver (push contract section 4 and amendment 18): the table `fw_push_log` on the
 * default database instance, partitioned by day on `logged_at`, and the one row of
 * `fw_push_log_head`, which holds the highest id ever logged (`last_id`) and the highest id retention
 * has removed (`trimmed_id`). The relay takes its ids from `last_id` inside its transaction, with an
 * UPDATE whose row lock makes a second relay wait for the first, so the ids are unique, without gaps
 * and in commit order, and never start again. Retention moves `trimmed_id`, which hides the rows at
 * or below it from every read; the partition manager drops the partitions later.
 *
 * Followers are woken by `pg_notify('fw_push_log', <highest id>)` when a {@link PgListener} is given;
 * without one the hub polls every `push.relay.interval`.
 */
export class PostgresLog implements Log {
  readonly #db: Db;
  readonly #listener: PgListener | undefined;

  constructor(db: Db, listener?: PgListener) {
    this.#db = db;
    this.#listener = listener;
  }

  async append(rows: readonly OutboxRow[], atMs: number, tx: Tx): Promise<void> {
    if (rows.length === 0) return;
    const taken = await tx.query(TAKE_IDS_SQL, [rows.length]);
    if (!taken.ok) throw new PostgresLogError("take the log's next ids from fw_push_log_head", taken.error);
    const row = taken.value.rows[0];
    if (row === undefined) throw new Error("push: fw_push_log_head has no row (the push migrations did not run)");
    const last = toBigInt(row["last_id"]);
    const first = last - BigInt(rows.length) + 1n;
    const at = new Date(atMs).toISOString();
    const params: (string | null)[] = [];
    const values = rows.map((r, i) => {
      const b = i * 6;
      params.push(String(first + BigInt(i)), r.topic, r.type, r.client === "" ? null : r.client, r.data, at);
      return `($${b + 1}::bigint, $${b + 2}::text, $${b + 3}::text, $${b + 4}::text, $${b + 5}::text, $${b + 6}::timestamptz)`;
    });
    const ins = await tx.execute(
      `INSERT INTO fw_push_log (id, topic, type, client, data, logged_at) VALUES ${values.join(", ")}`,
      params,
    );
    if (!ins.ok) throw new PostgresLogError("append to the log", ins.error);
    const note = await tx.query("SELECT pg_notify($1, $2)", [CHANNEL_LOG, String(last)]);
    if (!note.ok) throw new PostgresLogError("notify the log's followers", note.error);
  }

  async #read(sql: string, params: readonly (string | number)[]): Promise<readonly Entry[]> {
    const res = await this.#db.query(sql, params);
    if (!res.ok) throw new PostgresLogError("read the log", res.error);
    return res.value.rows.map(entryOf);
  }

  readAfter(after: bigint, limit: number): Promise<readonly Entry[]> {
    return this.#read(READ_AFTER_SQL, [String(after), limit]);
  }

  newest(limit: number): Promise<readonly Entry[]> {
    return this.#read(NEWEST_SQL, [limit]);
  }

  async #scalar(sql: string, params: readonly (string | number)[], what: string): Promise<bigint> {
    const res = await this.#db.query(sql, params);
    if (!res.ok) throw new PostgresLogError(what, res.error);
    const row = res.value.rows[0];
    if (row === undefined) throw new Error(`push: ${what}: fw_push_log_head has no row (the push migrations did not run)`);
    return toBigInt(Object.values(row)[0]);
  }

  latest(): Promise<bigint> {
    return this.#scalar(LATEST_SQL, [], "read the log's last id");
  }

  trimmed(): Promise<bigint> {
    return this.#scalar(TRIMMED_SQL, [], "read the log's first id");
  }

  /**
   * Deletes nothing: it moves `trimmed_id`, which hides the rows from every read, and the partition
   * manager drops their partition once its day ended 24 hours ago. The newest row stays visible.
   */
  prune(beforeMs: number): Promise<bigint> {
    return this.#scalar(PRUNE_SQL, [new Date(beforeMs).toISOString()], "prune the log");
  }

  async follow(f: Follower, signal: AbortSignal): Promise<void> {
    const listener = this.#listener;
    if (listener === undefined) return;
    f.grown();
    await listener.listen(
      [CHANNEL_LOG, CHANNEL_END],
      (channel, payload) => {
        if (channel === CHANNEL_LOG) {
          f.grown();
        } else if (channel === CHANNEL_END) {
          try {
            const h = JSON.parse(payload) as Holder;
            if (!holderIsEmpty(h)) f.end(h);
          } catch {
            // not a holder: nothing to end
          }
        }
      },
      signal,
    );
  }

  /**
   * Ends the streams of a holder on every instance: a control entry through the outbox and the log
   * (every hub reads it in order, no LISTEN needed), and `pg_notify('fw_push_end', <holder JSON>)`
   * for instances that do listen.
   */
  async end(h: Holder): Promise<void> {
    if (holderIsEmpty(h)) return;
    const text = JSON.stringify(h);
    const res = await this.#db.execute(
      `WITH woken AS (SELECT pg_notify('fw_push_outbox', '')), ended AS (SELECT pg_notify('fw_push_end', $1::text))
INSERT INTO fw_push_outbox (topic, type, client, data, created_at)
SELECT $2::text, $3::text, NULL, $1::text, now() FROM woken, ended`,
      [text, END_TOPIC, END_TYPE],
    );
    if (!res.ok) throw new PostgresLogError("notify the end of streams", res.error);
  }

  async ping(): Promise<void> {
    const res = await this.#db.query("SELECT 1");
    if (!res.ok) throw new PostgresLogError("ping", res.error);
  }
}
