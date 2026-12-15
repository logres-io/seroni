//! Multi-select disclosure checklist component (`ui-kit/components/multi-select.md`).

use serde::Deserialize;
use seroni_i18n::args;

use crate::html::{Attrs, Html, HtmlBuf, RenderCtx, cx, signal_attr, validate_id, validate_signal};
use crate::kit::common::{SelectOption, or_default};

const SUMMARY_EXPR: &str = "const c = [...el.querySelectorAll('.fc-multiselect-option input:checked')].map(i => i.nextElementSibling.textContent); el.querySelector('.fc-multiselect-summary').textContent = c.length === 0 ? el.dataset.placeholder : c.length <= +el.dataset.maxLabels ? c.join(', ') : el.dataset.manyLabel.replace('{0}', c.length)";

const REMOVE_CHIP_EXPR: &str = "const b = evt.target.closest('button'); if (b) { const d = el.closest('.fc-form-field').querySelector('details'); const i = [...d.querySelectorAll('input')].find(i => i.value === b.parentElement.dataset.value); i.checked = false; i.dispatchEvent(new Event('change', {bubbles: true})) }";

/// Returns the summary element id (`"{id}-summary"`) of a multi-select.
#[must_use]
pub fn multi_select_summary_id(id: &str) -> String {
    format!("{}-summary", validate_id(id))
}

/// Returns the options container id (`"{id}-options"`) of a multi-select.
#[must_use]
pub fn multi_select_options_id(id: &str) -> String {
    format!("{}-options", validate_id(id))
}

pub(crate) fn multi_select_filter_text(o: &SelectOption) -> String {
    if o.label == o.value {
        o.label.to_lowercase()
    } else {
        format!("{} {}", o.label, o.value).to_lowercase()
    }
}

/// Props for [`multi_select`] (`multi-select.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MultiSelectProps {
    /// Root id prefix; derives `{id}-field`, `{id}-label`, `{id}-summary`, `{id}-options`.
    #[serde(default)]
    pub id: String,
    /// Shared `name` attribute on every option checkbox.
    #[serde(default)]
    pub name: String,
    /// Visible field label text.
    #[serde(default)]
    pub label: String,
    /// Available checklist options.
    #[serde(default)]
    pub options: Vec<SelectOption>,
    /// Initially selected option values.
    #[serde(default)]
    pub selected: Vec<String>,
    /// Summary text shown when nothing is selected.
    #[serde(default)]
    pub placeholder: String,
    /// Maximum number of selected labels listed before falling back to `many_label` (defaults to `2`).
    #[serde(default)]
    pub max_labels: Option<i32>,
    /// Template shown when more than `max_labels` options are chosen (`{0}` is replaced by the count).
    #[serde(default)]
    pub many_label: String,
    /// Lists chosen options as removable chips beneath the trigger.
    #[serde(default)]
    pub chips: bool,
    /// Adds a client-side search box bound to `signal`.
    #[serde(default)]
    pub search: bool,
    /// CamelCase Datastar signal holding the search query (required when `search` is `true`).
    #[serde(default)]
    pub signal: String,
    /// Empty-state message when `options` is empty (defaults to `kit.multiselect.no_options`).
    #[serde(default)]
    pub empty_text: String,
    /// Renders the `<details>` disclosure open.
    #[serde(default)]
    pub open: bool,
    /// Extra HTML attributes spread onto every option `<input type="checkbox">`.
    #[serde(default)]
    pub option_attrs: Attrs,
    /// Id(s) of external description/error text (`aria-describedby` on the options group).
    #[serde(default)]
    pub described_by: String,
    /// Extra CSS classes on the outer `.fc-form-field` wrapper.
    #[serde(default)]
    pub class: String,
}

impl MultiSelectProps {
    fn is_checked(&self, value: &str) -> bool {
        self.selected.iter().any(|s| s == value)
    }

    fn max_labels_resolved(&self) -> usize {
        self.max_labels
            .filter(|&n| n > 0)
            .and_then(|n| usize::try_from(n).ok())
            .unwrap_or(2)
    }

    fn many_label_template(&self, ctx: &RenderCtx) -> String {
        if !self.many_label.is_empty() {
            self.many_label.clone()
        } else {
            ctx.t_args("kit.multiselect.selected", &args([("count", "{0}")]))
        }
    }

    /// Computes the trigger summary text in `ctx`'s locale: `placeholder`, up to `max_labels`
    /// selected labels in option order, or `many_label` with `{0}` replaced by the selected count.
    #[must_use]
    pub fn summary(&self, ctx: &RenderCtx) -> String {
        let labels: Vec<&str> = self
            .options
            .iter()
            .filter(|o| self.is_checked(&o.value))
            .map(|o| o.label.as_str())
            .collect();
        let max_labels = self.max_labels_resolved();
        if labels.is_empty() {
            self.placeholder.clone()
        } else if labels.len() <= max_labels {
            labels.join(", ")
        } else {
            self.many_label_template(ctx)
                .replace("{0}", &labels.len().to_string())
        }
    }

    fn filter_expr(&self) -> String {
        let sig = validate_signal(&self.signal);
        format!("!${sig}.trim() || el.dataset.filterText.includes(${sig}.trim().toLowerCase())")
    }
}

fn chips_expr(ctx: &RenderCtx) -> String {
    let remove_js = ctx.js_message("kit.multiselect.remove", "label", "t.textContent");
    format!(
        "; const ch = el.closest('.fc-form-field').querySelector('.fc-multiselect-chips'); ch.replaceChildren(...[...el.querySelectorAll('.fc-multiselect-option input:checked')].map(i => {{ const s = document.createElement('span'); s.className = 'fc-multiselect-chip'; s.dataset.value = i.value; const t = document.createElement('span'); t.textContent = i.nextElementSibling.textContent; const b = document.createElement('button'); b.type = 'button'; b.className = 'fc-multiselect-chip-remove'; b.setAttribute('aria-label', {remove_js}); b.textContent = '\u{00d7}'; s.append(t, b); return s }}))"
    )
}

/// Renders a `<details>`-based multi-select checklist with optional search and removable chips (`multi-select.md`).
#[must_use]
pub fn multi_select(ctx: &RenderCtx, p: &MultiSelectProps) -> Html {
    let mut b = HtmlBuf::new();
    let id = validate_id(&p.id);
    let field_cls = cx(&["fc-form-field", &p.class]);
    let many_label = p.many_label_template(ctx);
    let max_labels = p.max_labels_resolved().to_string();
    let mut change_expr = SUMMARY_EXPR.to_owned();
    if p.chips {
        change_expr.push_str(&chips_expr(ctx));
    }

    b.open("div")
        .attr("id", &format!("{id}-field"))
        .attr("class", &field_cls)
        .gt();
    b.open("span")
        .attr("id", &format!("{id}-label"))
        .attr("class", "fc-field-label")
        .gt()
        .text(&p.label)
        .close("span");

    b.open("details")
        .attr("class", "fc-multiselect")
        .bool_attr("open", p.open)
        .attr("data-many-label", &many_label)
        .attr("data-max-labels", &max_labels)
        .attr("data-on:change", &change_expr)
        .attr("data-placeholder", &p.placeholder)
        .gt();

    b.open("summary")
        .attr("class", "fc-select fc-multiselect-trigger")
        .attr("aria-labelledby", &format!("{id}-label {id}-summary"))
        .gt()
        .push(&multi_select_summary(ctx, p))
        .close("summary");

    if p.search {
        let sig_attr = signal_attr(&p.signal);
        let search_placeholder = ctx.t("kit.multiselect.search");
        let search_aria = ctx.t_args(
            "kit.multiselect.search_for",
            &args([("label", p.label.as_str())]),
        );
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
        b.push(&multi_select_options(ctx, p));
        b.close("div");
    } else {
        b.open("div")
            .attr("class", "fc-multiselect-panel")
            .gt()
            .push(&multi_select_options(ctx, p))
            .close("div");
    }

    b.close("details");

    if p.chips {
        b.open("div")
            .attr("id", &format!("{id}-chips"))
            .attr("class", "fc-multiselect-chips")
            .attr("data-on:click", REMOVE_CHIP_EXPR)
            .gt();
        for o in &p.options {
            if !p.is_checked(&o.value) {
                continue;
            }
            let remove_aria = ctx.t_args(
                "kit.multiselect.remove",
                &args([("label", o.label.as_str())]),
            );
            b.open("span")
                .attr("class", "fc-multiselect-chip")
                .attr("data-value", &o.value)
                .gt();
            b.open("span").gt().text(&o.label).close("span");
            b.open("button")
                .attr("type", "button")
                .attr("class", "fc-multiselect-chip-remove")
                .attr("aria-label", &remove_aria)
                .gt()
                .raw("&times;")
                .close("button");
            b.close("span");
        }
        b.close("div");
    }

    b.close("div");
    b.finish()
}

/// Renders the summary part (`<span id="{id}-summary">`) of a multi-select (`multi-select.md`).
#[must_use]
pub fn multi_select_summary(ctx: &RenderCtx, p: &MultiSelectProps) -> Html {
    let mut b = HtmlBuf::new();
    b.open("span")
        .attr("id", &multi_select_summary_id(&p.id))
        .attr("class", "fc-multiselect-summary")
        .gt()
        .text(&p.summary(ctx))
        .close("span");
    b.finish()
}

/// Renders the options group (`<div id="{id}-options">`) of a multi-select (`multi-select.md`).
#[must_use]
pub fn multi_select_options(ctx: &RenderCtx, p: &MultiSelectProps) -> Html {
    let mut b = HtmlBuf::new();
    let id = validate_id(&p.id);
    let filter_expr = p.search.then(|| p.filter_expr());

    b.open("div")
        .attr("id", &multi_select_options_id(id))
        .attr("class", "fc-multiselect-options")
        .attr("role", "group")
        .attr("aria-labelledby", &format!("{id}-label"))
        .opt_attr("aria-describedby", &p.described_by)
        .gt();

    if p.options.is_empty() {
        let default_empty = ctx.t("kit.multiselect.no_options");
        b.open("p")
            .attr("class", "fc-multiselect-empty")
            .gt()
            .text(or_default(&p.empty_text, &default_empty))
            .close("p");
    }

    for o in &p.options {
        b.open("label").attr("class", "fc-multiselect-option");
        if let Some(expr) = &filter_expr {
            b.attr("data-filter-text", &multi_select_filter_text(o))
                .attr("data-show", expr);
        }
        b.gt();
        b.open("input")
            .attr("type", "checkbox")
            .attr("name", &p.name)
            .attr("value", &o.value)
            .bool_attr("checked", p.is_checked(&o.value))
            .spread_attrs(&p.option_attrs)
            .gt();
        b.open("span").gt().text(&o.label).close("span");
        b.close("label");
    }

    b.close("div");
    b.finish()
}
