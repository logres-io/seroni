//! Table, data table, sortable header, empty row, row actions, and toolbar state components
//! (`ui-kit/components/table.md`, `data-table.md`, `row-actions.md`, `table-toolbar.md`).

use serde::Deserialize;
use seroni_i18n::Args;

use crate::html::{Attrs, Html, HtmlBuf, RenderCtx, cx, one_of, validate_id};
use crate::kit::display::{EmptyStateProps, empty_state};
use crate::kit::icon::icon_named;
use crate::kit::surface::POPOVER_ANCHOR_EXPR;

const TABLE_CONTAINER_CLASSES: &str = "w-full overflow-x-auto";
const TABLE_CLASSES: &str = "w-full caption-bottom border-collapse text-sm";
const TABLE_DENSE: &str = "[&_td]:py-[0.4rem] [&_td]:px-3 [&_th]:px-3";
const THEAD_CLASSES: &str = "[&_tr]:border-b";
const THEAD_CAPS: &str =
    "bg-subtle [&_th]:h-9 [&_th]:text-[12px] [&_th]:font-semibold [&_th]:text-muted-foreground";
const TBODY_CLASSES: &str = "[&_tr:last-child]:border-0";
const TBODY_STRIPED: &str = "[&_tr:nth-child(even)]:bg-subtle";
const TFOOT_CLASSES: &str =
    "border-t border-border bg-foreground/5 font-medium [&>tr]:last:border-b-0";
const TR_CLASSES: &str = "border-b border-border transition-colors hover:bg-foreground/5";
const TH_CLASSES: &str =
    "h-10 px-3 text-left align-middle font-medium whitespace-nowrap text-muted-foreground";
const TD_CLASSES: &str = "p-3 align-middle whitespace-nowrap";
const CAPTION_CLASSES: &str = "mt-4 text-sm text-muted-foreground";
const SORT_LINK_CLASSES: &str =
    "inline-flex items-center gap-1 text-inherit no-underline hover:text-foreground";

const SORT_DIRECTIONS: [&str; 3] = ["", "asc", "desc"];

/// Datastar capture expression that closes the popover menu containing the clicked item
/// (`row-actions.md`).
pub const CLOSE_MENU: &str = "el.closest('[popover]').hidePopover()";

/// Datastar live `Clear All` click handler (`table-toolbar.md`): clears search and filter
/// popover fields, resets multiselect summaries, focuses the search input, and submits the form.
pub const CLEAR_FILTERS: &str = "const f = el.closest('form'); f.querySelectorAll('.fc-toolbar-search [name], .fc-filter-popover [name]').forEach(c => c.type === 'checkbox' || c.type === 'radio' ? c.checked = false : c.value = ''); f.querySelectorAll('.fc-filter-popover details[data-placeholder]').forEach(d => d.querySelector('.fc-multiselect-summary').textContent = d.dataset.placeholder); f.querySelector('.fc-toolbar-search input')?.focus(); f.requestSubmit()";

/// Props for [`table`] (`table.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TableProps {
    /// Element id on the scrolling container (patch target for the whole table).
    #[serde(default)]
    pub id: String,
    /// Optional `<caption>` text.
    #[serde(default)]
    pub caption: String,
    /// Dense cell padding override for list pages.
    #[serde(default)]
    pub dense: bool,
    /// Extra CSS classes appended on `<table>`.
    #[serde(default)]
    pub class: String,
    /// Extra HTML attributes spread onto `<table>`.
    #[serde(default)]
    pub attrs: Attrs,
}

/// Renders a horizontally scrollable container and `<table>` (`table.md`).
#[must_use]
pub fn table(_ctx: &RenderCtx, p: &TableProps, slot: &Html) -> Html {
    let mut b = HtmlBuf::new();
    b.open("div")
        .opt_attr("id", &p.id)
        .attr("class", TABLE_CONTAINER_CLASSES)
        .gt();
    let cls = if p.dense {
        cx(&[TABLE_CLASSES, TABLE_DENSE, &p.class])
    } else {
        cx(&[TABLE_CLASSES, &p.class])
    };
    b.open("table")
        .attr("class", &cls)
        .spread_attrs(&p.attrs)
        .gt();
    if !p.caption.is_empty() {
        b.open("caption")
            .attr("class", CAPTION_CLASSES)
            .gt()
            .text(&p.caption)
            .close("caption");
    }
    b.push(slot);
    b.close("table").close("div");
    b.finish()
}

/// Props for [`thead`] (`table.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TheadProps {
    /// Uppercase subtle-fill header modifier used by [`data_table`].
    #[serde(default)]
    pub caps: bool,
}

/// Renders a `<thead>` element (`table.md`).
#[must_use]
pub fn thead(_ctx: &RenderCtx, p: &TheadProps, slot: &Html) -> Html {
    let mut b = HtmlBuf::new();
    let cls = if p.caps {
        cx(&[THEAD_CLASSES, THEAD_CAPS])
    } else {
        THEAD_CLASSES.to_owned()
    };
    b.open("thead")
        .attr("class", &cls)
        .gt()
        .push(slot)
        .close("thead");
    b.finish()
}

/// Props for [`tbody`] (`table.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TbodyProps {
    /// Element id on `<tbody>` (rows patch target, e.g. `"pools-rows"`).
    #[serde(default)]
    pub id: String,
    /// Alternating row stripe modifier.
    #[serde(default)]
    pub striped: bool,
    /// Extra HTML attributes spread onto `<tbody>`.
    #[serde(default)]
    pub attrs: Attrs,
}

/// Renders a `<tbody>` element (`table.md`).
#[must_use]
pub fn tbody(_ctx: &RenderCtx, p: &TbodyProps, slot: &Html) -> Html {
    let mut b = HtmlBuf::new();
    let cls = if p.striped {
        cx(&[TBODY_CLASSES, TBODY_STRIPED])
    } else {
        TBODY_CLASSES.to_owned()
    };
    b.open("tbody")
        .opt_attr("id", &p.id)
        .attr("class", &cls)
        .spread_attrs(&p.attrs)
        .gt()
        .push(slot)
        .close("tbody");
    b.finish()
}

/// Renders a `<tfoot>` element (`table.md`).
#[must_use]
pub fn tfoot(_ctx: &RenderCtx, slot: &Html) -> Html {
    let mut b = HtmlBuf::new();
    b.open("tfoot")
        .attr("class", TFOOT_CLASSES)
        .gt()
        .push(slot)
        .close("tfoot");
    b.finish()
}

/// Props for [`tr`] (`table.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TrProps {
    /// Header row override disabling the hover background tint.
    #[serde(default, rename = "static")]
    pub is_static: bool,
    /// Adds `cursor-pointer` for clickable rows.
    #[serde(default)]
    pub clickable: bool,
    /// Optional row `id`.
    #[serde(default)]
    pub id: String,
    /// Extra CSS classes appended on `<tr>`.
    #[serde(default)]
    pub class: String,
    /// Extra HTML attributes spread onto `<tr>`.
    #[serde(default)]
    pub attrs: Attrs,
}

impl TrProps {
    fn classes(&self) -> String {
        let mut c = TR_CLASSES.to_owned();
        if self.is_static {
            c.push_str(" hover:bg-transparent");
        }
        if self.clickable {
            c.push_str(" cursor-pointer");
        }
        cx(&[&c, &self.class])
    }
}

/// Renders a `<tr>` element (`table.md`).
#[must_use]
pub fn tr(_ctx: &RenderCtx, p: &TrProps, slot: &Html) -> Html {
    let mut b = HtmlBuf::new();
    let cls = p.classes();
    b.open("tr")
        .opt_attr("id", &p.id)
        .attr("class", &cls)
        .spread_attrs(&p.attrs)
        .gt()
        .push(slot)
        .close("tr");
    b.finish()
}

/// Props for [`th`] (`table.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ThProps {
    /// Extra CSS classes (e.g. a fixed width `"w-[20%]"`).
    #[serde(default)]
    pub class: String,
    /// Extra HTML attributes spread onto `<th>`.
    #[serde(default)]
    pub attrs: Attrs,
}

/// Renders a `<th scope="col">` column header (`table.md`).
#[must_use]
pub fn th(_ctx: &RenderCtx, p: &ThProps, slot: &Html) -> Html {
    let mut b = HtmlBuf::new();
    let cls = cx(&[TH_CLASSES, &p.class]);
    b.open("th")
        .attr("class", &cls)
        .attr("scope", "col")
        .spread_attrs(&p.attrs)
        .gt()
        .push(slot)
        .close("th");
    b.finish()
}

/// Props for [`td`] (`table.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TdProps {
    /// Optional `colspan` attribute (emitted when `> 0`).
    #[serde(default)]
    pub colspan: i32,
    /// Extra CSS classes appended on `<td>`.
    #[serde(default)]
    pub class: String,
    /// Extra HTML attributes spread onto `<td>`.
    #[serde(default)]
    pub attrs: Attrs,
}

/// Renders a `<td>` cell (`table.md`).
#[must_use]
pub fn td(_ctx: &RenderCtx, p: &TdProps, slot: &Html) -> Html {
    let mut b = HtmlBuf::new();
    let cls = cx(&[TD_CLASSES, &p.class]);
    b.open("td").attr("class", &cls);
    if p.colspan > 0 {
        b.attr("colspan", &p.colspan.to_string());
    }
    b.spread_attrs(&p.attrs).gt().push(slot).close("td");
    b.finish()
}

/// Props for [`sortable_header`] (`data-table.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SortableHeaderProps {
    /// Column heading text.
    #[serde(default)]
    pub label: String,
    /// URL that sorts by this column in the next direction.
    #[serde(default)]
    pub href: String,
    /// Current sort direction (`""`, `"asc"`, or `"desc"`).
    #[serde(default)]
    pub direction: String,
    /// Extra CSS classes on `<th>`.
    #[serde(default)]
    pub class: String,
    /// Extra HTML attributes spread onto the `<a>` link (e.g. Datastar `@get`).
    #[serde(default)]
    pub link_attrs: Attrs,
}

/// Renders a server-sorted `<th scope="col">` heading with `aria-sort` and sort icon (`data-table.md`).
#[must_use]
pub fn sortable_header(ctx: &RenderCtx, p: &SortableHeaderProps) -> Html {
    let dir = one_of("sort direction", &p.direction, "", &SORT_DIRECTIONS);
    let aria_sort = match dir {
        "asc" => "ascending",
        "desc" => "descending",
        _ => "",
    };
    let cls = cx(&[TH_CLASSES, &p.class]);
    let mut b = HtmlBuf::new();
    b.open("th")
        .attr("class", &cls)
        .attr("scope", "col")
        .opt_attr("aria-sort", aria_sort)
        .gt();
    b.open("a")
        .url_attr("href", &p.href)
        .attr("class", SORT_LINK_CLASSES)
        .spread_attrs(&p.link_attrs)
        .gt()
        .text(&p.label);
    match dir {
        "asc" => b.push(&icon_named(ctx, "arrow-up", "size-[0.85rem]")),
        "desc" => b.push(&icon_named(ctx, "arrow-down", "size-[0.85rem]")),
        _ => b.push(&icon_named(
            ctx,
            "arrow-up-down",
            "size-[0.85rem] opacity-40",
        )),
    };
    b.close("a").close("th");
    b.finish()
}

/// Props for [`empty_row`] (`table.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EmptyRowProps {
    /// Number of columns spanned by the empty-state cell.
    #[serde(default)]
    pub colspan: i32,
    /// Empty-state configuration rendered inside the cell.
    #[serde(default)]
    pub empty: EmptyStateProps,
}

/// Renders a single full-width row containing an empty state (`table.md`).
#[must_use]
pub fn empty_row(ctx: &RenderCtx, p: &EmptyRowProps) -> Html {
    let mut b = HtmlBuf::new();
    b.open("tr")
        .gt()
        .open("td")
        .attr("colspan", &p.colspan.to_string())
        .gt()
        .push(&empty_state(ctx, &p.empty))
        .close("td")
        .close("tr");
    b.finish()
}

/// One inline or overflow-menu action of a [`row_actions`] cell (`row-actions.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RowAction {
    /// Lucide icon name.
    #[serde(default)]
    pub icon: String,
    /// Visible menu text and inline button tooltip.
    #[serde(default)]
    pub label: String,
    /// When non-empty, renders a link instead of a button.
    #[serde(default)]
    pub href: String,
    /// Extra attributes spread onto the enabled link or button.
    #[serde(default)]
    pub attrs: Attrs,
    /// Marks the action destructive (red styling, preceded by a separator in the menu).
    #[serde(default)]
    pub destructive: bool,
    /// When non-empty, renders the action disabled (`aria-disabled="true"`) with this reason.
    #[serde(default)]
    pub disabled_reason: String,
}

/// Props for [`row_actions`] (`row-actions.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RowActionsProps {
    /// Prefix for generated ids (`{id}-menu`, `{id}-a{i}`, `{id}-m{i}`); required when `menu`
    /// is non-empty or any action has a `disabled_reason`.
    #[serde(default)]
    pub id: String,
    /// Row name appended to accessible names.
    #[serde(default)]
    pub row_label: String,
    /// Inline icon actions (up to two).
    #[serde(default)]
    pub actions: Vec<RowAction>,
    /// Overflow popover menu actions.
    #[serde(default)]
    pub menu: Vec<RowAction>,
    /// Extra attributes spread onto `<td>` (e.g. `data-on:click__stop` in a clickable row).
    #[serde(default)]
    pub attrs: Attrs,
}

impl RowActionsProps {
    fn with_row(&self, label: &str) -> String {
        if self.row_label.is_empty() {
            label.to_owned()
        } else {
            format!("{label} {}", self.row_label)
        }
    }

    fn more_label(&self, ctx: &RenderCtx) -> String {
        if self.row_label.is_empty() {
            ctx.t("kit.row_actions.more")
        } else {
            let mut args = Args::new();
            args.insert("row".to_owned(), self.row_label.clone());
            ctx.t_args("kit.row_actions.more_for", &args)
        }
    }

    fn part_id(&self, kind: &str, i: usize) -> String {
        format!("{}-{kind}{i}", validate_id(&self.id))
    }

    fn menu_id(&self) -> String {
        format!("{}-menu", validate_id(&self.id))
    }

    fn separator_before(&self, i: usize) -> bool {
        if !self.menu[i].destructive {
            return false;
        }
        let mut plain = false;
        for m in &self.menu[..i] {
            if m.destructive {
                return false;
            }
            plain = true;
        }
        plain
    }
}

const fn inline_classes(a: &RowAction) -> &'static str {
    if a.destructive {
        "fc-icon-btn fc-icon-btn-danger"
    } else {
        "fc-icon-btn"
    }
}

const fn menu_item_classes(a: &RowAction) -> &'static str {
    if a.destructive {
        "fc-menu-item danger"
    } else {
        "fc-menu-item"
    }
}

/// Renders the trailing actions cell of a data-table row (`row-actions.md`).
#[must_use]
pub fn row_actions(ctx: &RenderCtx, p: &RowActionsProps) -> Html {
    let mut b = HtmlBuf::new();
    let td_cls = cx(&[TD_CLASSES, "w-px text-right"]);
    b.open("td")
        .attr("class", &td_cls)
        .spread_attrs(&p.attrs)
        .gt();
    b.open("div")
        .attr("class", "flex items-center justify-end gap-1")
        .gt();

    for (i, a) in p.actions.iter().enumerate() {
        let aria_label = p.with_row(&a.label);
        if !a.disabled_reason.is_empty() {
            let pid = p.part_id("a", i);
            let title = format!("{}: {}", a.label, a.disabled_reason);
            b.open("button")
                .attr("type", "button")
                .attr("class", inline_classes(a))
                .attr("title", &title)
                .attr("aria-label", &aria_label)
                .attr("aria-disabled", "true")
                .attr("aria-describedby", &pid)
                .gt()
                .push(&icon_named(ctx, &a.icon, "size-[1rem]"))
                .close("button");
            b.open("span")
                .attr("id", &pid)
                .bool_attr("hidden", true)
                .gt()
                .text(&a.disabled_reason)
                .close("span");
        } else if !a.href.is_empty() {
            b.open("a")
                .url_attr("href", &a.href)
                .attr("class", inline_classes(a))
                .attr("title", &a.label)
                .attr("aria-label", &aria_label)
                .spread_attrs(&a.attrs)
                .gt()
                .push(&icon_named(ctx, &a.icon, "size-[1rem]"))
                .close("a");
        } else {
            b.open("button")
                .attr("type", "button")
                .attr("class", inline_classes(a))
                .attr("title", &a.label)
                .attr("aria-label", &aria_label)
                .spread_attrs(&a.attrs)
                .gt()
                .push(&icon_named(ctx, &a.icon, "size-[1rem]"))
                .close("button");
        }
    }

    if !p.menu.is_empty() {
        let mid = p.menu_id();
        let more_title = ctx.t("kit.row_actions.more");
        let more_aria = p.more_label(ctx);
        b.open("button")
            .attr("type", "button")
            .attr("class", "fc-icon-btn")
            .attr("title", &more_title)
            .attr("aria-label", &more_aria)
            .attr("popovertarget", &mid)
            .gt()
            .push(&icon_named(ctx, "ellipsis", "size-[1rem]"))
            .close("button");

        b.open("div")
            .attr("id", &mid)
            .bool_attr("popover", true)
            .attr("class", "fc-row-menu")
            .attr("data-on:toggle__capture", POPOVER_ANCHOR_EXPR)
            .gt();
        for (i, a) in p.menu.iter().enumerate() {
            if p.separator_before(i) {
                b.open("div")
                    .attr("role", "separator")
                    .attr("class", "fc-menu-separator")
                    .gt()
                    .close("div");
            }
            if !a.disabled_reason.is_empty() {
                let pid = p.part_id("m", i);
                b.open("button")
                    .attr("type", "button")
                    .attr("class", menu_item_classes(a))
                    .attr("aria-disabled", "true")
                    .attr("aria-label", &a.label)
                    .attr("aria-describedby", &pid)
                    .gt()
                    .push(&icon_named(ctx, &a.icon, "size-[1rem]"))
                    .open("span")
                    .gt()
                    .text(&a.label)
                    .open("span")
                    .attr("id", &pid)
                    .attr("class", "fc-menu-hint")
                    .gt()
                    .text(&a.disabled_reason)
                    .close("span")
                    .close("span")
                    .close("button");
            } else if !a.href.is_empty() {
                b.open("a")
                    .url_attr("href", &a.href)
                    .attr("class", menu_item_classes(a))
                    .attr("data-on:click__capture", CLOSE_MENU)
                    .spread_attrs(&a.attrs)
                    .gt()
                    .push(&icon_named(ctx, &a.icon, "size-[1rem]"))
                    .open("span")
                    .gt()
                    .text(&a.label)
                    .close("span")
                    .close("a");
            } else {
                b.open("button")
                    .attr("type", "button")
                    .attr("class", menu_item_classes(a))
                    .attr("data-on:click__capture", CLOSE_MENU)
                    .spread_attrs(&a.attrs)
                    .gt()
                    .push(&icon_named(ctx, &a.icon, "size-[1rem]"))
                    .open("span")
                    .gt()
                    .text(&a.label)
                    .close("span")
                    .close("button");
            }
        }
        b.close("div");
    }

    b.close("div").close("td");
    b.finish()
}

/// One column definition of [`data_table`] (`data-table.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DataColumn {
    /// Column heading text.
    #[serde(default)]
    pub label: String,
    /// When non-empty, renders a [`sortable_header`] linking to this URL.
    #[serde(default)]
    pub href: String,
    /// Current sort direction (`""`, `"asc"`, or `"desc"`).
    #[serde(default)]
    pub direction: String,
    /// Extra CSS classes on `<th>`.
    #[serde(default)]
    pub class: String,
    /// Extra attributes on the sortable link.
    #[serde(default)]
    pub link_attrs: Attrs,
}

/// Props for [`data_table`] (`data-table.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DataTableProps {
    /// Element id on the scrolling container.
    #[serde(default)]
    pub id: String,
    /// Element id on `<tbody>` (rows patch target).
    #[serde(default)]
    pub body_id: String,
    /// Column definitions.
    #[serde(default)]
    pub columns: Vec<DataColumn>,
    /// When present, replaces the body rows with a single [`empty_row`].
    #[serde(default)]
    pub empty: Option<EmptyStateProps>,
}

/// Renders a dense, caps-header, striped data table with optional sortable columns and empty state
/// (`data-table.md`).
#[must_use]
pub fn data_table(ctx: &RenderCtx, p: &DataTableProps, slot: &Html) -> Html {
    let mut header_cells = HtmlBuf::new();
    for c in &p.columns {
        if !c.href.is_empty() {
            header_cells.push(&sortable_header(
                ctx,
                &SortableHeaderProps {
                    label: c.label.clone(),
                    href: c.href.clone(),
                    direction: c.direction.clone(),
                    class: c.class.clone(),
                    link_attrs: c.link_attrs.clone(),
                },
            ));
        } else {
            header_cells.push(&th(
                ctx,
                &ThProps {
                    class: c.class.clone(),
                    attrs: Attrs::new(),
                },
                &Html::text(&c.label),
            ));
        }
    }
    let header_row = tr(
        ctx,
        &TrProps {
            is_static: true,
            ..TrProps::default()
        },
        &header_cells.finish(),
    );
    let head_html = thead(ctx, &TheadProps { caps: true }, &header_row);

    let body_content = match &p.empty {
        Some(empty) => empty_row(
            ctx,
            &EmptyRowProps {
                colspan: i32::try_from(p.columns.len()).unwrap_or(i32::MAX),
                empty: empty.clone(),
            },
        ),
        None => slot.clone(),
    };
    let body_html = tbody(
        ctx,
        &TbodyProps {
            id: p.body_id.clone(),
            striped: true,
            attrs: Attrs::new(),
        },
        &body_content,
    );

    let mut inner = HtmlBuf::new();
    inner.push(&head_html).push(&body_html);
    table(
        ctx,
        &TableProps {
            id: p.id.clone(),
            dense: true,
            ..TableProps::default()
        },
        &inner.finish(),
    )
}

/// A hidden `<input>` carried by a toolbar form (`table-toolbar.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HiddenField {
    /// Input `name` attribute.
    #[serde(default)]
    pub name: String,
    /// Input `value` attribute.
    #[serde(default)]
    pub value: String,
    /// Extra attributes spread onto `<input>` (e.g. `data-attr:value`).
    #[serde(default)]
    pub attrs: Attrs,
}

/// Props for [`table_toolbar_state`] (`table-toolbar.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TableToolbarStateProps {
    /// Parent toolbar form id (derives `{formId}-state` and `{formId}-filters`).
    #[serde(default)]
    pub form_id: String,
    /// Hidden inputs (such as sort parameters) rendered in the state container.
    #[serde(default)]
    pub hidden: Vec<HiddenField>,
    /// URL for the `Clear All` link (omitted when empty).
    #[serde(default)]
    pub clear_href: String,
    /// Extra attributes spread onto the `Clear All` link.
    #[serde(default)]
    pub clear_attrs: Attrs,
    /// Count badge displayed inside the `Filters` button when `> 0`.
    #[serde(default)]
    pub active_filter_count: i32,
    /// Whether the toolbar has a filters popover (renders the `Filters` button).
    #[serde(default)]
    pub filters: bool,
}

/// Returns the element id (`"{formId}-state"`) of a toolbar's state container (`table-toolbar.md`).
#[must_use]
pub fn toolbar_state_id(form_id: &str) -> String {
    format!("{}-state", validate_id(form_id))
}

/// Renders the toolbar's patchable state container (`<div id="{formId}-state">`) containing
/// hidden inputs, the optional `Clear All` link, and the optional `Filters` button
/// (`table-toolbar.md`).
#[must_use]
pub fn table_toolbar_state(ctx: &RenderCtx, p: &TableToolbarStateProps) -> Html {
    let mut b = HtmlBuf::new();
    let state_id = toolbar_state_id(&p.form_id);
    b.open("div")
        .attr("id", &state_id)
        .attr("class", "fc-toolbar-state")
        .gt();

    for h in &p.hidden {
        b.open("input")
            .attr("type", "hidden")
            .attr("name", &h.name)
            .attr("value", &h.value)
            .spread_attrs(&h.attrs)
            .gt();
    }

    if !p.clear_href.is_empty() {
        b.open("a")
            .url_attr("href", &p.clear_href)
            .attr("class", "fc-btn fc-btn-text")
            .spread_attrs(&p.clear_attrs)
            .gt()
            .push(&icon_named(ctx, "funnel-x", "size-[1rem]"))
            .text(&ctx.t("kit.toolbar.clear_all"))
            .close("a");
    }

    if p.filters {
        let target = format!("{}-filters", validate_id(&p.form_id));
        b.open("button")
            .attr("type", "button")
            .attr("class", "fc-btn fc-btn-primary-outline")
            .attr("popovertarget", &target)
            .gt()
            .push(&icon_named(ctx, "funnel", "size-[1rem]"))
            .text(&ctx.t("kit.toolbar.filters"));
        if p.active_filter_count > 0 {
            b.open("span")
                .attr("class", "fc-badge")
                .gt()
                .text(&p.active_filter_count.to_string())
                .close("span");
        }
        b.close("button");
    }

    b.close("div");
    b.finish()
}
