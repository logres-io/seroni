//! Topic patterns and the topic rules a service declares (push contract sections 1 and 6.3).
//!
//! A rule says who may subscribe to the topics of a pattern. The service declares its rules and
//! syncs them to the Logres push gateway, which applies them; a service evaluates none itself.

use seroni_core::Permission;
pub use seroni_usecase::push::{
    DEFAULT_MAX_DATA_BYTES, MAX_DATA_BYTES, MAX_TOPIC_LENGTH, MAX_TYPE_LENGTH, check_topic,
    check_type, is_application, is_segment,
};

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

/// A parsed topic pattern (`{application}:{segment|{name}}...`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TopicPattern {
    text: String,
    segments: Vec<String>,
}

impl TopicPattern {
    /// Parses and validates a topic pattern: a literal application, then one or more segments
    /// `[0-9A-Za-z_.-]+` or placeholders `{name}`, at most 255 bytes.
    ///
    /// # Errors
    ///
    /// An error string when the pattern breaks contract section 6.3.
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
}

/// A declared topic rule: who may subscribe to the topics of a pattern (push contract section 6.3).
#[derive(Debug, Clone)]
pub struct TopicRule {
    pattern: TopicPattern,
    requires: Vec<Permission>,
    public: bool,
}

impl TopicRule {
    /// Creates a protected topic rule: the pattern holds `{principal}`, or `requires` names at
    /// least one permission, or both.
    ///
    /// # Errors
    ///
    /// An error string for a malformed pattern, an invalid permission, or an open rule (neither
    /// `{principal}` nor `requires`; declare a deliberately public topic with [`Self::public`]).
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

    /// Creates a deliberately public topic rule: anyone may subscribe, with or without credentials.
    ///
    /// # Errors
    ///
    /// An error string for a malformed pattern.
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

    /// Returns the literal application code of the pattern.
    #[must_use]
    pub fn application(&self) -> &str {
        self.pattern.application()
    }

    /// The permissions a subscriber needs, as text, in the order declared.
    #[must_use]
    pub fn requires(&self) -> Vec<String> {
        self.requires
            .iter()
            .map(|p| p.as_str().to_owned())
            .collect()
    }

    /// Reports whether this rule is deliberately public.
    #[must_use]
    pub const fn is_public(&self) -> bool {
        self.public
    }
}
