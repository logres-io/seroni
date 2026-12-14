//! SQL statement naming helpers for database spans and metrics
//! (`docs/contracts/tracing.md` §6.1, §6.4).

const NAME_PREFIX: &str = "-- name: ";
const OTHER_QUERY: &str = "OTHER";

const SQL_KEYWORDS: &[&str] = &[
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
];

/// Extracts the low-cardinality query name from `sql` (used for the `query` metric label and
/// [`sql_span_name`], contract §6.4).
///
/// - When `sql` (after leading whitespace) begins with `-- name: <name> :<kind>` (as emitted by
///   checked-SQL / sqlc generators), returns `<name>` if it is `1..=100` ASCII alphanumeric or
///   `_` characters, otherwise `"OTHER"`.
/// - Otherwise extracts the first SQL keyword (`SELECT`, `INSERT`, `BEGIN`, ...) in uppercase if
///   it is in the fixed allow-list, else `"OTHER"`.
#[must_use]
pub fn sql_query_name(sql: &str) -> String {
    let trimmed = sql.trim_start_matches([' ', '\t', '\r', '\n']);
    if let Some(rest) = trimmed.strip_prefix(NAME_PREFIX) {
        let end = rest.find([' ', '\t', '\r', '\n']).unwrap_or(rest.len());
        let name = &rest[..end];
        if is_valid_query_name(name) {
            return name.to_owned();
        }
        return OTHER_QUERY.to_owned();
    }

    let end = trimmed
        .bytes()
        .take(16)
        .take_while(u8::is_ascii_alphabetic)
        .count();
    let word = trimmed[..end].to_ascii_uppercase();
    if SQL_KEYWORDS.binary_search(&word.as_str()).is_ok() {
        word
    } else {
        OTHER_QUERY.to_owned()
    }
}

/// Returns the contract span name for a SQL statement: `db <name>` for checked SQL with a
/// `-- name: <name> :<kind>` header, or `db <FIRST_KEYWORD>` (or `db OTHER`) otherwise.
#[must_use]
pub fn sql_span_name(sql: &str) -> String {
    format!("db {}", sql_query_name(sql))
}

/// Replaces inline SQL string, dollar-quoted, hex/bit, and standalone numeric literals with `?`
/// before recording `db.query.text` on a span, while preserving positional placeholders (`$1`),
/// double-quoted identifiers, identifier digits (`col1`), and SQL comments (`-- name: Foo :one`).
#[must_use]
pub fn scrub_sql(sql: &str) -> String {
    let bytes = sql.as_bytes();
    let n = bytes.len();
    let mut out = String::with_capacity(n);
    let mut i = 0;

    while i < n {
        let c = bytes[i];
        if c == b'-' && i + 1 < n && bytes[i + 1] == b'-' {
            let start = i;
            i += 2;
            while i < n && bytes[i] != b'\n' {
                i += 1;
            }
            out.push_str(&sql[start..i]);
        } else if c == b'/' && i + 1 < n && bytes[i + 1] == b'*' {
            let start = i;
            let mut depth = 1usize;
            i += 2;
            while i < n && depth > 0 {
                if bytes[i] == b'/' && i + 1 < n && bytes[i + 1] == b'*' {
                    depth += 1;
                    i += 2;
                } else if bytes[i] == b'*' && i + 1 < n && bytes[i + 1] == b'/' {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            out.push_str(&sql[start..i]);
        } else if c == b'"' {
            let start = i;
            i += 1;
            while i < n {
                if bytes[i] == b'"' {
                    i += 1;
                    if i < n && bytes[i] == b'"' {
                        i += 1;
                        continue;
                    }
                    break;
                }
                i += 1;
            }
            out.push_str(&sql[start..i]);
        } else if c == b'\'' {
            out.push('?');
            i = skip_single_quoted(bytes, i + 1, false);
        } else if let Some((prefix_len, escape)) = string_prefix(bytes, i) {
            out.push('?');
            i = skip_single_quoted(bytes, i + prefix_len + 1, escape);
        } else if c == b'$' {
            if i + 1 < n && bytes[i + 1].is_ascii_digit() {
                let start = i;
                i += 2;
                while i < n && bytes[i].is_ascii_digit() {
                    i += 1;
                }
                out.push_str(&sql[start..i]);
            } else if let Some(tag_end) = dollar_tag_end(bytes, i) {
                let tag = &sql[i..=tag_end];
                out.push('?');
                if let Some(rel) = sql[tag_end + 1..].find(tag) {
                    i = tag_end + 1 + rel + tag.len();
                } else {
                    i = n;
                }
            } else {
                out.push('$');
                i += 1;
            }
        } else if c.is_ascii_digit()
            && (i == 0 || (!is_ident_byte(bytes[i - 1]) && bytes[i - 1] != b'.'))
        {
            out.push('?');
            i = skip_number(bytes, i);
        } else {
            let ch = sql[i..].chars().next().unwrap_or(' ');
            out.push(ch);
            i += ch.len_utf8();
        }
    }

    out
}

fn string_prefix(bytes: &[u8], i: usize) -> Option<(usize, bool)> {
    if i > 0 && is_ident_byte(bytes[i - 1]) {
        return None;
    }
    let c = bytes[i];
    if matches!(c, b'e' | b'E' | b'b' | b'B' | b'x' | b'X' | b'n' | b'N')
        && i + 1 < bytes.len()
        && bytes[i + 1] == b'\''
    {
        return Some((1, matches!(c, b'e' | b'E')));
    }
    if matches!(c, b'u' | b'U')
        && i + 2 < bytes.len()
        && bytes[i + 1] == b'&'
        && bytes[i + 2] == b'\''
    {
        return Some((2, false));
    }
    None
}

fn skip_single_quoted(bytes: &[u8], mut i: usize, backslash_escape: bool) -> usize {
    let n = bytes.len();
    while i < n {
        if backslash_escape && bytes[i] == b'\\' && i + 1 < n {
            i += 2;
            continue;
        }
        if bytes[i] == b'\'' {
            i += 1;
            if i < n && bytes[i] == b'\'' {
                i += 1;
                continue;
            }
            return i;
        }
        i += 1;
    }
    n
}

fn dollar_tag_end(bytes: &[u8], start: usize) -> Option<usize> {
    let n = bytes.len();
    if start + 1 >= n {
        return None;
    }
    if bytes[start + 1] == b'$' {
        return Some(start + 1);
    }
    if !(bytes[start + 1].is_ascii_alphabetic() || bytes[start + 1] == b'_') {
        return None;
    }
    for (j, &b) in bytes.iter().enumerate().skip(start + 2) {
        if b == b'$' {
            return Some(j);
        }
        if !is_ident_byte(b) {
            return None;
        }
    }
    None
}

fn skip_number(bytes: &[u8], mut i: usize) -> usize {
    let n = bytes.len();
    if bytes[i] == b'0' && i + 1 < n && matches!(bytes[i + 1], b'x' | b'X') {
        i += 2;
        while i < n && (bytes[i].is_ascii_hexdigit() || bytes[i] == b'_') {
            i += 1;
        }
        return i;
    }
    while i < n && (bytes[i].is_ascii_digit() || bytes[i] == b'_') {
        i += 1;
    }
    if i + 1 < n && bytes[i] == b'.' && bytes[i + 1].is_ascii_digit() {
        i += 1;
        while i < n && (bytes[i].is_ascii_digit() || bytes[i] == b'_') {
            i += 1;
        }
    }
    if i < n && matches!(bytes[i], b'e' | b'E') {
        let mut j = i + 1;
        if j < n && matches!(bytes[j], b'+' | b'-') {
            j += 1;
        }
        if j < n && bytes[j].is_ascii_digit() {
            i = j;
            while i < n && (bytes[i].is_ascii_digit() || bytes[i] == b'_') {
                i += 1;
            }
        }
    }
    i
}

const fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn is_valid_query_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 100
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sql_keywords_are_sorted_for_binary_search() {
        assert!(SQL_KEYWORDS.windows(2).all(|w| w[0] < w[1]));
    }

    #[test]
    fn sql_span_name_matches_go_and_contract() {
        let cases = [
            (
                "-- name: GetOrder :one\nSELECT id FROM orders WHERE id = $1",
                "db GetOrder",
            ),
            (
                "\n  -- name: list_open_orders :many\nSELECT 1",
                "db list_open_orders",
            ),
            ("-- name: Bad-Name :one\nSELECT 1", "db OTHER"),
            ("-- name: \nSELECT 1", "db OTHER"),
            ("select id from orders", "db SELECT"),
            ("  INSERT INTO orders (id) VALUES ($1)", "db INSERT"),
            ("begin", "db BEGIN"),
            ("commit", "db COMMIT"),
            ("WITH x AS (SELECT 1) SELECT * FROM x", "db WITH"),
            ("-- a comment first\nSELECT 1", "db OTHER"),
            ("frobnicate the table", "db OTHER"),
            ("", "db OTHER"),
        ];
        for (sql, want) in cases {
            assert_eq!(sql_span_name(sql), want, "sql={sql:?}");
        }
    }
}
