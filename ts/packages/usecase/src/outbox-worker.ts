import {
  CausationId,
  ClientId,
  CorrelationId,
  ExecutionId,
  NoopMetrics,
  PrincipalId,
  createContext,
  formatUtcMicros,
  noopLogger,
  parseRfc3339,
  systemClock,
  type Background,
  type Clock,
  type Context,
  type CounterFamily,
  type Logger,
  type Metrics,
} from "@seroni/core";
import type { Db } from "@seroni/db";

export type OutboxDeliveryResult =
  | { readonly kind: "ack" }
  | { readonly kind: "defer"; readonly delayMs: number }
  | { readonly kind: "reject"; readonly reason: string };

export interface OutboxDispatchDelivery {
  readonly id: string;
  readonly code: string;
  readonly targetUrl: string;
  readonly payload: string;
  readonly payloadContentType: string;
  readonly retryCount: number;
  readonly rawPayload: Readonly<Record<string, unknown>>;
}

export interface OutboxEventDelivery {
  readonly id: string;
  readonly type: string;
  readonly source: string;
  readonly subject: string;
  readonly data: unknown;
  readonly rawData: string;
}

export interface OutboxAuditDelivery {
  readonly id: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly operation: string;
  readonly rawPayload: Readonly<Record<string, unknown>>;
}

export type DispatchDeliveryHandler = (
  ctx: Context,
  delivery: OutboxDispatchDelivery,
  signal: AbortSignal,
) => Promise<OutboxDeliveryResult>;

export type EventDeliveryHandler = (
  ctx: Context,
  event: OutboxEventDelivery,
  signal: AbortSignal,
) => Promise<void>;

export type AuditDeliveryHandler = (
  ctx: Context,
  audit: OutboxAuditDelivery,
  signal: AbortSignal,
) => Promise<void>;

export interface OutboxWorkerOptions {
  readonly pollIntervalMs?: number;
  readonly batchSize?: number;
  readonly concurrency?: number;
  readonly leaseMs?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly maxRetries?: number;
  readonly retentionMs?: number;
  readonly clock?: Clock;
  readonly metrics?: Metrics;
  readonly logger?: Logger;
}

interface ClaimedRow {
  readonly id: string;
  readonly type: string;
  readonly message_group: string | null;
  readonly payload: string;
  readonly retry_count: number;
  readonly client_id: string | null;
  readonly headers: unknown;
}

const STANDALONE_PREFIX = "http://standalone.invalid/dispatch";

const CLAIM_SQL = `
WITH candidate AS (
    SELECT id
      FROM outbox_messages
     WHERE status = 0
       AND type = ANY($2::text[])
       AND (
           (retry_count = 0 AND (
               type <> 'DISPATCH_JOB'
               OR COALESCE(NULLIF(payload::jsonb->>'scheduledFor', '')::timestamptz, created_at) <= $1::timestamptz
           ))
           OR (retry_count > 0 AND updated_at <= $1::timestamptz)
       )
     ORDER BY created_at, id
     LIMIT $3
     FOR UPDATE SKIP LOCKED
)
UPDATE outbox_messages m
   SET status = 9, updated_at = $1::timestamptz
  FROM candidate c
 WHERE m.id = c.id
 RETURNING m.id, m.type, m.message_group, m.payload, m.retry_count, m.client_id, m.headers
`;

function matchEventPattern(pattern: string, eventType: string): boolean {
  if (pattern === "*") return true;
  if (pattern.endsWith("*")) {
    return eventType.startsWith(pattern.slice(0, -1));
  }
  return pattern === eventType;
}

function parseEndpointFromTargetUrl(targetUrl: string): string | undefined {
  if (targetUrl === STANDALONE_PREFIX || targetUrl === `${STANDALONE_PREFIX}/`) {
    return "";
  }
  if (targetUrl.startsWith(`${STANDALONE_PREFIX}/`)) {
    return targetUrl.slice(`${STANDALONE_PREFIX}/`.length);
  }
  // Also allow matching path suffix `/dispatch/<endpoint>`
  try {
    const u = new URL(targetUrl);
    const marker = "/dispatch/";
    const idx = u.pathname.indexOf(marker);
    if (idx >= 0) return u.pathname.slice(idx + marker.length);
    if (u.pathname.endsWith("/dispatch")) return "";
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Standalone PostgreSQL outbox worker (`docs/contracts/standalone.md` section 2).
 * Claims pending rows with `FOR UPDATE SKIP LOCKED`, enforces durable timer `scheduledFor` / `expiresAt`,
 * handles Ack / Defer / Reject / exponential backoff / dead-letter, crash recovery, and retention pruning.
 */
export class OutboxWorker {
  readonly #db: Db;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #deliveriesTotal: CounterFamily;
  readonly #pollIntervalMs: number;
  readonly #batchSize: number;
  readonly #concurrency: number;
  readonly #leaseMs: number;
  readonly #baseBackoffMs: number;
  readonly #maxBackoffMs: number;
  readonly #maxRetries: number;
  readonly #retentionMs: number;

  readonly #dispatchHandlers = new Map<string, DispatchDeliveryHandler>();
  readonly #eventHandlers: { readonly pattern: string; readonly handler: EventDeliveryHandler }[] = [];
  readonly #auditHandlers: AuditDeliveryHandler[] = [];

  constructor(db: Db, opts?: OutboxWorkerOptions) {
    this.#db = db;
    this.#clock = opts?.clock ?? systemClock();
    this.#logger = opts?.logger ?? noopLogger();
    const metrics = opts?.metrics ?? new NoopMetrics();
    this.#deliveriesTotal = metrics.counter(
      "fw_outbox_worker_deliveries_total",
      "Total outbox rows processed by the standalone worker",
      "type",
      "outcome",
    );
    this.#pollIntervalMs = opts?.pollIntervalMs ?? 250;
    this.#batchSize = opts?.batchSize ?? 16;
    this.#concurrency = opts?.concurrency ?? 4;
    this.#leaseMs = opts?.leaseMs ?? 5 * 60 * 1000;
    this.#baseBackoffMs = opts?.baseBackoffMs ?? 5_000;
    this.#maxBackoffMs = opts?.maxBackoffMs ?? 5 * 60 * 1000;
    this.#maxRetries = opts?.maxRetries ?? 10;
    this.#retentionMs = opts?.retentionMs ?? 7 * 24 * 60 * 60 * 1000;
  }

  /** Returns the RFC 2606 `.invalid` target URL for standalone dispatch delivery. */
  static dispatchTarget(endpoint = ""): string {
    return endpoint.length === 0 ? STANDALONE_PREFIX : `${STANDALONE_PREFIX}/${endpoint}`;
  }

  dispatchTarget(endpoint = ""): string {
    return OutboxWorker.dispatchTarget(endpoint);
  }

  onDispatch(endpoint: string, handler: DispatchDeliveryHandler): this {
    this.#dispatchHandlers.set(endpoint, handler);
    return this;
  }

  onEvent(pattern: string, handler: EventDeliveryHandler): this {
    this.#eventHandlers.push({ pattern, handler });
    return this;
  }

  onAudit(handler: AuditDeliveryHandler): this {
    this.#auditHandlers.push(handler);
    return this;
  }

  /** Registers the worker poll loop, crash recovery loop, and optional retention pruner on `Background`. */
  registerLoops(background: Background): void {
    background.loop(
      "outbox-worker",
      { intervalMs: this.#pollIntervalMs },
      async (tick) => {
        await this.processBatch(tick.signal);
      },
    );
    background.loop(
      "outbox-worker-recovery",
      { intervalMs: 30_000 },
      async () => {
        await this.recoverStuck();
      },
    );
    if (this.#retentionMs > 0) {
      background.loop(
        "outbox-worker-prune",
        { intervalMs: 60 * 60 * 1000 },
        async () => {
          await this.pruneHandled();
        },
      );
    }
  }

  /** Claims and processes up to `batchSize` eligible rows. Returns count processed. */
  async processBatch(signal: AbortSignal = new AbortController().signal): Promise<number> {
    const nowStr = formatUtcMicros(this.#clock.now());
    const types = ["EVENT", "AUDIT_LOG", "DISPATCH_JOB"];
    const res = await this.#db.query(CLAIM_SQL, [nowStr, types, this.#batchSize]);
    if (!res.ok) {
      this.#logger.error("outbox worker claim failed", { error: res.error.message });
      return 0;
    }

    const rows: ClaimedRow[] = res.value.rows.map((r) => ({
      id: String(r["id"]),
      type: String(r["type"]),
      message_group: r["message_group"] !== null && r["message_group"] !== undefined ? String(r["message_group"]) : null,
      payload: String(r["payload"]),
      retry_count: Number(r["retry_count"] ?? 0),
      client_id: r["client_id"] !== null && r["client_id"] !== undefined ? String(r["client_id"]) : null,
      headers: r["headers"],
    }));

    if (rows.length === 0) return 0;

    // Process with bounded concurrency
    let idx = 0;
    const workers = Array.from({ length: Math.min(this.#concurrency, rows.length) }, async () => {
      while (idx < rows.length) {
        const row = rows[idx++]!;
        await this.#processRow(row, signal);
      }
    });
    await Promise.all(workers);
    return rows.length;
  }

  /** Resets rows stuck in status 9 beyond `leaseMs` back to status 0 with retry_count + 1. */
  async recoverStuck(): Promise<number> {
    const cutoff = formatUtcMicros((this.#clock.now() - this.#leaseMs) as never);
    const nowStr = formatUtcMicros(this.#clock.now());
    const res = await this.#db.execute(
      `UPDATE outbox_messages
          SET status = 0, retry_count = retry_count + 1, updated_at = $1::timestamptz, error_message = 'lease expired'
        WHERE status = 9 AND updated_at < $2::timestamptz`,
      [nowStr, cutoff],
    );
    return res.ok ? res.value : 0;
  }

  /** Deletes handled rows (status 1) older than `retentionMs` in batches of 1000. */
  async pruneHandled(): Promise<number> {
    if (this.#retentionMs <= 0) return 0;
    const cutoff = formatUtcMicros((this.#clock.now() - this.#retentionMs) as never);
    const res = await this.#db.execute(
      `DELETE FROM outbox_messages
        WHERE id IN (
          SELECT id FROM outbox_messages
           WHERE status = 1 AND updated_at < $1::timestamptz
           LIMIT 1000
        )`,
      [cutoff],
    );
    return res.ok ? res.value : 0;
  }

  #buildRowContext(row: ClaimedRow, parsed: Record<string, unknown>): Context {
    const rawClient =
      typeof parsed["clientCode"] === "string"
        ? parsed["clientCode"]
        : row.client_id ?? ClientId.PLATFORM;
    const clientParsed = ClientId.parse(rawClient);
    const client = clientParsed.ok ? clientParsed.value : ClientId.PLATFORM;
    const rawCorr = typeof parsed["correlationId"] === "string" ? parsed["correlationId"] : row.id;
    const corrParsed = CorrelationId.parse(rawCorr);
    const correlation = corrParsed.ok ? corrParsed.value : CorrelationId.of(row.id.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100) || "outbox");

    return createContext({
      client,
      correlation,
      principal: {
        id: PrincipalId.of("svc_outbox_worker"),
        kind: "service",
        permissions: [],
      },
      causation: CausationId.of(row.id),
      execution: ExecutionId.of(row.id),
    });
  }

  async #markAck(row: ClaimedRow): Promise<void> {
    const nowStr = formatUtcMicros(this.#clock.now());
    await this.#db.execute(
      "UPDATE outbox_messages SET status = 1, updated_at = $1::timestamptz, error_message = NULL WHERE id = $2",
      [nowStr, row.id],
    );
    this.#deliveriesTotal.labels(row.type, "ack").inc();
  }

  async #markDeadLetter(row: ClaimedRow, reason: string): Promise<void> {
    const nowStr = formatUtcMicros(this.#clock.now());
    await this.#db.execute(
      "UPDATE outbox_messages SET status = 2, updated_at = $1::timestamptz, error_message = $2 WHERE id = $3",
      [nowStr, reason.slice(0, 1000), row.id],
    );
    this.#deliveriesTotal.labels(row.type, "dead_letter").inc();
  }

  async #markDefer(row: ClaimedRow, delayMs: number, errorMessage?: string): Promise<void> {
    const nextRetry = row.retry_count + 1;
    if (nextRetry >= this.#maxRetries) {
      await this.#markDeadLetter(row, errorMessage ?? "max retries exhausted");
      return;
    }
    const nextAt = formatUtcMicros((this.#clock.now() + Math.max(1, Math.trunc(delayMs))) as never);
    await this.#db.execute(
      "UPDATE outbox_messages SET status = 0, retry_count = $1, updated_at = $2::timestamptz, error_message = $3 WHERE id = $4",
      [nextRetry, nextAt, errorMessage ?? null, row.id],
    );
    this.#deliveriesTotal.labels(row.type, "retry").inc();
  }

  #backoffMs(retryCount: number): number {
    const exp = this.#baseBackoffMs * Math.pow(2, Math.min(retryCount, 20));
    return Math.min(exp, this.#maxBackoffMs);
  }

  async #processRow(row: ClaimedRow, signal: AbortSignal): Promise<void> {
    let parsed: Record<string, unknown>;
    try {
      const raw: unknown = JSON.parse(row.payload);
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        await this.#markDeadLetter(row, "MALFORMED_PAYLOAD");
        return;
      }
      parsed = raw as Record<string, unknown>;
    } catch {
      await this.#markDeadLetter(row, "MALFORMED_JSON");
      return;
    }

    const ctx = this.#buildRowContext(row, parsed);

    try {
      if (row.type === "DISPATCH_JOB") {
        // Check expiry first per standalone contract section 2.2
        if (typeof parsed["expiresAt"] === "string") {
          const exp = parseRfc3339(parsed["expiresAt"]);
          if (exp.ok && exp.value <= this.#clock.now()) {
            await this.#markDeadLetter(row, "EXPIRED");
            return;
          }
        }
        const targetUrl = String(parsed["targetUrl"] ?? "");
        const endpoint = parseEndpointFromTargetUrl(targetUrl);
        const handler = endpoint !== undefined ? this.#dispatchHandlers.get(endpoint) : undefined;
        if (!handler) {
          await this.#markDeadLetter(row, `NO_HANDLER:${endpoint ?? targetUrl}`);
          return;
        }
        const outcome = await handler(
          ctx,
          {
            id: row.id,
            code: String(parsed["code"] ?? ""),
            targetUrl,
            payload: String(parsed["payload"] ?? "{}"),
            payloadContentType: String(parsed["payloadContentType"] ?? "application/json"),
            retryCount: row.retry_count,
            rawPayload: parsed,
          },
          signal,
        );
        if (outcome.kind === "ack") {
          await this.#markAck(row);
        } else if (outcome.kind === "defer") {
          await this.#markDefer(row, outcome.delayMs);
        } else {
          await this.#markDeadLetter(row, outcome.reason);
        }
        return;
      }

      if (row.type === "EVENT") {
        const eventType = String(parsed["type"] ?? "");
        const rawData = typeof parsed["data"] === "string" ? parsed["data"] : JSON.stringify(parsed["data"] ?? {});
        let parsedData: unknown = rawData;
        try {
          parsedData = JSON.parse(rawData);
        } catch {
          // keep string
        }
        const delivery: OutboxEventDelivery = {
          id: row.id,
          type: eventType,
          source: String(parsed["source"] ?? ""),
          subject: String(parsed["subject"] ?? ""),
          data: parsedData,
          rawData,
        };
        for (const h of this.#eventHandlers) {
          if (matchEventPattern(h.pattern, eventType)) {
            await h.handler(ctx, delivery, signal);
          }
        }
        await this.#markAck(row);
        return;
      }

      if (row.type === "AUDIT_LOG") {
        const delivery: OutboxAuditDelivery = {
          id: row.id,
          entityType: String(parsed["entityType"] ?? ""),
          entityId: String(parsed["entityId"] ?? ""),
          operation: String(parsed["operation"] ?? ""),
          rawPayload: parsed,
        };
        for (const h of this.#auditHandlers) {
          await h(ctx, delivery, signal);
        }
        await this.#markAck(row);
        return;
      }

      await this.#markAck(row);
    } catch (thrown: unknown) {
      const msg = thrown instanceof Error ? thrown.message : String(thrown);
      await this.#markDefer(row, this.#backoffMs(row.retry_count), msg);
    }
  }
}
