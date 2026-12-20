import { htmlSafeJson, id, refuse, type Attrs } from "@seroni/views";
import { COOKIE_TAIL, cookieValue } from "./theme.ts";

/** One page of the sidebar: a row with its icon and label (app-shell.md, Navigation). */
export interface NavItem {
  readonly label: string;
  /** The page's URL (checked when written). */
  readonly href: string;
  readonly icon: string;
  /** Marks the page's own entry (`aria-current="page"`). */
  readonly current?: boolean;
}

/**
 * A run of the sidebar's entries (app-shell.md, Navigation). Without a `label` its items are pages at the top level;
 * with one it is a section that opens and closes its pages, one open at a time.
 */
export interface NavGroup {
  readonly label?: string;
  /** Names a section in its element ids, the `navOpen` signal and the `fc_nav` cookie; empty is a slug of the label. */
  readonly key?: string;
  /** A section's icon; empty is `folder`. */
  readonly icon?: string;
  readonly items?: readonly NavItem[];
}

/** The cookie a section's button writes: the key of the section left open, or {@link NAV_NONE}. */
export const NAV_COOKIE = "fc_nav";

/** {@link NAV_COOKIE}'s value for "every section closed". */
export const NAV_NONE = "-";

/** The Datastar signal holding the key of the open section (`""` for none), on `<nav>`. */
export const NAV_OPEN_SIGNAL = "navOpen";

/** The cookie holding the navigation's scroll offset in CSS pixels. */
export const NAV_SCROLL_COOKIE = "fc_nav_scroll";

/** The largest scroll offset the server renders. */
export const NAV_SCROLL_MAX = 100000;

const NAV_SCROLL_VAR = "--fc-nav-scroll";

/** The groups that are sections (they have a label). */
export function navSections(groups: readonly NavGroup[]): NavGroup[] {
  return groups.filter((g) => g.label !== undefined && g.label !== "");
}

/**
 * A section's key: its `key`, else its label, as a slug (`"Identity & Access"` is `"identity-access"`): ASCII letters
 * and digits lower-cased, every other run of characters one inner dash.
 */
export function navKey(g: NavGroup): string {
  const k = g.key === undefined || g.key === "" ? (g.label ?? "") : g.key;
  let out = "";
  let dash = false;
  for (const ch of k) {
    // Go lower-cases U+0130 to a plain "i"; JavaScript gives "i" and a combining dot
    const c = ch === "\u0130" ? "i" : ch.toLowerCase();
    if (c.length === 1 && ((c >= "a" && c <= "z") || (c >= "0" && c <= "9"))) {
      if (dash && out.length > 0) out += "-";
      out += c;
      dash = false;
    } else {
      dash = true;
    }
  }
  return out;
}

/** A section's icon, `folder` when it names none. */
export function navSectionIcon(g: NavGroup): string {
  return g.icon === undefined || g.icon === "" ? "folder" : g.icon;
}

/** The id of a section's pages in the full sidebar (its button's `aria-controls`). */
export function navSectionId(key: string): string {
  return id(`fc-nav-sec-${key}`);
}

/** The id of a section's button in the full sidebar (`aria-labelledby` of its pages). */
export function navSectionButtonId(key: string): string {
  return id(`fc-nav-btn-${key}`);
}

/** The id of a section's fly-out (a popover) on the collapsed sidebar. */
export function navFlyoutId(key: string): string {
  return id(`fc-nav-fly-${key}`);
}

/** Whether the group contains the page's own entry. */
export function navGroupHasCurrent(g: NavGroup): boolean {
  return (g.items ?? []).some((it) => it.current === true);
}

/**
 * The key of the section open when the page loads (`""` for none): the one holding the current page; else the stored
 * choice (a section's key, or {@link NAV_NONE}); else the first section. A stored key that is no section is ignored.
 */
export function navInitialOpen(groups: readonly NavGroup[], stored: string | undefined): string {
  const sections = navSections(groups);
  for (const g of sections) if (navGroupHasCurrent(g)) return navKey(g);
  if (stored === NAV_NONE) return "";
  if (stored !== undefined && stored !== "") {
    for (const g of sections) if (navKey(g) === stored) return stored;
  }
  return sections.length > 0 ? navKey(sections[0]!) : "";
}

/** The `<nav>`'s `data-signals` value: the open section, JSON as Go writes it. */
export function navSignalsJson(groups: readonly NavGroup[], stored: string | undefined): string {
  return htmlSafeJson({ [NAV_OPEN_SIGNAL]: navInitialOpen(groups, stored) });
}

/** A key as a JavaScript string literal: JSON as Go writes it, so no character can end the literal or the attribute. */
function jsString(s: string): string {
  return htmlSafeJson(s);
}

/** Opens a section, closing the one that was open, or closes it when it is the open one, and stores the choice. */
export function navToggleExpr(key: string): string {
  const k = jsString(key);
  return `$${NAV_OPEN_SIGNAL} = $${NAV_OPEN_SIGNAL} === ${k} ? '' : ${k}; document.cookie = '${NAV_COOKIE}=' + ($${NAV_OPEN_SIGNAL} || '${NAV_NONE}') + '${COOKIE_TAIL}'`;
}

/** The show condition of a section's pages. */
export function navOpenExpr(key: string): string {
  return `$${NAV_OPEN_SIGNAL} === ${jsString(key)}`;
}

/** A section button's `aria-expanded`. */
export function navExpandedExpr(key: string): string {
  return `$${NAV_OPEN_SIGNAL} === ${jsString(key)} ? 'true' : 'false'`;
}

/** Runs when the navigation (`el`) is set up: makes the rendered offset the real scroll offset, then brings the current page into view. */
export const NAV_SCROLL_INIT_EXPR =
  `const o = parseInt(el.style.getPropertyValue('${NAV_SCROLL_VAR}')) || 0; ` +
  `el.style.removeProperty('${NAV_SCROLL_VAR}'); ` +
  "el.scrollTop = o; " +
  "const c = el.querySelector('[aria-current=\"page\"]'); " +
  "const r = c && c.getClientRects().length ? c.getBoundingClientRect() : null; " +
  "const n = el.getBoundingClientRect(); " +
  "r && r.top < n.top && (el.scrollTop -= n.top - r.top + 8); " +
  "r && r.bottom > n.bottom && (el.scrollTop += r.bottom - n.bottom + 8); " +
  "true";

/** Stores the navigation's (`el`'s) scroll offset in the `fc_nav_scroll` cookie. */
export const NAV_SCROLL_SAVE_EXPR = `document.cookie = '${NAV_SCROLL_COOKIE}=' + Math.round(el.scrollTop) + '${COOKIE_TAIL}'`;

/** The `<nav>`'s style attribute for a rendered offset (none for 0; above {@link NAV_SCROLL_MAX} is the maximum); a non-integer is refused. */
export function navScrollStyle(offset: number): Attrs {
  if (!Number.isInteger(offset)) refuse(`kit: invalid navigation scroll offset ${offset} (want an integer)`);
  if (offset <= 0) return {};
  return { style: `${NAV_SCROLL_VAR}: ${Math.min(offset, NAV_SCROLL_MAX)}px;` };
}

/** Places a section's fly-out (`el`) beside the button that opens it, before it is shown. */
export const FLYOUT_BEFORE_TOGGLE_EXPR =
  "const b = document.querySelector('[popovertarget=\"' + el.id + '\"]'); " +
  "b && b.toggleAttribute('data-open', evt.newState === 'open'); " +
  "evt.newState === 'open' && !!b && (el.style.left = (b.getBoundingClientRect().right + 10) + 'px', el.style.top = (b.getBoundingClientRect().top - 7) + 'px'); " +
  "true";

/** Keeps an open fly-out 8px inside the window's bottom edge. */
export const FLYOUT_TOGGLE_EXPR =
  "evt.newState === 'open' && (el.style.top = Math.max(8, Math.min(parseFloat(el.style.top) || 8, document.documentElement.clientHeight - el.offsetHeight - 8)) + 'px'); true";

/** The section the person last left open: the `fc_nav` cookie's value, `""` without one (`AppShellProps.navOpen`). */
export function navOpenFromRequest(req: Request): string {
  return cookieValue(req, NAV_COOKIE);
}

/** The navigation's scroll offset from the `fc_nav_scroll` cookie: 0 without one or when it is no integer in range (`AppShellProps.navScroll`). */
export function navScrollFromRequest(req: Request): number {
  const v = cookieValue(req, NAV_SCROLL_COOKIE);
  if (!/^[+-]?[0-9]+$/.test(v)) return 0;
  const n = Number(v);
  return n < 0 || n > NAV_SCROLL_MAX ? 0 : n;
}
