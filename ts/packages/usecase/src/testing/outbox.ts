import { AssertionError } from "node:assert";
import type { Db } from "@seroni/db";

type Members = Readonly<Record<string, unknown>>;

/** One event the application wrote to its outbox. A member the event does not have is absent. */
export interface EmittedEvent<D extends object = Members> {
  /** The outbox row's id. */
  readonly id: string;
  readonly type: string;
  readonly source: string;
  readonly subject: string;
  readonly correlationId: string;
  readonly causationId?: string;
  readonly deduplicationId: string;
  readonly messageGroup: string;
  readonly clientCode?: string;
  /** The event's data, decoded. */
  readonly data: D;
  readonly contextData: Readonly<Record<string, string>>;
  /** The trace headers of the row. */
  readonly headers: Readonly<Record<string, string>>;
  /** The row's payload as text: what `jobFromEvent` of `@seroni/logres/testing` takes. */
  readonly payload: string;
}

/** One audit row the application wrote to its outbox. */
export interface WrittenAuditLog {
  readonly id: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly operation: string;
  /** The operation data, decoded; undefined when the use case records none. */
  readonly operationData?: Members;
  readonly principalId?: string;
  readonly clientCode?: string;
  readonly correlationId: string;
}

/** One dispatch job the application wrote to its outbox. */
export interface WrittenDispatchJob {
  readonly id: string;
  readonly code: string;
  readonly targetUrl: string;
  readonly clientCode?: string;
  readonly messageGroup?: string;
  /** The job's own payload, as text. */
  readonly data: string;
  /** The row's payload as text: what `jobFromOutbox` of `@seroni/logres/testing` takes. */
  readonly payload: string;
}

interface OutboxRow {
  readonly id: string;
  readonly payload: string;
  readonly item: Members;
  readonly headers: Readonly<Record<string, string>>;
}

async function outboxRows(db: Db, rowType: "EVENT" | "AUDIT_LOG" | "DISPATCH_JOB"): Promise<readonly OutboxRow[]> {
  const found = await db.query(
    `SELECT id, payload, headers FROM outbox_messages WHERE type = '${rowType}' ORDER BY created_at, id`,
  );
  if (!found.ok) throw new Error(`the outbox could not be read: ${found.error.message}`);
  return found.value.rows.map((row) => {
    const payload = String(row["payload"]);
    const { headers } = row;
    return {
      id: String(row["id"]),
      payload,
      item: JSON.parse(payload) as Members,
      // A driver gives a JSON column parsed or as text.
      headers: ((typeof headers === "string" ? JSON.parse(headers) : headers) ?? {}) as Readonly<Record<string, string>>,
    };
  });
}

const text = (item: Members, key: string): string => (typeof item[key] === "string" ? item[key] : "");
const opt = <K extends string>(item: Members, key: K): { readonly [P in K]?: string } =>
  (typeof item[key] === "string" ? { [key]: item[key] } : {}) as { readonly [P in K]?: string };

/** The events in the outbox in the order they were written; only those of `type` when it is given. */
export async function emittedEvents<D extends object = Members>(db: Db, type?: string): Promise<readonly EmittedEvent<D>[]> {
  const rows = await outboxRows(db, "EVENT");
  return rows
    .filter(({ item }) => type === undefined || item["type"] === type)
    .map(({ id, payload, item, headers }) => ({
      id,
      type: text(item, "type"),
      source: text(item, "source"),
      subject: text(item, "subject"),
      correlationId: text(item, "correlationId"),
      ...opt(item, "causationId"),
      deduplicationId: text(item, "deduplicationId"),
      messageGroup: text(item, "messageGroup"),
      ...opt(item, "clientCode"),
      data: JSON.parse(text(item, "data") || "{}") as D,
      contextData: Object.fromEntries(
        ((item["contextData"] ?? []) as readonly { readonly key: string; readonly value: string }[]).map((e) => [e.key, e.value]),
      ),
      headers,
      payload,
    }));
}

/** The types in the outbox with how often each is there. The data is left out: it can be personal. */
async function inventory(db: Db): Promise<string> {
  const counts = new Map<string, number>();
  for (const { type } of await emittedEvents(db)) counts.set(type, (counts.get(type) ?? 0) + 1);
  if (counts.size === 0) return "the outbox holds no event";
  return `the outbox holds ${[...counts].map(([t, n]) => `${n} x ${t}`).join(", ")}`;
}

function failed(message: string, actual: number, expected: number, caller: (...args: never[]) => unknown): AssertionError {
  return new AssertionError({ message, actual, expected, operator: "emitted", stackStartFn: caller as () => void });
}

/**
 * Exactly one event of `type` is in the outbox: it is returned, so that the test can check its data.
 *
 * ```ts
 * const placed = await assertEmitted<OrderPlaced>(db, "orders:sales:order:placed");
 * assert.equal(placed.data.customer, "Ada");
 * ```
 */
export async function assertEmitted<D extends object = Members>(db: Db, type: string): Promise<EmittedEvent<D>> {
  const found = await emittedEvents<D>(db, type);
  const [event] = found;
  if (event === undefined || found.length > 1) {
    throw failed(`expected one ${type} event and found ${found.length}: ${await inventory(db)}`, found.length, 1, assertEmitted);
  }
  return event;
}

/** No event of `type` is in the outbox, or no event at all when `type` is left out. */
export async function assertNoneEmitted(db: Db, type?: string): Promise<void> {
  const found = await emittedEvents(db, type);
  if (found.length > 0) {
    throw failed(`expected no ${type ?? "event"}${type === undefined ? "" : " event"} and found ${found.length}: ${await inventory(db)}`, found.length, 0, assertNoneEmitted);
  }
}

/** The audit rows in the outbox, in the order they were written. */
export async function writtenAuditLogs(db: Db): Promise<readonly WrittenAuditLog[]> {
  return (await outboxRows(db, "AUDIT_LOG")).map(({ id, item }) => ({
    id,
    entityType: text(item, "entityType"),
    entityId: text(item, "entityId"),
    operation: text(item, "operation"),
    ...(typeof item["operationData"] === "string" ? { operationData: JSON.parse(item["operationData"]) as Members } : {}),
    ...opt(item, "principalId"),
    ...opt(item, "clientCode"),
    correlationId: text(item, "correlationId"),
  }));
}

/** The dispatch jobs in the outbox, in the order they were written. */
export async function writtenDispatchJobs(db: Db): Promise<readonly WrittenDispatchJob[]> {
  return (await outboxRows(db, "DISPATCH_JOB")).map(({ id, item, payload }) => ({
    id,
    code: text(item, "code"),
    targetUrl: text(item, "targetUrl"),
    ...opt(item, "clientCode"),
    ...opt(item, "messageGroup"),
    data: text(item, "payload"),
    payload,
  }));
}
