//! Flag declarations (`BOOL` and closed `ENUM` only, `docs/contracts/flags.md` section 2).

use std::sync::OnceLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use seroni_core::ModuleId;
use thiserror::Error;

/// Module id of the feature-flags module.
pub const MODULE_ID: ModuleId = ModuleId::of("flags");
/// Key of the framework's built-in per-client trace capture switch (`docs/contracts/tracing.md` §7).
pub const TRACING_CAPTURE_KEY: &str = "tracing-capture";
/// Maximum description length.
pub const MAX_DESCRIPTION_LENGTH: usize = 500;

fn key_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "static regex is valid")]
        Regex::new(r"^[a-z][a-z0-9._-]{0,99}$").expect("valid flag key regex")
    })
}

fn enum_val_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "static regex is valid")]
        Regex::new(r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$").expect("valid enum variant regex")
    })
}

/// Validates a feature flag key (`^[a-z][a-z0-9._-]{0,99}$`).
pub fn is_valid_key(key: &str) -> bool {
    key_re().is_match(key)
}

/// Validates a closed enum variant (`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`).
pub fn is_valid_enum_value(value: &str) -> bool {
    enum_val_re().is_match(value)
}

/// Errors produced when declaring or validating feature flags.
#[derive(Debug, Clone, Error, PartialEq, Eq)]
#[error("{0}")]
pub struct FlagError(pub String);

/// Constrained feature-flag value type (`BOOL` or closed `ENUM` only).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ValueType {
    /// Boolean flag.
    Bool,
    /// Closed string enum flag.
    Enum,
}

/// Expected lifetime of a flag.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Lifecycle {
    /// Short-lived release toggle.
    Release,
    /// Time-boxed experiment.
    Experiment,
    /// Permanent operational kill switch.
    KillSwitch,
    /// Permanent capability flag.
    Permanent,
}

/// Who may mutate per-client overrides of a flag (`OPERATORS_ONLY` by default).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Governance {
    /// Restricted to ANCHOR platform operators (default).
    #[default]
    OperatorsOnly,
    /// Client administrators may toggle unlocked overrides for their own client.
    ClientManaged,
}

/// Runtime value of a flag (`bool` or closed `enum` string).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum FlagValue {
    /// Boolean value.
    Bool(bool),
    /// Enum variant string.
    Enum(String),
}

impl FlagValue {
    /// Converts a [`FlagValue`] into a [`serde_json::Value`].
    pub fn to_json(&self) -> Value {
        match self {
            Self::Bool(b) => Value::Bool(*b),
            Self::Enum(s) => Value::String(s.clone()),
        }
    }

    /// Parses a JSON value into a [`FlagValue`] (`None` for any non-bool/non-string value).
    pub fn from_json(v: &Value) -> Option<Self> {
        match v {
            Value::Bool(b) => Some(Self::Bool(*b)),
            Value::String(s) => Some(Self::Enum(s.clone())),
            Value::Null | Value::Number(_) | Value::Array(_) | Value::Object(_) => None,
        }
    }
}

/// Code-declared immutable definition of one feature flag.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FlagDefinition {
    /// Validated flag key.
    pub key: String,
    /// `BOOL` or `ENUM`.
    pub value_type: ValueType,
    /// Non-empty closed set of allowed variants (for `ENUM` only).
    pub allowed_values: Vec<String>,
    /// Code-declared default value.
    pub default_value: FlagValue,
    /// Human description (`<= 500` chars).
    pub description: String,
    /// Expected lifecycle.
    pub lifecycle: Lifecycle,
    /// Governance level (defaults to [`Governance::OperatorsOnly`]).
    pub governance: Governance,
    /// Whether this flag is exposed to client-facing UIs (`evaluate_client_exposed`).
    pub expose_to_client: bool,
    /// Optional `YYYY-MM-DD` review date.
    pub review_after: Option<String>,
}

impl FlagDefinition {
    /// Declares a `BOOL` flag with default governance [`Governance::OperatorsOnly`].
    pub fn bool_flag(
        key: impl Into<String>,
        default_value: bool,
        description: impl Into<String>,
        lifecycle: Lifecycle,
    ) -> Result<Self, FlagError> {
        let key = key.into();
        let description = description.into();
        if !is_valid_key(&key) {
            return Err(FlagError(format!("invalid flag key {key:?}")));
        }
        if description.chars().count() > MAX_DESCRIPTION_LENGTH {
            return Err(FlagError(format!(
                "flag {key:?} description exceeds {MAX_DESCRIPTION_LENGTH} chars"
            )));
        }
        Ok(Self {
            key,
            value_type: ValueType::Bool,
            allowed_values: Vec::new(),
            default_value: FlagValue::Bool(default_value),
            description,
            lifecycle,
            governance: Governance::OperatorsOnly,
            expose_to_client: false,
            review_after: None,
        })
    }

    /// Declares a closed `ENUM` flag with validated allowed variants and default.
    pub fn enum_flag(
        key: impl Into<String>,
        allowed_values: Vec<String>,
        default_value: impl Into<String>,
        description: impl Into<String>,
        lifecycle: Lifecycle,
    ) -> Result<Self, FlagError> {
        let key = key.into();
        let default_value = default_value.into();
        let description = description.into();
        if !is_valid_key(&key) {
            return Err(FlagError(format!("invalid flag key {key:?}")));
        }
        if allowed_values.is_empty() {
            return Err(FlagError(format!(
                "enum flag {key:?} must declare at least one allowed value"
            )));
        }
        for v in &allowed_values {
            if !is_valid_enum_value(v) {
                return Err(FlagError(format!(
                    "enum flag {key:?} has invalid variant {v:?}"
                )));
            }
        }
        if !allowed_values.contains(&default_value) {
            return Err(FlagError(format!(
                "enum flag {key:?} default {default_value:?} is not in allowed_values"
            )));
        }
        if description.chars().count() > MAX_DESCRIPTION_LENGTH {
            return Err(FlagError(format!(
                "flag {key:?} description exceeds {MAX_DESCRIPTION_LENGTH} chars"
            )));
        }
        Ok(Self {
            key,
            value_type: ValueType::Enum,
            allowed_values,
            default_value: FlagValue::Enum(default_value),
            description,
            lifecycle,
            governance: Governance::OperatorsOnly,
            expose_to_client: false,
            review_after: None,
        })
    }

    /// Marks this flag as exposed to client UIs.
    pub const fn expose_to_client(mut self, expose: bool) -> Self {
        self.expose_to_client = expose;
        self
    }

    /// Sets the governance policy.
    pub const fn governance(mut self, governance: Governance) -> Self {
        self.governance = governance;
        self
    }

    /// Sets the optional review date (`YYYY-MM-DD`).
    pub fn review_after(mut self, date: impl Into<String>) -> Self {
        self.review_after = Some(date.into());
        self
    }

    /// Returns the kill-switch value: `false` for `BOOL`, code default for `ENUM`.
    pub fn off_value(&self) -> FlagValue {
        match self.value_type {
            ValueType::Bool => FlagValue::Bool(false),
            ValueType::Enum => self.default_value.clone(),
        }
    }

    /// Checks whether a runtime JSON value is valid for this flag's declared type and enum set.
    pub fn validate_json_value(&self, raw: &Value) -> Option<FlagValue> {
        match (self.value_type, raw) {
            (ValueType::Bool, Value::Bool(b)) => Some(FlagValue::Bool(*b)),
            (ValueType::Enum, Value::String(s)) if self.allowed_values.contains(s) => {
                Some(FlagValue::Enum(s.clone()))
            }
            _ => None,
        }
    }
}

/// Returns the framework's built-in `tracing-capture` flag definition (`docs/contracts/tracing.md` §7):
/// `BOOL`, default `false`, `Lifecycle::Permanent`, `Governance::OperatorsOnly`, not exposed to clients.
#[must_use]
pub fn tracing_capture() -> FlagDefinition {
    FlagDefinition {
        key: TRACING_CAPTURE_KEY.to_owned(),
        value_type: ValueType::Bool,
        allowed_values: Vec::new(),
        default_value: FlagValue::Bool(false),
        description: "Keep every trace of the client it is on for. Switch it off again when done."
            .to_owned(),
        lifecycle: Lifecycle::Permanent,
        governance: Governance::OperatorsOnly,
        expose_to_client: false,
        review_after: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tracing_capture_spec_matches_contract() {
        let spec = tracing_capture();
        assert_eq!(spec.key, TRACING_CAPTURE_KEY);
        assert_eq!(spec.key, "tracing-capture");
        assert!(is_valid_key(&spec.key));
        assert_eq!(spec.value_type, ValueType::Bool);
        assert_eq!(spec.default_value, FlagValue::Bool(false));
        assert_eq!(spec.governance, Governance::OperatorsOnly);
        assert_eq!(spec.lifecycle, Lifecycle::Permanent);
        assert!(!spec.expose_to_client);
        assert!(spec.allowed_values.is_empty());
        assert!(spec.review_after.is_none());
    }
}
