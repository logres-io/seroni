//! Use cases and the runner (write-path contract sections 3, 3a, 4, 4a, and 5).

use std::collections::BTreeMap;
use std::ops::Deref;
use std::panic::AssertUnwindSafe;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use std::{fmt, panic};

use futures::FutureExt;
use rand::Rng;
use seroni_core::metrics::{Counter, Metrics, MetricsError, Timer};
use seroni_core::{Clock, Context, Ids, Permission, PrincipalKind};
use seroni_db::{Databases, Db, JoinedTx, Reader, Tx};
use tokio::time::{self, Instant};

use crate::error::{ErrorCode, ErrorKind, UseCaseError};
use crate::event::{DomainEvent, ErasedEvent};
use crate::outbox::{AuditData, AuditEntry, OutboxWriter, Sink, SinkError};
use crate::plan::{AfterCommitFn, Applied, Plan, Step, StepAction, StepEvent};
use crate::push::DEFAULT_MAX_DATA_BYTES;

/// A use-case name, `[a-z][a-z0-9-]*`, for logs, metrics and the audit row; checked during
/// constant evaluation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UseCaseName(&'static str);

impl UseCaseName {
    /// A name.
    ///
    /// # Panics
    ///
    /// When `text` does not match `[a-z][a-z0-9-]*`; in a `const` that is a compile error.
    #[must_use]
    pub const fn of(text: &'static str) -> Self {
        let b = text.as_bytes();
        assert!(
            !b.is_empty() && b[0].is_ascii_lowercase(),
            "use case name must match [a-z][a-z0-9-]*"
        );
        let mut i = 1;
        while i < b.len() {
            assert!(
                b[i].is_ascii_lowercase() || b[i].is_ascii_digit() || b[i] == b'-',
                "use case name must match [a-z][a-z0-9-]*"
            );
            i += 1;
        }
        Self(text)
    }

    /// The name.
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        self.0
    }
}

/// The number of attempts of a retrying use case, 2 to 10.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Attempts(u8);

impl Attempts {
    /// The number.
    #[must_use]
    pub fn get(self) -> u8 {
        self.0
    }
}

/// What to do when an attempt finds the data changed underneath it (a stale aggregate, a
/// serialization failure, a deadlock).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConflictPolicy {
    /// Fail with `CONFLICT` / `STALE_AGGREGATE` at the first conflict (the default).
    Fail,
    /// Run the whole use case again from the start, up to `attempts` in total, waiting `backoff`
    /// (times a random factor from 0.5 to 1.5) between them.
    Retry {
        /// Attempts in total.
        attempts: Attempts,
        /// The base wait.
        backoff: Duration,
    },
}

impl ConflictPolicy {
    /// A retry policy.
    ///
    /// # Panics
    ///
    /// When `attempts` is not 2 to 10; in a `const` that is a compile error.
    #[must_use]
    pub const fn retry(attempts: u8, backoff: Duration) -> Self {
        assert!(
            attempts >= 2 && attempts <= 10,
            "retry attempts must be 2 to 10"
        );
        Self::Retry {
            attempts: Attempts(attempts),
            backoff,
        }
    }

    fn max_attempts(self) -> u8 {
        match self {
            Self::Fail => 1,
            Self::Retry { attempts, .. } => attempts.0,
        }
    }
}

/// A command that passed `validate`. Only the runner makes one.
#[derive(Debug, Clone, Copy)]
pub struct Valid<'a, C>(&'a C);

impl<C> Deref for Valid<'_, C> {
    type Target = C;
    fn deref(&self) -> &C {
        self.0
    }
}

/// A command that passed `validate` and `authorize`: what `load`, `authorize_loaded`, and
/// `execute` receive. Only the runner makes one, so business logic never runs on an unchecked
/// command.
#[derive(Debug, Clone, Copy)]
pub struct Authorized<'a, C>(&'a C);

impl<C> Deref for Authorized<'_, C> {
    type Target = C;
    fn deref(&self) -> &C {
        self.0
    }
}

/// What `authorize` and `authorize_loaded` return when access is granted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Grant(());

impl Grant {
    /// The operation is deliberately open (Java `Authorize.PUBLIC`): greppable.
    #[must_use]
    pub const fn public() -> Self {
        Self(())
    }

    /// The use case checked the context (or loaded record) and allows it.
    #[must_use]
    pub const fn allowed() -> Self {
        Self(())
    }

    /// Explicit opt-out for [`LoadedUseCase::authorize_loaded`] when no record-level check applies
    /// (Go `usecase.NoRecordCheck`): greppable.
    #[must_use]
    pub const fn no_record_check() -> Self {
        Self(())
    }

    /// Grants when `ctx` holds a permission matching `permission`, else returns an
    /// `AUTHORIZATION / PERMISSION_REQUIRED` error.
    ///
    /// # Errors
    ///
    /// `AUTHORIZATION / PERMISSION_REQUIRED` when the context lacks the permission.
    pub fn require(ctx: &Context, permission: &Permission) -> Result<Self, UseCaseError> {
        if ctx.has_permission(permission) {
            Ok(Self(()))
        } else {
            Err(UseCaseError::authorization(
                ErrorCode::of("PERMISSION_REQUIRED"),
                format!("The permission {permission} is required."),
            ))
        }
    }

    /// Grants when `ctx` has a service principal (`PrincipalKind::Service`), else returns
    /// `AUTHORIZATION / SERVICE_REQUIRED`.
    ///
    /// # Errors
    ///
    /// `AUTHORIZATION / SERVICE_REQUIRED` for non-service principals or absent principals.
    pub fn require_service(ctx: &Context) -> Result<Self, UseCaseError> {
        if ctx.principal_kind() == Some(PrincipalKind::Service) {
            Ok(Self(()))
        } else {
            Err(UseCaseError::authorization(
                ErrorCode::of("SERVICE_REQUIRED"),
                "Only a service may do this.",
            ))
        }
    }
}

/// The successful result of a run: either a committed plan's first event (`is_changed() == true`),
/// or an idempotent [`Plan::no_change`] (`is_changed() == false`, nothing written). Only the
/// runner makes one.
#[derive(Debug, Clone, PartialEq)]
pub struct Committed<E> {
    event: Option<E>,
    no_change_reason: Option<String>,
}

impl<E> Committed<E> {
    fn changed(event: E) -> Self {
        Self {
            event: Some(event),
            no_change_reason: None,
        }
    }

    fn no_change(reason: Option<String>) -> Self {
        Self {
            event: None,
            no_change_reason: reason,
        }
    }

    /// Whether the run committed a change (`true`) or completed as an idempotent no-op (`false`).
    #[must_use]
    pub fn is_changed(&self) -> bool {
        self.event.is_some()
    }

    /// The committed result event, or `None` when [`Self::is_changed`] is `false`.
    #[must_use]
    pub fn event(&self) -> Option<&E> {
        self.event.as_ref()
    }

    /// The committed result event, owned, or `None` for a no-op.
    #[must_use]
    pub fn into_inner(self) -> Option<E> {
        self.event
    }

    /// The caller-visible reason passed to [`Plan::no_change_because`], if any.
    #[must_use]
    pub fn no_change_reason(&self) -> Option<&str> {
        self.no_change_reason.as_deref()
    }
}

/// A use case: one business operation. `authorize` has no default, so a use case without an
/// authorisation step does not compile.
#[diagnostic::on_unimplemented(
    message = "`{Self}` is not a `UseCase`",
    label = "implement `seroni_usecase::UseCase` (with `validate`, `authorize`, and `execute`)",
    note = "business data is written only through a `UseCase` or `LoadedUseCase` run by `UseCases`"
)]
pub trait UseCase: Send + Sync {
    /// The name.
    const NAME: UseCaseName;
    /// The command.
    type Command: Send + Sync;
    /// The result event.
    type Event: DomainEvent;

    /// Checks the command's shape, without loading data.
    ///
    /// # Errors
    ///
    /// The validation error.
    fn validate(&self, _ctx: &Context, _cmd: &Self::Command) -> Result<(), UseCaseError> {
        Ok(())
    }

    /// The permission-level access check.
    fn authorize(
        &self,
        ctx: &Context,
        cmd: Valid<'_, Self::Command>,
    ) -> impl Future<Output = Result<Grant, UseCaseError>> + Send;

    /// Loads what it needs (once), applies the rules, and returns a plan or a rejection.
    ///
    /// `db` is what to read through: pass it to a repository's `find`, or run
    /// `db.conn().await?` for a statement of your own. In a run of its own it reads on the
    /// pool; in a run joined to a caller's transaction ([`UseCases::run_joined`]) it reads inside
    /// that transaction, so it sees what the caller wrote. Read through it and not through a
    /// database handle the use case kept: that handle reads on the pool, outside the transaction.
    fn execute<'a>(
        &'a self,
        ctx: &'a Context,
        cmd: Authorized<'a, Self::Command>,
        db: &'a Reader<'_>,
    ) -> impl Future<Output = Result<Plan<'a, Self::Event>, UseCaseError>> + Send;

    /// Command data for the audit row (default none).
    fn audit_data(&self, _cmd: &Self::Command) -> Option<AuditData> {
        None
    }
}

/// A use case operating on one loaded record (write-path contract section 3a):
/// `validate` -> `authorize` -> `load` -> `authorize_loaded` -> `execute`.
///
/// Both `authorize` and `authorize_loaded` have no default so neither can be forgotten; return
/// [`Grant::no_record_check()`] when a use case genuinely needs no record-level check.
#[diagnostic::on_unimplemented(
    message = "`{Self}` is not a `LoadedUseCase`",
    label = "implement `seroni_usecase::LoadedUseCase` (with `validate`, `authorize`, `load`, `authorize_loaded`, and `execute`)",
    note = "use `LoadedUseCase` when an operation acts on an existing record and needs record-level authorization or optimistic-locking version checks"
)]
pub trait LoadedUseCase: Send + Sync {
    /// The name.
    const NAME: UseCaseName;
    /// The command.
    type Command: Send + Sync;
    /// The result event.
    type Event: DomainEvent;
    /// The loaded record passed from `load` to `authorize_loaded` and `execute`.
    type Record: Send + Sync;

    /// Checks the command's shape, without loading data.
    ///
    /// # Errors
    ///
    /// The validation error.
    fn validate(&self, _ctx: &Context, _cmd: &Self::Command) -> Result<(), UseCaseError> {
        Ok(())
    }

    /// The permission-level access check (runs before `load`).
    fn authorize(
        &self,
        ctx: &Context,
        cmd: Valid<'_, Self::Command>,
    ) -> impl Future<Output = Result<Grant, UseCaseError>> + Send;

    /// Loads the target record scoped to `ctx.client()`. Returning `Ok(None)` ends the run with
    /// [`Self::when_missing`]; returning `Err(e)` ends with `INTERNAL / LOAD` if unexpected.
    ///
    /// `db` reads on the pool in a run of its own and inside the caller's transaction in a joined
    /// run (see [`UseCase::execute`]).
    fn load<'a>(
        &'a self,
        ctx: &'a Context,
        cmd: Authorized<'a, Self::Command>,
        db: &'a Reader<'_>,
    ) -> impl Future<Output = Result<Option<Self::Record>, UseCaseError>> + Send;

    /// The error returned when `load` returns `Ok(None)` (conventionally `NOT_FOUND`).
    fn when_missing(&self) -> UseCaseError;

    /// Record-level access check (runs after `load` and before `execute`). Return
    /// [`Grant::no_record_check()`] if no record-level check applies, or `Err(self.when_missing())`
    /// to avoid revealing existence.
    fn authorize_loaded<'a>(
        &'a self,
        ctx: &'a Context,
        cmd: Authorized<'a, Self::Command>,
        record: &'a Self::Record,
    ) -> impl Future<Output = Result<Grant, UseCaseError>> + Send;

    /// Applies business rules to the loaded, authorized record and returns a plan.
    fn execute<'a>(
        &'a self,
        ctx: &'a Context,
        cmd: Authorized<'a, Self::Command>,
        record: Self::Record,
        db: &'a Reader<'_>,
    ) -> impl Future<Output = Result<Plan<'a, Self::Event>, UseCaseError>> + Send;

    /// Command data for the audit row (default none).
    fn audit_data(&self, _cmd: &Self::Command) -> Option<AuditData> {
        None
    }
}

const SERIALIZATION_FAILURE: &str = "40001";
const DEADLOCK_DETECTED: &str = "40P01";
const UNIQUE_VIOLATION: &str = "23505";

struct Inner {
    db: Db,
    sink: Arc<dyn Sink>,
    clock: Arc<dyn Clock>,
    runs: Counter,
    durations: Timer,
    push_max_data_bytes: usize,
    savepoint_seq: AtomicU64,
}

/// The runner: applies a use case's plan atomically. The only place that begins, commits or
/// rolls back a use-case transaction. Cloning shares it.
#[derive(Clone)]
pub struct UseCases(Arc<Inner>);

impl fmt::Debug for UseCases {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("UseCases")
            .field("db", &self.0.db)
            .finish_non_exhaustive()
    }
}

enum Attempt<E> {
    Done(Result<Committed<E>, UseCaseError>),
    Conflict,
}

fn fail<E>(e: UseCaseError) -> Attempt<E> {
    Attempt::Done(Err(e))
}

fn stale() -> UseCaseError {
    UseCaseError::conflict(
        ErrorCode::of("STALE_AGGREGATE"),
        "The record was changed by someone else; reload it and try again.",
    )
}

impl UseCases {
    /// A runner writing the outbox with [`OutboxWriter`], recording `fw_usecase_runs_total` and
    /// `fw_usecase_duration_seconds`.
    ///
    /// # Errors
    ///
    /// When the metrics cannot be registered.
    pub fn new(
        db: Db,
        clock: Arc<dyn Clock>,
        ids: Ids,
        metrics: &Metrics,
    ) -> Result<Self, MetricsError> {
        let sink = Arc::new(OutboxWriter::new(ids, Arc::clone(&clock)));
        Self::with_sink(db, sink, clock, metrics)
    }

    /// A runner with its own sink (tests: a recording or failing one).
    ///
    /// # Errors
    ///
    /// When the metrics cannot be registered.
    pub fn with_sink(
        db: Db,
        sink: Arc<dyn Sink>,
        clock: Arc<dyn Clock>,
        metrics: &Metrics,
    ) -> Result<Self, MetricsError> {
        let runs = metrics.counter(
            "fw_usecase_runs_total",
            "Use case runs by use case and outcome: committed, no_change, or the failure's kind.",
            &["usecase", "outcome"],
        )?;
        let durations = metrics.timer(
            "fw_usecase_duration_seconds",
            "Use case run duration, all attempts included.",
            &["usecase"],
        )?;
        Ok(Self(Arc::new(Inner {
            db,
            sink,
            clock,
            runs,
            durations,
            push_max_data_bytes: DEFAULT_MAX_DATA_BYTES,
            savepoint_seq: AtomicU64::new(1),
        })))
    }

    /// Configures the maximum push data payload size (`push.max-data-bytes`).
    #[must_use]
    pub fn with_push_max_data_bytes(&self, max_bytes: usize) -> Self {
        Self(Arc::new(Inner {
            db: self.0.db.clone(),
            sink: Arc::clone(&self.0.sink),
            clock: Arc::clone(&self.0.clock),
            runs: self.0.runs.clone(),
            durations: self.0.durations.clone(),
            push_max_data_bytes: max_bytes,
            savepoint_seq: AtomicU64::new(1),
        }))
    }

    /// The runner of an application, on its default database instance.
    ///
    /// # Errors
    ///
    /// When no database instance is configured, or the metrics cannot be registered.
    pub fn build(
        boot: &seroni_core::Boot,
        databases: &Databases,
    ) -> Result<Self, seroni_core::StartupError> {
        let db = databases.require_default("the use-case runner")?.clone();
        Self::new(db, boot.clock(), boot.ids().clone(), boot.metrics())
            .map_err(|e| seroni_core::StartupError::of(Some("usecase"), None, e.to_string()))
    }

    /// The database instance use cases write to (and `execute` reads from).
    #[must_use]
    pub fn db(&self) -> &Db {
        &self.0.db
    }

    /// Runs a [`UseCase`] in its own `READ COMMITTED` transaction with [`ConflictPolicy::Fail`].
    ///
    /// # Errors
    ///
    /// The use case's rejection, `CONFLICT` (`STALE_AGGREGATE`, `UNIQUE_VIOLATION`), or `INTERNAL`
    /// naming the step that failed.
    pub async fn run<U: UseCase>(
        &self,
        uc: &U,
        ctx: &Context,
        cmd: U::Command,
    ) -> Result<Committed<U::Event>, UseCaseError> {
        self.run_with(uc, ctx, cmd, ConflictPolicy::Fail).await
    }

    /// Runs a [`UseCase`] in its own `READ COMMITTED` transaction with an explicit
    /// [`ConflictPolicy`]. The runner owns both the transaction and retry policy.
    ///
    /// # Errors
    ///
    /// Same as [`Self::run`].
    pub async fn run_with<U: UseCase>(
        &self,
        uc: &U,
        ctx: &Context,
        cmd: U::Command,
        policy: ConflictPolicy,
    ) -> Result<Committed<U::Event>, UseCaseError> {
        self.record_metrics(
            U::NAME.as_str(),
            self.run_plain(uc, ctx, &cmd, None, policy),
        )
        .await
    }

    /// Runs a [`UseCase`] inside the caller's transaction under a savepoint (write-path contract
    /// section 4a) with [`ConflictPolicy::Fail`], so it composes with `DispatchDelivery::once`.
    /// The runner never commits or rolls back `joined`.
    ///
    /// What happens, in order: validate and authorize (no database); take the savepoint; `load`
    /// and `execute` read **on `joined`'s connection**, so the use case sees what the caller
    /// wrote earlier in the transaction, and the run takes no connection from the pool; write the
    /// plan, the events and the audit row; release the savepoint. A failure, a refusal, a
    /// no-change result or a panic after the savepoint was taken rolls back to it, so the
    /// caller's earlier work stays and the transaction is usable, also after a read that failed.
    /// `Ok` means "applied in your transaction": visible to others when the caller commits.
    ///
    /// The plan's after-commit functions (`ModuleStep::after_commit`) are queued on `joined` when
    /// the savepoint is released and run, in order, inside `joined`'s `Tx::commit`, after the
    /// database commit succeeded: so **after this call has returned**. A rollback of `joined`,
    /// dropping it, a commit that fails and a run rolled back to its savepoint all discard them.
    ///
    /// There is no joined transaction to refuse here: every `Tx` is the framework's type and its
    /// `commit` runs the queue (contract section 4a, item 7).
    ///
    /// # Errors
    ///
    /// Same as [`Self::run`].
    pub async fn run_joined<U: UseCase>(
        &self,
        uc: &U,
        ctx: &Context,
        cmd: U::Command,
        joined: &mut Tx,
    ) -> Result<Committed<U::Event>, UseCaseError> {
        self.run_joined_with(uc, ctx, cmd, joined, ConflictPolicy::Fail)
            .await
    }

    /// Runs a [`UseCase`] inside the caller's transaction under a savepoint with an explicit
    /// [`ConflictPolicy`].
    ///
    /// # Errors
    ///
    /// Same as [`Self::run`].
    pub async fn run_joined_with<U: UseCase>(
        &self,
        uc: &U,
        ctx: &Context,
        cmd: U::Command,
        joined: &mut Tx,
        policy: ConflictPolicy,
    ) -> Result<Committed<U::Event>, UseCaseError> {
        self.record_metrics(
            U::NAME.as_str(),
            self.run_plain(uc, ctx, &cmd, Some(joined), policy),
        )
        .await
    }

    /// Runs a [`LoadedUseCase`] (`validate` -> `authorize` -> `load` -> `authorize_loaded` ->
    /// `execute`) in its own `READ COMMITTED` transaction with [`ConflictPolicy::Fail`].
    ///
    /// # Errors
    ///
    /// Same as [`Self::run`], plus `when_missing` and `INTERNAL / LOAD`.
    pub async fn run_loaded<U: LoadedUseCase>(
        &self,
        uc: &U,
        ctx: &Context,
        cmd: U::Command,
    ) -> Result<Committed<U::Event>, UseCaseError> {
        self.run_loaded_with(uc, ctx, cmd, ConflictPolicy::Fail)
            .await
    }

    /// Runs a [`LoadedUseCase`] in its own `READ COMMITTED` transaction with an explicit
    /// [`ConflictPolicy`].
    ///
    /// # Errors
    ///
    /// Same as [`Self::run_loaded`].
    pub async fn run_loaded_with<U: LoadedUseCase>(
        &self,
        uc: &U,
        ctx: &Context,
        cmd: U::Command,
        policy: ConflictPolicy,
    ) -> Result<Committed<U::Event>, UseCaseError> {
        self.record_metrics(
            U::NAME.as_str(),
            self.run_loaded_inner(uc, ctx, &cmd, None, policy),
        )
        .await
    }

    /// Runs a [`LoadedUseCase`] inside the caller's transaction under a savepoint with
    /// [`ConflictPolicy::Fail`].
    ///
    /// # Errors
    ///
    /// Same as [`Self::run_loaded`].
    pub async fn run_loaded_joined<U: LoadedUseCase>(
        &self,
        uc: &U,
        ctx: &Context,
        cmd: U::Command,
        joined: &mut Tx,
    ) -> Result<Committed<U::Event>, UseCaseError> {
        self.run_loaded_joined_with(uc, ctx, cmd, joined, ConflictPolicy::Fail)
            .await
    }

    /// Runs a [`LoadedUseCase`] inside the caller's transaction under a savepoint with an explicit
    /// [`ConflictPolicy`].
    ///
    /// # Errors
    ///
    /// Same as [`Self::run_loaded`].
    pub async fn run_loaded_joined_with<U: LoadedUseCase>(
        &self,
        uc: &U,
        ctx: &Context,
        cmd: U::Command,
        joined: &mut Tx,
        policy: ConflictPolicy,
    ) -> Result<Committed<U::Event>, UseCaseError> {
        self.record_metrics(
            U::NAME.as_str(),
            self.run_loaded_inner(uc, ctx, &cmd, Some(joined), policy),
        )
        .await
    }

    /// Plans a [`UseCase`] without opening or committing a transaction (using the outer command's
    /// [`Authorized`] proof). Combine returned plans with [`Plan::and_plan`].
    ///
    /// `db` is the reader the composing use case was handed, so the planned use case reads where
    /// the composing one does: in the caller's transaction in a joined run. Hand on your own; do
    /// not make a new one from a database handle.
    ///
    /// # Errors
    ///
    /// Validation or execution errors from `uc`.
    pub async fn plan<'a, U: UseCase, C2>(
        &'a self,
        uc: &'a U,
        ctx: &'a Context,
        auth: Authorized<'_, C2>,
        db: &'a Reader<'_>,
        cmd: &'a U::Command,
    ) -> Result<Plan<'a, U::Event>, UseCaseError> {
        plan_of(uc, ctx, auth, db, cmd).await
    }

    /// Plans a [`UseCase`] without opening or committing a transaction, running its own
    /// `authorize` phase as well.
    ///
    /// # Errors
    ///
    /// Validation, authorization, or execution errors from `uc`.
    pub async fn plan_authorized<'a, U: UseCase>(
        &'a self,
        uc: &'a U,
        ctx: &'a Context,
        db: &'a Reader<'_>,
        cmd: &'a U::Command,
    ) -> Result<Plan<'a, U::Event>, UseCaseError> {
        plan_authorized_of(uc, ctx, db, cmd).await
    }

    /// Plans a [`LoadedUseCase`] without opening or committing a transaction (using the outer
    /// command's [`Authorized`] proof; still runs `load` and `authorize_loaded`).
    ///
    /// # Errors
    ///
    /// Validation, load, record authorization, or execution errors from `uc`.
    pub async fn plan_loaded<'a, U: LoadedUseCase, C2>(
        &'a self,
        uc: &'a U,
        ctx: &'a Context,
        auth: Authorized<'_, C2>,
        db: &'a Reader<'_>,
        cmd: &'a U::Command,
    ) -> Result<Plan<'a, U::Event>, UseCaseError> {
        plan_loaded_of(uc, ctx, auth, db, cmd).await
    }

    /// Plans a [`LoadedUseCase`] without opening or committing a transaction, running its own
    /// `authorize` phase as well.
    ///
    /// # Errors
    ///
    /// Validation, authorization, load, record authorization, or execution errors from `uc`.
    pub async fn plan_loaded_authorized<'a, U: LoadedUseCase>(
        &'a self,
        uc: &'a U,
        ctx: &'a Context,
        db: &'a Reader<'_>,
        cmd: &'a U::Command,
    ) -> Result<Plan<'a, U::Event>, UseCaseError> {
        plan_loaded_authorized_of(uc, ctx, db, cmd).await
    }

    async fn record_metrics<E>(
        &self,
        name: &str,
        fut: impl Future<Output = Result<Committed<E>, UseCaseError>>,
    ) -> Result<Committed<E>, UseCaseError> {
        let started = Instant::now();
        let result = fut.await;
        let outcome = match &result {
            Ok(c) if c.is_changed() => "committed",
            Ok(_) => "no_change",
            Err(e) => e.kind().label(),
        };
        if let Ok(s) = self.0.runs.labels(&[name, outcome]) {
            s.inc();
        }
        if let Ok(s) = self.0.durations.labels(&[name]) {
            s.record(started.elapsed());
        }
        result
    }

    async fn run_plain<U: UseCase>(
        &self,
        uc: &U,
        ctx: &Context,
        cmd: &U::Command,
        mut joined: Option<&mut Tx>,
        policy: ConflictPolicy,
    ) -> Result<Committed<U::Event>, UseCaseError> {
        let mut attempt: u8 = 1;
        loop {
            let outcome = self
                .attempt_plain(uc, ctx, cmd, joined.as_deref_mut())
                .await;
            match outcome {
                Attempt::Done(r) => return r,
                Attempt::Conflict if attempt >= policy.max_attempts() => {
                    tracing::info!(
                        use_case = U::NAME.as_str(),
                        attempt,
                        "use case conflicted; giving up"
                    );
                    return Err(stale());
                }
                Attempt::Conflict => {
                    self.backoff_sleep(U::NAME.as_str(), attempt, policy).await;
                    attempt += 1;
                }
            }
        }
    }

    async fn run_loaded_inner<U: LoadedUseCase>(
        &self,
        uc: &U,
        ctx: &Context,
        cmd: &U::Command,
        mut joined: Option<&mut Tx>,
        policy: ConflictPolicy,
    ) -> Result<Committed<U::Event>, UseCaseError> {
        let mut attempt: u8 = 1;
        loop {
            let outcome = self
                .attempt_loaded(uc, ctx, cmd, joined.as_deref_mut())
                .await;
            match outcome {
                Attempt::Done(r) => return r,
                Attempt::Conflict if attempt >= policy.max_attempts() => {
                    tracing::info!(
                        use_case = U::NAME.as_str(),
                        attempt,
                        "use case conflicted; giving up"
                    );
                    return Err(stale());
                }
                Attempt::Conflict => {
                    self.backoff_sleep(U::NAME.as_str(), attempt, policy).await;
                    attempt += 1;
                }
            }
        }
    }

    async fn backoff_sleep(&self, name: &str, attempt: u8, policy: ConflictPolicy) {
        tracing::debug!(
            use_case = name,
            attempt,
            "use case conflicted; running again"
        );
        if let ConflictPolicy::Retry { backoff, .. } = policy {
            let factor = 0.5 + rand::rng().random::<f64>();
            time::sleep(backoff.mul_f64(factor)).await;
        }
    }

    async fn attempt_plain<U: UseCase>(
        &self,
        uc: &U,
        ctx: &Context,
        cmd: &U::Command,
        joined: Option<&mut Tx>,
    ) -> Attempt<U::Event> {
        let name = U::NAME.as_str();
        // validate
        match panic::catch_unwind(AssertUnwindSafe(|| uc.validate(ctx, cmd))) {
            Ok(Ok(())) => {}
            Ok(Err(e)) => return self.failure(name, "VALIDATE", e),
            Err(_) => return self.panicked(name, "VALIDATE"),
        }
        // authorize
        match AssertUnwindSafe(uc.authorize(ctx, Valid(cmd)))
            .catch_unwind()
            .await
        {
            Ok(Ok(_grant)) => {}
            Ok(Err(e)) => return self.failure(name, "AUTHORIZE", e),
            Err(_) => return self.panicked(name, "AUTHORIZE"),
        }
        let Some(tx) = joined else {
            // execute, reading on the pool
            let reader = self.0.db.reader();
            let plan = match AssertUnwindSafe(uc.execute(ctx, Authorized(cmd), &reader))
                .catch_unwind()
                .await
            {
                Ok(Ok(plan)) => plan,
                Ok(Err(e)) => return self.failure(name, "EXECUTE", e),
                Err(_) => return self.panicked(name, "EXECUTE"),
            };
            let audit_data = uc.audit_data(cmd);
            return self.apply_plan(name, ctx, audit_data, plan, None).await;
        };
        // Joined: the savepoint comes first, so that a failed read in `execute` is rolled back
        // too, and the reads are on the caller's connection.
        let savepoint = self.next_savepoint();
        if let Err(e) = tx.savepoint(&savepoint).await {
            return self.failure(name, "BEGIN", UseCaseError::failure(e));
        }
        let joined = JoinedTx::new(tx);
        let reader = joined.reader();
        let executed = AssertUnwindSafe(uc.execute(ctx, Authorized(cmd), &reader))
            .catch_unwind()
            .await;
        let plan = match executed {
            Ok(Ok(plan)) => plan,
            Ok(Err(e)) => {
                let attempt = self.failure(name, "EXECUTE", e);
                undo_savepoint(&joined, &savepoint).await;
                return attempt;
            }
            Err(_) => {
                let attempt = self.panicked(name, "EXECUTE");
                undo_savepoint(&joined, &savepoint).await;
                return attempt;
            }
        };
        let audit_data = uc.audit_data(cmd);
        let scope = Scope {
            tx: &joined,
            savepoint: &savepoint,
        };
        self.apply_plan(name, ctx, audit_data, plan, Some(scope))
            .await
    }

    async fn attempt_loaded<U: LoadedUseCase>(
        &self,
        uc: &U,
        ctx: &Context,
        cmd: &U::Command,
        joined: Option<&mut Tx>,
    ) -> Attempt<U::Event> {
        let name = U::NAME.as_str();
        // validate
        match panic::catch_unwind(AssertUnwindSafe(|| uc.validate(ctx, cmd))) {
            Ok(Ok(())) => {}
            Ok(Err(e)) => return self.failure(name, "VALIDATE", e),
            Err(_) => return self.panicked(name, "VALIDATE"),
        }
        // authorize
        match AssertUnwindSafe(uc.authorize(ctx, Valid(cmd)))
            .catch_unwind()
            .await
        {
            Ok(Ok(_grant)) => {}
            Ok(Err(e)) => return self.failure(name, "AUTHORIZE", e),
            Err(_) => return self.panicked(name, "AUTHORIZE"),
        }
        let Some(tx) = joined else {
            let reader = self.0.db.reader();
            return match self.load_and_execute(uc, ctx, cmd, &reader).await {
                Ok(plan) => {
                    let audit_data = uc.audit_data(cmd);
                    self.apply_plan(name, ctx, audit_data, plan, None).await
                }
                Err(attempt) => attempt,
            };
        };
        // Joined: the savepoint first, then load, the record check and execute on the caller's
        // connection, then the writes.
        let savepoint = self.next_savepoint();
        if let Err(e) = tx.savepoint(&savepoint).await {
            return self.failure(name, "BEGIN", UseCaseError::failure(e));
        }
        let joined = JoinedTx::new(tx);
        let reader = joined.reader();
        let plan = match self.load_and_execute(uc, ctx, cmd, &reader).await {
            Ok(plan) => plan,
            Err(attempt) => {
                undo_savepoint(&joined, &savepoint).await;
                return attempt;
            }
        };
        let audit_data = uc.audit_data(cmd);
        let scope = Scope {
            tx: &joined,
            savepoint: &savepoint,
        };
        self.apply_plan(name, ctx, audit_data, plan, Some(scope))
            .await
    }

    /// `load`, `authorize_loaded` and `execute` of a [`LoadedUseCase`], reading through `reader`.
    async fn load_and_execute<'a, U: LoadedUseCase>(
        &self,
        uc: &'a U,
        ctx: &'a Context,
        cmd: &'a U::Command,
        reader: &'a Reader<'_>,
    ) -> Result<Plan<'a, U::Event>, Attempt<U::Event>> {
        let name = U::NAME.as_str();
        // load
        let record = match AssertUnwindSafe(uc.load(ctx, Authorized(cmd), reader))
            .catch_unwind()
            .await
        {
            Ok(Ok(Some(record))) => record,
            Ok(Ok(None)) => return Err(fail(uc.when_missing())),
            Ok(Err(e)) => return Err(self.failure(name, "LOAD", e)),
            Err(_) => return Err(self.panicked(name, "LOAD")),
        };
        // authorize_loaded
        match AssertUnwindSafe(uc.authorize_loaded(ctx, Authorized(cmd), &record))
            .catch_unwind()
            .await
        {
            Ok(Ok(_grant)) => {}
            Ok(Err(e)) => return Err(self.failure(name, "AUTHORIZE", e)),
            Err(_) => return Err(self.panicked(name, "AUTHORIZE")),
        }
        // execute
        match AssertUnwindSafe(uc.execute(ctx, Authorized(cmd), record, reader))
            .catch_unwind()
            .await
        {
            Ok(Ok(plan)) => Ok(plan),
            Ok(Err(e)) => Err(self.failure(name, "EXECUTE", e)),
            Err(_) => Err(self.panicked(name, "EXECUTE")),
        }
    }

    fn next_savepoint(&self) -> String {
        format!(
            "fw_uc_sp_{}",
            self.0.savepoint_seq.fetch_add(1, Ordering::Relaxed)
        )
    }

    /// Checks the plan (step 3 of the contract's section 4) before anything is written. `Err`
    /// is the attempt's outcome already: a refusal, or a no-change result.
    fn prepare<E: DomainEvent>(
        &self,
        name: &'static str,
        ctx: &Context,
        audit_data: Option<AuditData>,
        plan: &mut Plan<'_, E>,
    ) -> Result<(E, AuditEntry), Attempt<E>> {
        if plan.merge_into_no_change {
            tracing::error!(
                use_case = name,
                "BUG: cannot merge a plan with writes or events into a NoChange plan"
            );
            return Err(fail(UseCaseError::internal(ErrorCode::of(
                "MERGE_INTO_NO_CHANGE",
            ))));
        }
        // Idempotent no-op: nothing written.
        let Some(result_event) = plan.result.take() else {
            if !plan.steps.is_empty() || !plan.jobs.is_empty() || !plan.pushes.is_empty() {
                tracing::error!(
                    use_case = name,
                    "BUG: a NoChange plan must not carry steps, dispatch jobs or pushes"
                );
                return Err(fail(UseCaseError::internal(ErrorCode::of("EXECUTE"))));
            }
            return Err(Attempt::Done(Ok(Committed::no_change(
                plan.no_change_reason.take(),
            ))));
        };

        // Aggregate client scoping, append-only refusal, outbox item validity, and module
        // statement client scoping.
        let mut has_aggregate = false;
        let mut has_append = false;
        let mut has_named_subject = false;
        for step in &plan.steps {
            match &step.action {
                StepAction::None | StepAction::AfterCommit(_) => {}
                StepAction::Persist(write) => {
                    if let Some((client, _, _)) = write.aggregate() {
                        has_aggregate = true;
                        if client != ctx.client() {
                            tracing::error!(
                                use_case = name,
                                client = %ctx.client(),
                                "BUG: use case planned a write for an aggregate of another client"
                            );
                            return Err(fail(UseCaseError::internal(ErrorCode::of(
                                "CROSS_CLIENT_WRITE",
                            ))));
                        }
                    } else {
                        has_append = true;
                    }
                }
                StepAction::Item { item, .. } => {
                    if let Some(problem) = item.problem() {
                        tracing::error!(
                            use_case = name,
                            problem,
                            "BUG: use case planned a malformed outbox item"
                        );
                        return Err(fail(UseCaseError::internal(ErrorCode::of(
                            "INVALID_OUTBOX_ITEM",
                        ))));
                    }
                }
                StepAction::Statement {
                    client, subject, ..
                } => {
                    if client != ctx.client() {
                        tracing::error!(
                            use_case = name,
                            client = %ctx.client(),
                            statement_client = %client,
                            "BUG: use case planned a statement for another client"
                        );
                        return Err(fail(UseCaseError::internal(ErrorCode::of(
                            "CROSS_CLIENT_WRITE",
                        ))));
                    }
                    if let Some(named) = subject {
                        if named.entity_type.is_empty() || named.entity_id.is_empty() {
                            tracing::error!(
                                use_case = name,
                                "BUG: use case planned a naming statement without an entity type or id"
                            );
                            return Err(fail(UseCaseError::internal(ErrorCode::of(
                                "INVALID_STATEMENT",
                            ))));
                        }
                        has_named_subject = true;
                    }
                }
            }
        }
        if has_append && !has_aggregate && !has_named_subject {
            tracing::error!(
                use_case = name,
                "BUG: use case planned append-only writes with no aggregate step"
            );
            return Err(fail(UseCaseError::internal(ErrorCode::of(
                "APPEND_ONLY_PLAN",
            ))));
        }

        // Push validation.
        for push in &plan.pushes {
            if let Err(e) = push.validate(self.0.push_max_data_bytes) {
                tracing::error!(use_case = name, reason = e.reason, message = %e.message, "BUG: invalid push planned");
                return Err(fail(UseCaseError::internal(ErrorCode::of("INVALID_PUSH"))));
            }
        }

        let audit = self.audit_entry(name, ctx, audit_data, &result_event, plan);
        Ok((result_event, audit))
    }

    /// Writes a plan: in a transaction of its own, or, in a joined run, in the caller's
    /// transaction under the savepoint taken before `execute`. A joined attempt always leaves
    /// the savepoint behind it: released when the writes stand, rolled back otherwise.
    async fn apply_plan<E: DomainEvent>(
        &self,
        name: &'static str,
        ctx: &Context,
        audit_data: Option<AuditData>,
        mut plan: Plan<'_, E>,
        joined: Option<Scope<'_, '_>>,
    ) -> Attempt<E> {
        let (result_event, audit) = match self.prepare(name, ctx, audit_data, &mut plan) {
            Ok(prepared) => prepared,
            Err(done) => {
                if let Some(scope) = &joined {
                    // A no-change result and a refusal write nothing: the transaction is left
                    // as it was found.
                    undo_savepoint(scope.tx, scope.savepoint).await;
                }
                return done;
            }
        };

        if let Some(scope) = joined {
            let written = {
                let mut tx = scope.tx.lock().await;
                AssertUnwindSafe(self.persist(ctx, &result_event, &mut plan, &audit, &mut tx))
                    .catch_unwind()
                    .await
            };
            match written {
                Ok(Ok(Persisted::Written)) => {
                    let mut tx = scope.tx.lock().await;
                    if let Err(e) = tx.release_savepoint(scope.savepoint).await {
                        rollback_savepoint(&mut tx, scope.savepoint).await;
                        drop(tx);
                        return self.failure(name, "SAVEPOINT", UseCaseError::failure(e));
                    }
                    // The functions wait for the caller's commit, which this runner cannot see:
                    // they go to the caller's transaction, whose commit runs them in order and
                    // whose rollback drops them.
                    for work in take_after_commit(&mut plan.steps) {
                        tx.queue_after_commit(name, work);
                    }
                    Attempt::Done(Ok(Committed::changed(result_event)))
                }
                Ok(Ok(Persisted::Stale)) => {
                    undo_savepoint(scope.tx, scope.savepoint).await;
                    Attempt::Conflict
                }
                Ok(Err((step, e))) => {
                    undo_savepoint(scope.tx, scope.savepoint).await;
                    self.failure(name, step, e)
                }
                Err(_) => {
                    undo_savepoint(scope.tx, scope.savepoint).await;
                    self.panicked(name, "PERSIST")
                }
            }
        } else {
            let mut tx = match self.0.db.begin_read_committed().await {
                Ok(tx) => tx,
                Err(e) => return self.failure(name, "BEGIN", UseCaseError::failure(e)),
            };
            match AssertUnwindSafe(self.persist(ctx, &result_event, &mut plan, &audit, &mut tx))
                .catch_unwind()
                .await
            {
                Ok(Ok(Persisted::Written)) => {}
                Ok(Ok(Persisted::Stale)) => {
                    rollback(tx).await;
                    return Attempt::Conflict;
                }
                Ok(Err((step, e))) => {
                    rollback(tx).await;
                    return self.failure(name, step, e);
                }
                Err(_) => return self.panicked(name, "PERSIST"),
            }
            for work in take_after_commit(&mut plan.steps) {
                tx.queue_after_commit(name, work);
            }
            // The commit runs the functions, in order, once it has succeeded.
            match tx.commit().await {
                Ok(()) => Attempt::Done(Ok(Committed::changed(result_event))),
                Err(e) => self.failure(name, "COMMIT", UseCaseError::failure(e)),
            }
        }
    }

    async fn persist<E: DomainEvent>(
        &self,
        ctx: &Context,
        result_event: &E,
        plan: &mut Plan<'_, E>,
        audit: &AuditEntry,
        tx: &mut Tx,
    ) -> Result<Persisted, (&'static str, UseCaseError)> {
        let sink = &self.0.sink;
        for step in &mut plan.steps {
            match &mut step.action {
                StepAction::None | StepAction::AfterCommit(_) => {}
                StepAction::Persist(write) => match write.apply(tx).await {
                    Ok(Applied::Done) => {}
                    Ok(Applied::Stale) => return Ok(Persisted::Stale),
                    Ok(Applied::TooMany(n)) => {
                        let (entity, id) = write
                            .aggregate()
                            .map_or(("append", ""), |(_, t, id)| (t, id));
                        tracing::error!(
                            entity,
                            id,
                            rows = n,
                            "BUG: a repository write affected more than one row"
                        );
                        return Err(("PERSIST", UseCaseError::internal(ErrorCode::of("PERSIST"))));
                    }
                    Err(e) => return Err(("PERSIST", UseCaseError::failure(e))),
                },
                StepAction::Item { item, on_written } => {
                    sink.write_item(tx, ctx, item)
                        .await
                        .map_err(|e| ("OUTBOX", sink_failure(e)))?;
                    if let Some(cb) = on_written.take() {
                        cb();
                    }
                }
                StepAction::Statement { write, .. } => {
                    write(tx).await.map_err(|e| ("PERSIST", e))?;
                }
            }
        }
        let events: Vec<&dyn ErasedEvent> = plan
            .steps
            .iter()
            .filter_map(|s| match &s.event {
                StepEvent::Result => Some(result_event as &dyn ErasedEvent),
                StepEvent::Other(e) => Some(e.as_ref()),
                StepEvent::None => None,
            })
            .collect();
        sink.write_events(tx, ctx, &events)
            .await
            .map_err(|e| ("OUTBOX", sink_failure(e)))?;
        if !plan.jobs.is_empty() {
            sink.write_dispatch_jobs(tx, ctx, &plan.jobs)
                .await
                .map_err(|e| ("OUTBOX", sink_failure(e)))?;
        }
        if !plan.pushes.is_empty() {
            sink.write_pushes(tx, ctx, &plan.pushes)
                .await
                .map_err(|e| ("PUSH", sink_failure(e)))?;
        }
        sink.write_audit(tx, audit)
            .await
            .map_err(|e| ("AUDIT", sink_failure(e)))?;
        Ok(Persisted::Written)
    }

    fn audit_entry<E: DomainEvent>(
        &self,
        operation: &str,
        ctx: &Context,
        data: Option<AuditData>,
        result_event: &E,
        plan: &Plan<'_, E>,
    ) -> AuditEntry {
        let first = DomainEvent::metadata(result_event);
        // The subject: the plan's first aggregate step wherever it sits; else the subject the
        // first module step that names one gives; else the first event's.
        let aggregate = plan.steps.iter().find_map(|s| match &s.action {
            StepAction::Persist(w) => w.aggregate(),
            StepAction::None
            | StepAction::Item { .. }
            | StepAction::Statement { .. }
            | StepAction::AfterCommit(_) => None,
        });
        let named = plan.steps.iter().find_map(|s| match &s.action {
            StepAction::Statement { subject, .. } => subject.as_ref(),
            StepAction::None
            | StepAction::Persist(_)
            | StepAction::Item { .. }
            | StepAction::AfterCommit(_) => None,
        });
        let (entity_type, entity_id) = match (aggregate, named) {
            (Some((_, t, id)), _) => (t.to_owned(), id.to_owned()),
            (None, Some(n)) => (n.entity_type.clone(), n.entity_id.clone()),
            (None, None) => {
                // domain.aggregate.id, where the id may itself contain dots
                let parts: Vec<&str> = first.subject().splitn(3, '.').collect();
                match parts.as_slice() {
                    [_, aggregate, id] => ((*aggregate).to_owned(), (*id).to_owned()),
                    _ => (first.subject().to_owned(), first.subject().to_owned()),
                }
            }
        };
        AuditEntry {
            entity_type,
            entity_id,
            operation: operation.to_owned(),
            data,
            principal_id: ctx.principal().map(|p| p.as_str().to_owned()),
            performed_at: self.0.clock.now(),
            source: first.source().to_owned(),
            correlation_id: ctx.correlation().as_str().to_owned(),
            application_code: ctx.application().map(|a| a.as_str().to_owned()),
            client: ctx.client().clone(),
        }
    }

    /// An expected rejection is the result; an unexpected failure becomes a conflict (`40001`,
    /// `40P01`), `CONFLICT`/`UNIQUE_VIOLATION` (`23505`, not retried), or `INTERNAL` naming the
    /// step, with the cause logged and never put in the message.
    fn failure<E>(&self, name: &str, step: &'static str, e: UseCaseError) -> Attempt<E> {
        if !e.is_unexpected() {
            return fail(e);
        }
        if let Some(db) = e
            .cause()
            .and_then(|c| c.downcast_ref::<sqlx::Error>())
            .and_then(sqlx::Error::as_database_error)
        {
            let state = db.code();
            match state.as_deref() {
                Some(SERIALIZATION_FAILURE | DEADLOCK_DETECTED) => {
                    tracing::debug!(use_case = name, step, sqlstate = ?state, "use case hit a serialization failure or deadlock");
                    return Attempt::Conflict;
                }
                Some(UNIQUE_VIOLATION) => {
                    tracing::debug!(
                        use_case = name,
                        step,
                        "use case violated a unique constraint"
                    );
                    let mut details = BTreeMap::new();
                    if let Some(c) = db.constraint() {
                        details.insert("constraint".to_owned(), c.to_owned());
                    }
                    return fail(
                        UseCaseError::new(
                            ErrorKind::Conflict,
                            ErrorCode::of("UNIQUE_VIOLATION"),
                            "A record with the same unique value already exists.",
                        )
                        .with_details(details),
                    );
                }
                Some(_) | None => {}
            }
        }
        let cause = e.cause().map(ToString::to_string).unwrap_or_default();
        tracing::error!(use_case = name, step, %cause, "use case failed");
        fail(internal(step))
    }

    fn panicked<E>(&self, name: &str, step: &'static str) -> Attempt<E> {
        tracing::error!(use_case = name, step, "use case panicked");
        fail(internal(step))
    }
}

/// The plan's after-commit functions, in plan order, leaving the steps without them.
fn take_after_commit(steps: &mut [Step<'_>]) -> Vec<AfterCommitFn> {
    steps
        .iter_mut()
        .filter_map(|step| match &mut step.action {
            StepAction::AfterCommit(f) => f.take(),
            StepAction::None
            | StepAction::Persist(_)
            | StepAction::Item { .. }
            | StepAction::Statement { .. } => None,
        })
        .collect()
}

/// One joined attempt's hold on the caller's transaction: the shared connection and the
/// savepoint the attempt runs under.
struct Scope<'s, 't> {
    tx: &'s JoinedTx<'t>,
    savepoint: &'s str,
}

enum Persisted {
    Written,
    Stale,
}

fn internal(step: &'static str) -> UseCaseError {
    match ErrorCode::parse(step) {
        Ok(code) => UseCaseError::internal(code),
        Err(_) => UseCaseError::internal(ErrorCode::of("INTERNAL")),
    }
}

fn sink_failure(e: SinkError) -> UseCaseError {
    match e.downcast::<sqlx::Error>() {
        Ok(db) => UseCaseError::failure(*db),
        Err(other) => UseCaseError::failure(SinkFailure(other.to_string())),
    }
}

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
struct SinkFailure(String);

async fn rollback(tx: Tx) {
    if let Err(e) = tx.rollback().await {
        tracing::warn!(error = %e, "rollback failed");
    }
}

/// Rolls the caller's transaction back to the savepoint and releases it, taking the connection
/// for it: what a failed, refused or no-change joined attempt does, so the transaction is as the
/// caller left it and is not left aborted.
async fn undo_savepoint(tx: &JoinedTx<'_>, name: &str) {
    let mut guard = tx.lock().await;
    rollback_savepoint(&mut guard, name).await;
}

async fn rollback_savepoint(tx: &mut Tx, name: &str) {
    if let Err(e) = tx.rollback_to_savepoint(name).await {
        tracing::warn!(savepoint = name, error = %e, "rollback to savepoint failed");
    }
    if let Err(e) = tx.release_savepoint(name).await {
        tracing::warn!(savepoint = name, error = %e, "release savepoint failed");
    }
}

/// Plans a [`UseCase`] without opening or committing a transaction: runs `validate` and `execute`
/// using the outer command's [`Authorized`] proof. Combine multiple plans with [`Plan::and_plan`]
/// so the runner commits them in one transaction.
///
/// # Errors
///
/// Validation or execution errors from `uc`.
pub async fn plan_of<'a, U: UseCase, C2>(
    uc: &'a U,
    ctx: &'a Context,
    _auth: Authorized<'_, C2>,
    db: &'a Reader<'_>,
    cmd: &'a U::Command,
) -> Result<Plan<'a, U::Event>, UseCaseError> {
    uc.validate(ctx, cmd)?;
    uc.execute(ctx, Authorized(cmd), db).await
}

/// Plans a [`UseCase`] without opening or committing a transaction, running `validate`,
/// `authorize`, and `execute`.
///
/// # Errors
///
/// Validation, authorization, or execution errors from `uc`.
pub async fn plan_authorized_of<'a, U: UseCase>(
    uc: &'a U,
    ctx: &'a Context,
    db: &'a Reader<'_>,
    cmd: &'a U::Command,
) -> Result<Plan<'a, U::Event>, UseCaseError> {
    uc.validate(ctx, cmd)?;
    let _grant = uc.authorize(ctx, Valid(cmd)).await?;
    uc.execute(ctx, Authorized(cmd), db).await
}

/// Plans a [`LoadedUseCase`] without opening or committing a transaction: runs `validate`,
/// `load`, `authorize_loaded`, and `execute` using the outer command's [`Authorized`] proof.
///
/// # Errors
///
/// Validation, load, record authorization, or execution errors from `uc`.
pub async fn plan_loaded_of<'a, U: LoadedUseCase, C2>(
    uc: &'a U,
    ctx: &'a Context,
    _auth: Authorized<'_, C2>,
    db: &'a Reader<'_>,
    cmd: &'a U::Command,
) -> Result<Plan<'a, U::Event>, UseCaseError> {
    uc.validate(ctx, cmd)?;
    let record = uc
        .load(ctx, Authorized(cmd), db)
        .await?
        .ok_or_else(|| uc.when_missing())?;
    let _grant = uc.authorize_loaded(ctx, Authorized(cmd), &record).await?;
    uc.execute(ctx, Authorized(cmd), record, db).await
}

/// Plans a [`LoadedUseCase`] without opening or committing a transaction, running `validate`,
/// `authorize`, `load`, `authorize_loaded`, and `execute`.
///
/// # Errors
///
/// Validation, authorization, load, record authorization, or execution errors from `uc`.
pub async fn plan_loaded_authorized_of<'a, U: LoadedUseCase>(
    uc: &'a U,
    ctx: &'a Context,
    db: &'a Reader<'_>,
    cmd: &'a U::Command,
) -> Result<Plan<'a, U::Event>, UseCaseError> {
    uc.validate(ctx, cmd)?;
    let _grant = uc.authorize(ctx, Valid(cmd)).await?;
    let record = uc
        .load(ctx, Authorized(cmd), db)
        .await?
        .ok_or_else(|| uc.when_missing())?;
    let _record_grant = uc.authorize_loaded(ctx, Authorized(cmd), &record).await?;
    uc.execute(ctx, Authorized(cmd), record, db).await
}
