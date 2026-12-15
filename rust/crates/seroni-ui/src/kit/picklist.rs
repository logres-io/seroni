//! Dual-pane pick-list component (`ui-kit/components/pick-list.md`).

use serde::Deserialize;
use seroni_i18n::args;

use crate::html::{Attrs, Html, HtmlBuf, RenderCtx, cx, signal_attr, validate_id, validate_signal};
use crate::kit::button::button_classes;
use crate::kit::common::or_default;
use crate::kit::forms::{
    CHECKBOX_CLASSES, CHECKBOX_MARK_CLASS, CONTROL_WRAP_CLASSES, INPUT_CLASSES,
};
use crate::kit::icon::icon_named;

const PICK_PANE: &str = "flex min-w-0 flex-col overflow-hidden rounded-lg border border-border";
const PICK_HEADING: &str =
    "text-[12px] font-semibold tracking-wider text-subtle-foreground uppercase";
const PICK_ROW_LEFT: &str = "flex cursor-pointer items-center justify-between gap-3 rounded-md px-2 py-1.5 hover:bg-foreground/5 has-[:checked]:bg-primary/10";
const PICK_ROW_RIGHT: &str = "flex items-center justify-between gap-3 rounded-md px-2 py-1.5";
const PICK_REMOVE_EXT: &str = "[&]:size-7 [&]:rounded-full cursor-pointer text-destructive";
const PICK_GROUP: &str =
    "px-2 pt-2 pb-1 text-[11px] font-semibold tracking-wider text-subtle-foreground uppercase";
const PICK_NOTIFY_INPUT: &str = "; const f = el.closest('form'); queueMicrotask(() => f && f.dispatchEvent(new Event('input', {bubbles: true})))";

/// One entry of a [`pick_list`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PickItem {
    /// Submitted value. Must be id-safe only when `key` is empty.
    #[serde(default)]
    pub value: String,
    /// Optional id-safe token used for the checkbox element id when `value` is not id-safe.
    #[serde(default)]
    pub key: String,
    /// Primary display name.
    #[serde(default)]
    pub name: String,
    /// Secondary monospace code line.
    #[serde(default)]
    pub code: String,
    /// Optional uppercase note line (e.g. `"Inactive"` or `"Above your access"`).
    #[serde(default)]
    pub note: String,
    /// Whether this item is initially selected.
    #[serde(default)]
    pub checked: bool,
    /// Optional group heading over a contiguous run of items.
    #[serde(default)]
    pub group: String,
    /// Optional truncated description line (included in client-side filter text).
    #[serde(default)]
    pub description: String,
    /// Locked pick: always selected, not removable, and submitted via a hidden input.
    #[serde(default)]
    pub locked: bool,
}

/// Props for [`pick_list`] and [`pick_list_fields`] (`pick-list.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PickListProps {
    /// Root element id (required, id-safe).
    #[serde(default)]
    pub id: String,
    /// CamelCase Datastar signal holding the positional picked-values array (required).
    #[serde(default)]
    pub signal: String,
    /// CamelCase Datastar signal holding the filter input text (required).
    #[serde(default)]
    pub filter_signal: String,
    /// Form field `name` submitted for every picked item.
    #[serde(default)]
    pub name: String,
    /// Prefix prepended to each item's `key` (or `value`) to form its checkbox id.
    #[serde(default)]
    pub item_id_prefix: String,
    /// Items in display order (group runs must be contiguous).
    #[serde(default)]
    pub items: Vec<PickItem>,
    /// Left-pane heading.
    #[serde(default)]
    pub available_title: String,
    /// Right-pane heading (defaults to `kit.picklist.selected`).
    #[serde(default)]
    pub selected_title: String,
    /// Filter search input placeholder and `aria-label`.
    #[serde(default)]
    pub filter_placeholder: String,
    /// Adds "Select shown" and "Clear" bulk-action buttons to the left pane.
    #[serde(default)]
    pub bulk: bool,
    /// Renders only the two panes inside a `<div>` (no `<form>`, no Save button).
    #[serde(default)]
    pub embedded: bool,
    /// Empty-state message shown in the right pane when nothing is picked.
    #[serde(default)]
    pub empty_text: String,
    /// Submit button label (non-embedded mode).
    #[serde(default)]
    pub save_label: String,
    /// Optional POST action URL (sets `method="post" action=...` on the form).
    #[serde(default)]
    pub action: String,
    /// Extra HTML attributes spread onto the `<form>` in non-embedded mode.
    #[serde(default)]
    pub form_attrs: Attrs,
}

fn js_quote(v: &str) -> String {
    let mut out = String::with_capacity(v.len() + 2);
    out.push('\'');
    for ch in v.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '\'' => out.push_str("\\'"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '<' => out.push_str("\\x3c"),
            _ => out.push(ch),
        }
    }
    out.push('\'');
    out
}

fn pick_filter_text(it: &PickItem) -> String {
    format!("{} {} {}", it.name, it.code, it.description).to_lowercase()
}

impl PickListProps {
    fn item_id(&self, it: &PickItem) -> String {
        let token = if !it.key.is_empty() {
            it.key.as_str()
        } else {
            it.value.as_str()
        };
        let raw = format!("{}{token}", self.item_id_prefix);
        validate_id(&raw).to_owned()
    }

    fn signals(&self) -> String {
        let sig = validate_signal(&self.signal);
        let filter_sig = validate_signal(&self.filter_signal);
        let slots: Vec<String> = self
            .items
            .iter()
            .filter(|it| !it.locked)
            .map(|it| {
                if it.checked {
                    js_quote(&it.value)
                } else {
                    "''".to_owned()
                }
            })
            .collect();
        format!("{{{sig}: [{}], {filter_sig}: ''}}", slots.join(", "))
    }

    fn merged_form_attrs(&self) -> Attrs {
        let mut merged = Attrs::new();
        if !self.action.is_empty() {
            merged.insert("method", "post");
            merged.insert("action", self.action.as_str());
        }
        for (k, v) in self.form_attrs.map() {
            merged.insert(k.clone(), v.clone());
        }
        merged
    }

    fn filter_expr(&self) -> String {
        let q = validate_signal(&self.filter_signal);
        format!("!${q}.trim() || el.dataset.filterText.includes(${q}.trim().toLowerCase())")
    }

    fn locked_count(&self) -> usize {
        self.items.iter().filter(|it| it.locked).count()
    }

    fn picked_count(&self) -> usize {
        self.items
            .iter()
            .filter(|it| it.checked || it.locked)
            .count()
    }

    fn count_expr(&self) -> String {
        let sig = validate_signal(&self.signal);
        let locked = self.locked_count();
        if locked > 0 {
            format!("${sig}.filter(Boolean).length + {locked}")
        } else {
            format!("${sig}.filter(Boolean).length")
        }
    }

    fn starts_group(&self, i: usize) -> bool {
        let g = &self.items[i].group;
        !g.is_empty() && (i == 0 || self.items[i - 1].group != *g)
    }

    fn group_members(&self, start: usize) -> String {
        let group = &self.items[start].group;
        let vs: Vec<&str> = self.items[start..]
            .iter()
            .take_while(|it| it.group == *group)
            .filter(|it| !it.locked)
            .map(|it| it.value.as_str())
            .collect();
        serde_json::to_string(&vs).unwrap_or_else(|_| "[]".to_owned())
    }

    fn group_has_locked(&self, start: usize) -> bool {
        let group = &self.items[start].group;
        self.items[start..]
            .iter()
            .take_while(|it| it.group == *group)
            .any(|it| it.locked)
    }

    fn group_filter_text(&self, start: usize) -> String {
        let group = &self.items[start].group;
        let parts: Vec<String> = self.items[start..]
            .iter()
            .take_while(|it| it.group == *group)
            .map(pick_filter_text)
            .collect();
        parts.join(" ")
    }

    fn group_has_pick(&self, start: usize) -> bool {
        let group = &self.items[start].group;
        self.items[start..]
            .iter()
            .take_while(|it| it.group == *group)
            .any(|it| it.checked || it.locked)
    }

    fn group_picked_expr(&self) -> String {
        let sig = validate_signal(&self.signal);
        format!("JSON.parse(el.dataset.members).some(v => ${sig}.includes(v))")
    }

    fn select_shown_expr(&self) -> String {
        let sig = validate_signal(&self.signal);
        let id = validate_id(&self.id);
        format!(
            "const c = [...document.getElementById('{id}').querySelectorAll('input[type=checkbox]:not(:disabled)')]; ${sig} = c.map((x, i) => x.closest('label').style.display === 'none' ? ${sig}[i] : x.value){PICK_NOTIFY_INPUT}"
        )
    }

    fn clear_expr(&self) -> String {
        let sig = validate_signal(&self.signal);
        format!("${sig} = ${sig}.map(() => ''){PICK_NOTIFY_INPUT}")
    }
}

/// Renders a dual-pane pick list (or [`pick_list_fields`] when `p.embedded` is `true`) (`pick-list.md`).
#[must_use]
pub fn pick_list(ctx: &RenderCtx, p: &PickListProps) -> Html {
    if p.embedded {
        pick_list_fields(ctx, p)
    } else {
        pick_list_form(ctx, p)
    }
}

/// Renders only the dual panes inside a `<div>` for embedding in an existing `<form>` (`pick-list.md`).
#[must_use]
pub fn pick_list_fields(ctx: &RenderCtx, p: &PickListProps) -> Html {
    let mut b = HtmlBuf::new();
    let id = validate_id(&p.id);
    b.open("div")
        .attr("id", id)
        .attr("class", "grid grid-cols-1 gap-4 sm:grid-cols-2")
        .attr("data-signals", &p.signals())
        .gt();
    write_pick_panes(&mut b, ctx, p);
    b.close("div");
    b.finish()
}

fn pick_list_form(ctx: &RenderCtx, p: &PickListProps) -> Html {
    let mut b = HtmlBuf::new();
    let id = validate_id(&p.id);
    let sig = validate_signal(&p.signal);
    let form_attrs = p.merged_form_attrs();

    b.open("form")
        .attr("id", id)
        .attr("class", "grid grid-cols-1 gap-4 sm:grid-cols-2")
        .attr("data-signals", &p.signals())
        .attr(
            "data-init",
            &format!("el.dataset.snapshot = JSON.stringify(${sig})"),
        )
        .spread_attrs(&form_attrs)
        .gt();
    write_pick_panes(&mut b, ctx, p);
    b.open("div")
        .attr("class", "sm:col-span-2 flex justify-end gap-2")
        .gt();
    b.open("button")
        .attr("type", "submit")
        .bool_attr("disabled", true)
        .attr(
            "data-attr:disabled",
            &format!("JSON.stringify(${sig}) === el.form.dataset.snapshot"),
        )
        .attr("class", &button_classes("primary", "md"))
        .gt()
        .push(&icon_named(ctx, "check", ""))
        .text(&p.save_label)
        .close("button");
    b.close("div");
    b.close("form");
    b.finish()
}

fn write_pick_panes(b: &mut HtmlBuf, ctx: &RenderCtx, p: &PickListProps) {
    let sig = validate_signal(&p.signal);
    let sig_attr = signal_attr(sig);
    let filter_sig_attr = signal_attr(&p.filter_signal);
    let filter_expr = p.filter_expr();
    let count_expr = p.count_expr();
    let picked = p.picked_count();
    let default_selected_title = ctx.t("kit.picklist.selected");
    let locked_title = ctx.t("kit.picklist.locked");
    let remove_title = ctx.t("kit.picklist.remove");
    let remove_cls = cx(&[&button_classes("ghost", "icon"), PICK_REMOVE_EXT]);

    // Left pane (available)
    b.open("div").attr("class", PICK_PANE).gt();
    b.open("div")
        .attr(
            "class",
            "flex flex-col gap-2 border-b border-border bg-subtle p-3",
        )
        .gt();
    b.open("h4")
        .attr("class", PICK_HEADING)
        .gt()
        .text(&p.available_title)
        .close("h4");
    b.open("input")
        .attr("class", INPUT_CLASSES)
        .attr("type", "search")
        .attr("placeholder", &p.filter_placeholder)
        .attr("aria-label", &p.filter_placeholder)
        .bool_attr(&format!("data-bind:{filter_sig_attr}"), true)
        .gt();
    if p.bulk {
        b.open("div").attr("class", "flex gap-2").gt();
        b.open("button")
            .attr("type", "button")
            .attr("class", &button_classes("outline", "sm"))
            .attr("data-on:click", &p.select_shown_expr())
            .gt()
            .text(&ctx.t("kit.picklist.select_shown"))
            .close("button");
        b.open("button")
            .attr("type", "button")
            .attr("class", &button_classes("ghost", "sm"))
            .attr("data-on:click", &p.clear_expr())
            .gt()
            .text(&ctx.t("kit.picklist.clear"))
            .close("button");
        b.close("div");
    }
    b.close("div");

    b.open("div")
        .attr("class", "h-[200px] overflow-y-auto p-1")
        .gt();
    for (i, it) in p.items.iter().enumerate() {
        if p.starts_group(i) {
            b.open("div")
                .attr("data-show", &filter_expr)
                .attr("data-filter-text", &p.group_filter_text(i))
                .attr("class", PICK_GROUP)
                .gt()
                .text(&it.group)
                .close("div");
        }
        let item_id = p.item_id(it);
        if it.locked {
            b.open("label")
                .attr("for", &item_id)
                .attr("data-show", &filter_expr)
                .attr("data-filter-text", &pick_filter_text(it))
                .attr(
                    "class",
                    &format!("{PICK_ROW_LEFT} cursor-default opacity-70"),
                )
                .gt();
            write_pick_text(b, it);
            b.open("span").attr("class", CONTROL_WRAP_CLASSES).gt();
            b.open("input")
                .attr("type", "checkbox")
                .attr("class", CHECKBOX_CLASSES)
                .attr("id", &item_id)
                .bool_attr("checked", true)
                .bool_attr("disabled", true)
                .gt();
            b.push(&icon_named(ctx, "check", CHECKBOX_MARK_CLASS));
            b.open("input")
                .attr("type", "hidden")
                .attr("name", &p.name)
                .attr("value", &it.value)
                .gt();
            b.close("span");
            b.close("label");
        } else {
            b.open("label")
                .attr("for", &item_id)
                .attr("data-show", &filter_expr)
                .attr("data-filter-text", &pick_filter_text(it))
                .attr("class", PICK_ROW_LEFT)
                .gt();
            write_pick_text(b, it);
            b.open("span").attr("class", CONTROL_WRAP_CLASSES).gt();
            b.open("input")
                .attr("type", "checkbox")
                .attr("class", CHECKBOX_CLASSES)
                .attr("id", &item_id)
                .attr("name", &p.name)
                .attr("value", &it.value)
                .bool_attr("checked", it.checked)
                .bool_attr(&format!("data-bind:{sig_attr}"), true)
                .gt();
            b.push(&icon_named(ctx, "check", CHECKBOX_MARK_CLASS));
            b.close("span");
            b.close("label");
        }
    }
    b.close("div");
    b.close("div");

    // Right pane (selected)
    b.open("div").attr("class", PICK_PANE).gt();
    b.open("div")
        .attr("class", "border-b border-border bg-subtle p-3")
        .gt();
    b.open("h4")
        .attr("class", PICK_HEADING)
        .gt()
        .text(or_default(&p.selected_title, &default_selected_title))
        .text(" (");
    b.open("span")
        .attr("data-text", &count_expr)
        .gt()
        .text(&picked.to_string())
        .close("span");
    b.text(")").close("h4");
    b.close("div");

    b.open("div")
        .attr("class", "h-[200px] overflow-y-auto p-1")
        .gt();
    let group_picked_expr = p.group_picked_expr();
    let item_show_expr = format!("${sig}.includes(el.dataset.value)");

    for (i, it) in p.items.iter().enumerate() {
        if p.starts_group(i) {
            if p.group_has_locked(i) {
                b.open("div")
                    .attr("class", PICK_GROUP)
                    .gt()
                    .text(&it.group)
                    .close("div");
            } else {
                b.open("div")
                    .attr("data-members", &p.group_members(i))
                    .attr("data-show", &group_picked_expr);
                if !p.group_has_pick(i) {
                    b.attr("style", "display: none");
                }
                b.attr("class", PICK_GROUP)
                    .gt()
                    .text(&it.group)
                    .close("div");
            }
        }
        if it.locked {
            let locked_aria = ctx.t_args(
                "kit.picklist.locked_named",
                &args([("name", it.name.as_str())]),
            );
            b.open("div").attr("class", PICK_ROW_RIGHT).gt();
            write_pick_text(b, it);
            b.open("span")
                .attr(
                    "class",
                    "inline-flex size-7 shrink-0 items-center justify-center text-muted-foreground",
                )
                .attr("role", "img")
                .attr("title", &locked_title)
                .attr("aria-label", &locked_aria)
                .gt()
                .push(&icon_named(ctx, "lock", "size-[0.9rem]"))
                .close("span");
            b.close("div");
        } else {
            let item_id = p.item_id(it);
            let remove_aria = ctx.t_args(
                "kit.picklist.remove_named",
                &args([("name", it.name.as_str())]),
            );
            b.open("div")
                .attr("data-value", &it.value)
                .attr("data-show", &item_show_expr);
            if !it.checked {
                b.attr("style", "display: none");
            }
            b.attr("class", PICK_ROW_RIGHT).gt();
            write_pick_text(b, it);
            b.open("label")
                .attr("for", &item_id)
                .attr("title", &remove_title)
                .attr("aria-label", &remove_aria)
                .attr("class", &remove_cls)
                .gt()
                .push(&icon_named(ctx, "x", "size-[0.9rem]"))
                .close("label");
            b.close("div");
        }
    }

    b.open("p")
        .attr("data-show", &format!("{count_expr} === 0"));
    if picked > 0 {
        b.attr("style", "display: none");
    }
    b.attr("class", "p-3 text-center text-muted-foreground")
        .gt()
        .text(&p.empty_text)
        .close("p");

    b.close("div");
    b.close("div");
}

fn write_pick_text(b: &mut HtmlBuf, it: &PickItem) {
    b.open("span").attr("class", "flex min-w-0 flex-col").gt();
    b.open("span")
        .attr("class", "truncate font-medium")
        .gt()
        .text(&it.name)
        .close("span");
    b.open("span")
        .attr(
            "class",
            "truncate font-mono text-[12px] text-muted-foreground",
        )
        .gt()
        .text(&it.code)
        .close("span");
    if !it.description.is_empty() {
        b.open("span")
            .attr("class", "truncate text-[12px] text-muted-foreground")
            .attr("title", &it.description)
            .gt()
            .text(&it.description)
            .close("span");
    }
    if !it.note.is_empty() {
        b.open("span")
            .attr(
                "class",
                "text-[11px] font-semibold tracking-wide text-muted-foreground uppercase",
            )
            .gt()
            .text(&it.note)
            .close("span");
    }
    b.close("span");
}
