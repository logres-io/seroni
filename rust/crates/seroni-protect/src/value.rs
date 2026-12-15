//! Protected plaintext value type (`docs/contracts/data-protection.md` §5).

use std::fmt::{Debug, Display, Formatter, Result as FmtResult};

use ring::digest::{SHA256, digest};
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

/// Fixed redaction text emitted by [`Display`] and [`Debug`] for [`ProtectedValue`].
pub const REDACTED: &str = "[protected]";

/// Plaintext of a protected field while held in memory (`docs/contracts/data-protection.md` §5).
///
/// - [`Display`] and [`Debug`] always redact as `[protected]`.
/// - Deliberately implements **neither** `serde::Serialize` nor `serde::Deserialize`, so embedding
///   a `ProtectedValue` in a serialized response DTO or event fails at compile time instead of at
///   runtime:
///
/// ```compile_fail
/// use seroni_protect::ProtectedValue;
/// use serde::Serialize;
///
/// #[derive(Serialize)]
/// struct BadResponse {
///     identity_number: ProtectedValue,
/// }
/// ```
///
/// ```compile_fail
/// use seroni_protect::ProtectedValue;
/// use serde::Deserialize;
///
/// #[derive(Deserialize)]
/// struct BadRequest {
///     identity_number: ProtectedValue,
/// }
/// ```
///
/// - [`PartialEq`] compares in constant time over SHA-256 digests so neither content nor length
///   leaks via timing.
/// - Underlying bytes are zeroized on drop via `zeroize`.
/// - Extract the plaintext only via [`ProtectedValue::reveal`], after checking permissions.
#[derive(Clone)]
pub struct ProtectedValue(Zeroizing<String>);

impl ProtectedValue {
    /// Wraps a plaintext string.
    #[must_use]
    pub fn new(plaintext: impl Into<String>) -> Self {
        Self(Zeroizing::new(plaintext.into()))
    }

    /// Returns the plaintext string slice.
    ///
    /// Never log, trace, emit in an error message, or copy into an event/audit row.
    #[must_use]
    pub fn reveal(&self) -> &str {
        self.0.as_str()
    }

    /// Reports whether the wrapped plaintext is empty.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// Compares two protected values in constant time over SHA-256 digests so neither content nor
    /// length leaks in timing.
    #[must_use]
    pub fn ct_eq(&self, other: &Self) -> bool {
        let a = digest(&SHA256, self.0.as_bytes());
        let b = digest(&SHA256, other.0.as_bytes());
        a.as_ref().ct_eq(b.as_ref()).into()
    }
}

impl Display for ProtectedValue {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        f.write_str(REDACTED)
    }
}

impl Debug for ProtectedValue {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        f.write_str(REDACTED)
    }
}

impl PartialEq for ProtectedValue {
    fn eq(&self, other: &Self) -> bool {
        self.ct_eq(other)
    }
}

impl Eq for ProtectedValue {}
