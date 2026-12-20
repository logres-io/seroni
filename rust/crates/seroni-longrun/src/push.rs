//! Optional push integration (`long-run.changed`, contract §10): a run's progress is published
//! through the service's push module, as `PUSH` rows of the outbox written in the step's own
//! transaction (push contract section 18).

use std::fmt;
use std::time::Duration;

use jiff::Timestamp;
use serde::Serialize;
use seroni_core::Context;
use seroni_db::{PgTimestamptz, Tx};
use seroni_push::{Pushes, check_topic};
use seroni_usecase::Push;

use crate::record::{MARK_PUSHED, Record, State};

/// Push event type published whenever a run changes state or reports throttled progress.
pub const PUSH_TYPE: &str = "long-run.changed";

/// Topic segment placeholder for runs started without a principal (never matches any user's
/// `{principal}` subscription pattern).
const NO_PRINCIPAL: &str = "_";

/// Push topic pattern letting each signed-in principal subscribe to runs it started:
/// `{application}:long-run:{principal}:{run}`.
#[must_use]
pub fn own_topic_pattern(application: &str) -> String {
    format!("{application}:long-run:{{principal}}:{{run}}")
}

/// Push topic pattern letting holders of `read_all` subscribe to every run of their client:
/// `{application}:long-run:{owner}:{run}`.
#[must_use]
pub fn any_topic_pattern(application: &str) -> String {
    format!("{application}:long-run:{{owner}}:{{run}}")
}

/// Push backend wired into [`crate::LongRuns`]: the service's [`Pushes`].
#[derive(Clone)]
pub struct LongRunPushes {
    pushes: Pushes,
}

impl fmt::Debug for LongRunPushes {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LongRunPushes")
            .field("application", &self.pushes.application())
            .finish()
    }
}

impl LongRunPushes {
    /// Publishes `long-run.changed` notifications through `pushes`: `PUSH` rows written inside
    /// each step transaction, delivered by the Logres push gateway once it commits.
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

    /// Computes the concrete topic for a run, or `None` if the principal id cannot form a valid
    /// push topic segment.
    #[must_use]
    pub(crate) fn topic_for(&self, principal: Option<&str>, run_id: &str) -> Option<String> {
        let principal_seg = principal.filter(|s| !s.is_empty()).unwrap_or(NO_PRINCIPAL);
        let topic = format!(
            "{}:long-run:{principal_seg}:{run_id}",
            self.pushes.application()
        );
        check_topic(&topic).ok()?;
        Some(topic)
    }
}

#[derive(Serialize)]
struct PushData<'a> {
    id: &'a str,
    kind: &'a str,
    state: State,
    done: i64,
    total: i64,
    steps: i32,
}

/// Writes a throttled or state-change push inside `tx` and updates `progress_pushed_at`. The push
/// is sent only if `tx` commits.
pub(crate) async fn write_push(
    pushes: Option<&LongRunPushes>,
    push_interval: Duration,
    tx: &mut Tx,
    cx: &Context,
    rec: &Record,
    now: Timestamp,
    always: bool,
) -> Result<(), String> {
    let Some(pushes) = pushes else {
        return Ok(());
    };
    let Some(topic) = pushes.topic_for(rec.principal.as_deref(), &rec.id) else {
        return Ok(());
    };
    if !always && let Some(last_pushed) = rec.pushed_at {
        let elapsed = now.duration_since(last_pushed);
        let interval = jiff::SignedDuration::try_from(push_interval).unwrap_or_default();
        if elapsed < interval {
            return Ok(());
        }
    }

    let data = PushData {
        id: &rec.id,
        kind: &rec.kind,
        state: rec.state,
        done: rec.done,
        total: rec.total,
        steps: rec.steps,
    };
    let raw_json =
        serde_json::to_string(&data).map_err(|e| format!("longrun: encode push data: {e}"))?;

    let push = Push::from_json_text(topic, PUSH_TYPE, &raw_json);
    pushes
        .pushes
        .publish(tx, cx, push)
        .await
        .map_err(|e| format!("longrun: write push: {e}"))?;

    sqlx::query(MARK_PUSHED)
        .bind(&rec.id)
        .bind(&rec.client)
        .bind(PgTimestamptz(now))
        .execute(tx.conn())
        .await
        .map_err(|e| format!("longrun: update progress_pushed_at: {e}"))?;

    Ok(())
}
