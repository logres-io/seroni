//! Safe HTML construction, escaping, attribute validation, URL sanitization, and render context
//! (`docs/contracts/server-rendered-ui.md` section 3).

use std::collections::BTreeMap;
use std::fmt;

use serde::de::{self, MapAccess, Visitor};
use serde::{Deserialize, Deserializer};
use seroni_i18n::{Args, Localizer};

/// Default icon sprite path used by UI-kit specs and fixtures.
pub const DEFAULT_SPRITE_URL: &str = "/icons/lucide-sprite.svg";

/// Replacement URL emitted when a URL attribute uses a disallowed scheme.
pub const BLOCKED_URL: &str = "about:invalid#blocked";

/// Datastar expression that closes the closest ancestor `<dialog>`.
pub const CLOSE_DIALOG: &str = "el.closest('dialog').close()";

/// Datastar expression that closes a full-viewport `<dialog>` on backdrop click.
pub const LIGHT_DISMISS: &str = "evt.target === el && el.close()";

/// Datastar expression that posts a form using its own `action` without retries.
pub const SUBMIT_FORM: &str = "@post(el.action, {contentType: 'form', retryMaxCount: 0})";

/// Datastar expression that submits a confirm dialog form and closes the dialog.
pub const SUBMIT_CONFIRM: &str =
    "@post(el.action, {contentType: 'form', retryMaxCount: 0}); el.closest('dialog').close()";

const URL_ATTRS: [&str; 5] = ["href", "action", "formaction", "src", "xlink:href"];

/// Trusted, already-escaped HTML fragment.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Html(String);

impl Html {
    /// Wraps already-trusted HTML verbatim (contract section 3 rule 7).
    /// Never pass untrusted request data to `Html::raw`.
    #[must_use]
    pub fn raw(html: impl Into<String>) -> Self {
        Self(html.into())
    }

    /// Escapes plain text for HTML text content.
    #[must_use]
    pub fn text(s: &str) -> Self {
        Self(escape_html(s))
    }

    /// Returns an empty HTML fragment.
    #[must_use]
    pub const fn empty() -> Self {
        Self(String::new())
    }

    /// Reports whether the fragment is empty.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// Returns the underlying HTML string slice.
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// Consumes `self` and returns the underlying `String`.
    #[must_use]
    pub fn into_string(self) -> String {
        self.0
    }

    /// Concatenates multiple HTML fragments.
    #[must_use]
    pub fn concat(parts: impl IntoIterator<Item = Self>) -> Self {
        let mut out = String::new();
        for p in parts {
            out.push_str(&p.0);
        }
        Self(out)
    }
}

impl fmt::Display for Html {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Escapes `&`, `<`, `>`, `"`, and `'` for safe HTML text and quoted attribute values.
#[must_use]
pub fn escape_html(s: &str) -> String {
    if !s
        .bytes()
        .any(|b| matches!(b, b'&' | b'<' | b'>' | b'"' | b'\''))
    {
        return s.to_owned();
    }
    let mut out = String::with_capacity(s.len() + 16);
    write_escaped(&mut out, s);
    out
}

/// Appends HTML-escaped `s` into `out`.
pub fn write_escaped(out: &mut String, s: &str) {
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&#34;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
}

/// Value of an extra HTML attribute in [`Attrs`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AttrValue {
    /// Boolean attribute (`true` renders bare `name`; `false` is omitted).
    Bool(bool),
    /// String attribute (`name="escaped"`).
    Str(String),
}

impl From<bool> for AttrValue {
    fn from(value: bool) -> Self {
        Self::Bool(value)
    }
}

impl From<String> for AttrValue {
    fn from(value: String) -> Self {
        Self::Str(value)
    }
}

impl From<&str> for AttrValue {
    fn from(value: &str) -> Self {
        Self::Str(value.to_owned())
    }
}

/// Map of caller-supplied extra HTML attributes spread onto a component element.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Attrs(pub BTreeMap<String, AttrValue>);

impl Attrs {
    /// Creates an empty attribute map.
    #[must_use]
    pub const fn new() -> Self {
        Self(BTreeMap::new())
    }

    /// Inserts a string attribute and returns `self`.
    #[must_use]
    pub fn set(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.0.insert(name.into(), AttrValue::Str(value.into()));
        self
    }

    /// Inserts a boolean attribute and returns `self`.
    #[must_use]
    pub fn flag(mut self, name: impl Into<String>, on: bool) -> Self {
        self.0.insert(name.into(), AttrValue::Bool(on));
        self
    }

    /// Inserts an attribute entry in place.
    pub fn insert(&mut self, name: impl Into<String>, value: impl Into<AttrValue>) {
        self.0.insert(name.into(), value.into());
    }

    /// Reports whether the map has no entries.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// Returns a reference to the underlying map.
    #[must_use]
    pub const fn map(&self) -> &BTreeMap<String, AttrValue> {
        &self.0
    }
}

impl<'de> Deserialize<'de> for Attrs {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct AttrsVisitor;

        impl<'de> Visitor<'de> for AttrsVisitor {
            type Value = Attrs;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a JSON object of HTML attributes")
            }

            fn visit_unit<E>(self) -> Result<Self::Value, E>
            where
                E: de::Error,
            {
                Ok(Attrs::new())
            }

            fn visit_none<E>(self) -> Result<Self::Value, E>
            where
                E: de::Error,
            {
                Ok(Attrs::new())
            }

            fn visit_map<M>(self, mut access: M) -> Result<Self::Value, M::Error>
            where
                M: MapAccess<'de>,
            {
                let mut map = BTreeMap::new();
                while let Some((k, v)) = access.next_entry::<String, serde_json::Value>()? {
                    match v {
                        serde_json::Value::Null => {}
                        serde_json::Value::Bool(b) => {
                            if b {
                                map.insert(k, AttrValue::Bool(true));
                            }
                        }
                        serde_json::Value::String(s) => {
                            map.insert(k, AttrValue::Str(s));
                        }
                        serde_json::Value::Number(n) => {
                            map.insert(k, AttrValue::Str(n.to_string()));
                        }
                        serde_json::Value::Array(_) | serde_json::Value::Object(_) => {
                            return Err(de::Error::custom(format!(
                                "attribute {k:?} must be string, bool, null, or number"
                            )));
                        }
                    }
                }
                Ok(Attrs(map))
            }
        }

        deserializer.deserialize_any(AttrsVisitor)
    }
}

/// Fast, auto-escaping HTML string builder used by UI-kit components.
#[derive(Debug, Default)]
pub struct HtmlBuf(String);

impl HtmlBuf {
    /// Creates an empty HTML buffer.
    #[must_use]
    pub const fn new() -> Self {
        Self(String::new())
    }

    /// Creates an HTML buffer with preallocated capacity.
    #[must_use]
    pub fn with_capacity(cap: usize) -> Self {
        Self(String::with_capacity(cap))
    }

    /// Writes `<tag`. Call [`Self::gt`] to finish the opening tag.
    pub fn open(&mut self, tag: &str) -> &mut Self {
        self.0.push('<');
        self.0.push_str(tag);
        self
    }

    /// Writes `>` to close an opening tag.
    pub fn gt(&mut self) -> &mut Self {
        self.0.push('>');
        self
    }

    /// Writes `</tag>`.
    pub fn close(&mut self, tag: &str) -> &mut Self {
        self.0.push_str("</");
        self.0.push_str(tag);
        self.0.push('>');
        self
    }

    /// Writes ` name="escaped"` unconditionally.
    pub fn attr(&mut self, name: &str, value: &str) -> &mut Self {
        self.0.push(' ');
        self.0.push_str(name);
        self.0.push_str("=\"");
        write_escaped(&mut self.0, value);
        self.0.push('"');
        self
    }

    /// Writes ` name="escaped"` only when `value` is non-empty.
    pub fn opt_attr(&mut self, name: &str, value: &str) -> &mut Self {
        if !value.is_empty() {
            self.attr(name, value);
        }
        self
    }

    /// Writes a URL attribute (`href`, `action`, `src`, `formaction`) after passing `value` through [`check_url`].
    pub fn url_attr(&mut self, name: &str, value: &str) -> &mut Self {
        let safe = check_url(value);
        self.attr(name, safe)
    }

    /// Writes a bare boolean attribute ` name` when `on` is `true`.
    pub fn bool_attr(&mut self, name: &str, on: bool) -> &mut Self {
        if on {
            self.0.push(' ');
            self.0.push_str(name);
        }
        self
    }

    /// Validates and writes every entry of `attrs` (contract section 3 rule 2).
    pub fn spread_attrs(&mut self, attrs: &Attrs) -> &mut Self {
        for (name, val) in &attrs.0 {
            assert_valid_attr_name(name);
            match val {
                AttrValue::Bool(true) => {
                    self.0.push(' ');
                    self.0.push_str(name);
                }
                AttrValue::Bool(false) => {}
                AttrValue::Str(text) => {
                    let is_url = URL_ATTRS.iter().any(|u| u.eq_ignore_ascii_case(name));
                    let value = if is_url {
                        check_url(text)
                    } else {
                        text.as_str()
                    };
                    self.attr(name, value);
                }
            }
        }
        self
    }

    /// Appends HTML-escaped text content.
    pub fn text(&mut self, s: &str) -> &mut Self {
        write_escaped(&mut self.0, s);
        self
    }

    /// Appends trusted raw HTML verbatim.
    pub fn raw(&mut self, s: &str) -> &mut Self {
        self.0.push_str(s);
        self
    }

    /// Appends an [`Html`] fragment.
    pub fn push(&mut self, html: &Html) -> &mut Self {
        self.0.push_str(html.as_str());
        self
    }

    /// Finishes building and returns the [`Html`] fragment.
    #[must_use]
    pub fn finish(self) -> Html {
        Html(self.0)
    }
}

/// Request-scoped rendering context (locale/catalogs + icon sprite URL).
#[derive(Debug, Clone)]
pub struct RenderCtx {
    localizer: Localizer,
    sprite_url: String,
}

impl Default for RenderCtx {
    fn default() -> Self {
        Self {
            localizer: Localizer::default(),
            sprite_url: DEFAULT_SPRITE_URL.to_owned(),
        }
    }
}

impl RenderCtx {
    /// Creates a render context with `localizer` and the default icon sprite URL.
    #[must_use]
    pub fn with_localizer(localizer: Localizer) -> Self {
        Self {
            localizer,
            sprite_url: DEFAULT_SPRITE_URL.to_owned(),
        }
    }

    /// Sets the icon sprite URL used by `<use href="...#i-name">`.
    #[must_use]
    pub fn with_sprite_url(mut self, url: impl Into<String>) -> Self {
        let u = url.into();
        if !u.is_empty() {
            self.sprite_url = u;
        }
        self
    }

    /// Returns the active locale tag.
    #[must_use]
    pub fn locale(&self) -> &str {
        self.localizer.locale()
    }

    /// Returns the underlying localizer.
    #[must_use]
    pub const fn localizer(&self) -> &Localizer {
        &self.localizer
    }

    /// Returns the sprite URL.
    #[must_use]
    pub fn sprite_url(&self) -> &str {
        &self.sprite_url
    }

    /// Returns `<sprite_url>#i-<name>` for a Lucide icon name.
    #[must_use]
    pub fn icon_href(&self, name: &str) -> String {
        format!("{}#i-{name}", self.sprite_url)
    }

    /// Translates `key` in the current locale.
    #[must_use]
    pub fn t(&self, key: &str) -> String {
        self.localizer.t(key)
    }

    /// Translates `key` with arguments in the current locale.
    #[must_use]
    pub fn t_args(&self, key: &str, args: &Args) -> String {
        self.localizer.t_args(key, args)
    }

    /// Reports whether `key` exists in the active bundle.
    #[must_use]
    pub fn has(&self, key: &str) -> bool {
        self.localizer.has(key)
    }

    /// Formats a catalog message as a JS expression concatenating string literals around `expr`
    /// for placeholder `arg`.
    #[must_use]
    pub fn js_message(&self, key: &str, arg: &str, expr: &str) -> String {
        const MARK: &str = "\x00";
        let mut a = Args::new();
        a.insert(arg.to_owned(), MARK.to_owned());
        let rendered = self.t_args(key, &a);
        let mut terms = Vec::new();
        for (i, part) in rendered.split(MARK).enumerate() {
            if i > 0 {
                terms.push(expr.to_owned());
            }
            if !part.is_empty() {
                terms.push(jsq(part));
            }
        }
        if terms.is_empty() {
            "''".to_owned()
        } else {
            terms.join(" + ")
        }
    }

    /// Formats a catalog message as HTML where `raw_slots` replace named placeholders with trusted HTML.
    #[must_use]
    pub fn html_message(&self, key: &str, raw_slots: &[(&str, &str)]) -> Html {
        const MARK: &str = "\x00";
        let mut a = Args::new();
        for (name, _) in raw_slots {
            a.insert((*name).to_owned(), format!("{MARK}{name}{MARK}"));
        }
        let mut text = escape_html(&self.t_args(key, &a));
        for (name, html) in raw_slots {
            text = text.replace(&format!("{MARK}{name}{MARK}"), html);
        }
        Html::raw(text)
    }
}

/// Joins non-empty class string parts with single spaces.
#[must_use]
pub fn cx(parts: &[&str]) -> String {
    let mut out = String::new();
    for p in parts {
        let t = p.trim();
        if !t.is_empty() {
            if !out.is_empty() {
                out.push(' ');
            }
            out.push_str(t);
        }
    }
    out
}

/// Checks a URL against contract section 3 rule 3: allows relative URLs and `http`, `https`,
/// `mailto`, `tel` schemes (ignoring bytes `<= 0x20` and `0x7f` while scanning the scheme);
/// returns [`BLOCKED_URL`] for any other scheme (`javascript:`, `data:`, `vbscript:`, etc.).
#[must_use]
pub fn check_url(u: &str) -> &str {
    let compact: Vec<u8> = u.bytes().filter(|&b| b > 0x20 && b != 0x7f).collect();
    let end = compact
        .iter()
        .position(|&b| matches!(b, b'/' | b'?' | b'#'))
        .unwrap_or(compact.len());
    let Some(colon) = compact[..end].iter().position(|&b| b == b':') else {
        return u;
    };
    let scheme = String::from_utf8_lossy(&compact[..colon]).to_ascii_lowercase();
    match scheme.as_str() {
        "http" | "https" | "mailto" | "tel" => u,
        _ => BLOCKED_URL,
    }
}

/// Reports whether `id` matches `[A-Za-z][A-Za-z0-9_-]*`.
#[must_use]
pub fn valid_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.is_empty() || !bytes[0].is_ascii_alphabetic() {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

/// Reports whether `id` matches `[A-Za-z0-9_-]{1,64}` (a record id for URL paths).
#[must_use]
pub fn valid_record_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

/// Validates an element `id` that enters a Datastar expression or `aria-*` reference.
/// Panics on invalid input (contract section 3: programming error).
#[must_use]
#[expect(
    clippy::panic,
    reason = "contract section 3: invalid element id is a programming error and must panic"
)]
pub fn validate_id(id: &str) -> &str {
    if !valid_id(id) {
        panic!("kit: invalid element id {id:?} (want [A-Za-z][A-Za-z0-9_-]*)");
    }
    id
}

/// Validates a camelCase Datastar signal name (`[A-Za-z][A-Za-z0-9]*`).
#[must_use]
#[expect(
    clippy::panic,
    reason = "contract section 3: invalid signal name is a programming error and must panic"
)]
pub fn validate_signal(name: &str) -> &str {
    let bytes = name.as_bytes();
    let ok = !bytes.is_empty()
        && bytes[0].is_ascii_alphabetic()
        && bytes[1..].iter().all(u8::is_ascii_alphanumeric);
    if !ok {
        panic!("kit: invalid signal name {name:?} (want camelCase [A-Za-z][A-Za-z0-9]*)");
    }
    name
}

/// Converts a validated camelCase Datastar signal name to kebab-case for HTML attribute keys.
#[must_use]
pub fn signal_attr(name: &str) -> String {
    let valid = validate_signal(name);
    let mut out = String::with_capacity(valid.len() + 4);
    let mut prev_lower_or_digit = false;
    for ch in valid.chars() {
        if ch.is_ascii_uppercase() && prev_lower_or_digit {
            out.push('-');
        }
        out.push(ch.to_ascii_lowercase());
        prev_lower_or_digit = ch.is_ascii_lowercase() || ch.is_ascii_digit();
    }
    out
}

/// Validates a local path (`/[A-Za-z0-9/_-]*`, not starting with `//`) that enters a Datastar expression.
#[must_use]
#[expect(
    clippy::panic,
    reason = "contract section 3: invalid Datastar path is a programming error and must panic"
)]
pub fn validate_path(path: &str) -> &str {
    let ok = path.starts_with('/')
        && !path.starts_with("//")
        && path
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'_' | b'-'));
    if !ok {
        panic!("kit: invalid path {path:?} (want /[A-Za-z0-9/_-]*, not starting with //)");
    }
    path
}

/// Returns the Datastar expression that opens the modal `<dialog>` with `id`.
#[must_use]
pub fn show_modal(id: &str) -> String {
    format!("document.getElementById('{}').showModal()", validate_id(id))
}

/// Returns attributes (`data-on:click`, `aria-haspopup="dialog"`) to open modal dialog `id`.
#[must_use]
pub fn open_modal(id: &str) -> Attrs {
    Attrs::new()
        .set("data-on:click", show_modal(id))
        .set("aria-haspopup", "dialog")
}

/// Returns the Datastar expression that sets a shared confirm dialog's form `action` from
/// `el.dataset.action` and opens the dialog.
#[must_use]
pub fn open_confirm(id: &str) -> String {
    format!(
        "const d = document.getElementById('{}'); d.querySelector('form').action = el.dataset.action; d.showModal()",
        validate_id(id)
    )
}

/// Quotes `s` as a JavaScript single-quoted string literal.
#[must_use]
pub fn jsq(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for ch in s.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '\'' => out.push_str("\\'"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\u{2028}' => out.push_str("\\u2028"),
            '\u{2029}' => out.push_str("\\u2029"),
            _ => out.push(ch),
        }
    }
    out.push('\'');
    out
}

/// Picks `v` (or `default` when `v.is_empty()`) from `table`; panics on unknown variant/size
/// (contract section 3 rules 5–6).
#[must_use]
#[expect(
    clippy::panic,
    reason = "contract section 3 rule 5: unknown variant/size must panic rather than silently defaulting"
)]
pub fn pick<'a>(what: &str, table: &[(&str, &'a str)], v: &str, default: &str) -> &'a str {
    let key = if v.is_empty() { default } else { v };
    for (k, val) in table {
        if *k == key {
            return val;
        }
    }
    panic!(
        "kit: unknown {what} {key:?} (contract section 3 rule 5: an unknown variant or size is refused)"
    );
}

/// Checks that `v` (or `default` when empty) is one of `allowed`; panics otherwise.
#[must_use]
#[expect(
    clippy::panic,
    reason = "contract section 3 rule 5: unknown enum value must panic"
)]
pub fn one_of<'a>(what: &str, v: &'a str, default: &'a str, allowed: &[&str]) -> &'a str {
    let key = if v.is_empty() { default } else { v };
    if allowed.contains(&key) {
        return key;
    }
    panic!(
        "kit: unknown {what} {key:?} (contract section 3 rule 5: an unknown variant or size is refused)"
    );
}

#[expect(
    clippy::panic,
    reason = "contract section 3 rule 2: invalid or on* attribute names must panic"
)]
fn assert_valid_attr_name(name: &str) {
    let bytes = name.as_bytes();
    let valid_chars = !bytes.is_empty()
        && (bytes[0].is_ascii_alphabetic() || bytes[0] == b'_')
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'));
    let is_event_handler = name.len() >= 2 && name[..2].eq_ignore_ascii_case("on");
    if !valid_chars || is_event_handler {
        panic!(
            "kit: attribute name {name:?} refused (contract section 3 rule 2: want [A-Za-z_][A-Za-z0-9_.:-]*, not starting with on)"
        );
    }
}
