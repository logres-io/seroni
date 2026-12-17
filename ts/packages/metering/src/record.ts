/**
 * Usage recording, `USAGE` outbox payload formatting, and `@seroni/usecase` plan integration
 * (`docs/contracts/metering.md` sections 3 & 4, `conformance/outbox/outbox-usage.json`).
 */

import {
  err,
  formatRfc3339,
  formatUtcMicros,
  ok,
  type Context,
  type Instant,
  type PreciseInstant,
  type Result,
} from "@seroni/core";
import type { DbError, Tx } from "@seroni/db";
import { andStep, type DomainEvent, type Plan } from "@seroni/usecase";
import {
  invalidQuantityError,
  invalidReferenceError,
  type MeteringError,
} from "./errors.ts";
import { unicodeCharCount } from "./meter.ts";

/** Outbox row type for metered usage (`outbox_messages.type`). */
export const OUTBOX_TYPE_USAGE = "USAGE" as const;

/** Smallest accepted usage quantity (`1`). */
export const MIN_QUANTITY = 1;

/** Largest accepted usage quantity (`1_000_000_000_000`). */
export const MAX_QUANTITY = 1_000_000_000_000;

/** Longest accepted reference string in Unicode code points (`200`). */
export const MAX_REFERENCE_LENGTH = 200;

/** Longest accepted correlation id in characters (`100`). */
export const MAX_CORRELATION_LENGTH = 100;

/** Longest accepted usage row id / idempotency key (`64`). */
export const MAX_USAGE_ID_LENGTH = 64;

const USAGE_ID_RE = /^[0-9A-Za-z._:-]{1,64}$/;

/** Optional fields attached to a `Meters.record` call. */
export interface RecordOptions {
  /**
   * Optional id of the entity the usage is for (for example an order id or file id),
   * at most {@link MAX_REFERENCE_LENGTH} Unicode characters, non-blank when provided.
   *
   * Never pass a person's name, address, or e-mail: the usage ledger is append-only and is not
   * covered by an application's erasure.
   */
  readonly reference?: string;
  /**
   * Optional trace headers (`traceparent`, `tracestate`) written to `outbox_messages.headers`
   * (never in the payload).
   */
  readonly headers?: Readonly<Record<string, string>>;
}

/** Input fields for {@link formatUsagePayload}. */
export interface UsagePayloadInput {
  readonly id: string;
  readonly meter: string;
  readonly quantity: number;
  readonly occurredAt: Instant | PreciseInstant;
  readonly clientCode: string;
  readonly correlationId: string;
  readonly reference?: string;
}

/** Reports whether `id` is a valid platform usage id (non-whitespace token, at most 64 chars). */
export function isValidUsageId(id: string): boolean {
  return id.length <= MAX_USAGE_ID_LENGTH && USAGE_ID_RE.test(id);
}

/** Validates a usage quantity (whole integer in `1..=1_000_000_000_000`). */
export function validateQuantity(
  meterCode: string,
  quantity: number,
): Result<number, MeteringError> {
  if (!Number.isInteger(quantity) || quantity < MIN_QUANTITY || quantity > MAX_QUANTITY) {
    return err(invalidQuantityError(meterCode, quantity, MIN_QUANTITY, MAX_QUANTITY));
  }
  return ok(quantity);
}

/**
 * Validates an optional reference string: when defined, must be non-blank and at most
 * {@link MAX_REFERENCE_LENGTH} Unicode code points.
 */
export function validateReference(
  reference: string | undefined,
): Result<string | undefined, MeteringError> {
  if (reference === undefined) {
    return ok(undefined);
  }
  if (reference.trim().length === 0) {
    return err(invalidReferenceError("reference must not be blank (omit it when there is none)"));
  }
  const len = unicodeCharCount(reference);
  if (len > MAX_REFERENCE_LENGTH) {
    return err(
      invalidReferenceError(`reference is ${len} characters; at most ${MAX_REFERENCE_LENGTH}`),
    );
  }
  return ok(reference);
}

function uppercaseUnicodeEscapes(json: string): string {
  return json.replace(/\\u[0-9a-f]{4}/g, (match) => `\\u${match.slice(2).toUpperCase()}`);
}

/**
 * Formats a `USAGE` outbox payload byte-for-byte matching `conformance/outbox/outbox-usage.json`:
 *
 * - Field order: `id`, `meter`, `quantity`, `occurredAt`, `clientCode`, `correlationId`,
 *   and `reference` (omitted when `undefined`).
 * - `occurredAt` uses Java's `Instant.toString()` format (0, 3, 6, or 9 fractional digits).
 * - No HTML escaping (`<`, `>`, `&` are preserved literally).
 */
export function formatUsagePayload(input: UsagePayloadInput): string {
  const parts: string[] = [
    `"id":${JSON.stringify(input.id)}`,
    `"meter":${JSON.stringify(input.meter)}`,
    `"quantity":${String(input.quantity)}`,
    `"occurredAt":${JSON.stringify(formatRfc3339(input.occurredAt))}`,
    `"clientCode":${JSON.stringify(input.clientCode)}`,
    `"correlationId":${JSON.stringify(input.correlationId)}`,
  ];
  if (input.reference !== undefined && input.reference.length > 0) {
    parts.push(`"reference":${JSON.stringify(input.reference)}`);
  }
  return uppercaseUnicodeEscapes(`{${parts.join(",")}}`);
}

/** Metering delivery driver (`metering.driver`). */
export const MeteringDriver = {
  PLATFORM: "platform",
  LOG: "log",
} as const;

export type MeteringDriver = (typeof MeteringDriver)[keyof typeof MeteringDriver];

const USAGE_STEP_SYM: unique symbol = Symbol("seroni.metering.UsageStep");

/**
 * A validated usage record returned by `Meters.record(...)`.
 *
 * - Attach to a `@seroni/usecase` {@link Plan} with {@link andRecordUsage}: the runner writes the
 *   row in the attempt's transaction and counts it once after the commit, never for an attempt
 *   that rolled back.
 * - Or write directly inside an active transaction via `step.write(tx)` and call
 *   `step.afterCommit()` once that transaction has committed.
 */
export interface UsageStep {
  readonly [USAGE_STEP_SYM]: true;
  /** Generated TSID serving as both the outbox row id and the platform deduplication key. */
  readonly id: string;
  /** Outbox item type (`"USAGE"`). */
  readonly itemType: typeof OUTBOX_TYPE_USAGE;
  /** Declared four-segment meter code. */
  readonly meter: string;
  /** Validated whole-number quantity (`1..=1_000_000_000_000`). */
  readonly quantity: number;
  /** Instant from the injected clock when the record was created. */
  readonly occurredAt: Instant;
  /** Client code from `Context` (written into `payload.clientCode` and `outbox_messages.client_id`). */
  readonly clientCode: string;
  /** Correlation id from `Context`. */
  readonly correlationId: string;
  /** Optional entity reference (never personal data). */
  readonly reference?: string;
  /** Optional trace headers stored in `outbox_messages.headers` (never in `payload`). */
  readonly headers?: Readonly<Record<string, string>>;
  /** Exact wire JSON payload matching `conformance/outbox/outbox-usage.json`. */
  readonly payload: string;
  /** Active metering driver that produced this step. */
  readonly driver: MeteringDriver;
  /** Internal context reference for cross-client check when attached to a Plan. */
  readonly _context: Context;
  /** Writes the `USAGE` row into `outbox_messages` inside `tx`. */
  write(tx: Tx): Promise<Result<void, DbError>>;
  /**
   * Records post-commit accounting (`fw_usage_recorded_total{meter}`, and INFO log when using
   * the `log` driver without a database). Idempotent: safe to call multiple times, executes once.
   */
  afterCommit(): void;
}

export interface CreateUsageStepParams {
  readonly id: string;
  readonly meter: string;
  readonly quantity: number;
  readonly occurredAt: Instant;
  readonly ctx: Context;
  readonly reference?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly driver: MeteringDriver;
  readonly writeToOutbox: boolean;
  readonly onCommit: () => void;
}

/**
 * Inserts one `USAGE` row into `outbox_messages`. Uses `$10::text::jsonb` so JSON string
 * parameters are parsed as a JSONB object (never double-encoded as a JSONB string scalar by
 * `Bun.SQL` or `postgres.js`).
 */
const USAGE_OUTBOX_INSERT_SQL =
  "INSERT INTO outbox_messages (\n" +
  "  id, type, message_group, payload, status, created_at, updated_at,\n" +
  "  client_id, payload_size, headers\n" +
  ")\n" +
  "VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::text::jsonb)";

export function createUsageStep(params: CreateUsageStepParams): UsageStep {
  const clientCode = params.ctx.client;
  const correlationId = params.ctx.correlation;
  const payload = formatUsagePayload({
    id: params.id,
    meter: params.meter,
    quantity: params.quantity,
    occurredAt: params.occurredAt,
    clientCode,
    correlationId,
    ...(params.reference !== undefined ? { reference: params.reference } : {}),
  });

  const headersJson =
    params.headers !== undefined && Object.keys(params.headers).length > 0
      ? JSON.stringify(params.headers)
      : null;

  let committed = false;

  return Object.freeze({
    [USAGE_STEP_SYM]: true as const,
    id: params.id,
    itemType: OUTBOX_TYPE_USAGE,
    meter: params.meter,
    quantity: params.quantity,
    occurredAt: params.occurredAt,
    clientCode,
    correlationId,
    ...(params.reference !== undefined ? { reference: params.reference } : {}),
    ...(params.headers !== undefined ? { headers: params.headers } : {}),
    payload,
    driver: params.driver,
    _context: params.ctx,
    async write(tx: Tx): Promise<Result<void, DbError>> {
      if (!params.writeToOutbox) {
        return ok(undefined);
      }
      const ts = formatUtcMicros(params.occurredAt);
      const payloadSize = Buffer.byteLength(payload, "utf8");
      const res = await tx.execute(USAGE_OUTBOX_INSERT_SQL, [
        params.id,
        OUTBOX_TYPE_USAGE,
        null,
        payload,
        0,
        ts,
        ts,
        clientCode,
        payloadSize,
        headersJson,
      ]);
      if (!res.ok) return res;
      return ok(undefined);
    },
    afterCommit(): void {
      if (committed) return;
      committed = true;
      params.onCommit();
    },
  });
}

export function isUsageStep(value: unknown): value is UsageStep {
  return typeof value === "object" && value !== null && USAGE_STEP_SYM in value;
}

/**
 * Attaches one or more {@link UsageStep}s to a `@seroni/usecase` {@link Plan} so the `USAGE`
 * outbox rows are written atomically inside the use case's single `READ COMMITTED` transaction,
 * in plan order, and rolled back if any step fails or conflicts.
 */
export function andRecordUsage<E extends DomainEvent>(
  plan: Plan<E>,
  ...steps: readonly UsageStep[]
): Plan<E> {
  let current = plan;
  for (const step of steps) {
    current = andStep(current, {
      client: step._context.client,
      write: (tx) => step.write(tx),
      afterCommit: () => step.afterCommit(),
    });
  }
  return current;
}
