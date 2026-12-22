//! The repair pass: finds runs whose wake-up was lost and advances them (contract section 7,
//! "Repair loop", and 7a).

use jiff::{SignedDuration, Timestamp};
use seroni_core::{ClientId, Context, CorrelationId, PrincipalId};
use seroni_db::PgTimestamptz;

use crate::engine::{WorkflowDelivery, WorkflowError, Workflows};
use crate::kind::MAX_STEP_TIMEOUT;

/// Principal id under which the repair loop advances runs.
const REPAIR_PRINCIPAL: &str = "svc_workflow_repair";
const REPAIR_PAGE: i64 = 100;

// $1: now less the grace; $2: that less the longest time a step may take, before which a RUNNING
// run may still be at work; $3: the last run of the page before.
const SELECT_STRANDED: &str = "\
    SELECT r.id, r.client_id, r.workflow, r.correlation_id, r.dispatch_seq, r.deadline_at \
    FROM fw_workflow_runs r \
    WHERE r.state IN ('QUEUED','RUNNING','SLEEPING','WAITING','RETRYING') AND r.id > $3 AND ( \
        (r.state IN ('SLEEPING','WAITING','RETRYING') AND r.wake_at < $1) \
        OR r.deadline_at < $1 \
        OR (r.state = 'QUEUED' AND r.created_at < $1) \
        OR (r.state = 'RUNNING' AND r.updated_at < $2) \
        OR (r.state = 'WAITING' AND EXISTS ( \
            SELECT 1 FROM fw_workflow_waits w JOIN fw_workflow_resumes s \
              ON s.run_id = w.run_id AND s.token = w.token \
            WHERE w.run_id = r.id AND w.waiting AND s.consumed_at IS NULL AND s.created_at < $1)) \
    ) ORDER BY r.id LIMIT $4";

#[derive(sqlx::FromRow)]
struct Stranded {
    id: String,
    client_id: String,
    workflow: String,
    correlation_id: String,
    dispatch_seq: i32,
    deadline_at: Option<PgTimestamptz>,
}

impl Workflows {
    /// Runs one pass of the repair loop now and returns how many runs it advanced. In normal
    /// operation it finds none: every run found is one whose dispatch job was lost, so each is
    /// counted in `fw_workflow_repaired_total` and logged at WARN. A run that cannot be advanced
    /// does not keep the pass from the next one.
    ///
    /// [`WorkflowModule`](crate::WorkflowModule) runs it every `workflow.repair-interval`.
    ///
    /// # Errors
    ///
    /// When the runs cannot be read, or when any run could not be advanced (after the others were).
    pub async fn repair(&self) -> Result<usize, WorkflowError> {
        let now = self.inner.clock.now();
        let before = |d: SignedDuration, t: Timestamp| t.checked_sub(d).unwrap_or(t);
        let overdue = before(self.inner.config.repair_grace, now);
        let idle = before(MAX_STEP_TIMEOUT, overdue);
        let mut repaired = 0;
        let mut failed = Vec::new();
        let mut after = String::new();
        loop {
            let page: Vec<Stranded> = sqlx::query_as(SELECT_STRANDED)
                .bind(PgTimestamptz(overdue))
                .bind(PgTimestamptz(idle))
                .bind(&after)
                .bind(REPAIR_PAGE)
                .fetch_all(self.inner.db.pool())
                .await?;
            let Some(last) = page.last() else {
                break;
            };
            after.clone_from(&last.id);
            for run in &page {
                match self.repair_one(run, now).await {
                    Ok(true) => {
                        repaired += 1;
                        tracing::warn!(
                            run = %run.id,
                            workflow = %run.workflow,
                            "workflow repaired: a stranded run was advanced (its dispatch job may have been lost)"
                        );
                        self.inner.count_repaired(&run.workflow);
                    }
                    Ok(false) => {}
                    Err(error) => {
                        tracing::warn!(
                            run = %run.id,
                            workflow = %run.workflow,
                            %error,
                            "workflow repair could not advance a stranded run; the next pass tries again"
                        );
                        failed.push(format!("run {}: {error}", run.id));
                    }
                }
            }
        }
        if failed.is_empty() {
            Ok(repaired)
        } else {
            Err(WorkflowError::Repair(failed.join("; ")))
        }
    }

    async fn repair_one(&self, run: &Stranded, now: Timestamp) -> Result<bool, WorkflowError> {
        let client =
            ClientId::new(&run.client_id).map_err(|e| WorkflowError::Conflict(e.to_string()))?;
        let principal = PrincipalId::new(REPAIR_PRINCIPAL)
            .map_err(|e| WorkflowError::Conflict(e.to_string()))?;
        let mut cx = Context::service(client, principal);
        if let Ok(correlation) = CorrelationId::new(&run.correlation_id) {
            cx = cx.with_correlation(correlation);
        }
        let deadline = run.deadline_at.as_ref().is_some_and(|d| now >= d.0);
        let delivery = WorkflowDelivery {
            run: run.id.clone(),
            seq: if deadline {
                0
            } else {
                i64::from(run.dispatch_seq)
            },
            deadline,
        };
        self.advance(&cx, &delivery)
            .await
            .map(|(_, changed)| changed)
    }
}
