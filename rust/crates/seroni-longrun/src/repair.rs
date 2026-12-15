//! Overdue-run repair loop (`docs/contracts/long-running-operations.md` §9.1).

use std::time::Duration;

use jiff::{SignedDuration, Timestamp};
use seroni_core::{ClientId, Context, CorrelationId, PrincipalId};
use seroni_db::PgTimestamptz;
use seroni_locks::LockName;
use seroni_trace::{SpanKind, attr_str, traced_with};
use sqlx::Row;

use crate::module::{LongRunError, LongRuns};
use crate::record::SELECT_OVERDUE;
use crate::start::Delivery;

/// Background loop name (health check `background:long-runs-repair`).
pub const REPAIR_LOOP_NAME: &str = "long-runs-repair";

/// Service lock name gating the repair loop when `seroni-locks` is supplied.
pub const REPAIR_LOCK_NAME: LockName = LockName::of("fw-long-runs-repair");

/// Principal id under which the repair loop ends overdue runs.
pub const REPAIR_PRINCIPAL: &str = "svc_longrun_repair";

/// Lease duration held by the repair loop lock.
pub(crate) const REPAIR_LEASE: Duration = Duration::from_secs(5 * 60);

/// Maximum initial delay before the first repair pass after start-up.
pub(crate) const REPAIR_FIRST_DELAY: Duration = Duration::from_secs(60);

const REPAIR_PAGE: i64 = 100;

struct OverdueRun {
    id: String,
    client: String,
    kind: String,
    correlation: String,
}

impl LongRuns {
    /// Runs one pass of the repair loop now (contract §9.1) and returns how many overdue runs
    /// were ended.
    ///
    /// Finds active (`QUEUED` or `RUNNING`) runs whose `deadline_at < now - repair_grace` and
    /// delivers each its deadline timer (`{"run": id, "deadline": true}`), so every ending goes
    /// through the single worker path (`FAILED` / `TIMED_OUT`, push, `Ended` event, metrics).
    /// Each repaired run increments `fw_longrun_repaired_total{kind}` and logs at `WARN`.
    ///
    /// # Errors
    ///
    /// Returns [`LongRunError`] if querying overdue runs or repairing any run failed.
    pub async fn repair(&self) -> Result<usize, LongRunError> {
        let grace = SignedDuration::try_from(self.inner.repair_grace).unwrap_or_default();
        let now = self.inner.clock.now();
        let before = now.checked_sub(grace).unwrap_or(now);

        let mut repaired = 0_usize;
        let mut after = String::new();
        let mut failures: Vec<String> = Vec::new();

        loop {
            let page = self.overdue_page(before, &after).await?;
            let count = page.len();
            for item in page {
                after = item.id.clone();
                match self.repair_one(&item).await {
                    Ok(true) => repaired += 1,
                    Ok(false) => {}
                    Err(e) => failures.push(format!("run {}: {e}", item.id)),
                }
            }
            if i64::try_from(count).unwrap_or(0) < REPAIR_PAGE {
                break;
            }
        }

        if failures.is_empty() {
            Ok(repaired)
        } else {
            Err(LongRunError::Internal(failures.join("; ")))
        }
    }

    async fn overdue_page(
        &self,
        before: Timestamp,
        after: &str,
    ) -> Result<Vec<OverdueRun>, LongRunError> {
        let rows = sqlx::query(SELECT_OVERDUE)
            .bind(PgTimestamptz(before))
            .bind(after)
            .bind(REPAIR_PAGE)
            .fetch_all(self.inner.db.pool())
            .await
            .map_err(|e| LongRunError::Database(e.to_string()))?;

        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            out.push(OverdueRun {
                id: row
                    .try_get("id")
                    .map_err(|e| LongRunError::Database(e.to_string()))?,
                client: row
                    .try_get("client_id")
                    .map_err(|e| LongRunError::Database(e.to_string()))?,
                kind: row
                    .try_get("kind")
                    .map_err(|e| LongRunError::Database(e.to_string()))?,
                correlation: row
                    .try_get("correlation_id")
                    .map_err(|e| LongRunError::Database(e.to_string()))?,
            });
        }
        Ok(out)
    }

    async fn repair_one(&self, item: &OverdueRun) -> Result<bool, LongRunError> {
        let client = ClientId::new(&item.client)
            .map_err(|e| LongRunError::Internal(format!("invalid client_id: {e}")))?;
        let principal = PrincipalId::new(REPAIR_PRINCIPAL)
            .map_err(|e| LongRunError::Internal(format!("invalid repair principal: {e}")))?;
        let mut cx = Context::service(client, principal);
        if let Ok(corr) = CorrelationId::new(&item.correlation) {
            cx = cx.with_correlation(corr);
        }

        let runs = self.clone();
        let run_id = item.id.clone();
        let kind = item.kind.clone();
        let turn = traced_with(
            "long-run repair",
            SpanKind::Internal,
            [
                attr_str("fw.longrun.id", run_id.clone()),
                attr_str("fw.longrun.kind", kind.clone()),
            ],
            |_span| async move {
                runs.deliver_turn(
                    &cx,
                    Delivery {
                        run: run_id,
                        seq: 0,
                        deadline: true,
                    },
                )
                .await
            },
        )
        .await;

        let turn = match turn {
            Ok(t) => t,
            Err(e) => {
                tracing::warn!(
                    run = %item.id,
                    kind = %item.kind,
                    error = %e,
                    "long run: the repair loop could not end an overdue run; it is tried at the next pass"
                );
                return Err(e);
            }
        };

        if !turn.ended {
            return Ok(false);
        }

        self.inner.inc_repaired(&item.kind);
        tracing::warn!(
            run = %item.id,
            kind = %item.kind,
            "long run repaired: nothing had ended it at its deadline, so its dispatch jobs were lost"
        );
        Ok(true)
    }
}
