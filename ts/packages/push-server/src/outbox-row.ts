import { Buffer } from "node:buffer";
import { ClientId, err, formatUtcMicros, ok, type Clock, type Ids, type Result } from "@seroni/core";
import type { DbError, Tx } from "@seroni/db";
import { outboxTraceHeaders } from "@seroni/usecase";
import { InvalidPushReason, invalidPush, type InvalidPush, type Push } from "./topics.ts";
import type { Rule } from "./rules.ts";

const PUSH_ID_RE = /^[0-9A-Za-z_-]{1,26}$/;
const CLIENT_CODE_RE = /^.{1,100}$/s;

/** Options of one push (push contract amendment 17.17). */
export interface PushOptions {
  /** Writes no message group: the platform sends such pushes concurrently, in no order. */
  readonly ungrouped?: boolean;
  /** Replaces the topic as the message group. */
  readonly messageGroup?: string;
  /** The row id and the payload's `pushId`, `[0-9A-Za-z_-]{1,26}`; a TSID when absent. */
  readonly pushId?: string;
  /** The client the payload names, by identifier, instead of the Context's. */
  readonly clientCode?: string;
}

/** Checks `pushId` and `clientCode` (`PUSH_ID_INVALID`, `CLIENT_INVALID`). */
export function checkPushOptions(o: PushOptions | undefined): InvalidPush | undefined {
  if (o?.pushId !== undefined && !PUSH_ID_RE.test(o.pushId)) {
    return invalidPush(InvalidPushReason.PUSH_ID_INVALID, "pushId must be 1 to 26 of [0-9A-Za-z_-]");
  }
  if (o?.clientCode !== undefined && !CLIENT_CODE_RE.test(o.clientCode)) {
    return invalidPush(InvalidPushReason.CLIENT_INVALID, "clientCode must be 1 to 100 characters");
  }
  return undefined;
}

/** The PUSH row's payload: members in the order topic, type, data, clientCode, pushId. */
export function pushPayload(p: Push, clientCode: string, pushId: string): string {
  const code = clientCode === "" ? "" : `,"clientCode":${JSON.stringify(clientCode)}`;
  return `{"topic":${JSON.stringify(p.topic)},"type":${JSON.stringify(p.type)},"data":${p.data}${code},"pushId":${JSON.stringify(pushId)}}`;
}

/**
 * Wakes the platform's outbox processor in the statement that writes the row (push contract
 * amendment 17.17). `headers` is bound as text, because Bun.SQL JSON-encodes a string bound straight
 * to a `jsonb` parameter a second time.
 */
const INSERT_PUSH_SQL =
  "WITH woken AS (SELECT pg_notify('fc_outbox_push', ''))\n" +
  "INSERT INTO outbox_messages (\n" +
  "  id, type, message_group, payload, status, created_at, updated_at,\n" +
  "  client_id, payload_size, headers\n" +
  ")\n" +
  "SELECT $1::text, $2::text, $3::text, $4::text, $5::smallint, $6::timestamptz, $7::timestamptz,\n" +
  "  $8::text, $9::integer, $10::text::jsonb\n" +
  "FROM woken";

/**
 * Writes a push as a `PUSH` row of `outbox_messages` in `tx` (push contract amendment 17.17 and
 * section 18), for the platform's outbox processor to hand to the Logres push gateway. The row id is
 * a TSID (or the push's own `pushId`), the message group the topic unless an option says otherwise,
 * `client_id` the Context's client. Without the platform the row waits in the outbox.
 */
export async function writePushRow(
  tx: Tx,
  client: string,
  p: Push,
  o: PushOptions | undefined,
  ids: Ids,
  clock: Clock,
): Promise<Result<void, DbError>> {
  const id = o?.pushId ?? ids.generate();
  let code = o?.clientCode ?? "";
  if (code === "" && !ClientId.isPlatform(client as ClientId)) code = client;
  const payload = pushPayload(p, code, id);
  let group: string | null = p.topic;
  if (o?.ungrouped === true) group = null;
  else if (o?.messageGroup !== undefined && o.messageGroup !== "") group = o.messageGroup;
  const now = clock.now();
  const ts = formatUtcMicros(now);
  const res = await tx.execute(INSERT_PUSH_SQL, [
    id,
    "PUSH",
    group,
    payload,
    0,
    ts,
    ts,
    client,
    Buffer.byteLength(payload, "utf8"),
    outboxTraceHeaders(now),
  ]);
  return res.ok ? ok(undefined) : err(res.error);
}

/** One rule as the platform's push sync endpoint takes it. */
export interface GatewayRule {
  readonly pattern: string;
  readonly requires?: readonly string[];
  readonly public?: boolean;
}

/** The body of `POST /api/applications/{appCode}/push/sync`: the rules and the JWKS of the ticket keys. */
export interface GatewaySync {
  readonly rules: readonly GatewayRule[];
  readonly keys: unknown;
}

/** The declared rules as the push sync endpoint takes them (`requires` and `public` only when set). */
export function gatewayRules(rules: readonly Rule[]): GatewayRule[] {
  return rules.map((r) => ({
    pattern: r.pattern,
    ...(r.requires.length > 0 ? { requires: r.requires } : {}),
    ...(r.public ? { public: true } : {}),
  }));
}
