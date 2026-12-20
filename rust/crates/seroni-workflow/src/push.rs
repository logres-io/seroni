//! Optional push integration (`workflow.changed`, contract section 9): a run's progress is
//! published through the service's push module, as `PUSH` rows of the outbox written in the
//! transaction of the transition they report (push contract section 18). The data never holds a
//! run's input, data or output.

use std::fmt;

use jiff::{SignedDuration, Timestamp};
use serde::Serialize;
use seroni_core::Context;
use seroni_db::{PgTimestamptz, Tx};
use seroni_push::{Pushes, check_topic};
use seroni_usecase::Push;

use crate::engine::WorkflowError;
use crate::kind::RunState;

/// Push event type published when a workflow run advances or ends.
pub const PUSH_TYPE: &str = "workflow.changed";

/// Push backend wired into [`crate::Workflows`] with [`crate::Workflows::with_pushes`]: the
/// service's [`Pushes`].
#[derive(Clone)]
pub struct WorkflowPushes {
    pushes: Pushes,
}

impl fmt::Debug for WorkflowPushes {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WorkflowPushes")
            .field("application", &self.pushes.application())
            .finish()
    }
}

impl WorkflowPushes {
    /// Publishes `workflow.changed` notifications through `pushes`: `PUSH` rows written inside
    /// each transition's transaction, delivered by the Logres push gateway once it commits.
    #[must_use]
    pub fn new(pushes: &Pushes) -> Self {
        Self {
            pushes: pushes.clone(),
        }
    }

    /// Returns the push application code.
    #[must_use]
    pub fn application(&self) -> &str {
        self.pushes.application()
    }

    /// The topic of a run, `{application}:workflow:{run_id}`, or `None` when the id cannot form a
    /// valid topic.
    fn topic_for(&self, run_id: &str) -> Option<String> {
        let topic = format!("{}:workflow:{run_id}", self.pushes.application());
        check_topic(&topic).ok()?;
        Some(topic)
    }
}

/// What a push reports of a run after a transition.
pub(crate) struct Change<'a> {
    pub(crate) run_id: &'a str,
    pub(crate) client_id: &'a str,
    pub(crate) workflow: &'a str,
    pub(crate) state: RunState,
    pub(crate) current_state: &'a str,
    pub(crate) stage: &'a str,
    pub(crate) transitions: i32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PushData<'a> {
    id: &'a str,
    workflow: &'a str,
    state: RunState,
    current_state: &'a str,
    #[serde(skip_serializing_if = "str::is_empty")]
    stage: &'a str,
    transitions: i32,
}

/// Writes the push of a transition inside `tx` and sets `progress_pushed_at`; the push is sent
/// only if `tx` commits. With `always` false the push is skipped when the run's last push is less
/// than `interval` old. A service built without a handle writes nothing.
pub(crate) async fn write_push(
    pushes: Option<&WorkflowPushes>,
    interval: SignedDuration,
    tx: &mut Tx,
    cx: &Context,
    change: &Change<'_>,
    now: Timestamp,
    always: bool,
) -> Result<(), WorkflowError> {
    let Some(pushes) = pushes else {
        return Ok(());
    };
    let Some(topic) = pushes.topic_for(change.run_id) else {
        return Ok(());
    };
    if !always {
        let last: Option<PgTimestamptz> = sqlx::query_scalar(
            "SELECT progress_pushed_at FROM fw_workflow_runs WHERE id = $1 AND client_id = $2",
        )
        .bind(change.run_id)
        .bind(change.client_id)
        .fetch_optional(tx.conn())
        .await?
        .flatten();
        if let Some(PgTimestamptz(last)) = last
            && now.duration_since(last) < interval
        {
            return Ok(());
        }
    }

    let data = PushData {
        id: change.run_id,
        workflow: change.workflow,
        state: change.state,
        current_state: change.current_state,
        stage: change.stage,
        transitions: change.transitions,
    };
    let raw = serde_json::to_string(&data).map_err(|e| WorkflowError::Payload(e.to_string()))?;
    pushes
        .pushes
        .publish(tx, cx, Push::from_json_text(topic, PUSH_TYPE, &raw))
        .await
        .map_err(|e| WorkflowError::Push(e.to_string()))?;

    sqlx::query(
        "UPDATE fw_workflow_runs SET progress_pushed_at = $3 WHERE id = $1 AND client_id = $2",
    )
    .bind(change.run_id)
    .bind(change.client_id)
    .bind(PgTimestamptz(now))
    .execute(tx.conn())
    .await?;
    Ok(())
}
