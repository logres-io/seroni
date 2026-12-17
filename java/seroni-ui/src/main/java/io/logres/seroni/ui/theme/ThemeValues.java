package io.logres.seroni.ui.theme;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.TreeMap;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;

/**
 * A client's override of token values (contract server-rendered-ui.md section 18 rules 9 to 11):
 * {@code root} holds the values set on {@code :root} (the light value of a mode token, the value of
 * any other), {@code dark} those set on {@code .dark} (mode tokens only). The component names are
 * the client-setting form's JSON names. A missing map is empty; the maps are kept sorted by name.
 *
 * @param root the values on {@code :root}
 * @param dark the values on {@code .dark}
 */
public record ThemeValues(Map<String, String> root, Map<String, String> dark) {

  /** No override. */
  public static final ThemeValues NONE = new ThemeValues(Map.of(), Map.of());

  /** The longest value a client's override may give a token. */
  public static final int MAX_VALUE_LENGTH = 200;

  /**
   * Copies the maps (a null map, as JSON without it, is empty; a null value is the empty value).
   *
   * @param root the values on {@code :root}
   * @param dark the values on {@code .dark}
   */
  public ThemeValues {
    root = copy(root);
    dark = copy(dark);
  }

  private static Map<String, String> copy(@Nullable Map<String, String> in) {
    TreeMap<String, String> out = new TreeMap<>();
    if (in != null) {
      for (Map.Entry<String, String> e : in.entrySet()) {
        out.put(e.getKey(), Objects.requireNonNullElse(e.getValue(), ""));
      }
    }
    return Collections.unmodifiableMap(out);
  }

  /**
   * Whether the override sets no token.
   *
   * @return true when both maps are empty
   */
  public boolean isEmpty() {
    return root.isEmpty() && dark.isEmpty();
  }

  /**
   * Empty when every name is a listed token and every value passes the strict grammar of its kind
   * (rule 11), with a mode token set in {@code root} also set in {@code dark} and no other token in
   * {@code dark}; otherwise what is wrong, naming the token but never repeating the value. One
   * problem refuses the whole override. It has the shape of a client setting's rule.
   *
   * @return the problem, or empty
   */
  public Optional<String> problem() {
    for (Map.Entry<String, String> e : root.entrySet()) {
      Optional<ThemeToken> t = ThemeTokens.lookup(e.getKey());
      if (t.isEmpty()) {
        return Optional.of("\"" + e.getKey() + "\" is not a design token");
      }
      Optional<String> p = checkValue(e.getKey(), e.getValue());
      if (p.isPresent()) {
        return p;
      }
      if (t.get().kind().mode() && !dark.containsKey(e.getKey())) {
        return Optional.of(e.getKey() + " is set for the light mode but not for the dark one");
      }
    }
    for (Map.Entry<String, String> e : dark.entrySet()) {
      Optional<ThemeToken> t = ThemeTokens.lookup(e.getKey());
      if (t.isEmpty()) {
        return Optional.of("\"" + e.getKey() + "\" is not a design token");
      }
      if (!t.get().kind().mode()) {
        return Optional.of(e.getKey() + " does not change with the mode: set it in root only");
      }
      Optional<String> p = checkValue(e.getKey(), e.getValue());
      if (p.isPresent()) {
        return p;
      }
    }
    return Optional.empty();
  }

  /**
   * The override's stylesheet: {@code :root{...}} with the root values and {@code .dark{...}} with
   * the dark ones, each declaration {@code name:value}, sorted by name and joined by {@code ;}, each
   * rule on its own line and left out when empty.
   *
   * @return the stylesheet; empty for an empty override
   * @throws IllegalStateException for an override whose {@link #problem()} is not empty, so an
   *     unchecked value never becomes CSS
   */
  public String css() {
    Optional<String> p = problem();
    if (p.isPresent()) {
      throw new IllegalStateException("theme: CSS of an override that is refused: " + p.get());
    }
    StringBuilder b = new StringBuilder();
    rule(b, ":root", root);
    rule(b, ".dark", dark);
    return b.toString();
  }

  private static void rule(StringBuilder b, String selector, Map<String, String> values) {
    if (values.isEmpty()) {
      return;
    }
    b.append(selector).append('{');
    boolean first = true;
    for (Map.Entry<String, String> e : values.entrySet()) {
      if (!first) {
        b.append(';');
      }
      first = false;
      b.append(e.getKey()).append(':').append(e.getValue());
    }
    b.append("}\n");
  }

  /**
   * Checks one value against the strict grammar of the named token's kind (rule 11).
   *
   * @param name the token's name, with its {@code --}
   * @param value the value
   * @return empty when it passes, otherwise what is wrong (naming the token, not repeating the value)
   */
  public static Optional<String> checkValue(String name, String value) {
    Optional<ThemeToken> t = ThemeTokens.lookup(name);
    if (t.isEmpty()) {
      return Optional.of("\"" + name + "\" is not a design token");
    }
    if (value.isEmpty() || value.length() > MAX_VALUE_LENGTH) {
      return Optional.of("the value of " + name + " must have 1 to " + MAX_VALUE_LENGTH + " characters");
    }
    for (int i = 0; i < value.length(); i++) {
      char c = value.charAt(i);
      if (c < 0x20 || c > 0x7e) {
        return Optional.of("the value of " + name + " may only have printable ASCII characters");
      }
    }
    ThemeToken.Kind kind = t.get().kind();
    boolean good =
        switch (kind) {
          case COLOR -> isColor(value);
          case BACKGROUND -> isColor(value) || isGradient(value);
          case SHADOW -> isShadow(value);
          case LENGTH -> isLength(value);
          case NUMBER -> isNumber(value);
          case FONT -> isFont(value);
        };
    if (!good) {
      return Optional.of(
          "the value of " + name + " is not a " + kind.name().toLowerCase(java.util.Locale.ROOT) + " the kit accepts");
    }
    return Optional.empty();
  }

  private static final Pattern HEX = Pattern.compile("#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})");
  private static final Pattern COLOR_FUNC = Pattern.compile("(rgb|rgba|hsl|hsla|oklch|oklab|lab|lch)\\(([^()]*)\\)");
  private static final Pattern COMPONENT = Pattern.compile("none|[+-]?([0-9]+(\\.[0-9]+)?|\\.[0-9]+)(%|deg|rad|grad|turn)?");
  private static final Pattern LENGTH = Pattern.compile("0|([0-9]+(\\.[0-9]+)?|\\.[0-9]+)(px|rem|em)");
  private static final Pattern SIGNED_LENGTH = Pattern.compile("0|-?([0-9]+(\\.[0-9]+)?|\\.[0-9]+)(px|rem|em)");
  private static final Pattern NUMBER = Pattern.compile("[0-9]+(\\.[0-9]+)?|\\.[0-9]+");
  private static final Pattern ANGLE = Pattern.compile("[+-]?([0-9]+(\\.[0-9]+)?|\\.[0-9]+)deg");
  private static final Pattern SIDE = Pattern.compile("to (left|right|top|bottom)( (left|right|top|bottom))?");
  private static final Pattern PERCENT = Pattern.compile("([0-9]+(\\.[0-9]+)?|\\.[0-9]+)%");
  private static final Pattern QUOTED_FAMILY = Pattern.compile("\"[A-Za-z0-9 _-]{1,64}\"");
  private static final Pattern WORDS_FAMILY = Pattern.compile("[A-Za-z][A-Za-z0-9-]*( [A-Za-z][A-Za-z0-9-]*){0,3}");
  private static final Pattern GRADIENT = Pattern.compile("linear-gradient\\((.*)\\)");

  static boolean isColor(String v) {
    if (v.equals("transparent") || HEX.matcher(v).matches()) {
      return true;
    }
    var m = COLOR_FUNC.matcher(v);
    if (!m.matches()) {
      return false;
    }
    String inner = Objects.requireNonNull(m.group(2));
    List<String> parts;
    int slash = inner.indexOf('/');
    if (slash >= 0) {
      parts = fields(inner.substring(0, slash));
      if (parts.size() != 3) {
        return false;
      }
      List<String> alpha = fields(inner.substring(slash + 1));
      if (alpha.size() != 1) {
        return false;
      }
      parts.addAll(alpha);
    } else {
      parts = fields(inner);
      if (parts.size() != 3 && parts.size() != 4) {
        return false;
      }
    }
    for (String p : parts) {
      if (!COMPONENT.matcher(p).matches()) {
        return false;
      }
    }
    return true;
  }

  /** A colour function's arguments, split on spaces and commas (empty pieces dropped). */
  private static List<String> fields(String s) {
    List<String> out = new ArrayList<>();
    int start = -1;
    for (int i = 0; i <= s.length(); i++) {
      boolean sep = i == s.length() || s.charAt(i) == ' ' || s.charAt(i) == ',';
      if (sep) {
        if (start >= 0) {
          out.add(s.substring(start, i));
          start = -1;
        }
      } else if (start < 0) {
        start = i;
      }
    }
    return out;
  }

  /** Splits on sep outside parentheses, keeping empty pieces; null when the parentheses do not balance. */
  static @Nullable List<String> splitTop(String s, char sep) {
    List<String> out = new ArrayList<>();
    int depth = 0;
    int start = 0;
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      if (c == '(') {
        depth++;
      } else if (c == ')') {
        depth--;
        if (depth < 0) {
          return null;
        }
      } else if (c == sep && depth == 0) {
        out.add(s.substring(start, i));
        start = i + 1;
      }
    }
    if (depth != 0) {
      return null;
    }
    out.add(s.substring(start));
    return out;
  }

  private static boolean isGradient(String v) {
    var m = GRADIENT.matcher(v);
    if (!m.matches()) {
      return false;
    }
    List<String> parts = splitTop(Objects.requireNonNull(m.group(1)), ',');
    if (parts == null || parts.size() < 3 || parts.size() > 6) {
      return false;
    }
    String dir = parts.get(0).strip();
    if (!ANGLE.matcher(dir).matches() && !SIDE.matcher(dir).matches()) {
      return false;
    }
    for (String raw : parts.subList(1, parts.size())) {
      String stop = raw.strip();
      if (isColor(stop)) {
        continue;
      }
      int i = stop.lastIndexOf(' ');
      if (i < 0 || !PERCENT.matcher(stop.substring(i + 1)).matches() || !isColor(stop.substring(0, i))) {
        return false;
      }
    }
    return true;
  }

  private static boolean isShadow(String v) {
    if (v.equals("none")) {
      return true;
    }
    List<String> shadows = splitTop(v, ',');
    if (shadows == null || shadows.size() > 4) {
      return false;
    }
    for (String sh : shadows) {
      List<String> words = splitTop(sh.strip(), ' ');
      if (words == null || words.isEmpty()) {
        return false;
      }
      if (words.get(0).equals("inset")) {
        words = words.subList(1, words.size());
      }
      // The colour is last; it may have spaces inside its parentheses, which splitTop kept together.
      if (words.size() < 3 || words.size() > 5 || !isColor(words.get(words.size() - 1))) {
        return false;
      }
      for (String w : words.subList(0, words.size() - 1)) {
        if (!SIGNED_LENGTH.matcher(w).matches()) {
          return false;
        }
      }
    }
    return true;
  }

  private static boolean isLength(String v) {
    if (!LENGTH.matcher(v).matches()) {
      return false;
    }
    return Double.parseDouble(v.replaceAll("[pxrem]+$", "")) < 10000;
  }

  private static boolean isNumber(String v) {
    return NUMBER.matcher(v).matches() && Double.parseDouble(v) < 100;
  }

  private static boolean isFont(String v) {
    String[] families = v.split(",", -1);
    if (families.length > 8) {
      return false;
    }
    for (int i = 0; i < families.length; i++) {
      String f = families[i];
      if (i > 0 && f.startsWith(" ")) {
        f = f.substring(1);
      }
      if (!QUOTED_FAMILY.matcher(f).matches() && !WORDS_FAMILY.matcher(f).matches()) {
        return false;
      }
    }
    return true;
  }
}
