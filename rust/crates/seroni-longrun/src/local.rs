//! In-process local dispatch driver (`with_local_delivery`, contract §6a).
//!
//! Allowed strictly when `APP_ENV` is `local` or `test`, and refused beside the platform
//! receiver (`serve_long_runs` / `deliver_to`).

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use jiff::{SignedDuration, Timestamp};
use seroni_core::{
    ApplicationCode, CausationId, ClientId, Context, CorrelationId, ExecutionId, PrincipalId,
    PrincipalKind,
};
use seroni_db::PgTimestamptz;
use seroni_trace::{SpanKind, attr_str, traced_with};

use crate::jobrows::{OutboxJobRow, first_due, read_job_rows};
use crate::module::{LongRunError, LongRuns};
use crate::start::Delivery;

/// Background loop name for local delivery (health check `background:long-runs-local`).
pub const LOCAL_LOOP_NAME: &str = "long-runs-local";

/// Target URL written on local-delivery dispatch jobs (`RFC 2606` unresolvable host).
pub const LOCAL_TARGET: &str = "http://long-runs.invalid/dispatch/long-runs";

/// Service principal id used by local deliveries.
pub const LOCAL_PRINCIPAL: &str = "svc_longrun_local";

/// Poll interval of the local delivery loop (250 ms).
pub const LOCAL_POLL_INTERVAL: Duration = Duration::from_millis(250);

const LOCAL_MAX_DELIVERIES: usize = 1_000;
const OUTBOX_HANDLED: i16 = 1;
const MARK_HANDLED: &str =
    "UPDATE outbox_messages SET status = $2, updated_at = $3 WHERE id = $1 AND status = 0";

/// In-process local delivery state held when `with_local_delivery()` is enabled.
pub(crate) struct LocalDriver {
    app: Option<ApplicationCode>,
    not_before: Mutex<HashMap<String, Timestamp>>,
}

impl LocalDriver {
    pub(crate) fn new(app_name: &str) -> Self {
        Self {
            app: ApplicationCode::new(app_name).ok(),
            not_before: Mutex::new(HashMap::new()),
        }
    }

    pub(crate) async fn poll(&self, runs: &LongRuns) -> Result<usize, LongRunError> {
        let mut delivered = 0_usize;
        for _ in 0..LOCAL_MAX_DELIVERIES {
            let jobs = read_job_rows(runs.inner.db.pool(), true, |target| target == LOCAL_TARGET)
                .await
                .map_err(LongRunError::Database)?;

            let due = {
                let nb = self
                    .not_before
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner);
                first_due(&jobs, runs.inner.clock.now(), &nb).cloned()
            };

            let Some(job) = due else {
                self.forget(&jobs);
                return Ok(delivered);
            };

            self.deliver_one(runs, &job).await?;
            delivered += 1;
        }
        Ok(delivered)
    }

    fn forget(&self, pending: &[OutboxJobRow]) {
        let mut nb = self
            .not_before
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if nb.is_empty() {
            return;
        }
        let still: HashSet<&str> = pending.iter().map(|j| j.id.as_str()).collect();
        nb.retain(|id, _| still.contains(id.as_str()));
    }

    async fn deliver_one(&self, runs: &LongRuns, job: &OutboxJobRow) -> Result<(), LongRunError> {
        let (cx, delivery) = match self.decode(job) {
            Ok(v) => v,
            Err(err) => {
                tracing::error!(
                    job = %job.id,
                    error = %err,
                    "long run: the local driver cannot read a job row; skipped"
                );
                return self.mark_handled(runs, &job.id).await;
            }
        };

        let runs_clone = runs.clone();
        let job_id = job.id.clone();
        let job_code = job.code.clone();
        let disposition = traced_with(
            "dispatch long-runs local",
            SpanKind::Consumer,
            [
                attr_str("fw.dispatch.job_id", job_id),
                attr_str("fw.dispatch.event_type", job_code),
            ],
            |_span| async move { runs_clone.deliver(&cx, delivery).await },
        )
        .await?;

        if let Some(retry_in) = disposition.retry_in {
            let sd = SignedDuration::try_from(retry_in).unwrap_or_default();
            let now = runs.inner.clock.now();
            let next = now.checked_add(sd).unwrap_or(now);
            let mut nb = self
                .not_before
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            nb.insert(job.id.clone(), next);
            return Ok(());
        }

        self.mark_handled(runs, &job.id).await
    }

    fn decode(&self, job: &OutboxJobRow) -> Result<(Context, Delivery), String> {
        let client = ClientId::new(&job.client_code).map_err(|e| e.to_string())?;
        let correlation = CorrelationId::new(&job.correlation_id).map_err(|e| e.to_string())?;
        let cause = CausationId::new(&job.id).map_err(|e| e.to_string())?;
        let execution = ExecutionId::new(&job.id).map_err(|e| e.to_string())?;
        let principal = PrincipalId::new(LOCAL_PRINCIPAL).map_err(|e| e.to_string())?;
        let delivery: Delivery = serde_json::from_str(&job.payload).map_err(|e| e.to_string())?;

        let mut cx = Context::new(client)
            .with_correlation(correlation)
            .with_principal_of_kind(principal, PrincipalKind::Service)
            .with_causation(cause)
            .with_execution(execution);
        if let Some(ref app) = self.app {
            cx = cx.with_application(app.clone());
        }
        Ok((cx, delivery))
    }

    async fn mark_handled(&self, runs: &LongRuns, job_id: &str) -> Result<(), LongRunError> {
        {
            let mut nb = self
                .not_before
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            nb.remove(job_id);
        }
        sqlx::query(MARK_HANDLED)
            .bind(job_id)
            .bind(OUTBOX_HANDLED)
            .bind(PgTimestamptz(runs.inner.clock.now()))
            .execute(runs.inner.db.pool())
            .await
            .map_err(|e| LongRunError::Database(e.to_string()))?;
        Ok(())
    }
}

impl LongRuns {
    /// Runs one poll pass of the local driver when built with `with_local_delivery()`.
    /// Returns `Ok(0)` when local delivery is not enabled.
    ///
    /// # Errors
    ///
    /// Returns [`LongRunError`] on database failure during polling or delivery.
    pub async fn poll_local(&self) -> Result<usize, LongRunError> {
        match &self.inner.local_driver {
            Some(driver) => driver.poll(self).await,
            None => Ok(0),
        }
    }
}
