//! The SQL of a run's rows.

use std::collections::BTreeMap;

use jiff::Timestamp;
use serde_json::Value;
use seroni_db::PgTimestamptz;
use sqlx::Row;
use sqlx::postgres::PgRow;

use crate::kind::{ErasedWaitSpec, LastError, RunMeta, RunState};
use crate::views::{TransitionView, WaitView};

/// A run's row.
pub(crate) struct RunRow {
    pub(crate) id: String,
    pub(crate) client_id: String,
    pub(crate) workflow: String,
    pub(crate) version: i32,
    pub(crate) state: RunState,
    pub(crate) current_state: String,
    pub(crate) stage: String,
    pub(crate) started_by: Option<String>,
    pub(crate) correlation_id: String,
    pub(crate) dispatch_seq: i64,
    pub(crate) transitions: i32,
    pub(crate) state_attempts: i32,
    pub(crate) wake_at: Option<Timestamp>,
    pub(crate) deadline_at: Option<Timestamp>,
    pub(crate) purge_when_finished: bool,
    pub(crate) created_at: Timestamp,
    pub(crate) started_at: Option<Timestamp>,
    pub(crate) updated_at: Timestamp,
    pub(crate) finished_at: Option<Timestamp>,
    pub(crate) data_json: Option<String>,
    pub(crate) pinned_flags_json: Option<String>,
    pub(crate) error_code: Option<String>,
    pub(crate) error_message: Option<String>,
    pub(crate) cancel_requested_at: Option<Timestamp>,
    pub(crate) cancel_requested_by: Option<String>,
    pub(crate) cancel_reason: Option<String>,
    pub(crate) error_step: Option<String>,
}

pub(crate) async fn load_run_for_update(
    conn: &mut sqlx::PgConnection,
    run_id: &str,
    client_id: &str,
) -> Result<Option<RunRow>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT id, client_id, workflow, version, state, current_state, COALESCE(stage,''), \
         started_by, correlation_id, dispatch_seq, transitions, state_attempts, wake_at, \
         deadline_at, purge_when_finished, created_at, started_at, updated_at, finished_at, \
         data::text, pinned_flags::text, error_code, error_message, \
         cancel_requested_at, cancel_requested_by, cancel_reason, error_step \
         FROM fw_workflow_runs WHERE id = $1 AND client_id = $2 FOR UPDATE",
    )
    .bind(run_id)
    .bind(client_id)
    .fetch_optional(conn)
    .await?;
    row.map(scan_run_row).transpose()
}

pub(crate) async fn load_run(
    conn: &mut sqlx::PgConnection,
    run_id: &str,
    client_id: &str,
) -> Result<Option<RunRow>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT id, client_id, workflow, version, state, current_state, COALESCE(stage,''), \
         started_by, correlation_id, dispatch_seq, transitions, state_attempts, wake_at, \
         deadline_at, purge_when_finished, created_at, started_at, updated_at, finished_at, \
         data::text, pinned_flags::text, error_code, error_message, \
         cancel_requested_at, cancel_requested_by, cancel_reason, error_step \
         FROM fw_workflow_runs WHERE id = $1 AND client_id = $2",
    )
    .bind(run_id)
    .bind(client_id)
    .fetch_optional(conn)
    .await?;
    row.map(scan_run_row).transpose()
}

pub(crate) async fn load_run_any_client(
    conn: &mut sqlx::PgConnection,
    run_id: &str,
) -> Result<Option<RunRow>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT id, client_id, workflow, version, state, current_state, COALESCE(stage,''), \
         started_by, correlation_id, dispatch_seq, transitions, state_attempts, wake_at, \
         deadline_at, purge_when_finished, created_at, started_at, updated_at, finished_at, \
         data::text, pinned_flags::text, error_code, error_message, \
         cancel_requested_at, cancel_requested_by, cancel_reason, error_step \
         FROM fw_workflow_runs WHERE id = $1",
    )
    .bind(run_id)
    .fetch_optional(conn)
    .await?;
    row.map(scan_run_row).transpose()
}

fn scan_run_row(row: PgRow) -> Result<RunRow, sqlx::Error> {
    let state_str: String = row.try_get(4)?;
    let state = RunState::parse_str(&state_str).unwrap_or(RunState::Failed);
    let wake_at: Option<PgTimestamptz> = row.try_get(12)?;
    let deadline_at: Option<PgTimestamptz> = row.try_get(13)?;
    let created_at: PgTimestamptz = row.try_get(15)?;
    let started_at: Option<PgTimestamptz> = row.try_get(16)?;
    let updated_at: PgTimestamptz = row.try_get(17)?;
    let finished_at: Option<PgTimestamptz> = row.try_get(18)?;
    let cancel_requested_at: Option<PgTimestamptz> = row.try_get(23)?;
    Ok(RunRow {
        id: row.try_get(0)?,
        client_id: row.try_get(1)?,
        workflow: row.try_get(2)?,
        version: row.try_get(3)?,
        state,
        current_state: row.try_get(5)?,
        stage: row.try_get(6)?,
        started_by: row.try_get(7)?,
        correlation_id: row.try_get(8)?,
        dispatch_seq: i64::from(row.try_get::<i32, _>(9)?),
        transitions: row.try_get(10)?,
        state_attempts: row.try_get(11)?,
        wake_at: wake_at.map(|t| t.0),
        deadline_at: deadline_at.map(|t| t.0),
        purge_when_finished: row.try_get(14)?,
        created_at: created_at.0,
        started_at: started_at.map(|t| t.0),
        updated_at: updated_at.0,
        finished_at: finished_at.map(|t| t.0),
        data_json: row.try_get(19)?,
        pinned_flags_json: row.try_get(20)?,
        error_code: row.try_get(21)?,
        error_message: row.try_get(22)?,
        cancel_requested_at: cancel_requested_at.map(|t| t.0),
        cancel_requested_by: row.try_get(24)?,
        cancel_reason: row.try_get(25)?,
        error_step: row.try_get(26)?,
    })
}

pub(crate) async fn load_attributes(
    conn: &mut sqlx::PgConnection,
    run_id: &str,
    client_id: &str,
) -> Result<BTreeMap<String, String>, sqlx::Error> {
    let rows = sqlx::query(
        "SELECT name, value FROM fw_workflow_attributes WHERE run_id = $1 AND client_id = $2 ORDER BY name ASC",
    )
    .bind(run_id)
    .bind(client_id)
    .fetch_all(conn)
    .await?;
    let mut out = BTreeMap::new();
    for r in rows {
        out.insert(r.try_get(0)?, r.try_get(1)?);
    }
    Ok(out)
}

pub(crate) async fn load_waits(
    conn: &mut sqlx::PgConnection,
    run_id: &str,
    client_id: &str,
) -> Result<Vec<WaitView>, sqlx::Error> {
    let rows = sqlx::query(
        "SELECT token, state_name, waiting, timeout_at, assignee_role, assignee_principal, label, created_at \
         FROM fw_workflow_waits WHERE run_id = $1 AND client_id = $2 ORDER BY created_at ASC",
    )
    .bind(run_id)
    .bind(client_id)
    .fetch_all(conn)
    .await?;
    let mut out = Vec::with_capacity(rows.len());
    for r in rows {
        let timeout_at: Option<PgTimestamptz> = r.try_get(3)?;
        let created_at: PgTimestamptz = r.try_get(7)?;
        out.push(WaitView {
            token: r.try_get(0)?,
            state_name: r.try_get(1)?,
            waiting: r.try_get(2)?,
            timeout_at: timeout_at.map(|t| seroni_core::instant_text(t.0)),
            assignee_role: r.try_get(4)?,
            assignee_principal: r.try_get(5)?,
            label: r.try_get(6)?,
            created_at: seroni_core::instant_text(created_at.0),
        });
    }
    Ok(out)
}

pub(crate) async fn load_transitions(
    conn: &mut sqlx::PgConnection,
    run_id: &str,
    client_id: &str,
) -> Result<Vec<TransitionView>, sqlx::Error> {
    let rows = sqlx::query(
        "SELECT seq, state_name, state_kind, outcome, next_state, signal_token, attempts, \
         error_code, error_message, actor_id, started_at, finished_at, duration_ms \
         FROM fw_workflow_transitions WHERE run_id = $1 AND client_id = $2 ORDER BY seq ASC",
    )
    .bind(run_id)
    .bind(client_id)
    .fetch_all(conn)
    .await?;
    let mut out = Vec::with_capacity(rows.len());
    for r in rows {
        let started_at: PgTimestamptz = r.try_get(10)?;
        let finished_at: PgTimestamptz = r.try_get(11)?;
        out.push(TransitionView {
            seq: i64::from(r.try_get::<i32, _>(0)?),
            state_name: r.try_get(1)?,
            state_kind: r.try_get(2)?,
            outcome: r.try_get(3)?,
            next_state: r.try_get(4)?,
            signal_token: r.try_get(5)?,
            attempts: r.try_get(6)?,
            error_code: r.try_get(7)?,
            error_message: r.try_get(8)?,
            actor_id: r.try_get(9)?,
            started_at: seroni_core::instant_text(started_at.0),
            finished_at: seroni_core::instant_text(finished_at.0),
            duration_ms: r.try_get(12)?,
        });
    }
    Ok(out)
}

pub(crate) async fn claim_buffered_resume(
    conn: &mut sqlx::PgConnection,
    run_id: &str,
    client_id: &str,
    token: &str,
    now: Timestamp,
) -> Result<Option<(Value, Option<String>)>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT seq, payload::text, resumed_by FROM fw_workflow_resumes \
         WHERE run_id = $1 AND client_id = $2 AND token = $3 AND consumed_at IS NULL \
         ORDER BY seq ASC LIMIT 1 FOR UPDATE",
    )
    .bind(run_id)
    .bind(client_id)
    .bind(token)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let seq: i64 = row.try_get(0)?;
    let payload_text: Option<String> = row.try_get(1)?;
    let resumed_by: Option<String> = row.try_get(2)?;
    sqlx::query(
        "UPDATE fw_workflow_resumes SET consumed_at = $1 WHERE run_id = $2 AND token = $3 AND seq = $4",
    )
    .bind(PgTimestamptz(now))
    .bind(run_id)
    .bind(token)
    .bind(seq)
    .execute(&mut *conn)
    .await?;
    let val = payload_text
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or(Value::Null);
    Ok(Some((val, resumed_by)))
}

/// Ends the run's current wait: by default releases every token of the wait and discards every
/// other signal stored for those tokens on this run; for a wait that keeps its tokens, leaves them
/// with the run (`waiting = false`) and keeps their stored signals for the next visit.
pub(crate) async fn end_wait(
    conn: &mut sqlx::PgConnection,
    run_id: &str,
    client_id: &str,
    wait_spec: &ErasedWaitSpec,
    now: Timestamp,
) -> Result<(), sqlx::Error> {
    let tokens: Vec<String> = wait_spec.branches.iter().map(|b| b.token.clone()).collect();
    if wait_spec.keep_tokens {
        sqlx::query(
            "UPDATE fw_workflow_waits SET waiting = false, timeout_at = NULL, \
             assignee_role = NULL, assignee_principal = NULL, label = NULL \
             WHERE run_id = $1 AND client_id = $2 AND (waiting = true OR token = ANY($3))",
        )
        .bind(run_id)
        .bind(client_id)
        .bind(&tokens)
        .execute(conn)
        .await?;
        return Ok(());
    }
    let released: Vec<String> = sqlx::query_scalar(
        "DELETE FROM fw_workflow_waits \
         WHERE run_id = $1 AND client_id = $2 AND (waiting = true OR token = ANY($3)) \
         RETURNING token",
    )
    .bind(run_id)
    .bind(client_id)
    .bind(&tokens)
    .fetch_all(&mut *conn)
    .await?;
    let mut discard = tokens;
    discard.extend(released);
    sqlx::query(
        "UPDATE fw_workflow_resumes SET consumed_at = $1 \
         WHERE run_id = $2 AND client_id = $3 AND token = ANY($4) AND consumed_at IS NULL",
    )
    .bind(PgTimestamptz(now))
    .bind(run_id)
    .bind(client_id)
    .bind(&discard)
    .execute(conn)
    .await?;
    Ok(())
}

pub(crate) async fn upsert_attribute(
    conn: &mut sqlx::PgConnection,
    run_id: &str,
    name: &str,
    client_id: &str,
    value: &str,
    now: Timestamp,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO fw_workflow_attributes (run_id, name, client_id, value, updated_at) \
         VALUES ($1, $2, $3, $4, $5) \
         ON CONFLICT (run_id, name) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at",
    )
    .bind(run_id)
    .bind(name)
    .bind(client_id)
    .bind(value)
    .bind(PgTimestamptz(now))
    .execute(conn)
    .await?;
    Ok(())
}

pub(crate) async fn mark_running(
    conn: &mut sqlx::PgConnection,
    rec: &RunRow,
    now: Timestamp,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE fw_workflow_runs SET state = 'RUNNING', wake_at = NULL, \
         started_at = COALESCE(started_at, $1), updated_at = $1 WHERE id = $2 AND client_id = $3",
    )
    .bind(PgTimestamptz(now))
    .bind(&rec.id)
    .bind(&rec.client_id)
    .execute(conn)
    .await?;
    Ok(())
}

pub(crate) async fn update_dispatch_seq(
    conn: &mut sqlx::PgConnection,
    run_id: &str,
    client_id: &str,
    seq: i64,
    now: Timestamp,
) -> Result<(), sqlx::Error> {
    let seq_i32 = i32::try_from(seq).unwrap_or(i32::MAX);
    sqlx::query(
        "UPDATE fw_workflow_runs SET dispatch_seq = $1, updated_at = $2 WHERE id = $3 AND client_id = $4",
    )
    .bind(seq_i32)
    .bind(PgTimestamptz(now))
    .bind(run_id)
    .bind(client_id)
    .execute(conn)
    .await?;
    Ok(())
}

/// One row of a run's ledger, but for the run it belongs to and its number.
pub(crate) struct LedgerRow<'a> {
    pub(crate) state_name: &'a str,
    pub(crate) state_kind: &'a str,
    pub(crate) outcome: &'a str,
    pub(crate) next_state: Option<&'a str>,
    pub(crate) signal_token: Option<&'a str>,
    pub(crate) attempts: i32,
    pub(crate) error_code: Option<&'a str>,
    pub(crate) error_message: Option<&'a str>,
    pub(crate) actor_id: Option<&'a str>,
    pub(crate) started_at: Timestamp,
    pub(crate) finished_at: Timestamp,
}

impl<'a> LedgerRow<'a> {
    /// A row of a first attempt with nothing else to tell.
    pub(crate) const fn new(
        state_name: &'a str,
        state_kind: &'a str,
        outcome: &'a str,
        started_at: Timestamp,
        finished_at: Timestamp,
    ) -> Self {
        Self {
            state_name,
            state_kind,
            outcome,
            next_state: None,
            signal_token: None,
            attempts: 1,
            error_code: None,
            error_message: None,
            actor_id: None,
            started_at,
            finished_at,
        }
    }
}

/// Inserts `row` as number `rec.transitions` of the run's ledger.
pub(crate) async fn insert_transition(
    conn: &mut sqlx::PgConnection,
    rec: &RunRow,
    row: LedgerRow<'_>,
) -> Result<(), sqlx::Error> {
    let took = row.finished_at.duration_since(row.started_at).as_millis();
    sqlx::query(
        "INSERT INTO fw_workflow_transitions (\
            run_id, seq, client_id, state_name, state_kind, outcome, next_state, \
            signal_token, attempts, error_code, error_message, actor_id, started_at, \
            finished_at, duration_ms\
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)",
    )
    .bind(&rec.id)
    .bind(rec.transitions)
    .bind(&rec.client_id)
    .bind(row.state_name)
    .bind(row.state_kind)
    .bind(row.outcome)
    .bind(row.next_state)
    .bind(row.signal_token)
    .bind(row.attempts)
    .bind(row.error_code)
    .bind(row.error_message)
    .bind(row.actor_id)
    .bind(PgTimestamptz(row.started_at))
    .bind(PgTimestamptz(row.finished_at))
    .bind(i64::try_from(took.max(0)).unwrap_or(i64::MAX))
    .execute(conn)
    .await?;
    Ok(())
}

/// The key of the advisory lock that serialises the turns of a run, held until the transaction
/// ends.
fn lock_key(run_id: &str) -> String {
    format!("fw_wf:{run_id}")
}

pub(crate) async fn try_run_lock(
    conn: &mut sqlx::PgConnection,
    run_id: &str,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar("SELECT pg_try_advisory_xact_lock(hashtext($1))")
        .bind(lock_key(run_id))
        .fetch_one(conn)
        .await
}

pub(crate) async fn take_run_lock(
    conn: &mut sqlx::PgConnection,
    run_id: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1))")
        .bind(lock_key(run_id))
        .execute(conn)
        .await?;
    Ok(())
}

/// The run's workflow and current state, read without locking its row.
pub(crate) async fn position(
    conn: &mut sqlx::PgConnection,
    run_id: &str,
    client_id: &str,
) -> Result<Option<(String, String)>, sqlx::Error> {
    sqlx::query_as(
        "SELECT workflow, current_state FROM fw_workflow_runs WHERE id = $1 AND client_id = $2",
    )
    .bind(run_id)
    .bind(client_id)
    .fetch_optional(conn)
    .await
}

/// Locks the rows of every token the run holds.
pub(crate) async fn lock_waits(
    conn: &mut sqlx::PgConnection,
    run_id: &str,
    client_id: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "SELECT token FROM fw_workflow_waits WHERE run_id = $1 AND client_id = $2 \
         ORDER BY token FOR UPDATE",
    )
    .bind(run_id)
    .bind(client_id)
    .execute(conn)
    .await?;
    Ok(())
}

pub(crate) fn build_meta(rec: &RunRow, now: Timestamp, attrs: BTreeMap<String, String>) -> RunMeta {
    let pinned_flags = rec
        .pinned_flags_json
        .as_deref()
        .and_then(|s| serde_json::from_str::<BTreeMap<String, Value>>(s).ok())
        .unwrap_or_default();
    let last_error = rec
        .error_code
        .as_deref()
        .filter(|c| !c.is_empty())
        .zip(rec.error_step.as_deref())
        .map(|(code, step)| LastError {
            state: step.to_owned(),
            code: code.to_owned(),
            message: rec.error_message.clone().unwrap_or_default(),
        });
    RunMeta {
        id: rec.id.clone(),
        workflow: rec.workflow.clone(),
        version: rec.version,
        state: rec.current_state.clone(),
        started_by: rec.started_by.clone().unwrap_or_default(),
        transitions: rec.transitions,
        now,
        created_at: rec.created_at,
        pinned_flags,
        last_error,
        attributes: attrs,
    }
}
