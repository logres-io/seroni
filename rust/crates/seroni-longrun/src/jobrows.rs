//! Internal outbox `DISPATCH_JOB` reader shared by the local driver (`local.rs`) and the test
//! platform (`testing.rs`).

use std::collections::HashMap;

use jiff::Timestamp;
use serde::Deserialize;
use seroni_core::parse_instant;
use sqlx::{PgPool, Row};

const SELECT_ALL: &str =
    "SELECT id, payload FROM outbox_messages WHERE type = 'DISPATCH_JOB' ORDER BY id";
const SELECT_PENDING: &str = "SELECT id, payload FROM outbox_messages WHERE type = 'DISPATCH_JOB' AND status = 0 ORDER BY id";

/// One `DISPATCH_JOB` row read back from `outbox_messages`.
#[derive(Debug, Clone)]
pub(crate) struct OutboxJobRow {
    pub(crate) id: String,
    pub(crate) code: String,
    pub(crate) target_url: String,
    pub(crate) client_code: String,
    pub(crate) correlation_id: String,
    pub(crate) payload: String,
    pub(crate) message_group: Option<String>,
    pub(crate) scheduled_for: Option<Timestamp>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BatchItem {
    #[serde(default)]
    code: String,
    #[serde(default)]
    target_url: String,
    #[serde(default)]
    payload: String,
    #[serde(default)]
    correlation_id: String,
    #[serde(default)]
    client_code: String,
    #[serde(default)]
    message_group: Option<String>,
    #[serde(default)]
    scheduled_for: Option<String>,
}

pub(crate) async fn read_job_rows(
    pool: &PgPool,
    pending_only: bool,
    keep_target: impl Fn(&str) -> bool,
) -> Result<Vec<OutboxJobRow>, String> {
    let sql = if pending_only {
        SELECT_PENDING
    } else {
        SELECT_ALL
    };
    let rows = sqlx::query(sql)
        .fetch_all(pool)
        .await
        .map_err(|e| format!("read outbox dispatch jobs: {e}"))?;

    let mut out = Vec::new();
    for row in rows {
        let id: String = row
            .try_get("id")
            .map_err(|e| format!("outbox row id: {e}"))?;
        let payload: String = row
            .try_get("payload")
            .map_err(|e| format!("outbox row {id} payload: {e}"))?;
        let item: BatchItem =
            serde_json::from_str(&payload).map_err(|e| format!("outbox row {id}: {e}"))?;
        if !keep_target(&item.target_url) {
            continue;
        }
        let scheduled_for = match item.scheduled_for.as_deref().filter(|s| !s.is_empty()) {
            Some(text) => Some(
                parse_instant(text)
                    .map_err(|e| format!("outbox row {id}: scheduledFor '{text}': {e}"))?,
            ),
            None => None,
        };
        out.push(OutboxJobRow {
            id,
            code: item.code,
            target_url: item.target_url,
            client_code: item.client_code,
            correlation_id: item.correlation_id,
            payload: item.payload,
            message_group: item.message_group.filter(|s| !s.is_empty()),
            scheduled_for,
        });
    }
    Ok(out)
}

/// Returns the first job due at `now` (neither `scheduled_for` nor `not_before` is in the future).
pub(crate) fn first_due<'a>(
    jobs: &'a [OutboxJobRow],
    now: Timestamp,
    not_before: &HashMap<String, Timestamp>,
) -> Option<&'a OutboxJobRow> {
    jobs.iter().find(|job| {
        let sched_blocked = job.scheduled_for.is_some_and(|t| t > now);
        let defer_blocked = not_before.get(&job.id).is_some_and(|&t| t > now);
        !sched_blocked && !defer_blocked
    })
}
