//! Sanitized server-rendered Markdown component (`ui-kit/components/markdown.md`).

use serde::Deserialize;

use crate::html::{Html, HtmlBuf, RenderCtx, cx};
use crate::md::render_markdown;

/// Props for [`markdown`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MarkdownProps {
    /// Markdown source (sanitized via [`render_markdown`]).
    #[serde(default)]
    pub source: String,
    /// Extra CSS classes appended after `fc-markdown`.
    #[serde(default)]
    pub class: String,
}

/// Renders sanitized GFM Markdown inside `.fc-markdown` (`markdown.md`).
#[must_use]
pub fn markdown(_ctx: &RenderCtx, p: &MarkdownProps) -> Html {
    let cls = cx(&["fc-markdown", &p.class]);
    let mut b = HtmlBuf::new();
    b.open("div")
        .attr("class", &cls)
        .gt()
        .push(&render_markdown(&p.source))
        .close("div");
    b.finish()
}
