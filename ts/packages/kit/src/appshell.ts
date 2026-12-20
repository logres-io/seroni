import { fragment, h, refuse, svgImageSource, withContext, type Attrs, type Child, type Html, type ShellComponent } from "@seroni/views";
import { Icon } from "./icon.ts";
import { orDefault, spread } from "./kit.ts";
import {
  FLYOUT_BEFORE_TOGGLE_EXPR,
  FLYOUT_TOGGLE_EXPR,
  NAV_SCROLL_INIT_EXPR,
  NAV_SCROLL_SAVE_EXPR,
  navExpandedExpr,
  navFlyoutId,
  navGroupHasCurrent,
  navInitialOpen,
  navKey,
  navOpenExpr,
  navScrollStyle,
  navSectionButtonId,
  navSectionIcon,
  navSectionId,
  navSections,
  navSignalsJson,
  navToggleExpr,
  type NavGroup,
  type NavItem,
  navOpenFromRequest,
  navScrollFromRequest,
} from "./nav.ts";
import { COOKIE_TAIL, cookieValue, themeFromRequest, ThemeChoices, type ThemeChoice } from "./theme.ts";

/** The signed-in user shown in the sidebar footer and the user menu. */
export interface ShellUser {
  readonly name: string;
  readonly email: string;
  readonly initials: string;
}

/**
 * app-shell.md, Brand: an image in place of the bolt, and the logo's height in the sidebar header. Empty is the bolt
 * at 32px.
 */
export interface Brand {
  /** The logo's accessible name: the image's alt text or the bolt's `aria-label`; empty is `Logo` or `FlowCatalyst`. */
  readonly name?: string;
  /** An image URL, checked as every URL is (http(s) or a path; `data:` is refused). It wins over `logoSvg`. */
  readonly logoUrl?: string;
  /** SVG markup, shown as an `<img>` of a `data:image/svg+xml;base64` URL, never as inline markup. */
  readonly logoSvg?: string;
  /** The logo's height in CSS pixels; 0 or less is 32. */
  readonly logoHeight?: number;
}

/** app-shell.md's Props table. */
export interface AppShellProps {
  readonly logoHref: string;
  readonly nav?: readonly NavGroup[];
  /** The section the person last left open (`navOpenFromRequest`); decides only on a page that is in no section. */
  readonly navOpen?: string;
  /** The navigation's scroll offset in CSS pixels (`navScrollFromRequest`); 0 is the top. */
  readonly navScroll?: number;
  readonly user: ShellUser;
  readonly version: string;
  readonly profileHref: string;
  /** Empty hides the Reset Password item (IdP-managed users). */
  readonly resetPasswordHref?: string;
  readonly signOutAction: string;
  /** Extra attributes of the Sign Out `<form>`. */
  readonly signOutAttrs?: Attrs;
  /** The user's theme choice; set, it renders the theme picker in the user menu. */
  readonly theme?: ThemeChoice;
  readonly brand?: Brand;
}

/** The app shell's collapse signal (on `<html>`). */
export const SIDEBAR_COLLAPSED_SIGNAL = "sidebarCollapsed";

/** The cookie the collapse button writes. */
export const SIDEBAR_COOKIE = "fc_sidebar";

/** The narrow-screen sidebar's open signal (on `<html>`). */
export const SIDEBAR_MOBILE_OPEN_SIGNAL = "sidebarMobileOpen";

const COLLAPSE_CLICK_EXPR = `$sidebarCollapsed = !$sidebarCollapsed; document.cookie = 'fc_sidebar=' + ($sidebarCollapsed ? 'collapsed' : '') + '${COOKIE_TAIL}'`;
const MOBILE_OPEN_EXPR = "$sidebarMobileOpen = true; setTimeout(() => document.getElementById('fc-sidebar-close').focus())";
const MOBILE_CLOSE_EXPR = "$sidebarMobileOpen = false; document.getElementById('fc-topbar-menu').focus()";
const MOBILE_ESCAPE_EXPR =
  "evt.key === 'Escape' && $sidebarMobileOpen && !document.querySelector('dialog[open], [popover]:popover-open') && ($sidebarMobileOpen = false, document.getElementById('fc-topbar-menu').focus())";

/**
 * app-shell.md: the attributes of `<html>` for the shell: the collapse signal (from the `fc_sidebar` cookie) and its
 * class, the narrow-screen signal and its class. A collapsed page carries `fc-collapsed` itself. Join with
 * {@link themeHtmlAttrs}' through {@link htmlAttrs}.
 */
export function shellHtmlAttrs(collapsed: boolean): Attrs {
  return {
    "data-signals:sidebar-collapsed": collapsed ? "true" : "false",
    "data-class:fc-collapsed": "$sidebarCollapsed",
    "data-signals:sidebar-mobile-open": "false",
    "data-class:fc-mobile-open": "$sidebarMobileOpen",
    ...(collapsed ? { class: "fc-collapsed" } : {}),
  };
}

/** Joins attribute sets for one element: a later set's attribute replaces an earlier one's, except `class`, whose values are joined with a space. */
export function htmlAttrs(...sets: readonly Attrs[]): Attrs {
  const out: Record<string, Attrs[string]> = {};
  for (const set of sets) {
    for (const [k, v] of Object.entries(set)) {
      if (k === "class") {
        const have = out[k];
        if (typeof have === "string" && have !== "" && typeof v === "string" && v !== "") {
          out[k] = `${have} ${v}`;
          continue;
        }
      }
      out[k] = v;
    }
  }
  return out;
}

/** Whether the request's `fc_sidebar` cookie says the sidebar is collapsed. */
export function sidebarCollapsed(req: Request): boolean {
  return cookieValue(req, SIDEBAR_COOKIE) === "collapsed";
}

// The brand's own values: a height is an integer, a name is text; both are written as attributes of h().

const DEFAULT_LOGO_HEIGHT = 32;

function logoHeight(b: Brand): string {
  const n = b.logoHeight;
  if (n === undefined || n <= 0) return String(DEFAULT_LOGO_HEIGHT);
  if (!Number.isInteger(n)) refuse(`kit: invalid brand logoHeight ${n} (want an integer)`);
  return String(n);
}

const hasImage = (b: Brand): boolean => (b.logoUrl ?? "") !== "" || (b.logoSvg ?? "") !== "";
const imageAlt = (b: Brand): string => orDefault(b.name, "Logo");
const boltLabel = (b: Brand): string => orDefault(b.name, "FlowCatalyst");

/** A URL image is at most the logo height high (not scaled up); an SVG image fills the link (kit.css), so it has no style. */
function sidebarImageStyle(b: Brand): string | undefined {
  return (b.logoUrl ?? "") !== "" ? `height: auto; max-height: ${logoHeight(b)}px;` : undefined;
}

/**
 * The brand's `<img>`: `logoUrl`, URL-checked as every `src` is, else the SVG as the `data:image/svg+xml;base64` source
 * `svgImageSource` builds (Go writes the same URL as a `templ.SafeURL`).
 */
function brandImage(b: Brand, style: string | undefined): Html {
  const url = b.logoUrl ?? "";
  return h("img", { src: url !== "" ? url : svgImageSource(b.logoSvg ?? ""), alt: imageAlt(b), style });
}

function logoSvg(label: string): Html {
  return h(
    "svg",
    { viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", width: "100%", height: "100%", "aria-label": label },
    h("path", { "stroke-linecap": "round", "stroke-linejoin": "round", "stroke-width": "1.5", d: "M13 10V3L4 14h7v7l9-11h-7z" }),
  );
}

function sidebarLogo(b: Brand): Html {
  if (hasImage(b)) return brandImage(b, sidebarImageStyle(b));
  const px = logoHeight(b);
  return h("span", { style: `width: ${px}px; height: ${px}px;` }, logoSvg(boltLabel(b)));
}

function topbarLogo(b: Brand): Html {
  return hasImage(b) ? brandImage(b, undefined) : logoSvg(boltLabel(b));
}

/** The class of the top bar's logo link: an image is its own width. */
function topbarClass(b: Brand): string {
  return hasImage(b) ? "fc-topbar-logo fc-topbar-logo-image" : "fc-topbar-logo";
}

/** A page's row: in the sidebar (`fc-nav-item`) or in a fly-out (`fc-nav-flyout-item`). */
function navLink(it: NavItem, className: string): Html {
  return h(
    "a",
    { href: it.href, class: className, title: it.label, "aria-current": it.current === true ? "page" : undefined },
    Icon({ name: it.icon, class: "fc-nav-icon" }),
    h("span", { class: "fc-nav-label" }, it.label),
  );
}

/** A section: its button opens and closes its pages; on the collapsed sidebar a second button, its icon, opens its fly-out. */
function navSection(g: NavGroup, open: boolean): Html {
  const key = navKey(g);
  const label = g.label ?? "";
  const icon = navSectionIcon(g);
  return h(
    "div",
    { class: navGroupHasCurrent(g) ? "fc-nav-section fc-nav-section-current" : "fc-nav-section" },
    h(
      "button",
      {
        type: "button",
        id: navSectionButtonId(key),
        class: "fc-nav-section-btn",
        "aria-controls": navSectionId(key),
        "aria-expanded": open ? "true" : "false",
        "data-attr:aria-expanded": navExpandedExpr(key),
        "data-on:click": navToggleExpr(key),
      },
      Icon({ name: icon, class: "fc-nav-icon" }),
      h("span", { class: "fc-nav-label" }, label),
      Icon({ name: "chevron-down", class: "fc-nav-chevron fc-nav-chevron-open" }),
      Icon({ name: "chevron-right", class: "fc-nav-chevron fc-nav-chevron-closed" }),
    ),
    h(
      "button",
      { type: "button", class: "fc-nav-rail-btn", popovertarget: navFlyoutId(key), title: label },
      Icon({ name: icon, class: "fc-nav-icon" }),
      h("span", { class: "fc-nav-label" }, label),
    ),
    h(
      "div",
      {
        id: navSectionId(key),
        class: "fc-nav-section-items",
        role: "group",
        "aria-labelledby": navSectionButtonId(key),
        "data-show": navOpenExpr(key),
        style: open ? undefined : "display: none",
      },
      (g.items ?? []).map((it) => navLink(it, "fc-nav-item")),
    ),
  );
}

/** app-shell.md's `<aside class="fc-sidebar">`. */
export function AppSidebar(p: AppShellProps): Html {
  const nav = p.nav ?? [];
  const brand = p.brand ?? {};
  const open = navInitialOpen(nav, p.navOpen);
  return withContext((cx) =>
    h(
      "aside",
      { id: "fc-sidebar", class: "fc-sidebar" },
      h(
        "div",
        { class: "fc-sidebar-header" },
        h("a", { href: p.logoHref, class: "fc-sidebar-logo", style: `height: ${logoHeight(brand)}px;` }, sidebarLogo(brand)),
        h(
          "button",
          { type: "button", id: "fc-sidebar-close", class: "fc-sidebar-close", "aria-label": cx.messages.t("kit.appshell.close_nav"), "data-on:click": MOBILE_CLOSE_EXPR },
          Icon({ name: "x", class: "size-[1.25rem]" }),
        ),
        h(
          "button",
          {
            type: "button",
            class: "fc-collapse-btn",
            "aria-label": cx.messages.t("kit.appshell.collapse"),
            "aria-expanded": "true",
            "data-attr:aria-expanded": "$sidebarCollapsed ? 'false' : 'true'",
            "data-on:click": COLLAPSE_CLICK_EXPR,
          },
          Icon({ name: "chevron-left", class: "size-[1rem]" }),
        ),
      ),
      h(
        "nav",
        {
          class: "fc-sidebar-nav",
          "aria-label": cx.messages.t("kit.appshell.main"),
          "data-signals": navSections(nav).length > 0 ? navSignalsJson(nav, p.navOpen) : undefined,
          "data-init": NAV_SCROLL_INIT_EXPR,
          "data-on:click": NAV_SCROLL_SAVE_EXPR,
          "data-on:scroll__debounce.100ms": NAV_SCROLL_SAVE_EXPR,
          ...navScrollStyle(p.navScroll ?? 0),
        },
        nav.map((g) =>
          g.label === undefined || g.label === "" ? (g.items ?? []).map((it) => navLink(it, "fc-nav-item")) : navSection(g, navKey(g) === open),
        ),
      ),
      h(
        "div",
        { class: "fc-sidebar-footer" },
        h(
          "button",
          { type: "button", class: "fc-user-trigger", popovertarget: "fc-user-menu", "aria-label": cx.messages.t("kit.appshell.account_menu") },
          h("span", { class: "fc-avatar" }, p.user.initials),
          h("span", { class: "fc-user-text min-w-0 flex-1" }, h("span", { class: "fc-user-name" }, p.user.name), h("span", { class: "fc-user-email" }, p.user.email)),
          Icon({ name: "chevron-up", class: "shrink-0 text-white/50 fc-user-text size-[11px]" }),
        ),
      ),
    ),
  );
}

/** app-shell.md, Collapsed: the sections' fly-outs (popovers) for the collapsed sidebar; they follow the sidebar in the document. */
export function NavFlyouts(p: AppShellProps): Html {
  return fragment(
    navSections(p.nav ?? []).map((g) => {
      const label = g.label ?? "";
      const icon = navSectionIcon(g);
      return h(
        "div",
        {
          id: navFlyoutId(navKey(g)),
          popover: true,
          class: "fc-nav-flyout",
          role: "group",
          "aria-label": label,
          "data-on:beforetoggle": FLYOUT_BEFORE_TOGGLE_EXPR,
          "data-on:toggle": FLYOUT_TOGGLE_EXPR,
        },
        h("div", { class: "fc-nav-flyout-head", "aria-hidden": "true" }, Icon({ name: icon, class: "fc-nav-icon" }), h("span", { class: "fc-nav-label" }, label)),
        (g.items ?? []).map((it) => navLink(it, "fc-nav-flyout-item")),
      );
    }),
  );
}

/** app-shell.md's user-menu popover. */
export function UserMenu(p: AppShellProps): Html {
  return withContext((cx) =>
    h(
      "div",
      { id: "fc-user-menu", popover: true, class: "fc-user-menu" },
      h(
        "div",
        { class: "flex items-center gap-3 p-4" },
        h("span", { class: "fc-avatar fc-avatar-lg" }, p.user.initials),
        h(
          "div",
          { class: "min-w-0" },
          h("p", { class: "truncate text-[15px] font-semibold" }, p.user.name),
          h("p", { class: "truncate text-[13px] text-muted-foreground" }, p.user.email),
        ),
      ),
      h(
        "div",
        { class: "border-t border-border p-2" },
        h("a", { href: p.profileHref, class: "fc-menu-item" }, Icon({ name: "user", class: "size-[1.1rem]" }), cx.messages.t("kit.appshell.profile")),
        p.resetPasswordHref !== undefined && p.resetPasswordHref !== ""
          ? h("a", { href: p.resetPasswordHref, class: "fc-menu-item" }, Icon({ name: "key-round", class: "size-[1.1rem]" }), cx.messages.t("kit.appshell.reset_password"))
          : null,
      ),
      p.theme !== undefined ? h("div", { class: "border-t border-border p-2" }, ThemeChoices(p.theme)) : null,
      h(
        "div",
        { class: "border-t border-border p-2" },
        h(
          "form",
          spread({ method: "post", action: p.signOutAction }, p.signOutAttrs),
          h("button", { type: "submit", class: "fc-menu-item danger" }, Icon({ name: "log-out", class: "size-[1.1rem]" }), cx.messages.t("kit.appshell.sign_out")),
        ),
      ),
      h(
        "div",
        { class: "flex justify-between border-t border-border px-4 py-2.5 text-xs text-muted-foreground" },
        h("span", null, cx.messages.t("kit.appshell.version")),
        h("span", null, p.version),
      ),
    ),
  );
}

/** app-shell.md: the navy sidebar, the sections' fly-outs, the user-menu popover and the main region. The children are the page content inside `<main>`. */
export function AppShell(p: AppShellProps, ...children: Child[]): Html {
  const brand = p.brand ?? {};
  return withContext((cx) => [
    AppSidebar(p),
    NavFlyouts(p),
    UserMenu(p),
    h("div", { class: "fc-sidebar-backdrop", "aria-hidden": "true", "data-on:click": MOBILE_CLOSE_EXPR, "data-on:keydown__window": MOBILE_ESCAPE_EXPR }),
    h(
      "div",
      { class: "fc-main" },
      h(
        "header",
        { class: "fc-topbar" },
        h(
          "button",
          {
            type: "button",
            id: "fc-topbar-menu",
            class: "fc-topbar-menu",
            "aria-label": cx.messages.t("kit.appshell.open_nav"),
            "aria-controls": "fc-sidebar",
            "aria-expanded": "false",
            "data-attr:aria-expanded": "$sidebarMobileOpen ? 'true' : 'false'",
            "data-on:click": MOBILE_OPEN_EXPR,
          },
          Icon({ name: "menu", class: "size-[1.25rem]" }),
        ),
        h("a", { href: p.logoHref, class: topbarClass(brand) }, topbarLogo(brand)),
      ),
      h("main", { class: "p-[24px]" }, ...children),
    ),
  ]);
}

function brandEmpty(b: Brand | undefined): boolean {
  return b === undefined || ((b.name ?? "") === "" && (b.logoUrl ?? "") === "" && (b.logoSvg ?? "") === "" && (b.logoHeight ?? 0) === 0);
}

/**
 * The kit's shell for `Views` (Go `views.WithShell`): `propsFor` answers the shell's props for a request
 * (`undefined`: that document has no shell). A page's edit (`PageOptions.shellEdit`, server-rendered-ui section
 * 19) is applied to them first; then what the props leave empty is filled in, as Go's views does: the theme from
 * the cookies, the brand from the request's client theme, the open navigation section and its scroll offset from
 * their cookies.
 *
 * ```ts
 * Views.create(assets, { look: kitLook, shell: appShell((req, ctx) => ({ appName: "Orders", nav, user })) })
 * ```
 */
export function appShell(propsFor: (req: Request, ctx: Parameters<ShellComponent>[1]) => AppShellProps | undefined): ShellComponent {
  return (req, ctx, page) => {
    const base = propsFor(req, ctx);
    if (base === undefined) return undefined;
    let p: AppShellProps = page.edit === undefined ? base : (page.edit as unknown as (q: AppShellProps) => AppShellProps)(base);
    if (p.theme === undefined) p = { ...p, theme: themeFromRequest(req).choice };
    if (brandEmpty(p.brand) && !brandEmpty(page.brand)) p = { ...p, brand: page.brand as Brand };
    if ((p.navOpen ?? "") === "") {
      const open = navOpenFromRequest(req);
      if (open !== "") p = { ...p, navOpen: open };
    }
    if ((p.navScroll ?? 0) === 0) {
      const scroll = navScrollFromRequest(req);
      if (scroll !== 0) p = { ...p, navScroll: scroll };
    }
    const props = p;
    return (children) => AppShell(props, children);
  };
}
