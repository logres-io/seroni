//! Language and message-catalog support for the FlowCatalyst server-rendered UI kit
//! (`docs/contracts/i18n.md`).
//!
//! Provides flat JSON message catalogs, layered lookup with BCP-47 fallback (`tag` -> `language`
//! -> `"en"`), `{placeholder}` formatting with `{{`/`}}` escaping, CLDR cardinal plural categories
//! for `en`, `af`, and `zu`, validation error translation, and per-request locale resolution.

pub mod resolve;

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::{self, Display};
use std::fs;
use std::io;
use std::path::Path;
use std::sync::{Arc, OnceLock};

use serde_json::{Map, Value};
use thiserror::Error;

pub use resolve::{LocaleConfig, LocaleResolver, parse_accept_language};

/// Source language, default locale, and ultimate fallback for every message.
pub const DEFAULT_LOCALE: &str = "en";

const PLURAL_CATEGORIES: [&str; 6] = ["zero", "one", "two", "few", "many", "other"];

const KIT_EN_JSON: &[u8] = include_bytes!("../messages/en.json");
const KIT_AF_JSON: &[u8] = include_bytes!("../messages/af.json");

/// Errors produced when parsing or loading message catalogs.
#[derive(Debug, Error)]
pub enum I18nError {
    /// The catalog JSON was invalid or violated contract constraints.
    #[error("i18n: {0}")]
    InvalidCatalog(String),
    /// Reading a catalog directory or file from disk failed.
    #[error("i18n: {0}")]
    Io(#[from] io::Error),
}

/// Named arguments passed when formatting a message.
pub type Args = BTreeMap<String, String>;

/// Convenience helper to construct [`Args`] from `(key, value)` pairs.
#[must_use]
pub fn args<K, V, I>(items: I) -> Args
where
    K: Into<String>,
    V: Display,
    I: IntoIterator<Item = (K, V)>,
{
    items
        .into_iter()
        .map(|(k, v)| (k.into(), v.to_string()))
        .collect()
}

/// One catalog entry: either a single text template or a CLDR plural map (always containing `"other"`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Message {
    /// A non-plural message template.
    Text(String),
    /// A plural message keyed by CLDR cardinal category (`zero`, `one`, `two`, `few`, `many`, `other`).
    Plural(BTreeMap<String, String>),
}

/// One language's messages, keyed by message key (`[a-z0-9]+(\.[A-Za-z0-9_-]+)+`).
pub type Catalog = BTreeMap<String, Message>;

/// One source of catalogs: canonical BCP-47 language tag to [`Catalog`].
pub type Layer = BTreeMap<String, Catalog>;

/// Parses a single catalog file (JSON object mapping message keys to strings or plural objects).
///
/// # Errors
///
/// Returns [`I18nError::InvalidCatalog`] on invalid JSON, invalid keys, unknown plural categories,
/// or a plural object missing `"other"`.
pub fn parse_catalog(data: &[u8]) -> Result<Catalog, I18nError> {
    let raw: Map<String, Value> = serde_json::from_slice(data)
        .map_err(|e| I18nError::InvalidCatalog(format!("catalog is not a JSON object: {e}")))?;

    let mut catalog = Catalog::new();
    for (key, value) in raw {
        if !is_valid_key(&key) {
            return Err(I18nError::InvalidCatalog(format!(
                "invalid message key {key:?}"
            )));
        }
        match value {
            Value::String(s) => {
                catalog.insert(key, Message::Text(s));
            }
            Value::Object(obj) => {
                let mut plural = BTreeMap::new();
                for (cat, v) in obj {
                    if !PLURAL_CATEGORIES.contains(&cat.as_str()) {
                        return Err(I18nError::InvalidCatalog(format!(
                            "message {key:?}: {cat:?} is not a plural category"
                        )));
                    }
                    let Value::String(text) = v else {
                        return Err(I18nError::InvalidCatalog(format!(
                            "message {key:?}: plural entry {cat:?} must be a string"
                        )));
                    };
                    plural.insert(cat, text);
                }
                if !plural.contains_key("other") {
                    return Err(I18nError::InvalidCatalog(format!(
                        "plural message {key:?} has no \"other\""
                    )));
                }
                catalog.insert(key, Message::Plural(plural));
            }
            Value::Null | Value::Bool(_) | Value::Number(_) | Value::Array(_) => {
                return Err(I18nError::InvalidCatalog(format!(
                    "message {key:?} must be a string or a plural object of strings"
                )));
            }
        }
    }
    Ok(catalog)
}

/// Loads every `<tag>.json` file in `dir` as a [`Layer`].
///
/// # Errors
///
/// Returns [`I18nError`] on I/O or catalog parse errors.
pub fn load_dir(dir: &Path) -> Result<Layer, I18nError> {
    let mut layer = Layer::new();
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            continue;
        }
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        let Some(tag) = name.strip_suffix(".json") else {
            continue;
        };
        let bytes = fs::read(entry.path())?;
        let catalog =
            parse_catalog(&bytes).map_err(|e| I18nError::InvalidCatalog(format!("{name}: {e}")))?;
        layer.insert(normalize_tag(tag), catalog);
    }
    Ok(layer)
}

static KIT_LAYER: OnceLock<Layer> = OnceLock::new();
static KIT_BUNDLE: OnceLock<Bundle> = OnceLock::new();

/// Returns the embedded UI-kit message catalogs (`en`, `af`).
#[must_use]
#[expect(
    clippy::expect_used,
    reason = "embedded ui-kit message catalogs are validated at build/test time"
)]
pub fn kit_catalogs() -> &'static Layer {
    KIT_LAYER.get_or_init(|| {
        let mut layer = Layer::new();
        layer.insert(
            "en".to_owned(),
            parse_catalog(KIT_EN_JSON).expect("embedded ui-kit en.json must be valid"),
        );
        layer.insert(
            "af".to_owned(),
            parse_catalog(KIT_AF_JSON).expect("embedded ui-kit af.json must be valid"),
        );
        layer
    })
}

/// Returns the [`Bundle`] containing only the embedded UI-kit messages.
#[must_use]
pub fn kit() -> &'static Bundle {
    KIT_BUNDLE.get_or_init(|| Bundle::new(vec![kit_catalogs().clone()]))
}

type MissingHook = Arc<dyn Fn(&str, &str) + Send + Sync>;

/// Layered message catalogs (base first; later layers override earlier ones within a tag).
#[derive(Clone)]
pub struct Bundle {
    layers: Vec<Layer>,
    missing: Option<MissingHook>,
}

impl fmt::Debug for Bundle {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Bundle")
            .field("layers", &self.layers.len())
            .field("languages", &self.languages())
            .finish()
    }
}

impl Bundle {
    /// Creates a bundle from layers (base first, overrides last).
    #[must_use]
    pub fn new(layers: Vec<Layer>) -> Self {
        let normalized = layers
            .into_iter()
            .map(|layer| {
                layer
                    .into_iter()
                    .map(|(tag, cat)| (normalize_tag(&tag), cat))
                    .collect()
            })
            .collect();
        Self {
            layers: normalized,
            missing: None,
        }
    }

    /// Returns a new bundle with `layer` stacked on top of existing layers.
    #[must_use]
    pub fn with_layer(&self, layer: Layer) -> Self {
        let mut layers = self.layers.clone();
        let norm: Layer = layer
            .into_iter()
            .map(|(tag, cat)| (normalize_tag(&tag), cat))
            .collect();
        layers.push(norm);
        Self {
            layers,
            missing: self.missing.clone(),
        }
    }

    /// Returns a new bundle that invokes `hook(locale, key)` whenever a lookup misses every catalog.
    #[must_use]
    pub fn on_missing(&self, hook: impl Fn(&str, &str) + Send + Sync + 'static) -> Self {
        Self {
            layers: self.layers.clone(),
            missing: Some(Arc::new(hook)),
        }
    }

    /// Returns all language tags present in any layer, sorted.
    #[must_use]
    pub fn languages(&self) -> Vec<String> {
        let mut set = BTreeSet::new();
        for layer in &self.layers {
            for tag in layer.keys() {
                set.insert(tag.clone());
            }
        }
        set.into_iter().collect()
    }

    fn find(&self, locale: &str, key: &str) -> Option<(&Message, String)> {
        for tag in fallback_steps(locale) {
            for layer in self.layers.iter().rev() {
                if let Some(msg) = layer.get(&tag).and_then(|c| c.get(key)) {
                    return Some((msg, language(&tag).to_owned()));
                }
            }
        }
        None
    }

    /// Reports whether any catalog has `key` for `locale` or its fallbacks.
    #[must_use]
    pub fn has(&self, locale: &str, key: &str) -> bool {
        self.find(locale, key).is_some()
    }

    /// Looks up `key` in `locale` with `args`, returning `(rendered, found)`.
    /// When not found, returns `(key.to_owned(), false)`.
    #[must_use]
    pub fn lookup(&self, locale: &str, key: &str, args: &Args) -> (String, bool) {
        self.lookup_inner(locale, key, args, false)
    }

    fn lookup_inner(&self, locale: &str, key: &str, args: &Args, strict: bool) -> (String, bool) {
        let Some((msg, lang)) = self.find(locale, key) else {
            if let Some(hook) = &self.missing {
                hook(locale, key);
            }
            return (key.to_owned(), false);
        };
        let template = match msg {
            Message::Text(t) => t.as_str(),
            Message::Plural(forms) => {
                let cat = args
                    .get("count")
                    .map_or("other", |c| plural_category(&lang, c));
                forms
                    .get(cat)
                    .or_else(|| forms.get("other"))
                    .map_or("", String::as_str)
            }
        };
        if strict {
            for name in placeholders(template) {
                if !args.contains_key(&name) {
                    return (key.to_owned(), false);
                }
            }
        }
        (format_message(template, args), true)
    }

    /// Renders `key` in `locale` with `args`, falling back to `key` if missing.
    #[must_use]
    pub fn message(&self, locale: &str, key: &str, args: &Args) -> String {
        self.lookup(locale, key, args).0
    }

    /// Renders `key` in `locale` with no arguments.
    #[must_use]
    pub fn text(&self, locale: &str, key: &str) -> String {
        self.lookup(locale, key, &Args::new()).0
    }

    /// Renders a validation error (`validation.<code>`) in `locale`, falling back to `fallback_message`
    /// if the key is missing or any required placeholder is absent from `params` (contract section 4).
    #[must_use]
    pub fn validation(
        &self,
        locale: &str,
        code: &str,
        params: &Args,
        fallback_message: &str,
    ) -> String {
        let key = format!("validation.{code}");
        let (rendered, ok) = self.lookup_inner(locale, &key, params, true);
        if ok {
            rendered
        } else {
            fallback_message.to_owned()
        }
    }
}

/// Request-scoped localization context (locale + message bundle), suitable for `http::Extensions`
/// and UI rendering.
#[derive(Debug, Clone)]
pub struct Localizer {
    locale: String,
    bundle: Arc<Bundle>,
}

impl Default for Localizer {
    fn default() -> Self {
        Self::new(DEFAULT_LOCALE, Arc::new(kit().clone()))
    }
}

impl Localizer {
    /// Creates a localizer for `locale` and `bundle`.
    #[must_use]
    pub fn new(locale: &str, bundle: Arc<Bundle>) -> Self {
        let norm = normalize_tag(locale);
        let locale = if norm.is_empty() {
            DEFAULT_LOCALE.to_owned()
        } else {
            norm
        };
        Self { locale, bundle }
    }

    /// Creates a localizer backed by the embedded UI-kit bundle for `locale`.
    #[must_use]
    pub fn kit_for(locale: &str) -> Self {
        Self::new(locale, Arc::new(kit().clone()))
    }

    /// Returns the resolved canonical BCP-47 locale tag.
    #[must_use]
    pub fn locale(&self) -> &str {
        &self.locale
    }

    /// Returns the underlying bundle.
    #[must_use]
    pub fn bundle(&self) -> &Bundle {
        &self.bundle
    }

    /// Translates `key` with no arguments.
    #[must_use]
    pub fn t(&self, key: &str) -> String {
        self.bundle.text(&self.locale, key)
    }

    /// Translates `key` with `args`.
    #[must_use]
    pub fn t_args(&self, key: &str, args: &Args) -> String {
        self.bundle.message(&self.locale, key, args)
    }

    /// Reports whether `key` exists in the bundle for this locale or a fallback.
    #[must_use]
    pub fn has(&self, key: &str) -> bool {
        self.bundle.has(&self.locale, key)
    }

    /// Translates a field validation error (`validation.<code>`) with fallback to `fallback_message`.
    #[must_use]
    pub fn validation(&self, code: &str, params: &Args, fallback_message: &str) -> String {
        self.bundle
            .validation(&self.locale, code, params, fallback_message)
    }
}

fn fallback_steps(locale: &str) -> Vec<String> {
    let tag = normalize_tag(locale);
    let mut out = Vec::with_capacity(3);
    if !tag.is_empty() {
        let lang = language(&tag).to_owned();
        out.push(tag.clone());
        if lang != tag {
            out.push(lang);
        }
    }
    if !out.iter().any(|t| t == DEFAULT_LOCALE) {
        out.push(DEFAULT_LOCALE.to_owned());
    }
    out
}

/// Replaces `{name}` placeholders using `args`; leaves missing placeholders intact;
/// decodes `{{` and `}}` to literal `{` and `}`.
#[must_use]
pub fn format_message(text: &str, args: &Args) -> String {
    if !text.contains(['{', '}']) {
        return text.to_owned();
    }
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'{' && i + 1 < bytes.len() && bytes[i + 1] == b'{' {
            out.push('{');
            i += 2;
            continue;
        }
        if bytes[i] == b'}' && i + 1 < bytes.len() && bytes[i + 1] == b'}' {
            out.push('}');
            i += 2;
            continue;
        }
        if bytes[i] == b'{'
            && let Some(rel_end) = text[i..].find('}')
        {
            let name = &text[i + 1..i + rel_end];
            if is_valid_placeholder_name(name) {
                if let Some(val) = args.get(name) {
                    out.push_str(val);
                } else {
                    out.push_str(&text[i..=i + rel_end]);
                }
                i += rel_end + 1;
                continue;
            }
        }
        let ch = text[i..].chars().next().unwrap_or_default();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Returns the sorted, deduplicated placeholder names referenced by `text`
/// (`{{` and `}}` are escaped literals, not placeholders).
#[must_use]
pub fn placeholders(text: &str) -> Vec<String> {
    let bytes = text.as_bytes();
    let mut set = BTreeSet::new();
    let mut i = 0;
    while i < bytes.len() {
        if (bytes[i] == b'{' && i + 1 < bytes.len() && bytes[i + 1] == b'{')
            || (bytes[i] == b'}' && i + 1 < bytes.len() && bytes[i + 1] == b'}')
        {
            i += 2;
            continue;
        }
        if bytes[i] == b'{'
            && let Some(rel_end) = text[i..].find('}')
        {
            let name = &text[i + 1..i + rel_end];
            if is_valid_placeholder_name(name) {
                set.insert(name.to_owned());
                i += rel_end + 1;
                continue;
            }
        }
        let ch = text[i..].chars().next().unwrap_or_default();
        i += ch.len_utf8();
    }
    set.into_iter().collect()
}

/// Returns the CLDR cardinal plural category (`"one"` or `"other"`) of `count` (plain decimal text)
/// for `lang`:
/// - `en` (and any unknown language): `one` when `i == 1` and `v == 0`
/// - `af`: `one` when `n == 1`
/// - `zu`: `one` when `i == 0` or `n == 1`
///
/// Non-decimal input returns `"other"`.
#[must_use]
pub fn plural_category(lang: &str, count: &str) -> &'static str {
    let Some((integer, frac)) = parse_decimal_operands(count) else {
        return "other";
    };
    let is_one = integer == "1" && frac.bytes().all(|b| b == b'0');
    match lang.to_ascii_lowercase().as_str() {
        "af" => {
            if is_one {
                "one"
            } else {
                "other"
            }
        }
        "zu" => {
            if integer == "0" || is_one {
                "one"
            } else {
                "other"
            }
        }
        _ => {
            if integer == "1" && frac.is_empty() {
                "one"
            } else {
                "other"
            }
        }
    }
}

fn parse_decimal_operands(raw: &str) -> Option<(&str, &str)> {
    let s = raw.trim();
    let s = s
        .strip_prefix('+')
        .or_else(|| s.strip_prefix('-'))
        .unwrap_or(s);
    if s.is_empty() {
        return None;
    }
    let (int_part, frac_part) = match s.split_once('.') {
        Some((i, f)) => {
            if i.is_empty() || f.is_empty() {
                return None;
            }
            (i, f)
        }
        None => (s, ""),
    };
    if !int_part.bytes().all(|b| b.is_ascii_digit())
        || !frac_part.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let trimmed = int_part.trim_start_matches('0');
    let integer = if trimmed.is_empty() { "0" } else { trimmed };
    Some((integer, frac_part))
}

/// Normalizes a BCP-47 language tag to canonical case (`language` lower, 4-letter script Title,
/// 2-letter region UPPER; `_` treated as `-`). Returns `""` if malformed.
#[must_use]
pub fn normalize_tag(tag: &str) -> String {
    let replaced = tag.trim().replace('_', "-");
    if replaced.is_empty() {
        return String::new();
    }
    let mut parts = Vec::new();
    for (idx, p) in replaced.split('-').enumerate() {
        if p.is_empty() || p.len() > 8 || !p.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return String::new();
        }
        if idx == 0 {
            if p.len() < 2 || p.len() > 3 || !p.bytes().all(|b| b.is_ascii_alphabetic()) {
                return String::new();
            }
            parts.push(p.to_ascii_lowercase());
            continue;
        }
        if p.len() == 2 && p.bytes().all(|b| b.is_ascii_alphabetic()) {
            parts.push(p.to_ascii_uppercase());
        } else if p.len() == 4 && p.bytes().all(|b| b.is_ascii_alphabetic()) {
            let mut s = p.to_ascii_lowercase();
            if let Some(first) = s.get_mut(0..1) {
                first.make_ascii_uppercase();
            }
            parts.push(s);
        } else {
            parts.push(p.to_ascii_lowercase());
        }
    }
    parts.join("-")
}

/// Returns the primary language subtag of a tag (`"af"` for `"af-ZA"`).
#[must_use]
pub fn language(tag: &str) -> &str {
    tag.split_once('-').map_or(tag, |(lang, _)| lang)
}

fn is_valid_key(key: &str) -> bool {
    let mut segments = key.split('.');
    let Some(first) = segments.next() else {
        return false;
    };
    if first.is_empty()
        || !first
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    {
        return false;
    }
    let mut count = 0_usize;
    for seg in segments {
        if seg.is_empty()
            || !seg
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return false;
        }
        count += 1;
    }
    count > 0
}

fn is_valid_placeholder_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.is_empty() || !bytes[0].is_ascii_alphabetic() {
        return false;
    }
    bytes[1..].iter().all(u8::is_ascii_alphanumeric)
}
