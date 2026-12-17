import {
  ClientId,
  Ids,
  err,
  formatRfc3339,
  formatUtcMicros,
  ok,
  activeSpan,
  systemClock,
  type Clock,
  type Context,
  type Instant,
  type PreciseInstant,
  type Result,
} from "@seroni/core";
import type { DbError, Tx } from "@seroni/db";
import { OUTBOX_INSERT_SQL, OUTBOX_INSERT_WITH_HEADERS_SQL } from "./migrations.ts";
import {
  serializeJson,
  type AuditRow,
  type DispatchJob,
  type DomainEvent,
} from "./types.ts";

export interface OutboxSink {
  writeEvents(
    tx: Tx,
    ctx: Context,
    events: readonly DomainEvent[],
    now: PreciseInstant,
  ): Promise<Result<void, DbError>>;
  writeDispatchJobs(
    tx: Tx,
    ctx: Context,
    jobs: readonly DispatchJob[],
    now: PreciseInstant,
  ): Promise<Result<void, DbError>>;
  writeAudit(
    tx: Tx,
    ctx: Context,
    audit: AuditRow,
    now: PreciseInstant,
  ): Promise<Result<void, DbError>>;
}

function buildEventPayloadText(ctx: Context, event: DomainEvent): string {
  const dataJson = serializeJson(event.data, true);
  const obj: Record<string, unknown> = {
    specVersion: "1.0",
    type: event.type,
    source: event.meta.source,
    subject: event.meta.subject,
    data: dataJson,
    correlationId: ctx.correlation,
  };
  if (ctx.causation !== undefined) {
    obj["causationId"] = ctx.causation;
  }
  obj["deduplicationId"] = event.meta.id;
  obj["messageGroup"] = event.meta.messageGroup;
  if (!ClientId.isPlatform(ctx.client)) {
    obj["clientCode"] = ctx.client;
  }

  const contextData: { key: string; value: string }[] = [];
  if (ctx.principal !== undefined) {
    contextData.push({ key: "principalId", value: ctx.principal.id });
  }
  if (ctx.actor !== undefined) {
    contextData.push({ key: "operatorId", value: ctx.actor.id }, { key: "operatorType", value: ctx.actor.type });
  }
  if (ctx.execution !== undefined) {
    contextData.push({ key: "executionId", value: ctx.execution });
  }
  if (contextData.length > 0) {
    obj["contextData"] = contextData;
  }

  return serializeJson(obj, false);
}

function buildDispatchJobPayloadText(ctx: Context, job: DispatchJob, jobId: string): string {
  const obj: Record<string, unknown> = {
    id: jobId,
    kind: job.kind,
    code: job.code,
    source: job.source,
  };
  if (job.subject !== undefined) obj["subject"] = job.subject;
  obj["targetUrl"] = job.targetUrl;
  obj["payload"] = job.payload;
  obj["payloadContentType"] = job.payloadContentType;
  obj["dataOnly"] = job.dataOnly;
  if (job.externalId !== undefined) obj["externalId"] = job.externalId;
  if (job.eventId !== undefined) obj["eventId"] = job.eventId;
  obj["correlationId"] = ctx.correlation;
  if (job.platformClientId !== undefined) {
    obj["clientId"] = job.platformClientId;
  } else if (!ClientId.isPlatform(ctx.client)) {
    obj["clientCode"] = ctx.client;
  }
  if (job.subscriptionId !== undefined) obj["subscriptionId"] = job.subscriptionId;
  if (job.serviceAccountId !== undefined) obj["serviceAccountId"] = job.serviceAccountId;
  if (job.dispatchPoolId !== undefined) obj["dispatchPoolId"] = job.dispatchPoolId;
  if (job.messageGroup !== undefined) obj["messageGroup"] = job.messageGroup;
  if (job.mode !== undefined) obj["mode"] = job.mode;
  if (job.sequence !== undefined) obj["sequence"] = job.sequence;
  if (job.timeoutSeconds !== undefined) obj["timeoutSeconds"] = job.timeoutSeconds;
  if (job.maxRetries !== undefined) obj["maxRetries"] = job.maxRetries;
  if (job.metadata !== undefined && job.metadata.length > 0) obj["metadata"] = job.metadata;
  if (job.queue !== undefined) obj["queue"] = job.queue;
  if (job.descriptor !== undefined) obj["descriptor"] = job.descriptor;
  if (job.connectionId !== undefined) obj["connectionId"] = job.connectionId;
  if (job.idempotencyKey !== undefined) obj["idempotencyKey"] = job.idempotencyKey;
  if (job.scheduledFor !== undefined) obj["scheduledFor"] = formatRfc3339(job.scheduledFor);
  if (job.expiresAt !== undefined) obj["expiresAt"] = formatRfc3339(job.expiresAt);
  if (job.dispatchPoolCode !== undefined) obj["dispatchPoolCode"] = job.dispatchPoolCode;
  if (job.connectionCode !== undefined) obj["connectionCode"] = job.connectionCode;

  return serializeJson(obj, false);
}

function buildAuditPayloadText(ctx: Context, audit: AuditRow, now: PreciseInstant): string {
  const obj: Record<string, unknown> = {
    entityType: audit.entityType,
    entityId: audit.entityId,
    operation: audit.operation,
  };
  // the platform's audit row has no operator field: it rides in the operation data
  const operator = ctx.actor !== undefined ? { operatorId: ctx.actor.id, operatorType: ctx.actor.type } : undefined;
  if (audit.data !== undefined || operator !== undefined) {
    obj["operationData"] = serializeJson({ ...audit.data, ...operator }, false);
  }
  if (ctx.principal !== undefined) {
    obj["principalId"] = ctx.principal.id;
  }
  obj["performedAt"] = formatRfc3339(now);
  obj["source"] = audit.source;
  obj["correlationId"] = ctx.correlation;
  if (ctx.application !== undefined) {
    obj["applicationCode"] = ctx.application;
  }
  if (!ClientId.isPlatform(ctx.client)) {
    obj["clientCode"] = ctx.client;
  }
  return serializeJson(obj, false);
}

/**
 * The value of an outbox row's `headers` column, for a row of any type: the context of the span that
 * writes the row, with the instant it was written in the tracestate (tracing contract section 5).
 * `null` outside a trace. Never part of the payload. For the modules that write outbox rows of their
 * own.
 */
export function outboxTraceHeaders(now: Instant | PreciseInstant): string | null {
  const ms = typeof now === "number" ? now : Number(now.epochSeconds) * 1000;
  const carrier = activeSpan()?.carrier("row", ms);
  if (carrier === undefined) return null;
  return JSON.stringify({ traceparent: carrier.traceparent, tracestate: carrier.tracestate });
}

/**
 * Writes EVENT, DISPATCH_JOB, and AUDIT_LOG rows into `outbox_messages`
 * using the exact shared `conformance/sql/outbox/insert.sql` and producing
 * byte-for-byte identical payloads to Java/Go/Rust (`conformance/outbox/outbox.json`
 * and `conformance/outbox/outbox-timers.json`).
 */
export class OutboxWriter implements OutboxSink {
  readonly #ids: Ids;

  constructor(ids?: Ids, clock: Clock = systemClock()) {
    this.#ids = ids ?? new Ids(clock);
  }

  async #insertRow(
    tx: Tx,
    id: string,
    type: string,
    messageGroup: string | null,
    payloadText: string,
    now: PreciseInstant,
    clientId: string,
    headers: string | null = null,
  ): Promise<Result<void, DbError>> {
    const ts = formatUtcMicros(now);
    const payloadSize = Buffer.byteLength(payloadText, "utf8");
    const res = await tx.execute(headers === null ? OUTBOX_INSERT_SQL : OUTBOX_INSERT_WITH_HEADERS_SQL, [
      id,
      type,
      messageGroup,
      payloadText,
      0,
      ts,
      ts,
      clientId,
      payloadSize,
      headers,
    ]);
    if (!res.ok) return res;
    return ok(undefined);
  }

  async writeEvents(
    tx: Tx,
    ctx: Context,
    events: readonly DomainEvent[],
    now: PreciseInstant,
  ): Promise<Result<void, DbError>> {
    for (const event of events) {
      const payloadText = buildEventPayloadText(ctx, event);
      const res = await this.#insertRow(
        tx,
        event.meta.id,
        "EVENT",
        event.meta.messageGroup,
        payloadText,
        now,
        ctx.client,
        outboxTraceHeaders(now),
      );
      if (!res.ok) return res;
    }
    return ok(undefined);
  }

  async writeDispatchJobs(
    tx: Tx,
    ctx: Context,
    jobs: readonly DispatchJob[],
    now: PreciseInstant,
  ): Promise<Result<void, DbError>> {
    for (const job of jobs) {
      const id = job.id ?? this.#ids.generate();
      const payloadText = buildDispatchJobPayloadText(ctx, job, id);
      const res = await this.#insertRow(
        tx,
        id,
        "DISPATCH_JOB",
        job.messageGroup ?? null,
        payloadText,
        now,
        ctx.client,
        outboxTraceHeaders(now),
      );
      if (!res.ok) return res;
    }
    return ok(undefined);
  }

  async writeAudit(
    tx: Tx,
    ctx: Context,
    audit: AuditRow,
    now: PreciseInstant,
  ): Promise<Result<void, DbError>> {
    const id = this.#ids.generate();
    const payloadText = buildAuditPayloadText(ctx, audit, now);
    return this.#insertRow(tx, id, "AUDIT_LOG", null, payloadText, now, ctx.client, outboxTraceHeaders(now));
  }
}

export { err };
