//! Accessible ARIA `tablist` / `tab` / `tabpanel` component with URL sync
//! (`ui-kit/components/tab-list.md`).

use std::collections::BTreeMap;

use serde::Deserialize;

use crate::html::{Html, HtmlBuf, RenderCtx, cx, signal_attr, validate_id, validate_signal};
use crate::kit::common::or_default;
use crate::kit::tabs::TabItem;

const TAB_LIST_TRIGGER_CLASSES: &str = "inline-flex shrink-0 cursor-pointer items-center justify-center gap-2 rounded-md px-3 py-1.5 text-sm font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background text-muted-foreground hover:bg-foreground/5 hover:text-foreground aria-selected:bg-foreground/10 aria-selected:text-foreground aria-selected:hover:bg-foreground/10";

const TAB_LIST_KEYS_EXPR: &str = "const t = [...el.querySelectorAll('[role=tab]')]; const i = t.indexOf(document.activeElement); const k = evt.key; const n = k === 'ArrowRight' ? (i + 1) % t.length : k === 'ArrowLeft' ? (i - 1 + t.length) % t.length : k === 'Home' ? 0 : k === 'End' ? t.length - 1 : -1; if (i >= 0 && n >= 0) { evt.preventDefault(); t[n].focus(); t[n].click() }";

/// Props for [`tab_list`] (`tab-list.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TabListProps {
    /// Element id prefix deriving `{id}-tab-{value}` and `{id}-panel-{value}`.
    #[serde(default)]
    pub id: String,
    /// CamelCase Datastar signal holding the selected tab value.
    #[serde(default)]
    pub signal: String,
    /// Accessible name (`aria-label`) for the tablist.
    #[serde(default)]
    pub label: String,
    /// Ordered tab items.
    #[serde(default)]
    pub tabs: Vec<TabItem>,
    /// Initially selected tab value (defaults to the first tab).
    #[serde(default)]
    pub selected: String,
    /// Query parameter synced in `location.href` (defaults to `"tab"`).
    #[serde(default)]
    pub param: String,
    /// Extra CSS classes on the `role="tablist"` wrapper.
    #[serde(default)]
    pub list_class: String,
    /// Extra CSS classes on the root container.
    #[serde(default)]
    pub class: String,
}

impl TabListProps {
    fn selected(&self) -> &str {
        if !self.selected.is_empty() {
            validate_id(&self.selected)
        } else if let Some(first) = self.tabs.first() {
            validate_id(&first.value)
        } else {
            ""
        }
    }

    fn param(&self) -> &str {
        validate_id(or_default(&self.param, "tab"))
    }

    fn tab_id(&self, value: &str) -> String {
        format!("{}-tab-{}", validate_id(&self.id), validate_id(value))
    }

    fn panel_id(&self, value: &str) -> String {
        format!("{}-panel-{}", validate_id(&self.id), validate_id(value))
    }
}

/// Renders an ARIA tablist with arrow-key navigation and URL query-parameter sync (`tab-list.md`).
#[must_use]
pub fn tab_list(_ctx: &RenderCtx, p: &TabListProps, panels: &BTreeMap<String, Html>) -> Html {
    let sig = validate_signal(&p.signal);
    let sig_attr = signal_attr(&p.signal);
    let selected = p.selected();
    let param = p.param();

    let root_cls = cx(&["flex flex-col gap-4", &p.class]);
    let list_cls = cx(&[
        "inline-flex w-fit items-center gap-1 rounded-lg border border-border p-1",
        &p.list_class,
    ]);
    let root_sig_attr = format!("data-signals:{sig_attr}");
    let root_sig_val = format!("'{selected}'");

    let mut b = HtmlBuf::new();
    b.open("div")
        .attr("class", &root_cls)
        .attr(&root_sig_attr, &root_sig_val)
        .gt();

    b.open("div")
        .attr("role", "tablist")
        .attr("aria-label", &p.label)
        .attr("class", &list_cls)
        .attr("data-on:keydown", TAB_LIST_KEYS_EXPR)
        .gt();

    for t in &p.tabs {
        let val = validate_id(&t.value);
        let tab_id = p.tab_id(val);
        let panel_id = p.panel_id(val);
        let href = format!("?{param}={val}");
        let is_selected = t.value == selected;
        let is_expr = format!("${sig} === '{val}'");
        let aria_selected_expr = format!("{is_expr} ? 'true' : 'false'");
        let tabindex_expr = format!("{is_expr} ? 0 : -1");
        let select_expr = format!(
            "${sig} = '{val}'; const u = new URL(location.href); u.searchParams.set('{param}', '{val}'); history.replaceState(null, '', u)"
        );

        b.open("a")
            .attr("role", "tab")
            .attr("id", &tab_id)
            .url_attr("href", &href)
            .attr("aria-controls", &panel_id)
            .attr("aria-selected", if is_selected { "true" } else { "false" })
            .attr("tabindex", if is_selected { "0" } else { "-1" })
            .attr("class", TAB_LIST_TRIGGER_CLASSES)
            .attr("data-attr:aria-selected", &aria_selected_expr)
            .attr("data-attr:tabindex", &tabindex_expr)
            .attr("data-on:click__prevent", &select_expr)
            .gt()
            .text(&t.label)
            .close("a");
    }
    b.close("div");

    for t in &p.tabs {
        let val = validate_id(&t.value);
        let tab_id = p.tab_id(val);
        let panel_id = p.panel_id(val);
        let is_expr = format!("${sig} === '{val}'");
        b.open("div")
            .attr("role", "tabpanel")
            .attr("id", &panel_id)
            .attr("aria-labelledby", &tab_id)
            .attr("tabindex", "0")
            .attr("data-show", &is_expr);
        if t.value != selected {
            b.attr("style", "display: none");
        }
        b.gt();
        if let Some(panel) = panels.get(&t.value) {
            b.push(panel);
        }
        b.close("div");
    }

    b.close("div");
    b.finish()
}
