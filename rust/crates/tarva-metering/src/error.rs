//! Error types for usage metering and advisory quota checks.

use thiserror::Error;

/// Errors returned by [`crate::Meters`] operations (recording, checking, or reading outbox rows).
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum MeteringError {
    /// Usage is always scoped to a client; the platform context (`_platform`) names none.
    #[error(
        "metering: usage is always for a client, and the platform's own context (_platform) names none"
    )]
    PlatformClient,

    /// The meter was not declared with [`crate::MeteringModule`] (or differs from the declared
    /// definition).
    #[error("metering: the meter '{code}' was not declared with MeteringModule")]
    UndeclaredMeter {
        /// The meter code passed by the caller (may be empty).
        code: String,
    },

    /// Quantity is outside `1..=1_000_000_000_000`.
    #[error(
        "metering: a quantity on '{meter}' must be a whole number from {min} to {max}, not {quantity}"
    )]
    InvalidQuantity {
        /// Declared meter code.
        meter: String,
        /// Rejected quantity.
        quantity: i64,
        /// Minimum accepted quantity (`1`).
        min: i64,
        /// Maximum accepted quantity (`1_000_000_000_000`).
        max: i64,
    },

    /// Reference is empty/blank or longer than [`crate::MAX_REFERENCE_LENGTH`] characters.
    #[error("metering: invalid reference: {reason}")]
    InvalidReference {
        /// Why the reference was rejected.
        reason: String,
    },

    /// Correlation id exceeds [`crate::MAX_CORRELATION_LENGTH`] characters.
    #[error(
        "metering: the Context's correlation id is {len} characters; the platform takes at most {max}"
    )]
    InvalidCorrelationId {
        /// Actual length.
        len: usize,
        /// Maximum accepted length (`100`).
        max: usize,
    },

    /// Serialization failure while constructing a usage payload.
    #[error("metering: failed to serialize usage payload: {0}")]
    Serialization(String),

    /// Database failure while reading or updating `outbox_messages`.
    #[error("metering: database error: {0}")]
    Database(String),
}

/// Errors returned by [`crate::MeteringPlatform::check`].
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum PlatformCheckError {
    /// The platform refused the check request (HTTP 4xx: e.g. `METER_NOT_FOUND`,
    /// `METER_NOT_OWNED`, `CLIENT_NOT_FOUND`, `CLIENT_FORBIDDEN`, `INVALID_CHECK`).
    ///
    /// This indicates an application bug (an unsynced meter or an unserved client). The check
    /// treats it as unavailable (decided by [`crate::WhenUnavailable`]) and logs at `ERROR`.
    #[error("the platform refused the usage check (HTTP {status}): {code}")]
    Refused {
        /// HTTP 4xx status code.
        status: u16,
        /// Platform error code.
        code: String,
    },

    /// The platform could not be reached, timed out, returned HTTP 5xx, or answered with an
    /// unreadable payload. Treated as unavailable and logged at `WARN`.
    #[error("usage check unavailable: {0}")]
    Unavailable(String),
}
