//! Shared option and helper types across UI-kit component modules.

use serde::Deserialize;

/// One `(value, label)` option pair used by selects, filter selects, pick lists, and search selects.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SelectOption {
    /// Option value submitted or emitted.
    #[serde(default)]
    pub value: String,
    /// Human-readable label shown to the user.
    #[serde(default)]
    pub label: String,
}

/// Returns `v` when non-empty, otherwise `default`.
#[must_use]
pub const fn or_default<'a>(v: &'a str, default: &'a str) -> &'a str {
    if v.is_empty() { default } else { v }
}
