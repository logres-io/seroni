//! Per-client field-level data protection, blind indexes, and crypto-shredding
//! (`docs/contracts/data-protection.md`).
//!
//! # Overview
//!
//! - [`ProtectedField`] declares a field label (bound into every ciphertext and derived key) and an
//!   optional normalisation function for equality search.
//! - [`ProtectedValue`] holds plaintext in memory, redacts itself as `[protected]` in [`Display`](std::fmt::Display)
//!   and [`Debug`](std::fmt::Debug), refuses serde serialization, compares in constant time, and
//!   zeroizes its buffer on drop.
//! - [`Protector`] seals and opens values with AES-256-GCM (keys derived per field via
//!   HKDF-SHA-256), computes keyed blind indexes with HMAC-SHA-256, coordinates concurrent
//!   first-write key creation under `seroni-locks`, supports key rotation via [`Protector::re_seal`]
//!   and [`Protector::needs_reseal`], and performs crypto-shredding via [`Protector::destroy`].

mod crypto;
mod error;
mod field;
mod protector;
mod ring;
mod value;

pub use error::{
    DEFAULT_KEY_NAME, ERASURE_WAIT, Erasure, KeyRef, OpenOutcome, ProtectError, Provisioned,
};
pub use field::{MAX_LABEL_LENGTH, ProtectedField, is_valid_label};
pub use protector::{MODULE_ID, ProtectDeclared, ProtectModule, Protector, ProtectorBuilder};
pub use ring::{
    KEY_LENGTH, KeyRing, MARKER_PREFIX, MAX_KEYS, MAX_KID_LENGTH, ParsedSecret,
    format_erasure_marker, parse_erasure_marker, parse_secret, valid_kid,
};
pub use value::{ProtectedValue, REDACTED};
