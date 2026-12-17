package io.logres.seroni.ui.kit;

import java.util.ArrayList;
import java.util.List;
import org.jspecify.annotations.Nullable;

/**
 * The sidebar's navigation (app-shell.md, Navigation): pages, and sections that hold pages. A group
 * without a label is pages at the top level; a group with one is a section. The sections are an
 * accordion: one is open at a time, and the one that holds the current page is open when the page
 * loads. Everything a page shows on load is in its HTML, so nothing moves when Datastar starts.
 */
public final class Nav {

  private Nav() {}

  /** The cookie a section's button writes: the key of the section left open, or {@link #NONE}. */
  public static final String COOKIE = "fc_nav";

  /** {@link #COOKIE}'s value for "every section closed"; a section's key is never this. */
  public static final String NONE = "-";

  /** The Datastar signal holding the key of the open section ("" for none), on {@code <nav>}. */
  public static final String OPEN_SIGNAL = "navOpen";

  /** The cookie holding the navigation's scroll offset in CSS pixels. */
  public static final String SCROLL_COOKIE = "fc_nav_scroll";

  /** The largest offset the server renders from the cookie. */
  public static final int SCROLL_MAX = 100000;

  private static final String SCROLL_VAR = "--fc-nav-scroll";

  private static final String DEFAULT_ICON = "folder";

  private static final String COOKIE_TAIL = ";path=/;max-age=31536000;samesite=lax";

  /**
   * Runs when the navigation is set up: makes the rendered offset the element's real scroll offset,
   * then brings the current page's entry into view.
   */
  public static final String SCROLL_INIT =
      "const o = parseInt(el.style.getPropertyValue('"
          + SCROLL_VAR
          + "')) || 0; "
          + "el.style.removeProperty('"
          + SCROLL_VAR
          + "'); "
          + "el.scrollTop = o; "
          + "const c = el.querySelector('[aria-current=\"page\"]'); "
          + "const r = c && c.getClientRects().length ? c.getBoundingClientRect() : null; "
          + "const n = el.getBoundingClientRect(); "
          + "r && r.top < n.top && (el.scrollTop -= n.top - r.top + 8); "
          + "r && r.bottom > n.bottom && (el.scrollTop += r.bottom - n.bottom + 8); "
          + "true";

  /** Stores the navigation's scroll offset in {@link #SCROLL_COOKIE}: on a click and after a scroll. */
  public static final String SCROLL_SAVE =
      "document.cookie = '" + SCROLL_COOKIE + "=' + Math.round(el.scrollTop) + '" + COOKIE_TAIL + "'";

  /** Places a section's fly-out beside the button that opens it, before it is shown. */
  public static final String FLYOUT_BEFORE_TOGGLE =
      "const b = document.querySelector('[popovertarget=\"' + el.id + '\"]'); "
          + "b && b.toggleAttribute('data-open', evt.newState === 'open'); "
          + "evt.newState === 'open' && !!b && (el.style.left = (b.getBoundingClientRect().right + 10) + 'px', el.style.top = (b.getBoundingClientRect().top - 7) + 'px'); "
          + "true";

  /** Keeps an open fly-out 8px inside the window's bottom edge. */
  public static final String FLYOUT_TOGGLE =
      "evt.newState === 'open' && (el.style.top = Math.max(8, Math.min(parseFloat(el.style.top) || 8, document.documentElement.clientHeight - el.offsetHeight - 8)) + 'px'); true";

  /**
   * The groups that are sections (they have a label).
   *
   * @param groups the navigation
   * @return the sections, in order
   */
  public static List<Props.NavGroup> sections(@Nullable List<Props.NavGroup> groups) {
    List<Props.NavGroup> out = new ArrayList<>();
    if (groups != null) {
      for (Props.NavGroup g : groups) {
        if (isSection(g)) {
          out.add(g);
        }
      }
    }
    return out;
  }

  /**
   * Whether the group is a section.
   *
   * @param g the group
   * @return true when it has a label
   */
  public static boolean isSection(Props.NavGroup g) {
    String l = g.label();
    return l != null && !l.isEmpty();
  }

  /**
   * A section's key: its key, else its label, as a slug ("Identity &amp; Access" is
   * "identity-access"). Letters and digits are kept (ASCII, lower-cased), runs of anything else
   * become one inner dash.
   *
   * @param g the section
   * @return the key
   */
  public static String key(Props.NavGroup g) {
    String k = g.key() != null && !g.key().isEmpty() ? g.key() : g.label();
    if (k == null) {
      return "";
    }
    StringBuilder b = new StringBuilder();
    boolean dash = false;
    for (int i = 0; i < k.length(); ) {
      int r = k.codePointAt(i);
      i += Character.charCount(r);
      int lr = Character.toLowerCase(r);
      if ((lr >= 'a' && lr <= 'z') || (lr >= '0' && lr <= '9')) {
        if (dash && b.length() > 0) {
          b.append('-');
        }
        b.appendCodePoint(lr);
        dash = false;
      } else {
        dash = true;
      }
    }
    return b.toString();
  }

  /**
   * A section's icon, {@code folder} when it names none.
   *
   * @param g the section
   * @return the icon name
   */
  public static String icon(Props.NavGroup g) {
    String i = g.icon();
    return i == null || i.isEmpty() ? DEFAULT_ICON : i;
  }

  /**
   * The id of a section's pages in the full sidebar (its button's aria-controls).
   *
   * @param key the section's key
   * @return the id
   */
  public static String sectionId(String key) {
    return "fc-nav-sec-" + key;
  }

  /**
   * The id of a section's button in the full sidebar.
   *
   * @param key the section's key
   * @return the id
   */
  public static String buttonId(String key) {
    return "fc-nav-btn-" + key;
  }

  /**
   * The id of a section's fly-out on the collapsed sidebar.
   *
   * @param key the section's key
   * @return the id
   */
  public static String flyoutId(String key) {
    return "fc-nav-fly-" + key;
  }

  /**
   * Whether the group holds the page's own entry.
   *
   * @param g the group
   * @return true when one of its items is current
   */
  public static boolean hasCurrent(Props.NavGroup g) {
    if (g.items() != null) {
      for (Props.NavItem it : g.items()) {
        if (it.current()) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * The key of the section that is open when the page loads ("" for none): the one holding the
   * current page; else the stored choice ({@link #COOKIE}'s value: a section's key, or {@link
   * #NONE}); else the first section. A stored key that is no longer a section is ignored.
   *
   * @param groups the navigation
   * @param stored the cookie's value, may be null or empty
   * @return the key, or ""
   */
  public static String initialOpen(@Nullable List<Props.NavGroup> groups, @Nullable String stored) {
    List<Props.NavGroup> sections = sections(groups);
    for (Props.NavGroup g : sections) {
      if (hasCurrent(g)) {
        return key(g);
      }
    }
    if (NONE.equals(stored)) {
      return "";
    }
    if (stored != null && !stored.isEmpty()) {
      for (Props.NavGroup g : sections) {
        if (key(g).equals(stored)) {
          return stored;
        }
      }
    }
    return sections.isEmpty() ? "" : key(sections.get(0));
  }

  /**
   * The nav's data-signals value: the open section.
   *
   * @param groups the navigation
   * @param stored the cookie's value
   * @return the JSON object
   */
  public static String signalsJson(@Nullable List<Props.NavGroup> groups, @Nullable String stored) {
    return "{" + js(OPEN_SIGNAL) + ":" + js(initialOpen(groups, stored)) + "}";
  }

  /** A JSON/JavaScript string literal; a key is only letters, digits and dashes, so this is plain. */
  private static String js(String s) {
    StringBuilder b = new StringBuilder("\"");
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      switch (c) {
        case '"' -> b.append("\\\"");
        case '\\' -> b.append("\\\\");
        case '\n' -> b.append("\\n");
        case '\r' -> b.append("\\r");
        case '\t' -> b.append("\\t");
        case '<', '>', '&', ' ', ' ' -> b.append(String.format("\\u%04x", (int) c));
        default -> {
          if (c < 0x20) {
            b.append(String.format("\\u%04x", (int) c));
          } else {
            b.append(c);
          }
        }
      }
    }
    return b.append('"').toString();
  }

  /**
   * A section button's click: opens its section (closing the open one) or closes it, and stores
   * the choice.
   *
   * @param key the section's key
   * @return the expression
   */
  public static String toggleExpr(String key) {
    String k = js(key);
    return "$"
        + OPEN_SIGNAL
        + " = $"
        + OPEN_SIGNAL
        + " === "
        + k
        + " ? '' : "
        + k
        + "; document.cookie = '"
        + COOKIE
        + "=' + ($"
        + OPEN_SIGNAL
        + " || '"
        + NONE
        + "') + '"
        + COOKIE_TAIL
        + "'";
  }

  /**
   * The show condition of a section's pages.
   *
   * @param key the section's key
   * @return the expression
   */
  public static String openExpr(String key) {
    return "$" + OPEN_SIGNAL + " === " + js(key);
  }

  /**
   * A section button's aria-expanded binding.
   *
   * @param key the section's key
   * @return the expression
   */
  public static String expandedExpr(String key) {
    return "$" + OPEN_SIGNAL + " === " + js(key) + " ? 'true' : 'false'";
  }

  /**
   * The nav's style for a rendered scroll offset; null for none. Bounded to {@link #SCROLL_MAX}.
   *
   * @param offset the offset in CSS pixels
   * @return the style value, or null for an offset of 0 or less
   */
  public static @Nullable String scrollStyle(int offset) {
    if (offset <= 0) {
      return null;
    }
    return SCROLL_VAR + ": " + Math.min(offset, SCROLL_MAX) + "px";
  }

  /**
   * The fc_nav cookie's value from a request's cookies.
   *
   * @param value the raw cookie value, may be null
   * @return the value, "" without one
   */
  public static String openFromCookie(@Nullable String value) {
    return value == null ? "" : value;
  }

  /**
   * The fc_nav_scroll cookie's value as an offset: 0 unless an integer in 0..{@link #SCROLL_MAX}.
   *
   * @param value the raw cookie value, may be null
   * @return the offset
   */
  public static int scrollFromCookie(@Nullable String value) {
    if (value == null || value.isEmpty()) {
      return 0;
    }
    for (int i = 0; i < value.length(); i++) {
      char c = value.charAt(i);
      boolean sign = i == 0 && (c == '+' || c == '-') && value.length() > 1;
      if (!(c >= '0' && c <= '9') && !sign) {
        return 0;
      }
    }
    try {
      int n = Integer.parseInt(value);
      return n < 0 || n > SCROLL_MAX ? 0 : n;
    } catch (NumberFormatException e) {
      return 0;
    }
  }
}
