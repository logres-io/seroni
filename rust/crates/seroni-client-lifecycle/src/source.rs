//! Platform source abstraction (`docs/contracts/tenant-lifecycle.md` §§12, 18a).
//!
//! The HTTP implementation backed by `PlatformClient` (`PlatformLifecycleSource`) lives in
//! `seroni_logres::client_lifecycle`.

use jiff::Timestamp;
use serde::{Deserialize, Serialize};
use seroni_core::{BoxFuture, ClientId};

/// Platform client status: active.
pub const PLATFORM_ACTIVE: &str = "ACTIVE";
/// Platform client status: suspended.
pub const PLATFORM_SUSPENDED: &str = "SUSPENDED";
/// Platform client status: inactive (deactivated).
pub const PLATFORM_INACTIVE: &str = "INACTIVE";
/// Local status recorded when the platform no longer knows the client or its entitlement.
pub const PLATFORM_GONE: &str = "GONE";

/// An offboarding announced by the platform: the instant by which this application must have
/// destroyed the client's data and its key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformOffboarding {
    /// Platform offboarding id (`cof_...`).
    pub id: String,
    /// When the operator announced the offboarding.
    #[serde(with = "seroni_core::instant_serde")]
    pub announced_at: Timestamp,
    /// Instant by which the application must have destroyed the client's data and key.
    #[serde(with = "seroni_core::instant_serde")]
    pub offboard_date: Timestamp,
    /// When this application claimed the offboarding, if claimed.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "seroni_core::instant_serde::option"
    )]
    pub claimed_at: Option<Timestamp>,
}

/// What the platform says about one client for this application.
///
/// Never carries a client name, a status reason, or a note.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlatformState {
    /// Platform client id (`clt_...`).
    pub platform_id: String,
    /// Client identifier code (absent when `found == false`).
    pub client: Option<ClientId>,
    /// Platform status (`ACTIVE`, `SUSPENDED`, or `INACTIVE`).
    pub status: String,
    /// Whether this application is enabled for the client (the entitlement).
    pub enabled: bool,
    /// When the entitlement row was created.
    pub entitled_at: Option<Timestamp>,
    /// Open offboarding for this application, if any.
    pub offboarding: Option<PlatformOffboarding>,
    /// Monotonically increasing revision raised on every change for this application.
    pub revision: i64,
}

impl PlatformState {
    /// Builds a `PlatformState` placeholder representing a client the platform no longer knows.
    #[must_use]
    pub fn gone(platform_id: impl Into<String>, client: Option<ClientId>) -> Self {
        Self {
            platform_id: platform_id.into(),
            client,
            status: String::new(),
            enabled: false,
            entitled_at: None,
            offboarding: None,
            revision: 0,
        }
    }
}

/// Platform answer to a purge claim.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ClaimAnswer {
    /// Purge accepted; the platform will no longer allow cancellation.
    Accepted,
    /// The offboarding was cancelled; do not purge.
    Cancelled,
    /// The platform knows no such offboarding for this application; do not purge.
    Unknown,
}

impl ClaimAnswer {
    /// Wire string representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Accepted => "ACCEPTED",
            Self::Cancelled => "CANCELLED",
            Self::Unknown => "UNKNOWN",
        }
    }
}

/// Purge instants reported to the platform after a completed purge (contract §18a).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PurgeProof {
    /// When the purge started (`PURGING` written).
    pub purge_started_at: Timestamp,
    /// When the data key was destroyed, if the application held one.
    pub key_destroyed_at: Option<Timestamp>,
    /// When the purge completed (`PURGED` written).
    pub purged_at: Timestamp,
    /// Date after which no backup holds the client's rows or key.
    pub no_copy_after: Timestamp,
}

/// Error returned by a [`PlatformSource`] call.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct SourceError {
    /// Diagnostic message (never contains tokens or customer data).
    pub message: String,
    /// Whether this failure represents a transient/unreachable platform condition.
    pub unavailable: bool,
}

impl SourceError {
    /// Creates an unreachable/transient source error.
    #[must_use]
    pub fn unavailable(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            unavailable: true,
        }
    }

    /// Creates a protocol/decode source error.
    #[must_use]
    pub fn protocol(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            unavailable: false,
        }
    }
}

/// What the lifecycle module asks of the platform (contract §12).
pub trait PlatformSource: Send + Sync {
    /// Lists every client that has an entitlement row for this application.
    fn list(&self) -> BoxFuture<'_, Result<Vec<PlatformState>, SourceError>>;

    /// Reads one client by its platform id (`clt_...`). Returns `Ok(None)` on `404 CLIENT_STATE_NOT_FOUND`.
    fn one<'a>(
        &'a self,
        platform_id: &'a str,
    ) -> BoxFuture<'a, Result<Option<PlatformState>, SourceError>>;

    /// Claims an offboarding before starting a purge.
    fn claim<'a>(
        &'a self,
        offboarding_id: &'a str,
    ) -> BoxFuture<'a, Result<ClaimAnswer, SourceError>>;

    /// Reports a completed purge to the platform, returning when the platform recorded it.
    fn report<'a>(
        &'a self,
        offboarding_id: &'a str,
        proof: &'a PurgeProof,
    ) -> BoxFuture<'a, Result<Timestamp, SourceError>>;
}
