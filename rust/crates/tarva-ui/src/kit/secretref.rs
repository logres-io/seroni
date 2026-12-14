//! Secret reference input component (`ui-kit/components/secret-ref-input.md`).

use serde::Deserialize;

use crate::html::{Html, HtmlBuf, RenderCtx, cx, validate_id};
use crate::kit::common::or_default;
use crate::kit::forms::{FIELD_DESC_CLASSES, INPUT_CLASSES};

/// HTML `pattern` for a secret reference: a lowercase, hyphen-separated name with an optional
/// `"store:"` prefix naming the secret store that holds it.
pub const SECRET_REF_PATTERN: &str = "([a-z0-9]+(-[a-z0-9]+)*:)?[a-z0-9]+(-[a-z0-9]+)*";

/// Props for [`secret_ref_input`] (`secret-ref-input.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SecretRefInputProps {
    /// Element id (required, id-safe).
    #[serde(default)]
    pub id: String,
    /// Form field name.
    #[serde(default)]
    pub name: String,
    /// Initial secret reference value.
    #[serde(default)]
    pub value: String,
    /// Placeholder text (defaults to `kit.secretref.placeholder`).
    #[serde(default)]
    pub placeholder: String,
    /// Marks the input as required.
    #[serde(default)]
    pub required: bool,
    /// Disables the input.
    #[serde(default)]
    pub disabled: bool,
    /// Sets `aria-invalid="true"`.
    #[serde(default)]
    pub invalid: bool,
    /// Id of external error text (`aria-describedby`, appended after `"{id}-help"`).
    #[serde(default)]
    pub described_by: String,
    /// Extra CSS classes on the outer wrapper `<div>`.
    #[serde(default)]
    pub class: String,
}

/// Renders a monospace text input for a secret reference name (never its secret value) with
/// pattern validation and inline guidance (`secret-ref-input.md`).
#[must_use]
pub fn secret_ref_input(ctx: &RenderCtx, p: &SecretRefInputProps) -> Html {
    let mut b = HtmlBuf::new();
    let id = validate_id(&p.id);
    let cls = cx(&["flex flex-col gap-2", &p.class]);
    let default_placeholder = ctx.t("kit.secretref.placeholder");
    let title = ctx.t("kit.secretref.title");
    let described_by = format!("{id}-help {}", p.described_by).trim().to_owned();
    let help_html = ctx.html_message(
        "kit.secretref.help",
        &[
            ("example", "<code>billing-api-key</code>"),
            ("vaultExample", "<code>vault:billing-api-key</code>"),
        ],
    );

    b.open("div").attr("class", &cls).gt();
    b.open("input")
        .attr("type", "text")
        .attr("class", &format!("{INPUT_CLASSES} font-mono"))
        .attr("id", id)
        .opt_attr("name", &p.name)
        .opt_attr("value", &p.value)
        .attr(
            "placeholder",
            or_default(&p.placeholder, &default_placeholder),
        )
        .attr("pattern", SECRET_REF_PATTERN)
        .attr("title", &title)
        .attr("autocomplete", "off")
        .attr("autocapitalize", "off")
        .attr("spellcheck", "false")
        .bool_attr("required", p.required)
        .bool_attr("disabled", p.disabled);
    if p.invalid {
        b.attr("aria-invalid", "true");
    }
    b.attr("aria-describedby", &described_by).gt();

    b.open("p")
        .attr("id", &format!("{id}-help"))
        .attr("class", FIELD_DESC_CLASSES)
        .gt()
        .push(&help_html)
        .close("p");
    b.close("div");
    b.finish()
}
