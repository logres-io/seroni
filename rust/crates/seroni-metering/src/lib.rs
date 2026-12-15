//! Per-client usage metering, advisory quota checks, and outbox refusal accounting
//! (`docs/contracts/metering.md`).
//!
//! - Declare meters with [`Meter::new`] and pass them to [`MeteringModule::new`] on
//!   [`seroni_core::AppBuilder::module`].
//! - Build [`Meters`] during boot with [`Meters::builder`].
//! - Inside a use case's `execute`, record usage atomically with [`Meters::record`] and attach the
//!   returned [`seroni_usecase::ModuleStep`] to the plan via `Plan::and_step`.
//! - Before expensive work, consult quotas with [`Meters::check`], explicitly choosing
//!   [`WhenUnavailable::Allow`] or [`WhenUnavailable::Refuse`], and map refusals via
//!   [`CheckAnswer::refusal`].

mod check;
mod error;
mod meter;
mod module;
mod platform;
mod record;
#[cfg(feature = "postgres")]
mod refusals;
pub mod testing;

pub use check::{CODE_QUOTA_EXCEEDED, CheckAnswer, MAX_CACHE_ENTRIES, WhenUnavailable};
pub use error::{MeteringError, PlatformCheckError};
pub use meter::{
    MAX_CODE_LENGTH, MAX_DESCRIPTION_LENGTH, MAX_NAME_LENGTH, MAX_UNIT_LENGTH, Meter,
    MeterDefinition, MeterSyncPayload, SYNC_CATEGORY, is_valid_meter_code, is_valid_unit,
    meter_definitions,
};
pub use module::{
    MAX_CACHE_TTL, MAX_CHECK_TIMEOUT, MAX_REFUSALS_INTERVAL, MIN_CHECK_TIMEOUT,
    MIN_REFUSALS_INTERVAL, MODULE_ID, MeteringDeclared, MeteringDriver, MeteringModule, Meters,
    MetersBuilder, settings,
};
pub use platform::{
    CheckQuestion, CheckReply, HttpMeteringPlatform, MeteringPlatform, QuotaWindow, RemainingLimit,
    USAGE_CHECK_PATH,
};
pub use record::{
    MAX_CORRELATION_LENGTH, MAX_QUANTITY, MAX_REFERENCE_LENGTH, MIN_QUANTITY, RecordOptions,
    format_usage_payload,
};
#[cfg(feature = "postgres")]
pub use refusals::{
    REFUSAL_COUNTED_KEY, REFUSALS_LEASE, REFUSALS_LOCK_NAME, REFUSALS_LOOP_NAME, REFUSALS_PER_PASS,
    UNDECLARED_METER, UNKNOWN_CODE, extract_refusal_code,
};
