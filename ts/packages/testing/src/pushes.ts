import { err, ok, type Result } from "@seroni/core";
import type { Db, DbError } from "@seroni/db";

/** The decoded payload of a `PUSH` row (push contract amendment 17.17). */
export interface WrittenPushPayload {
  readonly topic: string;
  readonly type: string;
  /** The push's data, decoded. */
  readonly data: unknown;
  /** Absent for the platform client. */
  readonly clientCode?: string;
  /** Equals the row id. */
  readonly pushId: string;
}

/** One committed `PUSH` row from `outbox_messages`. */
export interface WrittenPush {
  /** Outbox row id (equals `push.pushId`). */
  readonly id: string;
  /** `message_group`: the topic by default; `undefined` for an ungrouped push. */
  readonly messageGroup: string | undefined;
  /** `client_id` (empty string if NULL). */
  readonly clientId: string;
  /** The payload as stored, compact JSON. */
  readonly payload: string;
  readonly push: WrittenPushPayload;
}

export type WrittenPushError =
  | { readonly kind: "database"; readonly error: DbError }
  | { readonly kind: "decode"; readonly id: string; readonly message: string };

/**
 * Reads every committed `PUSH` row of `outbox_messages`, ordered by `created_at`, then `id` (write
 * order for generated ids; a push given its own `pushId` sorts by that id among its instant's rows).
 *
 * A service has no local push driver (push contract section 18, item 5): publish through a use case
 * or `pushes.publish` with the outbox migrations applied, and assert on the rows the run wrote.
 */
export async function writtenPushes(db: Db): Promise<Result<readonly WrittenPush[], WrittenPushError>> {
  const rows = await db.query(
    "SELECT id, message_group, client_id, payload FROM outbox_messages WHERE type = 'PUSH' ORDER BY created_at, id",
  );
  if (!rows.ok) return err({ kind: "database", error: rows.error });
  const out: WrittenPush[] = [];
  for (const row of rows.value.rows) {
    const id = String(row["id"]);
    const payload = String(row["payload"]);
    let raw: unknown;
    try {
      raw = JSON.parse(payload);
    } catch (e: unknown) {
      return err({ kind: "decode", id, message: e instanceof Error ? e.message : String(e) });
    }
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      return err({ kind: "decode", id, message: "payload must be a JSON object" });
    }
    const o = raw as Record<string, unknown>;
    const group = row["message_group"];
    const client = row["client_id"];
    out.push({
      id,
      messageGroup: group === null || group === undefined ? undefined : String(group),
      clientId: client === null || client === undefined ? "" : String(client),
      payload,
      push: {
        topic: String(o["topic"] ?? ""),
        type: String(o["type"] ?? ""),
        data: o["data"],
        ...(typeof o["clientCode"] === "string" ? { clientCode: o["clientCode"] } : {}),
        pushId: String(o["pushId"] ?? ""),
      },
    });
  }
  return ok(out);
}
