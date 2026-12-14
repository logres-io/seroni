//! Lucide sprite icon component (`ui-kit/components/_conventions.md`).

use serde::Deserialize;

use crate::html::{Html, HtmlBuf, RenderCtx};

/// Props for [`icon`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IconProps {
    /// Lucide icon name without the `i-` prefix (e.g. `"x"`, `"search"`).
    #[serde(default)]
    pub name: String,
    /// Optional CSS classes on the `<svg>`.
    #[serde(default)]
    pub class: String,
    /// Accessible label (`role="img" aria-label=...`). When empty, renders `aria-hidden="true"`.
    #[serde(default)]
    pub label: String,
}

/// Renders `<svg width="1em" height="1em"><use href="sprite#i-name"></use></svg>`.
#[must_use]
pub fn icon(ctx: &RenderCtx, p: &IconProps) -> Html {
    let mut b = HtmlBuf::new();
    b.open("svg")
        .attr("width", "1em")
        .attr("height", "1em")
        .opt_attr("class", &p.class);
    if !p.label.is_empty() {
        b.attr("role", "img").attr("aria-label", &p.label);
    } else {
        b.attr("aria-hidden", "true");
    }
    b.gt();
    b.open("use")
        .url_attr("href", &ctx.icon_href(&p.name))
        .gt()
        .close("use");
    b.close("svg");
    b.finish()
}

/// Convenience helper for rendering a decorative icon with optional CSS class.
#[must_use]
pub fn icon_named(ctx: &RenderCtx, name: &str, class: &str) -> Html {
    icon(
        ctx,
        &IconProps {
            name: name.to_owned(),
            class: class.to_owned(),
            label: String::new(),
        },
    )
}
