//! Setting status reporting for admin/tooling (`Config::statuses`; admin contract section 10).

use std::fmt;
use std::time::Duration;

use serde::{Deserialize, Serialize};

/// Where the effective value of a setting came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum SettingState {
    /// A file or environment variable provided a value.
    Set,
    /// No source provided a value and the declared default applies.
    Default,
    /// Optional setting with no value.
    Unset,
}

/// Safe inspection metadata for one declared setting (admin contract section 10).
///
/// Secrets and credential-named keys are never exposed (`withheld = true`, `value = None`), and
/// URIs have userinfo, query and fragment stripped.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingStatus {
    /// The module that declared the setting.
    pub module: String,
    /// The dotted setting key.
    pub key: String,
    /// Human-readable description of the accepted type.
    #[serde(rename = "type")]
    pub value_type: String,
    /// Whether declared as a secret.
    pub secret: bool,
    /// Whether required at start-up.
    pub required: bool,
    /// Effective state (`SET`, `DEFAULT`, `UNSET`).
    pub state: SettingState,
    /// `"default"`, `"not set"`, an environment variable or a file path.
    pub source: String,
    /// Safe display value when present and not withheld.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    /// True when a value exists but is deliberately withheld.
    pub withheld: bool,
    /// Setting description when non-empty.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// The other spellings the setting is also read under ("also read as"; config-and-code
    /// contract section 8a). Empty for most settings.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub legacy_keys: Vec<String>,
    /// True when the effective value was given under a legacy spelling; `source` then names the
    /// legacy key.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub from_legacy_key: bool,
}

/// A validated URI/URL configuration value whose display representation strips userinfo, query,
/// and fragment (admin contract section 10).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ConfigUri(String);

impl ConfigUri {
    /// Parses a URI string: must not be blank and must have a valid scheme (`scheme:...`).
    ///
    /// # Errors
    ///
    /// When the text is blank, has whitespace/control chars, or has no valid scheme.
    pub fn parse(text: &str) -> Result<Self, &'static str> {
        let trimmed = text.trim();
        if trimmed.is_empty() || trimmed.bytes().any(|b| b <= 0x20 || b == 0x7f) {
            return Err("invalid URI");
        }
        let Some((scheme, rest)) = trimmed.split_once(':') else {
            return Err("URI must have a scheme");
        };
        let sb = scheme.as_bytes();
        if sb.is_empty()
            || !sb[0].is_ascii_alphabetic()
            || !sb
                .iter()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
            || rest.is_empty()
        {
            return Err("URI has an invalid scheme");
        }
        Ok(Self(trimmed.to_owned()))
    }

    /// The raw URI string.
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// The URI without userinfo, query, and fragment.
    #[must_use]
    pub fn redacted(&self) -> String {
        strip_url(&self.0)
    }
}

impl fmt::Display for ConfigUri {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Strips userinfo, query, and fragment from a URL/URI (including opaque URLs like
/// `jdbc:postgresql://user:pass@host/db?ssl=true`).
#[must_use]
pub fn strip_url(url: &str) -> String {
    let mut text = url;
    if let Some(idx) = text.find(['?', '#']) {
        text = &text[..idx];
    }
    if let Some(scheme_end) = text.find("://") {
        let after_scheme = &text[scheme_end + 3..];
        let authority = after_scheme.split('/').next().unwrap_or(after_scheme);
        if let Some(at) = authority.rfind('@') {
            return format!("{}{}", &text[..scheme_end + 3], &after_scheme[at + 1..]);
        }
    }
    text.to_owned()
}

/// Formats a [`Duration`] in Java's `Duration.toString()` ISO-8601 form (`PT30S`, `PT1H30M`,
/// `PT0.5S`, `PT0S`).
#[must_use]
pub fn duration_iso8601(d: Duration) -> String {
    if d.is_zero() {
        return "PT0S".to_owned();
    }
    let total_secs = d.as_secs();
    let hours = total_secs / 3600;
    let minutes = (total_secs % 3600) / 60;
    let secs = total_secs % 60;
    let nanos = d.subsec_nanos();

    let mut out = String::from("PT");
    if hours != 0 {
        out.push_str(&format!("{hours}H"));
    }
    if minutes != 0 {
        out.push_str(&format!("{minutes}M"));
    }
    if secs != 0 || nanos != 0 {
        out.push_str(&secs.to_string());
        if nanos != 0 {
            let frac = format!("{nanos:09}");
            out.push('.');
            out.push_str(frac.trim_end_matches('0'));
        }
        out.push('S');
    }
    out
}

/// Whether a setting key names a credential whose value must be withheld even if not declared as
/// [`crate::Secret`] (admin contract section 10).
#[must_use]
pub fn is_credential_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    const WORDS: &[&str] = &[
        "secret",
        "password",
        "passwd",
        "passphrase",
        "token",
        "credential",
        "salt",
    ];
    if WORDS.iter().any(|w| lower.contains(w)) {
        return true;
    }
    const COMPOUND_PREFIXES: &[&str] = &["api", "private", "access", "signing"];
    for prefix in COMPOUND_PREFIXES {
        for sep in ["", "-", "_", "."] {
            let needle = format!("{prefix}{sep}key");
            if lower.contains(&needle) {
                return true;
            }
        }
    }
    false
}

#[expect(
    clippy::too_many_arguments,
    reason = "internal constructor from setting metadata"
)]
pub(crate) fn build_status(
    module: &str,
    key: &str,
    value_type: String,
    secret: bool,
    required: bool,
    description: &str,
    origin: Option<String>,
    rendered: Option<String>,
) -> SettingStatus {
    let desc = if description.is_empty() {
        None
    } else {
        Some(description.to_owned())
    };
    let Some(origin) = origin else {
        return SettingStatus {
            module: module.to_owned(),
            key: key.to_owned(),
            value_type,
            secret,
            required,
            state: SettingState::Unset,
            source: "not set".to_owned(),
            value: None,
            withheld: false,
            description: desc,
            legacy_keys: Vec::new(),
            from_legacy_key: false,
        };
    };
    let state = if origin == "default" {
        SettingState::Default
    } else {
        SettingState::Set
    };
    if secret || is_credential_key(key) {
        return SettingStatus {
            module: module.to_owned(),
            key: key.to_owned(),
            value_type,
            secret,
            required,
            state,
            source: origin,
            value: None,
            withheld: true,
            description: desc,
            legacy_keys: Vec::new(),
            from_legacy_key: false,
        };
    }
    SettingStatus {
        module: module.to_owned(),
        key: key.to_owned(),
        value_type,
        secret,
        required,
        state,
        source: origin,
        value: rendered,
        withheld: false,
        description: desc,
        legacy_keys: Vec::new(),
        from_legacy_key: false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_url_removes_userinfo_query_and_fragment() {
        assert_eq!(
            strip_url("https://user:pw999@api.example.test:8443/v1?token=abc#frag"),
            "https://api.example.test:8443/v1"
        );
        assert_eq!(
            strip_url("jdbc:postgresql://admin:s3cr3t@db.local:5432/app?sslmode=require"),
            "jdbc:postgresql://db.local:5432/app"
        );
        assert_eq!(
            strip_url("https://example.test/path"),
            "https://example.test/path"
        );
    }

    #[test]
    fn duration_formats_iso8601() {
        assert_eq!(duration_iso8601(Duration::ZERO), "PT0S");
        assert_eq!(duration_iso8601(Duration::from_secs(30)), "PT30S");
        assert_eq!(duration_iso8601(Duration::from_secs(5400)), "PT1H30M");
        assert_eq!(duration_iso8601(Duration::from_millis(500)), "PT0.5S");
    }

    #[test]
    fn credential_key_detection() {
        assert!(is_credential_key("demo.mail-api-key"));
        assert!(is_credential_key("demo.password"));
        assert!(is_credential_key("auth.signing_key"));
        assert!(is_credential_key("svc.token"));
        assert!(!is_credential_key("demo.workers"));
        assert!(!is_credential_key("demo.url"));
    }
}
