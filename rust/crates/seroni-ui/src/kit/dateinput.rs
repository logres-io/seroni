//! Native date, time and number inputs, the tag input and the file upload zone
//! (`ui-kit/components/date-input.md`, `time-input.md`, `number-input.md`, `tag-input.md`,
//! `file-upload.md`).

use serde::Deserialize;
use seroni_i18n::args;

use crate::html::{Attrs, Html, HtmlBuf, RenderCtx, cx, validate_id};
use crate::kit::forms::INPUT_CLASSES;
use crate::kit::icon::icon_named;

/// Props for [`date_input`] (`date-input.md`): the browser's own date input. `value`, `min` and
/// `max` are `YYYY-MM-DD` and are not checked: the server parses what is submitted.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DateInputProps {
    /// Element id.
    #[serde(default)]
    pub id: String,
    /// Form field name.
    #[serde(default)]
    pub name: String,
    /// Initial value (`YYYY-MM-DD`); omitted when empty.
    #[serde(default)]
    pub value: String,
    /// First day the picker offers (`YYYY-MM-DD`).
    #[serde(default)]
    pub min: String,
    /// Last day the picker offers (`YYYY-MM-DD`).
    #[serde(default)]
    pub max: String,
    /// Marks the input as required.
    #[serde(default)]
    pub required: bool,
    /// Disables the input.
    #[serde(default)]
    pub disabled: bool,
    /// Sets `aria-invalid="true"`.
    #[serde(default)]
    pub invalid: bool,
    /// Id of the error or help text (`aria-describedby`).
    #[serde(default)]
    pub described_by: String,
    /// Extra CSS classes appended after the spec classes.
    #[serde(default)]
    pub class: String,
    /// Extra HTML attributes spread onto the `<input>`.
    #[serde(default)]
    pub attrs: Attrs,
}

/// Props for [`time_input`] (`time-input.md`): the browser's own time input. `value`, `min` and
/// `max` are 24-hour `HH:MM` or `HH:MM:SS`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimeInputProps {
    /// Element id.
    #[serde(default)]
    pub id: String,
    /// Form field name.
    #[serde(default)]
    pub name: String,
    /// Initial value (`HH:MM` or `HH:MM:SS`); omitted when empty.
    #[serde(default)]
    pub value: String,
    /// Earliest time.
    #[serde(default)]
    pub min: String,
    /// Latest time.
    #[serde(default)]
    pub max: String,
    /// Seconds between allowed values (`"900"` for quarter hours, `"1"` to show and submit
    /// seconds); empty is whole minutes.
    #[serde(default)]
    pub step: String,
    /// Marks the input as required.
    #[serde(default)]
    pub required: bool,
    /// Disables the input.
    #[serde(default)]
    pub disabled: bool,
    /// Sets `aria-invalid="true"`.
    #[serde(default)]
    pub invalid: bool,
    /// Id of the error or help text (`aria-describedby`).
    #[serde(default)]
    pub described_by: String,
    /// Extra CSS classes appended after the spec classes.
    #[serde(default)]
    pub class: String,
    /// Extra HTML attributes spread onto the `<input>`.
    #[serde(default)]
    pub attrs: Attrs,
}

/// The date and time inputs' shared markup: `input.md`'s classes on the browser's control.
fn native_input(kind: &str, p: &TimeInputProps) -> Html {
    let mut b = HtmlBuf::new();
    b.open("input")
        .attr("type", kind)
        .attr("class", &cx(&[INPUT_CLASSES, &p.class]))
        .opt_attr("id", &p.id)
        .opt_attr("name", &p.name)
        .opt_attr("value", &p.value)
        .opt_attr("min", &p.min)
        .opt_attr("max", &p.max)
        .opt_attr("step", &p.step)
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

/// Renders the browser's date input (`date-input.md`).
#[must_use]
pub fn date_input(_ctx: &RenderCtx, p: &DateInputProps) -> Html {
    native_input(
        "date",
        &TimeInputProps {
            id: p.id.clone(),
            name: p.name.clone(),
            value: p.value.clone(),
            min: p.min.clone(),
            max: p.max.clone(),
            step: String::new(),
            required: p.required,
            disabled: p.disabled,
            invalid: p.invalid,
            described_by: p.described_by.clone(),
            class: p.class.clone(),
            attrs: p.attrs.clone(),
        },
    )
}

/// Renders the browser's time input (`time-input.md`).
#[must_use]
pub fn time_input(_ctx: &RenderCtx, p: &TimeInputProps) -> Html {
    native_input("time", p)
}

/// Props for [`number_input`] (`number-input.md`). The numbers are strings, so what the server
/// wrote is what the browser reads (`"2.50"` stays `"2.50"`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NumberInputProps {
    /// Element id of the `<input>` (required, id-safe).
    #[serde(default)]
    pub id: String,
    /// Form field name.
    #[serde(default)]
    pub name: String,
    /// Initial value as plain decimal text; omitted when empty.
    #[serde(default)]
    pub value: String,
    /// Smallest allowed value.
    #[serde(default)]
    pub min: String,
    /// Largest allowed value.
    #[serde(default)]
    pub max: String,
    /// The browser's step (`"0.5"`); empty is 1. Never `"any"`: the buttons cannot step it.
    #[serde(default)]
    pub step: String,
    /// Placeholder text.
    #[serde(default)]
    pub placeholder: String,
    /// Marks the input as required.
    #[serde(default)]
    pub required: bool,
    /// Disables the input and both buttons.
    #[serde(default)]
    pub disabled: bool,
    /// Sets `aria-invalid="true"` on the input.
    #[serde(default)]
    pub invalid: bool,
    /// Id of the error or help text (`aria-describedby` on the input).
    #[serde(default)]
    pub described_by: String,
    /// Extra CSS classes on the root.
    #[serde(default)]
    pub class: String,
    /// Extra HTML attributes spread onto the `<input>`.
    #[serde(default)]
    pub attrs: Attrs,
}

/// Calls the input's own `stepDown` or `stepUp` (the step, the bounds and the rounding are the
/// browser's), then dispatches `input` and `change` from the input, as typing would.
fn number_step_expr(method: &str) -> String {
    format!(
        "const i = el.parentElement.querySelector('input'); i.{method}(); i.dispatchEvent(new Event('input', {{bubbles: true}})); i.dispatchEvent(new Event('change', {{bubbles: true}}))"
    )
}

fn number_step_button(
    b: &mut HtmlBuf,
    ctx: &RenderCtx,
    label_key: &str,
    disabled: bool,
    method: &str,
    icon: &str,
) {
    b.open("button")
        .attr("type", "button")
        .attr("class", "fc-number-step")
        .attr("tabindex", "-1")
        .attr("aria-label", &ctx.t(label_key))
        .bool_attr("disabled", disabled)
        .attr("data-on:click", &number_step_expr(method))
        .gt()
        .push(&icon_named(ctx, icon, "size-4"))
        .close("button");
}

/// Renders the native number input between a decrease and an increase button
/// (`number-input.md`).
#[must_use]
pub fn number_input(ctx: &RenderCtx, p: &NumberInputProps) -> Html {
    let id = validate_id(&p.id);
    let mut b = HtmlBuf::new();
    b.open("div")
        .attr("class", &cx(&["fc-number", &p.class]))
        .gt();
    number_step_button(
        &mut b,
        ctx,
        "kit.number.decrease",
        p.disabled,
        "stepDown",
        "minus",
    );
    b.open("input")
        .attr("type", "number")
        .attr("class", &format!("{INPUT_CLASSES} fc-number-input"))
        .attr("id", id)
        .opt_attr("name", &p.name)
        .opt_attr("value", &p.value)
        .opt_attr("min", &p.min)
        .opt_attr("max", &p.max)
        .opt_attr("step", &p.step)
        .opt_attr("placeholder", &p.placeholder)
        .bool_attr("required", p.required)
        .bool_attr("disabled", p.disabled);
    if p.invalid {
        b.attr("aria-invalid", "true");
    }
    b.opt_attr("aria-describedby", &p.described_by)
        .spread_attrs(&p.attrs)
        .gt();
    number_step_button(
        &mut b,
        ctx,
        "kit.number.increase",
        p.disabled,
        "stepUp",
        "plus",
    );
    b.close("div");
    b.finish()
}

/// Props for [`tag_input`] (`tag-input.md`): free-text values under one name. The entry carries
/// the same name, so the server reads every value of `name`, splits each on commas, trims, and
/// drops empty parts and repeats.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TagInputProps {
    /// Root id (required, id-safe); the parts derive from it (`{id}-list`, `{id}-entry`).
    #[serde(default)]
    pub id: String,
    /// Name every value posts under (required).
    #[serde(default)]
    pub name: String,
    /// The tags, in the order given.
    #[serde(default)]
    pub values: Vec<String>,
    /// The entry's placeholder.
    #[serde(default)]
    pub placeholder: String,
    /// The most tags the page will add; 0 is no limit. The server enforces the limit.
    #[serde(default)]
    pub max: i64,
    /// The entry's `maxlength`; 0 is none.
    #[serde(default)]
    pub max_length: i64,
    /// Disables the entry, the hidden inputs and the remove buttons: nothing is posted.
    #[serde(default)]
    pub disabled: bool,
    /// Sets `aria-invalid="true"` on the entry.
    #[serde(default)]
    pub invalid: bool,
    /// Id of the error or help text (`aria-describedby` on the entry).
    #[serde(default)]
    pub described_by: String,
    /// Extra CSS classes on the root.
    #[serde(default)]
    pub class: String,
    /// Extra HTML attributes spread onto the entry (`list`, `aria-label`).
    #[serde(default)]
    pub attrs: Attrs,
}

/// Serves every remove button, also those of tags added in the page, and puts focus in the entry.
const TAGS_CLICK_EXPR: &str = "const b = evt.target.closest('.fc-tags-remove'); if (b) { b.closest('.fc-tags-item').remove(); el.dispatchEvent(new Event('input', {bubbles: true})) }; el.querySelector('.fc-tags-entry').focus()";

/// Turns Enter (with text) and a comma into a change event on the entry; Backspace in an empty
/// entry removes the last tag.
const TAGS_KEY_EXPR: &str = "const t = evt.target; if (!evt.isComposing && t.matches('.fc-tags-entry')) { if (evt.key === ',' || (evt.key === 'Enter' && t.value.trim())) { evt.preventDefault(); t.dispatchEvent(new Event('change', {bubbles: true})) } else if (evt.key === 'Backspace' && !t.value) { const last = el.querySelector('.fc-tags-list > :last-child'); if (last) { last.remove(); el.dispatchEvent(new Event('input', {bubbles: true})) } } }";

/// Adds what the entry holds: each part between commas, trimmed, unless it is in the list already
/// or the list is full. The typed text reaches the page only through `textContent`, `value` and
/// `setAttribute`; the catalog message is quoted for JavaScript.
fn tags_add_expr(ctx: &RenderCtx) -> String {
    format!(
        "const t = evt.target; if (t.matches('.fc-tags-entry')) {{ const list = el.querySelector('.fc-tags-list'); t.value.split(',').map(v => v.trim()).filter(Boolean).forEach(v => {{ if ([...list.querySelectorAll('input')].some(i => i.value === v) || (el.dataset.max && list.children.length >= Number(el.dataset.max))) {{ return }} const item = el.querySelector('.fc-tags-proto > li').cloneNode(true); item.querySelector('span').textContent = v; const i = item.querySelector('input'); i.disabled = false; i.value = v; item.querySelector('button').setAttribute('aria-label', {}); list.append(item) }}); t.value = ''; el.dispatchEvent(new Event('input', {{bubbles: true}})) }}",
        ctx.js_message("kit.tags.remove", "label", "v")
    )
}

#[expect(
    clippy::panic,
    reason = "contract section 3: a tag input without a name is a programming error and must panic"
)]
fn tag_name(p: &TagInputProps) -> &str {
    if p.name.is_empty() {
        panic!("kit: tag input: name is required: every value posts under it (tag-input.md)");
    }
    &p.name
}

/// Applies the rule a server applies to what a tag input posts (`tag-input.md`, "What the form
/// posts, and what the server does with it"): every value posted under the input's name, in
/// order, is split on commas, each part trimmed, and empty parts and repeats dropped (the first
/// occurrence is kept). The entry posts under the same name as the tags, so this also reads what
/// the user typed and did not turn into a tag. Give it every value of the name, not the first one.
#[must_use]
pub fn tag_values<I, S>(posted: I) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut out: Vec<String> = Vec::new();
    for value in posted {
        for part in value.as_ref().split(',') {
            let part = part.trim();
            if !part.is_empty() && !out.iter().any(|kept| kept == part) {
                out.push(part.to_owned());
            }
        }
    }
    out
}

/// Renders the tag input (`tag-input.md`).
#[must_use]
pub fn tag_input(ctx: &RenderCtx, p: &TagInputProps) -> Html {
    let id = validate_id(&p.id);
    let name = tag_name(p);
    let mut b = HtmlBuf::new();
    b.open("div")
        .attr("id", id)
        .attr("class", &cx(&["fc-tags", &p.class]));
    if p.max > 0 {
        b.attr("data-max", &p.max.to_string());
    }
    b.attr("data-on:click", TAGS_CLICK_EXPR)
        .attr("data-on:keydown", TAGS_KEY_EXPR)
        .attr("data-on:change", &tags_add_expr(ctx))
        .gt();

    b.open("ul")
        .attr("id", &format!("{id}-list"))
        .attr("class", "fc-tags-list")
        .gt();
    for v in &p.values {
        b.open("li").attr("class", "fc-tags-item").gt();
        b.open("span").gt().text(v).close("span");
        b.open("input")
            .attr("type", "hidden")
            .attr("name", name)
            .attr("value", v)
            .bool_attr("disabled", p.disabled)
            .gt();
        b.open("button")
            .attr("type", "button")
            .attr("class", "fc-tags-remove")
            .attr(
                "aria-label",
                &ctx.t_args("kit.tags.remove", &args([("label", v)])),
            )
            .bool_attr("disabled", p.disabled)
            .gt()
            .push(&icon_named(ctx, "x", "size-3"))
            .close("button");
        b.close("li");
    }
    b.close("ul");

    b.open("input")
        .attr("type", "text")
        .attr("id", &format!("{id}-entry"))
        .attr("class", "fc-tags-entry")
        .attr("name", name)
        .opt_attr("placeholder", &p.placeholder)
        .attr("autocomplete", "off");
    if p.max_length > 0 {
        b.attr("maxlength", &p.max_length.to_string());
    }
    b.bool_attr("disabled", p.disabled);
    if p.invalid {
        b.attr("aria-invalid", "true");
    }
    b.opt_attr("aria-describedby", &p.described_by)
        .spread_attrs(&p.attrs)
        .gt();

    b.open("ul")
        .bool_attr("hidden", true)
        .attr("class", "fc-tags-proto")
        .gt();
    b.open("li").attr("class", "fc-tags-item").gt();
    b.open("span").gt().close("span");
    b.open("input")
        .attr("type", "hidden")
        .attr("name", name)
        .bool_attr("disabled", true)
        .gt();
    b.open("button")
        .attr("type", "button")
        .attr("class", "fc-tags-remove")
        .gt()
        .push(&icon_named(ctx, "x", "size-3"))
        .close("button");
    b.close("li").close("ul");

    b.close("div");
    b.finish()
}

/// Props for [`file_upload`] (`file-upload.md`): a drop zone around the browser's file input. The
/// form is `multipart/form-data`; everything the page checks, the server checks again.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FileUploadProps {
    /// Element id of the `<input>` (required, id-safe).
    #[serde(default)]
    pub id: String,
    /// Form field name.
    #[serde(default)]
    pub name: String,
    /// The zone's line of text (defaults from the catalog).
    #[serde(default)]
    pub title: String,
    /// What is accepted, in words (`"PDF, up to 10 MB"`).
    #[serde(default)]
    pub hint: String,
    /// The input's `accept` (`".pdf,application/pdf"`, `"image/*"`).
    #[serde(default)]
    pub accept: String,
    /// Allows several files.
    #[serde(default)]
    pub multiple: bool,
    /// Marks the input as required.
    #[serde(default)]
    pub required: bool,
    /// Disables the input.
    #[serde(default)]
    pub disabled: bool,
    /// Sets `aria-invalid="true"`.
    #[serde(default)]
    pub invalid: bool,
    /// Id of the error text, after the hint in `aria-describedby`.
    #[serde(default)]
    pub described_by: String,
    /// Adds the early size check; 0 is none. With it the control sets the input's
    /// `data-on:change` itself.
    #[serde(default)]
    pub max_bytes: i64,
    /// Extra CSS classes on the root.
    #[serde(default)]
    pub class: String,
    /// Extra HTML attributes spread onto the `<input>`.
    #[serde(default)]
    pub attrs: Attrs,
}

const UPLOAD_OVER_EXPR: &str = "el.classList.add('fc-upload-over')";

const UPLOAD_LEAVE_EXPR: &str =
    "el.contains(evt.relatedTarget) || el.classList.remove('fc-upload-over')";

/// Gives the dropped files to the input (the first one to a single-file input) and dispatches
/// `change` from it.
const UPLOAD_DROP_EXPR: &str = "el.classList.remove('fc-upload-over'); const i = el.querySelector('.fc-upload-input'); const f = evt.dataTransfer.files; if (!i.disabled && f.length) { if (i.multiple) { i.files = f } else { const d = new DataTransfer(); d.items.add(f[0]); i.files = d.files }; i.dispatchEvent(new Event('change', {bubbles: true})) }";

/// Refuses a chosen file above `data-max-bytes` with the message in `data-too-large`.
const UPLOAD_CHECK_EXPR: &str = "const big = [...el.files].some(f => f.size > Number(el.dataset.maxBytes)); el.setCustomValidity(big ? el.dataset.tooLarge : ''); big && el.reportValidity()";

/// Renders the file upload zone (`file-upload.md`).
#[must_use]
pub fn file_upload(ctx: &RenderCtx, p: &FileUploadProps) -> Html {
    let id = validate_id(&p.id);
    let title = if !p.title.is_empty() {
        p.title.clone()
    } else if p.multiple {
        ctx.t("kit.upload.title_multiple")
    } else {
        ctx.t("kit.upload.title")
    };
    let hint_id = format!("{id}-hint");
    let described_by = if p.hint.is_empty() {
        p.described_by.clone()
    } else {
        cx(&[&hint_id, &p.described_by])
    };

    let mut b = HtmlBuf::new();
    b.open("div")
        .attr("class", &cx(&["fc-upload", &p.class]))
        .attr("data-on:dragover__prevent", UPLOAD_OVER_EXPR)
        .attr("data-on:dragleave", UPLOAD_LEAVE_EXPR)
        .attr("data-on:drop__prevent", UPLOAD_DROP_EXPR)
        .gt();
    b.push(&icon_named(ctx, "upload", "fc-upload-icon"));
    b.open("p")
        .attr("class", "fc-upload-title")
        .gt()
        .text(&title)
        .close("p");
    if !p.hint.is_empty() {
        b.open("p")
            .attr("id", &hint_id)
            .attr("class", "fc-upload-hint")
            .gt()
            .text(&p.hint)
            .close("p");
    }
    b.open("input")
        .attr("type", "file")
        .attr("id", id)
        .opt_attr("name", &p.name)
        .attr("class", "fc-upload-input")
        .opt_attr("accept", &p.accept)
        .bool_attr("multiple", p.multiple)
        .bool_attr("required", p.required)
        .bool_attr("disabled", p.disabled);
    if p.invalid {
        b.attr("aria-invalid", "true");
    }
    b.opt_attr("aria-describedby", &described_by);
    if p.max_bytes > 0 {
        b.attr("data-max-bytes", &p.max_bytes.to_string())
            .attr("data-too-large", &ctx.t("kit.upload.too_large"))
            .attr("data-on:change", UPLOAD_CHECK_EXPR);
    }
    b.spread_attrs(&p.attrs).gt();
    b.close("div");
    b.finish()
}

#[cfg(test)]
mod tests {
    use seroni_i18n::Localizer;

    use super::*;
    use crate::assets::Assets;

    #[test]
    fn the_embedded_sprite_has_the_icons_the_new_components_draw() {
        let assets = Assets::load();
        for name in [
            "minus",
            "plus",
            "x",
            "upload",
            "check",
            "chevron-right",
            "chevron-left",
            "search",
            "folder",
            "calendar",
        ] {
            assert!(assets.has_icon(name), "sprite has no icon {name:?}");
        }
    }

    #[test]
    #[should_panic(expected = "name is required")]
    fn tag_input_without_a_name_is_refused() {
        let p = TagInputProps {
            id: "labels".to_owned(),
            ..Default::default()
        };
        let _html = tag_input(&RenderCtx::default(), &p);
    }

    #[test]
    #[should_panic(expected = "invalid element id")]
    fn tag_input_with_an_invalid_id_is_refused() {
        let p = TagInputProps {
            id: "bad id".to_owned(),
            name: "labels".to_owned(),
            ..Default::default()
        };
        let _html = tag_input(&RenderCtx::default(), &p);
    }

    #[test]
    #[should_panic(expected = "invalid element id")]
    fn number_input_without_an_id_is_refused() {
        let _html = number_input(&RenderCtx::default(), &NumberInputProps::default());
    }

    #[test]
    #[should_panic(expected = "invalid element id")]
    fn file_upload_with_an_invalid_id_is_refused() {
        let p = FileUploadProps {
            id: "1doc".to_owned(),
            ..Default::default()
        };
        let _html = file_upload(&RenderCtx::default(), &p);
    }

    #[test]
    fn tag_values_splits_trims_and_drops_empty_parts_and_repeats() {
        let posted = ["urgent", "fragile", "cold, urgent ,  heavy load", "", " , "];
        assert_eq!(
            tag_values(posted),
            ["urgent", "fragile", "cold", "heavy load"]
        );
        let owned: Vec<String> = posted.iter().map(|s| (*s).to_owned()).collect();
        assert_eq!(
            tag_values(&owned),
            ["urgent", "fragile", "cold", "heavy load"]
        );
        assert!(tag_values(Vec::<String>::new()).is_empty());
        assert_eq!(tag_values(["Urgent,urgent"]), ["Urgent", "urgent"]);
    }

    #[test]
    fn the_remove_message_is_quoted_for_javascript_in_the_locale() {
        let p = TagInputProps {
            id: "labels".to_owned(),
            name: "labels".to_owned(),
            values: vec!["dringend".to_owned()],
            ..Default::default()
        };
        let af = RenderCtx::with_localizer(Localizer::kit_for("af"));
        let html = tag_input(&af, &p).into_string();
        assert!(html.contains("aria-label=\"Verwyder dringend\""), "{html}");
        assert!(
            html.contains("setAttribute(&#39;aria-label&#39;, &#39;Verwyder &#39; + v)"),
            "{html}"
        );
    }

    #[test]
    fn a_tag_value_never_enters_an_expression() {
        let p = TagInputProps {
            id: "labels".to_owned(),
            name: "labels".to_owned(),
            values: vec!["'); alert(1); ('".to_owned()],
            ..Default::default()
        };
        let html = tag_input(&RenderCtx::default(), &p).into_string();
        assert!(!html.contains("alert(1); ('"), "{html}");
        assert!(
            html.contains("value=\"&#39;); alert(1); (&#39;\""),
            "{html}"
        );
        assert!(
            html.contains("aria-label=\"Remove &#39;); alert(1); (&#39;\""),
            "{html}"
        );
    }
}
