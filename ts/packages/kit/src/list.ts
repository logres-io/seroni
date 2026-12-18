import { h, id, withContext, type Attrs, type Child, type Html } from "@seroni/views";
import { buttonClasses } from "./button.ts";
import { Icon } from "./icon.ts";
import { cls, spread } from "./kit.ts";
import type { HiddenField } from "./overlay.ts";

const POPOVER_ANCHOR_EXPR =
  "evt.newState === 'open' && (el.style.top = (el.previousElementSibling.getBoundingClientRect().bottom + 6) + 'px'); evt.newState === 'open' && (el.style.left = Math.max(16, el.previousElementSibling.getBoundingClientRect().right - el.offsetWidth) + 'px')";
const SUBMIT_ON_CHANGE = "el.form.requestSubmit()";
const PAGER_DISABLED = "pointer-events-none opacity-50";
const PAGER_CURRENT_FILL = "[&]:border-primary [&]:bg-primary [&]:text-primary-foreground";
const DEFAULT_ROWS_OPTIONS: readonly number[] = [50, 100, 250, 500];

/** table-toolbar.md's live Clear All handler (`clearAttrs` `data-on:click__prevent`). */
export const CLEAR_FILTERS =
  "const f = el.closest('form'); f.querySelectorAll('.fc-toolbar-search [name], .fc-filter-popover [name]').forEach(c => c.type === 'checkbox' || c.type === 'radio' ? c.checked = false : c.value = ''); f.querySelectorAll('.fc-filter-popover details[data-placeholder]').forEach(d => d.querySelector('.fc-multiselect-summary').textContent = d.dataset.placeholder); f.querySelector('.fc-toolbar-search input')?.focus(); f.requestSubmit()";

/** The id of a toolbar's state part (`{formId}-state`). */
export function toolbarStateId(formId: string): string {
  return `${id(formId)}-state`;
}

/** table-toolbar.md's optional result-size select. */
export interface ResultSize {
  readonly options?: readonly number[];
  readonly selected?: number;
}

/** table-toolbar.md's props. */
export interface TableToolbarProps {
  /** The form id; the state part is `{id}-state`, the filters popover `{id}-filters`. */
  readonly id: string;
  readonly action: string;
  readonly searchPlaceholder?: string;
  readonly searchValue?: string;
  /** Omits the search box. */
  readonly hideSearch?: boolean;
  /** Renders the result-size select (firehose lists only). */
  readonly size?: ResultSize | null;
  readonly hideRefresh?: boolean;
  /** Renders Clear All: the list's URL without the search and filters. */
  readonly clearHref?: string;
  /** Attributes on Clear All (a live toolbar passes `{"data-on:click__prevent": CLEAR_FILTERS}`). */
  readonly clearAttrs?: Attrs;
  /** More than 0 renders the count badge in the Filters button. */
  readonly activeFilterCount?: number;
  /** Hidden inputs (the sort), rendered in the state part. */
  readonly hidden?: readonly HiddenField[];
  /** Attributes on the search `<input>` (live search). */
  readonly searchAttrs?: Attrs;
  /** Attributes on the `<form>`. */
  readonly formAttrs?: Attrs;
  /** The filters popover's slot; absent omits the Filters button. */
  readonly filters?: Child;
  /** The page's own buttons beside the form, the primary last; absent renders the form alone. */
  readonly actions?: Child;
}

/** table-toolbar.md's state part props (`table-toolbar-state`). */
export interface TableToolbarStateProps {
  readonly formId: string;
  readonly hidden?: readonly HiddenField[];
  readonly clearHref?: string;
  readonly clearAttrs?: Attrs;
  readonly activeFilterCount?: number;
  /** Renders the Filters button (the toolbar has a filters popover). */
  readonly filters?: boolean;
}

/** table-toolbar.md's state part: hidden fields, Clear All and the Filters button, patched by id after a live update. */
export function TableToolbarState(p: TableToolbarStateProps): Html {
  const count = p.activeFilterCount ?? 0;
  const clearHref = p.clearHref ?? "";
  return withContext((cx) =>
    h(
      "div",
      { id: toolbarStateId(p.formId), class: "fc-toolbar-state" },
      ...(p.hidden ?? []).map((f) => h("input", spread({ type: "hidden", name: f.name, value: f.value ?? "" }, f.attrs))),
      clearHref !== ""
        ? h("a", spread({ href: clearHref, class: "fc-btn fc-btn-text" }, p.clearAttrs), Icon({ name: "funnel-x", class: "size-[1rem]" }), cx.messages.t("kit.toolbar.clear_all"))
        : null,
      p.filters === true
        ? h(
            "button",
            { type: "button", class: "fc-btn fc-btn-primary-outline", popovertarget: `${id(p.formId)}-filters` },
            Icon({ name: "funnel", class: "size-[1rem]" }),
            cx.messages.t("kit.toolbar.filters"),
            count > 0 ? h("span", { class: "fc-badge" }, String(count)) : null,
          )
        : null,
    ),
  );
}

function tableToolbarForm(p: TableToolbarProps): Html {
  const hasFilters = p.filters != null;
  const searchValue = p.searchValue ?? "";
  return withContext((cx) =>
    h(
      "form",
      spread({ id: id(p.id), method: "get", action: p.action, class: "fc-table-toolbar" }, p.formAttrs),
      h(
        "div",
        { class: "fc-toolbar-start" },
        p.hideSearch !== true
          ? h(
              "div",
              { class: "fc-input-icon fc-toolbar-search" },
              Icon({ name: "search", class: "size-[1rem]" }),
              h(
                "input",
                spread(
                  {
                    type: "search",
                    name: "q",
                    class: "fc-input",
                    placeholder: p.searchPlaceholder ?? "",
                    "aria-label": p.searchPlaceholder ?? "",
                    value: searchValue !== "" ? searchValue : undefined,
                  },
                  p.searchAttrs,
                ),
              ),
            )
          : null,
      ),
      h(
        "div",
        { class: "fc-toolbar-end" },
        p.size != null
          ? h(
              "select",
              {
                name: "size",
                class: "fc-select w-24",
                title: cx.messages.t("kit.toolbar.result_size"),
                "aria-label": cx.messages.t("kit.toolbar.result_size"),
                "data-on:change": SUBMIT_ON_CHANGE,
              },
              ...(p.size.options ?? []).map((n) => h("option", { value: String(n), selected: n === (p.size?.selected ?? 0) }, String(n))),
            )
          : null,
        p.hideRefresh !== true
          ? h(
              "button",
              { type: "submit", class: "fc-icon-btn", title: cx.messages.t("kit.toolbar.refresh"), "aria-label": cx.messages.t("kit.toolbar.refresh") },
              Icon({ name: "refresh-cw", class: "size-[1rem]" }),
            )
          : null,
        TableToolbarState({
          formId: p.id,
          hidden: p.hidden,
          clearHref: p.clearHref,
          clearAttrs: p.clearAttrs,
          activeFilterCount: p.activeFilterCount,
          filters: hasFilters,
        }),
        hasFilters
          ? h(
              "div",
              { id: `${p.id}-filters`, popover: true, class: "fc-filter-popover", "data-on:toggle__capture": POPOVER_ANCHOR_EXPR },
              h("div", { class: "fc-filter-popover-body" }, p.filters),
            )
          : null,
      ),
    ),
  );
}

/** table-toolbar.md: the list's GET form, and with `actions` the row that holds the form and the page's buttons. */
export function TableToolbar(p: TableToolbarProps): Html {
  if (p.actions != null) {
    return h("div", { class: "fc-toolbar-row" }, tableToolbarForm(p), h("div", { class: "fc-toolbar-actions" }, p.actions));
  }
  return tableToolbarForm(p);
}

/** One entry of a {@link Pagination}: a page link or an ellipsis. */
export interface PageItem {
  readonly page?: number;
  readonly href?: string;
  readonly ellipsis?: boolean;
}

/** pagination.md's props. */
export interface PaginationProps {
  readonly items?: readonly PageItem[];
  readonly current?: number;
  /** Empty renders the disabled form (no href). */
  readonly prevHref?: string;
  readonly nextHref?: string;
  /** Fills the current page with the primary colour. */
  readonly primaryCurrent?: boolean;
  /** Attributes on every page link (e.g. a Datastar `@get` enhancement). */
  readonly linkAttrs?: Attrs;
}

/** pagination.md: previous, numbered pages, ellipsis, next. */
export function Pagination(p: PaginationProps): Html {
  const current = p.current ?? 0;
  const currentClasses = p.primaryCurrent === true ? cls(buttonClasses("outline", "icon"), PAGER_CURRENT_FILL) : buttonClasses("outline", "icon");
  return withContext((cx) => {
    const prevLabel = h("span", { class: "sr-only @xs:not-sr-only" }, cx.messages.t("kit.pagination.previous"));
    const nextLabel = h("span", { class: "sr-only @xs:not-sr-only" }, cx.messages.t("kit.pagination.next"));
    const ghost = buttonClasses("ghost", "md");
    return h(
      "nav",
      { "aria-label": cx.messages.t("kit.pagination.label"), class: "@container mx-auto flex w-full justify-center" },
      h(
        "ul",
        { class: "flex flex-row flex-wrap items-center justify-center gap-1" },
        h(
          "li",
          {},
          (p.prevHref ?? "") !== ""
            ? h("a", spread({ href: p.prevHref, class: ghost }, p.linkAttrs), Icon({ name: "chevron-left" }), prevLabel)
            : h("a", { "aria-disabled": "true", class: cls(ghost, PAGER_DISABLED) }, Icon({ name: "chevron-left" }), prevLabel),
        ),
        ...(p.items ?? []).map((it) =>
          h(
            "li",
            {},
            it.ellipsis === true
              ? h(
                  "span",
                  { class: "flex size-9 items-center justify-center text-muted-foreground" },
                  Icon({ name: "ellipsis", class: "size-4" }),
                  h("span", { class: "sr-only" }, cx.messages.t("kit.pagination.more_pages")),
                )
              : (it.page ?? 0) === current
                ? h("a", spread({ href: it.href ?? "", "aria-current": "page", class: currentClasses }, p.linkAttrs), String(it.page ?? 0))
                : h("a", spread({ href: it.href ?? "", class: buttonClasses("ghost", "icon") }, p.linkAttrs), String(it.page ?? 0)),
          ),
        ),
        h(
          "li",
          {},
          (p.nextHref ?? "") !== ""
            ? h("a", spread({ href: p.nextHref, class: ghost }, p.linkAttrs), nextLabel, Icon({ name: "chevron-right" }))
            : h("a", { "aria-disabled": "true", class: cls(ghost, PAGER_DISABLED) }, nextLabel, Icon({ name: "chevron-right" })),
        ),
      ),
    );
  });
}

/** cursor-pager.md's props. */
export interface CursorPagerProps {
  /** Goes on the footer (a patch target). */
  readonly id?: string;
  readonly summary?: string;
  /** Empty renders the disabled `<span>`. */
  readonly newestHref?: string;
  readonly olderHref?: string;
  readonly linkAttrs?: Attrs;
}

/** cursor-pager.md: "Newest / Older" keyset paging. */
export function CursorPager(p: CursorPagerProps): Html {
  const pagerId = p.id ?? "";
  return withContext((cx) => {
    const btn = "fc-btn fc-btn-outline fc-btn-sm";
    const newest = [Icon({ name: "chevrons-left" }), cx.messages.t("kit.cursor_pager.newest")];
    const older = [Icon({ name: "chevron-right" }), cx.messages.t("kit.cursor_pager.older")];
    return h(
      "div",
      { id: pagerId !== "" ? pagerId : undefined, class: "fc-table-footer" },
      h("span", {}, p.summary ?? ""),
      h(
        "nav",
        { class: "flex items-center gap-2", "aria-label": cx.messages.t("kit.cursor_pager.label") },
        (p.newestHref ?? "") !== ""
          ? h("a", spread({ class: btn, href: p.newestHref }, p.linkAttrs), ...newest)
          : h("span", { class: btn, "aria-disabled": "true" }, ...newest),
        (p.olderHref ?? "") !== ""
          ? h("a", spread({ class: btn, href: p.olderHref }, p.linkAttrs), ...older)
          : h("span", { class: btn, "aria-disabled": "true" }, ...older),
      ),
    );
  });
}

/** paginator.md's props. */
export interface PaginatorProps {
  /** Goes on the `<nav>` (the patch target of a live list). */
  readonly id?: string;
  readonly page?: number;
  readonly pages?: number;
  readonly total?: number;
  readonly rows?: number;
  /** Default 50, 100, 250, 500. */
  readonly rowsOptions?: readonly number[];
  readonly noun?: string;
  /** A page link's URL with the literal placeholder `{page}`. */
  readonly hrefPattern?: string;
  /** Associates the rows select with the list's GET form; empty renders no rows select. */
  readonly formId?: string;
  readonly linkAttrs?: Attrs;
}

/** paginator.md: first/previous, a five-page window, next/last, rows per page, report. */
export function Paginator(p: PaginatorProps): Html {
  const pages = Math.max(p.pages ?? 0, 1);
  const page = Math.min(Math.max(p.page ?? 0, 1), pages);
  const rows = (p.rows ?? 0) <= 0 ? DEFAULT_ROWS_OPTIONS[0]! : (p.rows as number);
  const rowsOptions = (p.rowsOptions ?? []).length === 0 ? DEFAULT_ROWS_OPTIONS : (p.rowsOptions as readonly number[]);
  const total = p.total ?? 0;
  const pagerId = p.id ?? "";
  const pattern = p.hrefPattern ?? "";
  const href = (n: number): string => pattern.replaceAll("{page}", String(n));
  const start = Math.max(1, Math.min(Math.max(page - 2, 1), Math.max(pages - 4, 1)));
  const end = Math.min(start + 4, pages);
  const window: number[] = [];
  for (let n = start; n <= end; n++) window.push(n);
  const first = total > 0 ? (page - 1) * rows + 1 : 0;
  const last = total > 0 ? Math.min(page * rows, total) : 0;

  return withContext((cx) => {
    const link = (to: number, label: string, icon: string): Html =>
      h("a", spread({ class: "fc-page-link", href: href(to), "aria-label": label }, p.linkAttrs), Icon({ name: icon, class: "size-[1rem]" }));
    const disabled = (label: string, icon: string): Html =>
      h("span", { class: "fc-page-link", "aria-disabled": "true", "aria-label": label }, Icon({ name: icon, class: "size-[1rem]" }));
    const t = (k: string): string => cx.messages.t(k);
    return h(
      "nav",
      { id: pagerId !== "" ? pagerId : undefined, class: "fc-paginator", "aria-label": t("kit.paginator.label") },
      ...(page > 1
        ? [link(1, t("kit.paginator.first"), "chevrons-left"), link(page - 1, t("kit.paginator.previous"), "chevron-left")]
        : [disabled(t("kit.paginator.first"), "chevrons-left"), disabled(t("kit.paginator.previous"), "chevron-left")]),
      ...window.map((n) =>
        n === page
          ? h("span", { class: "fc-page-link", "aria-current": "page" }, String(n))
          : h("a", spread({ class: "fc-page-link", href: href(n) }, p.linkAttrs), String(n)),
      ),
      ...(page < pages
        ? [link(page + 1, t("kit.paginator.next"), "chevron-right"), link(pages, t("kit.paginator.last"), "chevrons-right")]
        : [disabled(t("kit.paginator.next"), "chevron-right"), disabled(t("kit.paginator.last"), "chevrons-right")]),
      (p.formId ?? "") !== ""
        ? h(
            "select",
            { name: "rows", form: p.formId, class: "fc-select ml-2", "aria-label": t("kit.paginator.rows_per_page"), "data-on:change": "el.form.requestSubmit()" },
            ...rowsOptions.map((n) => h("option", { value: String(n), selected: n === rows }, String(n))),
          )
        : null,
      h("span", { class: "fc-page-report" }, cx.messages.t("kit.paginator.showing", { from: first, to: last, total, noun: p.noun ?? "" })),
    );
  });
}
