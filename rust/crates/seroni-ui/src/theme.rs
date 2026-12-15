//! Design tokens, application theme validation, and client theme overrides
//! (`docs/contracts/server-rendered-ui.md` section 18).
//!
//! - [`tokens`] and [`lookup`] expose the 164 normative CSS custom properties embedded from
//!   `ui-kit/theme/tokens.json`.
//! - [`check_file`] validates an application's CSS theme file (`:root` and `.dark` blocks only,
//!   listed tokens only, balanced syntax, mode tokens paired).
//! - [`check_value`] and [`check_token_value`] enforce the strict value grammar for client
//!   overrides.
//! - [`ThemeValues`] (aliased as [`Values`]) and [`ClientTheme`] validate and emit sorted,
//!   minimal client override stylesheets.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fmt;
use std::str;
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;
use url::Url;

use crate::ds::is_local_path;
use crate::kit::appshell::{AppShellProps, Brand};

/// Raw bytes of the embedded `tokens.json` (shared with `ui-kit/theme/tokens.json`).
pub const TOKENS_JSON: &[u8] = include_bytes!("../theme/tokens.json");

/// Maximum character length of a client override token value (contract section 18 rule 11).
pub const MAX_VALUE_LENGTH: usize = 200;

/// Maximum character length of an application theme file token value (contract section 18 rule 7).
pub const MAX_FILE_VALUE_LENGTH: usize = 1000;

/// Maximum Unicode scalar count of a client's brand name (contract section 18 rule 11).
pub const MAX_BRAND_NAME_CHARS: usize = 100;

/// Maximum byte length of a client's brand logo URL (contract section 18 rule 11).
pub const MAX_BRAND_LOGO_URL: usize = 2048;

/// Maximum byte length of a client's brand SVG markup (32 KiB, contract section 18 rule 11).
pub const MAX_BRAND_LOGO_SVG: usize = 32 * 1024;

/// Maximum height in CSS pixels of a client's brand logo (contract section 18 rule 11).
pub const MAX_BRAND_LOGO_HEIGHT: i32 = 128;

/// Relative path under the assets prefix where the per-client override stylesheet is served.
pub const CLIENT_THEME_FILE_NAME: &str = "client/theme.css";

/// Errors returned when validating a design token value, application theme file, or client override.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum ThemeError {
    /// A client override token name or value failed the strict grammar.
    #[error("theme: {0}")]
    InvalidValue(String),
    /// An application theme CSS file failed structure, token, or value validation.
    #[error("theme: {0}")]
    InvalidFile(String),
    /// A client theme override failed validation and was refused whole.
    #[error("theme: {0}")]
    InvalidOverride(String),
}

/// Value kind of a design token (contract section 18 rule 3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TokenKind {
    /// A CSS colour.
    Color,
    /// A CSS colour or linear gradient.
    Background,
    /// A CSS box shadow, or `none`.
    Shadow,
    /// A non-negative length in `px`, `rem`, or `em`.
    Length,
    /// A non-negative unitless number (line height).
    Number,
    /// A font-family list.
    Font,
}

impl TokenKind {
    /// Reports whether a token of this kind has both a light (`:root`) and a dark (`.dark`) value.
    #[must_use]
    pub const fn is_mode(self) -> bool {
        matches!(self, Self::Color | Self::Background | Self::Shadow)
    }

    /// Returns the contract wire name of this kind (`"color"`, `"background"`, etc.).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Color => "color",
            Self::Background => "background",
            Self::Shadow => "shadow",
            Self::Length => "length",
            Self::Number => "number",
            Self::Font => "font",
        }
    }
}

impl fmt::Display for TokenKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// One design token entry from `tokens.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Token {
    /// Custom property name including its leading `--`.
    pub name: String,
    /// Token value kind.
    pub kind: TokenKind,
    /// Documentation group (`semantic`, `components`, `shell`, `charts`, `shadows`, `shape`,
    /// `type`, `spacing`, or `focus`).
    pub group: String,
}

#[derive(Deserialize)]
struct TokensDoc {
    tokens: Vec<Token>,
}

struct TokenRegistry {
    list: Vec<Token>,
    by_name: HashMap<String, usize>,
}

static REGISTRY: OnceLock<TokenRegistry> = OnceLock::new();

fn registry() -> &'static TokenRegistry {
    REGISTRY.get_or_init(|| {
        #[expect(
            clippy::expect_used,
            reason = "embedded theme/tokens.json is statically valid and verified in conformance tests"
        )]
        let doc: TokensDoc =
            serde_json::from_slice(TOKENS_JSON).expect("embedded theme/tokens.json must be valid");
        let mut by_name = HashMap::with_capacity(doc.tokens.len());
        for (idx, tok) in doc.tokens.iter().enumerate() {
            by_name.insert(tok.name.clone(), idx);
        }
        TokenRegistry {
            list: doc.tokens,
            by_name,
        }
    })
}

/// Returns all design tokens from `tokens.json`, in documentation order.
#[must_use]
pub fn tokens() -> &'static [Token] {
    &registry().list
}

/// Looks up a design token by custom property name (including its leading `--`).
#[must_use]
pub fn lookup(name: &str) -> Option<&'static Token> {
    let reg = registry();
    reg.by_name.get(name).and_then(|&idx| reg.list.get(idx))
}

/// Checks whether `value` passes the strict client-override grammar for `kind`
/// (contract section 18 rule 11).
///
/// The error message never repeats `value`.
///
/// # Errors
///
/// Returns [`ThemeError::InvalidValue`] when `value` is empty, longer than [`MAX_VALUE_LENGTH`],
/// contains non-printable-ASCII bytes, or does not match the grammar of `kind`.
pub fn check_value(kind: TokenKind, value: &str) -> Result<(), ThemeError> {
    if value.is_empty() || value.len() > MAX_VALUE_LENGTH {
        return Err(ThemeError::InvalidValue(format!(
            "a token value must have 1 to {MAX_VALUE_LENGTH} characters"
        )));
    }
    if !value.bytes().all(|b| (0x20..=0x7e).contains(&b)) {
        return Err(ThemeError::InvalidValue(
            "a token value may only have printable ASCII characters".to_owned(),
        ));
    }
    if !matches_kind(kind, value) {
        return Err(ThemeError::InvalidValue(format!(
            "the value is not a {kind} the kit accepts"
        )));
    }
    Ok(())
}

/// Checks whether `value` passes the strict client-override grammar for the named design token
/// (contract section 18 rule 11).
///
/// The error message names `name` and never repeats `value`.
///
/// # Errors
///
/// Returns [`ThemeError::InvalidValue`] if `name` is not a listed token or `value` is rejected.
pub fn check_token_value(name: &str, value: &str) -> Result<(), ThemeError> {
    let Some(tok) = lookup(name) else {
        return Err(ThemeError::InvalidValue(format!(
            "{name:?} is not a design token"
        )));
    };
    if value.is_empty() || value.len() > MAX_VALUE_LENGTH {
        return Err(ThemeError::InvalidValue(format!(
            "the value of {name} must have 1 to {MAX_VALUE_LENGTH} characters"
        )));
    }
    if !value.bytes().all(|b| (0x20..=0x7e).contains(&b)) {
        return Err(ThemeError::InvalidValue(format!(
            "the value of {name} may only have printable ASCII characters"
        )));
    }
    if !matches_kind(tok.kind, value) {
        return Err(ThemeError::InvalidValue(format!(
            "the value of {name} is not a {} the kit accepts",
            tok.kind
        )));
    }
    Ok(())
}

fn matches_kind(kind: TokenKind, value: &str) -> bool {
    match kind {
        TokenKind::Color => is_color(value),
        TokenKind::Background => is_color(value) || is_gradient(value),
        TokenKind::Shadow => is_shadow(value),
        TokenKind::Length => is_length(value),
        TokenKind::Number => is_number(value),
        TokenKind::Font => is_font(value),
    }
}

/// A client's override of design token values (contract section 18 rule 9): `root` holds values
/// emitted on `:root` (the light value of a mode token, or any non-mode token), and `dark` holds
/// values emitted on `.dark` (mode tokens only).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThemeValues {
    /// Values emitted inside `:root { ... }`.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub root: BTreeMap<String, String>,
    /// Values emitted inside `.dark { ... }`.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub dark: BTreeMap<String, String>,
}

/// Alias for [`ThemeValues`] matching the Go `theme.Values` name.
pub type Values = ThemeValues;

impl ThemeValues {
    /// Reports whether the override sets no tokens at all.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.root.is_empty() && self.dark.is_empty()
    }

    /// Validates all token names, values, and light/dark pairing rules (contract section 18
    /// rule 11), returning every problem found (empty when valid).
    ///
    /// Problem messages name the offending token and never repeat its value.
    #[must_use]
    pub fn problems(&self) -> Vec<String> {
        let mut out = Vec::new();
        for (name, value) in &self.root {
            let Some(tok) = lookup(name) else {
                out.push(format!("{name:?} is not a design token"));
                continue;
            };
            if let Err(err) = check_token_value(name, value) {
                out.push(strip_theme_prefix(err));
                continue;
            }
            if tok.kind.is_mode() && !self.dark.contains_key(name) {
                out.push(format!(
                    "{name} is set for the light mode but not for the dark one"
                ));
            }
        }
        for (name, value) in &self.dark {
            let Some(tok) = lookup(name) else {
                out.push(format!("{name:?} is not a design token"));
                continue;
            };
            if !tok.kind.is_mode() {
                out.push(format!(
                    "{name} does not change with the mode: set it in root only"
                ));
                continue;
            }
            if let Err(err) = check_token_value(name, value) {
                out.push(strip_theme_prefix(err));
            }
        }
        out
    }

    /// Returns the first validation problem, or `None` when valid.
    #[must_use]
    pub fn problem(&self) -> Option<String> {
        self.problems().into_iter().next()
    }

    /// Emits the minimal, deterministic override stylesheet (`:root{...}\n` and/or `.dark{...}\n`),
    /// with declarations sorted by token name and empty rules omitted.
    ///
    /// Returns an empty string when [`Self::is_empty`] is `true`.
    ///
    /// # Errors
    ///
    /// Returns [`ThemeError::InvalidOverride`] if any token or value fails validation, so an
    /// unchecked value never becomes CSS.
    pub fn to_css(&self) -> Result<String, ThemeError> {
        if let Some(p) = self.problem() {
            return Err(ThemeError::InvalidOverride(p));
        }
        let mut out = String::new();
        write_rule(&mut out, ":root", &self.root);
        write_rule(&mut out, ".dark", &self.dark);
        Ok(out)
    }
}

fn write_rule(out: &mut String, selector: &str, values: &BTreeMap<String, String>) {
    if values.is_empty() {
        return;
    }
    out.push_str(selector);
    out.push('{');
    for (idx, (name, value)) in values.iter().enumerate() {
        if idx > 0 {
            out.push(';');
        }
        out.push_str(name);
        out.push(':');
        out.push_str(value);
    }
    out.push_str("}\n");
}

fn strip_theme_prefix(err: ThemeError) -> String {
    match err {
        ThemeError::InvalidValue(msg)
        | ThemeError::InvalidFile(msg)
        | ThemeError::InvalidOverride(msg) => msg,
    }
}

/// A client's override of the application's theme (contract section 18 rules 9–12): token values
/// for light and dark modes, plus an optional brand logo for the app shell.
///
/// Serializes in the client-setting JSON shape:
/// `{"tokens":{"root":{...},"dark":{...}},"brand":{"name":"...","logoUrl":"...","logoSvg":"","logoHeight":28}}`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClientTheme {
    /// Design token overrides (`root` and `dark`).
    #[serde(default)]
    pub tokens: ThemeValues,
    /// Optional brand logo override applied when the app shell has no brand of its own.
    #[serde(default)]
    pub brand: Brand,
}

impl ClientTheme {
    /// Reports whether both tokens and brand are empty.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.tokens.is_empty() && self.brand.is_empty()
    }

    /// Validates both token overrides and brand limits (contract section 18 rule 11), returning
    /// every problem found (empty when valid). Problem messages never repeat token or brand values.
    #[must_use]
    pub fn problems(&self) -> Vec<String> {
        let mut out = self.tokens.problems();
        let b = &self.brand;
        if b.name.chars().count() > MAX_BRAND_NAME_CHARS {
            out.push(format!(
                "the brand name has more than {MAX_BRAND_NAME_CHARS} characters"
            ));
        }
        if !b.logo_url.is_empty() && !is_valid_brand_url(&b.logo_url) {
            out.push(
                "the brand logo URL must be a local path or an absolute http or https URL"
                    .to_owned(),
            );
        }
        if !b.logo_svg.is_empty()
            && (b.logo_svg.len() > MAX_BRAND_LOGO_SVG || !b.logo_svg.contains("<svg"))
        {
            out.push(format!(
                "the brand logo SVG must contain <svg and have at most {MAX_BRAND_LOGO_SVG} bytes"
            ));
        }
        if b.logo_height < 0 || b.logo_height > MAX_BRAND_LOGO_HEIGHT {
            out.push(format!(
                "the brand logo height must be 0 to {MAX_BRAND_LOGO_HEIGHT}"
            ));
        }
        out
    }

    /// Returns the first validation problem, or `None` when valid.
    ///
    /// This signature plugs directly into `seroni_client_settings::Setting::with_rule`.
    #[must_use]
    pub fn problem(&self) -> Option<String> {
        self.problems().into_iter().next()
    }

    /// Validates the entire client theme (tokens and brand) and returns the override stylesheet.
    ///
    /// Returns `Ok(String::new())` when the theme is valid and sets no tokens (e.g. brand-only).
    ///
    /// # Errors
    ///
    /// Returns [`ThemeError::InvalidOverride`] if any token or brand field fails validation
    /// (one problem refuses the whole override).
    pub fn to_css(&self) -> Result<String, ThemeError> {
        if let Some(p) = self.problem() {
            return Err(ThemeError::InvalidOverride(p));
        }
        if self.tokens.is_empty() {
            return Ok(String::new());
        }
        self.tokens.to_css()
    }

    /// Fills `shell.brand` with this client's brand when the shell has no brand of its own and
    /// this client's brand specifies a logo or a name (contract section 18 rule 12).
    pub fn apply_brand(&self, shell: &mut AppShellProps) {
        if shell.brand.is_empty()
            && (!self.brand.name.is_empty()
                || !self.brand.logo_url.is_empty()
                || !self.brand.logo_svg.is_empty())
        {
            shell.brand = self.brand.clone();
        }
    }
}

/// Computes `(version12, quoted_etag32)` from a stylesheet's SHA-256 digest (contract section 4
/// and section 18 rule 10).
#[must_use]
pub(crate) fn css_version(css: &str) -> (String, String) {
    let digest = Sha256::digest(css.as_bytes());
    let hex_str = hex::encode(digest);
    (hex_str[..12].to_owned(), format!("\"{}\"", &hex_str[..32]))
}

fn is_valid_brand_url(s: &str) -> bool {
    if s.len() > MAX_BRAND_LOGO_URL {
        return false;
    }
    if s.bytes().any(|b| b <= 0x20 || b == 0x7f) {
        return false;
    }
    if is_local_path(s) {
        return true;
    }
    let Ok(u) = Url::parse(s) else {
        return false;
    };
    if u.scheme() != "http" && u.scheme() != "https" {
        return false;
    }
    if !u.host_str().is_some_and(|h| !h.is_empty()) {
        return false;
    }
    if !u.username().is_empty() || u.password().is_some() {
        return false;
    }
    // Reject empty userinfo like `https://@example.org/logo.png` as well.
    if let Some(after_scheme) = s.split_once("://").map(|(_, rest)| rest) {
        let authority_end = after_scheme
            .find(['/', '?', '#'])
            .unwrap_or(after_scheme.len());
        if after_scheme[..authority_end].contains('@') {
            return false;
        }
    }
    true
}

// ---------------------------------------------------------------------------
// Strict value grammar (contract section 18 rule 11)
// ---------------------------------------------------------------------------

fn is_unsigned_decimal(s: &str) -> bool {
    if s.is_empty() {
        return false;
    }
    if let Some(frac) = s.strip_prefix('.') {
        return !frac.is_empty() && frac.bytes().all(|b| b.is_ascii_digit());
    }
    if let Some((int, frac)) = s.split_once('.') {
        return !int.is_empty()
            && int.bytes().all(|b| b.is_ascii_digit())
            && !frac.is_empty()
            && frac.bytes().all(|b| b.is_ascii_digit());
    }
    s.bytes().all(|b| b.is_ascii_digit())
}

fn is_hex_color(s: &str) -> bool {
    let Some(hex) = s.strip_prefix('#') else {
        return false;
    };
    matches!(hex.len(), 3 | 4 | 6 | 8) && hex.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_component(s: &str) -> bool {
    if s == "none" {
        return true;
    }
    let s = s
        .strip_prefix('+')
        .or_else(|| s.strip_prefix('-'))
        .unwrap_or(s);
    let s = s
        .strip_suffix('%')
        .or_else(|| s.strip_suffix("deg"))
        .or_else(|| s.strip_suffix("rad"))
        .or_else(|| s.strip_suffix("grad"))
        .or_else(|| s.strip_suffix("turn"))
        .unwrap_or(s);
    is_unsigned_decimal(s)
}

fn color_fields(s: &str) -> impl Iterator<Item = &str> {
    s.split([' ', ',']).filter(|part| !part.is_empty())
}

fn is_color(v: &str) -> bool {
    if v == "transparent" || is_hex_color(v) {
        return true;
    }
    let Some((func, rest)) = v.split_once('(') else {
        return false;
    };
    let Some(inner) = rest.strip_suffix(')') else {
        return false;
    };
    if !matches!(
        func,
        "rgb" | "rgba" | "hsl" | "hsla" | "oklch" | "oklab" | "lab" | "lch"
    ) {
        return false;
    }
    if inner.contains('(') || inner.contains(')') {
        return false;
    }
    if let Some((main, alpha)) = inner.split_once('/') {
        let main_parts: Vec<&str> = color_fields(main).collect();
        let alpha_parts: Vec<&str> = color_fields(alpha).collect();
        main_parts.len() == 3
            && alpha_parts.len() == 1
            && main_parts.into_iter().chain(alpha_parts).all(is_component)
    } else {
        let parts: Vec<&str> = color_fields(inner).collect();
        matches!(parts.len(), 3 | 4) && parts.into_iter().all(is_component)
    }
}

/// Splits ASCII `s` on `sep` outside parentheses; returns `None` if parentheses are unbalanced.
fn split_top(s: &str, sep: u8) -> Option<Vec<&str>> {
    let mut out = Vec::new();
    let mut depth: i32 = 0;
    let mut start = 0;
    for (i, &b) in s.as_bytes().iter().enumerate() {
        match b {
            b'(' => depth += 1,
            b')' => {
                depth -= 1;
                if depth < 0 {
                    return None;
                }
            }
            c if c == sep && depth == 0 => {
                out.push(&s[start..i]);
                start = i + 1;
            }
            _ => {}
        }
    }
    if depth != 0 {
        return None;
    }
    out.push(&s[start..]);
    Some(out)
}

fn is_angle(s: &str) -> bool {
    let Some(num) = s.strip_suffix("deg") else {
        return false;
    };
    let num = num
        .strip_prefix('+')
        .or_else(|| num.strip_prefix('-'))
        .unwrap_or(num);
    is_unsigned_decimal(num)
}

fn is_side(s: &str) -> bool {
    let Some(rest) = s.strip_prefix("to ") else {
        return false;
    };
    let mut parts = rest.split(' ');
    let is_dir = |w: &str| matches!(w, "left" | "right" | "top" | "bottom");
    let Some(first) = parts.next() else {
        return false;
    };
    if !is_dir(first) {
        return false;
    }
    match parts.next() {
        None => true,
        Some(second) => is_dir(second) && parts.next().is_none(),
    }
}

fn is_percent(s: &str) -> bool {
    s.strip_suffix('%').is_some_and(is_unsigned_decimal)
}

fn is_gradient(v: &str) -> bool {
    let Some(inner) = v
        .strip_prefix("linear-gradient(")
        .and_then(|s| s.strip_suffix(')'))
    else {
        return false;
    };
    let Some(parts) = split_top(inner, b',') else {
        return false;
    };
    if parts.len() < 3 || parts.len() > 6 {
        return false;
    }
    let dir = parts[0].trim();
    if !is_angle(dir) && !is_side(dir) {
        return false;
    }
    for stop in &parts[1..] {
        let stop = stop.trim();
        if is_color(stop) {
            continue;
        }
        let Some((color, pct)) = stop.rsplit_once(' ') else {
            return false;
        };
        if !is_percent(pct) || !is_color(color) {
            return false;
        }
    }
    true
}

fn strip_length_unit(s: &str) -> Option<&str> {
    s.strip_suffix("px")
        .or_else(|| s.strip_suffix("rem"))
        .or_else(|| s.strip_suffix("em"))
}

fn is_signed_length(v: &str) -> bool {
    if v == "0" {
        return true;
    }
    let rest = v.strip_prefix('-').unwrap_or(v);
    strip_length_unit(rest).is_some_and(is_unsigned_decimal)
}

fn is_shadow(v: &str) -> bool {
    if v == "none" {
        return true;
    }
    let Some(shadows) = split_top(v, b',') else {
        return false;
    };
    if shadows.len() > 4 {
        return false;
    }
    for sh in shadows {
        let Some(words) = split_top(sh.trim(), b' ') else {
            return false;
        };
        let words = if words.first() == Some(&"inset") {
            &words[1..]
        } else {
            &words[..]
        };
        if words.len() < 3 || words.len() > 5 {
            return false;
        }
        let Some((last, lengths)) = words.split_last() else {
            return false;
        };
        if !is_color(last) || !lengths.iter().all(|w| is_signed_length(w)) {
            return false;
        }
    }
    true
}

fn is_length(v: &str) -> bool {
    if v == "0" {
        return true;
    }
    let Some(num) = strip_length_unit(v) else {
        return false;
    };
    is_unsigned_decimal(num)
        && num
            .parse::<f64>()
            .is_ok_and(|n| n.is_finite() && n < 10_000.0)
}

fn is_number(v: &str) -> bool {
    is_unsigned_decimal(v) && v.parse::<f64>().is_ok_and(|n| n.is_finite() && n < 100.0)
}

fn is_quoted_family(f: &str) -> bool {
    let Some(inner) = f.strip_prefix('"').and_then(|s| s.strip_suffix('"')) else {
        return false;
    };
    (1..=64).contains(&inner.len())
        && inner
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b' ' | b'_' | b'-'))
}

fn is_words_family(f: &str) -> bool {
    let words: Vec<&str> = f.split(' ').collect();
    if words.is_empty() || words.len() > 4 {
        return false;
    }
    words.iter().all(|w| {
        let mut bs = w.bytes();
        bs.next().is_some_and(|b| b.is_ascii_alphabetic())
            && bs.all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })
}

fn is_font(v: &str) -> bool {
    let families: Vec<&str> = v.split(',').collect();
    if families.len() > 8 {
        return false;
    }
    for (i, &raw) in families.iter().enumerate() {
        let f = if i > 0 {
            raw.strip_prefix(' ').unwrap_or(raw)
        } else {
            raw
        };
        if !is_quoted_family(f) && !is_words_family(f) {
            return false;
        }
    }
    true
}

// ---------------------------------------------------------------------------
// Application theme file checker (contract section 18 rule 7)
// ---------------------------------------------------------------------------

/// Validates an application's CSS theme file (contract section 18 rule 7).
///
/// Allows at most one `:root` rule and one `.dark` rule (plus CSS comments), containing only
/// custom-property declarations for listed tokens, each token at most once per rule, with
/// non-mode tokens only in `:root` and every mode token set in `:root` also set in `.dark`.
/// Values may use arbitrary CSS (`var()`, `color-mix()`, etc.) up to [`MAX_FILE_VALUE_LENGTH`]
/// bytes, without `<`, `\`, `@`, `!`, `{`, `/*`, or unbalanced quotes/parentheses.
///
/// # Errors
///
/// Returns [`ThemeError::InvalidFile`] naming the line and rule that failed.
pub fn check_file(css: impl AsRef<[u8]>) -> Result<(), ThemeError> {
    let text = str::from_utf8(css.as_ref()).map_err(|_| {
        ThemeError::InvalidFile("line 1: theme file must be valid UTF-8".to_owned())
    })?;
    let mut p = FileParser {
        s: text,
        i: 0,
        line: 1,
    };
    let mut rules: BTreeMap<&'static str, BTreeSet<String>> = BTreeMap::new();
    loop {
        p.space()?;
        if p.done() {
            break;
        }
        let at = p.line;
        let selector = p.selector()?;
        if rules.contains_key(selector) {
            return Err(ThemeError::InvalidFile(format!(
                "line {at}: {selector} appears twice; give each rule once"
            )));
        }
        let names = p.declarations(selector)?;
        rules.insert(selector, names);
    }
    if let Some(root_names) = rules.get(":root") {
        let dark_names = rules.get(".dark");
        for name in root_names {
            if let Some(tok) = lookup(name)
                && tok.kind.is_mode()
                && !dark_names.is_some_and(|d| d.contains(name))
            {
                return Err(ThemeError::InvalidFile(format!(
                    "{name} is set on :root but not on .dark: a light value without a dark one shows in dark mode too"
                )));
            }
        }
    }
    Ok(())
}

struct FileParser<'a> {
    s: &'a str,
    i: usize,
    line: usize,
}

impl FileParser<'_> {
    const fn done(&self) -> bool {
        self.i >= self.s.len()
    }

    fn current_byte(&self) -> u8 {
        self.s.as_bytes()[self.i]
    }

    fn advance(&mut self, n: usize) {
        let slice = &self.s.as_bytes()[self.i..self.i + n];
        self.line += slice.iter().filter(|&&b| b == b'\n').count();
        self.i += n;
    }

    fn space(&mut self) -> Result<(), ThemeError> {
        while !self.done() {
            let c = self.current_byte();
            if matches!(c, b' ' | b'\t' | b'\n' | b'\r' | 0x0c) {
                self.advance(1);
            } else if self.s[self.i..].starts_with("/*") {
                let Some(end) = self.s[self.i + 2..].find("*/") else {
                    return Err(ThemeError::InvalidFile(format!(
                        "line {}: a comment is not closed",
                        self.line
                    )));
                };
                self.advance(end + 4);
            } else {
                return Ok(());
            }
        }
        Ok(())
    }

    fn selector(&mut self) -> Result<&'static str, ThemeError> {
        let start = self.i;
        let at = self.line;
        while !self.done() && self.current_byte() != b'{' {
            match self.current_byte() {
                b'@' => {
                    return Err(ThemeError::InvalidFile(format!(
                        "line {}: at-rules are not allowed in a theme",
                        self.line
                    )));
                }
                b'}' | b';' => {
                    return Err(ThemeError::InvalidFile(format!(
                        "line {}: expected :root {{ or .dark {{",
                        self.line
                    )));
                }
                _ => self.advance(1),
            }
        }
        if self.done() {
            return Err(ThemeError::InvalidFile(format!(
                "line {at}: expected :root {{ or .dark {{"
            )));
        }
        let sel = self.s[start..self.i].trim();
        self.advance(1);
        match sel {
            ":root" => Ok(":root"),
            ".dark" => Ok(".dark"),
            _ => Err(ThemeError::InvalidFile(format!(
                "line {at}: the selector {sel:?} is not allowed: a theme has only :root and .dark"
            ))),
        }
    }

    fn declarations(&mut self, selector: &str) -> Result<BTreeSet<String>, ThemeError> {
        let mut names = BTreeSet::new();
        loop {
            self.space()?;
            if self.done() {
                return Err(ThemeError::InvalidFile(format!(
                    "line {}: the {selector} rule is not closed",
                    self.line
                )));
            }
            if self.current_byte() == b'}' {
                self.advance(1);
                return Ok(names);
            }
            let at = self.line;
            let name = self.name()?;
            let Some(tok) = lookup(&name) else {
                return Err(ThemeError::InvalidFile(format!(
                    "line {at}: {name} is not a design token"
                )));
            };
            if names.contains(&name) {
                return Err(ThemeError::InvalidFile(format!(
                    "line {at}: {name} is set twice in {selector}"
                )));
            }
            if selector == ".dark" && !tok.kind.is_mode() {
                return Err(ThemeError::InvalidFile(format!(
                    "line {at}: {name} does not change with the mode: set it on :root only"
                )));
            }
            self.value(&name)?;
            names.insert(name);
        }
    }

    fn name(&mut self) -> Result<String, ThemeError> {
        let start = self.i;
        while !self.done() && !matches!(self.current_byte(), b':' | b';' | b'}') {
            self.advance(1);
        }
        let name = self.s[start..self.i].trim();
        if self.done() || self.current_byte() != b':' {
            return Err(ThemeError::InvalidFile(format!(
                "line {}: expected a declaration (--token: value)",
                self.line
            )));
        }
        if !name.starts_with("--") {
            return Err(ThemeError::InvalidFile(format!(
                "line {}: {name:?} is not a custom property: a theme sets design tokens only",
                self.line
            )));
        }
        self.advance(1);
        Ok(name.to_owned())
    }

    fn value(&mut self, name: &str) -> Result<(), ThemeError> {
        let start = self.i;
        let at = self.line;
        let mut depth: i32 = 0;
        let mut quote: u8 = 0;
        loop {
            if self.done() {
                return Err(ThemeError::InvalidFile(format!(
                    "line {at}: the value of {name} is not closed"
                )));
            }
            let c = self.current_byte();
            if matches!(c, b'<' | b'\\' | b'@' | b'!' | b'{') {
                return Err(ThemeError::InvalidFile(format!(
                    "line {}: the value of {name} has {:?}, which a theme value may not have",
                    self.line,
                    char::from(c)
                )));
            } else if quote != 0 {
                if c == quote {
                    quote = 0;
                } else if c == b'\n' {
                    return Err(ThemeError::InvalidFile(format!(
                        "line {at}: a quote in the value of {name} is not closed"
                    )));
                }
            } else if c == b'"' || c == b'\'' {
                quote = c;
            } else if c == b'(' {
                depth += 1;
            } else if c == b')' {
                depth -= 1;
                if depth < 0 {
                    return Err(ThemeError::InvalidFile(format!(
                        "line {}: the parentheses of {name} do not balance",
                        self.line
                    )));
                }
            } else if c == b'}' && depth > 0 {
                return Err(ThemeError::InvalidFile(format!(
                    "line {}: the parentheses of {name} do not balance",
                    self.line
                )));
            } else if (c == b';' || c == b'}') && depth == 0 {
                let v = self.s[start..self.i].trim();
                if v.is_empty() || v.len() > MAX_FILE_VALUE_LENGTH {
                    return Err(ThemeError::InvalidFile(format!(
                        "line {at}: the value of {name} must have 1 to {MAX_FILE_VALUE_LENGTH} characters"
                    )));
                }
                if v.contains("/*") {
                    return Err(ThemeError::InvalidFile(format!(
                        "line {at}: a comment inside the value of {name}"
                    )));
                }
                if c == b';' {
                    self.advance(1);
                }
                return Ok(());
            }
            self.advance(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_loaded_and_lookup_works() {
        assert_eq!(tokens().len(), 164);
        let primary = lookup("--primary").unwrap();
        assert_eq!(primary.kind, TokenKind::Color);
        assert_eq!(primary.group, "semantic");
        assert!(primary.kind.is_mode());

        let radius = lookup("--radius-md").unwrap();
        assert_eq!(radius.kind, TokenKind::Length);
        assert!(!radius.kind.is_mode());

        assert!(lookup("--nonexistent").is_none());
    }

    #[test]
    fn css_is_sorted_and_omits_empty_rules() {
        let mut v = ThemeValues::default();
        v.root.insert("--ring".to_owned(), "#000".to_owned());
        v.root.insert("--background".to_owned(), "#fff".to_owned());
        v.dark.insert("--ring".to_owned(), "#fff".to_owned());
        v.dark.insert("--background".to_owned(), "#000".to_owned());
        assert_eq!(
            v.to_css().unwrap(),
            ":root{--background:#fff;--ring:#000}\n.dark{--background:#000;--ring:#fff}\n"
        );

        let mut single = ThemeValues::default();
        single
            .root
            .insert("--radius-md".to_owned(), "4px".to_owned());
        assert_eq!(single.to_css().unwrap(), ":root{--radius-md:4px}\n");
    }

    #[test]
    fn refused_override_returns_err_without_repeating_value() {
        let mut v = ThemeValues::default();
        v.root
            .insert("--primary".to_owned(), "red;}body{display:none".to_owned());
        let err = v.to_css().unwrap_err();
        assert!(err.to_string().contains("--primary"));
        assert!(!err.to_string().contains("display:none"));
    }

    #[test]
    fn file_error_names_line_and_token() {
        let err = check_file(":root {\n  --radius-md: 6px;\n  --primray: #000;\n}\n").unwrap_err();
        let msg = err.to_string();
        assert!(msg.contains("line 3"), "got {msg}");
        assert!(msg.contains("--primray"), "got {msg}");
    }
}
