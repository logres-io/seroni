import { withTransaction, type Db, type DbError } from "@seroni/db";
import { err, ok, type Clock, type Metrics } from "@seroni/core";
import { toBigInt } from "./postgres-log.ts";
import type { Log, OutboxRow } from "./log.ts";
import type { HubMetrics } from "./hub.ts";

/** The outbox the relay drains (push contract section 3). */
export const TAKE_SQL = `SELECT id, topic, type, coalesce(client, ''), data, created_at
FROM fw_push_outbox ORDER BY id LIMIT $1 FOR UPDATE`;

function toMs(v: unknown): number {
  if (v instanceof Date) return v.getTime();
  const ms = Date.parse(String(v));
  return Number.isNaN(ms) ? 0 : ms;
}

/**
 * Moves pushes from `fw_push_outbox` into the log, in id order, one transaction per batch: take the
 * oldest rows (a second relay waits on `FOR UPDATE`), append them, delete them, commit. The rows are
 * taken from the head every time, never after a remembered id, so a row whose transaction commits
 * after a later row's is taken by a later run.
 */
export class Relay {
  readonly #db: Db;
  readonly #log: Log;
  readonly #clock: Clock;
  readonly #m: HubMetrics;
  readonly #batch: number;
  /** Runs after the rows were logged and deleted, before the commit; a throw rolls the run back. */
  beforeCommit: (() => Promise<void>) | undefined;

  constructor(db: Db, log: Log, clock: Clock, m: HubMetrics, batch: number) {
    this.#db = db;
    this.#log = log;
    this.#clock = clock;
    this.#m = m;
    this.#batch = batch;
  }

  /** One run: returns how many rows it moved. Throws on a database or log failure (nothing moved). */
  async once(): Promise<number> {
    let moved = 0;
    let oldestAgeMs = 0;
    const res = await withTransaction<number, DbError | Error>(
      this.#db,
      async (tx) => {
        try {
          const taken = await tx.query(TAKE_SQL, [this.#batch]);
          if (!taken.ok) return err(taken.error);
          const rows: OutboxRow[] = taken.value.rows.map((r) => ({
            id: toBigInt(r["id"]),
            topic: String(r["topic"]),
            type: String(r["type"]),
            client: String(r["coalesce"] ?? r["client"] ?? ""),
            data: String(r["data"]),
            createdAtMs: toMs(r["created_at"]),
          }));
          if (rows.length === 0) return ok(0);
          const now = this.#clock.now();
          await this.#log.append(rows, now, tx);
          const placeholders = rows.map((_, i) => `$${i + 1}::bigint`).join(", ");
          const del = await tx.execute(
            `DELETE FROM fw_push_outbox WHERE id IN (${placeholders})`,
            rows.map((r) => String(r.id)),
          );
          if (!del.ok) return err(del.error);
          if (this.beforeCommit !== undefined) await this.beforeCommit();
          const oldest = Math.min(...rows.map((r) => r.createdAtMs));
          oldestAgeMs = Math.max(0, now - oldest);
          moved = rows.length;
          return ok(rows.length);
        } catch (e: unknown) {
          return err(e instanceof Error ? e : new Error(String(e)));
        }
      },
      (e) => e,
    );
    if (!res.ok) {
      const e = res.error;
      throw e instanceof Error ? e : new Error(`push relay: ${e.kind}: ${e.message}`);
    }
    if (moved > 0) {
      this.#m.published.inc(moved);
      this.#m.relayLag.recordMs(oldestAgeMs);
    }
    return moved;
  }

  /** Runs until the outbox is empty; returns how many rows it moved. */
  async drain(stopping: () => boolean): Promise<number> {
    let total = 0;
    while (!stopping()) {
      const n = await this.once();
      total += n;
      if (n < this.#batch) break;
    }
    return total;
  }
}

export type { Metrics };
