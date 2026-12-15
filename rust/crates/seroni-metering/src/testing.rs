//! Test helpers for applications using `seroni-metering`: [`TestMeteringPlatform`] (in-process
//! stand-in for `POST /api/usage/check`) and [`recorded`] (reads `USAGE` outbox rows back from
//! PostgreSQL).

use std::collections::HashMap;
use std::fmt;
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use seroni_core::BoxFuture;
use tokio::time;

#[cfg(feature = "postgres")]
use jiff::Timestamp;
#[cfg(feature = "postgres")]
use serde::Deserialize;
#[cfg(feature = "postgres")]
use seroni_core::parse_instant;
#[cfg(feature = "postgres")]
use sqlx::PgPool;

#[cfg(feature = "postgres")]
use crate::error::MeteringError;
use crate::error::PlatformCheckError;
use crate::platform::{CheckQuestion, CheckReply, MeteringPlatform};

#[derive(Default)]
struct State {
    disabled: bool,
    answers: HashMap<(String, String), CheckReply>,
    failure: Option<PlatformCheckError>,
    delay: Option<Duration>,
    questions: Vec<CheckQuestion>,
}

/// Stand-in [`MeteringPlatform`] for tests.
///
/// Every check returns [`CheckReply::unlimited`] unless [`Self::answer`] configured a reply for
/// `(client, meter)` or [`Self::fail`] set an error. Safe for concurrent use.
pub struct TestMeteringPlatform {
    application: String,
    state: Mutex<State>,
}

impl fmt::Debug for TestMeteringPlatform {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TestMeteringPlatform")
            .field("application", &self.application)
            .finish_non_exhaustive()
    }
}

impl TestMeteringPlatform {
    /// Creates an enabled stand-in for `application` (first segment of its meters).
    #[must_use]
    pub fn new(application: impl Into<String>) -> Self {
        Self {
            application: application.into(),
            state: Mutex::new(State::default()),
        }
    }

    /// Marks the stand-in disabled so [`crate::MeteringDriver::Platform`] refuses start-up.
    pub fn disable(&self) {
        self.state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .disabled = true;
    }

    /// Re-enables the stand-in.
    pub fn enable(&self) {
        self.state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .disabled = false;
    }

    /// Sets the reply returned for subsequent checks matching `(client, meter)`.
    pub fn answer(&self, client: impl Into<String>, meter: impl Into<String>, reply: CheckReply) {
        self.state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .answers
            .insert((client.into(), meter.into()), reply);
    }

    /// Makes all subsequent checks fail with `err` (or succeed again when `None`).
    pub fn fail(&self, err: Option<PlatformCheckError>) {
        self.state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .failure = err;
    }

    /// Adds an artificial delay before answering checks (useful for testing
    /// `metering.check.timeout`).
    pub fn set_delay(&self, delay: Option<Duration>) {
        self.state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .delay = delay;
    }

    /// Returns every [`CheckQuestion`] received so far, in order (cached hits ask nothing).
    #[must_use]
    pub fn questions(&self) -> Vec<CheckQuestion> {
        self.state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .questions
            .clone()
    }

    /// Clears recorded questions.
    pub fn clear_questions(&self) {
        self.state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .questions
            .clear();
    }
}

impl MeteringPlatform for TestMeteringPlatform {
    fn application(&self) -> &str {
        &self.application
    }

    fn enabled(&self) -> bool {
        !self
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .disabled
    }

    fn check<'a>(
        &'a self,
        question: &'a CheckQuestion,
        _timeout: Duration,
    ) -> BoxFuture<'a, Result<CheckReply, PlatformCheckError>> {
        Box::pin(async move {
            let delay = self
                .state
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .delay;
            if let Some(d) = delay {
                time::sleep(d).await;
            }
            let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            state.questions.push(question.clone());
            if let Some(err) = &state.failure {
                return Err(err.clone());
            }
            Ok(state
                .answers
                .get(&(question.client_code.clone(), question.meter.clone()))
                .cloned()
                .unwrap_or_else(CheckReply::unlimited))
        })
    }
}

/// One `USAGE` row read back from `outbox_messages` via [`recorded`].
#[cfg(feature = "postgres")]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordedUsage {
    /// Outbox row id (also the entry's deduplication id on the platform).
    pub id: String,
    /// Declared meter code from the JSON payload.
    pub meter: String,
    /// Quantity from the JSON payload.
    pub quantity: i64,
    /// Instant from the JSON payload (`occurredAt`).
    pub occurred_at: Timestamp,
    /// Client code from the JSON payload (`clientCode`).
    pub client_code: String,
    /// Correlation id from the JSON payload (`correlationId`).
    pub correlation_id: String,
    /// Optional reference from the JSON payload (`reference`).
    pub reference: Option<String>,
    /// Value of the `outbox_messages.client_id` column.
    pub client_id: String,
    /// Value of the `outbox_messages.status` column.
    pub status: i16,
    /// Exact raw JSON payload stored in `outbox_messages.payload`.
    pub payload: String,
}

#[cfg(feature = "postgres")]
#[derive(sqlx::FromRow)]
struct UsageOutboxRow {
    id: String,
    client_id: String,
    status: i16,
    payload: String,
}

#[cfg(feature = "postgres")]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ParsedUsagePayload {
    meter: String,
    quantity: i64,
    occurred_at: String,
    client_code: String,
    correlation_id: String,
    #[serde(default)]
    reference: Option<String>,
}

/// Reads every `USAGE` row from `outbox_messages` in creation order (delivered or not).
///
/// # Errors
///
/// Returns [`MeteringError::Database`] on SQL failure or [`MeteringError::Serialization`] if a
/// stored row's JSON payload cannot be parsed.
#[cfg(feature = "postgres")]
pub async fn recorded(pool: &PgPool) -> Result<Vec<RecordedUsage>, MeteringError> {
    let rows: Vec<UsageOutboxRow> = sqlx::query_as(
        "SELECT id, COALESCE(client_id, '') AS client_id, status, payload \
         FROM outbox_messages WHERE type = 'USAGE' ORDER BY created_at, id",
    )
    .fetch_all(pool)
    .await
    .map_err(|e| MeteringError::Database(e.to_string()))?;

    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let parsed: ParsedUsagePayload = serde_json::from_str(&row.payload).map_err(|e| {
            MeteringError::Serialization(format!("USAGE row '{}' cannot be read: {e}", row.id))
        })?;
        let occurred_at = parse_instant(&parsed.occurred_at).map_err(|e| {
            MeteringError::Serialization(format!(
                "USAGE row '{}' has invalid occurredAt '{}': {e}",
                row.id, parsed.occurred_at
            ))
        })?;
        out.push(RecordedUsage {
            id: row.id,
            meter: parsed.meter,
            quantity: parsed.quantity,
            occurred_at,
            client_code: parsed.client_code,
            correlation_id: parsed.correlation_id,
            reference: parsed.reference,
            client_id: row.client_id,
            status: row.status,
            payload: row.payload,
        });
    }
    Ok(out)
}
