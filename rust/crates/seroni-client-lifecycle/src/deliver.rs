//! Platform announcements, module job delivery (`purge`, `cleanup`, `report`), claim handshake,
//! and applying platform answers (`docs/contracts/tenant-lifecycle.md` §§4.2, 9.3, 9.4, 9.7).

use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use seroni_core::{ClientId, Context, ServiceError};

use crate::module::{ClientRegistry, LifecycleError, PurgePrefix};
use crate::runs::{
    JOB_CLEANUP, JOB_PURGE, JOB_REPORT, LifecycleJob, PrefixDeleteError, export_prefix,
};
use crate::source::{ClaimAnswer, PLATFORM_GONE, PlatformState, PurgeProof};
use crate::state::{
    ClientState, FAILURE_CLAIM_REFUSED, FAILURE_DATE_TOO_NEAR, FAILURE_EXPORT_NOT_DONE,
    FAILURE_GONE_WITHOUT_OFFBOARDING, FAILURE_IDENTIFIER_REUSED,
};
use crate::store::{
    find_code_by_platform_id, mark_proof_reported, read_proof, read_row, update_row,
};
use crate::usecases::{ApplyCommand, is_busy_error, is_unique_uc_error};

/// Retry delay when the platform is temporarily unreachable or another transition is running.
const RETRY_LATER: Duration = Duration::from_secs(60);

/// What to answer the platform for a delivery to the module's `client-lifecycle` endpoint:
/// `retry_in: None` acknowledges it; `Some(delay)` defers it.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Disposition {
    /// Optional defer delay (`None` = Ack).
    pub retry_in: Option<Duration>,
}

impl Disposition {
    /// Acknowledge delivery.
    #[must_use]
    pub const fn ack() -> Self {
        Self { retry_in: None }
    }

    /// Defer delivery by `delay`.
    #[must_use]
    pub const fn defer(delay: Duration) -> Self {
        Self {
            retry_in: Some(delay),
        }
    }
}

pub(crate) enum StartPurgeOutcome {
    Done,
    Busy,
    Unavailable,
}

impl ClientRegistry {
    /// Applies one platform answer to `client`'s row via `apply-client-state` (or updates
    /// platform bookkeeping columns when no state transition occurs).
    pub(crate) async fn apply(
        &self,
        base: &Context,
        client: &ClientId,
        answer: &PlatformState,
        found: bool,
        cause: &str,
    ) -> Result<bool, LifecycleError> {
        let cx = base.for_client(client.clone());
        let adopt = self.inner.adopt && !self.inner.filled.load(Ordering::Acquire);
        let mut res = self
            .uc_apply(
                &cx,
                ApplyCommand {
                    client,
                    answer,
                    found,
                    adopt,
                    is_static: false,
                },
            )
            .await;

        if let Err(ref err) = res
            && is_unique_uc_error(err)
        {
            // Concurrent first insert from another replica or fill + announcement: apply once more.
            res = self
                .uc_apply(
                    &cx,
                    ApplyCommand {
                        client,
                        answer,
                        found,
                        adopt,
                        is_static: false,
                    },
                )
                .await;
        }

        let committed = match res {
            Ok(c) => c,
            Err(err) => {
                self.inner.inc_transition("unknown", "failed");
                return Err(LifecycleError::UseCase(err));
            }
        };

        self.forget(client);
        if let Some(ev) = committed.event() {
            self.changed(client, ev.from, ev.state, cause);
            if ev.state == ClientState::Suspended && ev.from == Some(ClientState::Active) && !found
            {
                tracing::error!(
                    client = %client,
                    failure_code = FAILURE_GONE_WITHOUT_OFFBOARDING,
                    "client lifecycle: the platform no longer knows a client that was not offboarded; it is held until an operator decides"
                );
            }
            return Ok(true);
        }

        match committed.no_change_reason() {
            Some(FAILURE_IDENTIFIER_REUSED) => {
                tracing::error!(
                    client = %client,
                    failure_code = FAILURE_IDENTIFIER_REUSED,
                    "client lifecycle: the platform gives a known client code to another client; refused"
                );
                Ok(false)
            }
            Some("platform columns") => {
                self.record_platform(client, answer, found).await?;
                Ok(false)
            }
            _ => Ok(false),
        }
    }

    async fn record_platform(
        &self,
        client: &ClientId,
        answer: &PlatformState,
        found: bool,
    ) -> Result<(), LifecycleError> {
        for _ in 0..3 {
            let Some((mut c, version)) = read_row(self.inner.db.pool(), client)
                .await
                .map_err(LifecycleError::Database)?
            else {
                return Ok(());
            };
            let now = self.inner.clock.now();
            let before = c.platform_status.clone();
            c.platform_checked_at = now;
            if !found {
                c.platform_status = PLATFORM_GONE.to_owned();
                c.platform_entitled = false;
            } else {
                c.platform_id.clone_from(&answer.platform_id);
                c.platform_status.clone_from(&answer.status);
                c.platform_entitled = answer.enabled;
                c.platform_revision = answer.revision;
                c.forget_gone();
            }
            if !found
                && before != PLATFORM_GONE
                && !matches!(
                    c.state,
                    ClientState::Purged | ClientState::Purging | ClientState::Offboarding
                )
            {
                c.failure_code = Some(FAILURE_GONE_WITHOUT_OFFBOARDING.to_owned());
                c.failure_at = Some(now);
                tracing::error!(
                    client = %client,
                    failure_code = FAILURE_GONE_WITHOUT_OFFBOARDING,
                    "client lifecycle: the platform no longer knows a client that was not offboarded; it is held until an operator decides"
                );
            }
            c.updated_at = now;
            let done = update_row(self.inner.db.pool(), &c, version)
                .await
                .map_err(|e| LifecycleError::Database(e.to_string()))?;
            if done {
                self.forget(client);
                return Ok(());
            }
        }
        Err(LifecycleError::Internal(
            "clientlifecycle: the client's row kept changing while what the platform said was recorded"
                .to_owned(),
        ))
    }

    pub(crate) fn changed(
        &self,
        client: &ClientId,
        from: Option<ClientState>,
        to: ClientState,
        cause: &str,
    ) {
        if from == Some(to) {
            return;
        }
        tracing::info!(
            client = %client,
            from = from.map_or("", ClientState::as_str),
            to = to.as_str(),
            cause,
            "client state changed"
        );
        self.inner.inc_transition(to.as_str(), "done");
    }

    /// Handles the platform's announcement `platform:lifecycle:client:changed` (contract §4.2):
    /// reads the client's authoritative state from the platform and applies it.
    ///
    /// # Errors
    ///
    /// Returns [`LifecycleError::NoSource`] when no platform is connected, or database errors.
    pub async fn announced(
        &self,
        base: &Context,
        platform_id: &str,
    ) -> Result<Disposition, LifecycleError> {
        let Some((source, _, _)) = self.inner.platform() else {
            return Err(LifecycleError::NoSource);
        };
        let state_opt = match source.one(platform_id).await {
            Ok(s) => s,
            Err(err) => {
                tracing::warn!(
                    platform_id,
                    error = %err,
                    "client lifecycle: the platform could not be asked about an announced client; deferred"
                );
                return Ok(Disposition::defer(RETRY_LATER));
            }
        };

        let (client, answer, found) = match state_opt {
            Some(a) => {
                let Some(code) = a.client.clone() else {
                    return Err(LifecycleError::Internal(
                        "platform state missing client code".to_owned(),
                    ));
                };
                (code, a, true)
            }
            None => {
                let Some(code) = find_code_by_platform_id(self.inner.db.pool(), platform_id)
                    .await
                    .map_err(LifecycleError::Database)?
                else {
                    return Ok(Disposition::ack());
                };
                (
                    code.clone(),
                    PlatformState::gone(platform_id, Some(code)),
                    false,
                )
            }
        };

        match self
            .apply(base, &client, &answer, found, "announcement")
            .await
        {
            Ok(_) => Ok(Disposition::ack()),
            Err(LifecycleError::UseCase(err)) => {
                tracing::warn!(
                    client = %client,
                    code = err.code(),
                    "client lifecycle: an announced change was refused; deferred"
                );
                Ok(Disposition::defer(RETRY_LATER))
            }
            Err(err) => Err(err),
        }
    }

    /// Handles one of the module's own jobs on the `client-lifecycle` endpoint (`purge`,
    /// `cleanup`, or `report`).
    ///
    /// # Errors
    ///
    /// Returns [`LifecycleError`] on unexpected database failure.
    pub async fn deliver(
        &self,
        cx: &Context,
        job: &LifecycleJob,
    ) -> Result<Disposition, LifecycleError> {
        match job.kind.as_str() {
            JOB_PURGE => {
                let off = job.offboarding_id.as_deref().unwrap_or("");
                match self
                    .start_purge_inner(cx, cx.client(), off, "timer", None)
                    .await?
                {
                    StartPurgeOutcome::Done => Ok(Disposition::ack()),
                    StartPurgeOutcome::Busy | StartPurgeOutcome::Unavailable => {
                        Ok(Disposition::defer(RETRY_LATER))
                    }
                }
            }
            JOB_CLEANUP => {
                if let Err(err) = self.cleanup(cx.client()).await {
                    tracing::warn!(
                        client = %cx.client(),
                        error = %err,
                        "client lifecycle: the export of a cancelled offboarding could not be deleted yet"
                    );
                    return Ok(Disposition::defer(RETRY_LATER));
                }
                Ok(Disposition::ack())
            }
            JOB_REPORT => {
                let proof_id = job.proof_id.as_deref().unwrap_or("");
                if let Err(err) = self.report_proof(proof_id).await {
                    tracing::warn!(
                        client = %cx.client(),
                        error = %err,
                        "client lifecycle: the report of a purge did not reach the platform; it is repeated"
                    );
                    return Ok(Disposition::defer(RETRY_LATER));
                }
                Ok(Disposition::ack())
            }
            other => {
                tracing::warn!(
                    kind = other,
                    "client lifecycle: a job of an unknown kind; acknowledged"
                );
                Ok(Disposition::ack())
            }
        }
    }

    pub(crate) async fn start_purge_inner(
        &self,
        base: &Context,
        client: &ClientId,
        offboarding_id: &str,
        cause: &str,
        forced_by: Option<&str>,
    ) -> Result<StartPurgeOutcome, LifecycleError> {
        let Some((mut c, version)) = read_row(self.inner.db.pool(), client)
            .await
            .map_err(LifecycleError::Database)?
        else {
            return Ok(StartPurgeOutcome::Done);
        };
        if c.state != ClientState::Offboarding
            || (!offboarding_id.is_empty() && c.offboarding_id.as_deref() != Some(offboarding_id))
        {
            return Ok(StartPurgeOutcome::Done);
        }
        if c.run_id.is_some() {
            return Ok(StartPurgeOutcome::Busy);
        }
        let now = self.inner.clock.now();
        if forced_by.is_none() && c.purge_at.is_some_and(|p| p > now) {
            return Ok(StartPurgeOutcome::Done);
        }
        if self.waits_for_confirmation(&c) {
            // an operator of the application confirms the date
            if c.failure_code.as_deref() != Some(FAILURE_DATE_TOO_NEAR) {
                c.failure_code = Some(FAILURE_DATE_TOO_NEAR.to_owned());
                c.failure_at = Some(now);
                c.updated_at = now;
                let _ = update_row(self.inner.db.pool(), &c, version)
                    .await
                    .map_err(|e| LifecycleError::Database(e.to_string()))?;
                self.forget(client);
                tracing::error!(
                    client = %client,
                    failure_code = FAILURE_DATE_TOO_NEAR,
                    "client lifecycle: the purge is due and nobody has confirmed its near date; it waits for an operator"
                );
            }
            return Ok(StartPurgeOutcome::Done);
        }
        if c.exported_at.is_none() && c.purge_forced_by.is_none() {
            if c.failure_code.as_deref() != Some(FAILURE_EXPORT_NOT_DONE) {
                c.failure_code = Some(FAILURE_EXPORT_NOT_DONE.to_owned());
                c.failure_at = Some(now);
                c.updated_at = now;
                let _ = update_row(self.inner.db.pool(), &c, version)
                    .await
                    .map_err(|e| LifecycleError::Database(e.to_string()))?;
                self.forget(client);
                tracing::error!(
                    client = %client,
                    failure_code = FAILURE_EXPORT_NOT_DONE,
                    "client lifecycle: the purge is due and the offboarding export has not succeeded; it waits for an operator"
                );
            }
            return Ok(StartPurgeOutcome::Done);
        }

        let Some((source, _, _)) = self.inner.platform() else {
            return Err(LifecycleError::NoSource);
        };
        let off_id = c.offboarding_id.clone().unwrap_or_default();
        let answer = match source.claim(&off_id).await {
            Ok(a) => a,
            Err(err) => {
                tracing::warn!(
                    client = %client,
                    error = %err,
                    "client lifecycle: could not claim offboarding on platform; deferred"
                );
                return Ok(StartPurgeOutcome::Unavailable);
            }
        };

        if answer != ClaimAnswer::Accepted {
            tracing::warn!(
                client = %client,
                answer = answer.as_str(),
                failure_code = FAILURE_CLAIM_REFUSED,
                "client lifecycle: the platform refused the claim of an offboarding; the purge does not start"
            );
            c.failure_code = Some(FAILURE_CLAIM_REFUSED.to_owned());
            c.failure_at = Some(now);
            c.updated_at = now;
            let _ = update_row(self.inner.db.pool(), &c, version)
                .await
                .map_err(|e| LifecycleError::Database(e.to_string()))?;
            self.forget(client);
            if !c.platform_id.is_empty()
                && let Ok(one_opt) = source.one(&c.platform_id).await
            {
                let (state_ans, found) = match one_opt {
                    Some(a) => (a, true),
                    None => (
                        PlatformState::gone(&c.platform_id, Some(client.clone())),
                        false,
                    ),
                };
                let _ = self.apply(base, client, &state_ans, found, "claim").await?;
            }
            return Ok(StartPurgeOutcome::Done);
        }

        let committed = match self
            .uc_start_purge(&base.for_client(client.clone()), client, &off_id)
            .await
        {
            Ok(c) => c,
            Err(err) if is_busy_error(&err) => return Ok(StartPurgeOutcome::Busy),
            Err(err) => return Err(LifecycleError::UseCase(err)),
        };
        self.forget(client);
        if committed.changed() {
            self.changed(
                client,
                Some(ClientState::Offboarding),
                ClientState::Purging,
                cause,
            );
        }
        Ok(StartPurgeOutcome::Done)
    }

    async fn cleanup(&self, client: &ClientId) -> Result<(), LifecycleError> {
        let Some(ref store_name) = self.inner.export_store else {
            return Ok(());
        };
        if let Some(row) = self.state(client).await?
            && row.state == ClientState::Offboarding
        {
            return Ok(());
        }
        let prefix = PurgePrefix {
            store: store_name.clone(),
            of: Arc::new(export_prefix),
        };
        let mut after = String::new();
        loop {
            match self.delete_prefix_page(&prefix, client, &after).await {
                Ok((_, next)) => {
                    if next.is_empty() {
                        return Ok(());
                    }
                    after = next;
                }
                Err(PrefixDeleteError::Fatal { message, .. })
                | Err(PrefixDeleteError::Transient(message)) => {
                    return Err(LifecycleError::Internal(message));
                }
            }
        }
    }

    pub(crate) async fn report_proof(&self, proof_id: &str) -> Result<(), LifecycleError> {
        let Some(p) = read_proof(self.inner.db.pool(), proof_id)
            .await
            .map_err(LifecycleError::Database)?
        else {
            return Ok(());
        };
        if p.reported_at.is_some() {
            return Ok(());
        }
        let Some((source, _, _)) = self.inner.platform() else {
            return Err(LifecycleError::NoSource);
        };
        let proof = PurgeProof {
            purge_started_at: p.purge_started_at,
            key_destroyed_at: p.key_destroyed_at,
            purged_at: p.purged_at,
            no_copy_after: p.no_copy_after,
        };
        let reported_at = source
            .report(&p.offboarding_id, &proof)
            .await
            .map_err(|e| LifecycleError::Platform(e.to_string()))?;
        mark_proof_reported(self.inner.db.pool(), proof_id, reported_at)
            .await
            .map_err(LifecycleError::Database)?;
        tracing::info!(
            client = %p.client,
            proof = %p.id,
            "client lifecycle: the purge was reported to the platform"
        );
        Ok(())
    }
}
