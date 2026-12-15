//! Button, legacy `.fc-btn`, and `.fc-icon-btn` components (`ui-kit/components/button.md`,
//! `ui-kit/components/legacy-fc-btn.md`).

use serde::Deserialize;

use crate::html::{Attrs, Html, HtmlBuf, RenderCtx, cx, one_of, pick};
use crate::kit::icon::icon_named;

/// Base Tailwind class list shared by [`button`] and button-styled pagination links.
pub const BUTTON_BASE: &str = "inline-flex shrink-0 items-center justify-center border text-sm font-medium whitespace-nowrap transition-colors outline-none select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50";

const BUTTON_VARIANTS: [(&str, &str); 8] = [
    (
        "primary",
        "border-transparent bg-primary text-primary-foreground shadow-xs hover:bg-primary/90 active:bg-primary/80",
    ),
    (
        "secondary",
        "border-transparent bg-foreground/5 text-foreground shadow-xs hover:bg-foreground/10 active:bg-foreground/15",
    ),
    (
        "outline",
        "border-border text-foreground hover:bg-foreground/5 active:bg-foreground/10",
    ),
    (
        "ghost",
        "border-transparent text-foreground hover:bg-foreground/5 active:bg-foreground/10",
    ),
    (
        "destructive",
        "border-transparent bg-destructive text-destructive-foreground shadow-xs hover:bg-destructive/90 active:bg-destructive/80",
    ),
    (
        "text",
        "border-transparent text-primary hover:bg-primary/10 active:bg-primary/15",
    ),
    (
        "destructive-outline",
        "border-destructive text-destructive hover:bg-destructive/5 active:bg-destructive/10",
    ),
    (
        "success-outline",
        "border-success text-success hover:bg-success/5 active:bg-success/10",
    ),
];

const BUTTON_SIZES: [(&str, &str); 4] = [
    ("sm", "h-8 gap-1.5 rounded-md px-3"),
    ("md", "h-9 gap-2 rounded-lg px-4"),
    ("lg", "h-10 gap-2 rounded-lg px-5"),
    ("icon", "size-9 rounded-lg"),
];

/// Returns `BUTTON_BASE + variant + size` classes (panics on unknown variant or size).
#[must_use]
pub fn button_classes(variant: &str, size: &str) -> String {
    cx(&[
        BUTTON_BASE,
        pick("button variant", &BUTTON_VARIANTS, variant, "primary"),
        pick("button size", &BUTTON_SIZES, size, "md"),
    ])
}

/// Props for [`button`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ButtonProps {
    /// Visual variant (`primary`, `secondary`, `outline`, `ghost`, `destructive`, `text`,
    /// `destructive-outline`, `success-outline`).
    #[serde(default)]
    pub variant: String,
    /// Size (`sm`, `md`, `lg`, `icon`).
    #[serde(default)]
    pub size: String,
    /// `<button>` type attribute (defaults to `"button"`).
    #[serde(default, rename = "type")]
    pub button_type: String,
    /// When non-empty, renders an `<a>` instead of `<button>`.
    #[serde(default)]
    pub href: String,
    /// Disabled state.
    #[serde(default)]
    pub disabled: bool,
    /// Optional leading Lucide icon name.
    #[serde(default)]
    pub icon: String,
    /// Extra CSS classes appended after spec classes.
    #[serde(default)]
    pub class: String,
    /// Extra HTML attributes spread onto the root element.
    #[serde(default)]
    pub attrs: Attrs,
}

/// Renders a UI-kit button or button-styled anchor (`button.md`).
#[must_use]
pub fn button(ctx: &RenderCtx, p: &ButtonProps, slot: &Html) -> Html {
    let mut b = HtmlBuf::new();
    let base_cls = button_classes(&p.variant, &p.size);
    if !p.href.is_empty() {
        b.open("a");
        if p.disabled {
            let cls = cx(&[&base_cls, "pointer-events-none opacity-50", &p.class]);
            b.attr("class", &cls)
                .attr("aria-disabled", "true")
                .attr("tabindex", "-1")
                .spread_attrs(&p.attrs)
                .gt();
        } else {
            let cls = cx(&[&base_cls, &p.class]);
            b.url_attr("href", &p.href)
                .attr("class", &cls)
                .spread_attrs(&p.attrs)
                .gt();
        }
        if !p.icon.is_empty() {
            b.push(&icon_named(ctx, &p.icon, ""));
        }
        b.push(slot);
        b.close("a");
    } else {
        let cls = cx(&[&base_cls, &p.class]);
        let ty = if p.button_type.is_empty() {
            "button"
        } else {
            p.button_type.as_str()
        };
        b.open("button")
            .attr("class", &cls)
            .attr("type", ty)
            .bool_attr("disabled", p.disabled)
            .spread_attrs(&p.attrs)
            .gt();
        if !p.icon.is_empty() {
            b.push(&icon_named(ctx, &p.icon, ""));
        }
        b.push(slot);
        b.close("button");
    }
    b.finish()
}

const LEGACY_VARIANTS: [&str; 11] = [
    "primary",
    "primary-outline",
    "secondary",
    "outline",
    "warn-outline",
    "danger-outline",
    "danger",
    "warn",
    "text",
    "text-primary",
    "link",
];

/// Props for [`legacy_button`] (`.fc-btn`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LegacyButtonProps {
    /// Variant (`primary`, `primary-outline`, `secondary`, `outline`, `warn-outline`,
    /// `danger-outline`, `danger`, `warn`, `text`, `text-primary`, `link`).
    #[serde(default)]
    pub variant: String,
    /// Small modifier (`.fc-btn-sm`).
    #[serde(default)]
    pub small: bool,
    /// Full-width modifier (`.fc-btn-block`).
    #[serde(default)]
    pub block: bool,
    /// `<button>` type attribute (defaults to `"button"`).
    #[serde(default, rename = "type")]
    pub button_type: String,
    /// When non-empty, renders an `<a>` instead of `<button>`.
    #[serde(default)]
    pub href: String,
    /// Disabled state.
    #[serde(default)]
    pub disabled: bool,
    /// Optional leading Lucide icon name.
    #[serde(default)]
    pub icon: String,
    /// Extra CSS classes.
    #[serde(default)]
    pub class: String,
    /// Extra HTML attributes.
    #[serde(default)]
    pub attrs: Attrs,
}

impl LegacyButtonProps {
    fn classes(&self) -> String {
        let v = one_of(
            "legacy button variant",
            &self.variant,
            "primary",
            &LEGACY_VARIANTS,
        );
        let mut c = format!("fc-btn fc-btn-{v}");
        if self.small {
            c.push_str(" fc-btn-sm");
        }
        if self.block {
            c.push_str(" fc-btn-block");
        }
        cx(&[&c, &self.class])
    }
}

/// Renders a `.fc-btn` button or anchor (`legacy-fc-btn.md`).
#[must_use]
pub fn legacy_button(ctx: &RenderCtx, p: &LegacyButtonProps, slot: &Html) -> Html {
    let mut b = HtmlBuf::new();
    let cls = p.classes();
    if !p.href.is_empty() {
        b.open("a");
        if p.disabled {
            b.attr("aria-disabled", "true");
        } else {
            b.url_attr("href", &p.href);
        }
        b.attr("class", &cls).spread_attrs(&p.attrs).gt();
        if !p.icon.is_empty() {
            b.push(&icon_named(ctx, &p.icon, "size-[1rem]"));
        }
        b.push(slot);
        b.close("a");
    } else {
        let ty = if p.button_type.is_empty() {
            "button"
        } else {
            p.button_type.as_str()
        };
        b.open("button")
            .attr("type", ty)
            .attr("class", &cls)
            .bool_attr("disabled", p.disabled)
            .spread_attrs(&p.attrs)
            .gt();
        if !p.icon.is_empty() {
            b.push(&icon_named(ctx, &p.icon, "size-[1rem]"));
        }
        b.push(slot);
        b.close("button");
    }
    b.finish()
}

/// Props for [`icon_button`] (`.fc-icon-btn`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IconButtonProps {
    /// Lucide icon name.
    #[serde(default)]
    pub icon: String,
    /// Accessible name (`aria-label`).
    #[serde(default)]
    pub label: String,
    /// `<button>` type attribute (defaults to `"button"`).
    #[serde(default, rename = "type")]
    pub button_type: String,
    /// Extra CSS classes.
    #[serde(default)]
    pub class: String,
    /// Extra HTML attributes.
    #[serde(default)]
    pub attrs: Attrs,
}

/// Renders a round ghost `.fc-icon-btn` button (`legacy-fc-btn.md`).
#[must_use]
pub fn icon_button(ctx: &RenderCtx, p: &IconButtonProps) -> Html {
    let mut b = HtmlBuf::new();
    let ty = if p.button_type.is_empty() {
        "button"
    } else {
        p.button_type.as_str()
    };
    let cls = cx(&["fc-icon-btn", &p.class]);
    b.open("button")
        .attr("type", ty)
        .attr("class", &cls)
        .attr("aria-label", &p.label)
        .spread_attrs(&p.attrs)
        .gt();
    b.push(&icon_named(ctx, &p.icon, "size-[1rem]"));
    b.close("button");
    b.finish()
}
