//! What starting, resuming and cancelling a run write in the caller's transaction.

use std::error::Error as StdError;
use std::fmt::{Display, Formatter, Result as FmtResult};

use seroni_core::{Context, PrincipalId};
use seroni_db::{PgTimestamptz, Tx};
use seroni_usecase::{ErrorCode, Sink, UseCaseError};
use sqlx::Row;

use crate::engine::{
    CODE_ALREADY_ACTIVE, CODE_LIMIT, CODE_TOKEN_IN_USE, CODE_WAIT_NOT_FOUND, StartOptions,
    WorkflowsInner,
};
use crate::kind::WorkflowDef;
use crate::store::{load_run, update_dispatch_seq, upsert_attribute};

#[derive(Debug)]
struct StringErr(String);

impl Display for StringErr {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        f.write_str(&self.0)
    }
}

impl StdError for StringErr {}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn insert_run_in_tx(
    inner: &WorkflowsInner,
    tx: &mut Tx,
    cx: &Context,
    def: &WorkflowDef,
    run_id: &str,
    input_json: &str,
    data_json: &str,
    flags_json: Option<&str>,
    options: &StartOptions,
) -> Result<(), UseCaseError> {
    let now = inner.clock.now();
    let client = cx.client().as_str();

    if let Some(uk) = &options.unique_key {
        let res = sqlx::query(
            "INSERT INTO fw_workflow_unique_keys (client_id, workflow, unique_key, run_id, created_at) \
             VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING",
        )
        .bind(client)
        .bind(&def.name)
        .bind(uk)
        .bind(run_id)
        .bind(PgTimestamptz(now))
        .execute(tx.conn())
        .await
        .map_err(UseCaseError::failure)?;
        if res.rows_affected() == 0 {
            if options.unique_skip_if_active {
                return Ok(());
            }
            return Err(UseCaseError::business_rule(
                ErrorCode::of(CODE_ALREADY_ACTIVE),
                "An active workflow run already exists for this unique key.",
            ));
        }
    }

    if def.max_active > 0 {
        let active: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM fw_workflow_runs WHERE client_id = $1 AND workflow = $2 \
             AND state IN ('QUEUED','RUNNING','SLEEPING','WAITING','RETRYING')",
        )
        .bind(client)
        .bind(&def.name)
        .fetch_one(tx.conn())
        .await
        .map_err(UseCaseError::failure)?;
        if active >= i64::from(def.max_active) {
            return Err(UseCaseError::business_rule(
                ErrorCode::of(CODE_LIMIT),
                "Maximum active workflow runs reached for this workflow.",
            ));
        }
    }

    let deadline = options
        .run_timeout
        .or(def.time_limit)
        .and_then(|d| now.checked_add(d).ok());
    let stage = def
        .states
        .get(&def.initial_state)
        .map(|s| s.options.stage.as_str())
        .unwrap_or("");
    let principal = cx.principal().map(PrincipalId::as_str);

    sqlx::query(
        "INSERT INTO fw_workflow_runs (\
            id, client_id, workflow, version, state, current_state, stage, started_by, \
            correlation_id, dispatch_seq, created_at, updated_at, deadline_at, \
            purge_when_finished, input, data, pinned_flags\
        ) VALUES ($1, $2, $3, $4, 'QUEUED', $5, NULLIF($6, ''), $7, $8, 1, $9, $9, $10, $11, $12::jsonb, $13::jsonb, $14::jsonb)",
    )
    .bind(run_id)
    .bind(client)
    .bind(&def.name)
    .bind(def.version)
    .bind(&def.initial_state)
    .bind(stage)
    .bind(principal)
    .bind(cx.correlation().as_str())
    .bind(PgTimestamptz(now))
    .bind(deadline.map(PgTimestamptz))
    .bind(def.purge_when_finished)
    .bind(input_json)
    .bind(data_json)
    .bind(flags_json)
    .execute(tx.conn())
    .await
    .map_err(UseCaseError::failure)?;

    for tok in &options.claims {
        let res = sqlx::query(
            "INSERT INTO fw_workflow_waits (client_id, token, run_id, waiting, created_at) \
             VALUES ($1, $2, $3, false, $4) ON CONFLICT DO NOTHING",
        )
        .bind(client)
        .bind(tok)
        .bind(run_id)
        .bind(PgTimestamptz(now))
        .execute(tx.conn())
        .await
        .map_err(UseCaseError::failure)?;
        if res.rows_affected() == 0 {
            return Err(UseCaseError::business_rule(
                ErrorCode::of(CODE_TOKEN_IN_USE),
                "Another active workflow already owns this wait token.",
            ));
        }
    }

    for (k, v) in &options.attrs {
        upsert_attribute(tx.conn(), run_id, k, client, v, now)
            .await
            .map_err(UseCaseError::failure)?;
    }

    let mut jobs = Vec::with_capacity(2);
    jobs.push(
        inner
            .wake_job(&def.name, run_id, 1, None)
            .map_err(|e| UseCaseError::failure(StringErr(e.to_string())))?,
    );
    if let Some(dl) = deadline {
        jobs.push(
            inner
                .deadline_job(&def.name, run_id, inner.hop_time(now, dl))
                .map_err(|e| UseCaseError::failure(StringErr(e.to_string())))?,
        );
    }
    inner
        .outbox
        .write_dispatch_jobs(tx, cx, &jobs)
        .await
        .map_err(|e| UseCaseError::failure(StringErr(e.to_string())))?;
    Ok(())
}

pub(crate) async fn deliver_signal_in_tx(
    inner: &WorkflowsInner,
    tx: &mut Tx,
    cx: &Context,
    raw_token: &str,
    payload_json: &str,
    require_active: bool,
) -> Result<(), UseCaseError> {
    let now = inner.clock.now();
    let client = cx.client().as_str();
    // Locked, because whether the run waits decides whether to wake it: a run entering this wait
    // holds the row, and this then reads what it committed.
    let row = sqlx::query(
        "SELECT run_id, waiting FROM fw_workflow_waits WHERE client_id = $1 AND token = $2 \
         FOR UPDATE",
    )
    .bind(client)
    .bind(raw_token)
    .fetch_optional(tx.conn())
    .await
    .map_err(UseCaseError::failure)?;

    let Some(row) = row else {
        if require_active {
            return Err(UseCaseError::not_found(
                ErrorCode::of(CODE_WAIT_NOT_FOUND),
                "No active workflow run is waiting on this token.",
            ));
        }
        return Ok(());
    };
    let run_id: String = row.try_get(0).map_err(UseCaseError::failure)?;
    let waiting: bool = row.try_get(1).map_err(UseCaseError::failure)?;

    sqlx::query(
        "INSERT INTO fw_workflow_resumes (run_id, token, seq, client_id, payload, resumed_by, created_at) \
         VALUES ($1, $2, (SELECT COALESCE(MAX(seq), 0) + 1 FROM fw_workflow_resumes WHERE run_id = $1 AND token = $2), \
         $3, $4::jsonb, $5, $6)",
    )
    .bind(&run_id)
    .bind(raw_token)
    .bind(client)
    .bind(payload_json)
    .bind(cx.principal().map(PrincipalId::as_str))
    .bind(PgTimestamptz(now))
    .execute(tx.conn())
    .await
    .map_err(UseCaseError::failure)?;

    if !waiting {
        return Ok(());
    }
    let Some(rec) = load_run(tx.conn(), &run_id, client)
        .await
        .map_err(UseCaseError::failure)?
    else {
        return Ok(());
    };
    if rec.state.is_terminal() {
        return Ok(());
    }
    let next_seq = rec.dispatch_seq + 1;
    update_dispatch_seq(tx.conn(), &run_id, client, next_seq, now)
        .await
        .map_err(UseCaseError::failure)?;
    let job = inner
        .wake_job(&rec.workflow, &run_id, next_seq, None)
        .map_err(|e| UseCaseError::failure(StringErr(e.to_string())))?;
    inner
        .outbox
        .write_dispatch_jobs(tx, cx, &[job])
        .await
        .map_err(|e| UseCaseError::failure(StringErr(e.to_string())))?;
    Ok(())
}

pub(crate) async fn mark_cancel_in_tx(
    inner: &WorkflowsInner,
    tx: &mut Tx,
    cx: &Context,
    run_id: &str,
    reason: &str,
) -> Result<(), UseCaseError> {
    let now = inner.clock.now();
    let actor = cx.principal().map(PrincipalId::as_str);
    let row = sqlx::query(
        "UPDATE fw_workflow_runs SET \
         cancel_requested_at = COALESCE(cancel_requested_at, $3), \
         cancel_requested_by = COALESCE(cancel_requested_by, $4), \
         cancel_reason = COALESCE(NULLIF($5, ''), cancel_reason), \
         dispatch_seq = dispatch_seq + 1, updated_at = $3 \
         WHERE id = $1 AND client_id = $2 AND state NOT IN ('COMPLETED', 'FAILED', 'CANCELLED') \
         RETURNING workflow, dispatch_seq",
    )
    .bind(run_id)
    .bind(cx.client().as_str())
    .bind(PgTimestamptz(now))
    .bind(actor)
    .bind(reason)
    .fetch_optional(tx.conn())
    .await
    .map_err(UseCaseError::failure)?;
    let Some(row) = row else {
        return Ok(());
    };
    let workflow: String = row.try_get(0).map_err(UseCaseError::failure)?;
    let seq: i32 = row.try_get(1).map_err(UseCaseError::failure)?;
    let job = inner
        .wake_job(&workflow, run_id, i64::from(seq), None)
        .map_err(|e| UseCaseError::failure(StringErr(e.to_string())))?;
    inner
        .outbox
        .write_dispatch_jobs(tx, cx, &[job])
        .await
        .map_err(|e| UseCaseError::failure(StringErr(e.to_string())))?;
    Ok(())
}
