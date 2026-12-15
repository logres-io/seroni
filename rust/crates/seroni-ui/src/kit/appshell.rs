//! Application shell, collapsible navy sidebar, its navigation in pages and sections with the
//! sections' fly-outs, user-menu popover and branding (`ui-kit/components/app-shell.md`).

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use http::HeaderMap;
use serde::{Deserialize, Serialize};

use crate::html::{AttrValue, Attrs, Html, HtmlBuf, RenderCtx, check_url};
use crate::kit::common::or_default;
use crate::kit::icon::icon_named;
use crate::kit::theme::{Theme, cookie_value, theme_choices};

/// Datastar signal on `<html>` holding the desktop sidebar's collapsed state.
pub const SIDEBAR_COLLAPSED_SIGNAL: &str = "sidebarCollapsed";

/// Cookie written by the sidebar collapse button so the server can render the next page collapsed.
pub const SIDEBAR_COOKIE: &str = "fc_sidebar";

/// Datastar signal on `<html>` holding the narrow-screen sidebar's open state.
pub const SIDEBAR_MOBILE_OPEN_SIGNAL: &str = "sidebarMobileOpen";

/// Cookie holding the section the person last left open: a section's key, or [`NAV_NONE`].
pub const NAV_COOKIE: &str = "fc_nav";

/// The [`NAV_COOKIE`] value for "every section closed".
pub const NAV_NONE: &str = "-";

/// Datastar signal on the navigation holding the open section's key (`""` when none is open).
pub const NAV_OPEN_SIGNAL: &str = "navOpen";

/// Cookie holding the navigation's scroll offset in CSS pixels.
pub const NAV_SCROLL_COOKIE: &str = "fc_nav_scroll";

const NAV_SCROLL_MAX: i32 = 100_000;
const NAV_SECTION_ICON_DEFAULT: &str = "folder";

/// Draws the navigation at the offset the server rendered (the `--fc-nav-scroll` property), then
/// brings the current page's row into view.
const NAV_SCROLL_INIT_EXPR: &str = "const o = parseInt(el.style.getPropertyValue('--fc-nav-scroll')) || 0; el.style.removeProperty('--fc-nav-scroll'); el.scrollTop = o; const c = el.querySelector('[aria-current=\"page\"]'); const r = c && c.getClientRects().length ? c.getBoundingClientRect() : null; const n = el.getBoundingClientRect(); r && r.top < n.top && (el.scrollTop -= n.top - r.top + 8); r && r.bottom > n.bottom && (el.scrollTop += r.bottom - n.bottom + 8); true";

const NAV_SCROLL_SAVE_EXPR: &str = "document.cookie = 'fc_nav_scroll=' + Math.round(el.scrollTop) + ';path=/;max-age=31536000;samesite=lax'";

/// Places a fly-out beside the section's icon as it opens, and marks the icon.
const FLYOUT_BEFORE_TOGGLE_EXPR: &str = "const b = document.querySelector('[popovertarget=\"' + el.id + '\"]'); b && b.toggleAttribute('data-open', evt.newState === 'open'); evt.newState === 'open' && !!b && (el.style.left = (b.getBoundingClientRect().right + 10) + 'px', el.style.top = (b.getBoundingClientRect().top - 7) + 'px'); true";

/// Keeps an open fly-out inside the window.
const FLYOUT_TOGGLE_EXPR: &str = "evt.newState === 'open' && (el.style.top = Math.max(8, Math.min(parseFloat(el.style.top) || 8, document.documentElement.clientHeight - el.offsetHeight - 8)) + 'px'); true";

const DEFAULT_LOGO_HEIGHT: i32 = 32;

const COLLAPSE_CLICK_EXPR: &str = "$sidebarCollapsed = !$sidebarCollapsed; document.cookie = 'fc_sidebar=' + ($sidebarCollapsed ? 'collapsed' : '') + ';path=/;max-age=31536000;samesite=lax'";

const MOBILE_OPEN_EXPR: &str = "$sidebarMobileOpen = true; setTimeout(() => document.getElementById('fc-sidebar-close').focus())";
const MOBILE_CLOSE_EXPR: &str =
    "$sidebarMobileOpen = false; document.getElementById('fc-topbar-menu').focus()";
const MOBILE_ESCAPE_EXPR: &str = "evt.key === 'Escape' && $sidebarMobileOpen && !document.querySelector('dialog[open], [popover]:popover-open') && ($sidebarMobileOpen = false, document.getElementById('fc-topbar-menu').focus())";

/// Application brand logo configuration for [`app_shell`] and [`app_sidebar`]
/// (`app-shell.md`, Brand). The default value renders the FlowCatalyst bolt at 32px.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Brand {
    /// Accessible name (`alt` on an image logo; `aria-label` on the default bolt).
    #[serde(default)]
    pub name: String,
    /// Logo image URL (`http(s)` or relative path; checked by [`check_url`]).
    #[serde(default)]
    pub logo_url: String,
    /// Raw SVG markup rendered safely as a `data:image/svg+xml;base64,...` `<img>` when `logo_url` is empty.
    #[serde(default)]
    pub logo_svg: String,
    /// Sidebar header logo height in CSS pixels (`<= 0` defaults to `32`).
    #[serde(default)]
    pub logo_height: i32,
}

impl Brand {
    /// Reports whether every field of the brand is at its default empty/zero value.
    #[must_use]
    pub const fn is_empty(&self) -> bool {
        self.name.is_empty()
            && self.logo_url.is_empty()
            && self.logo_svg.is_empty()
            && self.logo_height == 0
    }

    const fn height(&self) -> i32 {
        if self.logo_height > 0 {
            self.logo_height
        } else {
            DEFAULT_LOGO_HEIGHT
        }
    }

    fn has_image(&self) -> bool {
        !self.logo_url.is_empty() || !self.logo_svg.is_empty()
    }

    fn image_src(&self) -> String {
        if !self.logo_url.is_empty() {
            check_url(&self.logo_url).to_owned()
        } else {
            format!(
                "data:image/svg+xml;base64,{}",
                STANDARD.encode(self.logo_svg.as_bytes())
            )
        }
    }

    fn image_alt(&self) -> &str {
        or_default(&self.name, "Logo")
    }

    fn bolt_label(&self) -> &str {
        or_default(&self.name, "FlowCatalyst")
    }

    fn sidebar_image_style(&self) -> String {
        if !self.logo_url.is_empty() {
            format!("height: auto; max-height: {}px", self.height())
        } else {
            String::new()
        }
    }

    fn topbar_class(&self) -> &'static str {
        if self.has_image() {
            "fc-topbar-logo fc-topbar-logo-image"
        } else {
            "fc-topbar-logo"
        }
    }
}

/// One page of the sidebar: a row with its icon and label.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NavItem {
    /// Visible label and tooltip (`title`).
    #[serde(default)]
    pub label: String,
    /// Link destination URL (URL-checked).
    #[serde(default)]
    pub href: String,
    /// Lucide icon name.
    #[serde(default)]
    pub icon: String,
    /// Marks the active page entry (`aria-current="page"`).
    #[serde(default)]
    pub current: bool,
}

/// A run of the sidebar's entries (`app-shell.md`, Navigation). Without a `label` its items are
/// pages at the top level. With one it is a section: a button with its own icon that opens and
/// closes its pages, one section open at a time, the one holding the current page open on load;
/// on the collapsed sidebar its icon opens a fly-out of its pages.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NavGroup {
    /// A section's name; empty makes the items pages at the top level.
    #[serde(default)]
    pub label: String,
    /// Names a section in its element ids, the `navOpen` signal and the `fc_nav` cookie; empty is
    /// a slug of the label ([`nav_key`]). Unique among the sections.
    #[serde(default)]
    pub key: String,
    /// A section's icon (the collapsed sidebar shows only it); empty is `folder`.
    #[serde(default)]
    pub icon: String,
    /// The pages.
    #[serde(default)]
    pub items: Vec<NavItem>,
}

/// Signed-in user details displayed in the sidebar footer and user menu.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShellUser {
    /// User display name.
    #[serde(default)]
    pub name: String,
    /// User email address.
    #[serde(default)]
    pub email: String,
    /// Short initials rendered inside `.fc-avatar`.
    #[serde(default)]
    pub initials: String,
}

/// Props for [`app_shell`], [`app_sidebar`], and [`user_menu`] (`app-shell.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AppShellProps {
    /// Link target of the sidebar and topbar logo.
    #[serde(default)]
    pub logo_href: String,
    /// Sidebar navigation groups.
    #[serde(default)]
    pub nav: Vec<NavGroup>,
    /// The section the person last left open: the `fc_nav` cookie's value
    /// ([`nav_open_from_headers`]), a section's key or [`NAV_NONE`]. It decides the open section
    /// only on a page that is in no section; empty opens the first section there.
    #[serde(default)]
    pub nav_open: String,
    /// The navigation's scroll offset to draw the page at, in CSS pixels: the `fc_nav_scroll`
    /// cookie's value ([`nav_scroll_from_headers`]). 0 draws it from the top.
    #[serde(default)]
    pub nav_scroll: i32,
    /// Signed-in user details.
    #[serde(default)]
    pub user: ShellUser,
    /// Application version shown in the user menu footer.
    #[serde(default)]
    pub version: String,
    /// Link target for the Profile menu item.
    #[serde(default)]
    pub profile_href: String,
    /// Link target for the Reset Password menu item (empty hides the item for IdP-managed users).
    #[serde(default)]
    pub reset_password_href: String,
    /// POST target of the Sign Out form.
    #[serde(default)]
    pub sign_out_action: String,
    /// Extra HTML attributes spread onto the Sign Out `<form>`.
    #[serde(default)]
    pub sign_out_attrs: Attrs,
    /// Theme choice (`"system"`, `"light"`, `"dark"`); non-empty renders the theme picker in the user menu.
    #[serde(default)]
    pub theme: String,
    /// Optional application brand logo overriding the default FlowCatalyst bolt.
    #[serde(default)]
    pub brand: Brand,
}

/// Props type alias for [`user_menu`] (identical to [`AppShellProps`]).
pub type UserMenuProps = AppShellProps;

/// Props type alias for [`app_sidebar`] (identical to [`AppShellProps`]).
pub type AppSidebarProps = AppShellProps;

/// Returns the `<html>` attributes that wire desktop collapse and mobile drawer signals
/// (`app-shell.md`). A collapsed page also carries the class itself, so it is drawn collapsed
/// before Datastar runs and the sidebar's width does not animate on every load. A document that
/// also takes the theme's attributes joins the two with [`html_attrs`]: both may set `class`.
#[must_use]
pub fn shell_html_attrs(collapsed: bool) -> Attrs {
    let attrs = Attrs::new()
        .set(
            "data-signals:sidebar-collapsed",
            if collapsed { "true" } else { "false" },
        )
        .set("data-class:fc-collapsed", "$sidebarCollapsed")
        .set("data-signals:sidebar-mobile-open", "false")
        .set("data-class:fc-mobile-open", "$sidebarMobileOpen");
    if collapsed {
        attrs.set("class", "fc-collapsed")
    } else {
        attrs
    }
}

/// Joins attribute sets for one element (the theme's and the shell's, for `<html>`): a later
/// set's attribute replaces an earlier one's, except `class`, whose values are joined with a
/// space.
#[must_use]
pub fn html_attrs(sets: &[Attrs]) -> Attrs {
    let mut out = Attrs::new();
    for set in sets {
        for (name, value) in &set.0 {
            if name == "class"
                && let AttrValue::Str(add) = value
                && !add.is_empty()
                && let Some(AttrValue::Str(have)) = out.0.get("class")
                && !have.is_empty()
            {
                let joined = format!("{have} {add}");
                out.insert("class", AttrValue::Str(joined));
                continue;
            }
            out.insert(name.clone(), value.clone());
        }
    }
    out
}

/// Reports whether the `fc_sidebar` request cookie is set to `"collapsed"`.
#[must_use]
pub fn sidebar_collapsed_from_headers(headers: &HeaderMap) -> bool {
    cookie_value(headers, SIDEBAR_COOKIE).as_deref() == Some("collapsed")
}

/// Reads the `fc_nav` cookie: the section the person last left open (a section's key, or
/// [`NAV_NONE`] for every section closed), empty without one. It is [`AppShellProps::nav_open`].
#[must_use]
pub fn nav_open_from_headers(headers: &HeaderMap) -> String {
    cookie_value(headers, NAV_COOKIE).unwrap_or_default()
}

/// Reads the `fc_nav_scroll` cookie: the navigation's scroll offset in CSS pixels, 0 without one
/// or when it is not a number in range. It is [`AppShellProps::nav_scroll`].
#[must_use]
pub fn nav_scroll_from_headers(headers: &HeaderMap) -> i32 {
    cookie_value(headers, NAV_SCROLL_COOKIE)
        .and_then(|v| v.parse::<i32>().ok())
        .filter(|n| (0..=NAV_SCROLL_MAX).contains(n))
        .unwrap_or(0)
}

/// The sections of a navigation: the groups that have a label.
fn nav_sections(groups: &[NavGroup]) -> impl Iterator<Item = &NavGroup> {
    groups.iter().filter(|g| !g.label.is_empty())
}

/// A section's key: [`NavGroup::key`], or the label when it is empty, as a slug (lower-case
/// ASCII letters and digits, every other run of characters one `-`, none at the ends).
#[must_use]
pub fn nav_key(group: &NavGroup) -> String {
    let source = if group.key.is_empty() {
        &group.label
    } else {
        &group.key
    };
    let mut out = String::new();
    let mut dash = false;
    for c in source.to_lowercase().chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            if dash && !out.is_empty() {
                out.push('-');
            }
            out.push(c);
            dash = false;
        } else {
            dash = true;
        }
    }
    out
}

fn nav_section_icon(group: &NavGroup) -> &str {
    or_default(&group.icon, NAV_SECTION_ICON_DEFAULT)
}

/// Returns the DOM `id` of a section's pages (`fc-nav-sec-{key}`).
#[must_use]
pub fn nav_section_id(key: &str) -> String {
    format!("fc-nav-sec-{key}")
}

/// Returns the DOM `id` of a section's button (`fc-nav-btn-{key}`).
#[must_use]
pub fn nav_section_button_id(key: &str) -> String {
    format!("fc-nav-btn-{key}")
}

/// Returns the DOM `id` of a section's fly-out (`fc-nav-fly-{key}`).
#[must_use]
pub fn nav_flyout_id(key: &str) -> String {
    format!("fc-nav-fly-{key}")
}

/// Reports whether `group` holds the current page.
#[must_use]
pub fn nav_group_has_current(group: &NavGroup) -> bool {
    group.items.iter().any(|it| it.current)
}

/// The key of the section the page is drawn with open, or empty for none: the section holding
/// the current page; otherwise the stored one (`stored` is the `fc_nav` cookie's value: a key,
/// [`NAV_NONE`] or empty) when it still names a section; otherwise the first section.
#[must_use]
pub fn nav_initial_open(groups: &[NavGroup], stored: &str) -> String {
    if let Some(current) = nav_sections(groups).find(|g| nav_group_has_current(g)) {
        return nav_key(current);
    }
    if stored == NAV_NONE {
        return String::new();
    }
    if !stored.is_empty() && nav_sections(groups).any(|g| nav_key(g) == stored) {
        return stored.to_owned();
    }
    nav_sections(groups).next().map(nav_key).unwrap_or_default()
}

/// Serializes the navigation's initial `data-signals`: the open section's key.
#[must_use]
pub fn nav_signals_json(groups: &[NavGroup], stored: &str) -> String {
    format!(
        "{{{}:{}}}",
        js_string(NAV_OPEN_SIGNAL),
        js_string(&nav_initial_open(groups, stored))
    )
}

fn js_string(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_owned())
}

/// Builds a section button's `data-on:click`: opens the section, or closes it when it is the
/// open one, and writes the choice to the `fc_nav` cookie.
#[must_use]
pub fn nav_toggle_expr(key: &str) -> String {
    let k = js_string(key);
    format!(
        "$navOpen = $navOpen === {k} ? '' : {k}; document.cookie = 'fc_nav=' + ($navOpen || '-') + ';path=/;max-age=31536000;samesite=lax'"
    )
}

/// Builds the `data-show` expression of a section's pages.
#[must_use]
pub fn nav_open_expr(key: &str) -> String {
    format!("$navOpen === {}", js_string(key))
}

/// Builds the `data-attr:aria-expanded` expression of a section's button.
#[must_use]
pub fn nav_expanded_expr(key: &str) -> String {
    format!("$navOpen === {} ? 'true' : 'false'", js_string(key))
}

/// Renders the full application shell: sidebar, the sections' fly-outs, user-menu popover,
/// mobile backdrop, top bar, and `<main class="p-[24px]">` wrapping `slot` (`app-shell.md`).
#[must_use]
pub fn app_shell(ctx: &RenderCtx, p: &AppShellProps, slot: &Html) -> Html {
    let mut b = HtmlBuf::new();
    b.push(&app_sidebar(ctx, p));
    b.push(&nav_flyouts(ctx, p));
    b.push(&user_menu(ctx, p));

    b.open("div")
        .attr("class", "fc-sidebar-backdrop")
        .attr("aria-hidden", "true")
        .attr("data-on:click", MOBILE_CLOSE_EXPR)
        .attr("data-on:keydown__window", MOBILE_ESCAPE_EXPR)
        .gt()
        .close("div");

    b.open("div").attr("class", "fc-main").gt();
    b.open("header").attr("class", "fc-topbar").gt();
    b.open("button")
        .attr("type", "button")
        .attr("id", "fc-topbar-menu")
        .attr("class", "fc-topbar-menu")
        .attr("aria-label", &ctx.t("kit.appshell.open_nav"))
        .attr("aria-controls", "fc-sidebar")
        .attr("aria-expanded", "false")
        .attr(
            "data-attr:aria-expanded",
            "$sidebarMobileOpen ? 'true' : 'false'",
        )
        .attr("data-on:click", MOBILE_OPEN_EXPR)
        .gt();
    b.push(&icon_named(ctx, "menu", "size-[1.25rem]"));
    b.close("button");

    b.open("a")
        .url_attr("href", &p.logo_href)
        .attr("class", p.brand.topbar_class())
        .gt();
    write_topbar_logo(&mut b, &p.brand);
    b.close("a");
    b.close("header");

    b.open("main").attr("class", "p-[24px]").gt();
    b.push(slot);
    b.close("main");
    b.close("div");

    b.finish()
}

/// Renders `<aside id="fc-sidebar" class="fc-sidebar">` (`app-shell.md`).
#[must_use]
pub fn app_sidebar(ctx: &RenderCtx, p: &AppSidebarProps) -> Html {
    let logo_style = format!("height: {}px", p.brand.height());

    let mut b = HtmlBuf::new();
    b.open("aside")
        .attr("id", "fc-sidebar")
        .attr("class", "fc-sidebar")
        .gt();

    b.open("div").attr("class", "fc-sidebar-header").gt();
    b.open("a")
        .url_attr("href", &p.logo_href)
        .attr("class", "fc-sidebar-logo")
        .attr("style", &logo_style)
        .gt();
    write_sidebar_logo(&mut b, &p.brand);
    b.close("a");

    b.open("button")
        .attr("type", "button")
        .attr("id", "fc-sidebar-close")
        .attr("class", "fc-sidebar-close")
        .attr("aria-label", &ctx.t("kit.appshell.close_nav"))
        .attr("data-on:click", MOBILE_CLOSE_EXPR)
        .gt();
    b.push(&icon_named(ctx, "x", "size-[1.25rem]"));
    b.close("button");

    b.open("button")
        .attr("type", "button")
        .attr("class", "fc-collapse-btn")
        .attr("aria-label", &ctx.t("kit.appshell.collapse"))
        .attr("aria-expanded", "true")
        .attr(
            "data-attr:aria-expanded",
            "$sidebarCollapsed ? 'false' : 'true'",
        )
        .attr("data-on:click", COLLAPSE_CLICK_EXPR)
        .gt();
    b.push(&icon_named(ctx, "chevron-left", "size-[1rem]"));
    b.close("button");
    b.close("div");

    b.open("nav")
        .attr("class", "fc-sidebar-nav")
        .attr("aria-label", &ctx.t("kit.appshell.main"));
    if nav_sections(&p.nav).next().is_some() {
        b.attr("data-signals", &nav_signals_json(&p.nav, &p.nav_open));
    }
    b.attr("data-init", NAV_SCROLL_INIT_EXPR)
        .attr("data-on:click", NAV_SCROLL_SAVE_EXPR)
        .attr("data-on:scroll__debounce.100ms", NAV_SCROLL_SAVE_EXPR);
    if p.nav_scroll > 0 {
        let offset = p.nav_scroll.min(NAV_SCROLL_MAX);
        b.attr("style", &format!("--fc-nav-scroll: {offset}px"));
    }
    b.gt();

    let open = nav_initial_open(&p.nav, &p.nav_open);
    for g in &p.nav {
        if g.label.is_empty() {
            for it in &g.items {
                write_nav_link(ctx, &mut b, it, "fc-nav-item");
            }
        } else {
            write_nav_section(ctx, &mut b, g, nav_key(g) == open);
        }
    }

    b.close("nav");

    b.open("div").attr("class", "fc-sidebar-footer").gt();
    b.open("button")
        .attr("type", "button")
        .attr("class", "fc-user-trigger")
        .attr("popovertarget", "fc-user-menu")
        .attr("aria-label", &ctx.t("kit.appshell.account_menu"))
        .gt();
    b.open("span")
        .attr("class", "fc-avatar")
        .gt()
        .text(&p.user.initials)
        .close("span");
    b.open("span")
        .attr("class", "fc-user-text min-w-0 flex-1")
        .gt()
        .open("span")
        .attr("class", "fc-user-name")
        .gt()
        .text(&p.user.name)
        .close("span")
        .open("span")
        .attr("class", "fc-user-email")
        .gt()
        .text(&p.user.email)
        .close("span")
        .close("span");
    b.push(&icon_named(
        ctx,
        "chevron-up",
        "shrink-0 text-white/50 fc-user-text size-[11px]",
    ));
    b.close("button");
    b.close("div");

    b.close("aside");
    b.finish()
}

/// Renders the user-menu popover `<div id="fc-user-menu" popover class="fc-user-menu">`
/// (`app-shell.md`).
#[must_use]
pub fn user_menu(ctx: &RenderCtx, p: &UserMenuProps) -> Html {
    let mut b = HtmlBuf::new();
    b.open("div")
        .attr("id", "fc-user-menu")
        .bool_attr("popover", true)
        .attr("class", "fc-user-menu")
        .gt();

    b.open("div")
        .attr("class", "flex items-center gap-3 p-4")
        .gt();
    b.open("span")
        .attr("class", "fc-avatar fc-avatar-lg")
        .gt()
        .text(&p.user.initials)
        .close("span");
    b.open("div")
        .attr("class", "min-w-0")
        .gt()
        .open("p")
        .attr("class", "truncate text-[15px] font-semibold")
        .gt()
        .text(&p.user.name)
        .close("p")
        .open("p")
        .attr("class", "truncate text-[13px] text-muted-foreground")
        .gt()
        .text(&p.user.email)
        .close("p")
        .close("div");
    b.close("div");

    b.open("div")
        .attr("class", "border-t border-border p-2")
        .gt();
    b.open("a")
        .url_attr("href", &p.profile_href)
        .attr("class", "fc-menu-item")
        .gt();
    b.push(&icon_named(ctx, "user", "size-[1.1rem]"));
    b.text(&ctx.t("kit.appshell.profile"));
    b.close("a");
    if !p.reset_password_href.is_empty() {
        b.open("a")
            .url_attr("href", &p.reset_password_href)
            .attr("class", "fc-menu-item")
            .gt();
        b.push(&icon_named(ctx, "key-round", "size-[1.1rem]"));
        b.text(&ctx.t("kit.appshell.reset_password"));
        b.close("a");
    }
    b.close("div");

    if !p.theme.is_empty() {
        b.open("div")
            .attr("class", "border-t border-border p-2")
            .gt();
        b.push(&theme_choices(ctx, Theme::from_str_or_system(&p.theme)));
        b.close("div");
    }

    b.open("div")
        .attr("class", "border-t border-border p-2")
        .gt();
    b.open("form")
        .attr("method", "post")
        .url_attr("action", &p.sign_out_action)
        .spread_attrs(&p.sign_out_attrs)
        .gt();
    b.open("button")
        .attr("type", "submit")
        .attr("class", "fc-menu-item danger")
        .gt();
    b.push(&icon_named(ctx, "log-out", "size-[1.1rem]"));
    b.text(&ctx.t("kit.appshell.sign_out"));
    b.close("button");
    b.close("form");
    b.close("div");

    b.open("div")
        .attr(
            "class",
            "flex justify-between border-t border-border px-4 py-2.5 text-xs text-muted-foreground",
        )
        .gt()
        .open("span")
        .gt()
        .text(&ctx.t("kit.appshell.version"))
        .close("span")
        .open("span")
        .gt()
        .text(&p.version)
        .close("span")
        .close("div");

    b.close("div");
    b.finish()
}

fn write_logo_svg(b: &mut HtmlBuf, label: &str) {
    b.open("svg")
        .attr("viewBox", "0 0 24 24")
        .attr("fill", "none")
        .attr("stroke", "currentColor")
        .attr("width", "100%")
        .attr("height", "100%")
        .attr("aria-label", label)
        .gt();
    b.open("path")
        .attr("stroke-linecap", "round")
        .attr("stroke-linejoin", "round")
        .attr("stroke-width", "1.5")
        .attr("d", "M13 10V3L4 14h7v7l9-11h-7z")
        .gt()
        .close("path");
    b.close("svg");
}

fn write_sidebar_logo(b: &mut HtmlBuf, brand: &Brand) {
    if brand.has_image() {
        let style = brand.sidebar_image_style();
        b.open("img")
            .attr("src", &brand.image_src())
            .attr("alt", brand.image_alt())
            .opt_attr("style", &style)
            .gt();
    } else {
        let h = brand.height();
        let style = format!("width: {h}px; height: {h}px");
        b.open("span").attr("style", &style).gt();
        write_logo_svg(b, brand.bolt_label());
        b.close("span");
    }
}

fn write_topbar_logo(b: &mut HtmlBuf, brand: &Brand) {
    if brand.has_image() {
        b.open("img")
            .attr("src", &brand.image_src())
            .attr("alt", brand.image_alt())
            .gt();
    } else {
        write_logo_svg(b, brand.bolt_label());
    }
}

/// A page's row: in the sidebar (`fc-nav-item`) or in a fly-out (`fc-nav-flyout-item`). Its
/// title names it where the label is cut short or, on the collapsed sidebar, hidden.
fn write_nav_link(ctx: &RenderCtx, b: &mut HtmlBuf, it: &NavItem, class: &str) {
    b.open("a")
        .url_attr("href", &it.href)
        .attr("class", class)
        .attr("title", &it.label);
    if it.current {
        b.attr("aria-current", "page");
    }
    b.gt();
    b.push(&icon_named(ctx, &it.icon, "fc-nav-icon"));
    b.open("span")
        .attr("class", "fc-nav-label")
        .gt()
        .text(&it.label)
        .close("span");
    b.close("a");
}

/// A section: on the full sidebar its button opens and closes its pages (the accordion); on the
/// collapsed sidebar a second button, its icon, opens its fly-out. CSS shows one of the two. Its
/// pages are a group named by the button. `open` is the state the server renders, so the page is
/// drawn as it will stay.
fn write_nav_section(ctx: &RenderCtx, b: &mut HtmlBuf, g: &NavGroup, open: bool) {
    let key = nav_key(g);
    let section_id = nav_section_id(&key);
    let button_id = nav_section_button_id(&key);
    let icon = nav_section_icon(g);

    b.open("div")
        .attr(
            "class",
            if nav_group_has_current(g) {
                "fc-nav-section fc-nav-section-current"
            } else {
                "fc-nav-section"
            },
        )
        .gt();

    b.open("button")
        .attr("type", "button")
        .attr("id", &button_id)
        .attr("class", "fc-nav-section-btn")
        .attr("aria-controls", &section_id)
        .attr("aria-expanded", if open { "true" } else { "false" })
        .attr("data-attr:aria-expanded", &nav_expanded_expr(&key))
        .attr("data-on:click", &nav_toggle_expr(&key))
        .gt();
    b.push(&icon_named(ctx, icon, "fc-nav-icon"));
    b.open("span")
        .attr("class", "fc-nav-label")
        .gt()
        .text(&g.label)
        .close("span");
    b.push(&icon_named(
        ctx,
        "chevron-down",
        "fc-nav-chevron fc-nav-chevron-open",
    ));
    b.push(&icon_named(
        ctx,
        "chevron-right",
        "fc-nav-chevron fc-nav-chevron-closed",
    ));
    b.close("button");

    b.open("button")
        .attr("type", "button")
        .attr("class", "fc-nav-rail-btn")
        .attr("popovertarget", &nav_flyout_id(&key))
        .attr("title", &g.label)
        .gt();
    b.push(&icon_named(ctx, icon, "fc-nav-icon"));
    b.open("span")
        .attr("class", "fc-nav-label")
        .gt()
        .text(&g.label)
        .close("span");
    b.close("button");

    b.open("div")
        .attr("id", &section_id)
        .attr("class", "fc-nav-section-items")
        .attr("role", "group")
        .attr("aria-labelledby", &button_id)
        .attr("data-show", &nav_open_expr(&key));
    if !open {
        b.attr("style", "display: none");
    }
    b.gt();
    for it in &g.items {
        write_nav_link(ctx, b, it, "fc-nav-item");
    }
    b.close("div");

    b.close("div");
}

/// Renders the sections' fly-outs for the collapsed sidebar (`app-shell.md`, Collapsed):
/// popovers, so they close on Escape and on a click elsewhere, and Tab goes from a section's
/// icon into its fly-out. They follow the sidebar in the document; [`app_shell`] renders them.
#[must_use]
pub fn nav_flyouts(ctx: &RenderCtx, p: &AppShellProps) -> Html {
    let mut b = HtmlBuf::new();
    for g in nav_sections(&p.nav) {
        let key = nav_key(g);
        b.open("div")
            .attr("id", &nav_flyout_id(&key))
            .bool_attr("popover", true)
            .attr("class", "fc-nav-flyout")
            .attr("role", "group")
            .attr("aria-label", &g.label)
            .attr("data-on:beforetoggle", FLYOUT_BEFORE_TOGGLE_EXPR)
            .attr("data-on:toggle", FLYOUT_TOGGLE_EXPR)
            .gt();
        b.open("div")
            .attr("class", "fc-nav-flyout-head")
            .attr("aria-hidden", "true")
            .gt();
        b.push(&icon_named(ctx, nav_section_icon(g), "fc-nav-icon"));
        b.open("span")
            .attr("class", "fc-nav-label")
            .gt()
            .text(&g.label)
            .close("span");
        b.close("div");
        for it in &g.items {
            write_nav_link(ctx, &mut b, it, "fc-nav-flyout-item");
        }
        b.close("div");
    }
    b.finish()
}
