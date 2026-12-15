//! Form section, autocomplete, and date-range components
//! (`ui-kit/components/form-section.md`, `autocomplete.md`, `date-range.md`).

use serde::Deserialize;

use crate::html::{Attrs, Html, HtmlBuf, RenderCtx, cx, validate_id, validate_path};
use crate::kit::common::{SelectOption, or_default};
use crate::kit::forms::INPUT_CLASSES;

/// Props for [`form_section`] (`form-section.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FormSectionProps {
    /// Section heading text.
    #[serde(default)]
    pub title: String,
    /// Optional subtitle shown beneath the heading.
    #[serde(default)]
    pub description: String,
    /// Adds `fc-danger-zone` (destructive heading color).
    #[serde(default)]
    pub danger: bool,
    /// Adds `fc-card` (bordered panel appearance).
    #[serde(default)]
    pub card: bool,
}

impl FormSectionProps {
    fn classes(&self) -> String {
        let mut c = String::from("fc-form-section");
        if self.danger {
            c.push_str(" fc-danger-zone");
        }
        if self.card {
            c.push_str(" fc-card");
        }
        c
    }
}

/// Renders a titled form/page section with an optional header `actions` slot and body `slot` (`form-section.md`).
#[must_use]
pub fn form_section(
    _ctx: &RenderCtx,
    p: &FormSectionProps,
    actions: Option<&Html>,
    slot: &Html,
) -> Html {
    let mut b = HtmlBuf::new();
    let cls = p.classes();
    b.open("section").attr("class", &cls).gt();
    b.open("header").attr("class", "fc-section-header").gt();
    b.open("div").gt();
    b.open("h3")
        .attr("class", "fc-section-title")
        .gt()
        .text(&p.title)
        .close("h3");
    if !p.description.is_empty() {
        b.open("p")
            .attr("class", "fc-section-description")
            .gt()
            .text(&p.description)
            .close("p");
    }
    b.close("div");
    if let Some(act) = actions {
        b.push(act);
    }
    b.close("header");
    b.open("div")
        .attr("class", "fc-section-body")
        .gt()
        .push(slot)
        .close("div");
    b.close("section");
    b.finish()
}

/// Returns the `<datalist>` element id (`"{id}-options"`) for an autocomplete input.
#[must_use]
pub fn autocomplete_list_id(id: &str) -> String {
    format!("{}-options", validate_id(id))
}

/// Props for [`autocomplete`] (`autocomplete.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AutocompleteProps {
    /// Element id (required, must be id-safe).
    #[serde(default)]
    pub id: String,
    /// Form field name.
    #[serde(default)]
    pub name: String,
    /// Initial input value.
    #[serde(default)]
    pub value: String,
    /// Placeholder text.
    #[serde(default)]
    pub placeholder: String,
    /// Local search endpoint path (without query string) fetched on debounced input.
    #[serde(default)]
    pub source: String,
    /// Initial suggestion options rendered in the `<datalist>`.
    #[serde(default)]
    pub options: Vec<SelectOption>,
    /// Marks the input as required.
    #[serde(default)]
    pub required: bool,
    /// Disables the input (and suppresses the live search handler).
    #[serde(default)]
    pub disabled: bool,
    /// Sets `aria-invalid="true"`.
    #[serde(default)]
    pub invalid: bool,
    /// Id(s) of the error/help text (`aria-describedby`).
    #[serde(default)]
    pub described_by: String,
    /// Extra CSS classes on the `<input>`.
    #[serde(default)]
    pub class: String,
    /// Extra HTML attributes spread onto the `<input>`.
    #[serde(default)]
    pub attrs: Attrs,
}

/// Renders an `<input list>` paired with its `<datalist>` of suggestions (`autocomplete.md`).
#[must_use]
pub fn autocomplete(ctx: &RenderCtx, p: &AutocompleteProps) -> Html {
    let mut b = HtmlBuf::new();
    let id = validate_id(&p.id);
    let list_id = autocomplete_list_id(id);
    let cls = cx(&[INPUT_CLASSES, &p.class]);
    b.open("input")
        .attr("type", "text")
        .attr("class", &cls)
        .attr("id", id)
        .opt_attr("name", &p.name)
        .opt_attr("value", &p.value)
        .opt_attr("placeholder", &p.placeholder)
        .attr("list", &list_id)
        .attr("autocomplete", "off")
        .bool_attr("required", p.required)
        .bool_attr("disabled", p.disabled);
    if p.invalid {
        b.attr("aria-invalid", "true");
    }
    b.opt_attr("aria-describedby", &p.described_by);
    if !p.disabled && !p.source.is_empty() {
        let expr = format!(
            "@get('{}?list={list_id}&q=' + encodeURIComponent(el.value))",
            validate_path(&p.source)
        );
        b.attr("data-on:input__debounce.300ms", &expr);
    }
    b.spread_attrs(&p.attrs).gt();
    b.push(&autocomplete_options(
        ctx,
        &AutocompleteOptionsProps {
            id: list_id,
            options: p.options.clone(),
        },
    ));
    b.finish()
}

/// Props for [`autocomplete_options`] (`autocomplete.md`, `autocomplete-options` part).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AutocompleteOptionsProps {
    /// `<datalist>` element id (`"{input-id}-options"`).
    #[serde(default)]
    pub id: String,
    /// Options rendered inside the `<datalist>`.
    #[serde(default)]
    pub options: Vec<SelectOption>,
}

/// Renders the `<datalist>` part for an autocomplete control (`autocomplete.md`).
#[must_use]
pub fn autocomplete_options(_ctx: &RenderCtx, p: &AutocompleteOptionsProps) -> Html {
    let mut b = HtmlBuf::new();
    let id = validate_id(&p.id);
    b.open("datalist").attr("id", id).gt();
    for o in &p.options {
        b.open("option")
            .attr("value", &o.value)
            .gt()
            .text(&o.label)
            .close("option");
    }
    b.close("datalist");
    b.finish()
}

/// Props for [`date_range`] (`date-range.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DateRangeProps {
    /// Root element id; derives `{id}-label`, `{id}-from`, `{id}-to`.
    #[serde(default)]
    pub id: String,
    /// Group label text.
    #[serde(default)]
    pub label: String,
    /// Name of the start-date input (defaults to `"from"`).
    #[serde(default)]
    pub from_name: String,
    /// Name of the end-date input (defaults to `"to"`).
    #[serde(default)]
    pub to_name: String,
    /// Initial start date (`YYYY-MM-DD`).
    #[serde(default)]
    pub from: String,
    /// Initial end date (`YYYY-MM-DD`).
    #[serde(default)]
    pub to: String,
    /// Accessible label for the start-date input (defaults to `kit.date_range.from`).
    #[serde(default)]
    pub from_label: String,
    /// Accessible label for the end-date input (defaults to `kit.date_range.to`).
    #[serde(default)]
    pub to_label: String,
    /// Extra HTML attributes spread onto both `<input type="date">` elements.
    #[serde(default)]
    pub attrs: Attrs,
}

fn bound_expr(bound: &str, other_id: &str) -> String {
    format!(
        "el.{bound} = document.getElementById('{}').value",
        validate_id(other_id)
    )
}

/// Renders a whole-day date range as two linked native `<input type="date">` controls (`date-range.md`).
#[must_use]
pub fn date_range(ctx: &RenderCtx, p: &DateRangeProps) -> Html {
    let mut b = HtmlBuf::new();
    let id = validate_id(&p.id);
    let label_id = format!("{id}-label");
    let from_id = format!("{id}-from");
    let to_id = format!("{id}-to");
    let default_from_label = ctx.t("kit.date_range.from");
    let default_to_label = ctx.t("kit.date_range.to");

    b.open("div")
        .attr("id", id)
        .attr("class", "fc-form-field")
        .attr("role", "group")
        .attr("aria-labelledby", &label_id)
        .gt();
    b.open("span")
        .attr("id", &label_id)
        .attr("class", "fc-field-label")
        .gt()
        .text(&p.label)
        .close("span");
    b.open("div").attr("class", "flex items-center gap-2").gt();

    b.open("input")
        .attr("type", "date")
        .attr("id", &from_id)
        .attr("name", or_default(&p.from_name, "from"))
        .attr("class", "fc-input min-w-0 flex-1")
        .attr("aria-label", or_default(&p.from_label, &default_from_label))
        .opt_attr("value", &p.from)
        .opt_attr("max", &p.to)
        .attr("data-on:focus", &bound_expr("max", &to_id))
        .spread_attrs(&p.attrs)
        .gt();

    b.open("span")
        .attr("class", "text-muted-foreground")
        .attr("aria-hidden", "true")
        .gt()
        .text("\u{2013}")
        .close("span");

    b.open("input")
        .attr("type", "date")
        .attr("id", &to_id)
        .attr("name", or_default(&p.to_name, "to"))
        .attr("class", "fc-input min-w-0 flex-1")
        .attr("aria-label", or_default(&p.to_label, &default_to_label))
        .opt_attr("value", &p.to)
        .opt_attr("min", &p.from)
        .attr("data-on:focus", &bound_expr("min", &from_id))
        .spread_attrs(&p.attrs)
        .gt();

    b.close("div");
    b.close("div");
    b.finish()
}
