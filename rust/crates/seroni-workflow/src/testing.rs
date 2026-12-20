//! Deterministic in-process test platform for durable workflows (`WorkflowTestPlatform`).

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use jiff::{SignedDuration, Timestamp};
use serde_json::Value;
use seroni_core::{
    ClientId, Clock, Context, CorrelationId, ExecutionId, PrincipalId, parse_instant,
};
use sqlx::Row;

use crate::{ENDPOINT_NAME, WorkflowDelivery, WorkflowDisposition, WorkflowError, Workflows};

const MAX_DELIVERIES: usize = 10_000;

/// One pending workflow dispatch job in `outbox_messages`.
#[derive(Debug, Clone)]
pub struct PendingJob {
    /// Outbox row id.
    pub id: String,
    /// Dispatch job code (`{app}:workflow:{kind}`).
    pub code: String,
    /// Target URL.
    pub target_url: String,
    /// Client code.
    pub client_code: String,
    /// Correlation id.
    pub correlation_id: String,
    /// Parsed workflow delivery payload.
    pub delivery: WorkflowDelivery,
    /// Scheduled delivery instant, if delayed.
    pub scheduled_for: Option<Timestamp>,
    /// Message group (must be `None` for workflow jobs).
    pub message_group: Option<String>,
}

/// Stands in for the FlowCatalyst platform in tests: reads workflow dispatch jobs from
/// `outbox_messages` and delivers every due job as the injected [`Clock`] advances.
pub struct WorkflowTestPlatform {
    workflows: Workflows,
    clock: Arc<dyn Clock>,
    done: HashSet<String>,
    not_before: HashMap<String, Timestamp>,
}

impl WorkflowTestPlatform {
    /// Creates a new test platform bound to `workflows` and `clock`.
    #[must_use]
    pub fn new(workflows: Workflows, clock: Arc<dyn Clock>) -> Self {
        Self {
            workflows,
            clock,
            done: HashSet::new(),
            not_before: HashMap::new(),
        }
    }

    /// Lists all undelivered workflow dispatch jobs currently in `outbox_messages`.
    ///
    /// # Errors
    ///
    /// Returns [`WorkflowError`] if querying or decoding outbox rows fails.
    pub async fn jobs(&self) -> Result<Vec<PendingJob>, WorkflowError> {
        let rows = sqlx::query(
            "SELECT id, payload FROM outbox_messages WHERE type = 'DISPATCH_JOB' ORDER BY id",
        )
        .fetch_all(self.workflows.db().pool())
        .await?;
        let suffix = format!("/dispatch/{ENDPOINT_NAME}");
        let mut out = Vec::new();
        for row in rows {
            let id: String = row.try_get(0)?;
            if self.done.contains(&id) {
                continue;
            }
            let payload_str: String = row.try_get(1)?;
            let item: Value = serde_json::from_str(&payload_str)
                .map_err(|e| WorkflowError::Payload(e.to_string()))?;
            let target = item.get("targetUrl").and_then(Value::as_str).unwrap_or("");
            if !target.ends_with(&suffix) {
                continue;
            }
            let scheduled_for = item
                .get("scheduledFor")
                .and_then(Value::as_str)
                .and_then(|s| parse_instant(s).ok());
            let inner_payload = item.get("payload").and_then(Value::as_str).unwrap_or("{}");
            let delivery: WorkflowDelivery = serde_json::from_str(inner_payload)
                .map_err(|e| WorkflowError::Payload(e.to_string()))?;
            out.push(PendingJob {
                id,
                code: item
                    .get("code")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                target_url: target.to_owned(),
                client_code: item
                    .get("clientCode")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                correlation_id: item
                    .get("correlationId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                delivery,
                scheduled_for,
                message_group: item
                    .get("messageGroup")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned),
            });
        }
        Ok(out)
    }

    /// Delivers every due workflow job at or before `clock.now()` until quiescent.
    ///
    /// # Errors
    ///
    /// Returns [`WorkflowError`] if a delivery fails or exceeds the loop safety cap.
    pub async fn run(&mut self) -> Result<usize, WorkflowError> {
        let mut count = 0usize;
        while count < MAX_DELIVERIES {
            let now = self.clock.now();
            let pending = self.jobs().await?;
            let due = pending.into_iter().find(|j| {
                if j.scheduled_for.is_some_and(|at| at > now) {
                    return false;
                }
                if self.not_before.get(&j.id).is_some_and(|nb| *nb > now) {
                    return false;
                }
                true
            });
            let Some(job) = due else {
                return Ok(count);
            };
            let client = ClientId::new(&job.client_code)
                .map_err(|e| WorkflowError::Payload(e.to_string()))?;
            let principal = PrincipalId::new("svc_workflowtest")
                .map_err(|e| WorkflowError::Payload(e.to_string()))?;
            let mut cx = Context::service(client, principal);
            if let Ok(execution) = ExecutionId::new(&job.id) {
                cx = cx.with_execution(execution);
            }
            if let Ok(corr) = CorrelationId::new(&job.correlation_id) {
                cx = cx.with_correlation(corr);
            }
            let out = self.workflows.deliver(&cx, &job.delivery).await?;
            count += 1;
            match out {
                WorkflowDisposition::Ack => {
                    self.done.insert(job.id);
                }
                WorkflowDisposition::Retry(d) => {
                    let sd = SignedDuration::try_from(d).unwrap_or_default();
                    let next = now.checked_add(sd).unwrap_or(now);
                    self.not_before.insert(job.id, next);
                }
            }
        }
        Err(WorkflowError::Conflict(format!(
            "WorkflowTestPlatform exceeded {MAX_DELIVERIES} deliveries"
        )))
    }
}
