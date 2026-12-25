//! Registry reconciliation, stuck/overdue repair, and gauge measurements
//! (`docs/contracts/tenant-lifecycle.md` §§4.3, 13).

use std::collections::{HashMap, HashSet};
use std::sync::atomic::Ordering;

use jiff::Timestamp;
use serde::{Deserialize, Serialize};
use seroni_core::{ClientId, Context};
use seroni_longrun::State as RunState;
use seroni_openapi_derive::ApiSchema;

use crate::deliver::StartPurgeOutcome;
use crate::module::{ClientRegistry, LifecycleError};
use crate::source::{PLATFORM_GONE, PlatformState};
use crate::state::{
    Client, ClientState, FAILURE_CLAIM_REFUSED, FAILURE_DATE_TOO_NEAR, FAILURE_EXPORT_NOT_DONE,
    FAILURE_GONE_WITHOUT_OFFBOARDING, is_newer,
};
use crate::store::{read_all, read_unreported_proof_ids};

/// Summary of one reconciliation pass (contract §4.3).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[serde(rename_all = "camelCase")]
pub struct Reconciled {
    /// How many clients the platform listed.
    pub listed: i32,
    /// How many differences changed or added a row.
    pub differences: i32,
    /// How many failed transitions were recorded.
    pub failures: i32,
    /// How many overdue purges were started.
    pub purges: i32,
    /// How many unreported purge proofs were reported.
    pub reports: i32,
}

pub(crate) fn platform_context() -> Context {
    Context::new(ClientId::platform())
}

pub(crate) fn overdue_at(c: &Client, now: Timestamp) -> bool {
    match c.state {
        ClientState::Offboarding => c.purge_at.is_some_and(|p| p <= now),
        ClientState::Purging => c.offboard_date.is_some_and(|d| d <= now),
        ClientState::Onboarding
        | ClientState::Active
        | ClientState::Suspended
        | ClientState::Purged => false,
    }
}

impl ClientRegistry {
    /// Compares the registry with the platform's listing and applies every difference, then
    /// repairs failed transitions, overdue purges, and unreported proofs (contract §4.3).
    ///
    /// # Errors
    ///
    /// Returns [`LifecycleError`] when no platform is connected, the platform is unreachable, or
    /// any part of the pass fails (partial progress is still applied).
    pub async fn reconcile(&self) -> Result<Reconciled, LifecycleError> {
        let mut out = Reconciled::default();
        if self.inner.is_static {
            return Ok(out);
        }
        let Some((source, _, _)) = self.inner.platform() else {
            return Err(LifecycleError::Internal(
                "clientlifecycle: the module is not connected to the platform (serve_client_lifecycle)"
                    .to_owned(),
            ));
        };

        // Read stored rows before listing the platform so a client inserted concurrently while
        // `list()` is in flight is not in `rows` and cannot be mistaken for gone.
        let rows = match read_all(self.inner.db.pool()).await {
            Ok(r) => r,
            Err(err) => {
                self.inner.inc_reconcile("failed");
                return Err(LifecycleError::Database(err));
            }
        };

        let list = match source.list().await {
            Ok(items) => items,
            Err(err) => {
                self.inner.inc_reconcile("unavailable");
                return Err(LifecycleError::Platform(err.message));
            }
        };
        out.listed = i32::try_from(list.len()).unwrap_or(i32::MAX);

        let by_code: HashMap<ClientId, Client> =
            rows.iter().cloned().map(|c| (c.code.clone(), c)).collect();
        let mut seen: HashSet<ClientId> = HashSet::new();
        let mut errors: Vec<String> = Vec::new();
        let base = platform_context();

        for answer in &list {
            let Some(ref code) = answer.client else {
                continue;
            };
            seen.insert(code.clone());
            if let Some(existing) = by_code.get(code)
                && existing.platform_id == answer.platform_id
                && !is_newer(
                    answer.revision,
                    existing.platform_revision,
                    &existing.platform_status,
                )
            {
                continue;
            }
            let known = by_code.contains_key(code);
            match self.apply(&base, code, answer, true, "reconcile").await {
                Ok(changed) => {
                    if changed || !known {
                        out.differences += 1;
                        self.inner.inc_differences();
                    }
                }
                Err(err) => errors.push(err.to_string()),
            }
        }

        for row in &rows {
            if seen.contains(&row.code)
                || row.platform_status == PLATFORM_GONE
                || row.platform_id.is_empty()
            {
                continue;
            }
            // Confirm absence with a direct lookup before marking a client gone: a listing may
            // omit a client transiently (pagination or concurrent changes).
            let confirmed = match source.one(&row.platform_id).await {
                Ok(ans) => ans,
                Err(err) => {
                    errors.push(err.to_string());
                    continue;
                }
            };
            if let Some(answer) = confirmed {
                let Some(ref code) = answer.client else {
                    continue;
                };
                if row.platform_id == answer.platform_id && answer.revision <= row.platform_revision
                {
                    continue;
                }
                match self.apply(&base, code, &answer, true, "reconcile").await {
                    Ok(changed) => {
                        if changed {
                            out.differences += 1;
                            self.inner.inc_differences();
                        }
                    }
                    Err(err) => errors.push(err.to_string()),
                }
                continue;
            }
            let gone = PlatformState::gone(&row.platform_id, Some(row.code.clone()));
            match self
                .apply(&base, &row.code, &gone, false, "reconcile")
                .await
            {
                Ok(_) => {
                    out.differences += 1;
                    self.inner.inc_differences();
                }
                Err(err) => errors.push(err.to_string()),
            }
        }

        let now_nanos = self.inner.clock.now().as_nanosecond();
        let nanos_i64 = i64::try_from(now_nanos).unwrap_or(i64::MAX);
        self.inner.last_listed.store(nanos_i64, Ordering::Release);
        self.inner.filled.store(true, Ordering::Release);

        if let Err(err) = self.repair(&mut out).await {
            errors.push(err.to_string());
        }
        if let Err(err) = self.measure().await {
            errors.push(err.to_string());
        }

        if !errors.is_empty() {
            self.inner.inc_reconcile("partial");
            let joined = errors.join("; ");
            tracing::warn!(
                errors = %joined,
                "client lifecycle: the reconcile could not apply everything; the next pass tries again"
            );
            return Err(LifecycleError::Internal(joined));
        }

        self.inner.inc_reconcile("done");
        Ok(out)
    }

    async fn repair(&self, out: &mut Reconciled) -> Result<(), LifecycleError> {
        let rows = read_all(self.inner.db.pool())
            .await
            .map_err(LifecycleError::Database)?;
        let now = self.inner.clock.now();
        let base = platform_context();
        let mut errors = Vec::new();

        for c in &rows {
            let cx = base.for_client(c.code.clone());
            if let Some(ref run_id) = c.run_id {
                let run_opt = match self.inner.runs.read(&cx, run_id).await {
                    Ok(r) => r,
                    Err(err) => {
                        errors.push(err.to_string());
                        continue;
                    }
                };
                let failure_code = match run_opt {
                    None => Some("RUN_LOST".to_owned()),
                    Some(run) => match run.state {
                        RunState::Queued | RunState::Running => None,
                        RunState::Failed => Some(
                            run.error_code
                                .filter(|s| !s.is_empty())
                                .unwrap_or_else(|| "RUN_FAILED".to_owned()),
                        ),
                        RunState::Cancelled => Some("RUN_CANCELLED".to_owned()),
                        RunState::Succeeded => Some("RUN_ENDED_UNFINISHED".to_owned()),
                    },
                };
                let Some(code) = failure_code else {
                    continue;
                };
                match self.uc_record_failure(&cx, &c.code, run_id, &code).await {
                    Ok(committed) => {
                        self.forget(&c.code);
                        if committed.changed() {
                            out.failures += 1;
                            tracing::warn!(
                                client = %c.code,
                                transition = c.run_transition.as_deref().unwrap_or(""),
                                failure_code = %code,
                                failures = c.failures + 1,
                                "client lifecycle: a transition failed"
                            );
                        }
                    }
                    Err(err) => errors.push(err.to_string()),
                }
                continue;
            }

            if c.state == ClientState::Offboarding && c.purge_at.is_some_and(|p| p <= now) {
                let off_id = c.offboarding_id.as_deref().unwrap_or("");
                match self
                    .start_purge_inner(&base, &c.code, off_id, "reconcile", None)
                    .await
                {
                    Ok(StartPurgeOutcome::Done) => {
                        if let Ok(Some(updated)) = self.state(&c.code).await
                            && updated.state == ClientState::Purging
                        {
                            out.purges += 1;
                        }
                    }
                    Ok(StartPurgeOutcome::Busy | StartPurgeOutcome::Unavailable) => {}
                    Err(err) => errors.push(err.to_string()),
                }
            }
        }

        let unreported = read_unreported_proof_ids(self.inner.db.pool())
            .await
            .map_err(LifecycleError::Database)?;
        for proof_id in unreported {
            match self.report_proof(&proof_id).await {
                Ok(()) => out.reports += 1,
                Err(err) => errors.push(err.to_string()),
            }
        }

        if !errors.is_empty() {
            return Err(LifecycleError::Internal(errors.join("; ")));
        }
        Ok(())
    }

    pub(crate) async fn measure(&self) -> Result<(), LifecycleError> {
        let rows = read_all(self.inner.db.pool())
            .await
            .map_err(LifecycleError::Database)?;
        let now = self.inner.clock.now();
        let mut per: HashMap<ClientState, u32> = HashMap::new();
        let mut stuck: HashMap<ClientState, u32> = HashMap::new();
        let mut overdue: u32 = 0;

        for c in &rows {
            *per.entry(c.state).or_insert(0) += 1;
            let is_operator_code = matches!(
                c.failure_code.as_deref(),
                Some(
                    FAILURE_DATE_TOO_NEAR
                        | FAILURE_EXPORT_NOT_DONE
                        | FAILURE_CLAIM_REFUSED
                        | FAILURE_GONE_WITHOUT_OFFBOARDING
                )
            );
            if c.run_id.is_none()
                && c.failure_code.is_some()
                && (c.failures >= self.inner.transition_attempts || is_operator_code)
            {
                *stuck.entry(c.state).or_insert(0) += 1;
            }
            if overdue_at(c, now) {
                overdue += 1;
            }
        }

        for state in ClientState::ALL {
            let s = state.as_str();
            self.inner
                .set_clients_gauge(s, f64::from(per.get(&state).copied().unwrap_or(0)));
            self.inner
                .set_stuck_gauge(s, f64::from(stuck.get(&state).copied().unwrap_or(0)));
        }
        self.inner.set_overdue_gauge(f64::from(overdue));
        if overdue > 0 {
            tracing::error!(overdue, "client lifecycle: client purges are overdue");
        }
        Ok(())
    }
}
