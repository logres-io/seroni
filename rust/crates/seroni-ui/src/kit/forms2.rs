//! Radio group and dirty-tracking form components
//! (`ui-kit/components/radio-group.md`, `dirty-form.md`).

use serde::Deserialize;

use crate::html::{Attrs, Html, HtmlBuf, RenderCtx, cx, signal_attr, validate_id, validate_signal};
use crate::kit::button::button_classes;
use crate::kit::common::or_default;
use crate::kit::forms::{CONTROL_WRAP_CLASSES, LABEL_CLASSES};

const RADIO_INPUT_CLASSES: &str = "peer size-4 shrink-0 appearance-none rounded-full border border-input bg-background transition-colors outline-none checked:border-primary focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none";

const RADIO_DOT_CLASSES: &str = "pointer-events-none absolute inset-0 m-auto size-2 rounded-full bg-primary opacity-0 transition-opacity peer-checked:opacity-100";

const DIRTY_INIT: &str = "el.dataset.snapshot = new URLSearchParams(new FormData(el)).toString()";
const DIRTY_CLASS: &str = "flex flex-col gap-3";

/// One option of a [`radio_group`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RadioOption {
    /// Element id tying the radio `<input>` to its `<label for>`.
    #[serde(default)]
    pub id: String,
    /// Submitted value.
    #[serde(default)]
    pub value: String,
    /// Visible label text.
    #[serde(default)]
    pub label: String,
    /// Disables this option.
    #[serde(default)]
    pub disabled: bool,
}

/// Props for [`radio_group`] (`radio-group.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RadioGroupProps {
    /// Shared `name` attribute for all radio buttons.
    #[serde(default)]
    pub name: String,
    /// Accessible group name (`aria-label`).
    #[serde(default)]
    pub label: String,
    /// Id of an external labelling element (`aria-labelledby`).
    #[serde(default)]
    pub labelled_by: String,
    /// Currently selected option value; empty leaves every radio unchecked.
    #[serde(default)]
    pub value: String,
    /// Options in display order.
    #[serde(default)]
    pub options: Vec<RadioOption>,
    /// Extra CSS classes on the `role="radiogroup"` container.
    #[serde(default)]
    pub class: String,
}

/// Renders a native radio button group (`radio-group.md`).
#[must_use]
pub fn radio_group(_ctx: &RenderCtx, p: &RadioGroupProps) -> Html {
    let mut b = HtmlBuf::new();
    let cls = cx(&["grid gap-3", &p.class]);
    b.open("div")
        .attr("role", "radiogroup")
        .opt_attr("aria-label", &p.label);
    if !p.labelled_by.is_empty() {
        b.attr("aria-labelledby", validate_id(&p.labelled_by));
    }
    b.attr("class", &cls).gt();
    for o in &p.options {
        b.open("div").attr("class", "flex items-center gap-2").gt();
        b.open("span").attr("class", CONTROL_WRAP_CLASSES).gt();
        b.open("input")
            .attr("type", "radio")
            .attr("class", RADIO_INPUT_CLASSES)
            .attr("id", &o.id)
            .attr("name", &p.name)
            .attr("value", &o.value)
            .bool_attr("checked", !p.value.is_empty() && o.value == p.value)
            .bool_attr("disabled", o.disabled)
            .gt();
        b.open("span")
            .attr("class", RADIO_DOT_CLASSES)
            .gt()
            .close("span");
        b.close("span");
        b.open("label")
            .attr("class", LABEL_CLASSES)
            .attr("for", &o.id)
            .gt()
            .text(&o.label)
            .close("label");
        b.close("div");
    }
    b.close("div");
    b.finish()
}

/// Props for [`dirty_form`] (`dirty-form.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DirtyFormProps {
    /// Form element id (required).
    #[serde(default)]
    pub id: String,
    /// CamelCase Datastar signal name, unique per page (required).
    #[serde(default)]
    pub signal: String,
    /// Save button label (defaults to `kit.dirty_form.save`).
    #[serde(default)]
    pub save_label: String,
    /// Discard button label (defaults to `kit.dirty_form.discard`).
    #[serde(default)]
    pub discard_label: String,
    /// Extra HTML attributes spread onto the `<form>`.
    #[serde(default)]
    pub attrs: Attrs,
    /// Extra CSS classes on the `<form>`.
    #[serde(default)]
    pub class: String,
}

/// Renders a form whose Save button stays disabled and Discard button stays hidden until a value changes (`dirty-form.md`).
#[must_use]
pub fn dirty_form(ctx: &RenderCtx, p: &DirtyFormProps, slot: &Html) -> Html {
    let mut b = HtmlBuf::new();
    let id = validate_id(&p.id);
    let sig = validate_signal(&p.signal);
    let sig_attr = signal_attr(sig);
    let cls = cx(&[DIRTY_CLASS, &p.class]);
    let default_save = ctx.t("kit.dirty_form.save");
    let default_discard = ctx.t("kit.dirty_form.discard");

    b.open("form")
        .attr("id", id)
        .attr("class", &cls)
        .attr(&format!("data-signals:{sig_attr}"), "false")
        .attr("data-init", DIRTY_INIT)
        .attr(
            "data-on:input",
            &format!(
                "${sig} = new URLSearchParams(new FormData(el)).toString() !== el.dataset.snapshot"
            ),
        )
        .attr(
            "data-on:reset",
            &format!("setTimeout(() => ${sig} = false)"),
        )
        .attr("data-on:submit", "void 0")
        .spread_attrs(&p.attrs)
        .gt();
    b.push(slot);
    b.open("div").attr("class", "flex gap-2").gt();
    b.open("button")
        .attr("type", "submit")
        .attr("class", &button_classes("primary", "md"))
        .attr("data-attr:disabled", &format!("!${sig}"))
        .bool_attr("disabled", true)
        .gt()
        .text(or_default(&p.save_label, &default_save))
        .close("button");
    b.open("button")
        .attr("type", "reset")
        .attr("class", &button_classes("ghost", "md"))
        .attr("data-show", &format!("${sig}"))
        .attr("style", "display: none")
        .gt()
        .text(or_default(&p.discard_label, &default_discard))
        .close("button");
    b.close("div");
    b.close("form");
    b.finish()
}
