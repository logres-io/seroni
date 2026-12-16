//! Core form controls and field wrappers (`ui-kit/components/input.md`, `textarea.md`,
//! `select.md`, `checkbox.md`, `switch.md`, `label.md`, `field.md`, `form-field.md`).

use serde::Deserialize;

use crate::html::{Attrs, Html, HtmlBuf, RenderCtx, cx, pick};
use crate::kit::common::{SelectOption, or_default};
use crate::kit::icon::icon_named;

/// Base Tailwind class list for text-like `<input>` controls.
pub const INPUT_CLASSES: &str = "h-9 w-full min-w-0 rounded-lg border border-input bg-card px-3 text-sm transition-colors outline-none placeholder:text-muted-foreground file:mr-3 file:h-full file:border-0 file:bg-transparent file:text-sm file:font-medium focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 aria-invalid:border-destructive aria-invalid:focus-visible:ring-destructive focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50";

const TEXTAREA_CLASSES: &str = "field-sizing-content min-h-16 w-full rounded-lg border border-input bg-card px-3 py-2 text-sm transition-colors outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 aria-invalid:border-destructive aria-invalid:focus-visible:ring-destructive focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50";

const SELECT_WRAP_CLASSES: &str = "relative block has-[:disabled]:opacity-50 [&>select]:[appearance:base-select] [&:has(select:open)>svg]:rotate-180";

const SELECT_CLASSES: &str = "h-9 w-full appearance-none items-center overflow-clip whitespace-nowrap [overflow-clip-margin:content-box] rounded-lg border border-input bg-card pr-8 pl-3 text-left text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 aria-invalid:border-destructive aria-invalid:focus-visible:ring-destructive focus-visible:ring-offset-background disabled:pointer-events-none [&::picker(select)]:[appearance:base-select] [&::picker(select)]:mt-1 [&::picker(select)]:rounded-lg [&::picker(select)]:border [&::picker(select)]:border-border [&::picker(select)]:bg-popover [&::picker(select)]:p-1 [&::picker(select)]:text-popover-foreground [&::picker(select)]:shadow-sm [&::picker-icon]:hidden [&_optgroup>legend]:px-2 [&_optgroup>legend]:py-1.5 [&_optgroup>legend]:text-xs [&_optgroup>legend]:font-medium [&_optgroup>legend]:text-muted-foreground [&_optgroup>legend]:cursor-default [&_optgroup>legend]:select-none [&_option]:flex [&_option]:items-center [&_option]:gap-2 [&_option]:rounded-md [&_option]:px-2 [&_option]:py-1.5 [&_option]:text-sm [&_option]:outline-none [&_option:hover]:bg-foreground/5 [&_option:focus]:bg-foreground/5 [&_option:checked]:font-medium [&_option::checkmark]:order-1 [&_option::checkmark]:ml-auto [&_option::checkmark]:size-4 [&_option::checkmark]:shrink-0 [&_option::checkmark]:content-[''] [&_option::checkmark]:bg-muted-foreground [&_option::checkmark]:[mask-size:100%_100%] [&_option::checkmark]:[mask-image:var(--select-checkmark)]";

const SELECT_CHEVRON_CLASS: &str = "pointer-events-none absolute top-1/2 right-3 size-4 -translate-y-1/2 text-muted-foreground transition-transform";

const SELECT_CHECKMARK_STYLE: &str = "--select-checkmark: url(\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'><path fill='none' stroke='currentColor' stroke-linecap='round' stroke-linejoin='round' stroke-width='2' d='M20 6L9 17l-5-5'/></svg>\")";

/// Wrapper class list shared by checkboxes, switches, and radio buttons.
pub const CONTROL_WRAP_CLASSES: &str =
    "peer relative inline-flex shrink-0 has-[:disabled]:opacity-50";

/// Base Tailwind class list for native checkbox `<input>` elements.
pub const CHECKBOX_CLASSES: &str = "peer size-4 shrink-0 appearance-none rounded-[4px] border border-input bg-background transition-colors outline-none checked:border-primary checked:bg-primary focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none";

/// Class list for the check mark icon overlaid on a checkbox.
pub const CHECKBOX_MARK_CLASS: &str = "pointer-events-none absolute inset-0 m-auto size-3.5 text-primary-foreground opacity-0 peer-checked:opacity-100";

const SWITCH_CLASSES: &str = "peer h-4.5 w-8 shrink-0 appearance-none rounded-full bg-foreground/20 shadow-xs transition-colors outline-none checked:bg-primary focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none";

const SWITCH_THUMB_CLASSES: &str = "pointer-events-none absolute top-1/2 left-0.5 size-3.5 -translate-y-1/2 rounded-full bg-background shadow-xs transition-transform peer-checked:translate-x-3.5";

/// Base Tailwind class list for `<label>` elements.
pub const LABEL_CLASSES: &str = "flex items-center gap-2 text-sm leading-none font-medium select-none peer-disabled:pointer-events-none peer-disabled:opacity-50 peer-has-[:disabled]:pointer-events-none peer-has-[:disabled]:opacity-50 has-[+:disabled]:pointer-events-none has-[+:disabled]:opacity-50 has-[:disabled]:pointer-events-none has-[:disabled]:opacity-50";

const FIELD_LABEL_EXTRA: &str = "leading-snug group-has-[:disabled]/field:opacity-50 group-has-[[aria-invalid=true]]/field:text-destructive group-data-[invalid=true]/field:text-destructive";

/// Base Tailwind class list for field description / help text paragraphs.
pub const FIELD_DESC_CLASSES: &str =
    "text-sm leading-relaxed text-muted-foreground [&_a]:underline [&_a]:underline-offset-4";

const FIELD_ERROR_CLASSES: &str = "text-sm text-destructive";

const FIELD_GROUP_CLASSES: &str = "@container/field-group flex flex-col gap-5";

const FIELD_BASE_CLASSES: &str = "group/field flex min-w-0";

const FIELD_ORIENTATIONS: [(&str, &str); 3] = [
    ("vertical", "flex-col gap-2"),
    (
        "horizontal",
        "flex-row items-center gap-3 [&>[data-slot=field-label]]:flex-1",
    ),
    (
        "responsive",
        "flex-col gap-2 @md/field-group:flex-row @md/field-group:items-start @md/field-group:gap-4 @md/field-group:[&>[data-slot=field-label]]:w-1/3 @md/field-group:[&>[data-slot=field-label]]:shrink-0",
    ),
];

/// Props for [`input`] (`input.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InputProps {
    /// Element id.
    #[serde(default)]
    pub id: String,
    /// Form field name.
    #[serde(default)]
    pub name: String,
    /// `<input>` type attribute (defaults to `"text"`).
    #[serde(default, rename = "type")]
    pub input_type: String,
    /// Initial value.
    #[serde(default)]
    pub value: String,
    /// Placeholder text.
    #[serde(default)]
    pub placeholder: String,
    /// Marks the input as required.
    #[serde(default)]
    pub required: bool,
    /// Disables the input.
    #[serde(default)]
    pub disabled: bool,
    /// Sets `aria-invalid="true"` so the field label turns destructive.
    #[serde(default)]
    pub invalid: bool,
    /// Id(s) of the error/help text (`aria-describedby`).
    #[serde(default)]
    pub described_by: String,
    /// Extra CSS classes appended after spec classes.
    #[serde(default)]
    pub class: String,
    /// Extra HTML attributes spread onto the `<input>`.
    #[serde(default)]
    pub attrs: Attrs,
}

/// Renders a styled `<input>` element (`input.md`).
#[must_use]
pub fn input(_ctx: &RenderCtx, p: &InputProps) -> Html {
    let mut b = HtmlBuf::new();
    let cls = cx(&[INPUT_CLASSES, &p.class]);
    b.open("input")
        .attr("type", or_default(&p.input_type, "text"))
        .attr("class", &cls)
        .opt_attr("id", &p.id)
        .opt_attr("name", &p.name)
        .opt_attr("value", &p.value)
        .opt_attr("placeholder", &p.placeholder)
        .bool_attr("required", p.required)
        .bool_attr("disabled", p.disabled);
    if p.invalid {
        b.attr("aria-invalid", "true");
    }
    b.opt_attr("aria-describedby", &p.described_by)
        .spread_attrs(&p.attrs)
        .gt();
    b.finish()
}

/// Props for [`textarea`] (`textarea.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TextareaProps {
    /// Element id.
    #[serde(default)]
    pub id: String,
    /// Form field name.
    #[serde(default)]
    pub name: String,
    /// Initial text content.
    #[serde(default)]
    pub value: String,
    /// Placeholder text.
    #[serde(default)]
    pub placeholder: String,
    /// Explicit visible row count (emitted only when positive).
    #[serde(default)]
    pub rows: Option<i32>,
    /// Marks the textarea as required.
    #[serde(default)]
    pub required: bool,
    /// Disables the textarea.
    #[serde(default)]
    pub disabled: bool,
    /// Sets `aria-invalid="true"`.
    #[serde(default)]
    pub invalid: bool,
    /// Id(s) of the error/help text (`aria-describedby`).
    #[serde(default)]
    pub described_by: String,
    /// Extra CSS classes appended after spec classes.
    #[serde(default)]
    pub class: String,
    /// Extra HTML attributes spread onto the `<textarea>`.
    #[serde(default)]
    pub attrs: Attrs,
}

/// Renders a styled `<textarea>` element (`textarea.md`).
#[must_use]
pub fn textarea(_ctx: &RenderCtx, p: &TextareaProps) -> Html {
    let mut b = HtmlBuf::new();
    let cls = cx(&[TEXTAREA_CLASSES, &p.class]);
    b.open("textarea")
        .attr("class", &cls)
        .opt_attr("id", &p.id)
        .opt_attr("name", &p.name)
        .opt_attr("placeholder", &p.placeholder);
    if let Some(rows) = p.rows
        && rows > 0
    {
        b.attr("rows", &rows.to_string());
    }
    b.bool_attr("required", p.required)
        .bool_attr("disabled", p.disabled);
    if p.invalid {
        b.attr("aria-invalid", "true");
    }
    b.opt_attr("aria-describedby", &p.described_by)
        .spread_attrs(&p.attrs)
        .gt()
        .text(&p.value)
        .close("textarea");
    b.finish()
}

/// Props for [`select`] (`select.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SelectProps {
    /// Element id on the `<select>`.
    #[serde(default)]
    pub id: String,
    /// Form field name on the `<select>`.
    #[serde(default)]
    pub name: String,
    /// Options rendered inside the `<select>`.
    #[serde(default)]
    pub options: Vec<SelectOption>,
    /// Currently selected option value.
    #[serde(default)]
    pub selected: String,
    /// Optional first `<option value="">` label.
    #[serde(default)]
    pub placeholder: String,
    /// Marks the select as required.
    #[serde(default)]
    pub required: bool,
    /// Disables the select.
    #[serde(default)]
    pub disabled: bool,
    /// Sets `aria-invalid="true"`.
    #[serde(default)]
    pub invalid: bool,
    /// Id(s) of the error/help text (`aria-describedby`).
    #[serde(default)]
    pub described_by: String,
    /// Extra CSS classes on the wrapper `<span>`.
    #[serde(default)]
    pub class: String,
    /// Extra HTML attributes spread onto the `<select>`.
    #[serde(default)]
    pub attrs: Attrs,
}

/// Renders a native `<select>` with `base-select` picker styling (`select.md`).
#[must_use]
pub fn select(ctx: &RenderCtx, p: &SelectProps) -> Html {
    let mut b = HtmlBuf::new();
    let wrap_cls = cx(&[SELECT_WRAP_CLASSES, &p.class]);
    b.open("span")
        .attr("class", &wrap_cls)
        .attr("style", SELECT_CHECKMARK_STYLE)
        .gt();
    b.open("select")
        .attr("class", SELECT_CLASSES)
        .opt_attr("id", &p.id)
        .opt_attr("name", &p.name)
        .bool_attr("required", p.required)
        .bool_attr("disabled", p.disabled);
    if p.invalid {
        b.attr("aria-invalid", "true");
    }
    b.opt_attr("aria-describedby", &p.described_by)
        .spread_attrs(&p.attrs)
        .gt();
    if !p.placeholder.is_empty() {
        b.open("option")
            .attr("value", "")
            .gt()
            .text(&p.placeholder)
            .close("option");
    }
    for o in &p.options {
        b.open("option")
            .attr("value", &o.value)
            .bool_attr("selected", o.value == p.selected)
            .gt()
            .text(&o.label)
            .close("option");
    }
    b.close("select");
    b.push(&icon_named(ctx, "chevron-down", SELECT_CHEVRON_CLASS));
    b.close("span");
    b.finish()
}

/// Props for [`checkbox`] (`checkbox.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CheckboxProps {
    /// Element id on the `<input>` (and `for` target of the sibling `<label>`).
    #[serde(default)]
    pub id: String,
    /// Form field name.
    #[serde(default)]
    pub name: String,
    /// Optional checkbox value attribute.
    #[serde(default)]
    pub value: String,
    /// Whether the checkbox is initially checked.
    #[serde(default)]
    pub checked: bool,
    /// Disables the checkbox.
    #[serde(default)]
    pub disabled: bool,
    /// Optional sibling `<label for={id}>` text.
    #[serde(default)]
    pub label: String,
    /// Extra CSS classes on the wrapper `<span>`.
    #[serde(default)]
    pub class: String,
    /// Extra HTML attributes spread onto the `<input>`.
    #[serde(default)]
    pub attrs: Attrs,
}

/// Renders a styled native checkbox (and optional sibling `<label>`) (`checkbox.md`).
#[must_use]
pub fn checkbox(ctx: &RenderCtx, p: &CheckboxProps) -> Html {
    let mut b = HtmlBuf::new();
    let wrap_cls = cx(&[CONTROL_WRAP_CLASSES, &p.class]);
    b.open("span").attr("class", &wrap_cls).gt();
    b.open("input")
        .attr("type", "checkbox")
        .attr("class", CHECKBOX_CLASSES)
        .opt_attr("id", &p.id)
        .opt_attr("name", &p.name)
        .opt_attr("value", &p.value)
        .bool_attr("checked", p.checked)
        .bool_attr("disabled", p.disabled)
        .spread_attrs(&p.attrs)
        .gt();
    b.push(&icon_named(ctx, "check", CHECKBOX_MARK_CLASS));
    b.close("span");
    if !p.label.is_empty() {
        b.open("label")
            .attr("class", LABEL_CLASSES)
            .attr("for", &p.id)
            .gt()
            .text(&p.label)
            .close("label");
    }
    b.finish()
}

/// Props for [`switch`] (`switch.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SwitchProps {
    /// Element id on the `<input>` (and `for` target of the sibling `<label>`).
    #[serde(default)]
    pub id: String,
    /// Form field name.
    #[serde(default)]
    pub name: String,
    /// Optional checkbox value attribute.
    #[serde(default)]
    pub value: String,
    /// Whether the switch is initially on.
    #[serde(default)]
    pub checked: bool,
    /// Disables the switch.
    #[serde(default)]
    pub disabled: bool,
    /// Optional sibling `<label for={id}>` text.
    #[serde(default)]
    pub label: String,
    /// Extra CSS classes on the wrapper `<span>`.
    #[serde(default)]
    pub class: String,
    /// Extra HTML attributes spread onto the `<input>`.
    #[serde(default)]
    pub attrs: Attrs,
}

/// Renders a native checkbox with `role="switch"` and sliding thumb (`switch.md`).
#[must_use]
pub fn switch(_ctx: &RenderCtx, p: &SwitchProps) -> Html {
    let mut b = HtmlBuf::new();
    let wrap_cls = cx(&[CONTROL_WRAP_CLASSES, &p.class]);
    b.open("span").attr("class", &wrap_cls).gt();
    b.open("input")
        .attr("type", "checkbox")
        .attr("role", "switch")
        .attr("class", SWITCH_CLASSES)
        .opt_attr("id", &p.id)
        .opt_attr("name", &p.name)
        .opt_attr("value", &p.value)
        .bool_attr("checked", p.checked)
        .bool_attr("disabled", p.disabled)
        .spread_attrs(&p.attrs)
        .gt();
    b.open("span")
        .attr("class", SWITCH_THUMB_CLASSES)
        .gt()
        .close("span");
    b.close("span");
    if !p.label.is_empty() {
        b.open("label")
            .attr("class", LABEL_CLASSES)
            .attr("for", &p.id)
            .gt()
            .text(&p.label)
            .close("label");
    }
    b.finish()
}

/// Props for [`label`] (`label.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LabelProps {
    /// Target control id (`for` attribute).
    #[serde(default, rename = "for")]
    pub html_for: String,
    /// Extra CSS classes appended after spec classes.
    #[serde(default)]
    pub class: String,
    /// Extra HTML attributes spread onto the `<label>`.
    #[serde(default)]
    pub attrs: Attrs,
}

/// Renders a styled `<label>` wrapping `slot` (`label.md`).
#[must_use]
pub fn label(_ctx: &RenderCtx, p: &LabelProps, slot: &Html) -> Html {
    let mut b = HtmlBuf::new();
    let cls = cx(&[LABEL_CLASSES, &p.class]);
    b.open("label")
        .attr("class", &cls)
        .attr("for", &p.html_for)
        .spread_attrs(&p.attrs)
        .gt()
        .push(slot)
        .close("label");
    b.finish()
}

/// Props for [`field`] (`field.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FieldProps {
    /// Label text; omitted when empty.
    #[serde(default)]
    pub label: String,
    /// Target control id (`for` attribute and default `error_id` prefix).
    #[serde(default, rename = "for")]
    pub html_for: String,
    /// Layout orientation (`"vertical"`, `"horizontal"`, `"responsive"`; defaults to `"vertical"`).
    #[serde(default)]
    pub orientation: String,
    /// Help text rendered beneath the control when non-empty.
    #[serde(default)]
    pub description: String,
    /// Error text rendered as `role="alert"` when non-empty.
    #[serde(default)]
    pub error: String,
    /// Id of the error element (defaults to `"{for}-err"`).
    #[serde(default)]
    pub error_id: String,
    /// Appends a visual destructive `*` marker (`aria-hidden="true"`) to the label.
    #[serde(default)]
    pub required: bool,
    /// Extra CSS classes on the outer field `<div>`.
    #[serde(default)]
    pub class: String,
    /// Extra HTML attributes spread onto the outer field `<div>`.
    #[serde(default)]
    pub attrs: Attrs,
}

impl FieldProps {
    fn resolved_error_id(&self) -> String {
        if !self.error_id.is_empty() {
            self.error_id.clone()
        } else {
            format!("{}-err", self.html_for)
        }
    }
}

/// Renders a UI-kit field group: optional label, control slot, optional description, and optional error (`field.md`).
#[must_use]
pub fn field(_ctx: &RenderCtx, p: &FieldProps, slot: &Html) -> Html {
    let mut b = HtmlBuf::new();
    let orient = pick(
        "field orientation",
        &FIELD_ORIENTATIONS,
        &p.orientation,
        "vertical",
    );
    let cls = cx(&[FIELD_BASE_CLASSES, orient, &p.class]);
    b.open("div")
        .attr("role", "group")
        .attr("data-slot", "field")
        .attr("class", &cls)
        .spread_attrs(&p.attrs)
        .gt();
    if !p.label.is_empty() {
        let lbl_cls = cx(&[LABEL_CLASSES, FIELD_LABEL_EXTRA]);
        b.open("label")
            .attr("class", &lbl_cls)
            .attr("for", &p.html_for)
            .attr("data-slot", "field-label")
            .gt()
            .text(&p.label);
        if p.required {
            b.open("span")
                .attr("class", "text-destructive")
                .attr("aria-hidden", "true")
                .gt()
                .text("*")
                .close("span");
        }
        b.close("label");
    }
    b.push(slot);
    if !p.description.is_empty() {
        b.open("p")
            .attr("class", FIELD_DESC_CLASSES)
            .gt()
            .text(&p.description)
            .close("p");
    }
    if !p.error.is_empty() {
        b.open("div")
            .attr("id", &p.resolved_error_id())
            .attr("role", "alert")
            .attr("class", FIELD_ERROR_CLASSES)
            .gt()
            .text(&p.error)
            .close("div");
    }
    b.close("div");
    b.finish()
}

/// Props for [`field_group`] (`field.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FieldGroupProps {
    /// Extra CSS classes on the container `<div>`.
    #[serde(default)]
    pub class: String,
}

/// Renders a container query wrapper for responsive fields (`field.md`).
#[must_use]
pub fn field_group(_ctx: &RenderCtx, p: &FieldGroupProps, slot: &Html) -> Html {
    let mut b = HtmlBuf::new();
    let cls = cx(&[FIELD_GROUP_CLASSES, &p.class]);
    b.open("div")
        .attr("class", &cls)
        .gt()
        .push(slot)
        .close("div");
    b.finish()
}

/// Props for [`form_field`] (`form-field.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FormFieldProps {
    /// Label text.
    #[serde(default)]
    pub label: String,
    /// Target control id (`for` attribute and `"{for}-msg"` error id).
    #[serde(default, rename = "for")]
    pub html_for: String,
    /// Appends `<span class="fc-required">*</span>` to the label.
    #[serde(default)]
    pub required: bool,
    /// Adds `fc-span-2` so the field spans both columns of `.fc-form-grid`.
    #[serde(default)]
    pub span: bool,
    /// Help text shown when `error` is empty.
    #[serde(default)]
    pub help: String,
    /// Error message replacing `help` as `<small id="{for}-msg" class="fc-field-error">`.
    #[serde(default)]
    pub error: String,
}

/// Renders a legacy `.fc-form-field` wrapper around `slot` (`form-field.md`).
#[must_use]
pub fn form_field(_ctx: &RenderCtx, p: &FormFieldProps, slot: &Html) -> Html {
    let mut b = HtmlBuf::new();
    let cls = if p.span {
        "fc-form-field fc-span-2"
    } else {
        "fc-form-field"
    };
    b.open("div").attr("class", cls).gt();
    b.open("label")
        .attr("for", &p.html_for)
        .attr("class", "fc-field-label")
        .gt()
        .text(&p.label);
    if p.required {
        b.open("span")
            .attr("class", "fc-required")
            .gt()
            .text("*")
            .close("span");
    }
    b.close("label");
    b.push(slot);
    if !p.error.is_empty() {
        b.open("small")
            .attr("id", &format!("{}-msg", p.html_for))
            .attr("class", "fc-field-error")
            .gt()
            .text(&p.error)
            .close("small");
    } else if !p.help.is_empty() {
        b.open("small")
            .attr("class", "fc-field-help")
            .gt()
            .text(&p.help)
            .close("small");
    }
    b.close("div");
    b.finish()
}
