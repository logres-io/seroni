//! Stepper, tree, context menu and region, command palette and timeline
//! (`ui-kit/components/stepper.md`, `tree.md`, `context-menu.md`, `command-palette.md`,
//! `timeline.md`).

use std::collections::BTreeMap;

use jiff::Timestamp;
use serde::de;
use serde::{Deserialize, Deserializer};

use crate::html::{
    Attrs, Html, HtmlBuf, RenderCtx, cx, one_of, signal_attr, validate_id, validate_signal,
};
use crate::kit::icon::icon_named;
use crate::kit::table::{CLOSE_MENU, RowAction};
use crate::kit::time::{LocalTimeProps, local_time};

/// One step of a [`stepper`] (`stepper.md`, "step").
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Step {
    /// Names the step; [`StepperProps::current`] refers to it.
    #[serde(default)]
    pub value: String,
    /// The step's title.
    #[serde(default)]
    pub title: String,
    /// Optional second line under the title.
    #[serde(default)]
    pub description: String,
    /// Where a completed step links to. The current and the upcoming steps are never links.
    #[serde(default)]
    pub href: String,
}

/// Props for [`stepper`] (`stepper.md`). The state of each step follows from `current`: the steps
/// before it are complete, those after it upcoming.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StepperProps {
    /// The list's `aria-label` (`"Checkout"`).
    #[serde(default)]
    pub label: String,
    /// The steps, in order.
    #[serde(default)]
    pub steps: Vec<Step>,
    /// The `value` of the current step; empty, or a value no step has, leaves every step
    /// upcoming.
    #[serde(default)]
    pub current: String,
    /// Marks every step complete (the page after the last step).
    #[serde(default)]
    pub complete: bool,
    /// Orientation (`horizontal` or `vertical`; defaults to `horizontal`).
    #[serde(default)]
    pub orientation: String,
    /// Extra CSS classes on the root.
    #[serde(default)]
    pub class: String,
}

const STEPPER_ORIENTATIONS: [&str; 2] = ["horizontal", "vertical"];

impl StepperProps {
    fn classes(&self) -> String {
        let orientation = one_of(
            "orientation",
            &self.orientation,
            "horizontal",
            &STEPPER_ORIENTATIONS,
        );
        if orientation == "vertical" {
            cx(&["fc-stepper", "fc-stepper-vertical", &self.class])
        } else {
            cx(&["fc-stepper", &self.class])
        }
    }

    fn current_index(&self) -> Option<usize> {
        if self.current.is_empty() {
            return None;
        }
        self.steps.iter().position(|s| s.value == self.current)
    }

    fn state(&self, i: usize, current: Option<usize>) -> &'static str {
        if self.complete || current.is_some_and(|c| i < c) {
            "complete"
        } else if current == Some(i) {
            "current"
        } else {
            "upcoming"
        }
    }
}

fn step_body(b: &mut HtmlBuf, ctx: &RenderCtx, i: usize, s: &Step, state: &str) {
    b.open("span")
        .attr("class", "fc-step-marker")
        .attr("aria-hidden", "true")
        .gt();
    if state == "complete" {
        b.push(&icon_named(ctx, "check", "size-4"));
    } else {
        b.text(&(i + 1).to_string());
    }
    b.close("span");
    b.open("span").attr("class", "fc-step-text").gt();
    b.open("span")
        .attr("class", "fc-step-title")
        .gt()
        .text(&s.title)
        .close("span");
    if !s.description.is_empty() {
        b.open("span")
            .attr("class", "fc-step-description")
            .gt()
            .text(&s.description)
            .close("span");
    }
    b.close("span");
    if state == "complete" {
        b.open("span")
            .attr("class", "fc-sr-only")
            .gt()
            .text(&ctx.t("kit.stepper.completed"))
            .close("span");
    }
}

/// Renders where the user is in a fixed sequence of steps (`stepper.md`).
#[must_use]
pub fn stepper(ctx: &RenderCtx, p: &StepperProps) -> Html {
    let mut b = HtmlBuf::new();
    b.open("ol")
        .attr("class", &p.classes())
        .opt_attr("aria-label", &p.label)
        .gt();
    let current = p.current_index();
    for (i, s) in p.steps.iter().enumerate() {
        let state = p.state(i, current);
        b.open("li")
            .attr("class", "fc-step")
            .attr("data-state", state);
        if state == "current" {
            b.attr("aria-current", "step");
        }
        b.gt();
        if state == "complete" && !s.href.is_empty() {
            b.open("a")
                .attr("class", "fc-step-body")
                .url_attr("href", &s.href)
                .gt();
            step_body(&mut b, ctx, i, s, state);
            b.close("a");
        } else {
            b.open("span").attr("class", "fc-step-body").gt();
            step_body(&mut b, ctx, i, s, state);
            b.close("span");
        }
        b.close("li");
    }
    b.close("ol");
    b.finish()
}

/// One node of a [`tree`] (`tree.md`, "node").
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TreeNode {
    /// The node's text.
    #[serde(default)]
    pub label: String,
    /// Makes the node's label a link.
    #[serde(default)]
    pub href: String,
    /// Lucide icon name, shown before the label.
    #[serde(default)]
    pub icon: String,
    /// Marks the node of the page being shown (`aria-current="page"`). Every branch above it is
    /// rendered open.
    #[serde(default)]
    pub current: bool,
    /// Renders the branch open.
    #[serde(default)]
    pub open: bool,
    /// The nodes below this one.
    #[serde(default)]
    pub children: Vec<TreeNode>,
    /// Renders a branch although `children` is empty, for children the server sends when the
    /// branch is first opened.
    #[serde(default)]
    pub branch: bool,
    /// Id of the branch's group, a patch target (id-safe when given).
    #[serde(default)]
    pub id: String,
    /// Extra attributes on the `<details>` of a branch, and on the row of a leaf.
    #[serde(default)]
    pub attrs: Attrs,
}

impl TreeNode {
    fn is_branch(&self) -> bool {
        !self.children.is_empty() || self.branch
    }

    fn has_current(&self) -> bool {
        self.current || self.children.iter().any(Self::has_current)
    }

    /// Reports whether the branch starts open: asked for, or above the current page's node.
    fn starts_open(&self) -> bool {
        self.open || self.children.iter().any(Self::has_current)
    }
}

/// Props for [`tree`] (`tree.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TreeProps {
    /// Root id (id-safe when given).
    #[serde(default)]
    pub id: String,
    /// The root's `aria-label`.
    #[serde(default)]
    pub label: String,
    /// The top level, in the order given.
    #[serde(default)]
    pub nodes: Vec<TreeNode>,
    /// Extra CSS classes on the root.
    #[serde(default)]
    pub class: String,
}

fn tree_icon(b: &mut HtmlBuf, ctx: &RenderCtx, n: &TreeNode) {
    if !n.icon.is_empty() {
        b.push(&icon_named(ctx, &n.icon, "fc-tree-icon"));
    }
}

fn tree_label(b: &mut HtmlBuf, n: &TreeNode) {
    b.open("span")
        .attr("class", "fc-tree-label")
        .gt()
        .text(&n.label)
        .close("span");
}

fn write_tree_items(b: &mut HtmlBuf, ctx: &RenderCtx, nodes: &[TreeNode]) {
    for n in nodes {
        b.open("li").gt();
        if n.is_branch() {
            b.open("details")
                .attr("class", "fc-tree-branch")
                .bool_attr("open", n.starts_open())
                .spread_attrs(&n.attrs)
                .gt();
            b.open("summary").attr("class", "fc-tree-row").gt();
            b.push(&icon_named(ctx, "chevron-right", "fc-tree-chevron"));
            tree_icon(b, ctx, n);
            if n.href.is_empty() {
                b.open("span").attr("class", "fc-tree-label");
            } else {
                b.open("a")
                    .attr("class", "fc-tree-label")
                    .url_attr("href", &n.href);
            }
            if n.current {
                b.attr("aria-current", "page");
            }
            b.gt().text(&n.label);
            b.close(if n.href.is_empty() { "span" } else { "a" });
            b.close("summary");
            b.open("ul").attr("class", "fc-tree-group");
            if !n.id.is_empty() {
                b.attr("id", validate_id(&n.id));
            }
            b.gt();
            write_tree_items(b, ctx, &n.children);
            b.close("ul").close("details");
        } else if !n.href.is_empty() {
            b.open("a")
                .attr("class", "fc-tree-row fc-tree-leaf")
                .url_attr("href", &n.href);
            if n.current {
                b.attr("aria-current", "page");
            }
            b.spread_attrs(&n.attrs).gt();
            tree_icon(b, ctx, n);
            tree_label(b, n);
            b.close("a");
        } else {
            b.open("span").attr("class", "fc-tree-row fc-tree-leaf");
            if n.current {
                b.attr("aria-current", "page");
            }
            b.spread_attrs(&n.attrs).gt();
            tree_icon(b, ctx, n);
            tree_label(b, n);
            b.close("span");
        }
        b.close("li");
    }
}

/// Renders the `<li>` items of one level: what a tree renders inside its lists, and what the
/// server sends to fill a branch that loads its children when it is first opened (`tree.md`,
/// Behaviour c).
#[must_use]
pub fn tree_items(ctx: &RenderCtx, nodes: &[TreeNode]) -> Html {
    let mut b = HtmlBuf::new();
    write_tree_items(&mut b, ctx, nodes);
    b.finish()
}

/// Renders nested lists of native disclosures, for a hierarchy the user browses and navigates
/// (`tree.md`).
#[must_use]
pub fn tree(ctx: &RenderCtx, p: &TreeProps) -> Html {
    let mut b = HtmlBuf::new();
    b.open("ul").attr("class", &cx(&["fc-tree", &p.class]));
    if !p.id.is_empty() {
        b.attr("id", validate_id(&p.id));
    }
    b.opt_attr("aria-label", &p.label).gt();
    write_tree_items(&mut b, ctx, &p.nodes);
    b.close("ul");
    b.finish()
}

/// Props for [`context_menu`] (`context-menu.md`, the menu): a popover of the actions for one
/// record. A context menu is never the only way to reach an action.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContextMenuProps {
    /// Menu id (required, id-safe); the region names it.
    #[serde(default)]
    pub id: String,
    /// The menu's accessible name (`"Actions for order 7"`).
    #[serde(default)]
    pub label: String,
    /// `row-actions.md`'s actions, under its rules.
    #[serde(default)]
    pub items: Vec<RowAction>,
}

impl ContextMenuProps {
    /// Reports whether item `i` is the first destructive item with an item before it.
    fn separator_before(&self, i: usize) -> bool {
        i > 0 && self.items[i].destructive && !self.items[..i].iter().any(|m| m.destructive)
    }
}

const fn context_item_classes(a: &RowAction) -> &'static str {
    if a.destructive {
        "fc-menu-item danger"
    } else {
        "fc-menu-item"
    }
}

/// Renders the context menu (`context-menu.md`). Open it with [`context_region`], or with
/// [`open_context_menu`] on an element of your own.
#[must_use]
pub fn context_menu(ctx: &RenderCtx, p: &ContextMenuProps) -> Html {
    let id = validate_id(&p.id);
    let mut b = HtmlBuf::new();
    b.open("div")
        .attr("id", id)
        .bool_attr("popover", true)
        .attr("class", "fc-row-menu");
    if !p.label.is_empty() {
        b.attr("role", "group").attr("aria-label", &p.label);
    }
    b.gt();
    for (i, a) in p.items.iter().enumerate() {
        if p.separator_before(i) {
            b.open("div")
                .attr("role", "separator")
                .attr("class", "fc-menu-separator")
                .gt()
                .close("div");
        }
        if !a.disabled_reason.is_empty() {
            let hint_id = format!("{id}-m{i}");
            b.open("button")
                .attr("type", "button")
                .attr("class", context_item_classes(a))
                .attr("aria-disabled", "true")
                .attr("aria-label", &a.label)
                .attr("aria-describedby", &hint_id)
                .gt()
                .push(&icon_named(ctx, &a.icon, "size-[1rem]"))
                .open("span")
                .gt()
                .text(&a.label)
                .open("span")
                .attr("id", &hint_id)
                .attr("class", "fc-menu-hint")
                .gt()
                .text(&a.disabled_reason)
                .close("span")
                .close("span")
                .close("button");
        } else if !a.href.is_empty() {
            b.open("a")
                .url_attr("href", &a.href)
                .attr("class", context_item_classes(a))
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
                .attr("class", context_item_classes(a))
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
    b.finish()
}

const CONTEXT_OPEN_ATTR: &str = "data-on:contextmenu__prevent";

/// Opens the menu where the pointer is, kept 8px inside the viewport, and focuses its first item.
/// An event from the keyboard has no pointer position, so the menu goes under the element the
/// event came from.
fn context_open_expr(menu: &str) -> String {
    format!(
        "const m = document.getElementById('{}'); const r = evt.target.getBoundingClientRect(); const x = evt.clientX || r.left; const y = evt.clientY || r.bottom; m.matches(':popover-open') || m.showPopover(); m.style.left = Math.max(8, Math.min(x, window.innerWidth - m.offsetWidth - 8)) + 'px'; m.style.top = Math.max(8, Math.min(y, window.innerHeight - m.offsetHeight - 8)) + 'px'; const f = m.querySelector('a, button'); f && f.focus()",
        validate_id(menu)
    )
}

/// Returns the one attribute (`data-on:contextmenu__prevent`) that opens the context menu with
/// id `menu` on the element it is put on: for an element that cannot be wrapped in a
/// [`context_region`], such as a table row (its `attrs`).
#[must_use]
pub fn open_context_menu(menu: &str) -> Attrs {
    Attrs::new().set(CONTEXT_OPEN_ATTR, context_open_expr(menu))
}

/// Props for [`context_region`] (`context-menu.md`, the region).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContextRegionProps {
    /// Id of the [`context_menu`] to open (required, id-safe: it is written into the expression).
    #[serde(default)]
    pub menu: String,
    /// CSS classes on the `<div>`.
    #[serde(default)]
    pub class: String,
    /// Extra HTML attributes spread onto the `<div>`.
    #[serde(default)]
    pub attrs: Attrs,
}

/// Renders the region (`context-menu.md`): the content, in a `<div>` on which the secondary
/// button (or the context-menu key) opens the menu.
#[must_use]
pub fn context_region(_ctx: &RenderCtx, p: &ContextRegionProps, slot: &Html) -> Html {
    let mut b = HtmlBuf::new();
    b.open("div")
        .opt_attr("class", &p.class)
        .attr(CONTEXT_OPEN_ATTR, &context_open_expr(&p.menu))
        .spread_attrs(&p.attrs)
        .gt()
        .push(slot)
        .close("div");
    b.finish()
}

/// One item of a [`command_palette`] (`command-palette.md`, "item").
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommandItem {
    /// The item's text.
    #[serde(default)]
    pub label: String,
    /// Makes the item a link; without it the item is a button whose action is in `attrs`.
    #[serde(default)]
    pub href: String,
    /// Lucide icon name.
    #[serde(default)]
    pub icon: String,
    /// A short note at the right (the section, a shortcut).
    #[serde(default)]
    pub hint: String,
    /// Further words the item is found by.
    #[serde(default)]
    pub keywords: String,
    /// Extra HTML attributes spread onto the link or button.
    #[serde(default)]
    pub attrs: Attrs,
}

impl CommandItem {
    fn filter_text(&self) -> String {
        if self.keywords.is_empty() {
            self.label.to_lowercase()
        } else {
            format!(
                "{} {}",
                self.label.to_lowercase(),
                self.keywords.to_lowercase()
            )
        }
    }
}

/// A group of items of a [`command_palette`]; a group without a `label` has no heading.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommandGroup {
    /// The group's heading.
    #[serde(default)]
    pub label: String,
    /// The group's items, in the order given.
    #[serde(default)]
    pub items: Vec<CommandItem>,
}

/// Props for [`command_palette`] and [`command_palette_list`] (`command-palette.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommandPaletteProps {
    /// Dialog id (required, id-safe); `{id}-list` and `{id}-g{n}` derive from it.
    #[serde(default)]
    pub id: String,
    /// CamelCase Datastar signal holding the search text (required, unique per page).
    #[serde(default)]
    pub signal: String,
    /// The dialog's accessible name (defaults from the catalog).
    #[serde(default)]
    pub label: String,
    /// The search box's placeholder and accessible name (defaults from the catalog).
    #[serde(default)]
    pub placeholder: String,
    /// The groups, in the order given.
    #[serde(default)]
    pub groups: Vec<CommandGroup>,
    /// Shown when nothing matches (defaults from the catalog).
    #[serde(default)]
    pub empty_text: String,
    /// Leaves out the Ctrl+K / ⌘K listener.
    #[serde(default)]
    pub no_shortcut: bool,
    /// Extra HTML attributes spread onto the search input (a server search).
    #[serde(default)]
    pub input_attrs: Attrs,
}

const COMMAND_SHORTCUT_EXPR: &str = "if ((evt.metaKey || evt.ctrlKey) && evt.key.toLowerCase() === 'k') { evt.preventDefault(); el.open ? el.close() : el.showModal() }";

/// Moves between the visible items with the arrow keys and activates the first one on Enter in
/// the search box.
const COMMAND_KEY_EXPR: &str = "const items = [...el.querySelectorAll('.fc-command-item')].filter(i => i.style.display !== 'none'); const at = items.indexOf(document.activeElement); if (evt.key === 'ArrowDown') { evt.preventDefault(); (items[at + 1] || items[0])?.focus() } else if (evt.key === 'ArrowUp') { evt.preventDefault(); (at > 0 ? items[at - 1] : el.querySelector('.fc-command-input')).focus() } else if (evt.key === 'Enter' && evt.target.matches('.fc-command-input')) { evt.preventDefault(); items[0]?.click() }";

/// Closes the palette on a click on the mask or on an item.
const COMMAND_CLICK_EXPR: &str =
    "(evt.target === el || evt.target.closest('.fc-command-item')) && el.close()";

impl CommandPaletteProps {
    fn query(&self) -> String {
        format!("${}.trim()", validate_signal(&self.signal))
    }

    fn any_match(&self) -> String {
        format!(
            "[...el.parentElement.querySelectorAll('[data-filter-text]')].some(o => o.dataset.filterText.includes({}.toLowerCase()))",
            self.query()
        )
    }

    fn item_show(&self) -> String {
        let q = self.query();
        format!("!{q} || el.dataset.filterText.includes({q}.toLowerCase())")
    }

    fn group_show(&self) -> String {
        format!("!{} || {}", self.query(), self.any_match())
    }

    fn empty_show(&self) -> String {
        format!("{} && !{}", self.query(), self.any_match())
    }
}

fn text_or(ctx: &RenderCtx, value: &str, key: &str) -> String {
    if value.is_empty() {
        ctx.t(key)
    } else {
        value.to_owned()
    }
}

fn command_items(b: &mut HtmlBuf, ctx: &RenderCtx, item_show: &str, items: &[CommandItem]) {
    for it in items {
        let tag = if it.href.is_empty() { "button" } else { "a" };
        if it.href.is_empty() {
            b.open("button").attr("type", "button");
        } else {
            b.open("a").url_attr("href", &it.href);
        }
        b.attr("class", "fc-command-item")
            .attr("data-filter-text", &it.filter_text())
            .attr("data-show", item_show)
            .spread_attrs(&it.attrs)
            .gt();
        if !it.icon.is_empty() {
            b.push(&icon_named(ctx, &it.icon, "size-4"));
        }
        b.open("span")
            .attr("class", "fc-command-label")
            .gt()
            .text(&it.label)
            .close("span");
        if !it.hint.is_empty() {
            b.open("span")
                .attr("class", "fc-command-hint")
                .gt()
                .text(&it.hint)
                .close("span");
        }
        b.close(tag);
    }
}

fn write_command_list(b: &mut HtmlBuf, ctx: &RenderCtx, p: &CommandPaletteProps) {
    let id = validate_id(&p.id);
    let item_show = p.item_show();
    b.open("div")
        .attr("id", &format!("{id}-list"))
        .attr("class", "fc-command-list")
        .gt();
    for (i, g) in p.groups.iter().enumerate() {
        if g.label.is_empty() {
            b.open("div").gt();
        } else {
            let group_id = format!("{id}-g{i}");
            b.open("div")
                .attr("role", "group")
                .attr("aria-labelledby", &group_id)
                .gt();
            b.open("p")
                .attr("id", &group_id)
                .attr("class", "fc-command-heading")
                .attr("data-show", &p.group_show())
                .gt()
                .text(&g.label)
                .close("p");
        }
        command_items(b, ctx, &item_show, &g.items);
        b.close("div");
    }
    b.open("p")
        .attr("class", "fc-command-empty")
        .attr("style", "display: none")
        .attr("data-show", &p.empty_show())
        .gt()
        .text(&text_or(ctx, &p.empty_text, "kit.command.no_matches"))
        .close("p");
    b.close("div");
}

/// Renders the palette's list (`{id}-list`) alone: what the palette renders, and what the server
/// sends to patch a list it searches itself (`command-palette.md`, Behaviour c). Only `id`,
/// `signal`, `groups` and `empty_text` are read.
#[must_use]
pub fn command_palette_list(ctx: &RenderCtx, p: &CommandPaletteProps) -> Html {
    let mut b = HtmlBuf::new();
    write_command_list(&mut b, ctx, p);
    b.finish()
}

/// Renders a modal `<dialog>` with a search box over the application's destinations and global
/// actions (`command-palette.md`). Render one per page, in the layout, outside any form; open it
/// from a visible button with `open_modal(id)` as well as by the shortcut.
#[must_use]
pub fn command_palette(ctx: &RenderCtx, p: &CommandPaletteProps) -> Html {
    let id = validate_id(&p.id);
    let sig = validate_signal(&p.signal);
    let sig_attr = signal_attr(&p.signal);
    let placeholder = text_or(ctx, &p.placeholder, "kit.command.placeholder");

    let mut b = HtmlBuf::new();
    b.open("dialog")
        .attr("id", id)
        .attr("data-preserve-attr", "open")
        .attr("class", "fc-command")
        .attr("aria-label", &text_or(ctx, &p.label, "kit.command.label"))
        .attr(&format!("data-signals:{sig_attr}"), "''");
    if !p.no_shortcut {
        b.attr("data-on:keydown__window", COMMAND_SHORTCUT_EXPR);
    }
    b.attr("data-on:keydown", COMMAND_KEY_EXPR)
        .attr("data-on:click", COMMAND_CLICK_EXPR)
        .attr("data-on:close", &format!("${sig} = ''"))
        .gt();
    b.open("div").attr("class", "fc-command-panel").gt();
    b.open("div").attr("class", "fc-command-search").gt();
    b.push(&icon_named(ctx, "search", "size-4"));
    b.open("input")
        .attr("type", "search")
        .attr("class", "fc-command-input")
        .attr("placeholder", &placeholder)
        .attr("aria-label", &placeholder)
        .attr("autocomplete", "off")
        .bool_attr("autofocus", true)
        .bool_attr(&format!("data-bind:{sig_attr}"), true)
        .spread_attrs(&p.input_attrs)
        .gt();
    b.close("div");
    write_command_list(&mut b, ctx, p);
    b.close("div").close("dialog");
    b.finish()
}

fn deserialize_opt_instant<'de, D>(deserializer: D) -> Result<Option<Timestamp>, D::Error>
where
    D: Deserializer<'de>,
{
    match Option::<String>::deserialize(deserializer)? {
        None => Ok(None),
        Some(s) if s.is_empty() => Ok(None),
        Some(s) => seroni_core::parse_instant(&s)
            .map(Some)
            .map_err(de::Error::custom),
    }
}

/// One entry of a [`timeline`] (`timeline.md`, "entry").
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineItem {
    /// Names the entry's body in the `bodies` given to [`timeline`].
    #[serde(default)]
    pub value: String,
    /// What happened.
    #[serde(default)]
    pub title: String,
    /// When it happened; `None` shows no time.
    #[serde(default, deserialize_with = "deserialize_opt_instant")]
    pub at: Option<Timestamp>,
    /// Shows the date without the time.
    #[serde(default)]
    pub date_only: bool,
    /// Who or what did it.
    #[serde(default)]
    pub meta: String,
    /// Optional further line of text.
    #[serde(default)]
    pub description: String,
    /// Lucide icon name shown in the marker.
    #[serde(default)]
    pub icon: String,
    /// Marker colour (`default`, `success`, `info`, `warn` or `danger`; defaults to `default`).
    #[serde(default)]
    pub tone: String,
}

const TIMELINE_TONES: [&str; 5] = ["default", "success", "info", "warn", "danger"];

/// Props for [`timeline`] (`timeline.md`). The entries are rendered in the order given.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineProps {
    /// The list's `aria-label`.
    #[serde(default)]
    pub label: String,
    /// The entries: the caller decides newest first or oldest first.
    #[serde(default)]
    pub items: Vec<TimelineItem>,
    /// Extra CSS classes on the root.
    #[serde(default)]
    pub class: String,
}

/// Renders what happened to one record, in order (`timeline.md`). `bodies` holds further content
/// per entry, by the entry's `value`.
#[must_use]
pub fn timeline(ctx: &RenderCtx, p: &TimelineProps, bodies: &BTreeMap<String, Html>) -> Html {
    let mut b = HtmlBuf::new();
    b.open("ol")
        .attr("class", &cx(&["fc-timeline", &p.class]))
        .opt_attr("aria-label", &p.label)
        .gt();
    for it in &p.items {
        let tone = one_of("timeline tone", &it.tone, "default", &TIMELINE_TONES);
        b.open("li").attr("class", "fc-timeline-item");
        if tone != "default" {
            b.attr("data-tone", tone);
        }
        b.gt();
        b.open("span")
            .attr("class", "fc-timeline-marker")
            .attr("aria-hidden", "true")
            .gt();
        if !it.icon.is_empty() {
            b.push(&icon_named(ctx, &it.icon, "size-4"));
        }
        b.close("span");
        b.open("div").attr("class", "fc-timeline-content").gt();
        b.open("p")
            .attr("class", "fc-timeline-title")
            .gt()
            .text(&it.title)
            .close("p");
        if it.at.is_some() || !it.meta.is_empty() {
            b.open("p").attr("class", "fc-timeline-meta").gt();
            if it.at.is_some() {
                b.push(&local_time(
                    ctx,
                    &LocalTimeProps {
                        at: it.at,
                        date_only: it.date_only,
                        empty: String::new(),
                    },
                ));
                if !it.meta.is_empty() {
                    b.text(" · ");
                }
            }
            b.text(&it.meta).close("p");
        }
        if !it.description.is_empty() {
            b.open("p")
                .attr("class", "fc-timeline-description")
                .gt()
                .text(&it.description)
                .close("p");
        }
        if !it.value.is_empty()
            && let Some(body) = bodies.get(&it.value)
        {
            b.open("div")
                .attr("class", "fc-timeline-body")
                .gt()
                .push(body)
                .close("div");
        }
        b.close("div").close("li");
    }
    b.close("ol");
    b.finish()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx() -> RenderCtx {
        RenderCtx::default()
    }

    #[test]
    #[should_panic(expected = "unknown orientation \"diagonal\"")]
    fn an_unknown_stepper_orientation_is_refused() {
        let p = StepperProps {
            orientation: "diagonal".to_owned(),
            ..Default::default()
        };
        let _html = stepper(&ctx(), &p);
    }

    #[test]
    #[should_panic(expected = "unknown timeline tone \"loud\"")]
    fn an_unknown_timeline_tone_is_refused() {
        let p = TimelineProps {
            items: vec![TimelineItem {
                title: "Created".to_owned(),
                tone: "loud".to_owned(),
                ..Default::default()
            }],
            ..Default::default()
        };
        let _html = timeline(&ctx(), &p, &BTreeMap::new());
    }

    #[test]
    #[should_panic(expected = "invalid element id")]
    fn a_context_menu_without_an_id_is_refused() {
        let _html = context_menu(&ctx(), &ContextMenuProps::default());
    }

    #[test]
    #[should_panic(expected = "invalid element id")]
    fn a_context_region_with_an_invalid_menu_id_is_refused() {
        let p = ContextRegionProps {
            menu: "x'); alert(1); ('".to_owned(),
            ..Default::default()
        };
        let _html = context_region(&ctx(), &p, &Html::empty());
    }

    #[test]
    #[should_panic(expected = "invalid element id")]
    fn open_context_menu_with_an_invalid_id_is_refused() {
        let _attrs = open_context_menu("bad id");
    }

    #[test]
    fn open_context_menu_is_the_one_attribute_of_the_region() {
        let attrs = open_context_menu("order-7-ctx");
        assert_eq!(attrs.map().len(), 1);
        let mut b = HtmlBuf::new();
        b.open("div").spread_attrs(&attrs).gt().close("div");
        let region = context_region(
            &ctx(),
            &ContextRegionProps {
                menu: "order-7-ctx".to_owned(),
                ..Default::default()
            },
            &Html::empty(),
        );
        assert_eq!(b.finish(), region);
    }

    #[test]
    #[should_panic(expected = "invalid element id")]
    fn a_tree_with_an_invalid_id_is_refused() {
        let p = TreeProps {
            id: "bad id".to_owned(),
            ..Default::default()
        };
        let _html = tree(&ctx(), &p);
    }

    #[test]
    #[should_panic(expected = "invalid element id")]
    fn a_tree_branch_with_an_invalid_group_id_is_refused() {
        let nodes = vec![TreeNode {
            label: "Beverages".to_owned(),
            branch: true,
            id: "7 children".to_owned(),
            ..Default::default()
        }];
        let _html = tree_items(&ctx(), &nodes);
    }

    #[test]
    #[should_panic(expected = "invalid signal name")]
    fn a_command_palette_with_an_invalid_signal_is_refused() {
        let p = CommandPaletteProps {
            id: "cmd".to_owned(),
            signal: "cmd-q".to_owned(),
            ..Default::default()
        };
        let _html = command_palette(&ctx(), &p);
    }

    #[test]
    #[should_panic(expected = "invalid element id")]
    fn a_command_palette_list_without_an_id_is_refused() {
        let p = CommandPaletteProps {
            signal: "cmdQ".to_owned(),
            ..Default::default()
        };
        let _html = command_palette_list(&ctx(), &p);
    }

    #[test]
    fn the_palette_holds_the_list_it_renders_alone() {
        let p = CommandPaletteProps {
            id: "cmd".to_owned(),
            signal: "cmdQ".to_owned(),
            groups: vec![CommandGroup {
                label: "Go to".to_owned(),
                items: vec![CommandItem {
                    label: "Orders".to_owned(),
                    href: "/orders".to_owned(),
                    keywords: "Sales".to_owned(),
                    ..Default::default()
                }],
            }],
            ..Default::default()
        };
        let list = command_palette_list(&ctx(), &p).into_string();
        assert!(list.starts_with("<div id=\"cmd-list\" class=\"fc-command-list\">"));
        assert!(list.contains("data-filter-text=\"orders sales\""));
        assert!(command_palette(&ctx(), &p).as_str().contains(&list));
    }

    #[test]
    fn tree_items_are_the_items_of_the_tree() {
        let nodes = vec![
            TreeNode {
                label: "Western Cape".to_owned(),
                children: vec![TreeNode {
                    label: "Epping".to_owned(),
                    href: "/sites/epping".to_owned(),
                    current: true,
                    ..Default::default()
                }],
                ..Default::default()
            },
            TreeNode {
                label: "Unassigned".to_owned(),
                ..Default::default()
            },
        ];
        let items = tree_items(&ctx(), &nodes).into_string();
        assert!(items.starts_with("<li><details class=\"fc-tree-branch\" open>"));
        let whole = tree(
            &ctx(),
            &TreeProps {
                nodes,
                ..Default::default()
            },
        );
        assert_eq!(
            whole.as_str(),
            format!("<ul class=\"fc-tree\">{items}</ul>")
        );
    }
}
