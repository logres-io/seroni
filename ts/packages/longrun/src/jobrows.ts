import { err, ok, parseRfc3339, type Result } from "@seroni/core";
import type { Db } from "@seroni/db";

/**
 * A dispatch job as it lies in the outbox: the fields of the platform's batch item a delivery
 * needs. In production the platform's outbox processor reads these rows and nothing in a service
 * does; the test kit and the local driver (APP_ENV local or test) are the exceptions.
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
    out.push({
      id,
      code: typeof item["code"] === "string" ? item["code"] : "",
      targetUrl: target,
      clientCode: typeof item["clientCode"] === "string" ? item["clientCode"] : undefined,
      correlationId: typeof item["correlationId"] === "string" ? item["correlationId"] : "",
      payload: typeof item["payload"] === "string" ? item["payload"] : "{}",
      messageGroup: typeof item["messageGroup"] === "string" ? item["messageGroup"] : undefined,
      scheduledFor,
    });
  }
  return ok(out);
}

/**
 * The first job that may be delivered at `nowMs`: one that is not scheduled for later and that
 * `notBefore` (the jobs a delivery put off, and until when) does not hold back.
 */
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
