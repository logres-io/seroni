//! One turn of a run: under the run's lock, look at the run, run one state, record what came of it.
//!
//! A [`RunTx`] is a transaction that holds the run's lock with the run's record as it reads
//! there; every write of the engine to a run goes through it. A [`Turn`] adds the definition: it
//! runs the state the run is in. An attempt that fails is recorded in a transaction of its own,
//! after the attempt's was rolled back, and an external state's outcome in a transaction opened
//! when its handler has returned; both go through [`Entry::reopen`], which refuses an outcome of
//! an entry into a state that another delivery has already decided (contract section 7a).

use std::collections::BTreeMap;
use std::future::Future;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;
use std::time::Duration;

use futures::FutureExt as _;
use jiff::{SignedDuration, Timestamp};
use serde_json::{Map, Value};
use seroni_core::{ClientId, Context, CorrelationId};
use seroni_db::{PgTimestamptz, Tx};
use seroni_usecase::{DispatchJob, ErasedEvent, Sink};
use tokio::time;

use crate::ended::emit_ended_event;
use crate::engine::{
    CODE_DATA_DECODE_FAILED, CODE_INVALID_TRANSITION, CODE_MAX_TRANSITIONS, CODE_STEP_FAILED,
    CODE_TIMED_OUT, CODE_TOKEN_IN_USE, CODE_UNDECLARED_TRANSITION, CODE_UNKNOWN_STATE,
    WorkflowError, WorkflowsInner,
};
use crate::kind::{
    ErasedTransition, ErasedTransitionKind, ErasedWaitSpec, RunMeta, RunState, StateDef,
    StateError, StateKind, WorkflowDef,
};
use crate::push::Change;
use crate::store::{
    LedgerRow, RunRow, build_meta, claim_buffered_resume, end_wait, insert_transition,
    load_attributes, load_run_for_update, lock_waits, mark_running, position, take_run_lock,
    try_run_lock, update_dispatch_seq, upsert_attribute,
};

const LOCK_RETRY_DELAY: Duration = Duration::from_secs(2);
/// How long a delivery for a workflow this process has no definition for is put off.
const UNKNOWN_KIND_DELAY: Duration = Duration::from_secs(30);

const MESSAGE_DEADLINE: &str = "Workflow exceeded its overall deadline.";
const MESSAGE_MAX_TRANSITIONS: &str = "Workflow exceeded its maximum number of transitions.";
const MESSAGE_EXHAUSTED: &str = "State failed after exhausting retries.";
const MESSAGE_PERMANENT: &str = "State failed permanently.";
const MESSAGE_COMPENSATION: &str = "State failed permanently; entering compensation state.";
const MESSAGE_WAIT_FUNCTION: &str = "Failed to evaluate wait state.";
const MESSAGE_TIMEOUT_DATA: &str = "Failed to update data on wait timeout.";

/// What a delivery does next.
pub(crate) enum TurnResult {
    /// The delivery is answered "again in this long".
    Retry(Duration),
    /// The delivery is acknowledged; it found nothing to do.
    Unchanged,
    /// The delivery is acknowledged; it moved the run.
    Done,
    /// The run goes on in this delivery, at this `dispatch_seq`.
    Continue { next_seq: i64 },
}

/// Runs one turn of a run for a delivery: `expected_seq` is the delivery's `dispatch_seq` (0 for
/// none), `began` when the delivery began.
pub(crate) async fn take_turn(
    engine: &WorkflowsInner,
    cx: &Context,
    run_id: &str,
    deadline_job: bool,
    expected_seq: i64,
    began: Timestamp,
) -> Result<TurnResult, WorkflowError> {
    let client = cx.client().as_str();
    let mut run = match RunTx::open(engine, cx, run_id, client, Lock::Try).await? {
        Opened::Busy => return Ok(TurnResult::Retry(LOCK_RETRY_DELAY)),
        Opened::Over => return Ok(TurnResult::Unchanged),
        Opened::Active(run) => *run,
    };
    let now = engine.clock.now();
    if deadline_job {
        return run.deadline_fired(now).await;
    }
    // A delivery older than the run's `dispatch_seq` is stale; one newer is a mistake.
    if expected_seq > 0 && expected_seq != run.rec.dispatch_seq {
        return run.leave(TurnResult::Unchanged).await;
    }
    // A cancel mark is acted on before another state runs.
    if run.rec.cancel_requested_at.is_some() {
        return run.end_by_engine(SystemEnding::Cancelled, now).await;
    }
    if run.rec.deadline_at.is_some_and(|dl| now >= dl) {
        return run.end_by_engine(SystemEnding::Deadline, now).await;
    }
    let Some(def) = engine.find_def(&run.rec.workflow) else {
        // This process may simply not have the definition (yet): put the delivery off.
        return run.leave(TurnResult::Retry(UNKNOWN_KIND_DELAY)).await;
    };
    // A run's first delivery only starts it: `QUEUED` becomes `RUNNING` (and `started_at` is
    // set) and commits with its push, then the first state runs on the next turn.
    if run.rec.state == RunState::Queued {
        mark_running(run.tx.conn(), &run.rec, now).await?;
        run.push(RunState::Running, now, true).await?;
        let next_seq = run.rec.dispatch_seq;
        run.tx.commit().await?;
        return Ok(TurnResult::Continue { next_seq });
    }
    if matches!(run.rec.state, RunState::Sleeping | RunState::Retrying)
        && let Some(wake_at) = run.rec.wake_at
        && now < wake_at
    {
        run.hop(wake_at, now).await?;
        run.tx.commit().await?;
        return Ok(TurnResult::Done);
    }
    if run.rec.transitions >= def.max_transitions {
        return run.end_by_engine(SystemEnding::MaxTransitions, now).await;
    }
    let turn = Turn {
        entered: run.rec.current_state.clone(),
        entered_at: run.rec.transitions,
        run,
        def,
        began,
    };
    turn.run_state(now).await
}

/// How a transaction takes the run's lock.
#[derive(Clone, Copy)]
enum Lock {
    /// Give up when another delivery holds it.
    Try,
    /// Wait for it: an attempt has ended and its outcome must be recorded.
    Wait,
}

enum Opened<'e> {
    /// Another delivery holds the run's lock.
    Busy,
    /// There is no such run, or it has ended.
    Over,
    Active(Box<RunTx<'e>>),
}

/// A transaction that holds the run's lock, with the run's record as it reads there. Dropping it
/// rolls back.
struct RunTx<'e> {
    engine: &'e WorkflowsInner,
    tx: Tx,
    /// The run's context: its client and correlation, the delivery's principal.
    cx: Context,
    /// The run's record. [`RunTx::record`] keeps `transitions` in step with the ledger.
    rec: RunRow,
}

impl<'e> RunTx<'e> {
    async fn open(
        engine: &'e WorkflowsInner,
        cx: &Context,
        run_id: &str,
        client_id: &str,
        lock: Lock,
    ) -> Result<Opened<'e>, WorkflowError> {
        let mut tx = engine.db.begin_read_committed().await?;
        match lock {
            Lock::Try => {
                if !try_run_lock(tx.conn(), run_id).await? {
                    tx.rollback().await?;
                    return Ok(Opened::Busy);
                }
            }
            Lock::Wait => take_run_lock(tx.conn(), run_id).await?,
        }
        // A resume locks the token's row and then the run's; a turn in a wait takes them in the
        // same order. It must have the tokens before it looks for signals: a resume in flight for
        // a token claimed at the start has then either committed its signal, or will see that the
        // run waits. The run cannot change state between these reads: that takes the lock above.
        if let Some((workflow, state)) = position(tx.conn(), run_id, client_id).await?
            && engine
                .find_def(&workflow)
                .and_then(|def| def.states.get(&state).map(|sd| sd.kind))
                == Some(StateKind::Wait)
        {
            lock_waits(tx.conn(), run_id, client_id).await?;
        }
        let rec = load_run_for_update(tx.conn(), run_id, client_id).await?;
        let Some(rec) = rec.filter(|rec| !rec.state.is_terminal()) else {
            tx.rollback().await?;
            return Ok(Opened::Over);
        };
        let cx = context_for_run(cx, &rec.client_id, &rec.correlation_id);
        Ok(Opened::Active(Box::new(Self {
            engine,
            tx,
            cx,
            rec,
        })))
    }

    /// Ends the turn with nothing written.
    async fn leave(self, answer: TurnResult) -> Result<TurnResult, WorkflowError> {
        self.tx.rollback().await?;
        Ok(answer)
    }

    /// The job of the overall deadline has fired: too early (a hop) or in time.
    async fn deadline_fired(mut self, now: Timestamp) -> Result<TurnResult, WorkflowError> {
        let Some(deadline) = self.rec.deadline_at else {
            return self.leave(TurnResult::Unchanged).await;
        };
        if now >= deadline {
            return self.end_by_engine(SystemEnding::Deadline, now).await;
        }
        let hop = self.engine.hop_time(now, deadline);
        let job = self
            .engine
            .deadline_job(&self.rec.workflow, &self.rec.id, hop)?;
        self.write_job(job).await?;
        self.tx.commit().await?;
        Ok(TurnResult::Done)
    }

    async fn write_job(&mut self, job: DispatchJob) -> Result<(), WorkflowError> {
        self.engine
            .outbox
            .write_dispatch_jobs(&mut self.tx, &self.cx, &[job])
            .await
            .map_err(|e| WorkflowError::DispatchJob(e.to_string()))
    }

    /// Writes the wake job of `seq`, due at `wake_at` (or as near to it as one hop goes), or now.
    async fn write_wake(
        &mut self,
        seq: i64,
        now: Timestamp,
        wake_at: Option<Timestamp>,
    ) -> Result<(), WorkflowError> {
        let at = wake_at.map(|at| self.engine.hop_time(now, at));
        let job = self
            .engine
            .wake_job(&self.rec.workflow, &self.rec.id, seq, at)?;
        self.write_job(job).await
    }

    /// The run was woken before `wake_at`: writes the next hop towards it.
    async fn hop(&mut self, wake_at: Timestamp, now: Timestamp) -> Result<(), WorkflowError> {
        let seq = self.rec.dispatch_seq + 1;
        update_dispatch_seq(self.tx.conn(), &self.rec.id, &self.rec.client_id, seq, now).await?;
        self.write_wake(seq, now, Some(wake_at)).await
    }

    /// Writes a ledger row and counts it.
    async fn record(&mut self, row: LedgerRow<'_>) -> Result<(), WorkflowError> {
        self.rec.transitions += 1;
        insert_transition(self.tx.conn(), &self.rec, row).await?;
        Ok(())
    }

    /// Writes the push of the record as it stands, in `state`; `always` false makes it subject to
    /// the progress interval.
    async fn push(
        &mut self,
        state: RunState,
        now: Timestamp,
        always: bool,
    ) -> Result<(), WorkflowError> {
        let change = Change {
            run_id: &self.rec.id,
            client_id: &self.rec.client_id,
            workflow: &self.rec.workflow,
            state,
            current_state: &self.rec.current_state,
            stage: &self.rec.stage,
            transitions: self.rec.transitions,
        };
        self.engine
            .push_changed(&mut self.tx, &self.cx, &change, now, always)
            .await
    }

    /// Ends the run for a reason of the engine, with a counted `SYSTEM` ledger row (the run's
    /// current state, outcome `CANCELLED` or `FAILED`, no error step), and commits. A cancel's
    /// reason stays in `cancel_reason`; the row and the run carry no message for it.
    async fn end_by_engine(
        mut self,
        why: SystemEnding,
        now: Timestamp,
    ) -> Result<TurnResult, WorkflowError> {
        let canceller = self.rec.cancel_requested_by.clone();
        let (outcome, state, error, actor) = match why {
            SystemEnding::Cancelled => {
                ("CANCELLED", RunState::Cancelled, None, canceller.as_deref())
            }
            SystemEnding::Deadline => (
                "FAILED",
                RunState::Failed,
                Some((CODE_TIMED_OUT, MESSAGE_DEADLINE)),
                None,
            ),
            SystemEnding::MaxTransitions => (
                "FAILED",
                RunState::Failed,
                Some((CODE_MAX_TRANSITIONS, MESSAGE_MAX_TRANSITIONS)),
                None,
            ),
        };
        let current = self.rec.current_state.clone();
        self.record(LedgerRow {
            error_code: error.map(|e| e.0),
            error_message: error.map(|e| e.1),
            actor_id: actor,
            ..LedgerRow::new(&current, "SYSTEM", outcome, now, now)
        })
        .await?;
        self.finish(Ending::of(state, error), now).await?;
        self.tx.commit().await?;
        Ok(TurnResult::Done)
    }

    /// The engine fails the run in its current state, without a ledger row.
    async fn fail_run(
        &mut self,
        code: &str,
        message: &str,
        now: Timestamp,
    ) -> Result<TurnResult, WorkflowError> {
        let step = self.rec.current_state.clone();
        let ending = Ending {
            error_step: Some(&step),
            ..Ending::of(RunState::Failed, Some((code, message)))
        };
        self.finish(ending, now).await?;
        Ok(TurnResult::Done)
    }

    /// Ends the run with the record's data, counts and stage as they stand: releases its tokens
    /// and its unique key, and writes the run's row, the ended event and the push. The ending's
    /// ledger row is written before, so that a run that is purged keeps nothing of its data.
    async fn finish(&mut self, ending: Ending<'_>, now: Timestamp) -> Result<(), WorkflowError> {
        let Self {
            engine,
            tx,
            cx,
            rec,
        } = self;
        for release in [
            "DELETE FROM fw_workflow_waits WHERE run_id = $1 AND client_id = $2",
            "DELETE FROM fw_workflow_unique_keys WHERE run_id = $1 AND client_id = $2",
        ] {
            sqlx::query(release)
                .bind(&rec.id)
                .bind(&rec.client_id)
                .execute(tx.conn())
                .await?;
        }
        let purge = rec.purge_when_finished;
        if purge {
            // after the tokens are released: no signal is stored any more
            for wipe in [
                "UPDATE fw_workflow_resumes SET payload = NULL WHERE run_id = $1 AND client_id = $2",
                "UPDATE fw_workflow_transitions SET detail = NULL WHERE run_id = $1 AND client_id = $2",
            ] {
                sqlx::query(wipe)
                    .bind(&rec.id)
                    .bind(&rec.client_id)
                    .execute(tx.conn())
                    .await?;
            }
        }
        sqlx::query(
            "UPDATE fw_workflow_runs SET state = $1, output = $2::jsonb, data = $3::jsonb, \
             input = CASE WHEN $4 THEN NULL ELSE input END, \
             pinned_flags = CASE WHEN $4 THEN NULL ELSE pinned_flags END, \
             purged_at = CASE WHEN $4 THEN $7 END, \
             wake_at = NULL, error_code = $5, error_message = $6, error_step = $11, \
             state_attempts = $12, \
             started_at = COALESCE(started_at, $7), finished_at = $7, updated_at = $7, \
             transitions = $10 WHERE id = $8 AND client_id = $9",
        )
        .bind(ending.state.as_str())
        .bind(ending.output.filter(|_| !purge))
        .bind(rec.data_json.as_deref().filter(|_| !purge))
        .bind(purge)
        .bind(ending.error.map(|e| e.0))
        .bind(ending.error.map(|e| e.1))
        .bind(PgTimestamptz(now))
        .bind(&rec.id)
        .bind(&rec.client_id)
        .bind(rec.transitions)
        .bind(ending.error_step)
        .bind(rec.state_attempts)
        .execute(tx.conn())
        .await?;
        if let Ok(target) = engine.require_target() {
            emit_ended_event(
                tx,
                &engine.ids,
                &target.application,
                cx,
                rec,
                ending.state,
                ending.error.map(|e| e.0),
                now,
            )
            .await?;
        }
        self.push(ending.state, now, true).await
    }
}

/// One turn in the state a run is in: the transaction and the record, and the run's definition.
struct Turn<'e> {
    run: RunTx<'e>,
    def: Arc<WorkflowDef>,
    /// When the delivery began: its budget runs from here.
    began: Timestamp,
    /// The state this attempt is of, and the run's count of transitions when it started: the
    /// record moves on when an outcome is written, and that write may be refused.
    entered: String,
    entered_at: i32,
}

impl<'e> Turn<'e> {
    fn now(&self) -> Timestamp {
        self.run.engine.clock.now()
    }

    async fn run_state(mut self, now: Timestamp) -> Result<TurnResult, WorkflowError> {
        let def = Arc::clone(&self.def);
        let Some(sd) = def.states.get(&self.run.rec.current_state) else {
            let message = format!("State \"{}\" is not defined.", self.run.rec.current_state);
            let answer = self.run.fail_run(CODE_UNKNOWN_STATE, &message, now).await?;
            return self.commit(answer).await;
        };
        let rec = &self.run.rec;
        let data: Value = rec
            .data_json
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_else(|| Value::Object(Map::new()));
        let attrs = load_attributes(self.run.tx.conn(), &rec.id, &rec.client_id).await?;
        let meta = build_meta(rec, now, attrs);
        match sd.kind {
            StateKind::Tx => self.run_transactional(sd, data, meta).await,
            StateKind::Wait => self.run_wait(sd, data, meta, now).await,
            StateKind::External => self.run_external(sd, data, meta).await,
        }
    }

    async fn run_transactional(
        mut self,
        sd: &StateDef,
        data: Value,
        meta: RunMeta,
    ) -> Result<TurnResult, WorkflowError> {
        let started_at = self.now();
        mark_running(self.run.tx.conn(), &self.run.rec, started_at).await?;
        let result = match &sd.tx_handler {
            Some(handler) => {
                let cx = self.run.cx.clone();
                let tx = &mut self.run.tx;
                contained(async move { handler(data, meta, cx, tx).await }).await
            }
            None => Err(StateError::fatal(CODE_UNKNOWN_STATE, "missing tx handler")),
        };
        let applied = Applied::new(started_at, self.now());
        self.settle(sd, result, applied).await
    }

    /// Runs an external state's handler with no transaction open, for at most its step timeout.
    /// Dropping the handler's future is its cancellation: at the time limit, or when the delivery
    /// itself is dropped.
    async fn run_external(
        mut self,
        sd: &StateDef,
        data: Value,
        meta: RunMeta,
    ) -> Result<TurnResult, WorkflowError> {
        let started_at = self.now();
        mark_running(self.run.tx.conn(), &self.run.rec, started_at).await?;
        let attempt = self.run.rec.state_attempts + 1;
        let cx = self.run.cx.clone();
        let (tx, entry) = self.into_entry();
        tx.commit().await?;

        let result = match &sd.external_handler {
            Some(handler) => {
                let limit = Duration::try_from(sd.options.step_timeout).unwrap_or_default();
                let work = contained(async move { handler(data, meta, cx, attempt).await });
                time::timeout(limit, work)
                    .await
                    .unwrap_or_else(|_| Err(StateError::transient("the step timed out")))
            }
            None => Err(StateError::fatal(
                CODE_UNKNOWN_STATE,
                "missing external handler",
            )),
        };
        let applied = Applied::new(started_at, entry.engine.clock.now());
        let Some(turn) = entry.reopen().await? else {
            return Ok(TurnResult::Unchanged);
        };
        match result {
            // Nothing of the handler is in this transaction, so its failure is recorded here.
            Err(e) => turn.record_failure(sd, &e, applied).await,
            Ok(transition) => turn.settle(sd, Ok(transition), applied).await,
        }
    }

    async fn run_wait(
        mut self,
        sd: &StateDef,
        data: Value,
        meta: RunMeta,
        now: Timestamp,
    ) -> Result<TurnResult, WorkflowError> {
        let built = match &sd.wait_builder {
            Some(build) => catch_unwind(AssertUnwindSafe(|| build(&meta, data.clone())))
                .unwrap_or_else(|_| Err(StateError::transient("the wait's function panicked"))),
            None => Err(StateError::fatal(
                CODE_UNKNOWN_STATE,
                "missing wait builder",
            )),
        };
        let Ok(wait) = built else {
            let answer = self
                .run
                .fail_run(CODE_DATA_DECODE_FAILED, MESSAGE_WAIT_FUNCTION, now)
                .await?;
            return self.commit(answer).await;
        };
        // A wait's timeout target is known only when its function has run. One the state did not
        // declare would fail the run only when the timer fires, which can be days later: fail it
        // now, when the wait is entered, before any wait row or timer exists.
        if let Some(target) = &wait.timeout_target
            && !sd.allows_target(target, true, false)
        {
            let message = format!(
                "Wait state \"{}\" names the undeclared timeout target \"{target}\".",
                sd.name
            );
            let answer = self
                .run
                .fail_run(CODE_UNDECLARED_TRANSITION, &message, now)
                .await?;
            return self.commit(answer).await;
        }

        for branch in &wait.branches {
            let RunTx { tx, rec, .. } = &mut self.run;
            let signal =
                claim_buffered_resume(tx.conn(), &rec.id, &rec.client_id, &branch.token, now)
                    .await?;
            let Some((payload, resumed_by)) = signal else {
                continue;
            };
            end_wait(tx.conn(), &rec.id, &rec.client_id, &wait, now).await?;
            let started_at = self.now();
            let cx = self.run.cx.clone();
            let tx = &mut self.run.tx;
            let token = branch.token.clone();
            let sender = resumed_by.clone().unwrap_or_default();
            let result = contained(async move {
                (branch.handler)(data, meta, cx, tx, token, sender, payload).await
            })
            .await;
            let applied =
                Applied::new(started_at, self.now()).signal(&branch.token, resumed_by.as_deref());
            return self.settle(sd, result, applied).await;
        }

        if self.run.rec.state != RunState::Waiting {
            let answer = self.enter_wait(sd, &wait, now).await?;
            return self.commit(answer).await;
        }
        // The run waits already and no signal is stored: only its timer can have something to do.
        match (self.run.rec.wake_at, &wait.timeout_target) {
            (Some(wake_at), Some(target)) if now >= wake_at => {
                let answer = self.time_out(sd, &wait, target, data, now).await?;
                self.commit(answer).await
            }
            (Some(wake_at), _) if now < wake_at => {
                self.run.hop(wake_at, now).await?;
                self.commit(TurnResult::Done).await
            }
            _ => self.run.leave(TurnResult::Unchanged).await,
        }
    }

    /// The wait's time is up: ends it and moves the run to `target`.
    async fn time_out(
        &mut self,
        sd: &StateDef,
        wait: &ErasedWaitSpec,
        target: &str,
        data: Value,
        now: Timestamp,
    ) -> Result<TurnResult, WorkflowError> {
        let updated = match &wait.timeout_updater {
            Some(update) => catch_unwind(AssertUnwindSafe(|| update(data))),
            None => Ok(Ok(data)),
        };
        let Ok(Ok(data)) = updated else {
            return self
                .run
                .fail_run(CODE_DATA_DECODE_FAILED, MESSAGE_TIMEOUT_DATA, now)
                .await;
        };
        let RunTx { tx, rec, .. } = &mut self.run;
        end_wait(tx.conn(), &rec.id, &rec.client_id, wait, now).await?;
        let transition = ErasedTransition {
            kind: ErasedTransitionKind::Goto {
                next: target.to_owned(),
                data,
            },
            attrs: BTreeMap::new(),
            events: Vec::new(),
        };
        self.apply(sd, transition, Applied::new(now, now).timeout())
            .await
    }

    /// The run enters the wait: it takes the wait's tokens, starts its timer and is `WAITING`.
    async fn enter_wait(
        &mut self,
        sd: &StateDef,
        wait: &ErasedWaitSpec,
        now: Timestamp,
    ) -> Result<TurnResult, WorkflowError> {
        let timeout_at = wait.timeout_target.as_ref().and_then(|_| {
            wait.timeout_at.or_else(|| {
                wait.timeout_after
                    .and_then(|after| now.checked_add(after).ok())
            })
        });
        for branch in &wait.branches {
            let taken = sqlx::query(
                "INSERT INTO fw_workflow_waits (\
                    client_id, token, run_id, state_name, waiting, timeout_at, assignee_role, \
                    assignee_principal, label, created_at\
                ) VALUES ($1, $2, $3, $4, true, $5, $6, $7, $8, $9) \
                ON CONFLICT (client_id, token) DO UPDATE SET \
                    state_name = EXCLUDED.state_name, waiting = true, timeout_at = EXCLUDED.timeout_at, \
                    assignee_role = EXCLUDED.assignee_role, assignee_principal = EXCLUDED.assignee_principal, \
                    label = EXCLUDED.label WHERE fw_workflow_waits.run_id = EXCLUDED.run_id",
            )
            .bind(&self.run.rec.client_id)
            .bind(&branch.token)
            .bind(&self.run.rec.id)
            .bind(&sd.name)
            .bind(timeout_at.map(PgTimestamptz))
            .bind(branch.meta.assignee_role.as_deref())
            .bind(branch.meta.assignee_principal.as_deref())
            .bind(branch.meta.label.as_deref())
            .bind(PgTimestamptz(now))
            .execute(self.run.tx.conn())
            .await?;
            if taken.rows_affected() == 0 {
                let message = format!(
                    "Wait token \"{}\" is owned by another active workflow.",
                    branch.token
                );
                return self.run.fail_run(CODE_TOKEN_IN_USE, &message, now).await;
            }
        }
        // Entering the wait is a transition of the run, recorded as one.
        self.run
            .record(LedgerRow {
                signal_token: wait.branches.first().map(|b| b.token.as_str()),
                ..LedgerRow::new(&sd.name, sd.kind.as_str(), "WAIT", now, now)
            })
            .await?;
        let seq = self.run.rec.dispatch_seq + i64::from(timeout_at.is_some());
        let RunTx { tx, rec, .. } = &mut self.run;
        sqlx::query(
            "UPDATE fw_workflow_runs SET state = 'WAITING', wake_at = $1, dispatch_seq = $2, \
             transitions = $6, started_at = COALESCE(started_at, $3), updated_at = $3 \
             WHERE id = $4 AND client_id = $5",
        )
        .bind(timeout_at.map(PgTimestamptz))
        .bind(i32::try_from(seq).unwrap_or(i32::MAX))
        .bind(PgTimestamptz(now))
        .bind(&rec.id)
        .bind(&rec.client_id)
        .bind(rec.transitions)
        .execute(tx.conn())
        .await?;
        if timeout_at.is_some() {
            self.run.write_wake(seq, now, timeout_at).await?;
        }
        self.run.push(RunState::Waiting, now, true).await?;
        Ok(TurnResult::Done)
    }

    async fn commit(self, answer: TurnResult) -> Result<TurnResult, WorkflowError> {
        self.run.tx.commit().await?;
        Ok(answer)
    }

    /// Records what a handler came to. A failed attempt leaves nothing behind but its record: the
    /// transaction the handler wrote in (and in which its signal was taken) is rolled back first.
    /// An attempt whose SQL PostgreSQL refused has failed too, when the handler ignored the error
    /// or the commit found it.
    async fn settle(
        mut self,
        sd: &StateDef,
        result: Result<ErasedTransition, StateError>,
        applied: Applied<'_>,
    ) -> Result<TurnResult, WorkflowError> {
        let written = match result {
            Ok(transition) => self.apply(sd, transition, applied).await,
            Err(e) => {
                let (tx, entry) = self.into_entry();
                roll_back(tx).await;
                return entry.fail(sd, &e, applied).await;
            }
        };
        let (tx, entry) = self.into_entry();
        let refused = match written {
            Ok(answer) => match tx.commit().await {
                Ok(()) => return Ok(answer),
                Err(e) if refused_by_postgres(&e) => e,
                Err(e) => return Err(e.into()),
            },
            Err(WorkflowError::Database(e)) if refused_by_postgres(&e) => {
                roll_back(tx).await;
                e
            }
            Err(e) => return Err(e),
        };
        tracing::warn!(
            run = %entry.run_id,
            workflow = %entry.def.name,
            state = %sd.name,
            code = refused.as_database_error().and_then(|e| e.code()).as_deref(),
            "PostgreSQL refused a workflow state's work; the attempt failed"
        );
        let e = StateError::transient("PostgreSQL refused the state's work");
        entry.fail(sd, &e, applied).await
    }

    /// Records a failed attempt in this transaction and commits.
    async fn record_failure(
        mut self,
        sd: &StateDef,
        err: &StateError,
        applied: Applied<'_>,
    ) -> Result<TurnResult, WorkflowError> {
        self.fail_attempt(sd, err, applied).await?;
        self.commit(TurnResult::Done).await
    }

    /// Lets go of the transaction, keeping what is needed to record this attempt in another one.
    fn into_entry(self) -> (Tx, Entry<'e>) {
        let RunTx {
            engine,
            tx,
            cx,
            rec,
        } = self.run;
        let entry = Entry {
            engine,
            cx,
            run_id: rec.id,
            client_id: rec.client_id,
            state: self.entered,
            transitions: self.entered_at,
            def: self.def,
            began: self.began,
        };
        (tx, entry)
    }

    /// The stage of `target`, or the run's own when `target` has none.
    fn stage_of(&self, target: &str) -> String {
        self.def
            .states
            .get(target)
            .map(|s| s.options.stage.as_str())
            .filter(|stage| !stage.is_empty())
            .unwrap_or(&self.run.rec.stage)
            .to_owned()
    }

    /// Writes a handler's transition: attributes, events, ledger row, run row, job and push.
    async fn apply(
        &mut self,
        sd: &StateDef,
        transition: ErasedTransition,
        applied: Applied<'_>,
    ) -> Result<TurnResult, WorkflowError> {
        let at = applied.finished_at;
        let RunTx {
            engine,
            tx,
            cx,
            rec,
        } = &mut self.run;
        for (k, v) in &transition.attrs {
            upsert_attribute(tx.conn(), &rec.id, k, &rec.client_id, v, at).await?;
        }
        if !transition.events.is_empty() {
            let events: Vec<&dyn ErasedEvent> =
                transition.events.iter().map(AsRef::as_ref).collect();
            engine
                .outbox
                .write_events(tx, cx, &events)
                .await
                .map_err(|e| WorkflowError::DispatchJob(e.to_string()))?;
        }
        match transition.kind {
            ErasedTransitionKind::Goto { next, data } => {
                if !sd.allows_target(&next, applied.timed_out, false) {
                    let message = format!("Undeclared transition to \"{next}\".");
                    return self
                        .run
                        .fail_run(CODE_UNDECLARED_TRANSITION, &message, at)
                        .await;
                }
                self.go_to(sd, next, &data, applied).await
            }
            ErasedTransitionKind::Sleep { delay, next, data } => {
                let wake_at = at.checked_add(delay).unwrap_or(at);
                self.sleep(sd, next, &data, wake_at, applied).await
            }
            ErasedTransitionKind::SleepUntil {
                wake_at,
                next,
                data,
            } => self.sleep(sd, next, &data, wake_at, applied).await,
            ErasedTransitionKind::Complete { output, data } => {
                if !sd.options.terminal {
                    let message = format!(
                        "State \"{}\" completed without declaring terminal().",
                        sd.name
                    );
                    return self
                        .run
                        .fail_run(CODE_INVALID_TRANSITION, &message, at)
                        .await;
                }
                self.set_data(data.as_ref())?;
                let output = json_text(&output)?;
                self.record_outcome(sd, "COMPLETED", None, None, applied)
                    .await?;
                let ending = Ending {
                    output: Some(&output),
                    ..Ending::of(RunState::Completed, None)
                };
                self.run.finish(ending, at).await?;
                Ok(TurnResult::Done)
            }
            ErasedTransitionKind::Fail {
                code,
                message,
                data,
            } => {
                self.set_data(data.as_ref())?;
                let error = Some((code.as_str(), message.as_str()));
                self.record_outcome(sd, "FAILED", None, error, applied)
                    .await?;
                let ending = Ending {
                    error_step: Some(&sd.name),
                    ..Ending::of(RunState::Failed, error)
                };
                self.run.finish(ending, at).await?;
                Ok(TurnResult::Done)
            }
        }
    }

    fn set_data(&mut self, data: Option<&Value>) -> Result<(), WorkflowError> {
        if let Some(data) = data {
            self.run.rec.data_json = Some(json_text(data)?);
        }
        Ok(())
    }

    /// The ledger row of a transition a handler (or a wait's timer) decided.
    async fn record_outcome(
        &mut self,
        sd: &StateDef,
        outcome: &str,
        next: Option<&str>,
        error: Option<(&str, &str)>,
        applied: Applied<'_>,
    ) -> Result<(), WorkflowError> {
        let attempts = self.run.rec.state_attempts + 1;
        self.run
            .record(LedgerRow {
                next_state: next,
                signal_token: applied.signal_token,
                attempts,
                error_code: error.map(|e| e.0),
                error_message: error.map(|e| e.1),
                actor_id: applied.resumed_by,
                ..LedgerRow::new(
                    &sd.name,
                    sd.kind.as_str(),
                    outcome,
                    applied.started_at,
                    applied.finished_at,
                )
            })
            .await
    }

    async fn go_to(
        &mut self,
        sd: &StateDef,
        next: String,
        data: &Value,
        applied: Applied<'_>,
    ) -> Result<TurnResult, WorkflowError> {
        let at = applied.finished_at;
        // Within its budget a delivery goes on to the next state itself; past it, the next
        // state is handed to a new delivery (a new `dispatch_seq` and wake job).
        let budget = self.run.engine.config.delivery_budget;
        let hand_over = budget <= SignedDuration::ZERO || at.duration_since(self.began) >= budget;
        let next_seq = self.run.rec.dispatch_seq + i64::from(hand_over);
        let outcome = if applied.timed_out {
            "TIMED_OUT"
        } else if applied.signal_token.is_some() {
            "RESUMED"
        } else {
            "GOTO"
        };
        self.record_outcome(sd, outcome, Some(&next), None, applied)
            .await?;
        self.move_to(RunState::Running, next, data, next_seq, None, at)
            .await?;
        if hand_over {
            self.run.write_wake(next_seq, at, None).await?;
        }
        self.run.push(RunState::Running, at, false).await?;
        Ok(if hand_over {
            TurnResult::Done
        } else {
            TurnResult::Continue { next_seq }
        })
    }

    async fn sleep(
        &mut self,
        sd: &StateDef,
        next: String,
        data: &Value,
        wake_at: Timestamp,
        applied: Applied<'_>,
    ) -> Result<TurnResult, WorkflowError> {
        let at = applied.finished_at;
        if !sd.allows_target(&next, false, false) {
            let message = format!("Undeclared sleep target \"{next}\".");
            return self
                .run
                .fail_run(CODE_UNDECLARED_TRANSITION, &message, at)
                .await;
        }
        let next_seq = self.run.rec.dispatch_seq + 1;
        self.record_outcome(sd, "SLEEP", Some(&next), None, applied)
            .await?;
        self.move_to(RunState::Sleeping, next, data, next_seq, Some(wake_at), at)
            .await?;
        self.run.write_wake(next_seq, at, Some(wake_at)).await?;
        self.run.push(RunState::Sleeping, at, true).await?;
        Ok(TurnResult::Done)
    }

    /// Moves the run's row, and the record, to the entry into `next`.
    async fn move_to(
        &mut self,
        state: RunState,
        next: String,
        data: &Value,
        seq: i64,
        wake_at: Option<Timestamp>,
        now: Timestamp,
    ) -> Result<(), WorkflowError> {
        self.run.rec.stage = self.stage_of(&next);
        self.run.rec.current_state = next;
        let RunTx { tx, rec, .. } = &mut self.run;
        sqlx::query(
            "UPDATE fw_workflow_runs SET state = $1, current_state = $2, stage = NULLIF($3, ''), \
             data = $4::jsonb, dispatch_seq = $5, transitions = $6, state_attempts = 0, \
             wake_at = $7, error_code = NULL, error_message = NULL, \
             started_at = COALESCE(started_at, $8), updated_at = $8 \
             WHERE id = $9 AND client_id = $10",
        )
        .bind(state.as_str())
        .bind(&rec.current_state)
        .bind(&rec.stage)
        .bind(json_text(data)?)
        .bind(i32::try_from(seq).unwrap_or(i32::MAX))
        .bind(rec.transitions)
        .bind(wake_at.map(PgTimestamptz))
        .bind(PgTimestamptz(now))
        .bind(&rec.id)
        .bind(&rec.client_id)
        .execute(tx.conn())
        .await?;
        Ok(())
    }

    /// Records a failed attempt: another one later, the compensation state, or the run's end.
    async fn fail_attempt(
        &mut self,
        sd: &StateDef,
        err: &StateError,
        applied: Applied<'_>,
    ) -> Result<(), WorkflowError> {
        // The text of an error is the state's own and may carry customer data: the record keeps
        // only the code and fixed texts.
        let (is_fatal, retry_after, code) = match err {
            StateError::Fatal { code, .. } => (true, None, code.as_str()),
            StateError::RetryAfter { delay, .. } => (false, Some(*delay), CODE_STEP_FAILED),
            StateError::Transient(_) => (false, None, CODE_STEP_FAILED),
        };
        let at = applied.finished_at;
        let attempts = self.run.rec.state_attempts + 1;
        let next_seq = self.run.rec.dispatch_seq + 1;
        let row = |outcome| LedgerRow {
            attempts,
            error_code: Some(code),
            ..LedgerRow::new(&sd.name, sd.kind.as_str(), outcome, applied.started_at, at)
        };

        if !is_fatal && attempts < i32::try_from(sd.options.max_attempts).unwrap_or(1) {
            let delay = retry_after.unwrap_or_else(|| sd.options.backoff_for(attempts));
            let wake_at = at.checked_add(delay).unwrap_or(at);
            self.run.record(row("RETRY")).await?;
            let RunTx { tx, rec, .. } = &mut self.run;
            sqlx::query(
                "UPDATE fw_workflow_runs SET state = 'RETRYING', state_attempts = $1, transitions = $2, \
                 wake_at = $3, dispatch_seq = $4, updated_at = $5 WHERE id = $6 AND client_id = $7",
            )
            .bind(attempts)
            .bind(rec.transitions)
            .bind(PgTimestamptz(wake_at))
            .bind(i32::try_from(next_seq).unwrap_or(i32::MAX))
            .bind(PgTimestamptz(at))
            .bind(&rec.id)
            .bind(&rec.client_id)
            .execute(tx.conn())
            .await?;
            self.run.write_wake(next_seq, at, Some(wake_at)).await?;
            return self.run.push(RunState::Retrying, at, true).await;
        }

        if let Some(target) = &sd.options.error_target {
            self.run
                .record(LedgerRow {
                    next_state: Some(target),
                    error_message: Some(MESSAGE_COMPENSATION),
                    ..row("FAILED")
                })
                .await?;
            self.run.rec.stage = self.stage_of(target);
            self.run.rec.current_state.clone_from(target);
            let RunTx { tx, rec, .. } = &mut self.run;
            sqlx::query(
                "UPDATE fw_workflow_runs SET state = 'RUNNING', current_state = $1, stage = NULLIF($2, ''), \
                 state_attempts = 0, transitions = $3, wake_at = NULL, dispatch_seq = $4, \
                 error_code = $5, error_message = $6, error_step = $10, updated_at = $7 \
                 WHERE id = $8 AND client_id = $9",
            )
            .bind(target)
            .bind(&rec.stage)
            .bind(rec.transitions)
            .bind(i32::try_from(next_seq).unwrap_or(i32::MAX))
            .bind(code)
            .bind(MESSAGE_PERMANENT)
            .bind(PgTimestamptz(at))
            .bind(&rec.id)
            .bind(&rec.client_id)
            .bind(&sd.name)
            .execute(tx.conn())
            .await?;
            self.run.write_wake(next_seq, at, None).await?;
            return self.run.push(RunState::Running, at, true).await;
        }

        let message = if is_fatal {
            MESSAGE_PERMANENT
        } else {
            MESSAGE_EXHAUSTED
        };
        self.run
            .record(LedgerRow {
                error_message: Some(message),
                ..row("FAILED")
            })
            .await?;
        self.run.rec.state_attempts = attempts;
        let ending = Ending {
            error_step: Some(&sd.name),
            ..Ending::of(RunState::Failed, Some((code, message)))
        };
        self.run.finish(ending, at).await
    }
}

/// An attempt whose transaction is over: where the run stood when it started.
struct Entry<'e> {
    engine: &'e WorkflowsInner,
    cx: Context,
    run_id: String,
    client_id: String,
    state: String,
    transitions: i32,
    def: Arc<WorkflowDef>,
    began: Timestamp,
}

impl<'e> Entry<'e> {
    /// Opens a transaction to record the attempt's outcome in, or `None` when the run has moved
    /// on: another delivery of the same state has decided it, and this outcome is late.
    async fn reopen(self) -> Result<Option<Turn<'e>>, WorkflowError> {
        let opened = RunTx::open(
            self.engine,
            &self.cx,
            &self.run_id,
            &self.client_id,
            Lock::Wait,
        )
        .await?;
        let run = match opened {
            Opened::Active(run) => *run,
            Opened::Busy | Opened::Over => return Ok(None),
        };
        if run.rec.current_state != self.state || run.rec.transitions != self.transitions {
            run.tx.rollback().await?;
            return Ok(None);
        }
        Ok(Some(Turn {
            run,
            def: self.def,
            began: self.began,
            entered: self.state,
            entered_at: self.transitions,
        }))
    }

    /// Records the attempt as failed.
    async fn fail(
        self,
        sd: &StateDef,
        err: &StateError,
        applied: Applied<'_>,
    ) -> Result<TurnResult, WorkflowError> {
        match self.reopen().await? {
            Some(turn) => turn.record_failure(sd, err, applied).await,
            None => Ok(TurnResult::Unchanged),
        }
    }
}

/// Awaits application code; a panic in it is a failed attempt. (The process's panic hook has
/// reported where it happened.)
async fn contained<T>(work: impl Future<Output = Result<T, StateError>>) -> Result<T, StateError> {
    AssertUnwindSafe(work)
        .catch_unwind()
        .await
        .unwrap_or_else(|_| Err(StateError::transient("the handler panicked")))
}

/// Rolls back. A connection that cannot be rolled back is broken: it is closed with the
/// transaction, and PostgreSQL then ends the transaction itself.
async fn roll_back(tx: Tx) {
    if let Err(error) = tx.rollback().await {
        tracing::warn!(%error, "a failed workflow attempt could not be rolled back");
    }
}

/// Whether PostgreSQL refused what the state asked for: the transaction was already aborted by an
/// error the handler ignored (`25P02`), a value is not acceptable (class 22) or a constraint is
/// violated (class 23). Anything else is the engine's or the server's trouble, and the delivery is
/// tried again.
fn refused_by_postgres(e: &sqlx::Error) -> bool {
    e.as_database_error()
        .and_then(|e| e.code())
        .is_some_and(|code| code == "25P02" || code.starts_with("22") || code.starts_with("23"))
}

fn json_text(value: &Value) -> Result<String, WorkflowError> {
    serde_json::to_string(value).map_err(|e| WorkflowError::Payload(e.to_string()))
}

/// Timing and cause of one executed state, handed to the code that records its outcome.
#[derive(Clone, Copy)]
struct Applied<'a> {
    started_at: Timestamp,
    finished_at: Timestamp,
    /// The move is the timeout of a wait (its ledger outcome is `TIMED_OUT`).
    timed_out: bool,
    /// The signal that woke a wait, and who sent it.
    signal_token: Option<&'a str>,
    resumed_by: Option<&'a str>,
}

impl<'a> Applied<'a> {
    const fn new(started_at: Timestamp, finished_at: Timestamp) -> Self {
        Self {
            started_at,
            finished_at,
            timed_out: false,
            signal_token: None,
            resumed_by: None,
        }
    }

    const fn timeout(mut self) -> Self {
        self.timed_out = true;
        self
    }

    const fn signal(mut self, token: &'a str, resumed_by: Option<&'a str>) -> Self {
        self.signal_token = Some(token);
        self.resumed_by = resumed_by;
        self
    }
}

/// How a run ends, beside what its record holds.
struct Ending<'a> {
    state: RunState,
    output: Option<&'a str>,
    /// Code and message.
    error: Option<(&'a str, &'a str)>,
    /// The state whose own execution failed, if one did.
    error_step: Option<&'a str>,
}

impl<'a> Ending<'a> {
    const fn of(state: RunState, error: Option<(&'a str, &'a str)>) -> Self {
        Self {
            state,
            output: None,
            error,
            error_step: None,
        }
    }
}

/// The endings the engine decides itself and records with a `SYSTEM` ledger row.
#[derive(Clone, Copy)]
enum SystemEnding {
    Cancelled,
    Deadline,
    MaxTransitions,
}

fn context_for_run(base: &Context, client_id: &str, correlation_id: &str) -> Context {
    let client = ClientId::new(client_id).unwrap_or_else(|_| base.client().clone());
    let mut cx = Context::new(client);
    if let Ok(corr) = CorrelationId::new(correlation_id) {
        cx = cx.with_correlation(corr);
    }
    if let Some(p) = base.principal() {
        // Keep the principal's kind: a state that runs a use case only a service may run (a
        // payout recorded by the workflow itself) must still be seen as the service.
        cx = match base.principal_kind() {
            Some(kind) => cx.with_principal_of_kind(p.clone(), kind),
            None => cx.with_principal(p.clone()),
        };
    }
    if let Some(e) = base.execution() {
        cx = cx.with_execution(e.clone());
    }
    cx
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]
    use super::*;
    use seroni_core::{PrincipalId, PrincipalKind};

    // A state's context keeps the principal's kind, so a use case only the service may run
    // (the workflow recording a payout) sees the service.
    #[test]
    fn a_states_context_keeps_the_principals_kind() {
        let base = Context::service(
            ClientId::new("acme").unwrap(),
            PrincipalId::new("svc_expenses").unwrap(),
        );
        let cx = context_for_run(&base, "acme", "");
        assert_eq!(cx.principal_kind(), Some(PrincipalKind::Service));
        assert_eq!(
            cx.principal().map(ToString::to_string).as_deref(),
            Some("svc_expenses")
        );
    }
}
