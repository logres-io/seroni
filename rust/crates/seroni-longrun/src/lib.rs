//! Durable multi-step long-running operations (`docs/contracts/long-running-operations.md`).
//!
//! Long-running work (exports, imports, bulk changes) is modeled as a typed [`Kind<P, C, R>`]:
//!
//! - Started atomically inside a use case via [`LongRuns::start`] and [`Started::step`]
//!   (enforcing per-client concurrent run limits with `LONG_RUN_LIMIT`, inserting the
//!   `fw_long_runs` record, and writing the initial work job and deadline durable timer to
//!   `outbox_messages`).
//! - Executed in bounded transactional steps via [`LongRuns::handle`] and [`LongRuns::deliver`],
//!   with automatic hand-over, exponential retry backoff, cancellation checks, deadline timeouts,
//!   throttled `long-run.changed` pushes, and terminal `{application}:long-run:run:ended` events.
//! - Exposed to callers via [`LongRuns::mount`] (`GET {base}/long-runs/{id}`,
//!   `GET {base}/long-runs`, `POST {base}/long-runs/{id}/cancel`, and optional
//!   `GET {base}/long-runs/{id}/result` with signed 303 redirects) and [`LongRuns::accepted`].
//! - Wired to FlowCatalyst's named `long-runs` dispatch endpoint via
//!   `seroni_logres::serve_long_runs` and [`long_runs_definitions`]: in production the
//!   deliveries come from the platform through the integration module's receivers. Also hourly
//!   overdue repair ([`LongRuns::repair`]), optional in-process local delivery
//!   (`APP_ENV=local|test` only), and deterministic test support in
//!   [`testing::LongRunTestPlatform`].

mod event;
mod http;
mod jobrows;
mod kind;
mod local;
mod module;
mod push;
mod receiver;
mod record;
mod repair;
mod start;
pub mod testing;
mod worker;

pub use event::{ENDED_EVENT_DESCRIPTION, ENDED_EVENT_NAME, Ended, ended_type};
pub use http::{ListOptions, RunError, RunObject, RunPage, RunProgress, RunView, operation_specs};
pub use kind::{
    CODE_CHECKPOINT_INVALID, CODE_CHECKPOINT_TOO_LARGE, CODE_LIMIT, CODE_MAX_STEPS_EXCEEDED,
    CODE_PARAMS_INVALID, CODE_PARAMS_TOO_LARGE, CODE_PROGRESS_INVALID, CODE_RESULT_INVALID,
    CODE_RESULT_TOO_LARGE, CODE_STEP_FAILED, CODE_TIMED_OUT, DEFAULT_MAX_ACTIVE,
    DEFAULT_STEP_ATTEMPTS, DEFAULT_TIME_LIMIT, Kind, MAX_MAX_ACTIVE, MAX_PROGRESS_DETAIL_BYTES,
    MAX_STEP_ATTEMPTS, MAX_TIME_LIMIT, MIN_MAX_ACTIVE, MIN_STEP_ATTEMPTS, MIN_TIME_LIMIT, Progress,
    ResultObject, StepContext, StepError, StepOutcome, object_key, object_prefix,
};
pub use local::{LOCAL_LOOP_NAME, LOCAL_POLL_INTERVAL, LOCAL_PRINCIPAL, LOCAL_TARGET};
pub use module::{
    DEFAULT_BASE_PATH, DEFAULT_DELIVERY_BUDGET, DEFAULT_MAX_CHECKPOINT_BYTES,
    DEFAULT_MAX_RESULT_BYTES, DEFAULT_PROGRESS_INTERVAL, DEFAULT_REPAIR_GRACE,
    DEFAULT_REPAIR_INTERVAL, DEFAULT_RETRY_BACKOFF, LongRunBuilder, LongRunDeclared, LongRunError,
    LongRunModule, LongRuns, MAX_DELIVERY_BUDGET, MAX_PROGRESS_INTERVAL, MAX_REPAIR_DURATION,
    MAX_RETRY_BACKOFF, MAX_STORED_BYTES, MIN_REPAIR_DURATION, MIN_STORED_BYTES, MODULE_ID,
    RESULT_LINK_EXPIRY, migration_set, settings, table,
};
pub use push::{LongRunPushes, PUSH_TYPE, any_topic_pattern, own_topic_pattern};
pub use receiver::{
    ENDPOINT_NAME, LongRunDefinitions, LongRunEventTypeDef, job_code_pattern, long_runs_definitions,
};
pub use record::{
    AUDIT_ENTITY_TYPE, ID_PREFIX, ID_PREFIX_STR, ParseStateError, Run, State, TABLE_NAME,
};
pub use repair::{REPAIR_LOCK_NAME, REPAIR_LOOP_NAME, REPAIR_PRINCIPAL};
pub use start::{Delivery, StartError, Started};
pub use worker::Disposition;
