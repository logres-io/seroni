package io.logres.seroni.modules;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * Which tables SQL names, and which a migration creates (contract section 4). Not a parser of SQL:
 * it follows the words that introduce a table. {@code conformance/modules/sql.json} has a case for
 * each rule.
 */
final class SqlTables {

  private SqlTables() {}

  /** One mention of a table; {@code line} counts from 1. */
  record Use(String table, boolean write, int line) {}

  /** A word in lower case, a quoted identifier as written, or one character. */
  private record Token(String text, boolean word, int line) {}

  /** The words that close a FROM list, after which a comma no longer names a table. */
  private static final Set<String> ENDS_FROM =
      Set.of(
          "where", "group", "order", "having", "window", "limit", "offset", "fetch", "for", "union",
          "intersect", "except", "set", "returning", "select", "values", "when");

  private static final Set<String> FIRST_WORDS =
      Set.of(
          "select", "insert", "update", "delete", "with", "merge", "truncate", "lock", "copy");

  /** Whether a string of the source is a statement. */
  static boolean isSql(String text) {
    List<Token> tokens = lex(text);
    return tokens.size() >= 3 && FIRST_WORDS.contains(tokens.getFirst().text());
  }

  /** The tables of {@code known} that stand where a table stands, in order. */
  static List<Use> uses(String sql, Set<String> known) {
    List<Use> out = new ArrayList<>();
    List<Token> tokens = lex(sql);
    Set<String> ctes = new HashSet<>();
    // one entry per open parenthesis: whether a comma there still names a table
    List<Boolean> inFrom = new ArrayList<>(List.of(false));
    boolean expect = false;
    boolean write = false;
    for (int i = 0; i < tokens.size(); i++) {
      Token t = tokens.get(i);
      int top = inFrom.size() - 1;
      if (!t.word()) {
        switch (t.text()) {
          case ";" -> {
            ctes.clear();
            inFrom = new ArrayList<>(List.of(false));
            expect = false;
          }
          case "(" -> {
            // "FROM (a JOIN b ...)" goes on naming tables inside the parenthesis
            inFrom.add(expect);
            String next = at(tokens, i + 1);
            if (next.equals("select") || next.equals("with") || next.equals("values")) {
              expect = false;
            }
          }
          case ")" -> {
            if (top > 0) {
              inFrom.remove(top);
            }
            expect = false;
          }
          case "," -> {
            expect = inFrom.get(top);
            write = false;
          }
          default -> {}
        }
        continue;
      }
      if (expect) {
        if (t.text().equals("only") || t.text().equals("lateral") || t.text().equals("table")) {
          continue;
        }
        expect = false;
        String name = t.text();
        if (at(tokens, i + 1).equals(".") && i + 2 < tokens.size()) { // schema-qualified
          i += 2;
          name = tokens.get(i).text();
        }
        if (known.contains(name)
            && (write || (!ctes.contains(name) && !at(tokens, i + 1).equals("(")))) {
          out.add(new Use(name, write, t.line()));
        }
        continue;
      }
      switch (t.text()) {
        case "from" -> {
          String before = at(tokens, i - 2);
          if (at(tokens, i - 1).equals("distinct")
              && (before.equals("is") || before.equals("not"))) {
            continue; // IS [NOT] DISTINCT FROM compares values
          }
          expect = true;
          write = at(tokens, i - 1).equals("delete");
          inFrom.set(top, !write);
        }
        case "join" -> {
          expect = true;
          write = false;
        }
        case "using" -> {
          // JOIN ... USING (column) names no table
          if (!at(tokens, i + 1).equals("(") || at(tokens, i + 2).equals("select")) {
            expect = true;
            write = false;
            inFrom.set(top, true);
          }
        }
        case "into" -> {
          expect = at(tokens, i - 1).equals("insert") || at(tokens, i - 1).equals("merge");
          write = true;
        }
        case "update" -> {
          switch (at(tokens, i - 1)) {
            // a row lock, an upsert, a merge branch, a constraint
            case "for", "do", "key", "then", "on" -> {}
            default -> {
              expect = true;
              write = true;
            }
          }
        }
        case "truncate" -> {
          expect = true;
          write = true;
        }
        case "as" -> {
          // name AS ( ... ) and name (columns) AS ( ... ) after WITH, or after the comma of one
          int next = i + 1;
          if (at(tokens, next).equals("not")) {
            next++;
          }
          if (at(tokens, next).equals("materialized")) {
            next++;
          }
          if (at(tokens, next).equals("(") && i > 0) {
            String name = cteName(tokens, i - 1);
            if (!name.isEmpty()) {
              ctes.add(name);
            }
          }
        }
        default -> {
          if (ENDS_FROM.contains(t.text())) {
            inFrom.set(top, false);
          }
        }
      }
    }
    return out;
  }

  /** The name a WITH clause defines when {@code tokens[i]} is the last token before its AS. */
  private static String cteName(List<Token> tokens, int i) {
    if (tokens.get(i).text().equals(")")) {
      while (i > 0 && !tokens.get(i).text().equals("(")) {
        i--;
      }
      i--;
    }
    if (i < 1 || !tokens.get(i).word()) {
      return "";
    }
    String previous = tokens.get(i - 1).text();
    if (!previous.equals("with") && !previous.equals("recursive") && !previous.equals(",")) {
      return "";
    }
    return tokens.get(i).text();
  }

  /** Applies one migration to {@code owned}: the tables it creates, renames and drops. */
  static void migrate(String sql, String module, Map<String, String> owned) {
    List<Token> tokens = lex(sql);
    for (int i = 1; i < tokens.size(); i++) {
      if (!at(tokens, i).equals("table")) {
        continue;
      }
      int end = i + 1;
      while (at(tokens, end).equals("if")
          || at(tokens, end).equals("not")
          || at(tokens, end).equals("exists")
          || at(tokens, end).equals("only")) {
        end++;
      }
      if (at(tokens, end + 1).equals(".")) {
        end += 2;
      }
      String table = at(tokens, end);
      switch (at(tokens, i - 1)) {
        case "create", "unlogged" -> {
          // a partition is part of its parent
          if (!(at(tokens, end + 1).equals("partition") && at(tokens, end + 2).equals("of"))) {
            owned.put(table, module);
          }
        }
        case "alter" -> {
          if (at(tokens, end + 1).equals("rename") && at(tokens, end + 2).equals("to")) {
            owned.remove(table);
            owned.put(at(tokens, end + 3), module);
          }
        }
        case "drop" -> owned.remove(table);
        default -> {}
      }
    }
  }

  private static String at(List<Token> tokens, int i) {
    return i < 0 || i >= tokens.size() ? "" : tokens.get(i).text();
  }

  /** Splits SQL into words and single characters, leaving out comments and string literals. */
  private static List<Token> lex(String sql) {
    List<Token> out = new ArrayList<>();
    int[] s = sql.codePoints().toArray();
    int line = 1;
    int i = 0;
    while (i < s.length) {
      int c = s[i];
      if (c == '\n') {
        line++;
        i++;
      } else if (Character.isWhitespace(c) || Character.isSpaceChar(c)) {
        i++;
      } else if (c == '-' && i + 1 < s.length && s[i + 1] == '-') {
        while (i < s.length && s[i] != '\n') {
          i++;
        }
      } else if (c == '/' && i + 1 < s.length && s[i + 1] == '*') {
        int depth = 0;
        do {
          if (s[i] == '/' && i + 1 < s.length && s[i + 1] == '*') {
            depth++;
            i++;
          } else if (s[i] == '*' && i + 1 < s.length && s[i + 1] == '/') {
            depth--;
            i++;
          } else if (s[i] == '\n') {
            line++;
          }
          i++;
        } while (i < s.length && depth > 0);
      } else if (c == '\'') {
        i++;
        while (i < s.length) {
          if (s[i] == '\n') {
            line++;
          }
          if (s[i] == '\'') {
            i++;
            if (i >= s.length || s[i] != '\'') {
              break;
            }
          }
          i++;
        }
      } else if (c == '"') {
        int start = ++i;
        while (i < s.length && s[i] != '"') {
          i++;
        }
        out.add(new Token(new String(s, start, i - start), true, line));
        i++;
      } else if (c == '_' || Character.isLetter(c)) {
        int start = i;
        while (i < s.length && (s[i] == '_' || s[i] == '$' || Character.isLetterOrDigit(s[i]))) {
          i++;
        }
        out.add(new Token(new String(s, start, i - start).toLowerCase(Locale.ROOT), true, line));
      } else {
        out.add(new Token(Character.toString(c), false, line));
        i++;
      }
    }
    return out;
  }
}
