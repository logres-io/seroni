//! Optional push integration (`long-run.changed`, contract §10).

use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use jiff::Timestamp;
use serde::Serialize;
use seroni_core::Context;
use seroni_db::{PgTimestamptz, Tx};
use seroni_push::{OutboxRow, PostgresPushLog, PushHub, validate_topic};
use seroni_usecase::{OutboxWriter, Push as OutboxPush, Sink};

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

/// Push backend wired into [`crate::LongRuns`].
#[derive(Clone)]
pub struct LongRunPushes {
    application: String,
    driver: PushDriver,
}

#[derive(Clone)]
enum PushDriver {
    /// Broadcasts via `PushHub` after the PostgreSQL transaction commits.
    Hub(Arc<PushHub>),
    /// Appends inside the PostgreSQL transaction via `PostgresPushLog`, optionally also
    /// broadcasting to a `PushHub` after commit.
    Postgres {
        log: Arc<PostgresPushLog>,
        hub: Option<Arc<PushHub>>,
    },
    /// Writes `PUSH` rows into `outbox_messages` inside the transaction (`push.driver=platform`).
    Platform,
}

impl fmt::Debug for LongRunPushes {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let driver_name = match &self.driver {
            PushDriver::Hub(_) => "hub",
            PushDriver::Postgres { .. } => "postgres",
            PushDriver::Platform => "platform",
        };
        f.debug_struct("LongRunPushes")
            .field("application", &self.application)
            .field("driver", &driver_name)
            .finish()
    }
}

impl LongRunPushes {
    /// Publishes `long-run.changed` notifications via an in-process [`PushHub`] immediately after
    /// each step transaction commits.
    #[must_use]
    pub fn hub(application: impl Into<String>, hub: Arc<PushHub>) -> Self {
        Self {
            application: application.into(),
            driver: PushDriver::Hub(hub),
        }
    }

    /// Appends `long-run.changed` entries directly into [`PostgresPushLog`] inside each step
    /// transaction.
    #[must_use]
    pub fn postgres(application: impl Into<String>, log: Arc<PostgresPushLog>) -> Self {
        Self {
            application: application.into(),
            driver: PushDriver::Postgres { log, hub: None },
        }
    }

    /// Also broadcasts committed pushes to a [`PushHub`] when using [`Self::postgres`].
    #[must_use]
    pub fn with_hub(mut self, hub: Arc<PushHub>) -> Self {
        if let PushDriver::Postgres { log, .. } = self.driver {
            self.driver = PushDriver::Postgres {
                log,
                hub: Some(hub),
            };
        }
        self
    }

    /// Writes `PUSH` rows into `outbox_messages` inside each step transaction (platform push
    /// driver).
    #[must_use]
    pub fn platform(application: impl Into<String>) -> Self {
        Self {
            application: application.into(),
            driver: PushDriver::Platform,
        }
    }

    /// Returns the push application code.
    #[must_use]
    pub fn application(&self) -> &str {
        &self.application
    }

    /// Computes the concrete topic for a run, or `None` if the principal id cannot form a valid
    /// push topic segment.
    #[must_use]
    pub(crate) fn topic_for(&self, principal: Option<&str>, run_id: &str) -> Option<String> {
        let principal_seg = principal.filter(|s| !s.is_empty()).unwrap_or(NO_PRINCIPAL);
        let topic = format!("{}:long-run:{principal_seg}:{run_id}", self.application);
        validate_topic(&topic).ok()?;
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

/// A deferred post-commit push broadcast (used for `PushHub` so rolled-back transactions never
/// emit pushes).
pub(crate) struct PendingPush {
    hub: Arc<PushHub>,
    topic: String,
    client: String,
    raw_json: String,
}

impl PendingPush {
    pub(crate) async fn broadcast(self) {
        if let Err(err) = self
            .hub
            .publish(&self.topic, PUSH_TYPE, Some(&self.client), &self.raw_json)
            .await
        {
            tracing::warn!(topic = %self.topic, error = %err, "long run: post-commit push broadcast failed");
        }
    }
}

/// Writes a throttled or state-change push inside `tx` and updates `progress_pushed_at`.
/// Returns an optional [`PendingPush`] to broadcast only after `tx.commit()` succeeds.
#[expect(clippy::too_many_arguments, reason = "internal push write helper")]
pub(crate) async fn write_push(
    pushes: Option<&LongRunPushes>,
    outbox: &OutboxWriter,
    push_interval: Duration,
    tx: &mut Tx,
    cx: &Context,
    rec: &Record,
    now: Timestamp,
    always: bool,
) -> Result<Option<PendingPush>, String> {
    let Some(pushes) = pushes else {
        return Ok(None);
    };
    let Some(topic) = pushes.topic_for(rec.principal.as_deref(), &rec.id) else {
        return Ok(None);
    };
    if !always && let Some(last_pushed) = rec.pushed_at {
        let elapsed = now.duration_since(last_pushed);
        let interval = jiff::SignedDuration::try_from(push_interval).unwrap_or_default();
        if elapsed < interval {
            return Ok(None);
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

    let post_commit = match &pushes.driver {
        PushDriver::Hub(hub) => Some(PendingPush {
            hub: Arc::clone(hub),
            topic: topic.clone(),
            client: rec.client.clone(),
            raw_json,
        }),
        PushDriver::Postgres { log, hub } => {
            let row = OutboxRow {
                id: 0,
                topic: topic.clone(),
                event_type: PUSH_TYPE.to_owned(),
                client: Some(rec.client.clone()),
                data: raw_json.clone(),
                created_at: now,
            };
            log.append_in_tx(tx.conn(), &[row], now)
                .await
                .map_err(|e| format!("longrun: append push log: {e}"))?;
            hub.as_ref().map(|h| PendingPush {
                hub: Arc::clone(h),
                topic: topic.clone(),
                client: rec.client.clone(),
                raw_json,
            })
        }
        PushDriver::Platform => {
            let p = OutboxPush::from_json_text(topic, PUSH_TYPE, &raw_json);
            outbox
                .write_pushes(tx, cx, &[p])
                .await
                .map_err(|e| format!("longrun: write platform push: {e}"))?;
            None
        }
    };

    sqlx::query(MARK_PUSHED)
        .bind(&rec.id)
        .bind(&rec.client)
        .bind(PgTimestamptz(now))
        .execute(tx.conn())
        .await
        .map_err(|e| format!("longrun: update progress_pushed_at: {e}"))?;

    Ok(post_commit)
}
