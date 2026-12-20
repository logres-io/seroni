import { CursorPager, DataTable, DetailField, DrawerContent, FilterSelect, FormSection, PageHeader, TableToolbar, TD, TR, type BadgeVariant } from "@seroni/kit";
import { fragment, h, id, type Html } from "@seroni/views";
import { badge, closeButton, drawerFrame, drawerSignalAttrs, emptyIf, failureAlert, jsonText, recordLink, toolbar } from "../components.ts";
import { DRAWER_BODY_ID, DRAWER_ID, DRAWER_SIGNAL, LIST_REGION_ID } from "../ids.ts";
import { EVENT_TYPES, type AdminFailure, type SectionPage, type Translate } from "../kernel.ts";
import { readList, recordHref, rowId, withSummary, type ListQuery } from "../lists.ts";
import { readEventType, readEventTypeDetail, readPage, type EventTypeDetailView, type EventTypeView, type PageOf } from "../wire.ts";

function eventTypeVariant(status: string): BadgeVariant {
  return status === "CURRENT" ? "success" : "secondary";
}

function eventTypeFilters(t: Translate, q: ListQuery): Html {
  return FilterSelect({
    name: "status",
    label: t("admin.event_types.status"),
    placeholder: t("admin.event_types.any_status"),
    selected: q.get("status"),
    autoSubmit: true,
    options: [
      { value: "CURRENT", label: "CURRENT" },
      { value: "ARCHIVED", label: "ARCHIVED" },
    ],
  });
}

function eventTypesContent(t: Translate, q: ListQuery, page: PageOf<EventTypeView>, f: AdminFailure | undefined): Html {
  return h(
    "div",
    drawerSignalAttrs(),
    PageHeader({ title: t("admin.section.event-types.title"), subtitle: t("admin.event_types.subtitle") }),
    h(
      "div",
      { id: id(LIST_REGION_ID), class: "flex flex-col gap-4" },
      TableToolbar(toolbar(q, t("admin.event_types.search"), eventTypeFilters(t, q))),
      f !== undefined
        ? failureAlert(t, f)
        : fragment(
            DataTable(
              {
                id: "admin-event-types",
                bodyId: "admin-rows",
                columns: [
                  { label: t("admin.event_types.code") },
                  { label: t("admin.event_types.name") },
                  { label: t("admin.event_types.status") },
                  { label: t("admin.event_types.versions"), class: "text-right" },
                ],
                empty: emptyIf(page.items.length === 0, t("admin.event_types.empty")),
              },
              ...page.items.map((e) =>
                TR(
                  { id: `row-${rowId(e.id)}` },
                  TD({ class: "fc-code" }, recordLink(recordHref(q.path, e.id), e.id, e.code)),
                  TD({}, e.name),
                  TD({}, badge(eventTypeVariant(e.status), e.status)),
                  TD({ class: "text-right tabular-nums" }, String(e.versionCount)),
                ),
              ),
            ),
            CursorPager(withSummary(t, q.pager(page.nextCursor), page.items.length)),
          ),
    ),
    drawerFrame(t, t("admin.event_types.drawer")),
  );
}

function eventTypeBody(t: Translate, d: EventTypeDetailView): Html {
  return fragment(
    FormSection(
      { title: t("admin.details") },
      h(
        "div",
        { class: "fc-detail-grid" },
        DetailField({ label: t("admin.event_types.subdomain"), value: d.eventType.subdomain }),
        DetailField({ label: t("admin.event_types.aggregate"), value: d.eventType.aggregate }),
        DetailField({ label: t("admin.event_types.event"), value: d.eventType.event }),
        DetailField({ label: t("admin.event_types.description"), value: d.eventType.description, span: true }),
      ),
    ),
    FormSection(
      { title: t("admin.event_types.versions") },
      d.versions.length === 0 ? h("p", { class: "fc-muted text-sm" }, t("admin.event_types.no_versions")) : null,
      ...d.versions.map((sv) =>
        h(
          "div",
          { class: "flex flex-col gap-2", "data-version": sv.version },
          h("div", { class: "flex items-center gap-2" }, h("span", { class: "fc-code" }, sv.version), badge("outline", sv.status)),
          sv.schema !== undefined ? jsonText(sv.schema, t("admin.event_types.schema")) : null,
        ),
      ),
    ),
  );
}

function eventTypeDrawer(t: Translate, d: EventTypeDetailView): Html {
  return DrawerContent(
    {
      id: DRAWER_ID,
      signal: DRAWER_SIGNAL,
      label: t("admin.event_types.drawer"),
      title: d.eventType.code,
      subtitle: d.eventType.name,
      bodyId: DRAWER_BODY_ID,
      extras: badge(eventTypeVariant(d.eventType.status), d.eventType.status),
      footer: closeButton(t),
    },
    eventTypeBody(t, d),
  );
}

function eventTypeRecord(t: Translate, d: EventTypeDetailView): Html {
  return fragment(
    PageHeader({ title: d.eventType.code, subtitle: d.eventType.name, actions: badge(eventTypeVariant(d.eventType.status), d.eventType.status) }),
    eventTypeBody(t, d),
  );
}

/** The `event-types` section's page: the list and, for a record, a drawer or a page of its own. */
export const eventTypesPage: SectionPage = {
  id: EVENT_TYPES,
  required: ["listAdminEventTypes", "getAdminEventType"],
  routes: [
    {
      method: "GET",
      path: "/admin/event-types",
      handler: async (k, v) => {
        const q = readList(v.req, v.section.path, "status", "q");
        const status = q.get("status");
        if (status !== "CURRENT" && status !== "ARCHIVED") q.filters.delete("status");
        const d = await k.call(v, "listAdminEventTypes", readPage(readEventType), { query: k.operationQuery(q, "status", "q") });
        return k.list(v, v.t("admin.section.event-types.title"), eventTypesContent(v.t, q, d.value, d.failure));
      },
    },
    {
      method: "GET",
      path: "/admin/event-types/{id}",
      param: "id",
      handler: async (k, v, params) => {
        const d = await k.call(v, "getAdminEventType", readEventTypeDetail, { path: { id: params.value } });
        const title = d.failure === undefined ? d.value.eventType.code : v.t("admin.event_types.drawer");
        return k.record(v, params.value, title, d.failure, eventTypeDrawer(v.t, d.value), eventTypeRecord(v.t, d.value));
      },
    },
  ],
};
