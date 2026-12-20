import {
  Button,
  CodeBlock,
  CursorPager,
  DataTable,
  DetailField,
  DrawerContent,
  Field,
  FormSection,
  Input,
  LocalTime,
  PageHeader,
  TableToolbar,
  TD,
  TR,
  type BadgeVariant,
} from "@seroni/kit";
import { fragment, h, id, type Child, type Html } from "@seroni/views";
import {
  applyButton,
  badge,
  closeButton,
  drawerFrame,
  drawerSignalAttrs,
  emptyIf,
  failureAlert,
  instantOf,
  jsonText,
  recordLink,
  textFilter,
  toolbar,
} from "../components.ts";
import { DRAWER_BODY_ID, DRAWER_ID, DRAWER_SIGNAL, LIST_REGION_ID } from "../ids.ts";
import { ACTIVITY, sectionPath, type AdminFailure, type SectionPage, type Translate } from "../kernel.ts";
import { readList, recordHref, rowId, withSummary, type ListQuery } from "../lists.ts";
import { readPage, type PageOf } from "../wire.ts";
import {
  readDispatchJob,
  readDispatchJobDetail,
  readEvent,
  readEventDetail,
  type DispatchJobDetailView,
  type DispatchJobView,
  type EventDetailView,
  type EventView,
} from "../wire-activity.ts";

function jobVariant(status: string): BadgeVariant {
  switch (status) {
    case "COMPLETED":
      return "success";
    case "FAILED":
    case "ERROR":
      return "destructive";
    case "QUEUED":
    case "IN_PROGRESS":
      return "info";
    case "PENDING":
    case "CANCELLED":
      return "secondary";
    default:
      return "outline";
  }
}

const SINCE = /^(\d{4})-(\d{2})-(\d{2})T(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,]\d+)?)?(Z|[+-]\d{2}:\d{2})?$/;

/**
 * Reads the since filter, a datetime-local value read as UTC, as RFC 3339 (`""` when it is absent or not a time).
 * The layouts are Go's: minutes, seconds (a fraction allowed) and full RFC 3339, which needs seconds and a zone.
 */
export function sinceParam(value: string): string {
  const m = SINCE.exec(value);
  if (m === null) return "";
  const [, y, mo, d, hh, mi, ss, zone] = m;
  if (zone !== undefined && ss === undefined) return "";
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const hour = Number(hh);
  const minute = Number(mi);
  const second = ss === undefined ? 0 : Number(ss);
  if (hour > 23 || minute > 59 || second > 59) return "";
  const at = new Date(0);
  at.setUTCFullYear(year, month - 1, day);
  at.setUTCHours(hour, minute, second, 0);
  if (at.getUTCFullYear() !== year || at.getUTCMonth() !== month - 1 || at.getUTCDate() !== day) return "";
  let offset = 0;
  if (zone !== undefined && zone !== "Z") {
    const oh = Number(zone.slice(1, 3));
    const om = Number(zone.slice(4, 6));
    if (oh > 23 || om > 59) return "";
    offset = (oh * 60 + om) * 60_000 * (zone.startsWith("-") ? -1 : 1);
  }
  const utc = new Date(at.getTime() - offset);
  if (utc.getUTCFullYear() < 0 || utc.getUTCFullYear() > 9999) return "";
  return utc.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Whether a text is an upper-case word: `A-Z` and `_` only, and not empty. */
export function upperWord(s: string): boolean {
  return /^[A-Z_]+$/.test(s);
}

/** The two views of the activity page, as links. */
function activitySwitch(t: Translate, jobs: boolean): Html {
  const eventsHref = sectionPath(ACTIVITY);
  const jobsHref = `${sectionPath(ACTIVITY)}?view=jobs`;
  const current = { "aria-current": "page" };
  return h(
    "nav",
    { class: "flex gap-2", "aria-label": t("admin.activity.show"), id: id("admin-activity-switch") },
    Button({ variant: jobs ? "outline" : "primary", size: "sm", href: eventsHref, ...(jobs ? {} : { attrs: current }) }, t("admin.activity.events")),
    Button({ variant: jobs ? "primary" : "outline", size: "sm", href: jobsHref, ...(jobs ? { attrs: current } : {}) }, t("admin.activity.jobs")),
  );
}

function sinceFilter(t: Translate, q: ListQuery): Html {
  return Field(
    { label: t("admin.activity.since"), for: "admin-filter-since" },
    Input({ id: "admin-filter-since", name: "since", type: "datetime-local", value: q.get("since") }),
  );
}

function eventFilters(t: Translate, q: ListQuery): Html {
  return h(
    "div",
    { class: "flex flex-col gap-3" },
    textFilter("type", t("admin.activity.type"), q.get("type"), t("admin.activity.type.placeholder")),
    textFilter("correlationId", t("admin.activity.correlation"), q.get("correlationId"), ""),
    sinceFilter(t, q),
    applyButton(t),
  );
}

function jobFilters(t: Translate, q: ListQuery): Html {
  return h(
    "div",
    { class: "flex flex-col gap-3" },
    textFilter("status", t("admin.activity.state"), q.get("status"), "FAILED"),
    textFilter("code", t("admin.activity.code"), q.get("code"), t("admin.activity.type.placeholder")),
    sinceFilter(t, q),
    applyButton(t),
  );
}

function activityHeader(t: Translate, jobs: boolean): Html {
  return PageHeader({ title: t("admin.section.activity.title"), subtitle: t("admin.activity.subtitle"), actions: activitySwitch(t, jobs) });
}

function at(text: string): Child {
  const instant = instantOf(text);
  return LocalTime(instant === undefined ? {} : { at: instant });
}

function eventsContent(t: Translate, q: ListQuery, page: PageOf<EventView>, f: AdminFailure | undefined): Html {
  return h(
    "div",
    drawerSignalAttrs(),
    activityHeader(t, false),
    h(
      "div",
      { id: id(LIST_REGION_ID), class: "flex flex-col gap-4" },
      TableToolbar(toolbar(q, "", eventFilters(t, q))),
      f !== undefined
        ? failureAlert(t, f)
        : fragment(
            DataTable(
              {
                id: "admin-events",
                bodyId: "admin-rows",
                columns: [
                  { label: t("admin.activity.type") },
                  { label: t("admin.activity.subject") },
                  { label: t("admin.activity.client") },
                  { label: t("admin.activity.time") },
                ],
                empty: emptyIf(page.items.length === 0, t("admin.activity.no_events")),
              },
              ...page.items.map((e) =>
                TR(
                  { id: `row-${rowId(e.id)}` },
                  TD({ class: "fc-code" }, recordLink(recordHref(`${q.path}/events`, e.id), e.id, e.type)),
                  TD({}, e.subject),
                  TD({}, e.clientId),
                  TD({}, at(e.time)),
                ),
              ),
            ),
            CursorPager(withSummary(t, q.pager(page.nextCursor), page.items.length)),
          ),
    ),
    drawerFrame(t, t("admin.activity.event")),
  );
}

function jobsContent(t: Translate, q: ListQuery, page: PageOf<DispatchJobView>, f: AdminFailure | undefined): Html {
  return h(
    "div",
    drawerSignalAttrs(),
    activityHeader(t, true),
    h(
      "div",
      { id: id(LIST_REGION_ID), class: "flex flex-col gap-4" },
      TableToolbar(toolbar(q, "", jobFilters(t, q), { name: "view", value: "jobs" })),
      f !== undefined
        ? failureAlert(t, f)
        : fragment(
            DataTable(
              {
                id: "admin-jobs",
                bodyId: "admin-rows",
                columns: [
                  { label: t("admin.activity.code") },
                  { label: t("admin.activity.state") },
                  { label: t("admin.activity.kind") },
                  { label: t("admin.activity.attempts"), class: "text-right" },
                  { label: t("admin.activity.created") },
                ],
                empty: emptyIf(page.items.length === 0, t("admin.activity.no_jobs")),
              },
              ...page.items.map((j) =>
                TR(
                  { id: `row-${rowId(j.id)}` },
                  TD({ class: "fc-code" }, recordLink(recordHref(`${q.path}/jobs`, j.id), j.id, j.code)),
                  TD({}, badge(jobVariant(j.status), j.status)),
                  TD({}, j.kind),
                  TD({ class: "text-right tabular-nums" }, String(j.attemptCount)),
                  TD({}, at(j.createdAt)),
                ),
              ),
            ),
            CursorPager(withSummary(t, q.pager(page.nextCursor), page.items.length)),
          ),
    ),
    drawerFrame(t, t("admin.activity.job")),
  );
}

function eventBody(t: Translate, d: EventDetailView): Html {
  return fragment(
    FormSection(
      { title: t("admin.details") },
      h(
        "div",
        { class: "fc-detail-grid" },
        DetailField({ label: t("admin.activity.source"), value: d.event.source }),
        DetailField({ label: t("admin.activity.subject"), value: d.event.subject }),
        DetailField({ label: t("admin.activity.time") }, at(d.event.time)),
        DetailField({ label: t("admin.activity.client"), value: d.event.clientId }),
        DetailField({ label: t("admin.activity.message_group"), value: d.event.messageGroup }),
        DetailField({ label: t("admin.activity.correlation"), value: d.event.correlationId }),
        DetailField({ label: t("admin.activity.causation"), value: d.causationId }),
      ),
    ),
    d.context.length > 0
      ? FormSection(
          { title: t("admin.activity.context") },
          h("div", { class: "fc-detail-grid" }, ...d.context.map((c) => DetailField({ label: c.key, value: c.value }))),
        )
      : null,
    FormSection(
      { title: t("admin.activity.payload") },
      d.data === undefined
        ? h("p", { class: "fc-muted text-sm" }, t("admin.activity.no_payload"))
        : fragment(
            d.dataTruncated ? h("p", { class: "fc-muted text-sm", id: id("admin-payload-cut") }, t("admin.activity.payload_cut")) : null,
            jsonText(d.data, t("admin.activity.payload")),
          ),
    ),
    FormSection(
      { title: t("admin.activity.jobs") },
      d.dispatchJobs.length === 0
        ? h("p", { class: "fc-muted text-sm" }, t("admin.activity.no_jobs"))
        : h(
            "ul",
            { class: "flex flex-col gap-1", id: id("admin-event-jobs") },
            ...d.dispatchJobs.map((j) =>
              h(
                "li",
                { class: "flex items-center gap-2" },
                recordLink(recordHref(`${sectionPath(ACTIVITY)}/jobs`, j.id), j.id, j.code),
                badge(jobVariant(j.status), j.status),
              ),
            ),
          ),
    ),
  );
}

function eventDrawer(t: Translate, d: EventDetailView): Html {
  return DrawerContent(
    {
      id: DRAWER_ID,
      signal: DRAWER_SIGNAL,
      label: t("admin.activity.event"),
      title: d.event.type,
      subtitle: d.event.id,
      bodyId: DRAWER_BODY_ID,
      footer: closeButton(t),
      size: "wide",
    },
    eventBody(t, d),
  );
}

function eventRecord(t: Translate, d: EventDetailView): Html {
  return fragment(PageHeader({ title: d.event.type, subtitle: d.event.id }), eventBody(t, d));
}

function attemptBlock(t: Translate, a: DispatchJobDetailView["attempts"][number]): Html {
  return h(
    "div",
    { class: "flex flex-col gap-1", "data-attempt": String(a.attemptNumber) },
    h(
      "div",
      { class: "flex flex-wrap items-center gap-2 text-sm" },
      h("span", { class: "font-medium" }, t("admin.activity.attempt", { number: a.attemptNumber })),
      a.success ? badge("success", t("admin.activity.succeeded")) : badge("destructive", t("admin.activity.failed")),
      a.responseCode !== undefined ? h("span", { class: "tabular-nums" }, String(a.responseCode)) : null,
      a.durationMillis !== undefined ? h("span", { class: "fc-muted tabular-nums" }, `${a.durationMillis} ms`) : null,
      at(a.attemptedAt),
    ),
    a.errorMessage !== "" ? h("p", { class: "text-sm text-destructive" }, `${a.errorType} ${a.errorMessage}`) : null,
    a.responseBody !== undefined
      ? fragment(
          a.responseBodyTruncated ? h("p", { class: "fc-muted text-sm" }, t("admin.activity.response_cut")) : null,
          CodeBlock({ label: t("admin.activity.response") }, a.responseBody),
        )
      : null,
  );
}

function optNumber(n: number | undefined): string {
  return n === undefined ? "" : String(n);
}

function jobBody(t: Translate, d: DispatchJobDetailView): Html {
  return fragment(
    FormSection(
      { title: t("admin.details") },
      h(
        "div",
        { class: "fc-detail-grid" },
        DetailField({ label: t("admin.activity.kind"), value: d.job.kind }),
        DetailField({ label: t("admin.activity.mode"), value: d.job.mode }),
        DetailField({ label: t("admin.activity.client"), value: d.job.clientId }),
        DetailField({ label: t("admin.activity.message_group"), value: d.job.messageGroup }),
        DetailField({ label: t("admin.activity.created") }, at(d.job.createdAt)),
        DetailField({ label: t("admin.activity.completed") }, at(d.job.completedAt)),
        d.job.eventId !== ""
          ? DetailField(
              { label: t("admin.activity.event") },
              recordLink(recordHref(`${sectionPath(ACTIVITY)}/events`, d.job.eventId), d.job.eventId, d.job.eventId),
            )
          : null,
      ),
    ),
    FormSection(
      { title: t("admin.activity.target"), description: t("admin.activity.target.description") },
      h("p", { class: "fc-mono", id: id("admin-job-target") }, d.job.targetUrl),
    ),
    FormSection(
      { title: t("admin.activity.retries") },
      h(
        "div",
        { class: "fc-detail-grid" },
        DetailField({ label: t("admin.activity.protocol"), value: d.protocol }),
        DetailField({ label: t("admin.activity.timeout"), value: optNumber(d.timeoutSeconds) }),
        DetailField({ label: t("admin.activity.max_retries"), value: optNumber(d.maxRetries) }),
        DetailField({ label: t("admin.activity.strategy"), value: d.retryStrategy }),
        DetailField({ label: t("admin.activity.last_error"), value: d.lastError, span: true }),
      ),
    ),
    FormSection(
      { title: t("admin.activity.attempts") },
      d.attempts.length === 0 ? h("p", { class: "fc-muted text-sm" }, t("admin.activity.no_attempts")) : null,
      ...d.attempts.map((a) => attemptBlock(t, a)),
    ),
  );
}

function jobDrawer(t: Translate, d: DispatchJobDetailView): Html {
  return DrawerContent(
    {
      id: DRAWER_ID,
      signal: DRAWER_SIGNAL,
      label: t("admin.activity.job"),
      title: d.job.code,
      subtitle: d.job.id,
      bodyId: DRAWER_BODY_ID,
      extras: badge(jobVariant(d.job.status), d.job.status),
      footer: closeButton(t),
      size: "wide",
    },
    jobBody(t, d),
  );
}

function jobRecord(t: Translate, d: DispatchJobDetailView): Html {
  return fragment(
    PageHeader({ title: d.job.code, subtitle: d.job.id, actions: badge(jobVariant(d.job.status), d.job.status) }),
    jobBody(t, d),
  );
}

/** The `activity` section's page: events and dispatch jobs (the `view=jobs` switch), and a record of either. */
export const activityPage: SectionPage = {
  id: ACTIVITY,
  required: ["listAdminEvents", "getAdminEvent", "listAdminDispatchJobs", "getAdminDispatchJob"],
  routes: [
    {
      method: "GET",
      path: "/admin/activity",
      handler: async (k, v) => {
        const jobs = new URL(v.req.url).searchParams.get("view") === "jobs";
        const q = jobs ? readList(v.req, v.section.path, "view", "status", "code", "since") : readList(v.req, v.section.path, "type", "correlationId", "since");
        const query = k.operationQuery(q, "status", "code", "type", "correlationId");
        const since = q.get("since");
        if (since !== "") {
          const rfc = sinceParam(since);
          if (rfc !== "") query["since"] = rfc;
          else q.filters.delete("since");
        }
        const status = q.get("status");
        if (status !== "" && !upperWord(status)) {
          q.filters.delete("status");
          delete query["status"];
        }
        const title = v.t("admin.section.activity.title");
        if (jobs) {
          const d = await k.call(v, "listAdminDispatchJobs", readPage(readDispatchJob), { query });
          return k.list(v, title, jobsContent(v.t, q, d.value, d.failure));
        }
        const d = await k.call(v, "listAdminEvents", readPage(readEvent), { query });
        return k.list(v, title, eventsContent(v.t, q, d.value, d.failure));
      },
    },
    {
      method: "GET",
      path: "/admin/activity/events/{id}",
      param: "id",
      handler: async (k, v, params) => {
        const d = await k.call(v, "getAdminEvent", readEventDetail, { path: { id: params.value } });
        const title = d.failure === undefined ? d.value.event.type : v.t("admin.activity.event");
        return k.record(v, params.value, title, d.failure, eventDrawer(v.t, d.value), eventRecord(v.t, d.value));
      },
    },
    {
      method: "GET",
      path: "/admin/activity/jobs/{id}",
      param: "id",
      handler: async (k, v, params) => {
        const d = await k.call(v, "getAdminDispatchJob", readDispatchJobDetail, { path: { id: params.value } });
        const title = d.failure === undefined ? d.value.job.code : v.t("admin.activity.job");
        return k.record(v, params.value, title, d.failure, jobDrawer(v.t, d.value), jobRecord(v.t, d.value));
      },
    },
  ],
};
