/** The wire of the activity section's four operations (admin contract section 12.2), as the pages decode it. */
import type { Reader } from "./wire.ts";

export interface EventView {
  readonly id: string;
  readonly type: string;
  readonly source: string;
  readonly subject: string;
  readonly time: string;
  readonly messageGroup: string;
  readonly correlationId: string;
  readonly clientId: string;
}

export function readEvent(r: Reader): EventView {
  return {
    id: r.str("id"),
    type: r.str("type"),
    source: r.str("source"),
    subject: r.str("subject"),
    time: r.str("time"),
    messageGroup: r.str("messageGroup"),
    correlationId: r.str("correlationId"),
    clientId: r.str("clientId"),
  };
}

export interface DispatchJobView {
  readonly id: string;
  readonly eventId: string;
  readonly subscriptionId: string;
  readonly clientId: string;
  readonly code: string;
  readonly status: string;
  readonly kind: string;
  readonly targetUrl: string;
  readonly mode: string;
  readonly messageGroup: string;
  readonly descriptor: string;
  readonly createdAt: string;
  readonly lastAttemptAt: string;
  readonly completedAt: string;
  readonly attemptCount: number;
}

export function readDispatchJob(r: Reader): DispatchJobView {
  return {
    id: r.str("id"),
    eventId: r.str("eventId"),
    subscriptionId: r.str("subscriptionId"),
    clientId: r.str("clientId"),
    code: r.str("code"),
    status: r.str("status"),
    kind: r.str("kind"),
    targetUrl: r.str("targetUrl"),
    mode: r.str("mode"),
    messageGroup: r.str("messageGroup"),
    descriptor: r.str("descriptor"),
    createdAt: r.str("createdAt"),
    lastAttemptAt: r.str("lastAttemptAt"),
    completedAt: r.str("completedAt"),
    attemptCount: r.int("attemptCount"),
  };
}

export interface EventDetailView {
  readonly event: EventView;
  /** The payload as JSON text; absent when the event has none. */
  readonly data: string | undefined;
  readonly dataTruncated: boolean;
  readonly context: readonly { readonly key: string; readonly value: string }[];
  readonly causationId: string;
  readonly dispatchJobs: readonly DispatchJobView[];
}

export function readEventDetail(r: Reader): EventDetailView {
  return {
    event: r.object("event", readEvent),
    data: r.optStr("data"),
    dataTruncated: r.bool("dataTruncated"),
    context: r.objects("context", (c) => ({ key: c.str("key"), value: c.str("value") })),
    causationId: r.str("causationId"),
    dispatchJobs: r.objects("dispatchJobs", readDispatchJob),
  };
}

export interface AttemptView {
  readonly attemptNumber: number;
  readonly attemptedAt: string;
  readonly completedAt: string;
  readonly durationMillis: number | undefined;
  readonly responseCode: number | undefined;
  readonly responseBody: string | undefined;
  readonly responseBodyTruncated: boolean;
  readonly success: boolean;
  readonly errorMessage: string;
  readonly errorType: string;
}

export function readAttempt(r: Reader): AttemptView {
  return {
    attemptNumber: r.int("attemptNumber"),
    attemptedAt: r.str("attemptedAt"),
    completedAt: r.str("completedAt"),
    durationMillis: r.optInt("durationMillis"),
    responseCode: r.optInt("responseCode"),
    responseBody: r.optStr("responseBody"),
    responseBodyTruncated: r.bool("responseBodyTruncated"),
    success: r.bool("success"),
    errorMessage: r.str("errorMessage"),
    errorType: r.str("errorType"),
  };
}

export interface DispatchJobDetailView {
  readonly job: DispatchJobView;
  readonly protocol: string;
  readonly timeoutSeconds: number | undefined;
  readonly maxRetries: number | undefined;
  readonly retryStrategy: string;
  readonly lastError: string;
  readonly attempts: readonly AttemptView[];
}

export function readDispatchJobDetail(r: Reader): DispatchJobDetailView {
  return {
    job: r.object("job", readDispatchJob),
    protocol: r.str("protocol"),
    timeoutSeconds: r.optInt("timeoutSeconds"),
    maxRetries: r.optInt("maxRetries"),
    retryStrategy: r.str("retryStrategy"),
    lastError: r.str("lastError"),
    attempts: r.objects("attempts", readAttempt),
  };
}
