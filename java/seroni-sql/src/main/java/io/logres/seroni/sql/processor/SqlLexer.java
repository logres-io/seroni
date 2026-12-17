package io.logres.seroni.sql.processor;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * Zero-dependency PostgreSQL-aware SQL lexer for {@code @Sql} / {@code @SqlFile} compile-time
 * {@code :param} extraction, placeholder rewriting to {@code ?}, and mutation detection.
 */
final class SqlLexer {

  private SqlLexer() {}

  record ParsedSql(String rewrittenSql, List<String> paramNames, boolean mutation) {}

  static ParsedSql parse(String rawSql) {
    String sql = stripTrailingSemicolon(rawSql.strip());
    StringBuilder out = new StringBuilder(sql.length());
    List<String> params = new ArrayList<>();
    List<String> topLevelWords = new ArrayList<>();
    int parenDepth = 0;
    int n = sql.length();
    int i = 0;

    while (i < n) {
      char c = sql.charAt(i);

      // Single-line comment: -- ... \n
      if (c == '-' && i + 1 < n && sql.charAt(i + 1) == '-') {
        int start = i;
        i += 2;
        while (i < n && sql.charAt(i) != '\n') {
          i++;
        }
        out.append(sql, start, i);
        continue;
      }

      // Block comment: /* ... */ (supports PostgreSQL nested block comments)
      if (c == '/' && i + 1 < n && sql.charAt(i + 1) == '*') {
        int start = i;
        i += 2;
        int depth = 1;
        while (i < n && depth > 0) {
          if (sql.charAt(i) == '/' && i + 1 < n && sql.charAt(i + 1) == '*') {
            depth++;
            i += 2;
          } else if (sql.charAt(i) == '*' && i + 1 < n && sql.charAt(i + 1) == '/') {
            depth--;
            i += 2;
          } else {
            i++;
          }
        }
        out.append(sql, start, i);
        continue;
      }

      // Single-quoted string literal ('...' with '' escape)
      if (c == '\'') {
        int start = i++;
        while (i < n) {
          if (sql.charAt(i) == '\'') {
            i++;
            if (i < n && sql.charAt(i) == '\'') {
              i++;
              continue;
            }
            break;
          }
          i++;
        }
        out.append(sql, start, i);
        continue;
      }

      // Double-quoted identifier ("..." with "" escape)
      if (c == '"') {
        int start = i++;
        while (i < n) {
          if (sql.charAt(i) == '"') {
            i++;
            if (i < n && sql.charAt(i) == '"') {
              i++;
              continue;
            }
            break;
          }
          i++;
        }
        out.append(sql, start, i);
        continue;
      }

      // PostgreSQL dollar-quoted string: $$...$$ or $tag$...$tag$
      if (c == '$') {
        int tagEnd = matchDollarQuoteTag(sql, i);
        if (tagEnd > i) {
          String tag = sql.substring(i, tagEnd);
          int close = sql.indexOf(tag, tagEnd);
          int end = close >= 0 ? close + tag.length() : n;
          out.append(sql, i, end);
          i = end;
          continue;
        }
      }

      // PostgreSQL cast operator ::type (never treat as :param)
      if (c == ':' && i + 1 < n && sql.charAt(i + 1) == ':') {
        out.append("::");
        i += 2;
        continue;
      }

      // Named parameter :paramName
      if (c == ':' && i + 1 < n && isIdentStart(sql.charAt(i + 1))) {
        int start = i + 1;
        int end = start + 1;
        while (end < n && isIdentPart(sql.charAt(end))) {
          end++;
        }
        params.add(sql.substring(start, end));
        out.append('?');
        i = end;
        continue;
      }

      // Parentheses tracking for top-level statement keyword detection
      if (c == '(') {
        parenDepth++;
        out.append(c);
        i++;
        continue;
      }
      if (c == ')') {
        if (parenDepth > 0) {
          parenDepth--;
        }
        out.append(c);
        i++;
        continue;
      }

      // SQL keyword / identifier
      if (isIdentStart(c)) {
        int start = i++;
        while (i < n && isIdentPart(sql.charAt(i))) {
          i++;
        }
        String token = sql.substring(start, i);
        out.append(token);
        if (parenDepth == 0) {
          topLevelWords.add(token);
        }
        continue;
      }

      out.append(c);
      i++;
    }

    boolean mutation = detectMutation(topLevelWords);
    return new ParsedSql(out.toString().strip(), List.copyOf(params), mutation);
  }

  private static String stripTrailingSemicolon(String sql) {
    int end = sql.length();
    while (end > 0 && Character.isWhitespace(sql.charAt(end - 1))) {
      end--;
    }
    if (end > 0 && sql.charAt(end - 1) == ';') {
      return sql.substring(0, end - 1).stripTrailing();
    }
    return sql;
  }

  private static boolean detectMutation(List<String> topLevelWords) {
    if (topLevelWords.isEmpty()) {
      return false;
    }
    boolean hasReturning = false;
    for (String word : topLevelWords) {
      if (word.equalsIgnoreCase("RETURNING")) {
        hasReturning = true;
        break;
      }
    }
    if (hasReturning) {
      return false;
    }

    String first = topLevelWords.getFirst().toUpperCase(Locale.ROOT);
    if (isMutationKeyword(first)) {
      return true;
    }
    if ("WITH".equals(first)) {
      // Find the top-level main statement keyword after the CTE headers (parenthesized CTE bodies
      // were skipped because parenDepth > 0).
      for (int i = 1; i < topLevelWords.size(); i++) {
        String upper = topLevelWords.get(i).toUpperCase(Locale.ROOT);
        if ("SELECT".equals(upper) || "VALUES".equals(upper) || "TABLE".equals(upper)) {
          return false;
        }
        if (isMutationKeyword(upper)) {
          return true;
        }
      }
    }
    return false;
  }

  private static boolean isMutationKeyword(String upper) {
    return switch (upper) {
      case "INSERT", "UPDATE", "DELETE", "MERGE", "TRUNCATE" -> true;
      default -> false;
    };
  }

  private static int matchDollarQuoteTag(String sql, int start) {
    int n = sql.length();
    int j = start + 1;
    if (j < n && sql.charAt(j) == '$') {
      return j + 1;
    }
    if (j < n && isIdentStart(sql.charAt(j))) {
      j++;
      while (j < n && isIdentPart(sql.charAt(j))) {
        j++;
      }
      if (j < n && sql.charAt(j) == '$') {
        return j + 1;
      }
    }
    return start;
  }

  static String toSnakeCase(String name) {
    StringBuilder sb = new StringBuilder(name.length() + 4);
    for (int i = 0; i < name.length(); i++) {
      char c = name.charAt(i);
      if (Character.isUpperCase(c)) {
        if (i > 0 && name.charAt(i - 1) != '_' && !Character.isUpperCase(name.charAt(i - 1))) {
          sb.append('_');
        }
        sb.append(Character.toLowerCase(c));
      } else {
        sb.append(c);
      }
    }
    return sb.toString();
  }

  static String toUpperSnakeCase(String name) {
    return toSnakeCase(name).toUpperCase(Locale.ROOT);
  }

  static String toLowerCamel(String snake) {
    if (snake.indexOf('_') < 0) {
      return snake;
    }
    StringBuilder sb = new StringBuilder(snake.length());
    boolean upperNext = false;
    for (int i = 0; i < snake.length(); i++) {
      char c = snake.charAt(i);
      if (c == '_') {
        if (!sb.isEmpty()) {
          upperNext = true;
        }
      } else if (upperNext) {
        sb.append(Character.toUpperCase(c));
        upperNext = false;
      } else {
        sb.append(c);
      }
    }
    return sb.toString();
  }

  private static boolean isIdentStart(char c) {
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_';
  }

  private static boolean isIdentPart(char c) {
    return isIdentStart(c) || (c >= '0' && c <= '9');
  }
}
