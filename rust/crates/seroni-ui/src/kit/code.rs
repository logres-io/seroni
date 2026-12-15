//! Event-type code chips, dark code block, and pretty-printed JSON block components
//! (`ui-kit/components/code-chips.md`, `code-block.md`, `json-block.md`).

use serde::Deserialize;
use serde_json::{Value, to_string_pretty};

use crate::html::{Attrs, Html, HtmlBuf, RenderCtx, cx, validate_id};

const CODE_KINDS: [&str; 4] = ["app", "subdomain", "aggregate", "event"];

fn code_kind(index: usize) -> &'static str {
    CODE_KINDS.get(index).copied().unwrap_or("event")
}

/// Props for [`code_chips`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodeChipsProps {
    /// Colon-separated event-type code (each segment is escaped).
    #[serde(default)]
    pub code: String,
    /// Optional per-segment extra HTML attributes (e.g. `data-text` for live previews).
    #[serde(default)]
    pub segment_attrs: Vec<Attrs>,
    /// Extra CSS classes appended after `fc-code`.
    #[serde(default)]
    pub class: String,
}

/// Renders a colon-separated event-type code as color-coded segments (`code-chips.md`).
#[must_use]
pub fn code_chips(_ctx: &RenderCtx, p: &CodeChipsProps) -> Html {
    let cls = cx(&["fc-code", &p.class]);
    let mut b = HtmlBuf::new();
    b.open("span").attr("class", &cls).gt();
    for (i, seg) in p.code.split(':').enumerate() {
        if i > 0 {
            b.open("span")
                .attr("class", "fc-code-sep")
                .gt()
                .text(":")
                .close("span");
        }
        b.open("span")
            .attr("class", &format!("fc-code-seg {}", code_kind(i)));
        if let Some(attrs) = p.segment_attrs.get(i) {
            b.spread_attrs(attrs);
        }
        b.gt().text(seg).close("span");
    }
    b.close("span");
    b.finish()
}

/// Props for [`code_block`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodeBlockProps {
    /// Optional element `id` (validated with [`validate_id`] when non-empty).
    #[serde(default)]
    pub id: String,
    /// Accessible name (`aria-label`).
    #[serde(default)]
    pub label: String,
    /// Extra CSS classes appended after `fc-code-block`.
    #[serde(default)]
    pub class: String,
}

/// Renders a dark, scrollable, keyboard-focusable code block (`code-block.md`).
#[must_use]
pub fn code_block(_ctx: &RenderCtx, p: &CodeBlockProps, slot: &Html) -> Html {
    let cls = cx(&["fc-code-block", &p.class]);
    let mut b = HtmlBuf::new();
    b.open("pre");
    if !p.id.is_empty() {
        b.attr("id", validate_id(&p.id));
    }
    b.attr("class", &cls)
        .attr("tabindex", "0")
        .attr("aria-label", &p.label)
        .gt()
        .open("code")
        .gt()
        .push(slot)
        .close("code")
        .close("pre");
    b.finish()
}

/// Returns the Datastar expression that copies the text content of element `id` to the clipboard
/// (`code-block.md`).
#[must_use]
pub fn copy_text(id: &str) -> String {
    format!(
        "navigator.clipboard.writeText(document.getElementById('{}').textContent)",
        validate_id(id)
    )
}

/// Props for [`json_block`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct JsonBlockProps {
    /// JSON value pretty-printed on the server (preserves key order; defaults to `null`).
    #[serde(default)]
    pub value: Value,
    /// Extra HTML attributes spread onto the `<pre>`.
    #[serde(default)]
    pub attrs: Attrs,
    /// Extra CSS classes appended after `fc-json`.
    #[serde(default)]
    pub class: String,
}

/// Renders pretty-printed, HTML-escaped JSON inside a scrollable `<pre class="fc-json">`
/// (`json-block.md`).
#[must_use]
pub fn json_block(_ctx: &RenderCtx, p: &JsonBlockProps) -> Html {
    let cls = cx(&["fc-json", &p.class]);
    let pretty = to_string_pretty(&p.value).unwrap_or_else(|_| "null".to_owned());
    let mut b = HtmlBuf::new();
    b.open("pre")
        .attr("class", &cls)
        .spread_attrs(&p.attrs)
        .gt()
        .text(&pretty)
        .close("pre");
    b.finish()
}
