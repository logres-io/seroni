import { err, ok, type Result } from "@seroni/core";
import type { Db, DbError } from "@seroni/db";

/** A recipient address as written in a `MAIL` outbox row's batch item. */
export interface WrittenAddress {
  readonly address: string;
  readonly name?: string;
}

/** Decoded batch item from a `MAIL` row of `outbox_messages` (mail contract section 5). */
export interface WrittenItem {
  readonly id: string;
  readonly type: string;
  readonly to: readonly WrittenAddress[];
  readonly cc: readonly WrittenAddress[];
  readonly bcc: readonly WrittenAddress[];
  readonly sender?: string;
  readonly replyTo?: string;
  readonly subject: string;
  readonly text?: string;
  readonly html?: string;
  readonly reference?: string;
  readonly correlationId: string;
  readonly clientCode?: string;
  readonly idempotencyKey?: string;
  readonly expiresAt?: string;
}

/** One committed `MAIL` row from `outbox_messages` with its decoded batch item. */
export interface WrittenMail {
  /** Outbox row id (equals `item.id`). */
  readonly id: string;
  /** `outbox_messages.client_id` column value (empty string if NULL). */
  readonly clientId: string;
  /** Raw JSON payload as stored in `outbox_messages.payload`. */
  readonly payload: string;
  /** Decoded batch item. */
  readonly item: WrittenItem;
}

export type WrittenMailError =
  | { readonly kind: "database"; readonly error: DbError }
  | { readonly kind: "decode"; readonly id: string; readonly message: string };

function decodeAddresses(raw: unknown): readonly WrittenAddress[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((entry) => {
    const obj = entry as Record<string, unknown>;
    const address = String(obj["address"] ?? "");
    const name = typeof obj["name"] === "string" ? obj["name"] : undefined;
    return name !== undefined ? { address, name } : { address };
  });
}

/**
 * Reads all committed `MAIL` rows from `outbox_messages` in write order (`created_at, id`).
 *
 * There is no recording driver (mail contract ruling 2): run tests with `mail.driver=platform`
 * and the outbox migrations, send through a use case or `mails.send`, and inspect the committed
 * rows with `writtenMail(db)`.
 */
export async function writtenMail(db: Db): Promise<Result<readonly WrittenMail[], WrittenMailError>> {
  const queryRes = await db.query(
    "SELECT id, client_id, payload FROM outbox_messages WHERE type = 'MAIL' ORDER BY created_at, id",
  );
  if (!queryRes.ok) {
    return err({ kind: "database", error: queryRes.error });
  }

  const out: WrittenMail[] = [];
  for (const row of queryRes.value.rows) {
    const id = String(row["id"]);
    const clientId =
      row["client_id"] !== null && row["client_id"] !== undefined ? String(row["client_id"]) : "";
    const payload = String(row["payload"]);

    let raw: unknown;
    try {
      raw = JSON.parse(payload);
    } catch (e: unknown) {
      return err({
        kind: "decode",
        id,
        message: e instanceof Error ? e.message : String(e),
      });
    }
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      return err({ kind: "decode", id, message: "payload must be a JSON object" });
    }
    const obj = raw as Record<string, unknown>;
    const item: WrittenItem = {
      id: String(obj["id"] ?? ""),
      type: String(obj["type"] ?? ""),
      to: decodeAddresses(obj["to"]),
      cc: decodeAddresses(obj["cc"]),
      bcc: decodeAddresses(obj["bcc"]),
      ...(typeof obj["sender"] === "string" ? { sender: obj["sender"] } : {}),
      ...(typeof obj["replyTo"] === "string" ? { replyTo: obj["replyTo"] } : {}),
      subject: String(obj["subject"] ?? ""),
      ...(typeof obj["text"] === "string" ? { text: obj["text"] } : {}),
      ...(typeof obj["html"] === "string" ? { html: obj["html"] } : {}),
      ...(typeof obj["reference"] === "string" ? { reference: obj["reference"] } : {}),
      correlationId: String(obj["correlationId"] ?? ""),
      ...(typeof obj["clientCode"] === "string" ? { clientCode: obj["clientCode"] } : {}),
      ...(typeof obj["idempotencyKey"] === "string" ? { idempotencyKey: obj["idempotencyKey"] } : {}),
      ...(typeof obj["expiresAt"] === "string" ? { expiresAt: obj["expiresAt"] } : {}),
    };

    out.push({ id, clientId, payload, item });
  }

  return ok(out);
}
