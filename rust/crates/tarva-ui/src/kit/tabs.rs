//! Client-side Datastar tabs component (`ui-kit/components/tabs.md`).

use std::collections::BTreeMap;

use serde::Deserialize;

use crate::html::{Html, HtmlBuf, RenderCtx, cx, signal_attr, validate_id, validate_signal};

const TAB_TRIGGER_CLASSES: &str = "inline-flex shrink-0 cursor-pointer items-center justify-center gap-2 rounded-md px-3 py-1.5 text-sm font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background text-muted-foreground hover:bg-foreground/5 hover:text-foreground aria-[current=page]:bg-foreground/10 aria-[current=page]:text-foreground aria-[current=page]:hover:bg-foreground/10";

/// One trigger item of [`tabs`] or [`crate::kit::tablist::tab_list`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TabItem {
    /// Element id fragment (`[A-Za-z][A-Za-z0-9_-]*`) used in panel ids and Datastar expressions.
    #[serde(default)]
    pub value: String,
    /// Visible tab trigger label.
    #[serde(default)]
    pub label: String,
}

/// Props for [`tabs`] (`tabs.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TabsProps {
    /// CamelCase Datastar signal name holding the selected tab value.
    #[serde(default)]
    pub signal: String,
    /// Ordered tab items.
    #[serde(default)]
    pub tabs: Vec<TabItem>,
    /// Initially selected tab value (defaults to the first tab).
    #[serde(default)]
    pub selected: String,
    /// Extra CSS classes on the trigger list wrapper.
    #[serde(default)]
    pub list_class: String,
    /// Extra CSS classes on the root container.
    #[serde(default)]
    pub class: String,
}

impl TabsProps {
    fn selected(&self) -> &str {
        if !self.selected.is_empty() {
            validate_id(&self.selected)
        } else if let Some(first) = self.tabs.first() {
            validate_id(&first.value)
        } else {
            ""
        }
    }
}

/// Renders link-style client tabs with one panel per tab (`tabs.md`).
#[must_use]
pub fn tabs(_ctx: &RenderCtx, p: &TabsProps, panels: &BTreeMap<String, Html>) -> Html {
    let sig = validate_signal(&p.signal);
    let sig_attr = signal_attr(&p.signal);
    let selected = p.selected();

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

    b.open("div").attr("class", &list_cls).gt();
    for t in &p.tabs {
        let val = validate_id(&t.value);
        let panel_id = format!("{sig}-{val}");
        let href = format!("#{panel_id}");
        let is_expr = format!("${sig} === '{val}'");
        let aria_current_expr = format!("{is_expr} && 'page'");
        let click_expr = format!("${sig} = '{val}'");
        b.open("a")
            .attr("href", &href)
            .attr("class", TAB_TRIGGER_CLASSES)
            .attr("data-attr:aria-current", &aria_current_expr)
            .attr("data-on:click__prevent", &click_expr)
            .gt()
            .text(&t.label)
            .close("a");
    }
    b.close("div");

    for t in &p.tabs {
        let val = validate_id(&t.value);
        let panel_id = format!("{sig}-{val}");
        let is_expr = format!("${sig} === '{val}'");
        b.open("div")
            .attr("id", &panel_id)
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
