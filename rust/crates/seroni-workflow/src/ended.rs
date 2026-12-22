//! The `{application}:workflow:run:ended` event, written in the transaction that ends the run.

use jiff::Timestamp;
use serde::Serialize;
use serde_json::Value;
use seroni_core::{Context, Ids};
use seroni_db::{PgTimestamptz, Tx, number_placeholders};
use seroni_usecase::{INSERT_SQL, PLATFORM_CLIENT};

use crate::engine::WorkflowError;
use crate::kind::RunState;
use crate::store::RunRow;
use crate::views::WorkflowEnded;

#[derive(Serialize)]
struct EndedContextEntry<'a> {
    key: &'a str,
    value: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EndedEventOutboxPayload<'a> {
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
    context_data: Vec<EndedContextEntry<'a>>,
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn emit_ended_event(
    tx: &mut Tx,
    ids: &Ids,
    application: &str,
    run_cx: &Context,
    rec: &RunRow,
    terminal_state: RunState,
    error_code: Option<&str>,
    now: Timestamp,
) -> Result<(), WorkflowError> {
    let event_type = format!("{application}:workflow:run:ended");
    let source = format!("{application}:workflow");
    let subject = format!("workflow.run.{}", rec.id);
    let message_group = format!("workflow:run:{}", rec.id);
    let event_id = ids.generate();

    let data = serde_json::to_string(&WorkflowEnded {
        id: rec.id.clone(),
        workflow: rec.workflow.clone(),
        version: rec.version,
        state: terminal_state.as_str().to_owned(),
        current_state: rec.current_state.clone(),
        error_code: error_code.map(str::to_owned),
        started_by: rec.started_by.clone(),
        created_at: seroni_core::instant_text(rec.created_at),
        started_at: rec.started_at.map(seroni_core::instant_text),
        finished_at: seroni_core::instant_text(now),
    })
    .map_err(|e| WorkflowError::Payload(format!("encode WorkflowEnded: {e}")))?;

    let mut context_data = Vec::new();
    if let Some(p) = run_cx.principal() {
        context_data.push(EndedContextEntry {
            key: "principalId",
            value: p.as_str(),
        });
    }
    if let Some(e) = run_cx.execution() {
        context_data.push(EndedContextEntry {
            key: "executionId",
            value: e.as_str(),
        });
    }

    let client = run_cx.client().as_str();
    let client_code = (client != PLATFORM_CLIENT).then_some(client);

    let payload = serde_json::to_string(&EndedEventOutboxPayload {
        spec_version: "1.0",
        event_type: &event_type,
        source: &source,
        subject: &subject,
        data,
        correlation_id: run_cx.correlation().as_str(),
        causation_id: run_cx.causation().map(seroni_core::CausationId::as_str),
        deduplication_id: &event_id,
        message_group: &message_group,
        client_code,
        context_data,
    })
    .map_err(|e| WorkflowError::Payload(format!("encode WorkflowEnded outbox payload: {e}")))?;

    let size = i32::try_from(payload.len())
        .map_err(|e| WorkflowError::Payload(format!("WorkflowEnded size overflow: {e}")))?;
    let headers: Option<Value> =
        seroni_trace::current().map(|sc| seroni_trace::outbox_headers(&sc));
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
        .await?;
    Ok(())
}
