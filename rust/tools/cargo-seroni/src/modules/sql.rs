//! What is read of SQL (contract section 4): not a parser, a reader of the words that stand before a
//! table. The vectors are `conformance/modules/sql.json`.

use std::collections::{BTreeMap, BTreeSet};

/// One mention of a table.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct TableUse {
    pub(super) table: String,
    pub(super) write: bool,
    pub(super) line: usize,
}

/// A word in lower case, a quoted identifier as written, or one character.
struct Token {
    text: String,
    word: bool,
    line: usize,
}

/// Splits SQL into words and single characters, leaving out comments and string literals.
fn lex(sql: &str) -> Vec<Token> {
    let chars: Vec<char> = sql.chars().collect();
    let at = |i: usize| chars.get(i).copied();
    let mut out = Vec::new();
    let mut line = 1;
    let mut i = 0;
    while let Some(c) = at(i) {
        if c == '\n' {
            line += 1;
            i += 1;
        } else if c.is_whitespace() {
            i += 1;
        } else if c == '-' && at(i + 1) == Some('-') {
            while at(i).is_some_and(|c| c != '\n') {
                i += 1;
            }
        } else if c == '/' && at(i + 1) == Some('*') {
            let mut depth = 0_usize;
            while let Some(c) = at(i) {
                if c == '/' && at(i + 1) == Some('*') {
                    depth += 1;
                    i += 1;
                } else if c == '*' && at(i + 1) == Some('/') {
                    depth = depth.saturating_sub(1);
                    i += 1;
                } else if c == '\n' {
                    line += 1;
                }
                i += 1;
                if depth == 0 {
                    break;
                }
            }
        } else if c == '\'' {
            i += 1;
            while let Some(c) = at(i) {
                if c == '\n' {
                    line += 1;
                }
                if c == '\'' {
                    i += 1;
                    if at(i) != Some('\'') {
                        break;
                    }
                }
                i += 1;
            }
        } else if c == '"' {
            i += 1;
            let mut text = String::new();
            while let Some(c) = at(i).filter(|c| *c != '"') {
                text.push(c);
                i += 1;
            }
            i += 1;
            out.push(Token {
                text,
                word: true,
                line,
            });
        } else if c == '_' || c.is_alphabetic() {
            let mut text = String::new();
            while let Some(c) = at(i).filter(|c| *c == '_' || *c == '$' || c.is_alphanumeric()) {
                text.push(c);
                i += 1;
            }
            out.push(Token {
                text: text.to_lowercase(),
                word: true,
                line,
            });
        } else {
            out.push(Token {
                text: c.to_string(),
                word: false,
                line,
            });
            i += 1;
        }
    }
    out
}

/// The text of token `i`, empty outside the statement.
fn text(tokens: &[Token], i: Option<usize>) -> &str {
    i.and_then(|i| tokens.get(i)).map_or("", |t| &t.text)
}

/// The words that close a `FROM` list, after which a comma no longer names a table.
fn ends_from(word: &str) -> bool {
    matches!(
        word,
        "where"
            | "group"
            | "order"
            | "having"
            | "window"
            | "limit"
            | "offset"
            | "fetch"
            | "for"
            | "union"
            | "intersect"
            | "except"
            | "set"
            | "returning"
            | "select"
            | "values"
            | "when"
    )
}

/// The tables of `known` that the statements in `sql` name where a table stands: after `FROM`,
/// `JOIN`, `USING`, `INTO`, `UPDATE` and the commas of a `FROM` list. Names a `WITH` defines are left
/// out, and a name that is not a known table is ignored.
pub(super) fn table_uses<V>(sql: &str, known: &BTreeMap<String, V>) -> Vec<TableUse> {
    let tokens = lex(sql);
    let mut out = Vec::new();
    let mut ctes = BTreeSet::new();
    // One entry per open parenthesis: whether a comma there names another table.
    let mut in_from = vec![false];
    let (mut expect, mut write) = (false, false);
    let mut i = 0;
    while let Some(token) = tokens.get(i) {
        let here = i;
        i += 1;
        let next = |n: usize| text(&tokens, Some(here + n));
        let previous = |n: usize| text(&tokens, here.checked_sub(n));
        if !token.word {
            match token.text.as_str() {
                ";" => {
                    ctes.clear();
                    in_from = vec![false];
                    expect = false;
                }
                "(" => {
                    // `FROM (a JOIN b ...)` goes on naming tables inside the parenthesis.
                    in_from.push(expect);
                    if matches!(next(1), "select" | "with" | "values") {
                        expect = false;
                    }
                }
                ")" => {
                    if in_from.len() > 1 {
                        in_from.pop();
                    }
                    expect = false;
                }
                "," => {
                    expect = in_from.last() == Some(&true);
                    write = false;
                }
                _ => {}
            }
            continue;
        }
        if expect {
            if matches!(token.text.as_str(), "only" | "lateral" | "table") {
                continue;
            }
            expect = false;
            let mut name = here;
            if next(1) == "." && tokens.get(here + 2).is_some() {
                name = here + 2; // schema-qualified
                i = here + 3;
            }
            let table = text(&tokens, Some(name));
            let called = text(&tokens, Some(name + 1)) == "(";
            if known.contains_key(table) && (write || (!ctes.contains(table) && !called)) {
                out.push(TableUse {
                    table: table.to_owned(),
                    write,
                    line: token.line,
                });
            }
            continue;
        }
        let mut set_from = |value: bool| {
            if let Some(top) = in_from.last_mut() {
                *top = value;
            }
        };
        match token.text.as_str() {
            "from" => {
                // `IS [NOT] DISTINCT FROM` compares values.
                if previous(1) == "distinct" && matches!(previous(2), "is" | "not") {
                    continue;
                }
                expect = true;
                write = previous(1) == "delete";
                set_from(!write);
            }
            "join" => (expect, write) = (true, false),
            // `JOIN ... USING (columns)` names no table.
            "using" => {
                if next(1) != "(" || next(2) == "select" {
                    (expect, write) = (true, false);
                    set_from(true);
                }
            }
            "into" => (expect, write) = (matches!(previous(1), "insert" | "merge"), true),
            // Not the `UPDATE` of a row lock, an upsert, a merge branch or a constraint.
            "update" => {
                if !matches!(previous(1), "for" | "do" | "key" | "then" | "on") {
                    (expect, write) = (true, true);
                }
            }
            "truncate" => (expect, write) = (true, true),
            // `name AS (...)` and `name (columns) AS (...)` of a `WITH`.
            "as" => {
                let mut n = 1;
                if next(n) == "not" {
                    n += 1;
                }
                if next(n) == "materialized" {
                    n += 1;
                }
                if next(n) == "("
                    && let Some(last) = here.checked_sub(1)
                    && let Some(name) = cte_name(&tokens, last)
                {
                    ctes.insert(name.to_owned());
                }
            }
            other => {
                if ends_from(other) {
                    set_from(false);
                }
            }
        }
    }
    out
}

/// The name a `WITH` clause defines when token `i` is the last one before its `AS`.
fn cte_name(tokens: &[Token], mut i: usize) -> Option<&str> {
    if text(tokens, Some(i)) == ")" {
        while i > 0 && text(tokens, Some(i)) != "(" {
            i -= 1;
        }
        i = i.checked_sub(1)?;
    }
    let token = tokens.get(i)?;
    let previous = text(tokens, i.checked_sub(1));
    (token.word && matches!(previous, "with" | "recursive" | ",")).then_some(token.text.as_str())
}

/// Follows one migration: the tables it creates, renames and drops, applied to `owned`.
pub(super) fn created_tables(sql: &str, module: &str, owned: &mut BTreeMap<String, String>) {
    let tokens = lex(sql);
    let at = |i: usize| text(&tokens, Some(i));
    for i in 1..tokens.len() {
        if at(i) != "table" {
            continue;
        }
        // The table's name, after `IF [NOT] EXISTS`, `ONLY` and a schema.
        let mut end = i + 1;
        while matches!(at(end), "if" | "not" | "exists" | "only") {
            end += 1;
        }
        if at(end + 1) == "." {
            end += 2;
        }
        let table = at(end);
        match at(i - 1) {
            "create" | "unlogged" => {
                // A partition is part of its parent.
                if !(at(end + 1) == "partition" && at(end + 2) == "of") {
                    owned.insert(table.to_owned(), module.to_owned());
                }
            }
            "alter" => {
                if at(end + 1) == "rename" && at(end + 2) == "to" {
                    owned.remove(table);
                    owned.insert(at(end + 3).to_owned(), module.to_owned());
                }
            }
            "drop" => {
                owned.remove(table);
            }
            _ => {}
        }
    }
}

/// Whether a string is a statement: its first word is one that starts one.
pub(super) fn is_statement(s: &str) -> bool {
    let tokens = lex(s);
    tokens.len() >= 3
        && matches!(
            text(&tokens, Some(0)),
            "select"
                | "insert"
                | "update"
                | "delete"
                | "with"
                | "merge"
                | "truncate"
                | "lock"
                | "copy"
        )
}
