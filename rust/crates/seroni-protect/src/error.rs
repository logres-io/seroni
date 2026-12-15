//! Errors, key references, and operation outcome types (`docs/contracts/data-protection.md` §§4, 7, 8, 10).

use std::fmt::{Display, Formatter, Result as FmtResult};
use std::str::FromStr;

use jiff::{SignedDuration, Timestamp};
use serde::{Deserialize, Serialize};
use seroni_core::instant_serde;
use seroni_secrets::SecretRef;
use thiserror::Error;

use crate::value::ProtectedValue;

/// Default per-client secret name holding a client's data-key ring.
pub const DEFAULT_KEY_NAME: &str = "data-key";

/// Duration after key destruction during which backups or recoverable cloud secrets may still hold
/// a copy of the key: 30 days (`docs/contracts/data-protection.md` §8).
pub const ERASURE_WAIT: SignedDuration = SignedDuration::from_hours(30 * 24);

/// Reference to the per-client secret holding a client's data-key ring.
///
/// Defaults to `"data-key"` in the default secret store (`docs/contracts/data-protection.md` §10).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct KeyRef(SecretRef);

impl KeyRef {
    /// Builds a key reference with an optional store name (`None` = default store) and secret name.
    ///
    /// # Errors
    ///
    /// Returns [`ProtectError::InvalidArgument`] if the store or secret name is invalid.
    pub fn new(store: Option<&str>, name: &str) -> Result<Self, ProtectError> {
        SecretRef::new(store, name)
            .map(Self)
            .map_err(|e| ProtectError::InvalidArgument(e.to_string()))
    }

    /// Parses `"name"` or `"store:name"`.
    ///
    /// # Errors
    ///
    /// Returns [`ProtectError::InvalidArgument`] if `text` is not a valid secret reference.
    pub fn parse(text: &str) -> Result<Self, ProtectError> {
        SecretRef::parse(text)
            .map(Self)
            .map_err(|e| ProtectError::InvalidArgument(e.to_string()))
    }

    /// Wraps an existing [`SecretRef`].
    #[must_use]
    pub const fn from_secret_ref(secret_ref: SecretRef) -> Self {
        Self(secret_ref)
    }

    /// Returns the underlying [`SecretRef`].
    #[must_use]
    pub const fn as_secret_ref(&self) -> &SecretRef {
        &self.0
    }

    /// Optional explicit secret store name (`None` means the default store).
    #[must_use]
    pub fn store(&self) -> Option<&str> {
        self.0.store()
    }

    /// Secret name.
    #[must_use]
    pub fn name(&self) -> &str {
        self.0.name()
    }
}

impl Default for KeyRef {
    fn default() -> Self {
        #[expect(clippy::expect_used, reason = "DEFAULT_KEY_NAME is statically valid")]
        let secret_ref = SecretRef::new(None, DEFAULT_KEY_NAME).expect("valid default key ref");
        Self(secret_ref)
    }
}

impl Display for KeyRef {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        Display::fmt(&self.0, f)
    }
}

impl FromStr for KeyRef {
    type Err = ProtectError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse(s)
    }
}

impl From<SecretRef> for KeyRef {
    fn from(secret_ref: SecretRef) -> Self {
        Self(secret_ref)
    }
}

impl From<KeyRef> for SecretRef {
    fn from(key_ref: KeyRef) -> Self {
        key_ref.0
    }
}

/// Erasure metadata carried by [`OpenOutcome::Erased`] and returned by [`crate::Protector::destroy`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Erasure {
    /// Instant when the client's key was destroyed, when recorded in the erasure marker.
    #[serde(with = "instant_serde::option", default)]
    pub at: Option<Timestamp>,
    /// Instant after which no copy of the key can remain (typically `at + 30 days`), when known.
    #[serde(with = "instant_serde::option", default)]
    pub complete_after: Option<Timestamp>,
    /// `true` when the key had already been destroyed before a [`crate::Protector::destroy`] call.
    #[serde(default)]
    pub already: bool,
}

impl Erasure {
    /// Erasure with no recorded timestamp (no key, retired key, or hand-written marker without instant).
    #[must_use]
    pub const fn unknown() -> Self {
        Self {
            at: None,
            complete_after: None,
            already: false,
        }
    }

    /// Erasure recorded at `at`, computing `complete_after = at + ERASURE_WAIT`.
    #[must_use]
    pub fn from_optional_at(at: Option<Timestamp>) -> Self {
        match at {
            Some(ts) => Self {
                at: Some(ts),
                complete_after: Some(add_erasure_wait(ts)),
                already: false,
            },
            None => Self::unknown(),
        }
    }
}

pub(crate) fn add_erasure_wait(at: Timestamp) -> Timestamp {
    at.checked_add(ERASURE_WAIT).unwrap_or(Timestamp::MAX)
}

/// Outcome of [`crate::Protector::open`]: either the decrypted value or an expected erasure.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OpenOutcome {
    /// Ciphertext verified and opened to its plaintext value.
    Plain(ProtectedValue),
    /// Value can no longer be read: the client has no key, its key was destroyed, or the key id
    /// was retired from the ring. This is an expected outcome, not an error.
    Erased(Erasure),
}

impl OpenOutcome {
    /// Returns the plaintext value if opened, or `None` if erased.
    #[must_use]
    pub const fn plain(&self) -> Option<&ProtectedValue> {
        match self {
            Self::Plain(v) => Some(v),
            Self::Erased(_) => None,
        }
    }

    /// Returns the erasure details if erased, or `None` if opened.
    #[must_use]
    pub const fn erasure(&self) -> Option<Erasure> {
        match self {
            Self::Plain(_) => None,
            Self::Erased(e) => Some(*e),
        }
    }
}

/// Result of [`crate::Protector::provision`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Provisioned {
    /// Key id of the client's current key.
    pub key_id: String,
    /// `true` when this call created the key, `false` when the client already had one.
    pub created: bool,
}

/// Errors returned by [`crate::Protector`] operations (`docs/contracts/data-protection.md` §10).
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum ProtectError {
    /// The client has no data key and the secret store cannot create one (`NO_KEY`).
    #[error(
        "NO_KEY: client '{client}' has no data key and secret store '{secret}' cannot create one"
    )]
    NoKey {
        /// Client identifier.
        client: String,
        /// Secret reference string.
        secret: String,
    },
    /// The client's data key was destroyed (`ERASED`); writes are refused until an operator removes
    /// the marker.
    #[error("ERASED: client '{client}' data key was destroyed")]
    Erased {
        /// Client identifier.
        client: String,
    },
    /// The client's key could not be read or created right now (secret store or lock store failure,
    /// lock contention/loss, or malformed key ring). Answer `503` or retry; never fall back to
    /// plaintext.
    #[error("client '{client}' data key is unavailable: {reason}")]
    Unavailable {
        /// Client identifier.
        client: String,
        /// Caller-safe explanation (never contains key material or plaintext).
        reason: String,
    },
    /// A stored text is not a valid sealed text for this client and field (bug or tampering).
    #[error("not a sealed text of client '{client}' and field '{field}': {reason}")]
    Malformed {
        /// Client identifier.
        client: String,
        /// Field label (empty when checked without a field).
        field: String,
        /// Caller-safe explanation (never contains ciphertext or plaintext).
        reason: String,
    },
    /// Invalid argument passed to a data-protection API.
    #[error("invalid data-protection argument: {0}")]
    InvalidArgument(String),
    /// A field was not declared on this [`crate::Protector`] (programming error).
    #[error("unknown protected field '{0}': declare it on the protector before use")]
    UnknownField(String),
    /// The secret store is read-only (`env`, `file`) and cannot write keys or erasure markers.
    #[error("secret store '{secret}' for client '{client}' is read-only")]
    ReadOnlySecretStore {
        /// Client identifier.
        client: String,
        /// Secret reference string.
        secret: String,
    },
}

impl ProtectError {
    /// Reports whether this error represents transient/key-store unavailability.
    #[must_use]
    pub const fn is_unavailable(&self) -> bool {
        matches!(self, Self::Unavailable { .. })
    }
}
