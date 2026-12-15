//! Deterministic test stand-in for the FlowCatalyst platform (`docs/contracts/long-running-operations.md` §14).
//!
//! Reads dispatch jobs of long-running operations from `outbox_messages` and delivers them
//! directly to [`LongRuns::deliver`] according to the injected [`Clock`], without running the
//! local background driver.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use jiff::{SignedDuration, Timestamp};
use seroni_core::{ClientId, Clock, Context, CorrelationId, PrincipalId};
use seroni_db::Db;

use crate::jobrows::{OutboxJobRow, first_due, read_job_rows};
use crate::module::{LongRunError, LongRuns};
use crate::receiver::ENDPOINT_NAME;
use crate::start::Delivery;
use crate::worker::Disposition;

/// Service principal id used by [`LongRunTestPlatform`] deliveries.
pub const SERVICE_PRINCIPAL: &str = "svc_longruntest";

const MAX_DELIVERIES: usize = 10_000;

/// One dispatch job of a long-running operation as read from `outbox_messages`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TestJob {
    /// Outbox row id (the dispatch job id).
    pub id: String,
    /// Dispatch code (`{application}:long-run:{kind}`).
    pub code: String,
    /// Target URL (`.../dispatch/long-runs`).
    pub target_url: String,
    /// Client code named on the job.
    pub client: ClientId,
    /// Correlation id carried by the job.
    pub correlation_id: String,
    /// Decoded delivery payload.
    pub delivery: Delivery,
    /// Scheduled delivery instant (`None` for immediate).
    pub scheduled_for: Option<Timestamp>,
    /// Optional message group (`None` for deadline timers).
    pub message_group: Option<String>,
}

/// Deterministic in-process test driver standing in for the FlowCatalyst platform (matching Go's
/// `longruntest.Platform`).
#[derive(Debug)]
pub struct LongRunTestPlatform {
    runs: LongRuns,
    db: Db,
    clock: Arc<dyn Clock>,
    done: HashSet<String>,
    not_before: HashMap<String, Timestamp>,
}

impl LongRunTestPlatform {
    /// Creates a test platform delivering `outbox_messages` jobs targeting `/dispatch/long-runs`
    /// to `runs` according to `clock`.
    #[must_use]
    pub fn new(runs: LongRuns, db: Db, clock: Arc<dyn Clock>) -> Self {
        Self {
            runs,
            db,
            clock,
            done: HashSet::new(),
            not_before: HashMap::new(),
        }
    }

    async fn pending_rows(&self) -> Result<Vec<OutboxJobRow>, LongRunError> {
        let suffix = format!("/dispatch/{ENDPOINT_NAME}");
        let all = read_job_rows(self.db.pool(), false, |target| target.ends_with(&suffix))
            .await
            .map_err(LongRunError::Database)?;
        Ok(all
            .into_iter()
            .filter(|r| !self.done.contains(&r.id))
            .collect())
    }

    /// Returns every unacknowledged long-run dispatch job currently in `outbox_messages`, in
    /// insertion order.
    ///
    /// # Errors
    ///
    /// Returns [`LongRunError`] on database or payload decoding failure.
    pub async fn jobs(&self) -> Result<Vec<TestJob>, LongRunError> {
        let rows = self.pending_rows().await?;
        rows.into_iter().map(job_from_row).collect()
    }

    /// Builds the delivery [`Context`] for `job` (the job's client, correlation id, and
    /// [`SERVICE_PRINCIPAL`]).
    #[must_use]
    pub fn context(&self, job: &TestJob) -> Context {
        #[expect(
            clippy::expect_used,
            reason = "SERVICE_PRINCIPAL is a valid non-blank principal"
        )]
        let principal = PrincipalId::new(SERVICE_PRINCIPAL).expect("valid test principal");
        let mut cx = Context::service(job.client.clone(), principal);
        if let Ok(corr) = CorrelationId::new(&job.correlation_id) {
            cx = cx.with_correlation(corr);
        }
        cx
    }

    /// Delivers `job` to [`LongRuns::deliver`] immediately (regardless of `scheduled_for`) and
    /// returns the module's [`Disposition`].
    ///
    /// # Errors
    ///
    /// Returns [`LongRunError`] if delivery fails with a transient database/internal error (the
    /// job remains unacknowledged).
    pub async fn deliver(&mut self, job: &TestJob) -> Result<Disposition, LongRunError> {
        let cx = self.context(job);
        let disp = self.runs.deliver(&cx, job.delivery.clone()).await?;
        if let Some(delay) = disp.retry_in {
            let sd = SignedDuration::try_from(delay).unwrap_or_default();
            let now = self.clock.now();
            self.not_before
                .insert(job.id.clone(), now.checked_add(sd).unwrap_or(now));
        } else {
            self.done.insert(job.id.clone());
            self.not_before.remove(&job.id);
        }
        Ok(disp)
    }

    /// Delivers every due job (by `clock.now()`) and any follow-up jobs they enqueue until no
    /// job is currently due. Returns the number of deliveries performed.
    ///
    /// # Errors
    ///
    /// Returns [`LongRunError`] on DB/delivery failure or if deliveries exceed 10,000 without
    /// coming to rest.
    pub async fn run(&mut self) -> Result<usize, LongRunError> {
        let mut count = 0_usize;
        while count < MAX_DELIVERIES {
            let rows = self.pending_rows().await?;
            let Some(row) = first_due(&rows, self.clock.now(), &self.not_before).cloned() else {
                return Ok(count);
            };
            let job = job_from_row(row)?;
            self.deliver(&job).await?;
            count += 1;
        }
        Err(LongRunError::Internal(
            "longruntest: the runs did not come to rest: a step keeps continuing, or a job is deferred without end".to_owned(),
        ))
    }
}

fn job_from_row(row: OutboxJobRow) -> Result<TestJob, LongRunError> {
    let client = ClientId::new(&row.client_code).map_err(|e| {
        LongRunError::Internal(format!(
            "longruntest: outbox row {} names invalid client '{}': {e}",
            row.id, row.client_code
        ))
    })?;
    let delivery: Delivery = serde_json::from_str(&row.payload).map_err(|e| {
        LongRunError::Internal(format!(
            "longruntest: outbox row {} invalid delivery payload: {e}",
            row.id
        ))
    })?;
    Ok(TestJob {
        id: row.id,
        code: row.code,
        target_url: row.target_url,
        client,
        correlation_id: row.correlation_id,
        delivery,
        scheduled_for: row.scheduled_for,
        message_group: row.message_group,
    })
}
