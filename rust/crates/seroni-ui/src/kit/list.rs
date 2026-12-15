//! List controls, table toolbar, pagination, cursor pager, and paginator components
//! (`ui-kit/components/search-input.md`, `filter-select.md`, `table-toolbar.md`,
//! `pagination.md`, `cursor-pager.md`, `paginator.md`).

use serde::Deserialize;
use seroni_i18n::Args;

use crate::html::{Attrs, Html, HtmlBuf, RenderCtx, cx, validate_id};
use crate::kit::button::button_classes;
use crate::kit::common::{SelectOption, or_default};
use crate::kit::icon::icon_named;
use crate::kit::surface::POPOVER_ANCHOR_EXPR;
use crate::kit::table::{HiddenField, TableToolbarStateProps, table_toolbar_state};

const SEARCH_INPUT_CLASSES: &str = "fc-input-icon w-80 max-w-full";
const SUBMIT_ON_CHANGE_EXPR: &str = "el.form.requestSubmit()";
const PAGER_DISABLED: &str = "pointer-events-none opacity-50";
const PAGER_CURRENT_FILL: &str = "[&]:border-primary [&]:bg-primary [&]:text-primary-foreground";
const DEFAULT_ROWS_OPTIONS: [i32; 4] = [50, 100, 250, 500];

/// Props for [`search_input`] (`search-input.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchInputProps {
    /// Input `name` attribute (defaults to `"q"`).
    #[serde(default)]
    pub name: String,
    /// Input `placeholder` and `aria-label` text.
    #[serde(default)]
    pub placeholder: String,
    /// Current search query value.
    #[serde(default)]
    pub value: String,
    /// Replaces the wrapper's default width classes (`"w-80 max-w-full"`).
    #[serde(default)]
    pub class: String,
    /// Extra attributes spread onto `<input>` (e.g. `data-bind`, live-search handlers).
    #[serde(default)]
    pub attrs: Attrs,
}

/// Renders a search input with a leading magnifying-glass icon (`search-input.md`).
#[must_use]
pub fn search_input(ctx: &RenderCtx, p: &SearchInputProps) -> Html {
    let mut b = HtmlBuf::new();
    let wrap_cls = if p.class.is_empty() {
        SEARCH_INPUT_CLASSES.to_owned()
    } else {
        format!("fc-input-icon {}", p.class)
    };
    b.open("div")
        .attr("class", &wrap_cls)
        .gt()
        .push(&icon_named(ctx, "search", "size-[1rem]"))
        .open("input")
        .attr("type", "search")
        .attr("name", or_default(&p.name, "q"))
        .attr("class", "fc-input")
        .attr("placeholder", &p.placeholder)
        .attr("aria-label", &p.placeholder)
        .opt_attr("value", &p.value)
        .spread_attrs(&p.attrs)
        .gt()
        .close("div");
    b.finish()
}

/// Props for [`filter_select`] (`filter-select.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FilterSelectProps {
    /// Select `name` (also derives `id="filter-{name}"`).
    #[serde(default)]
    pub name: String,
    /// Visible label text.
    #[serde(default)]
    pub label: String,
    /// Label of the leading empty-value option that clears the filter.
    #[serde(default)]
    pub placeholder: String,
    /// Selectable options.
    #[serde(default)]
    pub options: Vec<SelectOption>,
    /// Currently selected option value.
    #[serde(default)]
    pub selected: String,
    /// Adds `data-on:change="el.form.requestSubmit()"` for native GET forms.
    #[serde(default)]
    pub auto_submit: bool,
    /// Extra attributes spread onto `<select>`.
    #[serde(default)]
    pub attrs: Attrs,
}

/// Renders a labelled `.fc-select` for a filter row or toolbar popover (`filter-select.md`).
#[must_use]
pub fn filter_select(_ctx: &RenderCtx, p: &FilterSelectProps) -> Html {
    let mut b = HtmlBuf::new();
    let field_id = format!("filter-{}", p.name);
    b.open("div")
        .attr("class", "fc-form-field")
        .gt()
        .open("label")
        .attr("class", "fc-field-label")
        .attr("for", &field_id)
        .gt()
        .text(&p.label)
        .close("label")
        .open("select")
        .attr("id", &field_id)
        .attr("name", &p.name)
        .attr("class", "fc-select");
    if p.auto_submit {
        b.attr("data-on:change", SUBMIT_ON_CHANGE_EXPR);
    }
    b.spread_attrs(&p.attrs).gt();
    b.open("option")
        .attr("value", "")
        .gt()
        .text(&p.placeholder)
        .close("option");
    for o in &p.options {
        b.open("option")
            .attr("value", &o.value)
            .bool_attr("selected", o.value == p.selected)
            .gt()
            .text(&o.label)
            .close("option");
    }
    b.close("select").close("div");
    b.finish()
}

/// Result-size dropdown configuration for [`table_toolbar`] (`table-toolbar.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResultSize {
    /// Available result-size limits.
    #[serde(default)]
    pub options: Vec<i32>,
    /// Currently selected limit.
    #[serde(default)]
    pub selected: i32,
}

/// Props for [`table_toolbar`] (`table-toolbar.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TableToolbarProps {
    /// Form id (derives `{id}-state` and `{id}-filters`).
    #[serde(default)]
    pub id: String,
    /// GET form `action` URL.
    #[serde(default)]
    pub action: String,
    /// Search input placeholder and `aria-label`.
    #[serde(default)]
    pub search_placeholder: String,
    /// Current search input value.
    #[serde(default)]
    pub search_value: String,
    /// Omits the search box when `true`.
    #[serde(default)]
    pub hide_search: bool,
    /// Optional result-size select (firehose lists).
    #[serde(default)]
    pub size: Option<ResultSize>,
    /// Omits the refresh submit button when `true`.
    #[serde(default)]
    pub hide_refresh: bool,
    /// URL for the `Clear All` link (shown when non-empty).
    #[serde(default)]
    pub clear_href: String,
    /// Extra attributes spread onto `Clear All`.
    #[serde(default)]
    pub clear_attrs: Attrs,
    /// Active filter count badge (`> 0` renders the badge on the `Filters` button).
    #[serde(default)]
    pub active_filter_count: i32,
    /// Hidden inputs rendered inside the state part.
    #[serde(default)]
    pub hidden: Vec<HiddenField>,
    /// Extra attributes spread onto the search `<input>`.
    #[serde(default)]
    pub search_attrs: Attrs,
    /// Extra attributes spread onto `<form>`.
    #[serde(default)]
    pub form_attrs: Attrs,
}

impl TableToolbarProps {
    /// Builds the toolbar's [`TableToolbarStateProps`] for standalone rendering and patching.
    #[must_use]
    pub fn state(&self, has_filters: bool) -> TableToolbarStateProps {
        TableToolbarStateProps {
            form_id: self.id.clone(),
            hidden: self.hidden.clone(),
            clear_href: self.clear_href.clone(),
            clear_attrs: self.clear_attrs.clone(),
            active_filter_count: self.active_filter_count,
            filters: has_filters,
        }
    }
}

/// Renders the list page's GET toolbar form (`table-toolbar.md`), and with `actions` the row
/// that holds the form and the page's own buttons (New, Import; the primary last), which sit
/// beside the form and not in it. Pass an empty [`Html`] for `filters` to omit the `Filters`
/// button and popover, and for `actions` to render the form alone.
#[must_use]
pub fn table_toolbar(
    ctx: &RenderCtx,
    p: &TableToolbarProps,
    filters: &Html,
    actions: &Html,
) -> Html {
    let form = table_toolbar_form(ctx, p, filters);
    if actions.is_empty() {
        return form;
    }
    let mut b = HtmlBuf::new();
    b.open("div")
        .attr("class", "fc-toolbar-row")
        .gt()
        .push(&form)
        .open("div")
        .attr("class", "fc-toolbar-actions")
        .gt()
        .push(actions)
        .close("div")
        .close("div");
    b.finish()
}

/// The toolbar's form.
fn table_toolbar_form(ctx: &RenderCtx, p: &TableToolbarProps, filters: &Html) -> Html {
    let form_id = validate_id(&p.id);
    let has_filters = !filters.is_empty();
    let mut b = HtmlBuf::new();

    b.open("form")
        .attr("id", form_id)
        .attr("method", "get")
        .url_attr("action", &p.action)
        .attr("class", "fc-table-toolbar")
        .spread_attrs(&p.form_attrs)
        .gt();

    b.open("div").attr("class", "fc-toolbar-start").gt();
    if !p.hide_search {
        b.open("div")
            .attr("class", "fc-input-icon fc-toolbar-search")
            .gt()
            .push(&icon_named(ctx, "search", "size-[1rem]"))
            .open("input")
            .attr("type", "search")
            .attr("name", "q")
            .attr("class", "fc-input")
            .attr("placeholder", &p.search_placeholder)
            .attr("aria-label", &p.search_placeholder)
            .opt_attr("value", &p.search_value)
            .spread_attrs(&p.search_attrs)
            .gt()
            .close("div");
    }
    b.close("div");

    b.open("div").attr("class", "fc-toolbar-end").gt();
    if let Some(sz) = &p.size {
        let size_label = ctx.t("kit.toolbar.result_size");
        b.open("select")
            .attr("name", "size")
            .attr("class", "fc-select w-24")
            .attr("title", &size_label)
            .attr("aria-label", &size_label)
            .attr("data-on:change", SUBMIT_ON_CHANGE_EXPR)
            .gt();
        for &n in &sz.options {
            let s = n.to_string();
            b.open("option")
                .attr("value", &s)
                .bool_attr("selected", n == sz.selected)
                .gt()
                .text(&s)
                .close("option");
        }
        b.close("select");
    }
    if !p.hide_refresh {
        let refresh_label = ctx.t("kit.toolbar.refresh");
        b.open("button")
            .attr("type", "submit")
            .attr("class", "fc-icon-btn")
            .attr("title", &refresh_label)
            .attr("aria-label", &refresh_label)
            .gt()
            .push(&icon_named(ctx, "refresh-cw", "size-[1rem]"))
            .close("button");
    }
    b.push(&table_toolbar_state(ctx, &p.state(has_filters)));
    if has_filters {
        let popover_id = format!("{form_id}-filters");
        b.open("div")
            .attr("id", &popover_id)
            .bool_attr("popover", true)
            .attr("class", "fc-filter-popover")
            .attr("data-on:toggle__capture", POPOVER_ANCHOR_EXPR)
            .gt()
            .open("div")
            .attr("class", "fc-filter-popover-body")
            .gt()
            .push(filters)
            .close("div")
            .close("div");
    }
    b.close("div").close("form");
    b.finish()
}

/// One page link or ellipsis entry of [`pagination`] (`pagination.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PageItem {
    /// 1-based page number.
    #[serde(default)]
    pub page: i32,
    /// Link URL for this page.
    #[serde(default)]
    pub href: String,
    /// Renders an ellipsis gap indicator instead of a page link when `true`.
    #[serde(default)]
    pub ellipsis: bool,
}

/// Props for [`pagination`] (`pagination.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PaginationProps {
    /// Page links and ellipses.
    #[serde(default)]
    pub items: Vec<PageItem>,
    /// Current 1-based page number.
    #[serde(default)]
    pub current: i32,
    /// Previous page URL (empty renders disabled link).
    #[serde(default)]
    pub prev_href: String,
    /// Next page URL (empty renders disabled link).
    #[serde(default)]
    pub next_href: String,
    /// Fills the current page button with the primary colour.
    #[serde(default)]
    pub primary_current: bool,
    /// Extra attributes spread onto every enabled page link.
    #[serde(default)]
    pub link_attrs: Attrs,
}

impl PaginationProps {
    fn current_classes(&self) -> String {
        let c = button_classes("outline", "icon");
        if self.primary_current {
            cx(&[&c, PAGER_CURRENT_FILL])
        } else {
            c
        }
    }
}

/// Renders previous, numbered pages, ellipses, and next pagination controls (`pagination.md`).
#[must_use]
pub fn pagination(ctx: &RenderCtx, p: &PaginationProps) -> Html {
    let ghost_md = button_classes("ghost", "md");
    let ghost_icon = button_classes("ghost", "icon");
    let current_cls = p.current_classes();
    let prev_text = ctx.t("kit.pagination.previous");
    let next_text = ctx.t("kit.pagination.next");

    let mut b = HtmlBuf::new();
    b.open("nav")
        .attr("aria-label", &ctx.t("kit.pagination.label"))
        .attr("class", "@container mx-auto flex w-full justify-center")
        .gt()
        .open("ul")
        .attr(
            "class",
            "flex flex-row flex-wrap items-center justify-center gap-1",
        )
        .gt();

    b.open("li").gt();
    if !p.prev_href.is_empty() {
        b.open("a")
            .url_attr("href", &p.prev_href)
            .attr("class", &ghost_md)
            .spread_attrs(&p.link_attrs)
            .gt()
            .push(&icon_named(ctx, "chevron-left", ""))
            .open("span")
            .attr("class", "sr-only @xs:not-sr-only")
            .gt()
            .text(&prev_text)
            .close("span")
            .close("a");
    } else {
        let disabled_cls = cx(&[&ghost_md, PAGER_DISABLED]);
        b.open("a")
            .attr("aria-disabled", "true")
            .attr("class", &disabled_cls)
            .gt()
            .push(&icon_named(ctx, "chevron-left", ""))
            .open("span")
            .attr("class", "sr-only @xs:not-sr-only")
            .gt()
            .text(&prev_text)
            .close("span")
            .close("a");
    }
    b.close("li");

    for it in &p.items {
        b.open("li").gt();
        if it.ellipsis {
            b.open("span")
                .attr(
                    "class",
                    "flex size-9 items-center justify-center text-muted-foreground",
                )
                .gt()
                .push(&icon_named(ctx, "ellipsis", "size-4"))
                .open("span")
                .attr("class", "sr-only")
                .gt()
                .text(&ctx.t("kit.pagination.more_pages"))
                .close("span")
                .close("span");
        } else if it.page == p.current {
            b.open("a")
                .url_attr("href", &it.href)
                .attr("aria-current", "page")
                .attr("class", &current_cls)
                .spread_attrs(&p.link_attrs)
                .gt()
                .text(&it.page.to_string())
                .close("a");
        } else {
            b.open("a")
                .url_attr("href", &it.href)
                .attr("class", &ghost_icon)
                .spread_attrs(&p.link_attrs)
                .gt()
                .text(&it.page.to_string())
                .close("a");
        }
        b.close("li");
    }

    b.open("li").gt();
    if !p.next_href.is_empty() {
        b.open("a")
            .url_attr("href", &p.next_href)
            .attr("class", &ghost_md)
            .spread_attrs(&p.link_attrs)
            .gt()
            .open("span")
            .attr("class", "sr-only @xs:not-sr-only")
            .gt()
            .text(&next_text)
            .close("span")
            .push(&icon_named(ctx, "chevron-right", ""))
            .close("a");
    } else {
        let disabled_cls = cx(&[&ghost_md, PAGER_DISABLED]);
        b.open("a")
            .attr("aria-disabled", "true")
            .attr("class", &disabled_cls)
            .gt()
            .open("span")
            .attr("class", "sr-only @xs:not-sr-only")
            .gt()
            .text(&next_text)
            .close("span")
            .push(&icon_named(ctx, "chevron-right", ""))
            .close("a");
    }
    b.close("li");

    b.close("ul").close("nav");
    b.finish()
}

/// Props for [`cursor_pager`] (`cursor-pager.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CursorPagerProps {
    /// Element id on the footer container (patch target).
    #[serde(default)]
    pub id: String,
    /// Human-readable summary text (e.g. `"Showing 100 events"`).
    #[serde(default)]
    pub summary: String,
    /// URL for the `Newest` button (empty renders a disabled `<span>`).
    #[serde(default)]
    pub newest_href: String,
    /// URL for the `Older` button (empty renders a disabled `<span>`).
    #[serde(default)]
    pub older_href: String,
    /// Extra attributes spread onto enabled links.
    #[serde(default)]
    pub link_attrs: Attrs,
}

/// Renders `"Newest / Older"` keyset pagination controls (`cursor-pager.md`).
#[must_use]
pub fn cursor_pager(ctx: &RenderCtx, p: &CursorPagerProps) -> Html {
    let newest_label = ctx.t("kit.cursor_pager.newest");
    let older_label = ctx.t("kit.cursor_pager.older");
    let mut b = HtmlBuf::new();

    b.open("div")
        .opt_attr("id", &p.id)
        .attr("class", "fc-table-footer")
        .gt()
        .open("span")
        .gt()
        .text(&p.summary)
        .close("span")
        .open("nav")
        .attr("class", "flex items-center gap-2")
        .attr("aria-label", &ctx.t("kit.cursor_pager.label"))
        .gt();

    if !p.newest_href.is_empty() {
        b.open("a")
            .attr("class", "fc-btn fc-btn-outline fc-btn-sm")
            .url_attr("href", &p.newest_href)
            .spread_attrs(&p.link_attrs)
            .gt()
            .push(&icon_named(ctx, "chevrons-left", ""))
            .text(&newest_label)
            .close("a");
    } else {
        b.open("span")
            .attr("class", "fc-btn fc-btn-outline fc-btn-sm")
            .attr("aria-disabled", "true")
            .gt()
            .push(&icon_named(ctx, "chevrons-left", ""))
            .text(&newest_label)
            .close("span");
    }

    if !p.older_href.is_empty() {
        b.open("a")
            .attr("class", "fc-btn fc-btn-outline fc-btn-sm")
            .url_attr("href", &p.older_href)
            .spread_attrs(&p.link_attrs)
            .gt()
            .push(&icon_named(ctx, "chevron-right", ""))
            .text(&older_label)
            .close("a");
    } else {
        b.open("span")
            .attr("class", "fc-btn fc-btn-outline fc-btn-sm")
            .attr("aria-disabled", "true")
            .gt()
            .push(&icon_named(ctx, "chevron-right", ""))
            .text(&older_label)
            .close("span");
    }

    b.close("nav").close("div");
    b.finish()
}

/// Props for [`paginator`] (`paginator.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PaginatorProps {
    /// Element id on `<nav>` (patch target of a live list).
    #[serde(default)]
    pub id: String,
    /// Current 1-based page number.
    #[serde(default)]
    pub page: i32,
    /// Total number of pages.
    #[serde(default)]
    pub pages: i32,
    /// Total record count.
    #[serde(default)]
    pub total: i32,
    /// Rows per page (defaults to `50` when `<= 0`).
    #[serde(default)]
    pub rows: i32,
    /// Selectable rows-per-page options (defaults to `[50, 100, 250, 500]`).
    #[serde(default)]
    pub rows_options: Vec<i32>,
    /// Plural noun for the record report (e.g. `"users"`).
    #[serde(default)]
    pub noun: String,
    /// URL template containing the literal `{page}` placeholder.
    #[serde(default)]
    pub href_pattern: String,
    /// Associated GET form id for the rows-per-page `<select>` (omitted when empty).
    #[serde(default)]
    pub form_id: String,
    /// Extra attributes spread onto page links.
    #[serde(default)]
    pub link_attrs: Attrs,
}

impl PaginatorProps {
    fn pages_clamped(&self) -> i32 {
        self.pages.max(1)
    }

    fn page_clamped(&self) -> i32 {
        self.page.max(1).min(self.pages_clamped())
    }

    const fn rows_clamped(&self) -> i32 {
        if self.rows <= 0 {
            DEFAULT_ROWS_OPTIONS[0]
        } else {
            self.rows
        }
    }

    fn effective_rows_options(&self) -> &[i32] {
        if self.rows_options.is_empty() {
            &DEFAULT_ROWS_OPTIONS
        } else {
            &self.rows_options
        }
    }

    fn href(&self, page: i32) -> String {
        self.href_pattern.replace("{page}", &page.to_string())
    }

    fn window(&self) -> Vec<i32> {
        let pages = self.pages_clamped();
        let page = self.page_clamped();
        let start = 1.max((page - 2).max(1).min((pages - 4).max(1)));
        let end = (start + 4).min(pages);
        (start..=end).collect()
    }

    fn report(&self, ctx: &RenderCtx) -> String {
        let (first, last) = if self.total > 0 {
            let pg = self.page_clamped();
            let r = self.rows_clamped();
            ((pg - 1) * r + 1, (pg * r).min(self.total))
        } else {
            (0, 0)
        };
        let mut args = Args::new();
        args.insert("from".to_owned(), first.to_string());
        args.insert("to".to_owned(), last.to_string());
        args.insert("total".to_owned(), self.total.to_string());
        args.insert("noun".to_owned(), self.noun.clone());
        ctx.t_args("kit.paginator.showing", &args)
    }
}

fn push_paginator_link(
    ctx: &RenderCtx,
    b: &mut HtmlBuf,
    p: &PaginatorProps,
    page: i32,
    label: &str,
    icon: &str,
) {
    b.open("a")
        .attr("class", "fc-page-link")
        .url_attr("href", &p.href(page))
        .attr("aria-label", label)
        .spread_attrs(&p.link_attrs)
        .gt()
        .push(&icon_named(ctx, icon, "size-[1rem]"))
        .close("a");
}

fn push_paginator_disabled(ctx: &RenderCtx, b: &mut HtmlBuf, label: &str, icon: &str) {
    b.open("span")
        .attr("class", "fc-page-link")
        .attr("aria-disabled", "true")
        .attr("aria-label", label)
        .gt()
        .push(&icon_named(ctx, icon, "size-[1rem]"))
        .close("span");
}

/// Renders a PrimeVue-style paginator with first/previous, a five-page window, next/last,
/// optional rows-per-page select, and range report (`paginator.md`).
#[must_use]
pub fn paginator(ctx: &RenderCtx, p: &PaginatorProps) -> Html {
    let page = p.page_clamped();
    let pages = p.pages_clamped();
    let mut b = HtmlBuf::new();

    b.open("nav")
        .opt_attr("id", &p.id)
        .attr("class", "fc-paginator")
        .attr("aria-label", &ctx.t("kit.paginator.label"))
        .gt();

    let first_label = ctx.t("kit.paginator.first");
    let prev_label = ctx.t("kit.paginator.previous");
    if page > 1 {
        push_paginator_link(ctx, &mut b, p, 1, &first_label, "chevrons-left");
        push_paginator_link(ctx, &mut b, p, page - 1, &prev_label, "chevron-left");
    } else {
        push_paginator_disabled(ctx, &mut b, &first_label, "chevrons-left");
        push_paginator_disabled(ctx, &mut b, &prev_label, "chevron-left");
    }

    for n in p.window() {
        let s = n.to_string();
        if n == page {
            b.open("span")
                .attr("class", "fc-page-link")
                .attr("aria-current", "page")
                .gt()
                .text(&s)
                .close("span");
        } else {
            b.open("a")
                .attr("class", "fc-page-link")
                .url_attr("href", &p.href(n))
                .spread_attrs(&p.link_attrs)
                .gt()
                .text(&s)
                .close("a");
        }
    }

    let next_label = ctx.t("kit.paginator.next");
    let last_label = ctx.t("kit.paginator.last");
    if page < pages {
        push_paginator_link(ctx, &mut b, p, page + 1, &next_label, "chevron-right");
        push_paginator_link(ctx, &mut b, p, pages, &last_label, "chevrons-right");
    } else {
        push_paginator_disabled(ctx, &mut b, &next_label, "chevron-right");
        push_paginator_disabled(ctx, &mut b, &last_label, "chevrons-right");
    }

    if !p.form_id.is_empty() {
        let rows = p.rows_clamped();
        b.open("select")
            .attr("name", "rows")
            .attr("form", &p.form_id)
            .attr("class", "fc-select ml-2")
            .attr("aria-label", &ctx.t("kit.paginator.rows_per_page"))
            .attr("data-on:change", SUBMIT_ON_CHANGE_EXPR)
            .gt();
        for &n in p.effective_rows_options() {
            let s = n.to_string();
            b.open("option")
                .attr("value", &s)
                .bool_attr("selected", n == rows)
                .gt()
                .text(&s)
                .close("option");
        }
        b.close("select");
    }

    b.open("span")
        .attr("class", "fc-page-report")
        .gt()
        .text(&p.report(ctx))
        .close("span");

    b.close("nav");
    b.finish()
}
