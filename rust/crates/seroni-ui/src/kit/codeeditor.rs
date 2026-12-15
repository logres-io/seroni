//! CodeMirror-enhanced code editor component (`ui-kit/components/code-editor.md`).

use serde::Deserialize;

use crate::html::{Attrs, Html, HtmlBuf, RenderCtx, cx};

const TEXTAREA_CLASSES: &str = "field-sizing-content min-h-16 w-full rounded-lg border border-input bg-card px-3 py-2 text-sm transition-colors outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 aria-invalid:border-destructive aria-invalid:focus-visible:ring-destructive focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50";

/// Props for [`code_editor`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodeEditorProps {
    /// Optional `<textarea>` element `id`.
    #[serde(default)]
    pub id: String,
    /// Optional form field `name`.
    #[serde(default)]
    pub name: String,
    /// Initial editor text.
    #[serde(default)]
    pub value: String,
    /// Syntax language (`"json"`, `"yaml"`, or empty for plain text).
    #[serde(default)]
    pub language: String,
    /// Read-only state on both `<fc-code-editor>` and `<textarea>`.
    #[serde(default)]
    pub read_only: bool,
    /// Accessible name (`aria-label`) on the `<textarea>`.
    #[serde(default)]
    pub label: String,
    /// Optional visible row count when greater than `0`.
    #[serde(default)]
    pub rows: i32,
    /// When `true`, sets `aria-invalid="true"`.
    #[serde(default)]
    pub invalid: bool,
    /// Optional `aria-describedby` element id list.
    #[serde(default)]
    pub described_by: String,
    /// Extra CSS classes appended after `block` on `<fc-code-editor>`.
    #[serde(default)]
    pub class: String,
    /// Extra HTML attributes spread onto the `<textarea>`.
    #[serde(default)]
    pub attrs: Attrs,
}

/// Renders `<fc-code-editor>` wrapping a progressively enhanced `<textarea>` (`code-editor.md`).
#[must_use]
pub fn code_editor(_ctx: &RenderCtx, p: &CodeEditorProps) -> Html {
    let host_cls = cx(&["block", &p.class]);
    let mut b = HtmlBuf::new();
    b.open("fc-code-editor")
        .attr("class", &host_cls)
        .opt_attr("language", &p.language)
        .bool_attr("readonly", p.read_only)
        .gt();
    b.open("textarea")
        .attr("class", &format!("{TEXTAREA_CLASSES} font-mono"))
        .opt_attr("id", &p.id)
        .opt_attr("name", &p.name)
        .opt_attr("aria-label", &p.label);
    if p.rows > 0 {
        b.attr("rows", &p.rows.to_string());
    }
    b.bool_attr("readonly", p.read_only)
        .attr("spellcheck", "false");
    if p.invalid {
        b.attr("aria-invalid", "true");
    }
    b.opt_attr("aria-describedby", &p.described_by)
        .spread_attrs(&p.attrs)
        .gt()
        .text(&p.value)
        .close("textarea")
        .close("fc-code-editor");
    b.finish()
}
