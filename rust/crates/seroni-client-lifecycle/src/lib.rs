//! Client onboarding, suspension, export, and offboarding lifecycle registry
//! (`docs/contracts/tenant-lifecycle.md`).
//!
//! Provides:
//! - Registry persistence (`fw_clients`, `fw_client_purges`) and [`migration_set`].
//! - Pure state-machine transition engine ([`ClientState`], [`decide`]) matching
//!   `conformance/client-lifecycle/transitions.json`.
//! - HTTP and dispatch gates ([`http_verdict`], [`dispatch_verdict`], [`ClientRegistry::gate`],
//!   [`ClientRegistry::check`], [`ClientRegistry::admit`]) matching
//!   `conformance/client-lifecycle/gate.json`.
//! - Explicit lifecycle hooks (`on_onboard`, `on_suspend`, `on_resume`, `on_export`,
//!   `before_erase`, `on_purge` with [`Kept`] retention accounting) orchestrated over
//!   `seroni-longrun`, `seroni-objectstore`, and optional `seroni-protect`.
//! - Platform receiver integration (`seroni_logres::client_lifecycle`), export routes marked
//!   `open_to_held_clients`, operators-only admin section `clients`, static client mode, and
//!   deterministic test driver [`testing::ClientLifecycleTestPlatform`].

mod deliver;
mod gate;
mod hooks;
mod http;
mod module;
mod receiver;
mod reconcile;
mod runs;
mod source;
mod state;
mod static_clients;
mod store;
pub mod testing;
mod usecases;

pub use deliver::Disposition;
pub use gate::{
    Admission, CODE_CLOSED, CODE_NOT_READY, CODE_NOT_SERVED, CODE_SUSPENDED, HttpRefusal,
    NOT_READY_RETRY, ONBOARDING_DEFER, UNKNOWN_DEFER, dispatch_verdict, each, http_verdict,
};
pub use hooks::{
    ExportFile, ExportFiles, ExportStep, HookCount, HookError, HookOutcome, HookPoint, HookStep,
    Kept, Manifest,
};
pub use http::{
    ClientDetail, ClientList, ClientView, ConfirmDateBody, ExportView, PurgeWithoutExportBody,
    SECTION_ID, manage_permission, view_permission,
};
pub use module::{
    ClientLifecycleDeclared, ClientLifecycleModule, ClientRegistry, ClientRegistryBuilder,
    DEFAULT_BACKUP_RETENTION, DEFAULT_BASE_PATH, DEFAULT_CACHE_TTL, DEFAULT_EXPORT_LINK_EXPIRY,
    DEFAULT_MIN_WAIT, DEFAULT_PURGE_LEAD, DEFAULT_RECONCILE_INTERVAL, DEFAULT_SUSPENDED_DEFER,
    DEFAULT_TRANSITION_ATTEMPTS, DEFAULT_UNKNOWN_RECHECK, FILL_LOOP_NAME, LifecycleError,
    MODULE_ID, RECONCILE_LOCK_NAME, RECONCILE_LOOP_NAME, check_prefix, migration_set, settings,
};
pub use receiver::{
    ANNOUNCEMENT_TYPE, ENDPOINT_NAME, LIFECYCLE_SUBSCRIPTION, LifecycleDefinitions,
    LifecycleEventTypeDef, LifecycleSubscriptionDef, job_code_pattern, lifecycle_definitions,
    run_kinds,
};
pub use reconcile::Reconciled;
pub use runs::{
    EXPORT_KIND_NAME, JOB_CLEANUP, JOB_PURGE, JOB_REPORT, KEY_ERASURE_WAIT, LifecycleJob,
    TRANSITION_KIND_NAME, framework_tables,
};
pub use source::{
    ClaimAnswer, PLATFORM_ACTIVE, PLATFORM_GONE, PLATFORM_INACTIVE, PLATFORM_SUSPENDED,
    PlatformOffboarding, PlatformSource, PlatformState, PurgeProof, SourceError,
};
pub use state::{
    Client, ClientState, EVENT_NAMES, FAILURE_CLAIM_REFUSED, FAILURE_DATE_TOO_NEAR,
    FAILURE_EXPORT_NOT_DONE, FAILURE_GONE_WITHOUT_OFFBOARDING, FAILURE_IDENTIFIER_REUSED,
    LifecycleEvent, ParseStateError, RowFacts, State, TRANSITION_ONBOARD, TRANSITION_PURGE,
    TRANSITION_RESUME, TRANSITION_SUSPEND, TransitionDecision, decide, event_type,
};
pub use store::{PURGES_TABLE, PurgeRecord, TABLE_NAME};
