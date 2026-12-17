/**
 * Refused `USAGE` outbox rows loop (`metering-refusals`, `docs/contracts/metering.md` section 4 &
 * 15.12, owner ruling 2026-12-04) and `log` driver delivery loop (`metering-log`, section 15.9).
 */

import {
  err,
  formatRfc3339,
  formatUtcMicros,
  ok,
  type CounterFamily,
  type Instant,
  type Logger,
  type Result,
} from "@seroni/core";
import type { Db } from "@seroni/db";
import { databaseError, type MeteringError } from "./errors.ts";
import type { Meter } from "./meter.ts";

/** Background loop name for refused USAGE rows (health check `background:metering-refusals`). */
export const REFUSALS_LOOP_NAME = "metering-refusals" as const;

/** Service lock name when gated across replicas (`docs/contracts/metering.md` section 4 & 15.12). */
export const REFUSALS_LOCK_NAME = "fw-metering-refusals" as const;

/** Key written into `outbox_messages.headers` once a refused `USAGE` row has been counted. */
export const REFUSAL_COUNTED_KEY = "fw-usage-refusal-counted" as const;

/** Maximum refused `USAGE` rows processed per pass (oldest first). */
export const REFUSALS_PER_PASS = 200;

/** Lease length in milliseconds for the `fw-metering-refusals` service lock (1 minute). */
export const REFUSALS_LEASE_MS = 60_000;

/** Metric `code` label when the stored error message names no leading uppercase code. */
export const UNKNOWN_CODE = "UNKNOWN" as const;

/**
 * Metric `meter` label when the refused row's payload names a meter not declared in this build
 * (or cannot be parsed as JSON).
 */
export const UNDECLARED_METER = "undeclared" as const;

/** Background loop name for the `log` driver when a database is provided (`background:metering-log`). */
export const LOG_LOOP_NAME = "metering-log" as const;

/** Poll interval in milliseconds for the `log` driver delivery loop (1 second). */
export const LOG_POLL_INTERVAL_MS = 1_000;

/** Maximum pending `USAGE` rows processed per pass by the `log` driver loop. */
export const LOG_BATCH_SIZE = 500;

/**
 * Atomically marks up to `$2` uncounted refused `USAGE` rows (status `2` `BAD_REQUEST` or `5`
 * `FORBIDDEN`) by inserting `fw-usage-refusal-counted` into `headers` (preserving any existing
 * trace headers) and returns them without altering `status`, `error_message`, `retry_count`, or
 * `updated_at`.
 */
export const TAKE_REFUSALS_SQL =
  `UPDATE outbox_messages o\n` +
  `   SET headers = COALESCE(o.headers, '{}'::jsonb) || jsonb_build_object('${REFUSAL_COUNTED_KEY}', $1::text)\n` +
  `  FROM (SELECT id FROM outbox_messages\n` +
  `         WHERE type = 'USAGE' AND status IN (2, 5) AND headers -> '${REFUSAL_COUNTED_KEY}' IS NULL\n` +
  `         ORDER BY created_at, id LIMIT $2 FOR UPDATE SKIP LOCKED) r\n` +
  ` WHERE o.id = r.id\n` +
  `RETURNING o.id, o.status, COALESCE(o.error_message, '') AS error_message, o.payload, COALESCE(o.client_id, '') AS client_id`;

/**
 * Marks up to `$2` pending `USAGE` rows handled (`status = 1`) for the `log` driver and returns
 * their ids and payloads, oldest first.
 */
export const TAKE_LOG_USAGE_SQL =
  `UPDATE outbox_messages SET status = 1, updated_at = $1\n` +
  `WHERE id IN (\n` +
  `  SELECT id FROM outbox_messages WHERE type = 'USAGE' AND status = 0\n` +
  `  ORDER BY created_at, id LIMIT $2 FOR UPDATE SKIP LOCKED\n` +
  `)\n` +
  `RETURNING id, payload`;

const REFUSAL_CODE_RE = /^([A-Z][A-Z0-9_]{0,63}):/;

/**
 * Extracts the bounded refusal code from a stored `error_message`: strips up to 3 leading
 * processor markers (`[blocking] `, `[skipped by operator] `, `[skipped before upgrade] `) and
 * takes the leading uppercase word (`[A-Z][A-Z0-9_]{0,63}`) before the first colon, or
 * {@link UNKNOWN_CODE}. Never returns the rest of the message text.
 */
export function extractRefusalCode(message: string): string {
  let rest = message;
  for (let i = 0; i < 3; i++) {
    if (!rest.startsWith("[")) {
      break;
    }
    const end = rest.indexOf("] ");
    if (end < 0) {
      break;
    }
    rest = rest.slice(end + 2);
  }
  const match = REFUSAL_CODE_RE.exec(rest);
  if (match?.[1] !== undefined) {
    return match[1];
  }
  return UNKNOWN_CODE;
}

function refusalStatusName(status: number): "FORBIDDEN" | "BAD_REQUEST" {
  return status === 5 ? "FORBIDDEN" : "BAD_REQUEST";
}

function boundedMeter(declared: ReadonlyMap<string, Meter>, payload: string): string {
  try {
    const parsed = JSON.parse(payload) as Record<string, unknown>;
    const rawMeter = parsed["meter"];
    if (typeof rawMeter === "string" && declared.has(rawMeter)) {
      return rawMeter;
    }
  } catch {
    // Malformed JSON falls back to UNDECLARED_METER
  }
  return UNDECLARED_METER;
}

/**
 * Executes one bounded pass over refused `USAGE` rows in `outbox_messages`:
 * marks up to {@link REFUSALS_PER_PASS} rows with {@link REFUSAL_COUNTED_KEY} in `headers`,
 * then increments `fw_usage_refused_total{meter,code}` and logs one `ERROR` line per row
 * (id, meter, code, status, client; never reference, quantity, or rest of error_message).
 */
export async function runRefusalsPass(
  db: Db,
  now: Instant,
  declared: ReadonlyMap<string, Meter>,
  refusedCounter: CounterFamily,
  logger: Logger,
): Promise<Result<number, MeteringError>> {
  const mark = formatRfc3339(now);
  const res = await db.query(TAKE_REFUSALS_SQL, [mark, REFUSALS_PER_PASS]);
  if (!res.ok) {
    return err(databaseError(res.error.message, res.error));
  }

  for (const row of res.value.rows) {
    const id = String(row["id"] ?? "");
    const status = Number(row["status"] ?? 2);
    const errorMessage = String(row["error_message"] ?? "");
    const payload = String(row["payload"] ?? "");
    const clientId = String(row["client_id"] ?? "");

    const meter = boundedMeter(declared, payload);
    const code = extractRefusalCode(errorMessage);
    refusedCounter.labels(meter, code).inc();
    logger.error(
      "usage refused by the platform: the row is kept and not retried; this is a bug in the application",
      {
        module: "metering",
        id,
        meter,
        code,
        status: refusalStatusName(status),
        client: clientId,
      },
    );
  }

  return ok(res.value.rows.length);
}

/**
 * Executes one bounded pass of the `log` driver delivery loop: marks up to {@link LOG_BATCH_SIZE}
 * pending `USAGE` rows handled (`status = 1`) and logs one `INFO` line for each (meter, quantity,
 * client, id; never reference).
 */
export async function runLogPass(
  db: Db,
  now: Instant,
  logger: Logger,
): Promise<Result<number, MeteringError>> {
  const ts = formatUtcMicros(now);
  const res = await db.query(TAKE_LOG_USAGE_SQL, [ts, LOG_BATCH_SIZE]);
  if (!res.ok) {
    return err(databaseError(res.error.message, res.error));
  }

  for (const row of res.value.rows) {
    const id = String(row["id"] ?? "");
    const payload = String(row["payload"] ?? "");
    try {
      const item = JSON.parse(payload) as Record<string, unknown>;
      const meter = typeof item["meter"] === "string" ? item["meter"] : "";
      const quantity = typeof item["quantity"] === "number" ? item["quantity"] : 0;
      const client = typeof item["clientCode"] === "string" ? item["clientCode"] : "";
      logger.info("usage recorded (log driver)", {
        module: "metering",
        meter,
        quantity,
        client,
        id,
      });
    } catch {
      logger.error("metering: a USAGE row cannot be read; marked handled", {
        module: "metering",
        id,
      });
    }
  }

  return ok(res.value.rows.length);
}
