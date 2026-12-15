//! Searchable single-choice select component in link mode or form (radio) mode
//! (`ui-kit/components/search-select.md`).

use serde::Deserialize;
use seroni_i18n::args;

use crate::html::{
    AttrValue, Attrs, Html, HtmlBuf, RenderCtx, cx, signal_attr, validate_id, validate_signal,
};
use crate::kit::common::{SelectOption, or_default};
use crate::kit::multiselect::multi_select_filter_text;

const CHOOSE_EXPR: &str = "const d = el.closest('details'); d.querySelector('.fc-multiselect-summary').textContent = el.textContent; d.querySelectorAll('[role=option]').forEach(o => o.setAttribute('aria-selected', o === el)); d.open = false";

const TOGGLE_EXPR: &str = "el.open && el.querySelector('.fc-multiselect-search').focus()";

const FORM_CHANGE_EXPR: &str = "if (evt.target.matches('input[type=radio]')) { const r = el.querySelector('.fc-multiselect-options input:checked'); el.querySelector('.fc-multiselect-summary').textContent = r && r.value ? r.nextElementSibling.textContent : el.dataset.placeholder; if (!evt.target.matches(':focus-visible')) el.open = false }";

const INVALID_EXPR: &str = "el.open = true";

/// Returns the summary element id (`"{id}-summary"`) of a search select.
#[must_use]
pub fn search_select_summary_id(id: &str) -> String {
    format!("{}-summary", validate_id(id))
}

/// Props for [`search_select`] (`search-select.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchSelectProps {
    /// Root id prefix; derives `{id}-field`, `{id}-label`, `{id}-summary`, `{id}-options`.
    #[serde(default)]
    pub id: String,
    /// Accessible (and, when not `embedded`, visible) label text.
    #[serde(default)]
    pub label: String,
    /// Options shown in the order given.
    #[serde(default)]
    pub options: Vec<SelectOption>,
    /// Currently selected option value.
    #[serde(default)]
    pub selected: String,
    /// URL template for link mode where `{value}` is replaced with each option's value (unused in form mode).
    #[serde(default)]
    pub href: String,
    /// When non-empty, enables form mode (options render as `<input type="radio">` sharing this name).
    #[serde(default)]
    pub name: String,
    /// Marks the radio group as required (form mode only).
    #[serde(default)]
    pub required: bool,
    /// Disables the select and radios (form mode only).
    #[serde(default)]
    pub disabled: bool,
    /// Sets `aria-invalid="true"` on the summary trigger (form mode only).
    #[serde(default)]
    pub invalid: bool,
    /// Sets `aria-describedby` on the summary trigger (form mode only).
    #[serde(default)]
    pub described_by: String,
    /// Trigger text shown when nothing is selected (and none-radio label in optional form mode).
    #[serde(default)]
    pub placeholder: String,
    /// CamelCase Datastar signal holding the search query (required).
    #[serde(default)]
    pub signal: String,
    /// Message shown when `options` is empty (defaults to `kit.search_select.no_options`).
    #[serde(default)]
    pub empty_text: String,
    /// Drops the `.fc-form-field` wrapper and visually hides the label; `class` moves to `<details>`.
    #[serde(default)]
    pub embedded: bool,
    /// Extra attributes applied to every option link (link mode) or radio input (form mode).
    #[serde(default)]
    pub option_attrs: Attrs,
    /// Extra CSS classes on the outer `.fc-form-field` wrapper (or on `<details>` when `embedded`).
    #[serde(default)]
    pub class: String,
}

impl SearchSelectProps {
    /// Returns the trigger summary text: the selected option's label, or `placeholder`.
    #[must_use]
    pub fn summary(&self) -> &str {
        if let Some(opt) = self.options.iter().find(|o| o.value == self.selected) {
            &opt.label
        } else {
            &self.placeholder
        }
    }

    fn is_form(&self) -> bool {
        !self.name.is_empty()
    }

    fn has_selected(&self) -> bool {
        self.options.iter().any(|o| o.value == self.selected)
    }

    fn show_none(&self) -> bool {
        self.is_form() && !self.placeholder.is_empty() && !self.required
    }

    fn filter_expr(&self) -> String {
        let sig = validate_signal(&self.signal);
        format!("!${sig}.trim() || el.dataset.filterText.includes(${sig}.trim().toLowerCase())")
    }

    fn empty_expr(&self) -> String {
        let sig = validate_signal(&self.signal);
        format!(
            "${sig}.trim() && ![...el.parentElement.querySelectorAll('[data-filter-text]')].some(o => o.dataset.filterText.includes(${sig}.trim().toLowerCase()))"
        )
    }

    fn label_class(&self) -> &'static str {
        if self.embedded {
            "fc-sr-only"
        } else {
            "fc-field-label"
        }
    }

    fn details_class(&self) -> String {
        let mut c = String::from("fc-multiselect");
        if self.is_form() && self.disabled {
            c.push_str(" fc-multiselect-disabled");
        }
        if self.embedded {
            cx(&[&c, &self.class])
        } else {
            c
        }
    }

    fn link_option_attrs(&self, o: &SelectOption) -> Attrs {
        let mut attrs = Attrs::new()
            .set("data-filter-text", multi_select_filter_text(o))
            .set("data-show", self.filter_expr())
            .set("data-on:click", CHOOSE_EXPR);
        for (k, v) in self.option_attrs.map() {
            if k == "data-on:click__prevent"
                && let AttrValue::Str(s) = v
            {
                attrs.0.remove("data-on:click");
                attrs.insert(k.clone(), format!("{CHOOSE_EXPR}; {s}"));
                continue;
            }
            attrs.insert(k.clone(), v.clone());
        }
        attrs
    }
}

/// Renders a searchable single-choice select in link mode or form mode (`search-select.md`).
#[must_use]
pub fn search_select(ctx: &RenderCtx, p: &SearchSelectProps) -> Html {
    let mut b = HtmlBuf::new();
    let id = validate_id(&p.id);
    if p.embedded {
        write_body(&mut b, ctx, p, id);
    } else {
        let field_cls = cx(&["fc-form-field", &p.class]);
        b.open("div")
            .attr("id", &format!("{id}-field"))
            .attr("class", &field_cls)
            .gt();
        write_body(&mut b, ctx, p, id);
        b.close("div");
    }
    b.finish()
}

fn write_body(b: &mut HtmlBuf, ctx: &RenderCtx, p: &SearchSelectProps, id: &str) {
    let sig_attr = signal_attr(&p.signal);
    let filter_expr = p.filter_expr();
    let empty_expr = p.empty_expr();
    let search_placeholder = ctx.t("kit.search_select.search");
    let search_aria = ctx.t_args(
        "kit.search_select.search_for",
        &args([("label", p.label.as_str())]),
    );

    b.open("span")
        .attr("id", &format!("{id}-label"))
        .attr("class", p.label_class())
        .gt()
        .text(&p.label)
        .close("span");

    b.open("details")
        .attr("class", &p.details_class())
        .attr("data-on:toggle", TOGGLE_EXPR);
    if p.is_form() {
        b.attr("data-placeholder", &p.placeholder)
            .attr("data-on:change", FORM_CHANGE_EXPR);
        if p.required {
            b.attr("data-on:invalid__capture", INVALID_EXPR);
        }
    }
    b.gt();

    b.open("summary")
        .attr("class", "fc-select fc-multiselect-trigger")
        .attr("aria-labelledby", &format!("{id}-label {id}-summary"));
    if p.is_form() {
        if p.disabled {
            b.attr("aria-disabled", "true").attr("tabindex", "-1");
        }
        if p.invalid {
            b.attr("aria-invalid", "true");
        }
        b.opt_attr("aria-describedby", &p.described_by);
    }
    b.gt();
    b.open("span")
        .attr("id", &search_select_summary_id(id))
        .attr("class", "fc-multiselect-summary")
        .gt()
        .text(p.summary())
        .close("span");
    b.close("summary");

    b.open("div")
        .attr("class", "fc-multiselect-panel")
        .attr(&format!("data-signals:{sig_attr}"), "''")
        .gt();
    b.open("input")
        .attr("type", "search")
        .attr("class", "fc-input fc-multiselect-search")
        .attr("placeholder", &search_placeholder)
        .attr("aria-label", &search_aria)
        .attr("autocomplete", "off")
        .bool_attr(&format!("data-bind:{sig_attr}"), true)
        .gt();

    if p.is_form() {
        b.open("div")
            .attr("id", &format!("{id}-options"))
            .attr("class", "fc-multiselect-options")
            .attr("role", "radiogroup")
            .attr("aria-labelledby", &format!("{id}-label"))
            .gt();
        if p.show_none() {
            b.open("label").attr("class", "fc-multiselect-option").gt();
            b.open("input")
                .attr("type", "radio")
                .attr("class", "fc-multiselect-radio")
                .attr("name", &p.name)
                .attr("value", "")
                .bool_attr("checked", !p.has_selected())
                .bool_attr("disabled", p.disabled)
                .spread_attrs(&p.option_attrs)
                .gt();
            b.open("span").gt().text(&p.placeholder).close("span");
            b.close("label");
        }
        if p.options.is_empty() {
            let default_empty = ctx.t("kit.search_select.no_options");
            b.open("p")
                .attr("class", "fc-multiselect-empty")
                .gt()
                .text(or_default(&p.empty_text, &default_empty))
                .close("p");
        }
        for o in &p.options {
            b.open("label")
                .attr("class", "fc-multiselect-option")
                .attr("data-filter-text", &multi_select_filter_text(o))
                .attr("data-show", &filter_expr)
                .gt();
            b.open("input")
                .attr("type", "radio")
                .attr("class", "fc-multiselect-radio")
                .attr("name", &p.name)
                .attr("value", &o.value)
                .bool_attr("checked", o.value == p.selected)
                .bool_attr("required", p.required)
                .bool_attr("disabled", p.disabled)
                .spread_attrs(&p.option_attrs)
                .gt();
            b.open("span").gt().text(&o.label).close("span");
            b.close("label");
        }
        if !p.options.is_empty() {
            b.open("p")
                .attr("class", "fc-multiselect-empty")
                .attr("style", "display: none")
                .attr("data-show", &empty_expr)
                .gt()
                .text(&ctx.t("kit.search_select.no_matches"))
                .close("p");
        }
        b.close("div");
    } else {
        b.open("div")
            .attr("id", &format!("{id}-options"))
            .attr("class", "fc-multiselect-options")
            .attr("role", "listbox")
            .attr("aria-labelledby", &format!("{id}-label"))
            .gt();
        if p.options.is_empty() {
            let default_empty = ctx.t("kit.search_select.no_options");
            b.open("p")
                .attr("class", "fc-multiselect-empty")
                .gt()
                .text(or_default(&p.empty_text, &default_empty))
                .close("p");
        }
        for o in &p.options {
            let href = p.href.replace("{value}", &o.value);
            let opt_attrs = p.link_option_attrs(o);
            b.open("a")
                .attr("class", "fc-multiselect-option")
                .attr("role", "option")
                .url_attr("href", &href)
                .attr(
                    "aria-selected",
                    if o.value == p.selected {
                        "true"
                    } else {
                        "false"
                    },
                )
                .spread_attrs(&opt_attrs)
                .gt()
                .text(&o.label)
                .close("a");
        }
        if !p.options.is_empty() {
            b.open("p")
                .attr("class", "fc-multiselect-empty")
                .attr("style", "display: none")
                .attr("data-show", &empty_expr)
                .gt()
                .text(&ctx.t("kit.search_select.no_matches"))
                .close("p");
        }
        b.close("div");
    }

    b.close("div");
    b.close("details");
}
