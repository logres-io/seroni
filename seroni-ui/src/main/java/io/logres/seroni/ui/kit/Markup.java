package io.logres.seroni.ui.kit;

import gg.jte.Content;
import java.util.Map;
import java.util.Objects;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;

/**
 * Helpers the kit's templates use, and that application code writing its own markup around the kit
 * may use too: class joining, the validators for values that end up inside Datastar expressions,
 * and the one place attributes from a map are written.
 *
 * <p>Two rules run through the module. Every dynamic <em>text</em> or <em>attribute value</em> is
 * HTML-escaped (JTE's HTML mode, or {@link #attrs(Map)}). A value that ends up inside a Datastar
 * <em>expression</em> (an element id, a signal name, a path) is code, so it is validated against a
 * strict pattern and refused with {@link IllegalArgumentException} otherwise: it must never carry
 * user data.
 */
public final class Markup {

  private Markup() {}

  /** The sprite the specs and fixtures use; a page overrides it with {@link Kit#withSpriteUrl}. */
  public static final String DEFAULT_SPRITE_URL = "/icons/lucide-sprite.svg";

  private static final Pattern ID = Pattern.compile("[A-Za-z][A-Za-z0-9_-]*");
  private static final Pattern SIGNAL = Pattern.compile("[A-Za-z][A-Za-z0-9]*");
  private static final Pattern PATH = Pattern.compile("/[A-Za-z0-9/_-]*");
  private static final Pattern ATTR_NAME = Pattern.compile("[A-Za-z_][A-Za-z0-9_.:-]*");
  private static final Pattern KEBAB = Pattern.compile("([a-z0-9])([A-Z])");

  /** The class of the dialog close buttons: closes the dialog containing the element. */
  public static final String CLOSE_DIALOG = "el.closest('dialog').close()";

  /** Closes a full-viewport dialog when its mask is clicked. */
  public static final String LIGHT_DISMISS = "evt.target === el && el.close()";

  /**
   * The submit handler of a form that posts through Datastar: the form's own fields go to its own
   * action, network retries are off (a POST that reached the server must not be sent twice).
   */
  public static final String SUBMIT_FORM = "@post(el.action, {contentType: 'form', retryMaxCount: 0})";

  /** Submits a confirm dialog's form and closes the dialog. */
  public static final String SUBMIT_CONFIRM = SUBMIT_FORM + "; el.closest('dialog').close()";

  /**
   * Positions a popover 6px under its trigger (the element right before it), right-aligned
   * (table-toolbar.md).
   */
  public static final String POPOVER_ANCHOR =
      "evt.newState === 'open' && (el.style.top = (el.previousElementSibling.getBoundingClientRect().bottom + 6) + 'px'); evt.newState === 'open' && (el.style.left = Math.max(16, el.previousElementSibling.getBoundingClientRect().right - el.offsetWidth) + 'px')";

  /**
   * table-toolbar.md's live Clear All handler: empties the search box and the filter fields,
   * focuses the search box and submits the form.
   */
  public static final String CLEAR_FILTERS =
      "const f = el.closest('form'); f.querySelectorAll('.fc-toolbar-search [name], .fc-filter-popover [name]').forEach(c => c.type === 'checkbox' || c.type === 'radio' ? c.checked = false : c.value = ''); f.querySelectorAll('.fc-filter-popover details[data-placeholder]').forEach(d => d.querySelector('.fc-multiselect-summary').textContent = d.dataset.placeholder); f.querySelector('.fc-toolbar-search input')?.focus(); f.requestSubmit()";

  /** Closes the popover menu containing the element (row-action menu items). */
  public static final String CLOSE_MENU = "el.closest('[popover]').hidePopover()";

  /** The expression a filter select uses to submit its form. */
  public static final String SUBMIT_ON_CHANGE = "el.form.requestSubmit()";

  /**
   * Joins class lists, skipping empty parts. Classes are concatenated, never merged.
   *
   * @param parts class lists, some possibly null or blank
   * @return the joined classes
   */
  public static String cx(@Nullable String... parts) {
    StringBuilder out = new StringBuilder();
    for (String p : parts) {
      if (p == null) {
        continue;
      }
      String t = p.strip();
      if (!t.isEmpty()) {
        if (!out.isEmpty()) {
          out.append(' ');
        }
        out.append(t);
      }
    }
    return out.toString();
  }

  /**
   * An empty or null string as null, so an attribute written from it is omitted.
   *
   * @param s the value
   * @return null when empty
   */
  public static @Nullable String nz(@Nullable String s) {
    return s == null || s.isEmpty() ? null : s;
  }

  /**
   * The value, or the default when it is null or empty.
   *
   * @param v the value
   * @param def the default
   * @return one of them
   */
  public static String or(@Nullable String v, String def) {
    return v == null || v.isEmpty() ? def : v;
  }

  /**
   * A positive number as an attribute value, anything else as null (omitted).
   *
   * @param n the number
   * @return the number or null
   */
  public static @Nullable Integer pos(int n) {
    return n > 0 ? n : null;
  }

  /**
   * Validates an element id that an expression or an aria reference will contain.
   *
   * @param id the id
   * @return the id
   * @throws IllegalArgumentException unless it matches {@code [A-Za-z][A-Za-z0-9_-]*}
   */
  public static String id(@Nullable String id) {
    if (id == null || !ID.matcher(id).matches()) {
      throw new IllegalArgumentException("invalid element id (want [A-Za-z][A-Za-z0-9_-]*)");
    }
    return id;
  }

  /**
   * Whether the id may be used as an element id or inside an expression.
   *
   * @param id the id
   * @return true when {@link #id(String)} accepts it
   */
  public static boolean validId(@Nullable String id) {
    return id != null && ID.matcher(id).matches();
  }

  /**
   * Validates a camelCase Datastar signal name.
   *
   * @param name the name
   * @return the name
   * @throws IllegalArgumentException unless it matches {@code [A-Za-z][A-Za-z0-9]*}
   */
  public static String signal(@Nullable String name) {
    if (name == null || !SIGNAL.matcher(name).matches()) {
      throw new IllegalArgumentException("invalid signal name (want camelCase [A-Za-z][A-Za-z0-9]*)");
    }
    return name;
  }

  /**
   * The kebab-case form of a signal name, for attribute keys ({@code data-bind:} + {@code
   * signalAttr("qPools")} is {@code data-bind:q-pools}): HTML lower-cases attribute names, Datastar
   * maps kebab-case back to camelCase.
   *
   * @param name the signal name
   * @return the attribute form
   */
  public static String signalAttr(String name) {
    return KEBAB.matcher(signal(name)).replaceAll("$1-$2").toLowerCase(java.util.Locale.ROOT);
  }

  /**
   * Validates a local path that an expression will contain.
   *
   * @param p the path
   * @return the path
   * @throws IllegalArgumentException unless it matches {@code /[A-Za-z0-9/_-]*} and does not start
   *     with {@code //} (which a browser reads as another host)
   */
  public static String path(@Nullable String p) {
    if (p == null || !PATH.matcher(p).matches() || p.startsWith("//")) {
      throw new IllegalArgumentException("invalid path (want /[A-Za-z0-9/_-]*, not starting with //)");
    }
    return p;
  }

  /**
   * Whether a string is a local path in the sense of contract server-rendered-ui.md section 8 rule
   * 3, for a redirect or a {@code returnTo}: it starts with a single {@code /}, does not start with
   * {@code //} or {@code /\}, and has no control character or backslash. A query and a fragment
   * are allowed.
   *
   * @param p the candidate
   * @return true for a local path
   */
  public static boolean isLocalPath(@Nullable String p) {
    if (p == null || !p.startsWith("/") || p.startsWith("//")) {
      return false;
    }
    for (int i = 0; i < p.length(); i++) {
      char c = p.charAt(i);
      if (c < 0x20 || c == 0x7f || c == '\\') {
        return false;
      }
    }
    return true;
  }

  /**
   * Requires a local path ({@link #isLocalPath}).
   *
   * @param p the path
   * @return the path
   * @throws IllegalArgumentException when it is not local
   */
  public static String localPath(@Nullable String p) {
    if (!isLocalPath(p)) {
      throw new IllegalArgumentException("not a local path (want one leading /, no //, no control character or backslash)");
    }
    return java.util.Objects.requireNonNull(p);
  }

  /**
   * The expression that opens the {@code <dialog>} with this id (Datastar handlers, not
   * {@code commandfor}, for browser support).
   *
   * @param id the dialog id
   * @return the expression
   */
  public static String showModal(String id) {
    return "document.getElementById('" + id(id) + "').showModal()";
  }

  /**
   * The trigger expression for a confirm dialog shared by many records: the trigger's {@code
   * data-action} attribute (a plain attribute, so a URL never enters the expression) becomes the
   * form's action, then the dialog opens.
   *
   * @param id the dialog id
   * @return the expression
   */
  public static String openConfirm(String id) {
    return "const d = document.getElementById('"
        + id(id)
        + "'); d.querySelector('form').action = el.dataset.action; d.showModal()";
  }

  /**
   * The attributes a trigger needs to open dialog {@code id}: the click handler and {@code
   * aria-haspopup}.
   *
   * @param id the dialog id
   * @return attributes for {@code attrs}
   */
  public static Map<String, Object> openModal(String id) {
    return Map.of("data-on:click", showModal(id), "aria-haspopup", "dialog");
  }

  /**
   * The expression that opens the context menu with this id where the pointer is, kept 8px inside
   * the viewport, and focuses its first item (context-menu.md). An event from the keyboard has no
   * pointer position, so the menu goes under the element the event came from.
   *
   * @param menu the menu's id
   * @return the expression
   */
  public static String showContextMenu(String menu) {
    return "const m = document.getElementById('"
        + id(menu)
        + "'); const r = evt.target.getBoundingClientRect(); const x = evt.clientX || r.left; const y = evt.clientY || r.bottom; m.matches(':popover-open') || m.showPopover(); m.style.left = Math.max(8, Math.min(x, window.innerWidth - m.offsetWidth - 8)) + 'px'; m.style.top = Math.max(8, Math.min(y, window.innerHeight - m.offsetHeight - 8)) + 'px'; const f = m.querySelector('a, button'); f && f.focus()";
  }

  /**
   * The attribute that opens the context menu with this id on the element it is put on: for an
   * element that cannot be wrapped in a context region, such as a table row.
   *
   * @param menu the menu's id
   * @return the one attribute, for {@code attrs}
   */
  public static Map<String, Object> openContextMenu(String menu) {
    return Map.of("data-on:contextmenu__prevent", showContextMenu(menu));
  }

  /**
   * Writes attributes from a map: {@code true} as a bare attribute, {@code false} and null omitted,
   * anything else as an escaped quoted value. Names are checked: a name that is not a plain
   * attribute name, or that starts with {@code on} (an inline event handler, which the page's
   * policy forbids and which is script from a string), is refused.
   *
   * @param attrs the attributes, or null
   * @return text starting with a space for each attribute, empty when there are none
   * @throws IllegalArgumentException for a refused name
   */
  public static String attrs(@Nullable Map<String, Object> attrs) {
    if (attrs == null || attrs.isEmpty()) {
      return "";
    }
    StringBuilder out = new StringBuilder();
    for (Map.Entry<String, Object> e : attrs.entrySet()) {
      String name = e.getKey();
      if (!ATTR_NAME.matcher(name).matches() || name.regionMatches(true, 0, "on", 0, 2)) {
        throw new IllegalArgumentException("attribute name refused: " + escape(name));
      }
      Object v = e.getValue();
      if (v == null || Boolean.FALSE.equals(v)) {
        continue;
      }
      out.append(' ').append(name);
      if (!Boolean.TRUE.equals(v)) {
        String text = String.valueOf(v);
        if (URL_ATTRS.contains(name.toLowerCase(java.util.Locale.ROOT))) {
          text = Objects.requireNonNullElse(url(text), "");
        }
        out.append("=\"").append(escape(text)).append('"');
      }
    }
    return out.toString();
  }

  /** What a refused URL becomes. */
  public static final String BLOCKED_URL = "about:invalid#blocked";

  private static final java.util.Set<String> URL_ATTRS =
      java.util.Set.of("href", "action", "formaction", "src", "xlink:href");

  /**
   * A URL for an {@code href} or {@code action}: relative references and the schemes {@code http},
   * {@code https}, {@code mailto} and {@code tel} pass; anything else ({@code javascript:}, {@code
   * data:}, {@code vbscript:}, a scheme hidden by whitespace or control characters) becomes {@link
   * #BLOCKED_URL}. JTE already neutralises {@code javascript:}; this closes the rest.
   *
   * @param url the URL, or null
   * @return the URL, or null when absent or empty
   */
  public static @Nullable String url(@Nullable String url) {
    if (url == null || url.isEmpty()) {
      return null;
    }
    StringBuilder compact = new StringBuilder(url.length());
    for (int i = 0; i < url.length(); i++) {
      char c = url.charAt(i);
      if (c > 0x20 && c != 0x7f) {
        compact.append(c);
      }
    }
    String s = compact.toString();
    int end = s.length();
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      if (c == '/' || c == '?' || c == '#') {
        end = i;
        break;
      }
    }
    int colon = s.substring(0, end).indexOf(':');
    if (colon < 0) {
      return url;
    }
    String scheme = s.substring(0, colon).toLowerCase(java.util.Locale.ROOT);
    return switch (scheme) {
      case "http", "https", "mailto", "tel" -> url;
      default -> BLOCKED_URL;
    };
  }

  /**
   * HTML-escapes text for element content or a quoted attribute value.
   *
   * @param s the text
   * @return the escaped text
   */
  public static String escape(String s) {
    StringBuilder out = null;
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      String rep =
          switch (c) {
            case '&' -> "&amp;";
            case '<' -> "&lt;";
            case '>' -> "&gt;";
            case '"' -> "&quot;";
            case '\'' -> "&#39;";
            default -> null;
          };
      if (rep != null) {
        if (out == null) {
          out = new StringBuilder(s.length() + 16).append(s, 0, i);
        }
        out.append(rep);
      } else if (out != null) {
        out.append(c);
      }
    }
    return out == null ? s : out.toString();
  }

  /**
   * Markup the caller vouches for, as a slot. Never pass request data here.
   *
   * @param html trusted HTML
   * @return a content that writes it unchanged
   */
  public static Content raw(String html) {
    return output -> output.writeContent(html);
  }

  /**
   * Text as a slot, escaped.
   *
   * @param text the text
   * @return a content that writes it escaped
   */
  public static Content text(String text) {
    String escaped = escape(text);
    return output -> output.writeContent(escaped);
  }

  /**
   * Renders a content to a string (the HTML-escaping rules are the templates', not the sink's).
   *
   * @param content the content
   * @return the markup
   */
  public static String render(Content content) {
    gg.jte.output.StringOutput out = new gg.jte.output.StringOutput();
    // the HTML output a content block written in a template expects (it casts to it)
    content.writeTo(new gg.jte.html.OwaspHtmlTemplateOutput(out));
    return out.toString();
  }
}
