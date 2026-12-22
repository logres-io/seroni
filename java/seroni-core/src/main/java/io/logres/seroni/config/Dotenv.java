package io.logres.seroni.config;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;

/**
 * The {@code .env} format (env-files contract, section 4): a strict subset of what dotenv tools
 * accept, the same in every language. The vector {@code conformance/config/dotenv.json} is run by
 * {@code DotenvVectorTest}.
 */
final class Dotenv {

  /** The kinds of a failing line, as the vector names them. */
  static final String BAD_NAME = "bad-name";

  static final String NO_EQUALS = "no-equals";
  static final String UNQUOTED_COMMENT = "unquoted-comment";
  static final String UNCLOSED_QUOTE = "unclosed-quote";
  static final String BAD_ESCAPE = "bad-escape";
  static final String AFTER_QUOTE = "after-quote";
  static final String DUPLICATE = "duplicate";

  private static final Pattern NAME = Pattern.compile("[A-Z_][A-Z0-9_]*");
  private static final String BLANKS = " \t";

  private Dotenv() {}

  /** One {@code NAME=value} line of a file. */
  record Entry(String name, String value, int line) {}

  /**
   * One line that does not follow the format. The value is never kept.
   *
   * @param line the line number, from 1
   * @param kind one of the kinds above
   * @param name the line's name when it has one, else empty
   * @param first for a duplicate, the line of the first {@code NAME=value}
   */
  record Failure(int line, String kind, String name, int first) {}

  /** The entries of a file in file order, and every failing line. */
  record Result(List<Entry> entries, List<Failure> failures) {}

  /** Reads the text of a file. */
  static Result parse(String text) {
    if (text.startsWith("﻿")) {
      text = text.substring(1);
    }
    List<Entry> entries = new ArrayList<>();
    List<Failure> failures = new ArrayList<>();
    Map<String, Integer> firstLine = new HashMap<>();
    String[] lines = text.split("\n", -1);
    for (int i = 0; i < lines.length; i++) {
      int no = i + 1;
      String line = lines[i];
      if (line.endsWith("\r")) {
        line = line.substring(0, line.length() - 1);
      }
      Line parsed = parseLine(line);
      if (parsed.failureKind != null) {
        failures.add(new Failure(no, parsed.failureKind, parsed.name, 0));
      } else if (parsed.entry) {
        Integer first = firstLine.get(parsed.name);
        if (first != null) {
          failures.add(new Failure(no, DUPLICATE, parsed.name, first));
          continue;
        }
        firstLine.put(parsed.name, no);
        entries.add(new Entry(parsed.name, parsed.value, no));
      }
    }
    return new Result(List.copyOf(entries), List.copyOf(failures));
  }

  /** One line read: an entry, a failure, or neither (blank or comment). */
  private record Line(boolean entry, String name, String value, @Nullable String failureKind) {}

  private static final Line NOTHING = new Line(false, "", "", null);

  private static Line parseLine(String line) {
    String s = trimLeft(line);
    if (s.isEmpty() || s.charAt(0) == '#') {
      return NOTHING;
    }
    if (s.startsWith("export")) {
      String rest = s.substring("export".length());
      if (!rest.isEmpty() && BLANKS.indexOf(rest.charAt(0)) >= 0) {
        s = trimLeft(rest);
      }
    }
    int eq = s.indexOf('=');
    if (eq < 0) {
      return new Line(false, "", "", NO_EQUALS);
    }
    String name = trimRight(s.substring(0, eq));
    if (!NAME.matcher(name).matches()) {
      return new Line(false, name, "", BAD_NAME);
    }
    String rest = trimLeft(s.substring(eq + 1));
    String[] value = new String[1];
    String kind = value(rest, value);
    if (kind != null) {
      return new Line(false, name, "", kind);
    }
    return new Line(true, name, value[0], null);
  }

  /** Reads what follows {@code NAME=}: the value into {@code out}, or the kind of the failure. */
  private static @Nullable String value(String rest, String[] out) {
    if (rest.startsWith("'")) {
      int end = rest.indexOf('\'', 1);
      if (end < 0) {
        return UNCLOSED_QUOTE;
      }
      out[0] = rest.substring(1, end);
      return afterQuote(rest.substring(end + 1));
    }
    if (rest.startsWith("\"")) {
      return doubleQuoted(rest.substring(1), out);
    }
    rest = trimRight(rest);
    if (rest.startsWith("#") || rest.contains(" #") || rest.contains("\t#")) {
      return UNQUOTED_COMMENT;
    }
    out[0] = rest;
    return null;
  }

  /** Reads the text after an opening double quote: {@code \\}, {@code \"} and {@code \n} are escapes. */
  private static @Nullable String doubleQuoted(String rest, String[] out) {
    StringBuilder sb = new StringBuilder();
    for (int i = 0; i < rest.length(); i++) {
      char c = rest.charAt(i);
      if (c == '"') {
        out[0] = sb.toString();
        return afterQuote(rest.substring(i + 1));
      }
      if (c == '\\') {
        if (i + 1 == rest.length()) {
          return UNCLOSED_QUOTE;
        }
        i++;
        switch (rest.charAt(i)) {
          case '\\', '"' -> sb.append(rest.charAt(i));
          case 'n' -> sb.append('\n');
          default -> {
            return BAD_ESCAPE;
          }
        }
      } else {
        sb.append(c);
      }
    }
    return UNCLOSED_QUOTE;
  }

  /** Checks what follows a closing quote: blanks, or blanks and then a comment. */
  private static @Nullable String afterQuote(String rest) {
    String t = trimLeft(rest);
    if (t.isEmpty() || (t.startsWith("#") && t.length() < rest.length())) {
      return null;
    }
    return AFTER_QUOTE;
  }

  private static String trimLeft(String s) {
    int i = 0;
    while (i < s.length() && BLANKS.indexOf(s.charAt(i)) >= 0) {
      i++;
    }
    return s.substring(i);
  }

  private static String trimRight(String s) {
    int i = s.length();
    while (i > 0 && BLANKS.indexOf(s.charAt(i - 1)) >= 0) {
      i--;
    }
    return s.substring(0, i);
  }
}
