//! Surface, tooltip, hover-card, and dropdown-menu components, plus shared popover-anchor
//! and non-empty slot helpers (`ui-kit/components/card.md`, `tooltip.md`, `hover-card.md`,
//! `dropdown-menu.md`).

use serde::Deserialize;

use crate::html::{Html, HtmlBuf, RenderCtx, cx, one_of, pick, validate_id};

/// Datastar `data-on:toggle__capture` expression that positions a native `[popover]`
/// 6px below and right-aligned with its preceding trigger element (`table-toolbar.md`,
/// `row-actions.md`).
pub const POPOVER_ANCHOR_EXPR: &str = "evt.newState === 'open' && (el.style.top = (el.previousElementSibling.getBoundingClientRect().bottom + 6) + 'px'); evt.newState === 'open' && (el.style.left = Math.max(16, el.previousElementSibling.getBoundingClientRect().right - el.offsetWidth) + 'px')";

const CARD_CLASSES: &str = "flex flex-col gap-5 rounded-xl border border-border bg-card py-6 text-card-foreground shadow-sm";
const CARD_HEADER_CLASSES: &str = "flex flex-col gap-1.5 px-6";
const CARD_TITLE_CLASSES: &str = "text-base leading-none font-semibold";
const CARD_DESC_CLASSES: &str = "text-sm text-muted-foreground";
const CARD_CONTENT_CLASSES: &str = "px-6";
const CARD_FOOTER_CLASSES: &str = "flex items-center gap-2 px-6";

const CARD_HEADING_LEVELS: [&str; 6] = ["1", "2", "3", "4", "5", "6"];

const TOOLTIP_WRAP: &str = "group relative inline-flex";
const TOOLTIP_BUBBLE: &str = "pointer-events-none invisible absolute bottom-full left-1/2 z-50 mb-2 -translate-x-1/2 rounded-md bg-foreground px-2.5 py-1 text-xs font-medium text-background opacity-0 shadow-sm whitespace-nowrap [transition:opacity_150ms_ease-out,visibility_150ms_allow-discrete] group-hover:visible group-hover:opacity-100 group-focus-within:visible group-focus-within:opacity-100";

const HOVER_CARD_CONTENT: &str = "flex flex-col gap-2 invisible absolute top-full left-0 z-50 mt-2 w-64 rounded-lg border border-border bg-popover p-4 text-popover-foreground opacity-0 shadow-sm [transition:opacity_150ms_ease-out_300ms,visibility_150ms_allow-discrete_300ms] group-hover:visible group-hover:opacity-100 group-focus-within:visible group-focus-within:opacity-100";

const DROPDOWN_ROOT: &str = "group relative inline-block";
const DROPDOWN_SUMMARY: &str = "cursor-pointer list-none [&::-webkit-details-marker]:hidden";
const DROPDOWN_PANEL: &str = "absolute z-50 min-w-40 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-sm";
const DROPDOWN_OUTSIDE_CLICK: &str = "el.open && !el.contains(evt.target) && (el.open = false)";
const DROPDOWN_ESCAPE: &str =
    "evt.key === 'Escape' && el.open && (el.open = false, el.querySelector('summary').focus())";

const DROPDOWN_ALIGNS: [(&str, &str); 2] = [
    ("left", "top-full left-0 mt-1"),
    ("right", "top-full right-0 mt-1"),
];

/// Reports whether a rendered slot fragment contains non-whitespace markup.
#[must_use]
pub fn has_slot(slot: &Html) -> bool {
    !slot.as_str().trim().is_empty()
}

/// Props for [`card`] (`card.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CardProps {
    /// Optional card heading text.
    #[serde(default)]
    pub title: String,
    /// Optional description text rendered under the title.
    #[serde(default)]
    pub description: String,
    /// Heading level `1`–`6` (`0` defaults to `3`, rendering `<h3>`).
    #[serde(default)]
    pub heading_level: i32,
    /// Extra CSS classes appended on the root card `<div>`.
    #[serde(default)]
    pub class: String,
}

impl CardProps {
    fn heading_tag(&self) -> &'static str {
        let raw = if self.heading_level == 0 {
            String::new()
        } else {
            self.heading_level.to_string()
        };
        match one_of("card heading level", &raw, "3", &CARD_HEADING_LEVELS) {
            "1" => "h1",
            "2" => "h2",
            "4" => "h4",
            "5" => "h5",
            "6" => "h6",
            _ => "h3",
        }
    }
}

/// Renders a bordered card surface with optional header, content, and footer regions (`card.md`).
#[must_use]
pub fn card(_ctx: &RenderCtx, p: &CardProps, slot: &Html, footer: &Html) -> Html {
    let cls = cx(&[CARD_CLASSES, &p.class]);
    let mut b = HtmlBuf::new();
    b.open("div").attr("class", &cls).gt();

    if !p.title.is_empty() || !p.description.is_empty() {
        b.open("div").attr("class", CARD_HEADER_CLASSES).gt();
        if !p.title.is_empty() {
            let tag = p.heading_tag();
            b.open(tag)
                .attr("class", CARD_TITLE_CLASSES)
                .gt()
                .text(&p.title)
                .close(tag);
        }
        if !p.description.is_empty() {
            b.open("p")
                .attr("class", CARD_DESC_CLASSES)
                .gt()
                .text(&p.description)
                .close("p");
        }
        b.close("div");
    }

    if has_slot(slot) {
        b.open("div")
            .attr("class", CARD_CONTENT_CLASSES)
            .gt()
            .push(slot)
            .close("div");
    }

    if has_slot(footer) {
        b.open("div")
            .attr("class", CARD_FOOTER_CLASSES)
            .gt()
            .push(footer)
            .close("div");
    }

    b.close("div");
    b.finish()
}

/// Props for [`tooltip`] (`tooltip.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TooltipProps {
    /// Element id referenced by the trigger's `aria-describedby`.
    #[serde(default)]
    pub id: String,
    /// Tooltip label text.
    #[serde(default)]
    pub text: String,
    /// Extra CSS classes appended on the wrapper `<span>`.
    #[serde(default)]
    pub class: String,
}

/// Renders a CSS-only tooltip bubble above its trigger (`tooltip.md`).
#[must_use]
pub fn tooltip(_ctx: &RenderCtx, p: &TooltipProps, trigger: &Html) -> Html {
    let cls = cx(&[TOOLTIP_WRAP, &p.class]);
    let mut b = HtmlBuf::new();
    b.open("span")
        .attr("class", &cls)
        .gt()
        .push(trigger)
        .open("span")
        .attr("id", validate_id(&p.id))
        .attr("role", "tooltip")
        .attr("class", TOOLTIP_BUBBLE)
        .gt()
        .text(&p.text)
        .close("span")
        .close("span");
    b.finish()
}

/// Props for [`hover_card`] (`hover-card.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HoverCardProps {
    /// Element id referenced by the trigger's `aria-describedby`.
    #[serde(default)]
    pub id: String,
    /// Extra CSS classes appended on the wrapper `<span>`.
    #[serde(default)]
    pub class: String,
}

/// Renders a CSS-only hover card shown below its trigger after a 300ms delay (`hover-card.md`).
#[must_use]
pub fn hover_card(_ctx: &RenderCtx, p: &HoverCardProps, trigger: &Html, slot: &Html) -> Html {
    let cls = cx(&[TOOLTIP_WRAP, &p.class]);
    let mut b = HtmlBuf::new();
    b.open("span")
        .attr("class", &cls)
        .gt()
        .push(trigger)
        .open("span")
        .attr("id", validate_id(&p.id))
        .attr("class", HOVER_CARD_CONTENT)
        .gt()
        .push(slot)
        .close("span")
        .close("span");
    b.finish()
}

/// Props for [`dropdown_menu`] (`dropdown-menu.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DropdownMenuProps {
    /// Element id on `<details>`.
    #[serde(default)]
    pub id: String,
    /// Panel horizontal alignment: `"left"` (default) or `"right"`.
    #[serde(default)]
    pub align: String,
    /// Extra CSS classes appended on `<details>`.
    #[serde(default)]
    pub class: String,
}

/// Renders a native `<details>` dropdown menu with outside-click and Escape dismissal
/// (`dropdown-menu.md`).
#[must_use]
pub fn dropdown_menu(
    _ctx: &RenderCtx,
    p: &DropdownMenuProps,
    trigger: &Html,
    items: &Html,
) -> Html {
    let align_cls = pick("dropdown align", &DROPDOWN_ALIGNS, &p.align, "left");
    let root_cls = cx(&[DROPDOWN_ROOT, &p.class]);
    let panel_cls = cx(&[DROPDOWN_PANEL, align_cls]);

    let mut b = HtmlBuf::new();
    b.open("details")
        .attr("id", validate_id(&p.id))
        .attr("class", &root_cls)
        .attr("data-on:click__window", DROPDOWN_OUTSIDE_CLICK)
        .attr("data-on:keydown__window", DROPDOWN_ESCAPE)
        .gt()
        .open("summary")
        .attr("class", DROPDOWN_SUMMARY)
        .gt()
        .push(trigger)
        .close("summary")
        .open("div")
        .attr("class", &panel_cls)
        .gt()
        .push(items)
        .close("div")
        .close("details");
    b.finish()
}
