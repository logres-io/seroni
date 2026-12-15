//! Ordered JSON tree and deterministic pretty-printer matching JavaScript's
//! `JSON.stringify(value, null, 2) + "\n"` (OpenAPI contract section 4.1).

use indexmap::IndexMap;

/// A JSON value kept in insertion order for deterministic OpenAPI byte emission.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JsonValue {
    /// Ordered JSON object.
    Object(JsonNode),
    /// JSON array.
    Array(Vec<Self>),
    /// JSON string.
    String(String),
    /// JSON boolean.
    Bool(bool),
    /// JSON integer.
    Int(i64),
    /// Raw JSON number text (preserves exact decimal representation such as `0.5`).
    Number(String),
}

impl From<JsonNode> for JsonValue {
    fn from(v: JsonNode) -> Self {
        Self::Object(v)
    }
}

impl From<Vec<Self>> for JsonValue {
    fn from(v: Vec<Self>) -> Self {
        Self::Array(v)
    }
}

impl From<String> for JsonValue {
    fn from(v: String) -> Self {
        Self::String(v)
    }
}

impl From<&str> for JsonValue {
    fn from(v: &str) -> Self {
        Self::String(v.to_owned())
    }
}

impl From<bool> for JsonValue {
    fn from(v: bool) -> Self {
        Self::Bool(v)
    }
}

impl From<i64> for JsonValue {
    fn from(v: i64) -> Self {
        Self::Int(v)
    }
}

impl From<i32> for JsonValue {
    fn from(v: i32) -> Self {
        Self::Int(i64::from(v))
    }
}

/// An ordered JSON object preserving first-insertion key order.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct JsonNode {
    entries: IndexMap<String, JsonValue>,
}

impl JsonNode {
    /// Creates an empty JSON object.
    pub fn new() -> Self {
        Self {
            entries: IndexMap::new(),
        }
    }

    /// Inserts or replaces a key (replacing keeps its existing position).
    pub fn set(&mut self, key: impl Into<String>, value: impl Into<JsonValue>) -> &mut Self {
        let key = key.into();
        let val = value.into();
        if let Some(slot) = self.entries.get_mut(&key) {
            *slot = val;
        } else {
            self.entries.insert(key, val);
        }
        self
    }

    /// Builder-style [`Self::set`].
    pub fn with(mut self, key: impl Into<String>, value: impl Into<JsonValue>) -> Self {
        self.set(key, value);
        self
    }

    /// Looks up a key.
    pub fn get(&self, key: &str) -> Option<&JsonValue> {
        self.entries.get(key)
    }

    /// Reports whether `key` is present.
    pub fn has(&self, key: &str) -> bool {
        self.entries.contains_key(key)
    }

    /// Reports whether the object has no entries.
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Iterates keys and values in insertion order.
    pub fn iter(&self) -> impl Iterator<Item = (&str, &JsonValue)> {
        self.entries.iter().map(|(k, v)| (k.as_str(), v))
    }

    /// Returns a `{"type": t}` object.
    pub fn typed(t: &str) -> Self {
        Self::new().with("type", t)
    }

    /// Returns a `{"type": t, "format": f}` object.
    pub fn formatted(t: &str, f: &str) -> Self {
        Self::typed(t).with("format", f)
    }

    /// Serializes this node using two-space indentation and a trailing newline.
    pub fn to_pretty_bytes(&self) -> Vec<u8> {
        let mut out = String::new();
        write_object(&mut out, self, 0);
        out.push('\n');
        out.into_bytes()
    }
}

fn write_value(out: &mut String, value: &JsonValue, depth: usize) {
    match value {
        JsonValue::Object(obj) => write_object(out, obj, depth),
        JsonValue::Array(items) => {
            if items.is_empty() {
                out.push_str("[]");
                return;
            }
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                newline(out, depth + 1);
                write_value(out, item, depth + 1);
            }
            newline(out, depth);
            out.push(']');
        }
        JsonValue::String(s) => write_string(out, s),
        JsonValue::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        JsonValue::Int(n) => out.push_str(&n.to_string()),
        JsonValue::Number(n) => out.push_str(n),
    }
}

fn write_object(out: &mut String, obj: &JsonNode, depth: usize) {
    if obj.is_empty() {
        out.push_str("{}");
        return;
    }
    out.push('{');
    for (i, (k, v)) in obj.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        newline(out, depth + 1);
        write_string(out, k);
        out.push_str(": ");
        write_value(out, v, depth + 1);
    }
    newline(out, depth);
    out.push('}');
}

fn newline(out: &mut String, depth: usize) {
    out.push('\n');
    for _ in 0..depth {
        out.push_str("  ");
    }
}

fn write_string(out: &mut String, s: &str) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0C}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let code = c as u32;
                let hex = b"0123456789abcdef";
                out.push_str("\\u00");
                out.push(hex[((code >> 4) & 0xf) as usize] as char);
                out.push(hex[(code & 0xf) as usize] as char);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}
