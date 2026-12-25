//! Transactional client lifecycle use cases with optimistic locking, audit rows, outbox events,
//! and atomic `seroni-longrun` starts (`docs/contracts/tenant-lifecycle.md` §§4.2, 6, 9, 10).

use std::time::Duration;

use jiff::{SignedDuration, Timestamp};
use seroni_core::{BoxFuture, ClientId, Context, Permission, ServiceError};
use seroni_db::Tx;
use seroni_usecase::{AuditEntry, DispatchJob, ErrorCode, ModuleStep, Sink, UseCaseError};
use tokio::time::sleep;

use crate::hooks::{HookCount, HookPoint};
use crate::module::ClientRegistry;
use crate::runs::{ExportParams, KEY_ERASURE_WAIT, TransitionParams, export_kind, transition_kind};
use crate::source::{PLATFORM_GONE, PlatformState};
use crate::state::{
    Client, ClientState, FAILURE_CLAIM_REFUSED, FAILURE_DATE_TOO_NEAR, FAILURE_EXPORT_NOT_DONE,
    FAILURE_IDENTIFIER_REUSED, LifecycleEvent, TRANSITION_ONBOARD, TRANSITION_PURGE,
    TRANSITION_RESUME, TRANSITION_SUSPEND, decide, emit_event,
};
use crate::store::{
    PurgeRecord, append_proof, insert_row, is_unique_violation, read_row, update_row,
};

/// An after-commit function of a module step, run by the commit of the transaction it was queued on.
type AfterCommit = Box<dyn FnOnce() -> BoxFuture<'static, ()> + Send>;

const RETRY_ATTEMPTS: usize = 3;
const RETRY_BACKOFF: Duration = Duration::from_millis(20);
const PROOF_ID_PREFIX: &str = "cpg";

pub(crate) struct CommittedChange {
    pub(crate) event: Option<LifecycleEvent>,
    pub(crate) no_change_reason: Option<String>,
}

impl CommittedChange {
    pub(crate) fn changed(&self) -> bool {
        self.event.is_some()
    }

    pub(crate) fn event(&self) -> Option<&LifecycleEvent> {
        self.event.as_ref()
    }

    pub(crate) fn no_change_reason(&self) -> Option<&str> {
        self.no_change_reason.as_deref()
    }

    fn no_change(reason: impl Into<String>) -> Self {
        Self {
            event: None,
            no_change_reason: Some(reason.into()),
        }
    }
}

pub(crate) struct WriteAction {
    pub(crate) insert: bool,
    pub(crate) expected_version: i64,
    pub(crate) client: Client,
    pub(crate) events: Vec<LifecycleEvent>,
    pub(crate) proof: Option<PurgeRecord>,
    pub(crate) steps: Vec<ModuleStep<'static>>,
    pub(crate) jobs: Vec<DispatchJob>,
}

pub(crate) enum TransitionAction {
    NoChange(String),
    Write(Box<WriteAction>),
}

impl TransitionAction {
    fn write(action: WriteAction) -> Self {
        Self::Write(Box::new(action))
    }
}

pub(crate) struct ApplyCommand<'a> {
    pub(crate) client: &'a ClientId,
    pub(crate) answer: &'a PlatformState,
    pub(crate) found: bool,
    pub(crate) adopt: bool,
    pub(crate) is_static: bool,
}

pub(crate) struct FinishCommand {
    pub(crate) client: ClientId,
    pub(crate) run_id: Option<String>,
    pub(crate) transition: String,
    pub(crate) is_static: bool,
    pub(crate) key_destroyed_at: Option<Timestamp>,
    pub(crate) hooks: Vec<HookCount>,
}

fn take_platform(c: &mut Client, answer: &PlatformState, found: bool, now: Timestamp) {
    c.platform_checked_at = now;
    if !found {
        c.platform_status = PLATFORM_GONE.to_owned();
        c.platform_entitled = false;
        return;
    }
    c.platform_id.clone_from(&answer.platform_id);
    c.platform_status.clone_from(&answer.status);
    c.platform_entitled = answer.enabled;
    c.platform_revision = answer.revision;
    c.forget_gone();
}

fn hook_point_of(transition: &str) -> Option<HookPoint> {
    match transition {
        TRANSITION_ONBOARD => Some(HookPoint::OnOnboard),
        TRANSITION_SUSPEND => Some(HookPoint::OnSuspend),
        TRANSITION_RESUME => Some(HookPoint::OnResume),
        TRANSITION_PURGE => Some(HookPoint::OnPurge),
        _ => None,
    }
}

fn later(a: Timestamp, b: Timestamp) -> Timestamp {
    if b > a { b } else { a }
}

fn is_offboarding_failure(code: Option<&str>) -> bool {
    matches!(
        code,
        Some(FAILURE_DATE_TOO_NEAR | FAILURE_EXPORT_NOT_DONE | FAILURE_CLAIM_REFUSED)
    )
}

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
struct InternalErr(String);

fn internal_uc(msg: impl Into<String>) -> UseCaseError {
    let msg = msg.into();
    tracing::error!(error = %msg, "clientlifecycle internal use-case error");
    UseCaseError::failure(InternalErr(msg))
}

fn busy_error() -> UseCaseError {
    UseCaseError::conflict(
        ErrorCode::of("TRANSITION_IN_PROGRESS"),
        "A transition of the client is under way.",
    )
}

pub(crate) fn is_busy_error(err: &UseCaseError) -> bool {
    err.code() == "TRANSITION_IN_PROGRESS"
}

pub(crate) fn is_unique_uc_error(err: &UseCaseError) -> bool {
    err.code() == "UNIQUE_VIOLATION"
}

fn stale_uc_error() -> UseCaseError {
    UseCaseError::conflict(
        ErrorCode::of("STALE_AGGREGATE"),
        "The record was changed by someone else; reload it and try again.",
    )
}

impl ClientRegistry {
    pub(crate) fn manage_permission_parsed(&self) -> Result<Permission, UseCaseError> {
        let app = self.inner.application_code();
        Permission::new(format!("{app}:admin:clients:manage"))
            .map_err(|e| internal_uc(e.to_string()))
    }

    pub(crate) fn authorize_operator(&self, cx: &Context) -> Result<(), UseCaseError> {
        if !cx.is_platform_operator() {
            return Err(UseCaseError::authorization(
                ErrorCode::of("OPERATORS_ONLY"),
                "This is for platform operators only.",
            ));
        }
        let perm = self.manage_permission_parsed()?;
        if !cx.has_permission(&perm) {
            return Err(UseCaseError::authorization(
                ErrorCode::of("PERMISSION_REQUIRED"),
                format!("The permission {perm} is required."),
            ));
        }
        Ok(())
    }

    pub(crate) fn authorize_export(&self, cx: &Context) -> Result<(), UseCaseError> {
        if cx.is_platform_operator() {
            let perm = self.manage_permission_parsed()?;
            if !cx.has_permission(&perm) {
                return Err(UseCaseError::authorization(
                    ErrorCode::of("PERMISSION_REQUIRED"),
                    format!("The permission {perm} is required."),
                ));
            }
            return Ok(());
        }
        let Some(ref perm) = self.inner.export_perm else {
            return Err(UseCaseError::authorization(
                ErrorCode::of("OPERATORS_ONLY"),
                "Only an operator starts an export.",
            ));
        };
        if !cx.has_permission(perm) {
            return Err(UseCaseError::authorization(
                ErrorCode::of("PERMISSION_REQUIRED"),
                format!("The permission {perm} is required."),
            ));
        }
        Ok(())
    }

    /// Whether an operator has to confirm the date of an offboarding first. The date itself decides
    /// as well: the row has room for one failure, and that of another run may have taken the place
    /// of `DATE_TOO_NEAR`, or cleared it.
    pub(crate) fn waits_for_confirmation(&self, c: &Client) -> bool {
        if c.date_confirmed_by.is_some() {
            return false;
        }
        c.failure_code.as_deref() == Some(FAILURE_DATE_TOO_NEAR)
            || c.offboarding_announced_at
                .zip(c.offboard_date)
                .is_some_and(|(announced, date)| self.purge_at_of(announced, date).1)
    }

    pub(crate) fn purge_at_of(
        &self,
        announced: Timestamp,
        offboard_date: Timestamp,
    ) -> (Timestamp, bool) {
        let lead_dur = SignedDuration::try_from(self.inner.purge_lead).unwrap_or_default();
        let wait_dur = SignedDuration::try_from(self.inner.min_wait).unwrap_or_default();
        let lead = offboard_date.checked_sub(lead_dur).unwrap_or(offboard_date);
        let floor = announced.checked_add(wait_dur).unwrap_or(announced);
        if lead < floor {
            (floor, true)
        } else {
            (lead, false)
        }
    }

    fn start_transition(
        &self,
        cx: &Context,
        c: &mut Client,
        transition: &str,
        offboarding_id: Option<String>,
        steps: &mut Vec<ModuleStep<'static>>,
    ) -> Result<(), UseCaseError> {
        if transition != TRANSITION_PURGE {
            let has = hook_point_of(transition).is_some_and(|p| self.inner.has_hooks(p));
            if !has {
                // A suspension or return that waited is overtaken all the same.
                if matches!(
                    c.pending_transition.as_deref(),
                    Some(TRANSITION_SUSPEND | TRANSITION_RESUME)
                ) {
                    c.pending_transition = None;
                }
                return Ok(());
            }
        }
        if c.run_id.is_some() {
            c.pending_transition = Some(transition.to_owned());
            return Ok(());
        }
        let params = TransitionParams {
            transition: transition.to_owned(),
            offboarding_id,
        };
        let started = self
            .inner
            .runs
            .start(cx, &transition_kind(), &params)
            .map_err(UseCaseError::from)?;
        c.run_id = Some(started.id().to_owned());
        c.run_transition = Some(transition.to_owned());
        c.pending_transition = None;
        steps.push(started.step());
        Ok(())
    }

    fn start_export_run(
        &self,
        cx: &Context,
        c: &mut Client,
        offboarding_id: Option<String>,
        now: Timestamp,
        steps: &mut Vec<ModuleStep<'static>>,
    ) -> Result<(), UseCaseError> {
        if !self.inner.has_hooks(HookPoint::OnExport) {
            if offboarding_id.is_some() {
                c.exported_at = Some(now);
                c.export_run_id = None;
            }
            return Ok(());
        }
        let params = ExportParams { offboarding_id };
        let started = self
            .inner
            .runs
            .start(cx, &export_kind(), &params)
            .map_err(UseCaseError::from)?;
        c.latest_export_run_id = Some(started.id().to_owned());
        steps.push(started.step());
        Ok(())
    }

    fn build_proof(&self, c: &Client, cmd: &FinishCommand, now: Timestamp) -> PurgeRecord {
        let retention = SignedDuration::try_from(self.inner.backup_retention).unwrap_or_default();
        let mut no_copy = now.checked_add(retention).unwrap_or(now);
        if let Some(key_at) = c.key_destroyed_at {
            let key_wait = SignedDuration::try_from(KEY_ERASURE_WAIT).unwrap_or_default();
            let key_clear = key_at.checked_add(key_wait).unwrap_or(key_at);
            no_copy = later(no_copy, key_clear);
        }
        let forced_by = c
            .purge_forced_by
            .clone()
            .or_else(|| c.date_confirmed_by.clone());
        let id = format!("{PROOF_ID_PREFIX}_{}", self.inner.ids.generate());
        PurgeRecord {
            id,
            client: c.code.as_str().to_owned(),
            platform_id: c.platform_id.clone(),
            offboarding_id: c.offboarding_id.clone().unwrap_or_default(),
            announced_at: c.offboarding_announced_at.unwrap_or(now),
            offboard_date: c.offboard_date.unwrap_or(now),
            export_run_id: c.export_run_id.clone(),
            exported_at: c.exported_at,
            purge_run_id: cmd.run_id.clone().unwrap_or_default(),
            purge_started_at: c.purge_started_at.unwrap_or(now),
            key_destroyed_at: c.key_destroyed_at,
            purged_at: now,
            no_copy_after: no_copy,
            hooks: cmd.hooks.clone(),
            forced_by,
            reported_at: None,
        }
    }

    /// Executes a use case in its own transaction with optimistic-lock retry.
    async fn run_uc<F>(
        &self,
        operation: &'static str,
        cx: &Context,
        client: &ClientId,
        mut plan_fn: F,
    ) -> Result<CommittedChange, UseCaseError>
    where
        F: FnMut(Option<(Client, i64)>) -> Result<TransitionAction, UseCaseError>,
    {
        if client != cx.client() {
            return Err(UseCaseError::validation(
                ErrorCode::of("CLIENT_MISMATCH"),
                "A client's row is changed for its own client only.",
            ));
        }

        for attempt in 0..RETRY_ATTEMPTS {
            let loaded = read_row(self.inner.db.pool(), client)
                .await
                .map_err(internal_uc)?;
            let action = plan_fn(loaded)?;
            match action {
                TransitionAction::NoChange(reason) => {
                    return Ok(CommittedChange::no_change(reason));
                }
                TransitionAction::Write(w) => {
                    let WriteAction {
                        insert,
                        expected_version,
                        client: row,
                        events,
                        proof,
                        steps,
                        jobs,
                    } = *w;
                    let mut tx = self
                        .inner
                        .db
                        .begin_read_committed()
                        .await
                        .map_err(|e| internal_uc(format!("begin tx: {e}")))?;
                    let res = self
                        .commit_action(
                            &mut tx,
                            operation,
                            cx,
                            insert,
                            expected_version,
                            &row,
                            &events,
                            proof.as_ref(),
                            steps,
                            &jobs,
                        )
                        .await;
                    match res {
                        Ok(Some(after_commits)) => {
                            // The commit runs them, once it has succeeded.
                            for cb in after_commits {
                                tx.queue_after_commit(operation, cb);
                            }
                            tx.commit()
                                .await
                                .map_err(|e| internal_uc(format!("commit tx: {e}")))?;
                            return Ok(CommittedChange {
                                event: events.into_iter().next(),
                                no_change_reason: None,
                            });
                        }
                        Ok(None) => {
                            drop(tx.rollback().await);
                            if attempt + 1 >= RETRY_ATTEMPTS {
                                return Err(stale_uc_error());
                            }
                            sleep(RETRY_BACKOFF).await;
                        }
                        Err(err) => {
                            drop(tx.rollback().await);
                            return Err(err);
                        }
                    }
                }
            }
        }
        Err(stale_uc_error())
    }

    /// Executes a use case inside a caller-owned transaction under a savepoint (for `seroni-longrun` steps).
    async fn run_uc_joined<F>(
        &self,
        operation: &'static str,
        cx: &Context,
        client: &ClientId,
        tx: &mut Tx,
        mut plan_fn: F,
    ) -> Result<CommittedChange, UseCaseError>
    where
        F: FnMut(Option<(Client, i64)>) -> Result<TransitionAction, UseCaseError>,
    {
        if client != cx.client() {
            return Err(UseCaseError::validation(
                ErrorCode::of("CLIENT_MISMATCH"),
                "A client's row is changed for its own client only.",
            ));
        }

        let loaded = read_row(tx.conn(), client).await.map_err(internal_uc)?;
        let action = plan_fn(loaded)?;
        match action {
            TransitionAction::NoChange(reason) => Ok(CommittedChange::no_change(reason)),
            TransitionAction::Write(w) => {
                let WriteAction {
                    insert,
                    expected_version,
                    client: row,
                    events,
                    proof,
                    steps,
                    jobs,
                } = *w;
                let sp = format!("fw_cl_{}", self.inner.next_savepoint());
                tx.savepoint(&sp)
                    .await
                    .map_err(|e| internal_uc(format!("savepoint: {e}")))?;
                let res = self
                    .commit_action(
                        tx,
                        operation,
                        cx,
                        insert,
                        expected_version,
                        &row,
                        &events,
                        proof.as_ref(),
                        steps,
                        &jobs,
                    )
                    .await;
                match res {
                    Ok(Some(after_commits)) => {
                        tx.release_savepoint(&sp)
                            .await
                            .map_err(|e| internal_uc(format!("release savepoint: {e}")))?;
                        // They wait for the caller's commit: its `Tx::commit` runs them, and its
                        // rollback drops them.
                        for cb in after_commits {
                            tx.queue_after_commit(operation, cb);
                        }
                        Ok(CommittedChange {
                            event: events.into_iter().next(),
                            no_change_reason: None,
                        })
                    }
                    Ok(None) => {
                        drop(tx.rollback_to_savepoint(&sp).await);
                        Err(stale_uc_error())
                    }
                    Err(err) => {
                        drop(tx.rollback_to_savepoint(&sp).await);
                        Err(err)
                    }
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn commit_action(
        &self,
        tx: &mut Tx,
        operation: &'static str,
        cx: &Context,
        insert: bool,
        expected_version: i64,
        row: &Client,
        events: &[LifecycleEvent],
        proof: Option<&PurgeRecord>,
        steps: Vec<ModuleStep<'static>>,
        jobs: &[DispatchJob],
    ) -> Result<Option<Vec<AfterCommit>>, UseCaseError> {
        if insert {
            if let Err(err) = insert_row(tx.conn(), row).await {
                if is_unique_violation(&err) {
                    return Err(UseCaseError::conflict(
                        ErrorCode::of("UNIQUE_VIOLATION"),
                        "A client row with this code already exists.",
                    ));
                }
                return Err(internal_uc(format!("insert fw_clients: {err}")));
            }
        } else {
            let updated = update_row(tx.conn(), row, expected_version)
                .await
                .map_err(|e| internal_uc(format!("update fw_clients: {e}")))?;
            if !updated {
                return Ok(None);
            }
        }

        if let Some(p) = proof {
            append_proof(tx.conn(), p).await.map_err(internal_uc)?;
        }

        let mut after_commits: Vec<AfterCommit> = Vec::new();
        for step in steps {
            self.apply_module_step(tx, cx, step, &mut after_commits)
                .await?;
        }

        let app = self.inner.application_code();
        let now = self.inner.clock.now();
        for ev in events {
            emit_event(tx, &self.inner.ids, &app, cx, ev, now)
                .await
                .map_err(internal_uc)?;
        }

        if !jobs.is_empty() {
            self.inner
                .outbox
                .write_dispatch_jobs(tx, cx, jobs)
                .await
                .map_err(|e| internal_uc(format!("write dispatch jobs: {e}")))?;
        }

        let audit = AuditEntry {
            entity_type: "Client".to_owned(),
            entity_id: row.code.as_str().to_owned(),
            operation: operation.to_owned(),
            data: None,
            principal_id: cx.principal().map(|p| p.as_str().to_owned()),
            performed_at: now,
            source: format!("{app}:lifecycle"),
            correlation_id: cx.correlation().as_str().to_owned(),
            application_code: cx.application().map(|a| a.as_str().to_owned()),
            client: cx.client().clone(),
        };
        self.inner
            .outbox
            .write_audit(tx, &audit)
            .await
            .map_err(|e| internal_uc(format!("write audit: {e}")))?;

        Ok(Some(after_commits))
    }

    fn apply_module_step<'a>(
        &'a self,
        tx: &'a mut Tx,
        cx: &'a Context,
        step: ModuleStep<'static>,
        after_commits: &'a mut Vec<AfterCommit>,
    ) -> seroni_core::BoxFuture<'a, Result<(), UseCaseError>> {
        Box::pin(async move {
            match step {
                ModuleStep::Item { item, on_written } => {
                    self.inner
                        .outbox
                        .write_item(tx, cx, &item)
                        .await
                        .map_err(|e| internal_uc(format!("write outbox item: {e}")))?;
                    if let Some(cb) = on_written {
                        cb();
                    }
                }
                ModuleStep::Statement { client, write, .. } => {
                    if client != *cx.client() {
                        return Err(internal_uc("cross-client module step write"));
                    }
                    write(tx).await?;
                }
                ModuleStep::AfterCommit(cb) => after_commits.push(cb),
                ModuleStep::Group(group) => {
                    for inner in group {
                        self.apply_module_step(tx, cx, inner, after_commits).await?;
                    }
                }
            }
            Ok(())
        })
    }

    pub(crate) async fn uc_apply(
        &self,
        cx: &Context,
        cmd: ApplyCommand<'_>,
    ) -> Result<CommittedChange, UseCaseError> {
        self.run_uc("apply-client-state", cx, cmd.client, |loaded| {
            let now = self.inner.clock.now();
            let facts = loaded.as_ref().map(|(c, _)| c.facts());
            let d = decide(facts.as_ref(), cmd.answer, cmd.found, cmd.adopt);
            if d.refused {
                return Ok(TransitionAction::NoChange(
                    FAILURE_IDENTIFIER_REUSED.to_owned(),
                ));
            }
            if d.stale {
                return Ok(TransitionAction::NoChange("not newer".to_owned()));
            }
            if !d.change {
                return Ok(TransitionAction::NoChange("platform columns".to_owned()));
            }

            let to = d.to.ok_or_else(|| internal_uc("decision missing state"))?;
            let ev_name = d
                .event
                .ok_or_else(|| internal_uc("decision missing event"))?;
            let (insert, expected_version, from, mut c) = match loaded {
                Some((existing, version)) => {
                    let from = Some(existing.state);
                    let row = if d.fresh {
                        Client {
                            code: cmd.client.clone(),
                            platform_id: String::new(),
                            state: to,
                            platform_entitled: false,
                            platform_status: String::new(),
                            platform_revision: 0,
                            platform_checked_at: now,
                            first_seen_at: now,
                            onboarded_at: None,
                            suspended_at: None,
                            resumed_at: None,
                            offboarding_id: None,
                            offboarding_announced_at: None,
                            offboard_date: None,
                            purge_at: None,
                            date_confirmed_by: None,
                            exported_at: None,
                            export_run_id: None,
                            latest_export_run_id: None,
                            purge_forced_by: None,
                            purge_started_at: None,
                            key_destroyed_at: None,
                            purged_at: None,
                            run_id: None,
                            run_transition: None,
                            pending_transition: None,
                            failure_code: None,
                            failure_at: None,
                            failures: 0,
                            created_at: existing.created_at,
                            updated_at: now,
                        }
                    } else {
                        existing
                    };
                    (false, version, from, row)
                }
                None => (
                    true,
                    0,
                    None,
                    Client {
                        code: cmd.client.clone(),
                        platform_id: String::new(),
                        state: to,
                        platform_entitled: false,
                        platform_status: String::new(),
                        platform_revision: 0,
                        platform_checked_at: now,
                        first_seen_at: now,
                        onboarded_at: None,
                        suspended_at: None,
                        resumed_at: None,
                        offboarding_id: None,
                        offboarding_announced_at: None,
                        offboard_date: None,
                        purge_at: None,
                        date_confirmed_by: None,
                        exported_at: None,
                        export_run_id: None,
                        latest_export_run_id: None,
                        purge_forced_by: None,
                        purge_started_at: None,
                        key_destroyed_at: None,
                        purged_at: None,
                        run_id: None,
                        run_transition: None,
                        pending_transition: None,
                        failure_code: None,
                        failure_at: None,
                        failures: 0,
                        created_at: now,
                        updated_at: now,
                    },
                ),
            };

            take_platform(&mut c, cmd.answer, cmd.found, now);
            c.state = to;
            c.updated_at = now;
            if let Some(fail) = d.failure {
                c.failure_code = Some(fail.to_owned());
                c.failure_at = Some(now);
            }

            let mut steps = Vec::new();
            let mut jobs = Vec::new();
            match to {
                ClientState::Suspended => {
                    c.suspended_at = Some(now);
                }
                ClientState::Active => {
                    if from == Some(ClientState::Suspended) {
                        c.resumed_at = Some(now);
                    }
                }
                ClientState::Offboarding => {
                    let old_latest_export = c.latest_export_run_id.clone();
                    let off =
                        cmd.answer.offboarding.as_ref().ok_or_else(|| {
                            internal_uc("offboarding decision missing offboarding")
                        })?;
                    c.offboarding_id = Some(off.id.clone());
                    c.offboarding_announced_at = Some(off.announced_at);
                    c.offboard_date = Some(off.offboard_date);
                    c.exported_at = None;
                    c.export_run_id = None;
                    c.date_confirmed_by = None;
                    c.purge_forced_by = None;
                    let (purge_at, near) = self.purge_at_of(off.announced_at, off.offboard_date);
                    c.purge_at = Some(purge_at);
                    if near {
                        c.failure_code = Some(FAILURE_DATE_TOO_NEAR.to_owned());
                        c.failure_at = Some(now);
                    } else if is_offboarding_failure(c.failure_code.as_deref()) {
                        c.failure_code = None;
                        c.failure_at = None;
                    }
                    self.start_export_run(cx, &mut c, Some(off.id.clone()), now, &mut steps)?;
                    let timer = self.purge_timer(&c, "").map_err(internal_uc)?;
                    jobs.push(timer);
                    if d.cleanup
                        && old_latest_export.is_some()
                        && let Some(job) = self.cleanup_job().map_err(internal_uc)?
                    {
                        jobs.push(job);
                    }
                }
                ClientState::Onboarding | ClientState::Purging | ClientState::Purged => {}
            }

            if ev_name == "offboarding-cancelled" {
                c.offboarding_id = None;
                c.offboarding_announced_at = None;
                c.offboard_date = None;
                c.purge_at = None;
                c.exported_at = None;
                c.export_run_id = None;
                c.date_confirmed_by = None;
                c.purge_forced_by = None;
                if is_offboarding_failure(c.failure_code.as_deref()) {
                    c.failure_code = None;
                    c.failure_at = None;
                }
                if let Some(job) = self.cleanup_job().map_err(internal_uc)? {
                    jobs.push(job);
                }
            }

            let mut extra_event = None;
            if let Some(start_tr) = d.start {
                if !cmd.is_static {
                    self.start_transition(cx, &mut c, start_tr, None, &mut steps)?;
                }
                if start_tr == TRANSITION_ONBOARD
                    && c.run_id.is_none()
                    && c.pending_transition.is_none()
                    && !cmd.is_static
                {
                    if c.state == ClientState::Onboarding {
                        c.state = if c.serves() {
                            ClientState::Active
                        } else {
                            ClientState::Suspended
                        };
                    }
                    c.onboarded_at = Some(now);
                    extra_event = Some("onboarded");
                }
            }

            let mut events = vec![LifecycleEvent::from_client(ev_name, &c, from, now)];
            if let Some(extra) = extra_event {
                events.push(LifecycleEvent::from_client(extra, &c, from, now));
            }

            Ok(TransitionAction::write(WriteAction {
                insert,
                expected_version,
                client: c,
                events,
                proof: None,
                steps,
                jobs,
            }))
        })
        .await
    }

    pub(crate) async fn uc_finish(
        &self,
        cx: &Context,
        cmd: FinishCommand,
        joined: Option<&mut Tx>,
    ) -> Result<CommittedChange, UseCaseError> {
        let build_action =
            |loaded: Option<(Client, i64)>| -> Result<TransitionAction, UseCaseError> {
                let Some((mut c, version)) = loaded else {
                    return Ok(TransitionAction::NoChange("no row".to_owned()));
                };
                let now = self.inner.clock.now();
                if !cmd.is_static && c.run_id != cmd.run_id {
                    return Ok(TransitionAction::NoChange("another run".to_owned()));
                }
                let from = c.state;
                c.run_id = None;
                c.updated_at = now;
                if c.failures > 0 {
                    c.failure_code = None;
                    c.failure_at = None;
                    c.failures = 0;
                }
                let mut steps = Vec::new();
                let mut jobs = Vec::new();
                let mut what: Option<&'static str> = None;

                if cmd.transition == TRANSITION_ONBOARD && c.state == ClientState::Onboarding {
                    c.state = if c.serves() {
                        ClientState::Active
                    } else {
                        ClientState::Suspended
                    };
                    c.onboarded_at = Some(now);
                    what = Some("onboarded");
                } else if cmd.transition == TRANSITION_ONBOARD && c.onboarded_at.is_none() {
                    c.onboarded_at = Some(now);
                } else if cmd.transition == TRANSITION_PURGE && c.state == ClientState::Purging {
                    c.state = ClientState::Purged;
                    c.purged_at = Some(now);
                    c.key_destroyed_at = cmd.key_destroyed_at;
                    c.failure_code = None;
                    c.failure_at = None;
                    c.failures = 0;
                    let proof = self.build_proof(&c, &cmd, now);
                    let job = self.report_job(&c, &proof.id).map_err(internal_uc)?;
                    jobs.push(job);
                    let mut ev = LifecycleEvent::from_client("purged", &c, Some(from), now);
                    ev.proof_id = Some(proof.id.clone());
                    return Ok(TransitionAction::write(WriteAction {
                        insert: false,
                        expected_version: version,
                        client: c,
                        events: vec![ev],
                        proof: Some(proof),
                        steps,
                        jobs,
                    }));
                }

                if let Some(pending) = c.pending_transition.take() {
                    self.start_transition(cx, &mut c, &pending, None, &mut steps)?;
                    if what.is_none() && c.run_id.is_some() {
                        what = Some("transition-started");
                    }
                }

                let Some(ev_name) = what else {
                    return Ok(TransitionAction::NoChange("bookkeeping".to_owned()));
                };
                let ev = LifecycleEvent::from_client(ev_name, &c, Some(from), now);
                Ok(TransitionAction::write(WriteAction {
                    insert: false,
                    expected_version: version,
                    client: c,
                    events: vec![ev],
                    proof: None,
                    steps,
                    jobs,
                }))
            };

        let client = cmd.client.clone();
        match joined {
            Some(tx) => {
                self.run_uc_joined("finish-client-transition", cx, &client, tx, build_action)
                    .await
            }
            None => {
                self.run_uc("finish-client-transition", cx, &client, build_action)
                    .await
            }
        }
    }

    pub(crate) async fn uc_start_purge(
        &self,
        cx: &Context,
        client: &ClientId,
        offboarding_id: &str,
    ) -> Result<CommittedChange, UseCaseError> {
        self.run_uc("start-client-purge", cx, client, |loaded| {
            let Some((mut c, version)) = loaded else {
                return Ok(TransitionAction::NoChange("no row".to_owned()));
            };
            if c.state != ClientState::Offboarding
                || c.offboarding_id.as_deref() != Some(offboarding_id)
            {
                return Ok(TransitionAction::NoChange(
                    "not offboarding under this announcement".to_owned(),
                ));
            }
            if c.run_id.is_some() {
                return Err(busy_error());
            }
            let now = self.inner.clock.now();
            let from = c.state;
            c.state = ClientState::Purging;
            c.purge_started_at = Some(now);
            c.updated_at = now;
            c.failure_code = None;
            c.failure_at = None;
            c.failures = 0;
            let off_id = c.offboarding_id.clone();
            let mut steps = Vec::new();
            self.start_transition(cx, &mut c, TRANSITION_PURGE, off_id, &mut steps)?;
            let ev = LifecycleEvent::from_client("purge-started", &c, Some(from), now);
            Ok(TransitionAction::write(WriteAction {
                insert: false,
                expected_version: version,
                client: c,
                events: vec![ev],
                proof: None,
                steps,
                jobs: Vec::new(),
            }))
        })
        .await
    }

    pub(crate) async fn uc_record_export_joined(
        &self,
        cx: &Context,
        client: &ClientId,
        offboarding_id: &str,
        export_run_id: &str,
        tx: &mut Tx,
    ) -> Result<CommittedChange, UseCaseError> {
        self.run_uc_joined("record-client-export", cx, client, tx, |loaded| {
            let Some((mut c, version)) = loaded else {
                return Ok(TransitionAction::NoChange("no row".to_owned()));
            };
            if c.state != ClientState::Offboarding
                || c.offboarding_id.as_deref() != Some(offboarding_id)
                || c.exported_at.is_some()
            {
                return Ok(TransitionAction::NoChange(
                    "not the offboarding export".to_owned(),
                ));
            }
            let now = self.inner.clock.now();
            c.exported_at = Some(now);
            c.export_run_id = Some(export_run_id.to_owned());
            c.updated_at = now;
            if c.failure_code.as_deref() == Some(FAILURE_EXPORT_NOT_DONE) {
                c.failure_code = None;
                c.failure_at = None;
            }
            let mut ev = LifecycleEvent::from_client("exported", &c, Some(c.state), now);
            ev.export_run_id = Some(export_run_id.to_owned());
            Ok(TransitionAction::write(WriteAction {
                insert: false,
                expected_version: version,
                client: c,
                events: vec![ev],
                proof: None,
                steps: Vec::new(),
                jobs: Vec::new(),
            }))
        })
        .await
    }

    pub(crate) async fn uc_record_failure(
        &self,
        cx: &Context,
        client: &ClientId,
        run_id: &str,
        failure_code: &str,
    ) -> Result<CommittedChange, UseCaseError> {
        self.run_uc("record-client-transition-failure", cx, client, |loaded| {
            let Some((mut c, version)) = loaded else {
                return Ok(TransitionAction::NoChange("no row".to_owned()));
            };
            if c.run_id.as_deref() != Some(run_id) {
                return Ok(TransitionAction::NoChange("another run".to_owned()));
            }
            let now = self.inner.clock.now();
            c.run_id = None;
            c.failure_code = Some(failure_code.to_owned());
            c.failure_at = Some(now);
            c.failures += 1;
            c.updated_at = now;

            let mut steps = Vec::new();
            if c.failures < self.inner.transition_attempts
                && let Some(tr) = c.run_transition.clone()
            {
                let offboarding = (tr == TRANSITION_PURGE)
                    .then(|| c.offboarding_id.clone())
                    .flatten();
                // One that waited for it still waits: the last step of the new run starts it.
                let waiting = c.pending_transition.take();
                self.start_transition(cx, &mut c, &tr, offboarding, &mut steps)?;
                c.pending_transition = waiting;
            }
            let mut ev = LifecycleEvent::from_client("transition-failed", &c, Some(c.state), now);
            ev.failure_code = Some(failure_code.to_owned());
            ev.transition.clone_from(&c.run_transition);
            Ok(TransitionAction::write(WriteAction {
                insert: false,
                expected_version: version,
                client: c,
                events: vec![ev],
                proof: None,
                steps,
                jobs: Vec::new(),
            }))
        })
        .await
    }

    pub(crate) async fn uc_restart(
        &self,
        cx: &Context,
        client: &ClientId,
    ) -> Result<CommittedChange, UseCaseError> {
        self.authorize_operator(cx)?;
        self.run_uc("restart-client-transition", cx, client, |loaded| {
            let Some((mut c, version)) = loaded else {
                return Err(UseCaseError::not_found(
                    ErrorCode::of("CLIENT_NOT_FOUND"),
                    "There is no such client.",
                ));
            };
            let Some(tr) = c.run_transition.clone() else {
                return Err(UseCaseError::business_rule(
                    ErrorCode::of("NOTHING_TO_RESTART"),
                    "No failed transition waits for an operator.",
                ));
            };
            if c.run_id.is_some() || c.failure_code.is_none() {
                return Err(UseCaseError::business_rule(
                    ErrorCode::of("NOTHING_TO_RESTART"),
                    "No failed transition waits for an operator.",
                ));
            }
            let now = self.inner.clock.now();
            c.failure_code = None;
            c.failure_at = None;
            c.failures = 0;
            c.updated_at = now;
            let mut steps = Vec::new();
            let offboarding = (tr == TRANSITION_PURGE)
                .then(|| c.offboarding_id.clone())
                .flatten();
            // One that waited for it still waits: the last step of the new run starts it.
            let waiting = c.pending_transition.take();
            self.start_transition(cx, &mut c, &tr, offboarding, &mut steps)?;
            c.pending_transition = waiting;
            let from = c.state;
            let mut what = "transition-started";
            if c.run_id.is_none() {
                // The program no longer has the hooks that failed: a client that arrives has
                // arrived, and what waited starts.
                let pending = c.pending_transition.take();
                if c.state == ClientState::Onboarding {
                    c.state = if c.serves() {
                        ClientState::Active
                    } else {
                        ClientState::Suspended
                    };
                    c.onboarded_at = Some(now);
                    what = "onboarded";
                } else if let Some(pending) = pending {
                    self.start_transition(cx, &mut c, &pending, None, &mut steps)?;
                }
            }
            let ev = LifecycleEvent::from_client(what, &c, Some(from), now);
            Ok(TransitionAction::write(WriteAction {
                insert: false,
                expected_version: version,
                client: c,
                events: vec![ev],
                proof: None,
                steps,
                jobs: Vec::new(),
            }))
        })
        .await
    }

    pub(crate) async fn uc_confirm_date(
        &self,
        cx: &Context,
        client: &ClientId,
        operator: &str,
    ) -> Result<CommittedChange, UseCaseError> {
        self.authorize_operator(cx)?;
        self.run_uc("confirm-client-purge-date", cx, client, |loaded| {
            let Some((mut c, version)) = loaded else {
                return Err(UseCaseError::not_found(
                    ErrorCode::of("CLIENT_NOT_FOUND"),
                    "There is no such client.",
                ));
            };
            if c.state != ClientState::Offboarding || !self.waits_for_confirmation(&c) {
                return Err(UseCaseError::business_rule(
                    ErrorCode::of("NOTHING_TO_CONFIRM"),
                    "No offboarding date waits for a confirmation.",
                ));
            }
            let now = self.inner.clock.now();
            c.date_confirmed_by = Some(operator.to_owned());
            c.failure_code = None;
            c.failure_at = None;
            c.updated_at = now;
            let lead_dur = SignedDuration::try_from(self.inner.purge_lead).unwrap_or_default();
            let off_date = c.offboard_date.unwrap_or(now);
            let target_purge = off_date.checked_sub(lead_dur).unwrap_or(off_date);
            c.purge_at = Some(later(target_purge, now));
            let timer = self.purge_timer(&c, ":confirmed").map_err(internal_uc)?;
            let ev = LifecycleEvent::from_client("purge-date-confirmed", &c, Some(c.state), now);
            Ok(TransitionAction::write(WriteAction {
                insert: false,
                expected_version: version,
                client: c,
                events: vec![ev],
                proof: None,
                steps: Vec::new(),
                jobs: vec![timer],
            }))
        })
        .await
    }

    pub(crate) async fn uc_force_purge(
        &self,
        cx: &Context,
        client: &ClientId,
        operator: &str,
    ) -> Result<CommittedChange, UseCaseError> {
        self.authorize_operator(cx)?;
        self.run_uc("force-client-purge", cx, client, |loaded| {
            let Some((mut c, version)) = loaded else {
                return Err(UseCaseError::not_found(
                    ErrorCode::of("CLIENT_NOT_FOUND"),
                    "There is no such client.",
                ));
            };
            if c.state != ClientState::Offboarding || c.exported_at.is_some() {
                return Err(UseCaseError::business_rule(
                    ErrorCode::of("NOTHING_TO_FORCE"),
                    "The client is not offboarding without an export.",
                ));
            }
            let now = self.inner.clock.now();
            c.purge_forced_by = Some(operator.to_owned());
            c.updated_at = now;
            if c.failure_code.as_deref() == Some(FAILURE_EXPORT_NOT_DONE) {
                c.failure_code = None;
                c.failure_at = None;
            }
            let ev = LifecycleEvent::from_client("purge-forced", &c, Some(c.state), now);
            Ok(TransitionAction::write(WriteAction {
                insert: false,
                expected_version: version,
                client: c,
                events: vec![ev],
                proof: None,
                steps: Vec::new(),
                jobs: Vec::new(),
            }))
        })
        .await
    }

    pub(crate) async fn uc_start_export(
        &self,
        cx: &Context,
        client: &ClientId,
    ) -> Result<CommittedChange, UseCaseError> {
        self.authorize_export(cx)?;
        self.run_uc("start-client-export", cx, client, |loaded| {
            let Some((mut c, version)) = loaded else {
                return Err(UseCaseError::not_found(
                    ErrorCode::of("CLIENT_NOT_FOUND"),
                    "There is no such client.",
                ));
            };
            match c.state {
                ClientState::Active | ClientState::Suspended | ClientState::Offboarding => {}
                ClientState::Onboarding | ClientState::Purging | ClientState::Purged => {
                    return Err(UseCaseError::business_rule(
                        ErrorCode::of("CLIENT_NOT_EXPORTABLE"),
                        "The client's data cannot be exported in its state.",
                    ));
                }
            }
            if !self.inner.has_hooks(HookPoint::OnExport) {
                return Err(UseCaseError::business_rule(
                    ErrorCode::of("NOTHING_TO_EXPORT"),
                    "This application exports nothing.",
                ));
            }
            let now = self.inner.clock.now();
            let offboarding = (c.state == ClientState::Offboarding && c.exported_at.is_none())
                .then(|| c.offboarding_id.clone())
                .flatten();
            let mut steps = Vec::new();
            self.start_export_run(cx, &mut c, offboarding, now, &mut steps)?;
            c.updated_at = now;
            let mut ev = LifecycleEvent::from_client("export-started", &c, Some(c.state), now);
            ev.export_run_id.clone_from(&c.latest_export_run_id);
            Ok(TransitionAction::write(WriteAction {
                insert: false,
                expected_version: version,
                client: c,
                events: vec![ev],
                proof: None,
                steps,
                jobs: Vec::new(),
            }))
        })
        .await
    }
}
