//! Client key rings and erasure markers (`docs/contracts/data-protection.md` §§4, 8).

use std::fmt::{Debug, Formatter, Result as FmtResult};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use jiff::Timestamp;
use jiff::tz::TimeZone;
use zeroize::Zeroizing;

use crate::error::ProtectError;

/// Maximum number of keys a client's key ring may hold (`docs/contracts/data-protection.md` §7).
pub const MAX_KEYS: usize = 16;

/// Length in bytes of a ring key and of every key derived from it.
pub const KEY_LENGTH: usize = 32;

/// Maximum length of a key id (`kid`).
pub const MAX_KID_LENGTH: usize = 16;

/// Prefix opening the marker that replaces a destroyed key: `erased:<instant>`.
pub const MARKER_PREFIX: &str = "erased:";

const MARKER_KID: &str = "erased";

/// Strips spaces, tabs, carriage returns and line feeds from both ends of `s`, and nothing else.
pub(crate) fn trim_secret_ws(s: &str) -> &str {
    s.trim_matches([' ', '\t', '\r', '\n'])
}

/// Decodes canonical base64url without padding. Rejects any byte outside `[A-Za-z0-9_-]`, padding,
/// or non-zero trailing bits.
pub(crate) fn decode_b64url_strict(s: &str) -> Option<Vec<u8>> {
    if !s
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return None;
    }
    URL_SAFE_NO_PAD.decode(s).ok()
}

/// Reports whether `kid` is a valid key id: `[a-z0-9]{1,16}` and never `"erased"`.
#[must_use]
pub fn valid_kid(kid: &str) -> bool {
    !kid.is_empty()
        && kid.len() <= MAX_KID_LENGTH
        && kid != MARKER_KID
        && kid
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

/// One key entry inside a client's key ring; key bytes are zeroized on drop.
#[derive(Clone)]
pub(crate) struct RingKey {
    pub(crate) kid: String,
    pub(crate) key: Zeroizing<[u8; KEY_LENGTH]>,
}

impl Debug for RingKey {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        f.debug_struct("RingKey")
            .field("kid", &self.kid)
            .field("key", &"[redacted]")
            .finish()
    }
}

/// A client's parsed key ring: 1 to [`MAX_KEYS`] keys, current key first, distinct `kid`s.
#[derive(Clone)]
pub struct KeyRing {
    keys: Vec<RingKey>,
}

impl KeyRing {
    /// Parses `"<kid>:<base64url of 32 bytes>[,...]"`, current key first.
    ///
    /// Whitespace (`' '`, `'\t'`, `'\r'`, `'\n'`) around the text and each entry is ignored, as is
    /// trailing `'='` padding on key material. Errors never contain key material.
    ///
    /// # Errors
    ///
    /// Returns [`ProtectError::InvalidArgument`] if the text is not a valid key ring.
    pub fn parse(text: &str) -> Result<Self, ProtectError> {
        let mut out: Vec<RingKey> = Vec::new();
        for entry in trim_secret_ws(text).split(',') {
            let trimmed_entry = trim_secret_ws(entry);
            let Some((kid, material)) = trimmed_entry.split_once(':') else {
                return Err(ProtectError::InvalidArgument(
                    "each entry is <kid>:<base64url of 32 random bytes>, the kid [a-z0-9]{1,16} and not 'erased'".to_owned(),
                ));
            };
            if !valid_kid(kid) {
                return Err(ProtectError::InvalidArgument(
                    "each entry is <kid>:<base64url of 32 random bytes>, the kid [a-z0-9]{1,16} and not 'erased'".to_owned(),
                ));
            }
            let stripped = material.trim_end_matches('=');
            let Some(decoded) = decode_b64url_strict(stripped) else {
                return Err(ProtectError::InvalidArgument(format!(
                    "the key '{kid}' is not the base64url of {KEY_LENGTH} bytes"
                )));
            };
            let Ok(key_bytes): Result<[u8; KEY_LENGTH], _> = decoded.try_into() else {
                return Err(ProtectError::InvalidArgument(format!(
                    "the key '{kid}' is not the base64url of {KEY_LENGTH} bytes"
                )));
            };
            if out.iter().any(|existing| existing.kid == kid) {
                return Err(ProtectError::InvalidArgument(format!(
                    "the kid '{kid}' is given twice"
                )));
            }
            if out.len() == MAX_KEYS {
                return Err(ProtectError::InvalidArgument(format!(
                    "a key ring holds at most {MAX_KEYS} keys"
                )));
            }
            out.push(RingKey {
                kid: kid.to_owned(),
                key: Zeroizing::new(key_bytes),
            });
        }
        Ok(Self { keys: out })
    }

    /// Serializes the key ring into canonical `<kid>:<base64url no pad>[,...]` form.
    #[must_use]
    pub fn encode(&self) -> String {
        self.keys
            .iter()
            .map(|k| format!("{}:{}", k.kid, URL_SAFE_NO_PAD.encode(k.key.as_ref())))
            .collect::<Vec<_>>()
            .join(",")
    }

    /// Returns the key ids in ring order (current key first).
    #[must_use]
    pub fn kids(&self) -> Vec<&str> {
        self.keys.iter().map(|k| k.kid.as_str()).collect()
    }

    /// Returns the current (first) key id.
    #[must_use]
    pub fn current_kid(&self) -> &str {
        self.keys.first().map_or("", |k| k.kid.as_str())
    }

    /// Number of keys in the ring (`1..=MAX_KEYS`).
    #[must_use]
    pub fn len(&self) -> usize {
        self.keys.len()
    }

    /// Reports whether the ring has no keys (always `false` for a parsed ring).
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.keys.is_empty()
    }

    pub(crate) fn from_single(key: RingKey) -> Self {
        Self { keys: vec![key] }
    }

    pub(crate) fn current(&self) -> Option<&RingKey> {
        self.keys.first()
    }

    pub(crate) fn by_kid(&self, kid: &str) -> Option<&RingKey> {
        self.keys.iter().find(|k| k.kid == kid)
    }

    pub(crate) fn entries(&self) -> &[RingKey] {
        &self.keys
    }
}

impl Debug for KeyRing {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        f.debug_struct("KeyRing")
            .field("kids", &self.kids())
            .finish()
    }
}

/// Parsed content of a client's data-key secret (`conformance/protect/keyrings.json`).
#[derive(Debug, Clone)]
pub enum ParsedSecret {
    /// An active key ring.
    Ring(KeyRing),
    /// An erasure marker (`erased:<instant>`), with the parsed instant when it matches
    /// `YYYY-MM-DDTHH:MM:SSZ` exactly.
    Erased {
        /// Destruction timestamp if the marker carried a valid `YYYY-MM-DDTHH:MM:SSZ` instant.
        at: Option<Timestamp>,
    },
}

/// Parses a client's secret text into either an active [`KeyRing`] or an erasure marker.
///
/// The erasure marker (`erased:...` after trimming whitespace) is recognised first.
///
/// # Errors
///
/// Returns [`ProtectError::InvalidArgument`] if the text is neither a valid marker nor a valid
/// key ring. The error never contains key material.
pub fn parse_secret(text: &str) -> Result<ParsedSecret, ProtectError> {
    if let Some(at) = parse_erasure_marker(text) {
        return Ok(ParsedSecret::Erased { at });
    }
    KeyRing::parse(text).map(ParsedSecret::Ring)
}

/// Checks whether `text` is an erasure marker (`erased:...` after trimming whitespace).
///
/// Returns `None` when `text` is not a marker, `Some(Some(ts))` when it carries a valid
/// `YYYY-MM-DDTHH:MM:SSZ` instant, and `Some(None)` when it is a marker without a valid instant.
#[must_use]
pub fn parse_erasure_marker(text: &str) -> Option<Option<Timestamp>> {
    let rest = trim_secret_ws(text).strip_prefix(MARKER_PREFIX)?;
    Some(parse_marker_instant(rest))
}

fn parse_marker_instant(rest: &str) -> Option<Timestamp> {
    let b = rest.as_bytes();
    // Must be exactly YYYY-MM-DDTHH:MM:SSZ (20 ASCII bytes).
    if b.len() != 20 {
        return None;
    }
    let digit_positions = [0, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15, 17, 18];
    if !digit_positions.iter().all(|&i| b[i].is_ascii_digit()) {
        return None;
    }
    if b[4] != b'-'
        || b[7] != b'-'
        || b[10] != b'T'
        || b[13] != b':'
        || b[16] != b':'
        || b[19] != b'Z'
    {
        return None;
    }
    rest.parse::<Timestamp>().ok()
}

/// Truncates `ts` down to a whole second.
pub(crate) fn truncate_to_second(ts: Timestamp) -> Timestamp {
    let sec = if ts.subsec_nanosecond() < 0 {
        ts.as_second().saturating_sub(1)
    } else {
        ts.as_second()
    };
    Timestamp::from_second(sec).unwrap_or(ts)
}

/// Formats an erasure marker instant as `erased:YYYY-MM-DDTHH:MM:SSZ` (UTC, whole seconds).
#[must_use]
pub fn format_erasure_marker(at: Timestamp) -> String {
    let truncated = truncate_to_second(at);
    let dt = TimeZone::UTC.to_datetime(truncated);
    format!(
        "{MARKER_PREFIX}{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        dt.year(),
        dt.month(),
        dt.day(),
        dt.hour(),
        dt.minute(),
        dt.second(),
    )
}
