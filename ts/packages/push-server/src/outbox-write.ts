import { ClientId, err, ok, type Result } from "@seroni/core";
import type { DbError, Tx } from "@seroni/db";

/** One push for the A1 outbox: `client` is "" for the platform client (stored as NULL). */
export interface OutboxPush {
  readonly topic: string;
  readonly type: string;
  readonly client: string;
  readonly data: string;
}

/** The value of the `client` column for a Context's client: "" is the platform client (NULL). */
export function clientColumn(client: string): string {
  return ClientId.isPlatform(client as ClientId) ? "" : client;
}

/**
 * Writes pushes into `fw_push_outbox` and notifies the relay, in one statement (push contract
 * section 2): either every row and the notification exist when `tx` commits, or none. The rows get
 * outbox ids in the order given.
 */
export async function insertOutbox(
  tx: Tx,
  pushes: readonly OutboxPush[],
  atMs: number,
): Promise<Result<void, DbError>> {
  if (pushes.length === 0) return ok(undefined);
  const params: (string | null)[] = [];
  const rows = pushes.map((p, i) => {
    const b = i * 4;
    params.push(p.topic, p.type, p.client === "" ? null : p.client, p.data);
    return `($${b + 1}::text, $${b + 2}::text, $${b + 3}::text, $${b + 4}::text)`;
  });
  params.push(new Date(atMs).toISOString());
  const sql = `WITH woken AS (SELECT pg_notify('fw_push_outbox', ''))
INSERT INTO fw_push_outbox (topic, type, client, data, created_at)
SELECT v.topic, v.type, v.client, v.data, $${params.length}::timestamptz
FROM (VALUES ${rows.join(", ")}) AS v(topic, type, client, data), woken`;
  const res = await tx.execute(sql, params);
  return res.ok ? ok(undefined) : err(res.error);
}
