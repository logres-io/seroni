package io.logres.seroni.ui.theme;

import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

/**
 * The check of an application's theme file (contract server-rendered-ui.md section 18 rule 7): at
 * most a {@code :root} rule and a {@code .dark} rule, each once, holding only declarations of listed
 * tokens, each token once per rule; comments allowed, nothing else (no other selector, no at-rule,
 * no {@code !important}, no ordinary property); a non-mode token only in {@code :root}; a mode token
 * set in {@code :root} also set in {@code .dark}. A value is the application's own CSS ({@code
 * var()} and {@code color-mix()} included) but not empty, at most {@value #MAX_VALUE_LENGTH}
 * characters, without {@code <}, {@code \}, {@code @}, {@code !}, braces or a {@code ;} outside
 * parentheses and quotes, and with its parentheses and quotes balanced.
 */
public final class ThemeFile {

  /** The longest value an application's theme file may give a token. */
  public static final int MAX_VALUE_LENGTH = 1000;

  private final String s;
  private int i;
  private int line = 1;

  private ThemeFile(String s) {
    this.s = s;
  }

  /**
   * Checks a theme file.
   *
   * @param css the file's text
   * @throws IllegalArgumentException naming the line and the rule the file breaks
   */
  public static void check(String css) {
    new ThemeFile(css).run();
  }

  private void run() {
    Map<String, Set<String>> rules = new HashMap<>();
    while (true) {
      space();
      if (done()) {
        break;
      }
      int at = line;
      String selector = selector();
      if (rules.containsKey(selector)) {
        throw fail(at, selector + " appears twice; give each rule once");
      }
      rules.put(selector, declarations(selector));
    }
    Set<String> dark = rules.getOrDefault(".dark", Set.of());
    for (String name : rules.getOrDefault(":root", Set.of())) {
      Optional<ThemeToken> t = ThemeTokens.lookup(name);
      if (t.isPresent() && t.get().kind().mode() && !dark.contains(name)) {
        throw new IllegalArgumentException(
            "theme: " + name + " is set on :root but not on .dark: a light value without a dark one shows in dark mode too");
      }
    }
  }

  private static IllegalArgumentException fail(int line, String message) {
    return new IllegalArgumentException("theme: line " + line + ": " + message);
  }

  private boolean done() {
    return i >= s.length();
  }

  private void advance(int n) {
    for (int k = i; k < i + n; k++) {
      if (s.charAt(k) == '\n') {
        line++;
      }
    }
    i += n;
  }

  /** Skips white space and comments. */
  private void space() {
    while (!done()) {
      char c = s.charAt(i);
      if (c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f') {
        advance(1);
      } else if (s.startsWith("/*", i)) {
        int end = s.indexOf("*/", i + 2);
        if (end < 0) {
          throw fail(line, "a comment is not closed");
        }
        advance(end + 2 - i);
      } else {
        return;
      }
    }
  }

  /** Reads a rule's selector and its opening brace. */
  private String selector() {
    int start = i;
    int at = line;
    while (!done() && s.charAt(i) != '{') {
      char c = s.charAt(i);
      if (c == '@') {
        throw fail(line, "at-rules are not allowed in a theme");
      }
      if (c == '}' || c == ';') {
        throw fail(line, "expected :root { or .dark {");
      }
      advance(1);
    }
    if (done()) {
      throw fail(at, "expected :root { or .dark {");
    }
    String sel = s.substring(start, i).strip();
    advance(1);
    if (!sel.equals(":root") && !sel.equals(".dark")) {
      throw fail(at, "the selector \"" + sel + "\" is not allowed: a theme has only :root and .dark");
    }
    return sel;
  }

  /** Reads a rule's declarations up to its closing brace. */
  private Set<String> declarations(String selector) {
    Set<String> names = new HashSet<>();
    while (true) {
      space();
      if (done()) {
        throw fail(line, "the " + selector + " rule is not closed");
      }
      if (s.charAt(i) == '}') {
        advance(1);
        return names;
      }
      int at = line;
      String name = name();
      Optional<ThemeToken> t = ThemeTokens.lookup(name);
      if (t.isEmpty()) {
        throw fail(at, name + " is not a design token");
      }
      if (names.contains(name)) {
        throw fail(at, name + " is set twice in " + selector);
      }
      if (selector.equals(".dark") && !t.get().kind().mode()) {
        throw fail(at, name + " does not change with the mode: set it on :root only");
      }
      value(name);
      names.add(name);
    }
  }

  /** Reads a declaration's property name and its colon. */
  private String name() {
    int start = i;
    while (!done() && s.charAt(i) != ':' && s.charAt(i) != ';' && s.charAt(i) != '}') {
      advance(1);
    }
    String name = s.substring(start, i).strip();
    if (done() || s.charAt(i) != ':') {
      throw fail(line, "expected a declaration (--token: value)");
    }
    if (!name.startsWith("--")) {
      throw fail(line, "\"" + name + "\" is not a custom property: a theme sets design tokens only");
    }
    advance(1);
    return name;
  }

  /** Reads a declaration's value up to its {@code ;} or the rule's {@code }} (which it leaves). */
  private void value(String name) {
    int start = i;
    int at = line;
    int depth = 0;
    char quote = 0;
    while (true) {
      if (done()) {
        throw fail(at, "the value of " + name + " is not closed");
      }
      char c = s.charAt(i);
      if (c == '<' || c == '\\' || c == '@' || c == '!' || c == '{') {
        throw fail(line, "the value of " + name + " has '" + c + "', which a theme value may not have");
      } else if (quote != 0) {
        if (c == quote) {
          quote = 0;
        } else if (c == '\n') {
          throw fail(at, "a quote in the value of " + name + " is not closed");
        }
      } else if (c == '"' || c == '\'') {
        quote = c;
      } else if (c == '(') {
        depth++;
      } else if (c == ')') {
        depth--;
        if (depth < 0) {
          throw fail(line, "the parentheses of " + name + " do not balance");
        }
      } else if (c == '}' && depth > 0) {
        throw fail(line, "the parentheses of " + name + " do not balance");
      } else if ((c == ';' || c == '}') && depth == 0) {
        String v = s.substring(start, i).strip();
        if (v.isEmpty() || v.length() > MAX_VALUE_LENGTH) {
          throw fail(at, "the value of " + name + " must have 1 to " + MAX_VALUE_LENGTH + " characters");
        }
        if (v.contains("/*")) {
          throw fail(at, "a comment inside the value of " + name);
        }
        if (c == ';') {
          advance(1);
        }
        return;
      }
      advance(1);
    }
  }
}
