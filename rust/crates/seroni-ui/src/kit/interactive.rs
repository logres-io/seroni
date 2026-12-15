//! Interactive toggle-group and native `<details>` accordion components
//! (`ui-kit/components/toggle.md`, `accordion.md`).

use std::collections::BTreeMap;

use serde::Deserialize;

use crate::html::{Attrs, Html, HtmlBuf, RenderCtx, cx, one_of, pick, validate_id};
use crate::kit::common::SelectOption;
use crate::kit::icon::icon_named;

const TOGGLE_BASE: &str = "inline-flex shrink-0 cursor-pointer items-center justify-center border border-transparent text-sm font-medium whitespace-nowrap transition-colors select-none text-muted-foreground hover:bg-foreground/5 hover:text-foreground has-[:checked]:bg-foreground/10 has-[:checked]:text-foreground has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-offset-2 has-[:focus-visible]:ring-offset-background has-[:disabled]:pointer-events-none has-[:disabled]:opacity-50";

const TOGGLE_KINDS: [&str; 2] = ["independent", "exclusive"];

const TOGGLE_SIZES: [(&str, &str); 3] = [
    ("sm", "h-8 gap-1.5 rounded-md px-2"),
    ("md", "h-9 gap-2 rounded-lg px-3"),
    ("lg", "h-10 gap-2 rounded-lg px-4"),
];

const ACCORDION_ROOT: &str = "w-full";
const ACCORDION_ITEM: &str = "group border-b border-border last:border-b-0 [interpolate-size:allow-keywords] [&::details-content]:h-0 [&::details-content]:overflow-hidden [&::details-content]:[transition:height_200ms_ease-out,content-visibility_200ms_allow-discrete] [&[open]::details-content]:h-auto";
const ACCORDION_TRIGGER: &str = "flex w-full cursor-pointer list-none items-center justify-between gap-4 py-4 text-left text-sm font-medium outline-none transition-colors hover:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background [&::-webkit-details-marker]:hidden";
const ACCORDION_CHEVRON: &str = "size-4 shrink-0 text-muted-foreground transition-transform duration-200 ease-out group-open:rotate-180";
const ACCORDION_CONTENT: &str = "pb-4 text-sm text-muted-foreground";

/// Props for [`toggle_group`] (`toggle.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ToggleGroupProps {
    /// Selection mode: `"independent"` (checkboxes, default) or `"exclusive"` (radios).
    #[serde(default)]
    pub kind: String,
    /// Control size: `"sm"`, `"md"` (default), or `"lg"`.
    #[serde(default)]
    pub size: String,
    /// Shared input `name` attribute.
    #[serde(default)]
    pub name: String,
    /// Toggle options.
    #[serde(default)]
    pub options: Vec<SelectOption>,
    /// Values initially checked.
    #[serde(default)]
    pub selected: Vec<String>,
    /// Extra attributes spread onto the outer group `<div>`.
    #[serde(default)]
    pub attrs: Attrs,
    /// Extra attributes spread onto each `<input>`.
    #[serde(default)]
    pub input_attrs: Attrs,
}

/// Renders a toggle group of checkbox or radio inputs (`toggle.md`). Validates `kind` and `size`
/// up front even when `options` is empty (contract section 3 rule 5).
#[must_use]
pub fn toggle_group(_ctx: &RenderCtx, p: &ToggleGroupProps) -> Html {
    let input_type = if one_of("toggle kind", &p.kind, "independent", &TOGGLE_KINDS) == "exclusive"
    {
        "radio"
    } else {
        "checkbox"
    };
    let size_class = pick("toggle size", &TOGGLE_SIZES, &p.size, "md");
    let label_class = cx(&[TOGGLE_BASE, size_class]);

    let mut b = HtmlBuf::new();
    b.open("div")
        .attr(
            "class",
            "inline-flex w-fit items-center gap-1 rounded-lg border border-border p-1",
        )
        .spread_attrs(&p.attrs)
        .gt();
    for o in &p.options {
        let checked = p.selected.iter().any(|s| s == &o.value);
        b.open("label")
            .attr("class", &label_class)
            .gt()
            .open("input")
            .attr("type", input_type)
            .attr("name", &p.name)
            .attr("value", &o.value)
            .attr("class", "sr-only")
            .bool_attr("checked", checked)
            .spread_attrs(&p.input_attrs)
            .gt()
            .text(&o.label)
            .close("label");
    }
    b.close("div");
    b.finish()
}

/// One collapsible section of an [`accordion`] (`accordion.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AccordionItem {
    /// Slot key (`[A-Za-z][A-Za-z0-9_-]*`) matching an entry in `panels`.
    #[serde(default)]
    pub value: String,
    /// Visible `<summary>` title text.
    #[serde(default)]
    pub title: String,
}

/// Props for [`accordion`] (`accordion.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AccordionProps {
    /// Native `<details name="...">` grouping for exclusive opening (empty = independent).
    #[serde(default)]
    pub name: String,
    /// Ordered accordion sections.
    #[serde(default)]
    pub items: Vec<AccordionItem>,
    /// `value` of the initially open item (empty = all closed).
    #[serde(default)]
    pub open: String,
    /// Extra CSS classes appended on the root `<div>`.
    #[serde(default)]
    pub class: String,
}

/// Renders an accordion of native `<details>` sections (`accordion.md`).
#[must_use]
pub fn accordion(ctx: &RenderCtx, p: &AccordionProps, panels: &BTreeMap<String, Html>) -> Html {
    let root_cls = cx(&[ACCORDION_ROOT, &p.class]);
    let mut b = HtmlBuf::new();
    b.open("div").attr("class", &root_cls).gt();

    for it in &p.items {
        let val = validate_id(&it.value);
        let is_open = !p.open.is_empty() && val == p.open;
        b.open("details")
            .attr("class", ACCORDION_ITEM)
            .opt_attr("name", &p.name)
            .bool_attr("open", is_open)
            .gt()
            .open("summary")
            .attr("class", ACCORDION_TRIGGER)
            .gt()
            .text(&it.title)
            .push(&icon_named(ctx, "chevron-down", ACCORDION_CHEVRON))
            .close("summary")
            .open("div")
            .attr("class", ACCORDION_CONTENT)
            .gt();
        if let Some(panel) = panels.get(val) {
            b.push(panel);
        }
        b.close("div").close("details");
    }

    b.close("div");
    b.finish()
}
