/**
 * The parts the admin pages share (Go's admin.templ): the page frame, the refusal, a failure's alert, a list's
 * toolbar and filters, the drawer and its record link, badges, and the health checks table. Every text is a child or
 * an attribute value of `h()`; every element id goes through `id()`; every Datastar expression here is a constant.
 */
import {
  Alert,
  Badge,
  Breadcrumb,
  Button,
  CodeBlock,
  DataTable,
  Drawer,
  Field,
  Input,
  JSONBlock,
  TD,
  TR,
  type BadgeVariant,
  type Crumb,
  type EmptyStateProps,
  type HiddenField,
  type TableToolbarProps,
} from "@seroni/kit";
import { h, id, signalAttr, type Child, type Html } from "@seroni/views";
import { DRAWER_ID, DRAWER_BODY_ID, DRAWER_SIGNAL, DIALOGS_ID } from "./ids.ts";
import type { AdminFailure, Translate } from "./kernel.ts";
import type { ListQuery } from "./lists.ts";
import type { CheckView } from "./wire.ts";

/** Selects a row and loads its drawer: the record's id travels in `data-id`, never in the expression. */
const OPEN_RECORD = "$adminSel = el.dataset.id; @get(el.href)";

/** Closes the page's drawer. */
const CLOSE_DRAWER = "$adminSel = ''";

/** Submits a list's toolbar through Datastar: the form's fields go in the query string. */
const LIVE_FILTERS = "@get(el.action, {contentType: 'form'})";

/** Every admin page: the breadcrumbs, the content and the place a dialog the server opens is put. */
export function adminPage(crumbs: readonly Crumb[], content: Child): Html {
  return h("div", { class: "flex flex-col gap-4" }, Breadcrumb({ items: crumbs }), content, h("div", { id: id(DIALOGS_ID) }));
}

/** The page of a viewer who may not use what they asked for. */
export function refusedPage(t: Translate): Html {
  return Alert({
    variant: "destructive",
    icon: "lock",
    title: t("admin.refused.title"),
    description: t("admin.refused.detail"),
    id: "admin-refused",
  });
}

/** An operation's failure as an alert. */
export function failureAlert(t: Translate, f: AdminFailure): Html {
  return Alert({ variant: "destructive", icon: "triangle-alert", title: t("admin.failure.title"), description: f.message, id: "admin-failure" });
}

/** A list page's toolbar: the search, the filters and the live submit. */
export function toolbar(q: ListQuery, search: string, filters?: Child, ...hidden: readonly HiddenField[]): TableToolbarProps {
  let count = q.filters.size;
  if (q.get("q") !== "") count--;
  for (const field of hidden) if (q.get(field.name) !== "") count--;
  return {
    id: "admin-filters",
    action: q.path,
    searchPlaceholder: search,
    searchValue: q.get("q"),
    hideSearch: search === "",
    clearHref: q.clearHref(),
    activeFilterCount: count,
    hidden,
    ...(filters !== undefined ? { filters } : {}),
    formAttrs: { "data-on:submit": LIVE_FILTERS },
  };
}

/** The Apply button of a filters popover. */
export function applyButton(t: Translate): Html {
  return h("div", { class: "pt-2" }, Button({ type: "submit", variant: "primary", size: "sm" }, t("admin.filters.apply")));
}

/** A labelled text filter. */
export function textFilter(name: string, label: string, value: string, placeholder: string): Html {
  const fieldId = `admin-filter-${name}`;
  return Field({ label, for: fieldId }, Input({ id: fieldId, name, value, placeholder }));
}

/** The drawer every list page has, empty until a record is selected. */
export function drawerFrame(t: Translate, label: string): Html {
  return Drawer(
    { id: DRAWER_ID, signal: DRAWER_SIGNAL, label, bodyId: DRAWER_BODY_ID },
    h("p", { class: "fc-muted text-sm" }, t("admin.drawer.empty")),
  );
}

/** The drawer's close button. */
export function closeButton(t: Translate): Html {
  return h("button", { type: "button", class: "fc-btn fc-btn-text", "data-on:click": CLOSE_DRAWER }, t("admin.close"));
}

/** A row's link to its record: a click opens the drawer (Datastar); without script it is the record's own page. */
export function recordLink(href: string, recordId: string, text: string): Html {
  return h(
    "a",
    { href, "data-id": recordId, class: "font-medium text-foreground no-underline", "data-on:click__prevent": OPEN_RECORD },
    text,
  );
}

/** A status pill. */
export function badge(variant: BadgeVariant, text: string): Html {
  return Badge({ variant }, text);
}

/** The attribute that declares the drawer's signal on a list page's root element. */
export function drawerSignalAttrs(): Readonly<Record<string, string>> {
  return { [`data-signals:${signalAttr(DRAWER_SIGNAL)}`]: "''" };
}

/** The badge colour of a health check's status. */
export function checkVariant(status: string): BadgeVariant {
  if (status === "UP") return "success";
  if (status === "TIMED_OUT") return "warn";
  return "destructive";
}

/** The text of a flag. */
export function yesNo(t: Translate, flag: boolean): string {
  return flag ? t("admin.yes") : t("admin.no");
}

/** Ready or not ready. */
export function readyBadge(t: Translate, ready: boolean): Html {
  return ready ? badge("success", t("admin.health.ready")) : badge("destructive", t("admin.health.not_ready"));
}

/** The empty state of a table, when it has no rows. */
export function emptyIf(empty: boolean, message: string): EmptyStateProps | undefined {
  return empty ? { message } : undefined;
}

/** The health checks of the application: name, status, critical. */
export function checksTable(t: Translate, checks: readonly CheckView[]): Html {
  return DataTable(
    {
      id: "admin-checks",
      bodyId: "admin-checks-rows",
      columns: [{ label: t("admin.health.check") }, { label: t("admin.health.status") }, { label: t("admin.health.critical") }],
      empty: emptyIf(checks.length === 0, t("admin.health.none")),
    },
    ...checks.map((c) =>
      TR({}, TD({ class: "fc-code" }, c.name), TD({}, badge(checkVariant(c.status), c.status)), TD({}, yesNo(t, c.critical))),
    ),
  );
}

/**
 * Shows a JSON text: pretty when it is valid JSON, as it came otherwise (a cut payload). A number beyond the
 * double's exact integers is shown rounded (the text is read as a value and written again).
 */
export function jsonText(text: string, label: string): Html {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return CodeBlock({ label }, text);
  }
  return JSONBlock({ value });
}

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/** An RFC 3339 instant from the wire as the kit's `LocalTime` takes it; `undefined` when it is absent or malformed. */
export function instantOf(text: string): string | undefined {
  return RFC3339.test(text) && Number.isFinite(Date.parse(text)) ? text : undefined;
}
