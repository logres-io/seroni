const NAME_PREFIX = "-- name: ";
const OTHER_QUERY = "OTHER";

const SQL_KEYWORDS: ReadonlySet<string> = new Set([
  "ALTER",
  "ANALYZE",
  "BEGIN",
  "CALL",
  "CLOSE",
  "COMMENT",
  "COMMIT",
  "COPY",
  "CREATE",
  "DEALLOCATE",
  "DECLARE",
  "DELETE",
  "DO",
  "DROP",
  "EXECUTE",
  "EXPLAIN",
  "FETCH",
  "GRANT",
  "INSERT",
  "LISTEN",
  "LOCK",
  "MERGE",
  "NOTIFY",
  "PREPARE",
  "RELEASE",
  "RESET",
  "REVOKE",
  "ROLLBACK",
  "SAVEPOINT",
  "SELECT",
  "SET",
  "SHOW",
  "START",
  "TRUNCATE",
  "UNLISTEN",
  "UPDATE",
  "VACUUM",
  "VALUES",
  "WITH",
]);

function isAsciiAlpha(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isAsciiHexDigit(code: number): boolean {
  return (
    isAsciiDigit(code) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

function isIdentChar(code: number): boolean {
  return isAsciiAlpha(code) || isAsciiDigit(code) || code === 0x5f; // '_'
}

function isValidQueryName(name: string): boolean {
  if (name.length === 0 || name.length > 100) return false;
  for (let i = 0; i < name.length; i++) {
    if (!isIdentChar(name.charCodeAt(i))) return false;
  }
  return true;
}

function trimLeadingAsciiWhitespace(s: string): string {
  let i = 0;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c === 0x20 || c === 0x09 || c === 0x0d || c === 0x0a) {
      i++;
    } else {
      break;
    }
  }
  return s.slice(i);
}

/**
 * Extracts the low-cardinality query name from `sql` (used for the `query` metric label and
 * `sqlSpanName`, contract §6.4).
 *
 * - When `sql` (after leading whitespace) begins with `-- name: <name> :<kind>`, returns `<name>`
 *   if it is 1..=100 ASCII alphanumeric or `_` characters, otherwise `"OTHER"`.
 * - Otherwise extracts the first SQL keyword (`SELECT`, `INSERT`, `BEGIN`, ...) in uppercase if
 *   it is in the fixed allow-list, else `"OTHER"`.
 */
export function sqlQueryName(sql: string): string {
  const trimmed = trimLeadingAsciiWhitespace(sql);
  if (trimmed.startsWith(NAME_PREFIX)) {
    const rest = trimmed.slice(NAME_PREFIX.length);
    let end = rest.length;
    for (let i = 0; i < rest.length; i++) {
      const c = rest.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0d || c === 0x0a) {
        end = i;
        break;
      }
    }
    const name = rest.slice(0, end);
    return isValidQueryName(name) ? name : OTHER_QUERY;
  }

  let end = 0;
  const max = Math.min(trimmed.length, 16);
  while (end < max && isAsciiAlpha(trimmed.charCodeAt(end))) {
    end++;
  }
  const word = trimmed.slice(0, end).toUpperCase();
  return SQL_KEYWORDS.has(word) ? word : OTHER_QUERY;
}

/**
 * Returns the contract span name for a SQL statement: `db <name>` for checked SQL with a
 * `-- name: <name> :<kind>` header, or `db <FIRST_KEYWORD>` (or `db OTHER`) otherwise.
 */
export function sqlSpanName(sql: string): string {
  return `db ${sqlQueryName(sql)}`;
}

function stringPrefix(sql: string, i: number): { readonly prefixLen: number; readonly escape: boolean } | undefined {
  if (i > 0 && isIdentChar(sql.charCodeAt(i - 1))) {
    return undefined;
  }
  const c = sql.charCodeAt(i);
  const n = sql.length;
  // e'...' E'...' b'...' B'...' x'...' X'...' n'...' N'...'
  if (
    (c === 0x65 || c === 0x45 || c === 0x62 || c === 0x42 || c === 0x78 || c === 0x58 || c === 0x6e || c === 0x4e) &&
    i + 1 < n &&
    sql.charCodeAt(i + 1) === 0x27
  ) {
    return { prefixLen: 1, escape: c === 0x65 || c === 0x45 };
  }
  // u&'...' U&'...'
  if (
    (c === 0x75 || c === 0x55) &&
    i + 2 < n &&
    sql.charCodeAt(i + 1) === 0x26 &&
    sql.charCodeAt(i + 2) === 0x27
  ) {
    return { prefixLen: 2, escape: false };
  }
  return undefined;
}

function skipSingleQuoted(sql: string, start: number, backslashEscape: boolean): number {
  const n = sql.length;
  let i = start;
  while (i < n) {
    const c = sql.charCodeAt(i);
    if (backslashEscape && c === 0x5c && i + 1 < n) {
      i += 2;
      continue;
    }
    if (c === 0x27) {
      i++;
      if (i < n && sql.charCodeAt(i) === 0x27) {
        i++;
        continue;
      }
      return i;
    }
    i++;
  }
  return n;
}

function dollarTagEnd(sql: string, start: number): number {
  const n = sql.length;
  if (start + 1 >= n) return -1;
  const next = sql.charCodeAt(start + 1);
  if (next === 0x24) return start + 1; // $$
  if (!isAsciiAlpha(next) && next !== 0x5f) return -1;
  for (let j = start + 2; j < n; j++) {
    const b = sql.charCodeAt(j);
    if (b === 0x24) return j;
    if (!isIdentChar(b)) return -1;
  }
  return -1;
}

function skipNumber(sql: string, start: number): number {
  const n = sql.length;
  let i = start;
  if (
    sql.charCodeAt(i) === 0x30 &&
    i + 1 < n &&
    (sql.charCodeAt(i + 1) === 0x78 || sql.charCodeAt(i + 1) === 0x58)
  ) {
    i += 2;
    while (i < n && (isAsciiHexDigit(sql.charCodeAt(i)) || sql.charCodeAt(i) === 0x5f)) {
      i++;
    }
    return i;
  }
  while (i < n && (isAsciiDigit(sql.charCodeAt(i)) || sql.charCodeAt(i) === 0x5f)) {
    i++;
  }
  if (i + 1 < n && sql.charCodeAt(i) === 0x2e && isAsciiDigit(sql.charCodeAt(i + 1))) {
    i++;
    while (i < n && (isAsciiDigit(sql.charCodeAt(i)) || sql.charCodeAt(i) === 0x5f)) {
      i++;
    }
  }
  if (i < n && (sql.charCodeAt(i) === 0x65 || sql.charCodeAt(i) === 0x45)) {
    let j = i + 1;
    if (j < n && (sql.charCodeAt(j) === 0x2b || sql.charCodeAt(j) === 0x2d)) {
      j++;
    }
    if (j < n && isAsciiDigit(sql.charCodeAt(j))) {
      i = j;
      while (i < n && (isAsciiDigit(sql.charCodeAt(i)) || sql.charCodeAt(i) === 0x5f)) {
        i++;
      }
    }
  }
  return i;
}

/**
 * Replaces inline SQL string, dollar-quoted (`$$...$$`, `$tag$...$tag$`), hex/bit, and
 * standalone numeric literals with `?` before recording `db.query.text` on a span, while
 * preserving positional placeholders (`$1`), double-quoted identifiers, identifier digits
 * (`col1`), and SQL comments (`-- name: Foo :one`).
 */
export function scrubSql(sql: string): string {
  const n = sql.length;
  let out = "";
  let i = 0;

  while (i < n) {
    const c = sql.charCodeAt(i);

    // Line comment: -- ... \n
    if (c === 0x2d && i + 1 < n && sql.charCodeAt(i + 1) === 0x2d) {
      const start = i;
      i += 2;
      while (i < n && sql.charCodeAt(i) !== 0x0a) {
        i++;
      }
      out += sql.slice(start, i);
      continue;
    }

    // Nested block comment: /* ... */
    if (c === 0x2f && i + 1 < n && sql.charCodeAt(i + 1) === 0x2a) {
      const start = i;
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql.charCodeAt(i) === 0x2f && i + 1 < n && sql.charCodeAt(i + 1) === 0x2a) {
          depth++;
          i += 2;
        } else if (sql.charCodeAt(i) === 0x2a && i + 1 < n && sql.charCodeAt(i + 1) === 0x2f) {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      out += sql.slice(start, i);
      continue;
    }

    // Double-quoted identifier: "..."
    if (c === 0x22) {
      const start = i;
      i++;
      while (i < n) {
        if (sql.charCodeAt(i) === 0x22) {
          i++;
          if (i < n && sql.charCodeAt(i) === 0x22) {
            i++;
            continue;
          }
          break;
        }
        i++;
      }
      out += sql.slice(start, i);
      continue;
    }

    // Single-quoted string literal: '...'
    if (c === 0x27) {
      out += "?";
      i = skipSingleQuoted(sql, i + 1, false);
      continue;
    }

    // Prefixed string literal: E'...', B'...', X'...', N'...', U&'...'
    const prefix = stringPrefix(sql, i);
    if (prefix !== undefined) {
      out += "?";
      i = skipSingleQuoted(sql, i + prefix.prefixLen + 1, prefix.escape);
      continue;
    }

    // Positional placeholder ($1) or dollar-quoted string ($$...$$, $tag$...$tag$)
    if (c === 0x24) {
      if (i + 1 < n && isAsciiDigit(sql.charCodeAt(i + 1))) {
        const start = i;
        i += 2;
        while (i < n && isAsciiDigit(sql.charCodeAt(i))) {
          i++;
        }
        out += sql.slice(start, i);
        continue;
      }
      const tagEnd = dollarTagEnd(sql, i);
      if (tagEnd >= 0) {
        const tag = sql.slice(i, tagEnd + 1);
        out += "?";
        const closeIdx = sql.indexOf(tag, tagEnd + 1);
        if (closeIdx >= 0) {
          i = closeIdx + tag.length;
        } else {
          i = n;
        }
        continue;
      }
      out += "$";
      i++;
      continue;
    }

    // Standalone numeric literal (not part of identifier or decimal continuation)
    if (
      isAsciiDigit(c) &&
      (i === 0 || (!isIdentChar(sql.charCodeAt(i - 1)) && sql.charCodeAt(i - 1) !== 0x2e))
    ) {
      out += "?";
      i = skipNumber(sql, i);
      continue;
    }

    out += sql.charAt(i);
    i++;
  }

  return out;
}
