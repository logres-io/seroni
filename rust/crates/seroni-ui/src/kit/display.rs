//! Display, feedback, navigation, and indicator components (`ui-kit/components/badge.md`,
//! `tag.md`, `alert.md`, `flash-banner.md`, `flash-stack.md`, `spinner.md`, `skeleton.md`,
//! `breadcrumb.md`, `empty-state.md`, `page-header.md`, `detail-field.md`, `avatar.md`,
//! `kbd.md`, `progress.md`, `separator.md`).

use serde::Deserialize;

use crate::html::{Attrs, Html, HtmlBuf, RenderCtx, cx, one_of, pick, validate_id};
use crate::kit::common::or_default;
use crate::kit::icon::{IconProps, icon, icon_named};

const BADGE_BASE: &str = "inline-flex w-fit shrink-0 items-center justify-center gap-1 rounded-[var(--fc-radius-tag)] border px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap";

/// A status as a soft pill (a tint and a darker text of its hue); the `-solid` variants are the
/// saturated fills, for a count or the one label that must stand out.
const BADGE_VARIANTS: [(&str, &str); 12] = [
    (
        "primary",
        "border-transparent bg-tag-primary text-tag-primary-foreground",
    ),
    (
        "secondary",
        "border-transparent bg-foreground/5 text-foreground",
    ),
    ("outline", "border-border text-foreground"),
    (
        "destructive",
        "border-transparent bg-tag-danger text-tag-danger-foreground",
    ),
    (
        "success",
        "border-transparent bg-tag-success text-tag-success-foreground",
    ),
    (
        "info",
        "border-transparent bg-tag-info text-tag-info-foreground",
    ),
    (
        "warn",
        "border-transparent bg-tag-warn text-tag-warn-foreground",
    ),
    (
        "primary-solid",
        "border-transparent bg-primary text-primary-foreground",
    ),
    (
        "destructive-solid",
        "border-transparent bg-destructive text-destructive-foreground",
    ),
    (
        "success-solid",
        "border-transparent bg-success text-success-foreground",
    ),
    (
        "info-solid",
        "border-transparent bg-info text-info-foreground",
    ),
    (
        "warn-solid",
        "border-transparent bg-warning text-warning-foreground",
    ),
];

/// Props for [`badge`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BadgeProps {
    /// Visual variant (`primary`, `secondary`, `outline`, `destructive`, `success`, `info`, `warn`).
    #[serde(default)]
    pub variant: String,
    /// When non-empty, renders the badge as an `<a>` instead of `<span>`.
    #[serde(default)]
    pub href: String,
    /// Extra CSS classes appended after spec classes.
    #[serde(default)]
    pub class: String,
    /// Extra HTML attributes spread onto the root element.
    #[serde(default)]
    pub attrs: Attrs,
}

/// Renders a UI-kit badge (`badge.md`).
#[must_use]
pub fn badge(_ctx: &RenderCtx, p: &BadgeProps, slot: &Html) -> Html {
    let cls = cx(&[
        BADGE_BASE,
        pick("badge variant", &BADGE_VARIANTS, &p.variant, "primary"),
        &p.class,
    ]);
    let mut b = HtmlBuf::new();
    if !p.href.is_empty() {
        b.open("a")
            .url_attr("href", &p.href)
            .attr("class", &cls)
            .spread_attrs(&p.attrs)
            .gt()
            .push(slot)
            .close("a");
    } else {
        b.open("span")
            .attr("class", &cls)
            .spread_attrs(&p.attrs)
            .gt()
            .push(slot)
            .close("span");
    }
    b.finish()
}

const TAG_SEVERITIES: [&str; 6] = ["success", "info", "warn", "danger", "secondary", "primary"];

/// Props for [`tag`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TagProps {
    /// Severity (`success`, `info`, `warn`, `danger`, `secondary`, `primary`; defaults to `secondary`).
    #[serde(default)]
    pub severity: String,
    /// Plain-text tag label.
    #[serde(default)]
    pub label: String,
}

/// Renders a hand-built `.fc-tag` badge (`tag.md`).
#[must_use]
pub fn tag(_ctx: &RenderCtx, p: &TagProps) -> Html {
    let sev = one_of("tag severity", &p.severity, "secondary", &TAG_SEVERITIES);
    let mut b = HtmlBuf::new();
    b.open("span")
        .attr("class", &format!("fc-tag fc-tag-{sev}"))
        .gt()
        .text(&p.label)
        .close("span");
    b.finish()
}

const ALERT_BASE: &str = "grid w-full grid-cols-[0_1fr] items-start gap-y-1 rounded-lg border bg-background px-4 py-3 text-sm has-[>svg]:grid-cols-[1rem_1fr] has-[>svg]:gap-x-3 [&>svg]:size-4 [&>svg]:translate-y-0.5";

const ALERT_VARIANTS: [(&str, &str); 3] = [
    ("neutral", "border-border text-foreground"),
    ("destructive", "border-destructive/50 text-destructive"),
    ("warn", "border-warning/50 text-warning"),
];

const ALERT_ROLES: [&str; 3] = ["", "alert", "status"];

/// Props for [`alert`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AlertProps {
    /// Visual variant (`neutral`, `destructive`, `warn`; defaults to `neutral`).
    #[serde(default)]
    pub variant: String,
    /// Live-region role (`""`, `"alert"`, or `"status"`).
    #[serde(default)]
    pub role: String,
    /// Optional leading Lucide icon name.
    #[serde(default)]
    pub icon: String,
    /// Optional bold title line.
    #[serde(default)]
    pub title: String,
    /// Optional muted description text.
    #[serde(default)]
    pub description: String,
    /// Optional element `id`.
    #[serde(default)]
    pub id: String,
    /// Extra CSS classes appended after spec classes.
    #[serde(default)]
    pub class: String,
}

/// Renders an inline notice with optional icon, title, description, and trailing slot (`alert.md`).
#[must_use]
pub fn alert(ctx: &RenderCtx, p: &AlertProps, slot: &Html) -> Html {
    let cls = cx(&[
        ALERT_BASE,
        pick("alert variant", &ALERT_VARIANTS, &p.variant, "neutral"),
        &p.class,
    ]);
    let role = one_of("alert role", &p.role, "", &ALERT_ROLES);
    let mut b = HtmlBuf::new();
    b.open("div")
        .opt_attr("id", &p.id)
        .attr("class", &cls)
        .opt_attr("role", role)
        .gt();
    if !p.icon.is_empty() {
        b.push(&icon_named(ctx, &p.icon, ""));
    }
    if !p.title.is_empty() {
        b.open("p")
            .attr("class", "col-start-2 font-medium tracking-tight")
            .gt()
            .text(&p.title)
            .close("p");
    }
    if !p.description.is_empty() {
        b.open("div")
            .attr("class", "col-start-2 text-sm text-muted-foreground")
            .gt()
            .text(&p.description)
            .close("div");
    }
    b.push(slot).close("div");
    b.finish()
}

const FLASH_BANNER_KINDS: [&str; 2] = ["success", "error"];
const FLASH_BANNER_ROLES: [&str; 2] = ["status", "alert"];

/// Props for [`flash_banner`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FlashBannerProps {
    /// Banner kind (`success` or `error`; defaults to `success`).
    #[serde(default)]
    pub kind: String,
    /// Plain-text message.
    #[serde(default)]
    pub message: String,
    /// ARIA role (`status` or `alert`; defaults to `status`).
    #[serde(default)]
    pub role: String,
    /// Removes the banner after 5 seconds via `data-init__delay.5s="el.remove()"`.
    #[serde(default)]
    pub auto_dismiss: bool,
}

/// Renders a simple inline flash banner (`flash-banner.md`).
#[must_use]
pub fn flash_banner(_ctx: &RenderCtx, p: &FlashBannerProps) -> Html {
    let role = one_of("flash banner role", &p.role, "status", &FLASH_BANNER_ROLES);
    let kind = one_of("flash banner kind", &p.kind, "success", &FLASH_BANNER_KINDS);
    let mut b = HtmlBuf::new();
    b.open("div")
        .attr("role", role)
        .attr("class", &format!("fc-banner fc-banner-{kind} mb-4"));
    if p.auto_dismiss {
        b.attr("data-init__delay.5s", "el.remove()");
    }
    b.gt().text(&p.message).close("div");
    b.finish()
}

const FLASH_KINDS: [&str; 4] = ["success", "info", "warn", "error"];

/// Props for [`flash_message`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FlashMessageProps {
    /// Flash severity (`success`, `info`, `warn`, `error`; defaults to `success`).
    #[serde(default)]
    pub kind: String,
    /// Primary summary text.
    #[serde(default)]
    pub summary: String,
    /// Optional secondary detail text.
    #[serde(default)]
    pub detail: String,
    /// Keeps a `success` or `info` message on screen until dismissed (`warn` and `error` always stay).
    #[serde(default)]
    pub persistent: bool,
    /// Extra HTML attributes spread onto the root `<div>`.
    #[serde(default)]
    pub attrs: Attrs,
}

/// Renders one notification banner for a [`flash_stack`] (`flash-stack.md`).
#[must_use]
pub fn flash_message(ctx: &RenderCtx, p: &FlashMessageProps) -> Html {
    let kind = one_of("flash kind", &p.kind, "success", &FLASH_KINDS);
    let is_alert = matches!(kind, "warn" | "error");
    let icon_name = match kind {
        "info" => "info",
        "warn" => "triangle-alert",
        "error" => "circle-x",
        _ => "circle-check",
    };
    let lifetime = if is_alert || p.persistent {
        ""
    } else if kind == "info" {
        "5s"
    } else {
        "3s"
    };

    let mut b = HtmlBuf::new();
    b.open("div")
        .attr("class", &format!("fc-flash fc-flash-{kind}"));
    if is_alert {
        b.attr("role", "alert");
    }
    if lifetime == "3s" {
        b.attr("data-init__delay.3s", "el.remove()");
    } else if lifetime == "5s" {
        b.attr("data-init__delay.5s", "el.remove()");
    }
    b.spread_attrs(&p.attrs).gt();
    b.push(&icon_named(ctx, icon_name, "fc-flash-icon"));
    b.open("div").attr("class", "fc-flash-body").gt();
    b.open("span")
        .attr("class", "fc-flash-summary")
        .gt()
        .text(&p.summary)
        .close("span");
    if !p.detail.is_empty() {
        b.open("span")
            .attr("class", "fc-flash-detail")
            .gt()
            .text(&p.detail)
            .close("span");
    }
    b.close("div");
    b.open("button")
        .attr("type", "button")
        .attr("class", "fc-flash-dismiss")
        .attr("aria-label", &ctx.t("kit.flash.dismiss"))
        .attr("data-on:click", "el.parentElement.remove()")
        .gt()
        .push(&icon_named(ctx, "x", "size-[0.9rem]"))
        .close("button");
    b.close("div");
    b.finish()
}

const FLASH_FALLBACK_EXPR: &str = "const t = evt.detail.type, s = evt.detail.argsRaw.status; \
const k = t === 'retrying' || t === 'retries-failed' ? 'offline' : t === 'error' && s !== '401' ? (s === '403' ? 'refused' : 'failed') : ''; \
k && !el.querySelector(':scope > [data-flash-fallback=' + k + ']') && el.append(el.querySelector(':scope > template[data-flash-template=' + k + ']').content.cloneNode(true))";

const FLASH_FALLBACKS: [(&str, &str); 3] = [
    ("refused", "error"),
    ("failed", "error"),
    ("offline", "warn"),
];

/// Props for [`flash_stack`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FlashStackProps {
    /// Element `id` of the live region (validated with [`validate_id`]).
    #[serde(default)]
    pub id: String,
}

/// Renders the sticky, polite flash-message live region with fallback `<template>`s (`flash-stack.md`).
#[must_use]
pub fn flash_stack(ctx: &RenderCtx, p: &FlashStackProps, slot: &Html) -> Html {
    let id = validate_id(&p.id);
    let mut b = HtmlBuf::new();
    b.open("div")
        .attr("id", id)
        .attr("class", "fc-flash-stack")
        .attr("aria-live", "polite")
        .attr("data-on:datastar-fetch", FLASH_FALLBACK_EXPR)
        .gt();
    for (key, kind) in FLASH_FALLBACKS {
        let msg = FlashMessageProps {
            kind: kind.to_owned(),
            summary: ctx.t(&format!("kit.flash_fallback.{key}.summary")),
            detail: ctx.t(&format!("kit.flash_fallback.{key}.detail")),
            persistent: false,
            attrs: Attrs::new().set("data-flash-fallback", key),
        };
        b.open("template")
            .attr("data-flash-template", key)
            .gt()
            .push(&flash_message(ctx, &msg))
            .close("template");
    }
    b.push(slot).close("div");
    b.finish()
}

/// Props for [`spinner`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SpinnerProps {
    /// Size utility class (defaults to `"size-6"` when not decorative).
    #[serde(default)]
    pub size: String,
    /// Accessible name (`aria-label`; defaults to `kit.spinner.loading`).
    #[serde(default)]
    pub label: String,
    /// When `true`, renders `aria-hidden="true"` without defaulting `size`.
    #[serde(default)]
    pub decorative: bool,
}

/// Renders a spinning Lucide `loader-circle` icon (`spinner.md`).
#[must_use]
pub fn spinner(ctx: &RenderCtx, p: &SpinnerProps) -> Html {
    if p.decorative {
        icon(
            ctx,
            &IconProps {
                name: "loader-circle".to_owned(),
                class: cx(&["animate-spin", &p.size]),
                label: String::new(),
            },
        )
    } else {
        let default_label = ctx.t("kit.spinner.loading");
        let label = or_default(&p.label, &default_label);
        icon(
            ctx,
            &IconProps {
                name: "loader-circle".to_owned(),
                class: cx(&["animate-spin", or_default(&p.size, "size-6")]),
                label: label.to_owned(),
            },
        )
    }
}

/// Props for [`skeleton`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SkeletonProps {
    /// Size and shape utility classes (e.g. `"h-4 w-3/4"`).
    #[serde(default)]
    pub class: String,
}

/// Renders a decorative pulsing placeholder box (`skeleton.md`).
#[must_use]
pub fn skeleton(_ctx: &RenderCtx, p: &SkeletonProps) -> Html {
    let cls = cx(&["animate-pulse rounded-md bg-foreground/10", &p.class]);
    let mut b = HtmlBuf::new();
    b.open("div")
        .attr("class", &cls)
        .attr("aria-hidden", "true")
        .gt()
        .close("div");
    b.finish()
}

/// One breadcrumb item; the last item (or one without `href`) renders as the current page.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Crumb {
    /// Visible label.
    #[serde(default)]
    pub label: String,
    /// Optional target URL (URL-checked).
    #[serde(default)]
    pub href: String,
}

/// Props for [`breadcrumb`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BreadcrumbProps {
    /// Ordered breadcrumb trail items.
    #[serde(default)]
    pub items: Vec<Crumb>,
}

/// Renders a breadcrumb navigation trail (`breadcrumb.md`).
#[must_use]
pub fn breadcrumb(ctx: &RenderCtx, p: &BreadcrumbProps) -> Html {
    let mut b = HtmlBuf::new();
    b.open("nav")
        .attr("aria-label", &ctx.t("kit.breadcrumb.label"))
        .gt();
    b.open("ol")
        .attr(
            "class",
            "flex flex-wrap items-center gap-2 text-sm text-muted-foreground",
        )
        .gt();
    let last = p.items.len().saturating_sub(1);
    for (i, it) in p.items.iter().enumerate() {
        if i > 0 {
            b.open("li")
                .attr("aria-hidden", "true")
                .gt()
                .push(&icon_named(ctx, "chevron-right", "size-3.5"))
                .close("li");
        }
        b.open("li")
            .attr("class", "inline-flex items-center gap-2")
            .gt();
        if !it.href.is_empty() && i < last {
            b.open("a")
                .url_attr("href", &it.href)
                .attr("class", "transition-colors hover:text-foreground")
                .gt()
                .text(&it.label)
                .close("a");
        } else {
            b.open("span")
                .attr("aria-current", "page")
                .attr("class", "font-medium text-foreground")
                .gt()
                .text(&it.label)
                .close("span");
        }
        b.close("li");
    }
    b.close("ol").close("nav");
    b.finish()
}

/// Props for [`empty_state`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EmptyStateProps {
    /// Empty-state message text.
    #[serde(default)]
    pub message: String,
    /// Lucide icon name (defaults to `"inbox"`).
    #[serde(default)]
    pub icon: String,
    /// Optional URL for the `"Clear filters"` link.
    #[serde(default)]
    pub clear_href: String,
    /// When `true`, adds `role="status"`.
    #[serde(default)]
    pub status: bool,
}

/// Renders a centered empty-state message with icon and optional clear-filters link (`empty-state.md`).
#[must_use]
pub fn empty_state(ctx: &RenderCtx, p: &EmptyStateProps) -> Html {
    let mut b = HtmlBuf::new();
    b.open("div").attr("class", "fc-empty");
    if p.status {
        b.attr("role", "status");
    }
    b.gt();
    b.push(&icon_named(ctx, or_default(&p.icon, "inbox"), "size-12"));
    b.open("span").gt().text(&p.message).close("span");
    if !p.clear_href.is_empty() {
        b.open("a")
            .url_attr("href", &p.clear_href)
            .attr("class", "fc-btn fc-btn-text-primary")
            .gt()
            .text(&ctx.t("kit.empty_state.clear_filters"))
            .close("a");
    }
    b.close("div");
    b.finish()
}

/// Props for [`page_header`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PageHeaderProps {
    /// Main `<h1>` page title.
    #[serde(default)]
    pub title: String,
    /// Optional subtitle shown beneath the title.
    #[serde(default)]
    pub subtitle: String,
}

/// Renders a page header with title, optional subtitle, and right-aligned `actions` slot (`page-header.md`).
#[must_use]
pub fn page_header(_ctx: &RenderCtx, p: &PageHeaderProps, actions: &Html) -> Html {
    let mut b = HtmlBuf::new();
    b.open("header").attr("class", "fc-page-header").gt();
    b.open("div").gt();
    b.open("h1")
        .attr("class", "fc-page-title")
        .gt()
        .text(&p.title)
        .close("h1");
    if !p.subtitle.is_empty() {
        b.open("p")
            .attr("class", "fc-page-subtitle")
            .gt()
            .text(&p.subtitle)
            .close("p");
    }
    b.close("div");
    b.open("div")
        .attr("class", "flex items-center gap-2")
        .gt()
        .push(actions)
        .close("div");
    b.close("header");
    b.finish()
}

/// Props for [`detail_field`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetailFieldProps {
    /// Field label.
    #[serde(default)]
    pub label: String,
    /// Escaped plain-text value; when empty, `slot` is used, or an em dash (`—`) if both are empty.
    #[serde(default)]
    pub value: String,
    /// When `true`, spans both columns of `.fc-detail-grid` (`.fc-span-2`).
    #[serde(default)]
    pub span: bool,
}

/// Renders a read-only labelled value inside `.fc-detail-grid` (`detail-field.md`).
#[must_use]
pub fn detail_field(_ctx: &RenderCtx, p: &DetailFieldProps, slot: &Html) -> Html {
    let cls = if p.span {
        "fc-detail-field fc-span-2"
    } else {
        "fc-detail-field"
    };
    let mut b = HtmlBuf::new();
    b.open("div").attr("class", cls).gt();
    b.open("span")
        .attr("class", "fc-field-label")
        .gt()
        .text(&p.label)
        .close("span");
    b.open("div").attr("class", "fc-detail-value").gt();
    if !p.value.is_empty() {
        b.text(&p.value);
    } else if !slot.as_str().trim().is_empty() {
        b.push(slot);
    } else {
        b.text("\u{2014}");
    }
    b.close("div").close("div");
    b.finish()
}

const AVATAR_BASE: &str = "relative flex shrink-0 overflow-hidden rounded-full";
const AVATAR_IMAGE: &str = "absolute inset-0 size-full object-cover";
const AVATAR_FALLBACK: &str = "flex size-full items-center justify-center bg-foreground/10 font-medium text-foreground select-none";

const AVATAR_SIZES: [(&str, &str); 3] = [
    ("sm", "size-8 text-xs"),
    ("md", "size-10 text-sm"),
    ("lg", "size-12 text-base"),
];

/// Props for [`avatar`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AvatarProps {
    /// Size (`sm`, `md`, `lg`; defaults to `md`).
    #[serde(default)]
    pub size: String,
    /// Optional image URL (URL-checked); empty renders initials only.
    #[serde(default)]
    pub src: String,
    /// Image `alt` text; empty renders `alt=""` (decorative).
    #[serde(default)]
    pub alt: String,
    /// Fallback initials text.
    #[serde(default)]
    pub initials: String,
    /// Extra CSS classes appended to the root `<span>`.
    #[serde(default)]
    pub class: String,
}

/// Renders a round avatar image over an initials fallback (`avatar.md`).
#[must_use]
pub fn avatar(_ctx: &RenderCtx, p: &AvatarProps) -> Html {
    let cls = cx(&[
        AVATAR_BASE,
        pick("avatar size", &AVATAR_SIZES, &p.size, "md"),
        &p.class,
    ]);
    let mut b = HtmlBuf::new();
    b.open("span").attr("class", &cls).gt();
    if !p.src.is_empty() {
        b.open("img")
            .url_attr("src", &p.src)
            .attr("alt", &p.alt)
            .attr("class", AVATAR_IMAGE)
            .gt();
    }
    b.open("span")
        .attr("class", AVATAR_FALLBACK)
        .gt()
        .text(&p.initials)
        .close("span");
    b.close("span");
    b.finish()
}

const KBD_CLASSES: &str = "inline-flex h-5 w-fit min-w-5 shrink-0 items-center justify-center gap-1 rounded-sm border border-border bg-foreground/5 px-1.5 font-sans text-xs font-medium text-muted-foreground";
const KBD_GROUP_CLASSES: &str = "inline-flex items-center gap-1 whitespace-nowrap";

/// Props for [`kbd`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KbdProps {
    /// Key labels: one renders a lone `<kbd>`, two or more a group `<span>`; empty is refused.
    #[serde(default)]
    pub keys: Vec<String>,
    /// Extra CSS classes applied to the lone `<kbd>` or group `<span>`.
    #[serde(default)]
    pub class: String,
}

#[expect(
    clippy::panic,
    reason = "kbd.md Props: an empty key list is a programming error and must panic"
)]
fn assert_kbd_keys(keys: &[String]) {
    if keys.is_empty() {
        panic!("kit: kbd keys must not be empty (kbd.md Props)");
    }
}

/// Renders keyboard shortcut key hints (`kbd.md`).
#[must_use]
pub fn kbd(_ctx: &RenderCtx, p: &KbdProps) -> Html {
    assert_kbd_keys(&p.keys);
    let mut b = HtmlBuf::new();
    if p.keys.len() == 1 {
        let cls = cx(&[KBD_CLASSES, &p.class]);
        b.open("kbd")
            .attr("class", &cls)
            .gt()
            .text(&p.keys[0])
            .close("kbd");
    } else {
        let cls = cx(&[KBD_GROUP_CLASSES, &p.class]);
        b.open("span").attr("class", &cls).gt();
        for k in &p.keys {
            b.open("kbd")
                .attr("class", KBD_CLASSES)
                .gt()
                .text(k)
                .close("kbd");
        }
        b.close("span");
    }
    b.finish()
}

const PROGRESS_CLASSES: &str = "h-2 w-full appearance-none overflow-hidden rounded-full bg-foreground/10 [&::-webkit-progress-bar]:bg-transparent [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-primary [&::-webkit-progress-value]:transition-all [&::-moz-progress-bar]:rounded-full [&::-moz-progress-bar]:bg-primary";

/// Props for [`progress`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProgressProps {
    /// Optional element `id` (validated with [`validate_id`] when non-empty).
    #[serde(default)]
    pub id: String,
    /// Current value; `None` renders an indeterminate progress bar, `Some(0.0)` renders `value="0"`.
    #[serde(default)]
    pub value: Option<f64>,
    /// Maximum value (defaults to `100` when `0.0`).
    #[serde(default)]
    pub max: f64,
    /// Optional `aria-label`.
    #[serde(default)]
    pub label: String,
    /// Extra CSS classes appended after spec classes.
    #[serde(default)]
    pub class: String,
}

fn format_progress_num(f: f64) -> String {
    if f == 0.0 {
        "0".to_owned()
    } else {
        f.to_string()
    }
}

/// Renders a native `<progress>` bar (`progress.md`).
#[must_use]
pub fn progress(_ctx: &RenderCtx, p: &ProgressProps) -> Html {
    let cls = cx(&[PROGRESS_CLASSES, &p.class]);
    let max_str = if p.max == 0.0 {
        "100".to_owned()
    } else {
        format_progress_num(p.max)
    };
    let mut b = HtmlBuf::new();
    b.open("progress").attr("class", &cls);
    if !p.id.is_empty() {
        b.attr("id", validate_id(&p.id));
    }
    if let Some(v) = p.value {
        b.attr("value", &format_progress_num(v));
    }
    b.attr("max", &max_str)
        .opt_attr("aria-label", &p.label)
        .gt()
        .close("progress");
    b.finish()
}

const SEPARATOR_BASE: &str = "shrink-0 border-0 bg-border";
const SEPARATOR_ORIENTATIONS: [&str; 2] = ["horizontal", "vertical"];

/// Props for [`separator`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SeparatorProps {
    /// Orientation (`horizontal` or `vertical`; defaults to `horizontal`).
    #[serde(default)]
    pub orientation: String,
    /// Extra CSS classes appended after spec classes.
    #[serde(default)]
    pub class: String,
}

/// Renders a horizontal or vertical `<hr>` separator (`separator.md`).
#[must_use]
pub fn separator(_ctx: &RenderCtx, p: &SeparatorProps) -> Html {
    let orient = one_of(
        "separator orientation",
        &p.orientation,
        "horizontal",
        &SEPARATOR_ORIENTATIONS,
    );
    let mut b = HtmlBuf::new();
    if orient == "vertical" {
        let cls = cx(&[SEPARATOR_BASE, "h-full w-px", &p.class]);
        b.open("hr")
            .attr("aria-orientation", "vertical")
            .attr("class", &cls)
            .gt();
    } else {
        let cls = cx(&[SEPARATOR_BASE, "h-px w-full", &p.class]);
        b.open("hr").attr("class", &cls).gt();
    }
    b.finish()
}
