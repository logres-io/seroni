import { err, ok, parseRfc3339, type Result } from "@seroni/core";
import type { Db } from "@seroni/db";

/**
 * A dispatch job as it lies in the outbox. In production the platform's outbox processor reads
 * these rows and nothing in a service does; the test kit and the local driver (APP_ENV local or
 * test) are the exceptions.
 */
export interface JobRow {
  readonly id: string;
  readonly code: string;
  readonly targetUrl: string;
  readonly clientCode: string | undefined;
  readonly correlationId: string;
  /** The job's payload, a JSON text. */
  readonly payload: string;
  readonly messageGroup: string | undefined;
  readonly dispatchPoolId: string | undefined;
  readonly dispatchPoolCode: string | undefined;
  readonly idempotencyKey: string | undefined;
  /** Epoch milliseconds; undefined for a job deliverable at once. */
  readonly scheduledFor: number | undefined;
}

const SELECT_ALL = "SELECT id, payload FROM outbox_messages WHERE type = 'DISPATCH_JOB' ORDER BY id";
const SELECT_PENDING = "SELECT id, payload FROM outbox_messages WHERE type = 'DISPATCH_JOB' AND status = 0 ORDER BY id";

/** Reads the dispatch jobs in the outbox whose target `keep` accepts, in the order they were written. */
export async function readJobRows(
  db: Db,
  pendingOnly: boolean,
  keep: (targetUrl: string) => boolean,
): Promise<Result<readonly JobRow[], string>> {
  const res = await db.query(pendingOnly ? SELECT_PENDING : SELECT_ALL);
  if (!res.ok) return err(res.error.message);
  const out: JobRow[] = [];
  for (const row of res.value.rows) {
    const id = String(row["id"]);
    let item: Record<string, unknown>;
    try {
      item = JSON.parse(String(row["payload"])) as Record<string, unknown>;
    } catch {
      return err(`outbox row ${id}: the payload is not JSON`);
    }
    const target = typeof item["targetUrl"] === "string" ? item["targetUrl"] : "";
    if (!keep(target)) continue;
    let scheduledFor: number | undefined;
    if (typeof item["scheduledFor"] === "string" && item["scheduledFor"] !== "") {
      const t = parseRfc3339(item["scheduledFor"]);
      if (!t.ok) return err(`outbox row ${id}: scheduledFor: ${t.error}`);
      scheduledFor = t.value;
    }
    const s = (k: string): string | undefined => (typeof item[k] === "string" ? (item[k] as string) : undefined);
    out.push({
      id,
      code: s("code") ?? "",
      targetUrl: target,
      clientCode: s("clientCode"),
      correlationId: s("correlationId") ?? "",
      payload: s("payload") ?? "{}",
      messageGroup: s("messageGroup"),
      dispatchPoolId: s("dispatchPoolId"),
      dispatchPoolCode: s("dispatchPoolCode"),
      idempotencyKey: s("idempotencyKey"),
      scheduledFor,
    });
  }
  return ok(out);
}

/** The first job that may be delivered at `nowMs`: not scheduled later and not held back by `notBefore`. */
export function dueJob(
  jobs: readonly JobRow[],
  nowMs: number,
  notBefore: ReadonlyMap<string, number>,
): JobRow | undefined {
  for (const j of jobs) {
    if ((j.scheduledFor ?? 0) > nowMs || (notBefore.get(j.id) ?? 0) > nowMs) continue;
    return j;
  }
  return undefined;
}
