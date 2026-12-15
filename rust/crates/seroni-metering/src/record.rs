//! Usage recording and `USAGE` outbox payload formatting
//! (`docs/contracts/metering.md` sections 3 & 4).

use jiff::Timestamp;
use serde::Serialize;
use seroni_core::instant_text;

use crate::error::MeteringError;

/// Smallest accepted usage quantity (`1`).
pub const MIN_QUANTITY: i64 = 1;

/// Largest accepted usage quantity (`1_000_000_000_000`).
pub const MAX_QUANTITY: i64 = 1_000_000_000_000;

/// Longest accepted reference string in Unicode scalar characters (`200`).
pub const MAX_REFERENCE_LENGTH: usize = 200;

/// Longest accepted correlation id in bytes/characters (`100`).
pub const MAX_CORRELATION_LENGTH: usize = 100;

/// Optional fields attached to a [`crate::Meters::record`] call.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RecordOptions {
    reference: Option<String>,
}

impl RecordOptions {
    /// Default recording options (no reference).
    #[must_use]
    pub const fn new() -> Self {
        Self { reference: None }
    }

    /// Creates options naming the entity id the usage is for (for example an order id or file id),
    /// at most [`MAX_REFERENCE_LENGTH`] characters.
    ///
    /// Never pass a person's name, address, or e-mail: the usage ledger is append-only and is not
    /// covered by an application's erasure.
    #[must_use]
    pub fn with_reference(reference: impl Into<String>) -> Self {
        Self {
            reference: Some(reference.into()),
        }
    }

    /// Sets the reference on an existing [`RecordOptions`].
    #[must_use]
    pub fn reference(mut self, reference: impl Into<String>) -> Self {
        self.reference = Some(reference.into());
        self
    }

    /// Returns the configured reference, if any.
    #[must_use]
    pub fn reference_str(&self) -> Option<&str> {
        self.reference.as_deref()
    }
}

/// Validates an optional reference string (when `Some`, must be non-blank and at most
/// [`MAX_REFERENCE_LENGTH`] Unicode scalar characters).
pub(crate) fn validate_reference(reference: Option<&str>) -> Result<(), MeteringError> {
    if let Some(r) = reference {
        if r.trim().is_empty() {
            return Err(MeteringError::InvalidReference {
                reason: "reference must not be blank (omit it when there is none)".to_owned(),
            });
        }
        let len = r.chars().count();
        if len > MAX_REFERENCE_LENGTH {
            return Err(MeteringError::InvalidReference {
                reason: format!("reference is {len} characters; at most {MAX_REFERENCE_LENGTH}"),
            });
        }
    }
    Ok(())
}

/// Wire JSON representation of a `USAGE` outbox payload (`conformance/outbox/outbox-usage.json`),
/// with fields in exact contract order: `id`, `meter`, `quantity`, `occurredAt`, `clientCode`,
/// `correlationId`, and optional `reference`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UsagePayload<'a> {
    id: &'a str,
    meter: &'a str,
    quantity: i64,
    occurred_at: String,
    client_code: &'a str,
    correlation_id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    reference: Option<&'a str>,
}

/// Formats a `USAGE` outbox payload byte-for-byte matching `conformance/outbox/outbox-usage.json`:
///
/// - Field order: `id`, `meter`, `quantity`, `occurredAt`, `clientCode`, `correlationId`, and
///   `reference` (omitted when `None`).
/// - `occurredAt` uses Java's `Instant.toString()` format ([`seroni_core::instant_text`]).
/// - No HTML escaping (`<`, `>`, `&` are preserved literally).
///
/// # Errors
///
/// Returns [`MeteringError::Serialization`] if JSON encoding fails.
pub fn format_usage_payload(
    id: &str,
    meter: &str,
    quantity: i64,
    occurred_at: Timestamp,
    client_code: &str,
    correlation_id: &str,
    reference: Option<&str>,
) -> Result<String, MeteringError> {
    let payload = UsagePayload {
        id,
        meter,
        quantity,
        occurred_at: instant_text(occurred_at),
        client_code,
        correlation_id,
        reference,
    };
    serde_json::to_string(&payload).map_err(|e| MeteringError::Serialization(e.to_string()))
}
