import { AppShell, AppSidebar, NavFlyouts, UserMenu, type AppShellProps } from "../../src/appshell.ts";
import type { Renderer } from "../fixture.ts";

// The four parts share AppShellProps and Go's decoder accepts any field of the struct, so a part does not read the
// props only the others use. Marking a prop unread only excuses a part that does not read it; a part that does read
// it is still recorded as having read it.

/** The user menu's own props, which the sidebar and the fly-outs never write. */
const MENU_ONLY = ["version", "profileHref", "resetPasswordHref", "signOutAction", "signOutAttrs", "signOutAttrs.data-on:submit", "theme"];
/** The sidebar's own props. */
const SIDEBAR_ONLY = ["logoHref", "navOpen", "navScroll", "brand", "brand.name", "brand.logoUrl", "brand.logoSvg", "brand.logoHeight"];
/** The user's props, which the sidebar footer and the user menu write. */
const USER = ["user", "user.name", "user.email", "user.initials"];
/** The navigation's, of which a part may read only the sections (the fly-outs) or leave a field absent from a section. */
const NAV = ["nav", "nav[].label", "nav[].key", "nav[].icon", "nav[].items", "nav[].items[].label", "nav[].items[].href", "nav[].items[].icon", "nav[].items[].current"];

export const renderers: Readonly<Record<string, Renderer>> = {
  // a URL logo wins over the SVG, which is then never read (Go's `LogoURL != "" || LogoSVG != ""` stops at the first)
  "app-sidebar": (f) => AppSidebar(f.unread(...MENU_ONLY, "brand.logoSvg").props<AppShellProps>()),
  // only the sections' items are drawn; the top-level pages are the sidebar's
  "nav-flyouts": (f) => NavFlyouts(f.unread(...MENU_ONLY, ...SIDEBAR_ONLY, ...USER, ...NAV).props<AppShellProps>()),
  "user-menu": (f) => UserMenu(f.unread(...SIDEBAR_ONLY, ...NAV).props<AppShellProps>()),
  "app-shell": (f) => AppShell(f.props<AppShellProps>(), ...f.children()),
};
