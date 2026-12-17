package io.logres.seroni.database;

/**
 * Scrubs inline SQL literals (single-quoted strings, dollar-quoted strings, bit/hex literals, and
 * numeric literals) to {@code ?} before writing {@code db.query.text} onto trace spans, while
 * preserving bind placeholders ({@code $1}, {@code ?}), double-quoted identifiers, and comments.
 */
final class SqlScrubber {

  private SqlScrubber() {}

  static String scrub(String sql) {
    if (sql.isEmpty()) {
      return sql;
    }
    StringBuilder out = new StringBuilder(sql.length());
    int n = sql.length();
    int i = 0;
    while (i < n) {
      char c = sql.charAt(i);

      // Line comment: -- ...\n
      if (c == '-' && i + 1 < n && sql.charAt(i + 1) == '-') {
        int start = i;
        i += 2;
        while (i < n && sql.charAt(i) != '\n') {
          i++;
        }
        out.append(sql, start, i);
        continue;
      }

      // Block comment: /* ... */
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

      // Double-quoted identifier: "col""name"
      if (c == '"') {
        int start = i;
        i++;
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

      // Prefixed string literals: E'...', B'...', X'...', U&'...', N'...'
      if ((c == 'E' || c == 'e' || c == 'B' || c == 'b' || c == 'X' || c == 'x' || c == 'N' || c == 'n')
          && i + 1 < n
          && sql.charAt(i + 1) == '\''
          && (i == 0 || !isIdentChar(sql.charAt(i - 1)))) {
        boolean escaped = (c == 'E' || c == 'e');
        i = skipSingleQuoted(sql, i + 1, escaped);
        out.append('?');
        continue;
      }

      // Single-quoted string literal: 'abc''def'
      if (c == '\'') {
        i = skipSingleQuoted(sql, i, false);
        out.append('?');
        continue;
      }

      // Dollar-quoted string ($tag$...$tag$) vs positional parameter ($1)
      if (c == '$') {
        int tagEnd = dollarTagEnd(sql, i);
        if (tagEnd > i) {
          String tag = sql.substring(i, tagEnd);
          int close = sql.indexOf(tag, tagEnd);
          i = close >= 0 ? close + tag.length() : n;
          out.append('?');
          continue;
        }
        // Positional parameter $123
        int start = i;
        i++;
        while (i < n && isDigit(sql.charAt(i))) {
          i++;
        }
        out.append(sql, start, i);
        continue;
      }

      // Numeric literal (only when not part of an identifier)
      if (isDigit(c) && (i == 0 || !isIdentChar(sql.charAt(i - 1)))) {
        i = skipNumber(sql, i);
        out.append('?');
        continue;
      }

      out.append(c);
      i++;
    }
    return out.toString();
  }

  private static int skipSingleQuoted(String sql, int startQuote, boolean backslashEscape) {
    int n = sql.length();
    int i = startQuote + 1;
    while (i < n) {
      char c = sql.charAt(i);
      if (backslashEscape && c == '\\' && i + 1 < n) {
        i += 2;
        continue;
      }
      if (c == '\'') {
        i++;
        if (i < n && sql.charAt(i) == '\'') {
          i++;
          continue;
        }
        return i;
      }
      i++;
    }
    return n;
  }

  private static int dollarTagEnd(String sql, int start) {
    int n = sql.length();
    int i = start + 1;
    if (i < n && sql.charAt(i) == '$') {
      return i + 1;
    }
    if (i < n && (isAlpha(sql.charAt(i)) || sql.charAt(i) == '_')) {
      i++;
      while (i < n && (isAlpha(sql.charAt(i)) || isDigit(sql.charAt(i)) || sql.charAt(i) == '_')) {
        i++;
      }
      if (i < n && sql.charAt(i) == '$') {
        return i + 1;
      }
    }
    return -1;
  }

  private static int skipNumber(String sql, int start) {
    int n = sql.length();
    int i = start;
    if (sql.charAt(i) == '0' && i + 1 < n && (sql.charAt(i + 1) == 'x' || sql.charAt(i + 1) == 'X')) {
      i += 2;
      while (i < n && isHex(sql.charAt(i))) {
        i++;
      }
      return i;
    }
    while (i < n && isDigit(sql.charAt(i))) {
      i++;
    }
    if (i < n && sql.charAt(i) == '.' && i + 1 < n && isDigit(sql.charAt(i + 1))) {
      i++;
      while (i < n && isDigit(sql.charAt(i))) {
        i++;
      }
    }
    if (i < n && (sql.charAt(i) == 'e' || sql.charAt(i) == 'E')) {
      int exp = i + 1;
      if (exp < n && (sql.charAt(exp) == '+' || sql.charAt(exp) == '-')) {
        exp++;
      }
      if (exp < n && isDigit(sql.charAt(exp))) {
        i = exp + 1;
        while (i < n && isDigit(sql.charAt(i))) {
          i++;
        }
      }
    }
    return i;
  }

  private static boolean isDigit(char c) {
    return c >= '0' && c <= '9';
  }

  private static boolean isAlpha(char c) {
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
  }

  private static boolean isHex(char c) {
    return isDigit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
  }

  private static boolean isIdentChar(char c) {
    return isAlpha(c) || isDigit(c) || c == '_' || c == '$';
  }
}
