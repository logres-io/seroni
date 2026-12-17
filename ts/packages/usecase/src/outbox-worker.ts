import {
  ApplicationCode,
  CausationId,
  ClientId,
  CorrelationId,
  ExecutionId,
  NoopMetrics,
  PrincipalId,
  childSpan,
  createContext,
  err,
  errorFields,
  errorText,
  formatUtcMicros,
  noopLogger,
  ok,
  parseRfc3339,
  spanErrorType,
  startupError,
  systemClock,
  type ActiveSpan,
  type Background,
  type Clock,
  type Context,
  type CounterFamily,
  type DispatchAnswer,
  type DispatchConsumer,
  type Instant,
  type Logger,
  type Metrics,
  type Result,
  type StartupError,
} from "@seroni/core";
import type { Db } from "@seroni/db";

/** A deferral of no time waits the base backoff, is not a failed attempt, and never ends in a dead letter. */
export type OutboxDeliveryResult = DispatchAnswer;

export interface OutboxContextDatum {
  readonly key: string;
  readonly value: string;
}

/** A claimed `DISPATCH_JOB` row. An absent text field is the empty string. */
export interface OutboxDispatchDelivery {
  readonly id: string;
  readonly code: string;
  readonly targetUrl: string;
  readonly payload: string;
  readonly payloadContentType: string;
  readonly correlationId: string;
  readonly clientCode: string;
  readonly messageGroup: string;
  readonly contextData: readonly OutboxContextDatum[];
  readonly retryCount: number;
  readonly rawPayload: Readonly<Record<string, unknown>>;
}

/** A claimed `EVENT` row. */
export interface OutboxEventDelivery {
  readonly id: string;
  readonly type: string;
  readonly source: string;
  readonly subject: string;
  /** When the event says it happened; the envelope the framework writes names no time. */
  readonly time?: Instant;
  readonly correlationId: string;
  readonly causationId: string;
  readonly clientCode: string;
  readonly messageGroup: string;
  readonly contextData: readonly OutboxContextDatum[];
  readonly data: unknown;
  readonly rawData: string;
}

/** A claimed `AUDIT_LOG` row. */
export interface OutboxAuditDelivery {
  readonly id: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly operation: string;
  /** The command's audited data as JSON text; empty when the use case audits none. */
  readonly operationData: string;
  readonly principalId: string;
  readonly clientCode: string;
  readonly performedAt?: Instant;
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

/** Sends one `MAIL` row, whose payload is JSON text. An error or a throw is a failed attempt. */
export type MailDeliveryHandler = (
  payloadJson: string,
  signal: AbortSignal,
) => Promise<Result<unknown, string>>;

/** What the worker needs of the mail module; `Mails` of `@seroni/mail` is one. */
export interface OutboxMailSender {
  readonly driver: string;
  deliverOutboxItem(payloadJson: string): Promise<Result<unknown, string>>;
}

export interface OutboxWorkerOptions {
  /** The application's code: on every delivery's context, and first in the codes of the modules it serves. */
  readonly application?: string;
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
  /** The claim's own mark, which every finishing statement checks. */
  readonly claimedAt: string;
}

const MODULE = "outbox-worker";
const WORKER_PRINCIPAL = PrincipalId.of("svc_outbox_worker");
const STANDALONE_PREFIX = "http://standalone.invalid/dispatch";

// Go's claim: at most one row of a message group in flight, oldest first, and a payload that is not
// JSON is claimed (to be dead-lettered) instead of failing the statement for every other row.
const CLAIM_SQL = `
WITH eligible AS (
    SELECT m.id, m.message_group, m.created_at
      FROM outbox_messages m
     WHERE m.status = 0
       AND m.type = ANY($2::text[])
       AND m.updated_at <= $1::timestamptz
       AND (
           m.retry_count > 0
           OR m.type <> 'DISPATCH_JOB'
           OR NOT pg_input_is_valid(m.payload, 'jsonb')
           OR NULLIF(m.payload::jsonb->>'scheduledFor', '') IS NULL
           OR NOT pg_input_is_valid(m.payload::jsonb->>'scheduledFor', 'timestamptz')
           OR (m.payload::jsonb->>'scheduledFor')::timestamptz <= $1::timestamptz
       )
       AND (
           m.message_group IS NULL
           OR m.message_group = ''
           OR NOT EXISTS (
               SELECT 1
                 FROM outbox_messages inflight
                WHERE inflight.status = 9
                  AND inflight.message_group = m.message_group
           )
       )
     ORDER BY m.created_at, m.id
     LIMIT $4
     FOR UPDATE OF m SKIP LOCKED
),
candidate AS (
    SELECT id
      FROM (
          SELECT id,
                 created_at,
                 ROW_NUMBER() OVER (
                     PARTITION BY COALESCE(NULLIF(message_group, ''), id)
                     ORDER BY created_at, id
                 ) AS rn
            FROM eligible
      ) ranked
     WHERE rn = 1
     ORDER BY created_at, id
     LIMIT $3
)
UPDATE outbox_messages m
   SET status = 9, updated_at = $1::timestamptz
  FROM candidate c
 WHERE m.id = c.id
 RETURNING m.id, m.type, m.message_group, m.payload, m.retry_count, m.client_id
`;

// A row is finished only by the claim that holds it: one recovered and claimed again meanwhile is not touched.
const HELD = "WHERE id = $1 AND status = 9 AND updated_at = $3::timestamptz";
const MARK_HANDLED_SQL = `UPDATE outbox_messages SET status = 1, updated_at = $2::timestamptz, error_message = NULL ${HELD}`;
const MARK_DEFERRED_SQL = `UPDATE outbox_messages SET status = 0, updated_at = $2::timestamptz, error_message = $4 ${HELD}`;
const MARK_RETRY_SQL = `UPDATE outbox_messages SET status = 0, retry_count = retry_count + 1, updated_at = $2::timestamptz, error_message = $4 ${HELD}`;
const MARK_DEAD_LETTER_SQL = `UPDATE outbox_messages SET status = 2, updated_at = $2::timestamptz, error_message = $4 ${HELD}`;

const RECOVER_STUCK_SQL = `
UPDATE outbox_messages
   SET status = CASE WHEN retry_count + 1 >= $3 THEN 2 ELSE 0 END,
       retry_count = LEAST(retry_count + 1, 32767),
       updated_at = $1::timestamptz,
       error_message = CASE WHEN retry_count + 1 >= $3 THEN 'lease expired (max retries exceeded)' ELSE 'lease expired' END
 WHERE status = 9 AND updated_at < $2::timestamptz
`;

const PRUNE_SQL = `DELETE FROM outbox_messages
 WHERE id IN (
   SELECT id FROM outbox_messages
    WHERE status = 1 AND updated_at < $1::timestamptz
    ORDER BY updated_at
    LIMIT 1000
    FOR UPDATE SKIP LOCKED
 )`;

/** Cuts to the first 1000 bytes of UTF-8, on a character boundary. */
function shortReason(reason: string): string {
  const bytes = Buffer.from(reason, "utf8");
  if (bytes.length <= 1000) return reason;
  let end = 1000;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.toString("utf8", 0, end);
}

function matchEventPattern(pattern: string, eventType: string): boolean {
  if (pattern === "*") return true;
  if (pattern.endsWith("*")) {
    return eventType.startsWith(pattern.slice(0, -1));
  }
  return pattern === eventType;
}

/** The text after the last `/dispatch/` of the target's path; the default endpoint for any other target. */
function endpointOf(targetUrl: string): string {
  let path: string;
  try {
    path = new URL(targetUrl).pathname.replace(/\/+$/, "");
  } catch {
    return "";
  }
  const marker = "/dispatch/";
  const at = path.lastIndexOf(marker);
  return at < 0 ? "" : path.slice(at + marker.length);
}

function text(o: Readonly<Record<string, unknown>>, key: string): string {
  const v = o[key];
  return typeof v === "string" ? v : "";
}

function contextData(o: Readonly<Record<string, unknown>>): readonly OutboxContextDatum[] {
  const list = o["contextData"];
  if (!Array.isArray(list)) return [];
  return list.flatMap((e: unknown) => {
    const r = e as { readonly key?: unknown; readonly value?: unknown } | null;
    return typeof r?.key === "string" && typeof r.value === "string" ? [{ key: r.key, value: r.value }] : [];
  });
}

function instantOf(raw: string): Instant | undefined {
  const parsed = raw === "" ? undefined : parseRfc3339(raw);
  return parsed?.ok === true ? parsed.value : undefined;
}

/**
 * Standalone PostgreSQL outbox worker (`docs/contracts/standalone.md` section 2).
 * Claims pending rows with `FOR UPDATE SKIP LOCKED`, enforces durable timer `scheduledFor` / `expiresAt`,
 * handles Ack / Defer / Reject / exponential backoff / dead-letter, crash recovery, and retention pruning.
 * Register every handler while building, before the loops run.
 */
export class OutboxWorker {
  readonly #db: Db;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #application: ApplicationCode | undefined;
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
  #mailHandler: MailDeliveryHandler | undefined;

  constructor(db: Db, opts?: OutboxWorkerOptions) {
    this.#db = db;
    this.#clock = opts?.clock ?? systemClock();
    this.#logger = opts?.logger ?? noopLogger();
    const application = ApplicationCode.parse(opts?.application ?? "");
    this.#application = application.ok ? application.value : undefined;
    const metrics = opts?.metrics ?? new NoopMetrics();
    this.#deliveriesTotal = metrics.counter(
      "fw_outbox_worker_deliveries_total",
      "Outbox rows processed by the standalone PostgreSQL worker.",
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

  /** Handles the jobs sent to `dispatchTarget(endpoint)`; the empty name is the default endpoint. */
  onDispatch(endpoint: string, handler: DispatchDeliveryHandler): this {
    const name = endpoint.trim();
    if (this.#dispatchHandlers.has(name)) {
      throw new Error(`outbox: dispatch endpoint "${name}" is already registered`);
    }
    this.#dispatchHandlers.set(name, handler);
    return this;
  }

  /**
   * Listens in process to the events use cases emit. `pattern` is a type, a prefix ending in `*`
   * such as `orders:*`, or `*`. All matching listeners run again when one of them fails.
   */
  onEvent(pattern: string, handler: EventDeliveryHandler): this {
    if (pattern.trim() === "") throw new Error("outbox: onEvent needs a pattern");
    this.#eventHandlers.push({ pattern, handler });
    return this;
  }

  /** Listens to the audit rows. Without a listener they are only marked handled. */
  onAudit(handler: AuditDeliveryHandler): this {
    this.#auditHandlers.push(handler);
    return this;
  }

  /** Sends the `MAIL` rows. Until it is registered this worker does not claim them. */
  onMail(handler: MailDeliveryHandler): this {
    if (this.#mailHandler !== undefined) throw new Error("outbox: the mail handler is already registered");
    this.#mailHandler = handler;
    return this;
  }

  /**
   * Sends the rows of the mail module over SMTP (`mail.driver=smtp`). With the `log` driver there
   * is nothing to send; with `platform` it is refused.
   */
  serveMail(mails: OutboxMailSender): Result<void, StartupError> {
    switch (mails.driver) {
      case "log":
        return ok(undefined);
      case "smtp":
        return this.#registering("serveMail", () => this.onMail((payload) => mails.deliverOutboxItem(payload)));
      default:
        return this.#refused(
          "serveMail",
          `mail.driver is ${mails.driver}; serveMail is for standalone SMTP delivery (mail.driver=smtp)`,
        );
    }
  }

  /**
   * Delivers the dispatch jobs of a module that writes its own: `worker.serve(runs)` for long runs,
   * `worker.serve(workflows)` for durable workflows. Refused when the module delivers them itself.
   */
  serve(consumer: DispatchConsumer): Result<void, StartupError> {
    const key = `serve ${consumer.module}`;
    if (consumer.deliversLocally()) {
      return this.#refused(
        key,
        `${consumer.module} was built with localDelivery; remove it when the outbox worker delivers its jobs`,
      );
    }
    if (this.#application === undefined) {
      return this.#refused(key, "the worker was given no valid application code, which the codes of the jobs start with");
    }
    const registered = this.#registering(key, () =>
      this.onDispatch(consumer.endpoint, async (ctx, d, signal) => {
        let payload: unknown;
        try {
          payload = JSON.parse(d.payload);
        } catch (e: unknown) {
          return { kind: "reject", reason: `malformed ${consumer.module} delivery: ${spanErrorType(e)}` };
        }
        const out = await consumer.consume(ctx, payload, signal);
        if (!out.ok) throw new Error(out.error.message);
        const answer = out.value;
        return answer.kind === "defer" ? { reason: `deferred by ${consumer.module}`, ...answer } : answer;
      }),
    );
    if (!registered.ok) return registered;
    const bound = consumer.deliverTo(this.#application, this.dispatchTarget(consumer.endpoint));
    return bound.ok ? bound : this.#refused(key, bound.error);
  }

  #refused(key: string, message: string): Result<never, StartupError> {
    return err(startupError([{ module: MODULE, key, message }]));
  }

  #registering(key: string, register: () => unknown): Result<void, StartupError> {
    try {
      register();
      return ok(undefined);
    } catch (e: unknown) {
      return this.#refused(key, e instanceof Error ? e.message : String(e));
    }
  }

  /** Registers the worker poll loop, crash recovery loop, and optional retention pruner on `Background`. */
  registerLoops(background: Background): void {
    background.loop(MODULE, { intervalMs: this.#pollIntervalMs }, async (tick) => {
      // a full batch means more is waiting: take it now, not at the next tick
      while (!tick.signal.aborted) {
        const n = await this.#poll(tick.signal);
        if (!n.ok) return n;
        if (n.value < this.#batchSize) break;
      }
      return ok(undefined);
    });
    background.loop("outbox-recovery", { intervalMs: 30_000 }, async () => {
      const res = await this.#recover();
      return res.ok ? ok(undefined) : res;
    });
    if (this.#retentionMs > 0) {
      background.loop("outbox-prune", { intervalMs: 60 * 60 * 1000 }, async () => {
        const res = await this.#prune();
        return res.ok ? ok(undefined) : res;
      });
    }
  }

  /** Claims and processes up to `batchSize` eligible rows. Returns count processed. */
  async processBatch(signal: AbortSignal = new AbortController().signal): Promise<number> {
    const res = await this.#poll(signal);
    if (res.ok) return res.value;
    this.#logger.error("outbox worker claim failed", { error: res.error });
    return 0;
  }

  async #poll(signal: AbortSignal): Promise<Result<number, string>> {
    const nowStr = formatUtcMicros(this.#clock.now());
    const types = ["DISPATCH_JOB", "EVENT", "AUDIT_LOG", ...(this.#mailHandler !== undefined ? ["MAIL"] : [])];
    const scanLimit = Math.max(this.#batchSize, Math.min(1024, this.#batchSize * 4));
    const res = await this.#db.query(CLAIM_SQL, [nowStr, types, this.#batchSize, scanLimit]);
    if (!res.ok) return err(res.error.message);

    const rows: ClaimedRow[] = res.value.rows.map((r) => ({
      id: String(r["id"]),
      type: String(r["type"]),
      message_group: r["message_group"] !== null && r["message_group"] !== undefined ? String(r["message_group"]) : null,
      payload: String(r["payload"]),
      retry_count: Number(r["retry_count"] ?? 0),
      client_id: r["client_id"] !== null && r["client_id"] !== undefined ? String(r["client_id"]) : null,
      claimedAt: nowStr,
    }));

    // Process with bounded concurrency
    let idx = 0;
    const workers = Array.from({ length: Math.min(this.#concurrency, rows.length) }, async () => {
      while (idx < rows.length) {
        const row = rows[idx++]!;
        await childSpan(
          "CONSUMER",
          `outbox ${row.type}`,
          { "fw.outbox.id": row.id, "fw.outbox.type": row.type },
          (span) => this.#processRow(row, signal, span),
        );
      }
    });
    await Promise.all(workers);
    return ok(rows.length);
  }

  /** Returns rows whose lease expired to pending, or dead-letters one that has used its attempts. */
  async recoverStuck(): Promise<number> {
    const res = await this.#recover();
    if (res.ok) return res.value;
    this.#logger.error("outbox-worker: recovery failed", { error: res.error });
    return 0;
  }

  async #recover(): Promise<Result<number, string>> {
    const cutoff = formatUtcMicros((this.#clock.now() - this.#leaseMs) as never);
    const nowStr = formatUtcMicros(this.#clock.now());
    const res = await this.#db.execute(RECOVER_STUCK_SQL, [nowStr, cutoff, this.#maxRetries]);
    if (!res.ok) return err(res.error.message);
    if (res.value > 0) {
      this.#logger.warn("outbox-worker: recovered or dead-lettered stuck in-progress rows", { count: res.value });
    }
    return res;
  }

  /** Deletes handled rows (status 1) older than `retentionMs` in batches of 1000. */
  async pruneHandled(): Promise<number> {
    const res = await this.#prune();
    if (res.ok) return res.value;
    this.#logger.error("outbox-worker: pruning failed", { error: res.error });
    return 0;
  }

  async #prune(): Promise<Result<number, string>> {
    if (this.#retentionMs <= 0) return ok(0);
    const cutoff = formatUtcMicros((this.#clock.now() - this.#retentionMs) as never);
    const res = await this.#db.execute(PRUNE_SQL, [cutoff]);
    return res.ok ? res : err(res.error.message);
  }

  /** The worker's service principal acting for the row's client; the row is the cause and the execution. */
  #contextOf(row: ClaimedRow, parsed: Readonly<Record<string, unknown>>): Context {
    const client = ClientId.parse(text(parsed, "clientCode") || (row.client_id ?? ""));
    const own = CorrelationId.parse(text(parsed, "correlationId"));
    const correlation = own.ok ? own : CorrelationId.parse(row.id);
    const causation = CausationId.parse(row.id);
    const execution = ExecutionId.parse(row.id);
    return createContext({
      client: client.ok ? client.value : ClientId.PLATFORM,
      correlation: correlation.ok ? correlation.value : CorrelationId.of("outbox"),
      principal: { id: WORKER_PRINCIPAL, kind: "service", permissions: [] },
      ...(this.#application !== undefined ? { application: this.#application } : {}),
      ...(causation.ok ? { causation: causation.value } : {}),
      ...(execution.ok ? { execution: execution.value } : {}),
    });
  }

  async #finish(
    row: ClaimedRow,
    outcome: "handled" | "deferred" | "retried" | "dead_letter",
    sql: string,
    delayMs: number,
    reason?: string,
    thrown?: unknown,
  ): Promise<void> {
    const at = formatUtcMicros((this.#clock.now() + Math.trunc(delayMs)) as never);
    const res = await this.#db.execute(sql, [row.id, at, row.claimedAt, ...(reason !== undefined ? [shortReason(reason)] : [])]);
    if (!res.ok) {
      this.#logger.error("outbox-worker: failed to mark row", { id: row.id, outcome, ...errorFields(res.error) });
      return;
    }
    if (res.value === 0) {
      this.#logger.warn("outbox-worker: lease lost before marking row", { id: row.id, outcome });
      return;
    }
    this.#deliveriesTotal.labels(row.type, outcome).inc();
    if (outcome === "dead_letter") {
      this.#logger.warn("outbox-worker: dead-lettered row", {
        id: row.id,
        type: row.type,
        reason: (reason ?? "").slice(0, 200),
        ...errorFields(thrown),
      });
    }
  }

  #markAck(row: ClaimedRow): Promise<void> {
    return this.#finish(row, "handled", MARK_HANDLED_SQL, 0);
  }

  #markDeadLetter(row: ClaimedRow, reason: string, thrown?: unknown): Promise<void> {
    return this.#finish(row, "dead_letter", MARK_DEAD_LETTER_SQL, 0, reason, thrown);
  }

  #markDeferred(row: ClaimedRow, delayMs: number, reason: string): Promise<void> {
    return this.#finish(row, "deferred", MARK_DEFERRED_SQL, delayMs > 0 ? delayMs : this.#baseBackoffMs, reason);
  }

  #retryOrDeadLetter(row: ClaimedRow, reason: string, thrown: unknown): Promise<void> {
    if (row.retry_count + 1 >= this.#maxRetries) return this.#markDeadLetter(row, reason, thrown);
    return this.#finish(row, "retried", MARK_RETRY_SQL, this.#backoffMs(row.retry_count), reason);
  }

  #backoffMs(retryCount: number): number {
    const exp = this.#baseBackoffMs * Math.pow(2, Math.min(retryCount, 20));
    return Math.min(exp, this.#maxBackoffMs);
  }

  /** A failed attempt: tried again after a backoff with the failure on the row, or dead-lettered, and then logged, when it was the last. */
  #failed(row: ClaimedRow, span: ActiveSpan | undefined, thrown: unknown): Promise<void> {
    span?.markFailed("the handler failed", spanErrorType(thrown));
    return this.#retryOrDeadLetter(row, errorText(thrown) || String(thrown), thrown);
  }

  async #processRow(row: ClaimedRow, signal: AbortSignal, span: ActiveSpan | undefined): Promise<void> {
    if (row.type === "MAIL") return this.#mail(row, signal, span);
    if (row.type === "AUDIT_LOG" && this.#auditHandlers.length === 0) return this.#markAck(row);

    const what = { DISPATCH_JOB: "dispatch", EVENT: "event", AUDIT_LOG: "audit" }[row.type];
    if (what === undefined) return this.#markDeadLetter(row, `unsupported outbox type: ${row.type}`);
    let parsed: Record<string, unknown>;
    try {
      const raw: unknown = JSON.parse(row.payload);
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new TypeError("not a JSON object");
      parsed = raw as Record<string, unknown>;
    } catch (e: unknown) {
      span?.markFailed("the payload is malformed", spanErrorType(e));
      const why = e instanceof TypeError ? e.message : spanErrorType(e);
      return this.#markDeadLetter(row, `malformed ${what} payload: ${why}`);
    }
    const ctx = this.#contextOf(row, parsed);
    try {
      switch (row.type) {
        case "DISPATCH_JOB":
          return await this.#dispatch(row, parsed, ctx, signal);
        case "EVENT":
          return await this.#event(row, parsed, ctx, signal);
        default:
          return await this.#audit(row, parsed, ctx, signal);
      }
    } catch (thrown: unknown) {
      return this.#failed(row, span, thrown);
    }
  }

  async #dispatch(
    row: ClaimedRow,
    parsed: Readonly<Record<string, unknown>>,
    ctx: Context,
    signal: AbortSignal,
  ): Promise<void> {
    const expiresAt = instantOf(text(parsed, "expiresAt"));
    if (expiresAt !== undefined && expiresAt <= this.#clock.now()) return this.#markDeadLetter(row, "EXPIRED");
    const targetUrl = text(parsed, "targetUrl");
    const endpoint = endpointOf(targetUrl);
    const handler = this.#dispatchHandlers.get(endpoint);
    if (handler === undefined) {
      return this.#markDeadLetter(row, `no handler registered for dispatch endpoint "${endpoint}"`);
    }
    const answer = await handler(
      ctx,
      {
        id: row.id,
        code: text(parsed, "code"),
        targetUrl,
        payload: text(parsed, "payload"),
        payloadContentType: text(parsed, "payloadContentType") || "application/json",
        correlationId: text(parsed, "correlationId"),
        clientCode: text(parsed, "clientCode"),
        messageGroup: text(parsed, "messageGroup") || (row.message_group ?? ""),
        contextData: contextData(parsed),
        retryCount: row.retry_count,
        rawPayload: parsed,
      },
      signal,
    );
    switch (answer.kind) {
      case "ack":
        return this.#markAck(row);
      case "defer":
        return this.#markDeferred(row, answer.delayMs, answer.reason ?? "");
      case "reject":
        return this.#markDeadLetter(row, answer.reason === "" ? "rejected" : answer.reason);
    }
  }

  async #event(
    row: ClaimedRow,
    parsed: Readonly<Record<string, unknown>>,
    ctx: Context,
    signal: AbortSignal,
  ): Promise<void> {
    const type = text(parsed, "type");
    const matched = this.#eventHandlers.filter((h) => matchEventPattern(h.pattern, type));
    if (matched.length > 0) {
      const raw = parsed["data"];
      const rawData = typeof raw === "string" ? raw : raw === undefined ? "" : JSON.stringify(raw);
      let data: unknown = rawData;
      try {
        data = JSON.parse(rawData);
      } catch {
        // an event whose data is not JSON keeps its text
      }
      const time = instantOf(text(parsed, "time"));
      const delivery: OutboxEventDelivery = {
        id: row.id,
        type,
        source: text(parsed, "source"),
        subject: text(parsed, "subject"),
        ...(time !== undefined ? { time } : {}),
        correlationId: text(parsed, "correlationId"),
        causationId: text(parsed, "causationId"),
        clientCode: text(parsed, "clientCode"),
        messageGroup: text(parsed, "messageGroup") || (row.message_group ?? ""),
        contextData: contextData(parsed),
        data,
        rawData,
      };
      for (const h of matched) await h.handler(ctx, delivery, signal);
    }
    return this.#markAck(row);
  }

  async #audit(
    row: ClaimedRow,
    parsed: Readonly<Record<string, unknown>>,
    ctx: Context,
    signal: AbortSignal,
  ): Promise<void> {
    const performedAt = instantOf(text(parsed, "performedAt"));
    const delivery: OutboxAuditDelivery = {
      id: row.id,
      entityType: text(parsed, "entityType"),
      entityId: text(parsed, "entityId"),
      operation: text(parsed, "operation"),
      operationData: text(parsed, "operationData"),
      principalId: text(parsed, "principalId"),
      clientCode: text(parsed, "clientCode"),
      ...(performedAt !== undefined ? { performedAt } : {}),
      rawPayload: parsed,
    };
    for (const h of this.#auditHandlers) await h(ctx, delivery, signal);
    return this.#markAck(row);
  }

  async #mail(row: ClaimedRow, signal: AbortSignal, span: ActiveSpan | undefined): Promise<void> {
    const handler = this.#mailHandler;
    if (handler === undefined) return this.#markDeferred(row, 0, "no mail handler registered");
    try {
      const sent = await handler(row.payload, signal);
      if (sent.ok) return await this.#markAck(row);
      return await this.#failed(row, span, sent.error);
    } catch (thrown: unknown) {
      return this.#failed(row, span, thrown);
    }
  }
}
