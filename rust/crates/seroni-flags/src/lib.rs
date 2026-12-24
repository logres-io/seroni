//! Feature flags (`BOOL` and closed `ENUM` only, `docs/contracts/flags.md`).

mod eval;
mod flag;
#[cfg(feature = "postgres")]
mod postgres;
mod store;

pub use eval::{
    Clause, ClauseOp, ClientOverride, EvalContext, EvalReason, EvalResult, FlagState,
    IndexedSnapshot, Rollout, Rule, Snapshot, evaluate_state, rollout_bucket,
};
pub use flag::{
    FlagDefinition, FlagError, FlagValue, Governance, Lifecycle, MAX_DESCRIPTION_LENGTH, MODULE_ID,
    TRACING_CAPTURE_KEY, ValueType, is_valid_enum_value, is_valid_key, tracing_capture,
};
#[cfg(feature = "postgres")]
pub use postgres::{PostgresFlagStore, migration_set};
#[cfg(feature = "redis")]
pub use store::RedisFlagStore;
pub use store::{FlagStore, Flags, MemoryFlagStore};
