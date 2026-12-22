//! The `.env` file format (env-files contract section 4), the same in every language. The vector
//! `conformance/config/dotenv.json` is run by `rust/conformance/tests/dotenv.rs`.
//!
//! A file is UTF-8 text of `NAME=value` lines (optionally after `export `), blank lines and `#`
//! comment lines. There is no interpolation and there are no multi-line values. Every failing
//! line is reported, none of them quoting a value.

use std::collections::HashMap;
use std::fmt;

/// One `NAME=value` line of a file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DotenvEntry {
    /// The name, matching `[A-Z_][A-Z0-9_]*`.
    pub name: String,
    /// The value, after unquoting.
    pub value: String,
    /// The line number, from 1.
    pub line: usize,
}

/// Why a line does not follow the format (the vector's `kind` words are [`DotenvFailureKind::word`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DotenvFailureKind {
    /// The name does not match `[A-Z_][A-Z0-9_]*`, or there is none.
    BadName,
    /// The line has no `=`.
    NoEquals,
    /// A `#` at the start of an unquoted value or after a blank.
    UnquotedComment,
    /// A quoted value whose closing quote is not on the line.
    UnclosedQuote,
    /// A backslash sequence in a double-quoted value that is not `\\`, `\"` or `\n`.
    BadEscape,
    /// Text after a closing quote that is neither blanks nor a comment.
    AfterQuote,
    /// A name given twice in one file.
    Duplicate,
}

impl DotenvFailureKind {
    /// The kind as the conformance vector names it.
    #[must_use]
    pub const fn word(self) -> &'static str {
        match self {
            Self::BadName => "bad-name",
            Self::NoEquals => "no-equals",
            Self::UnquotedComment => "unquoted-comment",
            Self::UnclosedQuote => "unclosed-quote",
            Self::BadEscape => "bad-escape",
            Self::AfterQuote => "after-quote",
            Self::Duplicate => "duplicate",
        }
    }
}

/// One line that does not follow the format. The value is never kept.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DotenvFailure {
    /// The line number, from 1 (of the second `NAME=` for a duplicate).
    pub line: usize,
    /// What is wrong.
    pub kind: DotenvFailureKind,
    /// The line's name when it has one.
    pub name: String,
    /// For a duplicate, the line of the first `NAME=`.
    pub first: usize,
}

impl fmt::Display for DotenvFailure {
    /// The problem text without the file: `line 3: NAME: ...`.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let line = self.line;
        let name = &self.name;
        match self.kind {
            DotenvFailureKind::BadName if name.is_empty() => write!(
                f,
                "line {line}: no name before '='; names match [A-Z_][A-Z0-9_]*"
            ),
            DotenvFailureKind::BadName => write!(
                f,
                "line {line}: '{name}' is not a name; names match [A-Z_][A-Z0-9_]*"
            ),
            DotenvFailureKind::NoEquals => write!(f, "line {line}: expected NAME=value"),
            DotenvFailureKind::UnquotedComment => write!(
                f,
                "line {line}: {name}: a '#' in an unquoted value; quote the value, or put the comment on a line of its own"
            ),
            DotenvFailureKind::UnclosedQuote => write!(
                f,
                "line {line}: {name}: the closing quote is missing; a quoted value ends on the line it starts on"
            ),
            DotenvFailureKind::BadEscape => write!(
                f,
                "line {line}: {name}: unknown escape in a double-quoted value; only \\\\, \\\" and \\n are escapes"
            ),
            DotenvFailureKind::AfterQuote => write!(
                f,
                "line {line}: {name}: text after the closing quote; only blanks or a comment may follow it"
            ),
            DotenvFailureKind::Duplicate => write!(
                f,
                "line {line}: {name}: given twice in this file (first at line {})",
                self.first
            ),
        }
    }
}

const BLANKS: &[char] = &[' ', '\t'];

/// Reads the text of a file: its entries in file order, and every failing line. A name given
/// twice is reported at its second line and keeps its first value.
#[must_use]
pub fn parse_dotenv(text: &str) -> (Vec<DotenvEntry>, Vec<DotenvFailure>) {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut entries = Vec::new();
    let mut failures = Vec::new();
    let mut first_line: HashMap<String, usize> = HashMap::new();
    for (i, line) in text.split('\n').enumerate() {
        let no = i + 1;
        let line = line.strip_suffix('\r').unwrap_or(line);
        match parse_line(line) {
            Err(mut failure) => {
                failure.line = no;
                failures.push(failure);
            }
            Ok(None) => {}
            Ok(Some((name, value))) => {
                if let Some(&first) = first_line.get(&name) {
                    failures.push(DotenvFailure {
                        line: no,
                        kind: DotenvFailureKind::Duplicate,
                        name,
                        first,
                    });
                    continue;
                }
                first_line.insert(name.clone(), no);
                entries.push(DotenvEntry {
                    name,
                    value,
                    line: no,
                });
            }
        }
    }
    (entries, failures)
}

fn failure(kind: DotenvFailureKind, name: &str) -> DotenvFailure {
    DotenvFailure {
        line: 0,
        kind,
        name: name.to_owned(),
        first: 0,
    }
}

fn is_name(name: &str) -> bool {
    let mut chars = name.chars();
    match chars.next() {
        Some(c) if c.is_ascii_uppercase() || c == '_' => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
}

/// One line: an entry, a failure, or `None` for a blank or comment line.
fn parse_line(line: &str) -> Result<Option<(String, String)>, DotenvFailure> {
    let mut s = line.trim_start_matches(BLANKS);
    if s.is_empty() || s.starts_with('#') {
        return Ok(None);
    }
    if let Some(rest) = s.strip_prefix("export")
        && rest.starts_with(BLANKS)
    {
        s = rest.trim_start_matches(BLANKS);
    }
    let Some((name, rest)) = s.split_once('=') else {
        return Err(failure(DotenvFailureKind::NoEquals, ""));
    };
    let name = name.trim_end_matches(BLANKS);
    if !is_name(name) {
        return Err(failure(DotenvFailureKind::BadName, name));
    }
    let rest = rest.trim_start_matches(BLANKS);
    match value(rest) {
        Ok(v) => Ok(Some((name.to_owned(), v))),
        Err(kind) => Err(failure(kind, name)),
    }
}

/// What follows `NAME=` (its leading blanks removed): the value, or the kind of the failure.
fn value(rest: &str) -> Result<String, DotenvFailureKind> {
    if let Some(inner) = rest.strip_prefix('\'') {
        let Some(end) = inner.find('\'') else {
            return Err(DotenvFailureKind::UnclosedQuote);
        };
        after_quote(&inner[end + 1..])?;
        return Ok(inner[..end].to_owned());
    }
    if let Some(inner) = rest.strip_prefix('"') {
        return double_quoted(inner);
    }
    let rest = rest.trim_end_matches(BLANKS);
    if rest.starts_with('#') || rest.contains(" #") || rest.contains("\t#") {
        return Err(DotenvFailureKind::UnquotedComment);
    }
    Ok(rest.to_owned())
}

/// The text after an opening double quote: `\\`, `\"` and `\n` are escapes.
fn double_quoted(rest: &str) -> Result<String, DotenvFailureKind> {
    let mut out = String::new();
    let mut chars = rest.char_indices();
    while let Some((i, c)) = chars.next() {
        match c {
            '"' => {
                after_quote(&rest[i + 1..])?;
                return Ok(out);
            }
            '\\' => match chars.next() {
                None => return Err(DotenvFailureKind::UnclosedQuote),
                Some((_, '\\')) => out.push('\\'),
                Some((_, '"')) => out.push('"'),
                Some((_, 'n')) => out.push('\n'),
                Some(_) => return Err(DotenvFailureKind::BadEscape),
            },
            c => out.push(c),
        }
    }
    Err(DotenvFailureKind::UnclosedQuote)
}

/// What follows a closing quote: blanks, or blanks and then a comment.
fn after_quote(rest: &str) -> Result<(), DotenvFailureKind> {
    let t = rest.trim_start_matches(BLANKS);
    if t.is_empty() || (t.starts_with('#') && t.len() < rest.len()) {
        Ok(())
    } else {
        Err(DotenvFailureKind::AfterQuote)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_value_with_a_hash_after_a_character_keeps_it() {
        let (entries, failures) = parse_dotenv("A=a#b\n");
        assert!(failures.is_empty());
        assert_eq!(entries[0].value, "a#b");
    }

    #[test]
    fn a_failure_never_holds_the_value() {
        let (_, failures) = parse_dotenv("SECRET=\"never shown\nOTHER=x #never shown\n");
        let text: String = failures.iter().map(ToString::to_string).collect();
        assert!(!text.contains("never shown"), "{text}");
    }
}
