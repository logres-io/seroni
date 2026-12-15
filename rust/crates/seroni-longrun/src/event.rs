//! Terminal run-ended domain event (`{application}:long-run:run:ended`, contract §10a).

use jiff::Timestamp;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use seroni_core::{Context, CorrelationId, Ids};
use seroni_db::{PgTimestamptz, Tx, number_placeholders};
use seroni_trace::{current, outbox_headers};
use seroni_usecase::{INSERT_SQL, PLATFORM_CLIENT};

use crate::record::{Record, State};

/// Human-readable event type name synced to the platform.
pub const ENDED_EVENT_NAME: &str = "Long run ended";

/// Event type description synced to the platform.
pub const ENDED_EVENT_DESCRIPTION: &str = "A long-running operation reached a terminal state: \
    SUCCEEDED, FAILED or CANCELLED. The data names the run, its kind, its state, the error code \
    of a failed run, who started it and the instants; never its parameters, checkpoint, result or \
    error message.";

/// Returns the event type code written when a run ends: `{application}:long-run:run:ended`
/// (contract §10a).
#[must_use]
pub fn ended_type(application: &str) -> String {
    format!("{application}:long-run:run:ended")
}

/// Data payload of the `{application}:long-run:run:ended` event (contract §10a).
///
/// Written to `outbox_messages` inside the transaction that makes the terminal transition.
/// Carries only ids, state, optional failure code, and timestamps — never parameters,
/// checkpoint, progress detail, result, or error message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Ended {
    /// Run id (`run_<TSID>`).
    pub id: String,
    /// Kind name.
    pub kind: String,
    /// Terminal state (`SUCCEEDED`, `FAILED`, or `CANCELLED`).
    pub state: State,
    /// Failure code for `FAILED` runs (e.g. `TIMED_OUT`, `STEP_FAILED`, or application code).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    /// Principal id that started the run, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_by: Option<String>,
    /// When the run was started.
    #[serde(with = "seroni_core::instant_serde")]
    pub created_at: Timestamp,
    /// When the first delivery reached the run, if any.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "seroni_core::instant_serde::option"
    )]
    pub started_at: Option<Timestamp>,
    /// When the run reached its terminal state.
    #[serde(with = "seroni_core::instant_serde")]
    pub finished_at: Timestamp,
}

#[derive(Serialize)]
struct ContextEntry<'a> {
    key: &'a str,
    value: &'a str,
}

/// SDK-compatible `CreateEventDto` matching `seroni-usecase`'s `OutboxWriter::event_row` key order.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EventOutboxPayload<'a> {
    spec_version: &'a str,
    #[serde(rename = "type")]
    event_type: &'a str,
    source: &'a str,
    subject: &'a str,
    data: String,
    correlation_id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    causation_id: Option<&'a str>,
    deduplication_id: &'a str,
    message_group: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    client_code: Option<&'a str>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    context_data: Vec<ContextEntry<'a>>,
}

/// Writes the `{application}:long-run:run:ended` `EVENT` row to `outbox_messages` inside `tx`.
pub(crate) async fn emit_ended(
    tx: &mut Tx,
    ids: &Ids,
    application: &str,
    delivery_cx: &Context,
    rec: &Record,
    error_code: Option<&str>,
    now: Timestamp,
) -> Result<(), String> {
    let cx = match CorrelationId::new(&rec.correlation) {
        Ok(c) => delivery_cx.clone().with_correlation(c),
        Err(_) => delivery_cx.clone(),
    };

    let event_type = ended_type(application);
    let source = format!("{application}:long-run");
    let subject = format!("long-run.run.{}", rec.id);
    let message_group = format!("long-run:run:{}", rec.id);
    let event_id = ids.generate();

    let data = serde_json::to_string(&Ended {
        id: rec.id.clone(),
        kind: rec.kind.clone(),
        state: rec.state,
        error_code: error_code.filter(|s| !s.is_empty()).map(ToOwned::to_owned),
        started_by: rec
            .principal
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned),
        created_at: rec.created_at,
        started_at: rec.started_at,
        finished_at: now,
    })
    .map_err(|e| format!("longrun: encode Ended event data: {e}"))?;

    let mut context_data = Vec::new();
    if let Some(p) = cx.principal() {
        context_data.push(ContextEntry {
            key: "principalId",
            value: p.as_str(),
        });
    }
    if let Some(e) = cx.execution() {
        context_data.push(ContextEntry {
            key: "executionId",
            value: e.as_str(),
        });
    }

    let client = cx.client().as_str();
    let client_code = (client != PLATFORM_CLIENT).then_some(client);

    let payload = serde_json::to_string(&EventOutboxPayload {
        spec_version: "1.0",
        event_type: &event_type,
        source: &source,
        subject: &subject,
        data,
        correlation_id: cx.correlation().as_str(),
        causation_id: cx.causation().map(|c| c.as_str()),
        deduplication_id: &event_id,
        message_group: &message_group,
        client_code,
        context_data,
    })
    .map_err(|e| format!("longrun: encode Ended outbox payload: {e}"))?;

    let size = i32::try_from(payload.len())
        .map_err(|e| format!("longrun: Ended payload size overflow: {e}"))?;
    let headers: Option<Value> = current().map(|sc| outbox_headers(&sc));
    let insert_sql = number_placeholders(INSERT_SQL);
    let ts = PgTimestamptz(now);

    sqlx::query(&insert_sql)
        .bind(&event_id)
        .bind("EVENT")
        .bind(Some(message_group.as_str()))
        .bind(&payload)
        .bind(0_i16)
        .bind(ts)
        .bind(ts)
        .bind(client)
        .bind(size)
        .bind(headers.as_ref())
        .execute(tx.conn())
        .await
        .map_err(|e| format!("longrun: insert Ended outbox event: {e}"))?;

    Ok(())
}
