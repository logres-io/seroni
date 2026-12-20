//! Plans: what an attempt writes (write-path contract section 3).

use std::fmt;

use std::future::ready;

use seroni_core::{BoxFuture, ClientId, Context};
use seroni_db::{DbError, Tx};

use crate::aggregate::{Aggregate, Loaded, Version, VersionCheck, Write};
use crate::dispatch::DispatchJob;
use crate::error::UseCaseError;
use crate::event::{DomainEvent, ErasedEvent};
use crate::outbox::OutboxItem;
use crate::push::Push;
use crate::repository::Repository;

/// Writes an append-only row (an activity entry, a log line, a projection) inside a plan's
/// transaction. Never version-checked and never the audit subject.
pub trait Appender<R>: Send + Sync {
    /// Inserts `row` inside `tx`.
    fn append<'a>(&'a self, tx: &'a mut Tx, row: &'a R) -> BoxFuture<'a, Result<(), DbError>>;
}

/// What applying one write gave.
pub(crate) enum Applied {
    Done,
    /// Row count 0: someone else committed a change since the aggregate was loaded.
    Stale,
    /// Row count above 1: a bug in the repository.
    TooMany(u64),
}

/// One planned write, its type erased.
pub(crate) trait Persist: Send + Sync {
    /// `Some((client, entity_type, entity_id))` for an aggregate step; `None` for an append-only step.
    fn aggregate(&self) -> Option<(&ClientId, &'static str, &str)>;
    fn apply<'t>(&'t self, tx: &'t mut Tx) -> BoxFuture<'t, Result<Applied, DbError>>;
}

fn next(v: Version) -> VersionCheck {
    VersionCheck {
        expected: v,
        next: Version::stored(v.get().saturating_add(1)).unwrap_or(v),
    }
}

fn count(rows: u64) -> Applied {
    match rows {
        0 => Applied::Stale,
        1 => Applied::Done,
        n => Applied::TooMany(n),
    }
}

struct Save<'a, A, R> {
    write: Write<A>,
    repo: &'a R,
}

impl<A: Aggregate, R: Repository<A>> Persist for Save<'_, A, R> {
    fn aggregate(&self) -> Option<(&ClientId, &'static str, &str)> {
        let (client, a) = match &self.write {
            Write::Insert(f) => (&f.client, &f.value),
            Write::Update(l) => (&l.client, &l.value),
        };
        Some((client, A::entity_type(), a.id().as_ref()))
    }

    fn apply<'t>(&'t self, tx: &'t mut Tx) -> BoxFuture<'t, Result<Applied, DbError>> {
        Box::pin(async move {
            match &self.write {
                Write::Insert(f) => {
                    self.repo.insert(tx, &f.client, &f.value).await?;
                    Ok(Applied::Done)
                }
                Write::Update(l) => Ok(count(
                    self.repo
                        .update(tx, &l.client, &l.value, next(l.version))
                        .await?,
                )),
            }
        })
    }
}

struct Delete<'a, A, R> {
    loaded: Loaded<A>,
    repo: &'a R,
}

impl<A: Aggregate, R: Repository<A>> Persist for Delete<'_, A, R> {
    fn aggregate(&self) -> Option<(&ClientId, &'static str, &str)> {
        Some((
            &self.loaded.client,
            A::entity_type(),
            self.loaded.value.id().as_ref(),
        ))
    }

    fn apply<'t>(&'t self, tx: &'t mut Tx) -> BoxFuture<'t, Result<Applied, DbError>> {
        Box::pin(async move {
            let l = &self.loaded;
            Ok(count(
                self.repo
                    .delete(tx, &l.client, &l.value, next(l.version))
                    .await?,
            ))
        })
    }
}

struct Append<'a, R, A> {
    row: R,
    appender: &'a A,
}

impl<R: Send + Sync, A: Appender<R>> Persist for Append<'_, R, A> {
    fn aggregate(&self) -> Option<(&ClientId, &'static str, &str)> {
        None
    }

    fn apply<'t>(&'t self, tx: &'t mut Tx) -> BoxFuture<'t, Result<Applied, DbError>> {
        Box::pin(async move {
            self.appender.append(tx, &self.row).await?;
            Ok(Applied::Done)
        })
    }
}

/// A framework module's transactional write executed inside a use case's attempt transaction.
pub type StatementWrite<'a> =
    Box<dyn for<'t> Fn(&'t mut Tx) -> BoxFuture<'t, Result<(), UseCaseError>> + Send + Sync + 'a>;

/// The audit subject a framework module's step names: the entity type and id the audit row
/// records when the plan has no aggregate step (write-path contract section 7, "The audit
/// subject"). Only a framework module's statement can name one
/// ([`ModuleStep::statement_naming`]); the long-run start is the one user.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuditSubject {
    /// The audit row's entity type (for a long-run start, `LongRun`).
    pub entity_type: String,
    /// The audit row's entity id (for a long-run start, the run's id).
    pub entity_id: String,
}

/// A step a framework module adds to a [`Plan`] via [`Plan::and_step`] (write-path contract
/// section 7, amendments 2026-12-04): an outbox row of a module-owned type, a module-owned
/// transactional statement, an after-commit callback, or a group of these.
///
/// None of these is an aggregate step or an append: a module step is never an aggregate step and
/// never triggers `APPEND_ONLY_PLAN` by itself. A statement made with
/// [`ModuleStep::statement_naming`] names the audit subject when the plan has no aggregate step,
/// and an append may then stand beside it. Applications call the owning framework module
/// (`seroni-metering`, `seroni-mail`, `seroni-doclinks`, `seroni-longrun`) rather than constructing these
/// directly.
pub enum ModuleStep<'a> {
    /// Writes an [`OutboxItem`] in plan order in the attempt's transaction for the `Context`'s
    /// client, then calls `on_written` (if present) before commit.
    Item {
        /// The outbox item to write.
        item: OutboxItem,
        /// Optional callback invoked once the row is written in the attempt's transaction.
        on_written: Option<Box<dyn FnOnce() + Send + 'a>>,
    },
    /// Runs a framework module's own SQL statement in plan order inside the attempt's
    /// transaction, bound to `client`.
    Statement {
        /// Client the statement was made for; mismatch with the run's context fails as
        /// `INTERNAL / CROSS_CLIENT_WRITE`.
        client: ClientId,
        /// Transactional write function.
        write: StatementWrite<'a>,
        /// The audit subject this step names, if it names one
        /// ([`ModuleStep::statement_naming`]).
        subject: Option<AuditSubject>,
    },
    /// Runs a callback once after the transaction commits, in plan order. In a joined run it
    /// runs after the **caller's** commit and not at all if the caller rolls back. Panics are
    /// caught and logged; the run stays committed.
    AfterCommit(AfterCommitFn),
    /// Several module steps bundled as one value, flattened in order by [`Plan::and_step`].
    Group(Vec<ModuleStep<'a>>),
}

/// What an after-commit step runs: starts the work and returns the future to await. It is
/// `'static` because the work can outlive the plan: a joined run hands it to the caller's
/// transaction, which runs it at its own commit.
pub(crate) type AfterCommitFn = Box<dyn FnOnce() -> BoxFuture<'static, ()> + Send>;

impl fmt::Debug for ModuleStep<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Item { item, on_written } => f
                .debug_struct("ModuleStep::Item")
                .field("item", item)
                .field("has_callback", &on_written.is_some())
                .finish(),
            Self::Statement {
                client, subject, ..
            } => f
                .debug_struct("ModuleStep::Statement")
                .field("client", client)
                .field("subject", subject)
                .finish_non_exhaustive(),
            Self::AfterCommit(_) => f.write_str("ModuleStep::AfterCommit(..)"),
            Self::Group(steps) => f.debug_tuple("ModuleStep::Group").field(steps).finish(),
        }
    }
}

impl<'a> ModuleStep<'a> {
    /// A step that writes `item` to `outbox_messages` in plan order.
    #[must_use]
    pub fn item(item: OutboxItem) -> Self {
        Self::Item {
            item,
            on_written: None,
        }
    }

    /// A step that writes `item` to `outbox_messages` in plan order and calls `on_written` once
    /// the row is written inside the attempt's transaction (before commit).
    #[must_use]
    pub fn item_with_callback(item: OutboxItem, on_written: impl FnOnce() + Send + 'a) -> Self {
        Self::Item {
            item,
            on_written: Some(Box::new(on_written)),
        }
    }

    /// A step that runs a module's own SQL statement inside the attempt's transaction, bound to
    /// `ctx.client()`.
    #[must_use]
    pub fn statement(
        ctx: &Context,
        write: impl for<'t> Fn(&'t mut Tx) -> BoxFuture<'t, Result<(), UseCaseError>> + Send + Sync + 'a,
    ) -> Self {
        Self::Statement {
            client: ctx.client().clone(),
            write: Box::new(write),
            subject: None,
        }
    }

    /// [`Self::statement`] for a framework module whose step is a thing of its own that the
    /// audit row may name: `entity_type` and `entity_id` are the audit row's subject when the
    /// plan has no aggregate step, wherever this step sits among the others. An aggregate step of
    /// the application always outranks it, so a use case that saves an order and starts a long
    /// run is audited as the order. An append may stand beside a naming statement with no
    /// aggregate step, since the audit row has its subject. The long-run start is the one user
    /// (`LongRun` and the run's id).
    ///
    /// An empty `entity_type` or `entity_id` fails the run as `INTERNAL` / `INVALID_STATEMENT`.
    #[must_use]
    pub fn statement_naming(
        ctx: &Context,
        entity_type: impl Into<String>,
        entity_id: impl Into<String>,
        write: impl for<'t> Fn(&'t mut Tx) -> BoxFuture<'t, Result<(), UseCaseError>> + Send + Sync + 'a,
    ) -> Self {
        Self::Statement {
            client: ctx.client().clone(),
            write: Box::new(write),
            subject: Some(AuditSubject {
                entity_type: entity_type.into(),
                entity_id: entity_id.into(),
            }),
        }
    }

    /// A step that writes nothing and runs `f` once after the transaction commits, in plan
    /// order. `f` should be quick: the run returns only after it has. A call that waits on a
    /// network call (the mail module's direct send is the one that does) uses
    /// [`Self::after_commit_async`].
    ///
    /// In a run of its own `f` runs after the run's commit, before the run returns. In a run
    /// joined to a caller's transaction (`UseCases::run_joined`) it runs after the **caller's**
    /// commit, so after `run_joined` has returned, never if the caller rolls back or drops the
    /// transaction, and never for a run that was rolled back to its savepoint. Because it can
    /// outlive the plan, `f` owns what it uses (`'static`): clone what you need into it.
    #[must_use]
    pub fn after_commit(f: impl FnOnce() + Send + 'static) -> Self {
        Self::AfterCommit(Box::new(move || {
            f();
            Box::pin(ready(()))
        }))
    }

    /// Like [`Self::after_commit`], but `f` returns a future that is awaited before the next
    /// after-commit step and before the commit that runs it returns (`run` in a run of its own,
    /// the caller's `Tx::commit` in a joined one). Panics in `f` or in the future are caught and
    /// logged; the run stays committed. The future owns what it uses, and it should carry its own
    /// timeout: the commit waits for it.
    #[must_use]
    pub fn after_commit_async(f: impl FnOnce() -> BoxFuture<'static, ()> + Send + 'static) -> Self {
        Self::AfterCommit(Box::new(f))
    }

    /// One step that stands for several steps in order, flattened into place by
    /// [`Plan::and_step`].
    #[must_use]
    pub fn steps(steps: impl IntoIterator<Item = Self>) -> Self {
        Self::Group(steps.into_iter().collect())
    }

    fn flatten_into(self, out: &mut Vec<Step<'a>>) {
        match self {
            Self::Item { item, on_written } => out.push(Step {
                action: StepAction::Item { item, on_written },
                event: StepEvent::None,
            }),
            Self::Statement {
                client,
                write,
                subject,
            } => out.push(Step {
                action: StepAction::Statement {
                    client,
                    write,
                    subject,
                },
                event: StepEvent::None,
            }),
            Self::AfterCommit(f) => out.push(Step {
                action: StepAction::AfterCommit(Some(f)),
                event: StepEvent::None,
            }),
            Self::Group(steps) => {
                for step in steps {
                    step.flatten_into(out);
                }
            }
        }
    }
}

pub(crate) enum StepEvent<'a> {
    /// The plan's result event.
    Result,
    Other(Box<dyn ErasedEvent + 'a>),
    None,
}

pub(crate) enum StepAction<'a> {
    None,
    Persist(Box<dyn Persist + 'a>),
    Item {
        item: OutboxItem,
        on_written: Option<Box<dyn FnOnce() + Send + 'a>>,
    },
    Statement {
        client: ClientId,
        write: StatementWrite<'a>,
        subject: Option<AuditSubject>,
    },
    AfterCommit(Option<AfterCommitFn>),
}

pub(crate) struct Step<'a> {
    pub(crate) action: StepAction<'a>,
    pub(crate) event: StepEvent<'a>,
}

/// What a use case's `execute` decided to write: aggregates/appends in order, events, dispatch
/// jobs, and pushes — or an idempotent [`Plan::no_change`] with nothing written.
pub struct Plan<'a, E> {
    pub(crate) result: Option<E>,
    pub(crate) no_change_reason: Option<String>,
    pub(crate) merge_into_no_change: bool,
    pub(crate) steps: Vec<Step<'a>>,
    pub(crate) jobs: Vec<DispatchJob>,
    pub(crate) pushes: Vec<Push>,
}

impl<E: fmt::Debug> fmt::Debug for Plan<'_, E> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Plan")
            .field("result", &self.result)
            .field("no_change_reason", &self.no_change_reason)
            .field("steps", &self.steps.len())
            .field("jobs", &self.jobs.len())
            .field("pushes", &self.pushes.len())
            .finish()
    }
}

impl<'a, E: DomainEvent + 'a> Plan<'a, E> {
    /// An idempotent no-op: nothing is written, no transaction is opened, and metrics record
    /// `outcome="no_change"`.
    #[must_use]
    pub fn no_change() -> Self {
        Self {
            result: None,
            no_change_reason: None,
            merge_into_no_change: false,
            steps: Vec::new(),
            jobs: Vec::new(),
            pushes: Vec::new(),
        }
    }

    /// An idempotent no-op with a caller-visible reason.
    #[must_use]
    pub fn no_change_because(reason: impl Into<String>) -> Self {
        Self {
            result: None,
            no_change_reason: Some(reason.into()),
            merge_into_no_change: false,
            steps: Vec::new(),
            jobs: Vec::new(),
            pushes: Vec::new(),
        }
    }

    /// Saves an aggregate (an insert for [`crate::Fresh`], an update for [`Loaded`]) with the
    /// result event.
    pub fn save<A, R>(write: impl Into<Write<A>>, repo: &'a R, event: E) -> Self
    where
        A: Aggregate + 'a,
        R: Repository<A>,
    {
        Self {
            result: Some(event),
            no_change_reason: None,
            merge_into_no_change: false,
            steps: vec![Step {
                action: StepAction::Persist(Box::new(Save {
                    write: write.into(),
                    repo,
                })),
                event: StepEvent::Result,
            }],
            jobs: Vec::new(),
            pushes: Vec::new(),
        }
    }

    /// Deletes a loaded aggregate, with the result event.
    pub fn delete<A, R>(aggregate: Loaded<A>, repo: &'a R, event: E) -> Self
    where
        A: Aggregate + 'a,
        R: Repository<A>,
    {
        Self {
            result: Some(event),
            no_change_reason: None,
            merge_into_no_change: false,
            steps: vec![Step {
                action: StepAction::Persist(Box::new(Delete {
                    loaded: aggregate,
                    repo,
                })),
                event: StepEvent::Result,
            }],
            jobs: Vec::new(),
            pushes: Vec::new(),
        }
    }

    /// Writes only the result event.
    pub fn emit(event: E) -> Self {
        Self {
            result: Some(event),
            no_change_reason: None,
            merge_into_no_change: false,
            steps: vec![Step {
                action: StepAction::None,
                event: StepEvent::Result,
            }],
            jobs: Vec::new(),
            pushes: Vec::new(),
        }
    }

    /// Saves another aggregate, with its event.
    #[must_use]
    pub fn and_save<A, R>(
        mut self,
        write: impl Into<Write<A>>,
        repo: &'a R,
        event: impl DomainEvent + 'a,
    ) -> Self
    where
        A: Aggregate + 'a,
        R: Repository<A>,
    {
        self.steps.push(Step {
            action: StepAction::Persist(Box::new(Save {
                write: write.into(),
                repo,
            })),
            event: StepEvent::Other(Box::new(event)),
        });
        self
    }

    /// Deletes another loaded aggregate, with its event.
    #[must_use]
    pub fn and_delete<A, R>(
        mut self,
        aggregate: Loaded<A>,
        repo: &'a R,
        event: impl DomainEvent + 'a,
    ) -> Self
    where
        A: Aggregate + 'a,
        R: Repository<A>,
    {
        self.steps.push(Step {
            action: StepAction::Persist(Box::new(Delete {
                loaded: aggregate,
                repo,
            })),
            event: StepEvent::Other(Box::new(event)),
        });
        self
    }

    /// Writes an append-only row in the plan's transaction (in plan order). Must accompany at
    /// least one aggregate step (otherwise the runner fails with `INTERNAL / APPEND_ONLY_PLAN`).
    #[must_use]
    pub fn and_append<R, A>(mut self, row: R, appender: &'a A) -> Self
    where
        R: Send + Sync + 'a,
        A: Appender<R>,
    {
        self.steps.push(Step {
            action: StepAction::Persist(Box::new(Append { row, appender })),
            event: StepEvent::None,
        });
        self
    }

    /// Writes another event.
    #[must_use]
    pub fn and_emit(mut self, event: impl DomainEvent + 'a) -> Self {
        self.steps.push(Step {
            action: StepAction::None,
            event: StepEvent::Other(Box::new(event)),
        });
        self
    }

    /// Adds a framework module's step (or group of steps) in plan order (write-path contract
    /// section 7, amendments 2026-12-04).
    #[must_use]
    pub fn and_step(mut self, step: ModuleStep<'a>) -> Self {
        step.flatten_into(&mut self.steps);
        self
    }

    /// Writes a dispatch job (after the events, before the audit row).
    #[must_use]
    pub fn and_dispatch(mut self, job: DispatchJob) -> Self {
        self.jobs.push(job);
        self
    }

    /// Writes a push message to clients in the same transaction.
    #[must_use]
    pub fn and_push(mut self, push: Push) -> Self {
        self.pushes.push(push);
        self
    }

    /// Merges another plan into this one in order: all aggregate writes, appends, module steps,
    /// events, dispatch jobs and pushes from `other` follow `self`'s own and commit atomically in
    /// one transaction, with `self`'s result event as the outcome.
    ///
    /// Merging a [`Plan::no_change`] is a no-op. Merging a non-empty plan into a `no_change` plan
    /// is refused by the runner as `INTERNAL / MERGE_INTO_NO_CHANGE`.
    #[must_use]
    pub fn and_plan<E2: DomainEvent + 'a>(mut self, mut other: Plan<'a, E2>) -> Self {
        if other.merge_into_no_change {
            self.merge_into_no_change = true;
        }
        let Some(other_event) = other.result.take() else {
            return self;
        };
        if self.result.is_none() {
            self.merge_into_no_change = true;
            return self;
        }
        let mut other_event = Some(other_event);
        for mut step in other.steps {
            if matches!(step.event, StepEvent::Result)
                && let Some(ev) = other_event.take()
            {
                step.event = StepEvent::Other(Box::new(ev));
            }
            self.steps.push(step);
        }
        self.jobs.extend(other.jobs);
        self.pushes.extend(other.pushes);
        self
    }

    /// Whether this plan is an idempotent no-op.
    #[must_use]
    pub fn is_no_change(&self) -> bool {
        self.result.is_none()
    }

    /// The result event, when not a no-op.
    #[must_use]
    pub fn result(&self) -> Option<&E> {
        self.result.as_ref()
    }
}

#[cfg(test)]
mod tests {
    use serde::Serialize;
    use seroni_core::{ClientId, Context, Ids, SystemClock};
    use std::sync::Arc;

    use super::*;
    use crate::event::{EventMetadata, EventType, Events};

    #[derive(Debug, Serialize)]
    struct Ev1 {
        #[serde(skip)]
        meta: EventMetadata,
        id: String,
    }
    impl DomainEvent for Ev1 {
        const TYPE: EventType = EventType::of("test:compose:ev1:created");
        fn metadata(&self) -> &EventMetadata {
            &self.meta
        }
    }

    #[derive(Debug, Serialize)]
    struct Ev2 {
        #[serde(skip)]
        meta: EventMetadata,
        tag: String,
    }
    impl DomainEvent for Ev2 {
        const TYPE: EventType = EventType::of("test:compose:ev2:created");
        fn metadata(&self) -> &EventMetadata {
            &self.meta
        }
    }

    fn test_events() -> (Events, Context) {
        let clock: Arc<dyn seroni_core::Clock> = Arc::new(SystemClock);
        let ids = Ids::new(Arc::clone(&clock));
        let events = Events::new(clock, ids);
        let ctx = Context::new(ClientId::new("acme").unwrap());
        (events, ctx)
    }

    #[test]
    fn and_plan_merges_steps_and_demotes_second_result_event() {
        let (events, ctx) = test_events();
        let p1 = Plan::emit(Ev1 {
            meta: events.metadata::<Ev1>(&ctx, "a"),
            id: "a".into(),
        });
        let p2 = Plan::emit(Ev2 {
            meta: events.metadata::<Ev2>(&ctx, "b"),
            tag: "second".into(),
        });
        let merged = p1.and_plan(p2);
        assert!(!merged.is_no_change());
        assert!(!merged.merge_into_no_change);
        assert_eq!(merged.result().unwrap().id, "a");
        assert_eq!(merged.steps.len(), 2);
        assert!(matches!(merged.steps[0].event, StepEvent::Result));
        assert!(matches!(merged.steps[1].event, StepEvent::Other(_)));
    }

    #[test]
    fn and_plan_handles_no_change_semantics() {
        let (events, ctx) = test_events();
        let p1 = Plan::emit(Ev1 {
            meta: events.metadata::<Ev1>(&ctx, "a"),
            id: "a".into(),
        });
        let noop: Plan<'_, Ev2> = Plan::no_change();
        let merged = p1.and_plan(noop);
        assert_eq!(merged.steps.len(), 1);
        assert!(!merged.merge_into_no_change);

        let noop1: Plan<'_, Ev1> = Plan::no_change();
        let noop2: Plan<'_, Ev2> = Plan::no_change();
        let both_noop = noop1.and_plan(noop2);
        assert!(both_noop.is_no_change());
        assert!(!both_noop.merge_into_no_change);

        let noop_left: Plan<'_, Ev1> = Plan::no_change();
        let real_right = Plan::emit(Ev2 {
            meta: events.metadata::<Ev2>(&ctx, "b"),
            tag: "second".into(),
        });
        let bad = noop_left.and_plan(real_right);
        assert!(bad.merge_into_no_change);
    }
}
