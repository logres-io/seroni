//! Mermaid diagram component (`ui-kit/components/diagram.md`).

use serde::Deserialize;
use seroni_i18n::Args;

use crate::html::{Html, HtmlBuf, RenderCtx, cx};

const DIAGRAM_VIEW_CLASSES: &str = "fc-diagram-view overflow-auto rounded-md border border-border bg-card p-4 [&_svg]:mx-auto [&_svg]:block [&_svg]:h-auto [&_svg]:max-w-full";

/// Props for [`diagram`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DiagramProps {
    /// Accessible diagram label (`aria-label` on view and interpolated into source `<pre>` label).
    #[serde(default)]
    pub label: String,
    /// URL of the Mermaid JS bundle (URL-checked into `data-bundle`).
    #[serde(default)]
    pub bundle: String,
    /// Extra CSS classes appended after `block` on `<fc-diagram>`.
    #[serde(default)]
    pub class: String,
}

/// Renders a `<fc-diagram>` container with an ignored SVG target and collapsible source `<details>`
/// (`diagram.md`).
#[must_use]
pub fn diagram(ctx: &RenderCtx, p: &DiagramProps, slot: &Html) -> Html {
    let host_cls = cx(&["block", &p.class]);
    let mut args = Args::new();
    args.insert("label".to_owned(), p.label.clone());
    let source_label = ctx.t_args("kit.diagram.source_label", &args);

    let mut b = HtmlBuf::new();
    b.open("fc-diagram")
        .attr("class", &host_cls)
        .url_attr("data-bundle", &p.bundle)
        .gt();
    b.open("div")
        .attr("class", DIAGRAM_VIEW_CLASSES)
        .attr("role", "img")
        .attr("aria-label", &p.label)
        .bool_attr("hidden", true)
        .bool_attr("data-ignore", true)
        .gt()
        .close("div");
    b.open("details").attr("class", "mt-3 text-sm").gt();
    b.open("summary")
        .attr("class", "cursor-pointer text-muted-foreground")
        .gt()
        .text(&ctx.t("kit.diagram.source"))
        .close("summary");
    b.open("pre")
        .attr("class", "fc-code-block mt-2")
        .attr("tabindex", "0")
        .attr("aria-label", &source_label)
        .gt()
        .open("code")
        .gt()
        .push(slot)
        .close("code")
        .close("pre");
    b.close("details");
    b.close("fc-diagram");
    b.finish()
}
