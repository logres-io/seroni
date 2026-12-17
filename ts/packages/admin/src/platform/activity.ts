import type { ApplicationCode, Logger, Permission, Result, ServiceError } from "@seroni/core";
import { err, ok, parseRfc3339, serviceError } from "@seroni/core";
import { Arr, Bool, Dflt, Int, Int32, Opt, Rec, Str, bind, operation } from "@seroni/openapi";
import type { Static } from "@seroni/schema";
import { adminPermission, adminSection } from "../section.ts";
import { clampLimit, pageOfSchema } from "../wire.ts";
import type { AnswerReader } from "./answer.ts";
import {
  INVALID_CURSOR,
  PLATFORM_ERRORS,
  callPlatform,
  checkApplication,
  cursorOf,
  opt,
  pathId,
  type AdminPlatformPort,
  type PlatformAdmin,
} from "./call.ts";

/** The longest event payload shown, in UTF-16 code units. */
const DATA_LIMIT = 20_000;
/** The longest subscriber response shown, in UTF-16 code units. */
const BODY_LIMIT = 4_000;
const STATUS_RE = /^[A-Z_]{1,40}$/;

const Event = Rec("AdminEvent", {
  id: Str(),
  type: Str(),
  source: Str(),
  subject: Opt(Str()),
  time: Str(),
  messageGroup: Opt(Str()),
  correlationId: Opt(Str()),
  clientId: Opt(Str()),
});
const Job = Rec("AdminDispatchJob", {
  id: Str(),
  eventId: Opt(Str()),
  subscriptionId: Opt(Str()),
  clientId: Opt(Str()),
  code: Str(),
  status: Str(),
  kind: Str(),
  targetUrl: Str(),
  mode: Str(),
  messageGroup: Opt(Str()),
  descriptor: Opt(Str()),
  createdAt: Str(),
  lastAttemptAt: Opt(Str()),
  completedAt: Opt(Str()),
  attemptCount: Int32(),
});
const EventDetail = Rec("AdminEventDetail", {
  event: Event,
  data: Opt(Str()),
  dataTruncated: Bool(),
  context: Arr(Rec("AdminContextEntry", { key: Str(), value: Str() })),
  causationId: Opt(Str()),
  dispatchJobs: Arr(Job),
});
const Attempt = Rec("AdminAttempt", {
  attemptNumber: Int32(),
  attemptedAt: Str(),
  completedAt: Opt(Str()),
  durationMillis: Opt(Int()),
  responseCode: Opt(Int32()),
  responseBody: Opt(Str()),
  responseBodyTruncated: Bool(),
  success: Bool(),
  errorMessage: Opt(Str()),
  errorType: Opt(Str()),
});
const JobDetail = Rec("AdminDispatchJobDetail", {
  job: Job,
  protocol: Opt(Str()),
  timeoutSeconds: Opt(Int32()),
  maxRetries: Opt(Int32()),
  retryStrategy: Opt(Str()),
  lastError: Opt(Str()),
  attempts: Arr(Attempt),
});

/** Opens the activity section. */
export function activityView(application: ApplicationCode): Permission {
  return adminPermission(application, "activity", "view");
}

const readEvent = (a: AnswerReader) => ({
  id: a.str("id"),
  type: a.str("type"),
  source: a.str("source"),
  subject: a.str("subject"),
  time: a.str("time"),
  messageGroup: a.str("messageGroup"),
  correlationId: a.str("correlationId"),
  clientId: a.str("clientId"),
});
const readJob = (a: AnswerReader) => ({
  id: a.str("id"),
  eventId: a.str("eventId"),
  subscriptionId: a.str("subscriptionId"),
  clientId: a.str("clientId"),
  code: a.str("code"),
  status: a.str("status"),
  kind: a.str("kind"),
  targetUrl: a.str("targetUrl"),
  mode: a.str("mode"),
  messageGroup: a.str("messageGroup"),
  descriptor: a.str("descriptor"),
  createdAt: a.str("createdAt"),
  lastAttemptAt: a.str("lastAttemptAt"),
  completedAt: a.str("completedAt"),
  attemptCount: a.int("attemptCount"),
  protocol: a.str("protocol"),
  retryStrategy: a.str("retryStrategy"),
  lastError: a.str("lastError"),
  timeoutSeconds: a.optInt("timeoutSeconds"),
  maxRetries: a.optInt("maxRetries"),
});
const readAttempt = (a: AnswerReader) => ({
  attemptNumber: a.int("attemptNumber"),
  attemptedAt: a.str("attemptedAt"),
  completedAt: a.str("completedAt"),
  durationMillis: a.optInt("durationMillis"),
  responseCode: a.optInt("responseCode"),
  responseBody: a.str("responseBody"),
  success: a.bool("success"),
  errorMessage: a.str("errorMessage"),
  errorType: a.str("errorType"),
});

function eventOf(e: ReturnType<typeof readEvent>): Static<typeof Event> {
  return {
    id: e.id,
    type: e.type,
    source: e.source,
    ...opt("subject", e.subject),
    time: e.time,
    ...opt("messageGroup", e.messageGroup),
    ...opt("correlationId", e.correlationId),
    ...opt("clientId", e.clientId),
  };
}

function jobOf(j: ReturnType<typeof readJob>): Static<typeof Job> {
  return {
    id: j.id,
    ...opt("eventId", j.eventId),
    ...opt("subscriptionId", j.subscriptionId),
    ...opt("clientId", j.clientId),
    code: j.code,
    status: j.status,
    kind: j.kind,
    targetUrl: withoutSecrets(j.targetUrl),
    mode: j.mode,
    ...opt("messageGroup", j.messageGroup),
    ...opt("descriptor", j.descriptor),
    createdAt: j.createdAt,
    ...opt("lastAttemptAt", j.lastAttemptAt),
    ...opt("completedAt", j.completedAt),
    attemptCount: j.attemptCount,
  };
}

/** A target URL without user info, query or fragment: they often carry the subscriber's credential. */
function withoutSecrets(target: string): string {
  const bare = target.replace(/[?#].*$/s, "");
  return bare.replace(/^([^/]*:\/\/)[^/]*@/, "$1");
}

/** At most `limit` UTF-16 code units of a text, never half of a surrogate pair. */
function cut(text: string, limit: number): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  const last = text.charCodeAt(limit - 1);
  return { text: text.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit), truncated: true };
}

/** A `since` or `until` as given; blank is none. Seconds may be left out. */
function timeOf(raw: string | undefined): Result<string, ServiceError> {
  if (raw === undefined || raw.trim() === "") return ok("");
  const full = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/.test(raw)
    ? `${raw.slice(0, 16)}:00${raw.slice(16)}`
    : raw;
  return raw === raw.trim() && parseRfc3339(full).ok
    ? ok(raw)
    : err(
        serviceError(
          400,
          "INVALID_TIMESTAMP",
          "since and until are RFC 3339 times, such as 2026-10-16T08:00:00Z",
        ),
      );
}

const INVALID_TIMESTAMP = {
  status: 400,
  code: "INVALID_TIMESTAMP",
  message: "since and until are RFC 3339 times",
} as const;

/**
 * The `activity` section (admin contract section 12.2): the application's own events and the dispatch
 * jobs that deliver them, read-only. A record of another application is dropped from a list and is a
 * 404 by id, whatever the platform sends.
 */
export function activityAdmin(application: ApplicationCode): PlatformAdmin {
  const auth = { context: true, permission: activityView(application) } as const;
  const tags = ["admin"];
  const params = { id: Str() };
  const range = { since: Opt(Str()), until: Opt(Str()), limit: Dflt(Int32(), 50), after: Opt(Str()) };

  const listEvents = operation({
    id: "listAdminEvents",
    method: "GET",
    path: "/api/admin/events",
    summary: "The application's own events, newest first",
    tags,
    auth,
    query: {
      type: Opt(Str()),
      subject: Opt(Str()),
      correlationId: Opt(Str()),
      clientId: Opt(Str()),
      ...range,
    },
    response: pageOfSchema(Event),
    errors: [INVALID_CURSOR, INVALID_TIMESTAMP, ...PLATFORM_ERRORS],
  });
  const getEvent = operation({
    id: "getAdminEvent",
    method: "GET",
    path: "/api/admin/events/{id}",
    summary: "One event with its payload and the dispatch jobs that deliver it",
    tags,
    auth,
    params,
    response: EventDetail,
    errors: [
      { status: 404, code: "EVENT_NOT_FOUND", message: "there is no such event of this application" },
      ...PLATFORM_ERRORS,
    ],
  });
  const listJobs = operation({
    id: "listAdminDispatchJobs",
    method: "GET",
    path: "/api/admin/dispatch-jobs",
    summary: "The dispatch jobs of the application's own events, newest first",
    tags,
    auth,
    query: {
      status: Opt(Str()),
      code: Opt(Str()),
      clientId: Opt(Str()),
      messageGroup: Opt(Str()),
      ...range,
    },
    response: pageOfSchema(Job),
    errors: [
      INVALID_CURSOR,
      INVALID_TIMESTAMP,
      { status: 400, code: "INVALID_STATUS", message: "the status is an upper-case word" },
      ...PLATFORM_ERRORS,
    ],
  });
  const getJob = operation({
    id: "getAdminDispatchJob",
    method: "GET",
    path: "/api/admin/dispatch-jobs/{id}",
    summary: "One dispatch job with its delivery attempts",
    tags,
    auth,
    params,
    response: JobDetail,
    errors: [
      { status: 404, code: "DISPATCH_JOB_NOT_FOUND", message: "there is no such dispatch job of this application" },
      ...PLATFORM_ERRORS,
    ],
  });

  const own = `${application}:`;
  const ownsEvent = (e: { readonly type: string }): boolean => e.type.startsWith(own);
  const ownsJob = (j: { readonly code: string }): boolean => j.code.split(":", 1)[0] === application;

  return {
    section: adminSection({
      id: "activity",
      title: "Activity",
      path: "/admin/activity",
      permission: auth.permission,
      icon: "i-lucide-activity",
      description: "This application's events and the dispatch jobs that deliver them.",
      operations: [listEvents, getEvent, listJobs, getJob],
    }),
    bind(platform: AdminPlatformPort, logger: Logger) {
      const same = checkApplication(application, platform);
      if (!same.ok) return same;
      const opts = { logger, module: "admin" };
      const noEvent = serviceError(404, "EVENT_NOT_FOUND", "there is no such event");
      const noJob = serviceError(404, "DISPATCH_JOB_NOT_FOUND", "there is no such dispatch job");
      /** One row more than the page says whether another page follows. */
      const pageOfRows = <R, V>(
        rows: readonly R[],
        owns: (r: R) => boolean,
        view: (r: R) => V,
        offset: number,
        limit: number,
      ): { readonly items: readonly V[]; readonly nextCursor?: string } => ({
        items: rows.slice(0, limit).filter(owns).map(view),
        ...(rows.length > limit ? { nextCursor: String(offset + limit) } : {}),
      });
      return ok([
        bind(
          listEvents,
          async ({ query }) => {
            const limit = clampLimit(query.limit);
            const offset = cursorOf(query.after);
            if (!offset.ok) return offset;
            const since = timeOf(query.since);
            if (!since.ok) return since;
            const until = timeOf(query.until);
            if (!until.ok) return until;
            const type = query.type ?? "";
            if (type.trim() !== "" && !ownsEvent({ type })) return ok({ items: [] });
            const found = await callPlatform(platform, logger, {
              path: "/api/events",
              query: {
                applications: application,
                type,
                subject: query.subject,
                correlationId: query.correlationId,
                clientId: query.clientId,
                since: since.value,
                until: until.value,
                limit: String(limit + 1),
                offset: String(offset.value),
              },
              read: (a) => a.items(readEvent),
            });
            return found.ok ? ok(pageOfRows(found.value, ownsEvent, eventOf, offset.value, limit)) : found;
          },
          opts,
        ),
        bind(
          getEvent,
          async ({ params: p }) => {
            const id = pathId(p.id, noEvent);
            if (!id.ok) return id;
            const found = await callPlatform(platform, logger, {
              path: "/api/events/{id}",
              pathParams: { id: id.value },
              notFound: noEvent,
              read: (a) => ({
                event: readEvent(a),
                data: a.jsonText("data"),
                context: a.list("contextData", (c) => ({ key: c.str("key"), value: c.str("value") })),
                causationId: a.str("causationId"),
              }),
            });
            if (!found.ok) return found;
            if (!ownsEvent(found.value.event)) return err(noEvent);
            const jobs = await callPlatform(platform, logger, {
              path: "/api/dispatch-jobs/event/{id}",
              pathParams: { id: id.value },
              read: (a) => a.items(readJob),
            });
            if (!jobs.ok) return jobs;
            const data = cut(found.value.data, DATA_LIMIT);
            return ok({
              event: eventOf(found.value.event),
              ...(data.text === "" ? {} : { data: data.text }),
              dataTruncated: data.truncated,
              context: found.value.context,
              ...opt("causationId", found.value.causationId),
              dispatchJobs: jobs.value.filter(ownsJob).map(jobOf),
            });
          },
          opts,
        ),
        bind(
          listJobs,
          async ({ query }) => {
            const limit = clampLimit(query.limit);
            const offset = cursorOf(query.after);
            if (!offset.ok) return offset;
            const code = query.code ?? "";
            const status = query.status ?? "";
            if (status.trim() !== "" && !STATUS_RE.test(status)) {
              return err(
                serviceError(400, "INVALID_STATUS", "the status is an upper-case word, such as COMPLETED"),
              );
            }
            const since = timeOf(query.since);
            if (!since.ok) return since;
            const until = timeOf(query.until);
            if (!until.ok) return until;
            if (code.trim() !== "" && !code.startsWith(own)) return ok({ items: [] });
            const found = await callPlatform(platform, logger, {
              path: "/api/dispatch-jobs",
              query: {
                applications: application,
                statuses: status,
                code,
                clientId: query.clientId,
                messageGroup: query.messageGroup,
                since: since.value,
                until: until.value,
                limit: String(limit + 1),
                offset: String(offset.value),
              },
              read: (a) => a.items(readJob),
            });
            return found.ok ? ok(pageOfRows(found.value, ownsJob, jobOf, offset.value, limit)) : found;
          },
          opts,
        ),
        bind(
          getJob,
          async ({ params: p }) => {
            const id = pathId(p.id, noJob);
            if (!id.ok) return id;
            const found = await callPlatform(platform, logger, {
              path: "/api/dispatch-jobs/{id}",
              pathParams: { id: id.value },
              notFound: noJob,
              read: readJob,
            });
            if (!found.ok) return found;
            const job = found.value;
            // The attempts of another application's job are not even asked for.
            if (!ownsJob(job)) return err(noJob);
            const attempts = await callPlatform(platform, logger, {
              path: "/api/dispatch-jobs/{id}/attempts",
              pathParams: { id: id.value },
              notFound: noJob,
              read: (a) => a.items(readAttempt),
            });
            if (!attempts.ok) return attempts;
            return ok({
              job: jobOf(job),
              ...opt("protocol", job.protocol),
              ...(job.timeoutSeconds !== undefined ? { timeoutSeconds: job.timeoutSeconds } : {}),
              ...(job.maxRetries !== undefined ? { maxRetries: job.maxRetries } : {}),
              ...opt("retryStrategy", job.retryStrategy),
              ...opt("lastError", job.lastError),
              attempts: attempts.value.map((a) => {
                const body = cut(a.responseBody, BODY_LIMIT);
                return {
                  attemptNumber: a.attemptNumber,
                  attemptedAt: a.attemptedAt,
                  ...opt("completedAt", a.completedAt),
                  ...(a.durationMillis !== undefined ? { durationMillis: a.durationMillis } : {}),
                  ...(a.responseCode !== undefined ? { responseCode: a.responseCode } : {}),
                  ...(body.text === "" ? {} : { responseBody: body.text }),
                  responseBodyTruncated: body.truncated,
                  success: a.success,
                  ...opt("errorMessage", a.errorMessage),
                  ...opt("errorType", a.errorType),
                };
              }),
            });
          },
          opts,
        ),
      ]);
    },
  };
}
