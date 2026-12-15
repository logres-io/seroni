//! Topic, event-type, payload validation, and declarative topic subscription rules
//! (push contract sections 1 and 6.3).

use serde_json::Value;
use seroni_core::{Context, Permission};
use thiserror::Error;

/// Maximum topic length in characters.
pub const MAX_TOPIC_LENGTH: usize = 255;
/// Maximum push event type length in characters.
pub const MAX_TYPE_LENGTH: usize = 100;
/// Default maximum compact JSON payload size in bytes (`16 KiB`).
pub const DEFAULT_MAX_DATA_BYTES: usize = 16_384;

/// Validation error with a contract error code (`TOPIC_INVALID`, `TYPE_INVALID`, `TYPE_RESERVED`,
/// `DATA_NOT_OBJECT`, `DATA_INVALID`, `DATA_TOO_LARGE`).
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("{code}: {message}")]
pub struct PushValidationError {
    /// Contract machine code.
    pub code: &'static str,
    /// Human-readable reason.
    pub message: String,
}

impl PushValidationError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

/// Checks whether `s` is a valid application code segment (`[a-z][a-z0-9-]*`).
#[must_use]
pub fn is_application(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.is_empty() || !bytes[0].is_ascii_lowercase() {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

/// Checks whether `s` is a valid topic segment (`[0-9A-Za-z_.-]+`).
#[must_use]
pub fn is_segment(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

/// Checks whether `s` is a valid pattern placeholder (`{[a-z][A-Za-z0-9]*}`).
#[must_use]
pub fn is_placeholder(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() < 3 || bytes[0] != b'{' || bytes[bytes.len() - 1] != b'}' {
        return false;
    }
    let name = &bytes[1..bytes.len() - 1];
    if !name[0].is_ascii_lowercase() {
        return false;
    }
    name[1..].iter().all(u8::is_ascii_alphanumeric)
}

/// Validates a concrete push topic (`{application}:{segment}(:{segment})*`, <= 255 chars).
///
/// # Errors
///
/// Returns `TOPIC_INVALID` on violation.
pub fn validate_topic(topic: &str) -> Result<(), PushValidationError> {
    if topic.len() > MAX_TOPIC_LENGTH {
        return Err(PushValidationError::new(
            "TOPIC_INVALID",
            format!("topic exceeds {MAX_TOPIC_LENGTH} characters"),
        ));
    }
    let mut parts = topic.split(':');
    let Some(app) = parts.next() else {
        return Err(PushValidationError::new("TOPIC_INVALID", "topic is empty"));
    };
    if !is_application(app) {
        return Err(PushValidationError::new(
            "TOPIC_INVALID",
            format!("invalid application segment in topic '{topic}'"),
        ));
    }
    let mut count = 0_usize;
    for seg in parts {
        if !is_segment(seg) {
            return Err(PushValidationError::new(
                "TOPIC_INVALID",
                format!("invalid segment '{seg}' in topic '{topic}'"),
            ));
        }
        count += 1;
    }
    if count == 0 {
        return Err(PushValidationError::new(
            "TOPIC_INVALID",
            format!("topic '{topic}' must have at least two segments"),
        ));
    }
    Ok(())
}

/// Validates a push event type (`[a-z][a-z0-9-]*(.[a-z][a-z0-9-]*)*`, <= 100 chars, not reserved).
///
/// # Errors
///
/// Returns `TYPE_INVALID` or `TYPE_RESERVED`.
pub fn validate_type(event_type: &str) -> Result<(), PushValidationError> {
    if event_type.is_empty() || event_type.len() > MAX_TYPE_LENGTH {
        return Err(PushValidationError::new(
            "TYPE_INVALID",
            "event type must be 1..=100 characters",
        ));
    }
    for seg in event_type.split('.') {
        if !is_application(seg) {
            return Err(PushValidationError::new(
                "TYPE_INVALID",
                format!("invalid event type '{event_type}'"),
            ));
        }
    }
    if matches!(event_type, "reset" | "auth-expired" | "subscribed")
        || event_type.starts_with("fw.")
    {
        return Err(PushValidationError::new(
            "TYPE_RESERVED",
            format!("event type '{event_type}' is reserved"),
        ));
    }
    Ok(())
}

/// Validates and compacts a JSON object push payload against `max_bytes`.
///
/// # Errors
///
/// Returns `DATA_INVALID`, `DATA_NOT_OBJECT`, or `DATA_TOO_LARGE`.
pub fn encode_push_data(raw_json: &str, max_bytes: usize) -> Result<String, PushValidationError> {
    let val: Value = serde_json::from_str(raw_json)
        .map_err(|e| PushValidationError::new("DATA_INVALID", format!("invalid JSON: {e}")))?;
    if !val.is_object() {
        return Err(PushValidationError::new(
            "DATA_NOT_OBJECT",
            "push data must be a JSON object",
        ));
    }
    let compact = serde_json::to_string(&val)
        .map_err(|e| PushValidationError::new("DATA_INVALID", format!("encode error: {e}")))?;
    if compact.len() > max_bytes {
        return Err(PushValidationError::new(
            "DATA_TOO_LARGE",
            format!("push data is {} bytes, max is {max_bytes}", compact.len()),
        ));
    }
    Ok(compact)
}

/// Parsed topic pattern (`{application}:{seg|{name}}...`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TopicPattern {
    text: String,
    segments: Vec<String>,
}

impl TopicPattern {
    /// Parses and validates a topic pattern.
    ///
    /// # Errors
    ///
    /// Returns an error string if the pattern breaks contract section 6.3.
    pub fn parse(text: &str) -> Result<Self, String> {
        if text.len() > MAX_TOPIC_LENGTH {
            return Err(format!(
                "a topic pattern is at most {MAX_TOPIC_LENGTH} characters"
            ));
        }
        let segments: Vec<String> = text.split(':').map(ToOwned::to_owned).collect();
        if segments.len() < 2 || !is_application(&segments[0]) {
            return Err(format!(
                "a topic pattern is {{application}}:{{segment}}(:{{segment}})* with a literal application: '{text}'"
            ));
        }
        for s in &segments[1..] {
            if !is_segment(s) && !is_placeholder(s) {
                return Err(format!(
                    "a pattern segment is [0-9A-Za-z_.-]+ or {{name}}: '{text}'"
                ));
            }
        }
        Ok(Self {
            text: text.to_owned(),
            segments,
        })
    }

    /// Returns the raw pattern string.
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.text
    }

    /// Returns the literal application code (first segment).
    #[must_use]
    pub fn application(&self) -> &str {
        &self.segments[0]
    }

    /// Reports whether the pattern includes `placeholder` (for example `"{principal}"`).
    #[must_use]
    pub fn has_placeholder(&self, placeholder: &str) -> bool {
        self.segments.iter().any(|s| s == placeholder)
    }

    /// Reports whether `topic_segments` matches this pattern (any placeholder matches any segment).
    #[must_use]
    pub fn matches_any(&self, topic_segments: &[&str]) -> bool {
        if topic_segments.len() != self.segments.len() {
            return false;
        }
        self.segments
            .iter()
            .zip(topic_segments)
            .all(|(pat, actual)| is_placeholder(pat) || pat == actual)
    }
}

/// Declarative topic subscription rule (push contract section 6.3).
#[derive(Debug, Clone)]
pub struct TopicRule {
    pattern: TopicPattern,
    requires: Vec<Permission>,
    public: bool,
}

impl TopicRule {
    /// Creates a protected topic rule requiring `{principal}` in the pattern and/or at least one
    /// required permission.
    ///
    /// # Errors
    ///
    /// Refuses malformed patterns, invalid permissions, or open rules (neither `{principal}` nor
    /// `requires` — use [`Self::public`] for deliberately public topics).
    pub fn new(pattern: &str, requires: &[&str]) -> Result<Self, String> {
        let pat = TopicPattern::parse(pattern)?;
        let mut perms = Vec::with_capacity(requires.len());
        for p in requires {
            let parsed = Permission::try_from(*p)
                .map_err(|e| format!("push rule {pattern}: invalid permission '{p}': {e}"))?;
            perms.push(parsed);
        }
        if perms.is_empty() && !pat.has_placeholder("{principal}") {
            return Err(format!(
                "push rule {pattern}: a push rule needs a {{principal}} placeholder or required permission; declare a deliberately open topic with TopicRule::public"
            ));
        }
        Ok(Self {
            pattern: pat,
            requires: perms,
            public: false,
        })
    }

    /// Creates a deliberately public topic rule (allows unauthenticated subscribers too).
    ///
    /// # Errors
    ///
    /// Refuses malformed patterns.
    pub fn public(pattern: &str) -> Result<Self, String> {
        let pat = TopicPattern::parse(pattern)?;
        Ok(Self {
            pattern: pat,
            requires: Vec::new(),
            public: true,
        })
    }

    /// Returns the pattern string.
    #[must_use]
    pub fn pattern(&self) -> &str {
        self.pattern.as_str()
    }

    /// Reports whether this rule is deliberately public.
    #[must_use]
    pub const fn is_public(&self) -> bool {
        self.public
    }

    /// Evaluates whether `ctx` (`None` = unauthenticated) may subscribe to `topic`.
    #[must_use]
    pub fn allows(&self, ctx: Option<&Context>, topic: &str) -> bool {
        if ctx.is_none() && !self.public {
            return false;
        }
        let segs: Vec<&str> = topic.split(':').collect();
        if segs.len() != self.pattern.segments.len() {
            return false;
        }
        for (pat, actual) in self.pattern.segments.iter().zip(&segs) {
            if pat == "{principal}" {
                let Some(c) = ctx else { return false };
                let Some(p) = c.principal() else { return false };
                if p.as_str() != *actual {
                    return false;
                }
            } else if pat == "{client}" {
                let Some(c) = ctx else { return false };
                if c.client().as_str() != *actual {
                    return false;
                }
            } else if is_placeholder(pat) {
                continue;
            } else if pat != actual {
                return false;
            }
        }
        for req in &self.requires {
            let Some(c) = ctx else { return false };
            if !c.has_permission(req) {
                return false;
            }
        }
        true
    }
}
