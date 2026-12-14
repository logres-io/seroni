//! Password input with visibility toggle and optional advisory strength meter
//! (`ui-kit/components/password-input.md`).

use serde::Deserialize;

use crate::html::{Html, HtmlBuf, RenderCtx, cx, jsq, validate_id, validate_signal};
use crate::kit::common::or_default;
use crate::kit::forms::INPUT_CLASSES;
use crate::kit::icon::icon_named;

/// Props for [`password_input`] (`password-input.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PasswordInputProps {
    /// Element id (required, id-safe).
    #[serde(default)]
    pub id: String,
    /// Form field name.
    #[serde(default)]
    pub name: String,
    /// CamelCase signal prefix (`{signal}Show` and `{signal}Score`).
    #[serde(default)]
    pub signal: String,
    /// Placeholder text.
    #[serde(default)]
    pub placeholder: String,
    /// Marks the input as required.
    #[serde(default)]
    pub required: bool,
    /// Disables both the input and visibility toggle button.
    #[serde(default)]
    pub disabled: bool,
    /// Sets `aria-invalid="true"`.
    #[serde(default)]
    pub invalid: bool,
    /// Id of external error text (`aria-describedby`, appended after `"{id}-strength"` when `meter` is on).
    #[serde(default)]
    pub described_by: String,
    /// `autocomplete` attribute (`"new-password"` default, or `"current-password"`).
    #[serde(default)]
    pub autocomplete: String,
    /// Shows the advisory 4-step strength meter and help line.
    #[serde(default)]
    pub meter: bool,
    /// Extra CSS classes on the outer `.fc-password` wrapper.
    #[serde(default)]
    pub class: String,
}

fn password_score_expr(sig: &str) -> String {
    format!(
        r"const v = el.value; ${sig}Score = !v ? 0 : v.length < 8 ? 1 : Math.min(4, 1 + (v.length >= 12) + (v.length >= 16) + (/[a-z]/.test(v) && /[A-Z]/.test(v)) + /\d/.test(v) + /[^A-Za-z0-9]/.test(v))"
    )
}

/// Renders a password input with a show/hide toggle and optional advisory strength meter (`password-input.md`).
#[must_use]
pub fn password_input(ctx: &RenderCtx, p: &PasswordInputProps) -> Html {
    let mut b = HtmlBuf::new();
    let id = validate_id(&p.id);
    let sig = validate_signal(&p.signal);
    let cls = cx(&["fc-password", &p.class]);
    let signals = format!("{{{sig}Show: false, {sig}Score: 0}}");
    let described_by = if p.meter {
        format!("{id}-strength {}", p.described_by)
            .trim()
            .to_owned()
    } else {
        p.described_by.clone()
    };
    let show_label = ctx.t("kit.password.show");
    let hide_label = ctx.t("kit.password.hide");

    b.open("div")
        .attr("class", &cls)
        .attr("data-signals", &signals)
        .gt();
    b.open("div").attr("class", "relative").gt();

    b.open("input")
        .attr("type", "password")
        .attr("class", &format!("{INPUT_CLASSES} pr-10"))
        .attr("id", id)
        .opt_attr("name", &p.name)
        .attr("autocomplete", or_default(&p.autocomplete, "new-password"))
        .opt_attr("placeholder", &p.placeholder)
        .bool_attr("required", p.required)
        .bool_attr("disabled", p.disabled);
    if p.invalid {
        b.attr("aria-invalid", "true");
    }
    b.opt_attr("aria-describedby", &described_by).attr(
        "data-attr:type",
        &format!("${sig}Show ? 'text' : 'password'"),
    );
    if p.meter {
        b.attr("data-on:input", &password_score_expr(sig));
    }
    b.gt();

    b.open("button")
        .attr("type", "button")
        .attr("class", "fc-password-toggle")
        .attr("aria-label", &show_label)
        .attr("aria-controls", id)
        .bool_attr("disabled", p.disabled)
        .attr(
            "data-attr:aria-label",
            &format!("${sig}Show ? {} : {}", jsq(&hide_label), jsq(&show_label)),
        )
        .attr("data-on:click", &format!("${sig}Show = !${sig}Show"))
        .gt();
    b.open("span")
        .attr("data-show", &format!("!${sig}Show"))
        .gt()
        .push(&icon_named(ctx, "eye", "size-4"))
        .close("span");
    b.open("span")
        .attr("data-show", &format!("${sig}Show"))
        .attr("style", "display: none")
        .gt()
        .push(&icon_named(ctx, "eye-off", "size-4"))
        .close("span");
    b.close("button");

    b.close("div");

    if p.meter {
        let strength_text = format!(
            "['', {}, {}, {}, {}][${sig}Score]",
            jsq(&ctx.t("kit.password.weak")),
            jsq(&ctx.t("kit.password.fair")),
            jsq(&ctx.t("kit.password.good")),
            jsq(&ctx.t("kit.password.strong")),
        );
        b.open("div")
            .attr("class", "fc-password-meter")
            .attr("aria-hidden", "true")
            .attr("data-score", "0")
            .attr("data-attr:data-score", &format!("String(${sig}Score)"))
            .gt()
            .raw("<span></span><span></span><span></span><span></span>")
            .close("div");
        b.open("p")
            .attr("id", &format!("{id}-strength"))
            .attr("class", "fc-password-strength")
            .attr("aria-live", "polite")
            .attr("data-text", &strength_text)
            .gt()
            .close("p");
        b.open("p")
            .attr("class", "fc-password-help")
            .gt()
            .text(&ctx.t("kit.password.help"))
            .close("p");
    }

    b.close("div");
    b.finish()
}
