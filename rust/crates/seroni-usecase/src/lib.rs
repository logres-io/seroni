//! The write path (write-path contract; Rust design sections 1.6 and capabilities section 3): use
//! cases with validate, authorize and execute, the runner that applies a plan atomically with
//! optimistic locking and client scoping, events, audit rows and dispatch jobs written to the
//! SDK-compatible outbox in the same transaction.
//!
//! Persistence state is the framework's: a [`Fresh`] aggregate (made in this attempt, for the
//! context's client) is inserted, a [`Loaded`] one (found by a repository) is updated; the type
//! decides. `execute` receives an [`Authorized`] command, which only the runner can make, and
//! success is a [`Committed`] event, which only the runner can make.

mod aggregate;
mod dispatch;
mod error;
mod event;
mod outbox;
pub mod outbox_worker;
mod plan;
pub mod push;
mod repository;
mod usecase;

use seroni_core::{Declarations, Module, ModuleId};

pub use aggregate::{
    Aggregate, Fresh, Loaded, Version, VersionCheck, VersionError, Write, require_version,
};
pub use dispatch::{
    DispatchJob, DispatchJobBuilder, DispatchJobError, Kind as DispatchKind, Mode as DispatchMode,
    PLATFORM_CLIENT, Queue as DispatchQueue,
};
pub use error::{ErrorCode, ErrorKind, STALE_AGGREGATE, UseCaseError};
pub use event::{DomainEvent, ErasedEvent, EventMetadata, EventType, Events};
pub use outbox::{
    AuditData, AuditEntry, INSERT_SQL, MAX_OUTBOX_ITEM_ID, OutboxItem, OutboxItemType,
    OutboxWriter, Sink, SinkError, migration_set,
};
pub use outbox_worker::{
    LOCAL_PRINCIPAL, OutboxAuditDelivery, OutboxAuditHandler, OutboxDispatchDelivery,
    OutboxDispatchHandler, OutboxDispatchResult, OutboxEventDelivery, OutboxEventHandler,
    OutboxMailHandler, OutboxWorker, OutboxWorkerOptions, PRUNE_LOOP_NAME, RECOVERY_LOOP_NAME,
    STANDALONE_TARGET_HOST, WORKER_LOOP_NAME, WORKER_MODULE_ID,
};
pub use plan::{Appender, ModuleStep, Plan, StatementWrite};
pub use push::{Push, PushValidationError};
pub use repository::Repository;
/// The Java `Instant.toString()`, as the outbox payloads carry it (re-exported from `seroni-core`).
pub use seroni_core::instant_text;
pub use usecase::{
    Attempts, Authorized, Committed, ConflictPolicy, Grant, LoadedUseCase, UseCase, UseCaseName,
    UseCases, Valid, plan_authorized_of, plan_loaded_authorized_of, plan_loaded_of, plan_of,
};

/// Contributes the outbox table's migration set (`outbox`: the SDK's file byte for byte, then the
/// `client_id` widening). Build the runner with [`UseCases::build`].
#[derive(Debug, Default, Clone, Copy)]
pub struct OutboxModule;

impl Module for OutboxModule {
    type Declared = ();

    fn id(&self) -> ModuleId {
        ModuleId::of("outbox")
    }

    fn declare(self, d: &mut Declarations<'_>) {
        d.migrations(migration_set());
    }
}
