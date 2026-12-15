//! Database record, states, and SQL statements for `fw_long_runs`
//! (`docs/contracts/long-running-operations.md` §3).

use std::fmt;
use std::str::FromStr;

use jiff::Timestamp;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use seroni_core::{ClientId, IdPrefix, PrincipalId};
use seroni_db::PgTimestamptz;
use seroni_openapi_derive::ApiSchema;
use sqlx::postgres::PgRow;
use sqlx::{Executor, Postgres, Row};

use crate::kind::ResultObject;

/// The PostgreSQL table storing long-running operations.
pub const TABLE_NAME: &str = "fw_long_runs";

/// String prefix of a run id (`run_<TSID>`). The table is range-partitioned on it.
pub const ID_PREFIX_STR: &str = "run";

/// Typed TSID prefix of a run id (`run`).
pub const ID_PREFIX: IdPrefix = IdPrefix::of(ID_PREFIX_STR);

/// Entity type name recorded in audit logs when a run is the audit subject.
pub const AUDIT_ENTITY_TYPE: &str = "LongRun";

/// Lifecycle state of a long-running operation (contract §3.2).
///
/// `Succeeded`, `Failed`, and `Cancelled` are terminal states: once reached, a run never changes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ApiSchema)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum State {
    /// Written inside the starting use case; no delivery has reached it yet.
    Queued,
    /// A delivery has reached the run and steps are executing (or awaiting retry/hand-over).
    Running,
    /// A step returned `Done` with the run's result.
    Succeeded,
    /// A step failed it, step attempts ran out, the time limit passed, or a stored value failed.
    Failed,
    /// The worker observed the cancel mark and stopped the run.
    Cancelled,
}

impl State {
    /// Wire and database representation (`QUEUED`, `RUNNING`, `SUCCEEDED`, `FAILED`, `CANCELLED`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "QUEUED",
            Self::Running => "RUNNING",
            Self::Succeeded => "SUCCEEDED",
            Self::Failed => "FAILED",
            Self::Cancelled => "CANCELLED",
        }
    }

    /// Parses a wire/database state string.
    #[must_use]
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "QUEUED" => Some(Self::Queued),
            "RUNNING" => Some(Self::Running),
            "SUCCEEDED" => Some(Self::Succeeded),
            "FAILED" => Some(Self::Failed),
            "CANCELLED" => Some(Self::Cancelled),
            _ => None,
        }
    }

    /// Reports whether this state is terminal (a run never leaves a terminal state).
    #[must_use]
    pub const fn is_terminal(self) -> bool {
        match self {
            Self::Queued | Self::Running => false,
            Self::Succeeded | Self::Failed | Self::Cancelled => true,
        }
    }
}

impl fmt::Display for State {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Error returned when parsing an unknown [`State`] string.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("invalid long run state '{0}' (expected QUEUED, RUNNING, SUCCEEDED, FAILED or CANCELLED)")]
pub struct ParseStateError(String);

impl FromStr for State {
    type Err = ParseStateError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse(s).ok_or_else(|| ParseStateError(s.to_owned()))
    }
}

/// Stored record of a run as returned by [`crate::LongRuns::read`] (client-scoped, for internal
/// application code only — never return directly to HTTP callers; use [`crate::RunView`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Run {
    /// Run id (`run_<TSID>`).
    pub id: String,
    /// Client the run belongs to.
    pub client: ClientId,
    /// Kind name.
    pub kind: String,
    /// Current lifecycle state.
    pub state: State,
    /// Principal that started the run, if any.
    pub started_by: Option<PrincipalId>,
    /// Correlation id of the request that started the run.
    pub correlation_id: String,
    /// When the starting use case ran.
    pub created_at: Timestamp,
    /// Last modification timestamp.
    pub updated_at: Timestamp,
    /// First delivery timestamp, if reached.
    pub started_at: Option<Timestamp>,
    /// Terminal transition timestamp, if finished.
    pub finished_at: Option<Timestamp>,
    /// Deadline after which an unfinished run is failed with `TIMED_OUT`.
    pub deadline_at: Timestamp,
    /// Whether cancellation was requested.
    pub cancel_requested: bool,
    /// When cancellation was requested, if marked.
    pub cancel_requested_at: Option<Timestamp>,
    /// Number of committed steps.
    pub steps: i32,
    /// Consecutive failed attempts of the current step.
    pub step_failures: i32,
    /// Scheduled time of the next retry attempt, if waiting.
    pub next_attempt_at: Option<Timestamp>,
    /// Progress items completed so far.
    pub done: i64,
    /// Total progress items (`0` when unknown).
    pub total: i64,
    /// Application-defined progress detail object, if any.
    pub detail: Option<Value>,
    /// Parameters written when the run started.
    pub params: Value,
    /// Small JSON result of a succeeded run, if any.
    pub result: Option<Value>,
    /// Large object-store result reference, if any.
    pub result_object: Option<ResultObject>,
    /// Failure error code, if failed.
    pub error_code: Option<String>,
    /// Caller-safe failure message, if failed.
    pub error_message: Option<String>,
}

/// Internal row representation matching every column read by the worker and routes.
#[derive(Debug, Clone)]
pub(crate) struct Record {
    pub(crate) id: String,
    pub(crate) client: String,
    pub(crate) kind: String,
    pub(crate) state: State,
    pub(crate) principal: Option<String>,
    pub(crate) correlation: String,
    pub(crate) created_at: Timestamp,
    pub(crate) updated_at: Timestamp,
    pub(crate) started_at: Option<Timestamp>,
    pub(crate) finished_at: Option<Timestamp>,
    pub(crate) deadline_at: Timestamp,
    pub(crate) cancel_at: Option<Timestamp>,
    pub(crate) dispatch_seq: i32,
    pub(crate) steps: i32,
    pub(crate) step_failures: i32,
    pub(crate) next_attempt_at: Option<Timestamp>,
    pub(crate) done: i64,
    pub(crate) total: i64,
    pub(crate) detail: Option<String>,
    pub(crate) pushed_at: Option<Timestamp>,
    pub(crate) params: String,
    pub(crate) checkpoint: Option<String>,
    pub(crate) result: Option<String>,
    pub(crate) obj_store: Option<String>,
    pub(crate) obj_key: Option<String>,
    pub(crate) obj_type: Option<String>,
    pub(crate) obj_name: Option<String>,
    pub(crate) obj_bytes: Option<i64>,
    pub(crate) err_code: Option<String>,
    pub(crate) err_message: Option<String>,
}

impl Record {
    pub(crate) fn into_run(self) -> Result<Run, sqlx::Error> {
        let client = ClientId::new(&self.client).map_err(|e| {
            sqlx::Error::Decode(format!("invalid client_id '{}': {e}", self.client).into())
        })?;
        let started_by = self
            .principal
            .as_deref()
            .filter(|s| !s.is_empty())
            .and_then(|s| PrincipalId::new(s).ok());
        let detail = self
            .detail
            .as_deref()
            .and_then(|s| serde_json::from_str::<Value>(s).ok());
        let params = serde_json::from_str::<Value>(&self.params).unwrap_or(Value::Null);
        let result = self
            .result
            .as_deref()
            .and_then(|s| serde_json::from_str::<Value>(s).ok());
        let result_object = match (self.obj_store, self.obj_key) {
            (Some(store), Some(key)) => Some(ResultObject {
                store,
                key,
                content_type: self.obj_type,
                filename: self.obj_name,
                bytes: self.obj_bytes.unwrap_or(0),
            }),
            (None, None) | (Some(_), None) | (None, Some(_)) => None,
        };
        Ok(Run {
            id: self.id,
            client,
            kind: self.kind,
            state: self.state,
            started_by,
            correlation_id: self.correlation,
            created_at: self.created_at,
            updated_at: self.updated_at,
            started_at: self.started_at,
            finished_at: self.finished_at,
            deadline_at: self.deadline_at,
            cancel_requested: self.cancel_at.is_some(),
            cancel_requested_at: self.cancel_at,
            steps: self.steps,
            step_failures: self.step_failures,
            next_attempt_at: self.next_attempt_at,
            done: self.done,
            total: self.total,
            detail,
            params,
            result,
            result_object,
            error_code: self.err_code,
            error_message: self.err_message,
        })
    }
}

pub(crate) const COLUMNS: &str = "id, client_id, kind, state, principal_id, correlation_id, \
    created_at, updated_at, started_at, finished_at, deadline_at, cancel_requested_at, \
    dispatch_seq, steps, step_failures, next_attempt_at, progress_done, progress_total, \
    progress_detail::text, progress_pushed_at, params::text, checkpoint::text, result::text, \
    result_store, result_key, result_content_type, result_filename, result_bytes, \
    error_code, error_message";

pub(crate) const SELECT_ONE: &str = "SELECT id, client_id, kind, state, principal_id, correlation_id, \
    created_at, updated_at, started_at, finished_at, deadline_at, cancel_requested_at, \
    dispatch_seq, steps, step_failures, next_attempt_at, progress_done, progress_total, \
    progress_detail::text, progress_pushed_at, params::text, checkpoint::text, result::text, \
    result_store, result_key, result_content_type, result_filename, result_bytes, \
    error_code, error_message \
    FROM fw_long_runs WHERE id = $1 AND client_id = $2";

pub(crate) const INSERT_RUN: &str = "INSERT INTO fw_long_runs \
    (id, client_id, kind, state, principal_id, correlation_id, created_at, updated_at, deadline_at, params) \
    VALUES ($1, $2, $3, 'QUEUED', $4, $5, $6, $6, $7, $8::jsonb)";

/// Serializes starts of one client and kind inside the starting transaction.
pub(crate) const LOCK_KIND: &str =
    "SELECT pg_advisory_xact_lock(hashtextextended('fw-long-runs:' || $1 || ':' || $2, 0))";

pub(crate) const COUNT_ACTIVE: &str = "SELECT count(*) FROM fw_long_runs WHERE client_id = $1 AND kind = $2 AND state IN ('QUEUED', 'RUNNING')";

/// Non-blocking worker lock on a single run for the duration of one step transaction.
pub(crate) const LOCK_RUN: &str =
    "SELECT pg_try_advisory_xact_lock(hashtextextended('fw-long-run:' || $1, 0))";

pub(crate) const MARK_RUNNING: &str = "UPDATE fw_long_runs \
    SET state = 'RUNNING', started_at = $3, updated_at = $3 \
    WHERE id = $1 AND client_id = $2 AND state = 'QUEUED'";

pub(crate) const SAVE_CHECKPOINT: &str = "UPDATE fw_long_runs \
    SET checkpoint = $5::jsonb, progress_done = $6, progress_total = $7, \
        progress_detail = $8::jsonb, steps = steps + 1, step_failures = 0, \
        next_attempt_at = NULL, dispatch_seq = $9, updated_at = $10 \
    WHERE id = $1 AND client_id = $2 AND state = 'RUNNING' AND steps = $3 AND dispatch_seq = $4";

pub(crate) const SAVE_SUCCESS: &str = "UPDATE fw_long_runs \
    SET state = 'SUCCEEDED', result = $5::jsonb, result_store = $6, result_key = $7, \
        result_content_type = $8, result_filename = $9, result_bytes = $10, \
        steps = steps + 1, step_failures = 0, \
        progress_done = CASE WHEN progress_total > 0 THEN progress_total ELSE progress_done END, \
        next_attempt_at = NULL, finished_at = $11, updated_at = $11 \
    WHERE id = $1 AND client_id = $2 AND state = 'RUNNING' AND steps = $3 AND dispatch_seq = $4";

pub(crate) const SAVE_END: &str = "UPDATE fw_long_runs \
    SET state = $5, error_code = $6, error_message = $7, steps = steps + $8, \
        next_attempt_at = NULL, finished_at = $9, updated_at = $9 \
    WHERE id = $1 AND client_id = $2 AND state IN ('QUEUED', 'RUNNING') \
      AND steps = $3 AND dispatch_seq = $4";

pub(crate) const SAVE_RETRY: &str = "UPDATE fw_long_runs \
    SET step_failures = step_failures + 1, next_attempt_at = $5, \
        dispatch_seq = dispatch_seq + 1, updated_at = $6 \
    WHERE id = $1 AND client_id = $2 AND state = 'RUNNING' AND steps = $3 AND dispatch_seq = $4";

pub(crate) const MARK_PUSHED: &str =
    "UPDATE fw_long_runs SET progress_pushed_at = $3 WHERE id = $1 AND client_id = $2";

pub(crate) const REQUEST_CANCEL: &str = "UPDATE fw_long_runs \
    SET cancel_requested_at = $3, cancel_requested_by = $4, updated_at = $3 \
    WHERE id = $1 AND client_id = $2 AND state IN ('QUEUED', 'RUNNING') \
      AND cancel_requested_at IS NULL";

pub(crate) const SELECT_OVERDUE: &str = "SELECT id, client_id, kind, correlation_id \
    FROM fw_long_runs \
    WHERE state IN ('QUEUED', 'RUNNING') AND deadline_at < $1 AND id > $2 \
    ORDER BY id LIMIT $3";

pub(crate) fn scan_record(row: &PgRow) -> Result<Record, sqlx::Error> {
    let state_str: String = row.try_get("state")?;
    let state = State::parse(&state_str).ok_or_else(|| {
        sqlx::Error::Decode(format!("unknown fw_long_runs.state '{state_str}'").into())
    })?;
    let created_at: PgTimestamptz = row.try_get("created_at")?;
    let updated_at: PgTimestamptz = row.try_get("updated_at")?;
    let started_at: Option<PgTimestamptz> = row.try_get("started_at")?;
    let finished_at: Option<PgTimestamptz> = row.try_get("finished_at")?;
    let deadline_at: PgTimestamptz = row.try_get("deadline_at")?;
    let cancel_at: Option<PgTimestamptz> = row.try_get("cancel_requested_at")?;
    let next_attempt_at: Option<PgTimestamptz> = row.try_get("next_attempt_at")?;
    let pushed_at: Option<PgTimestamptz> = row.try_get("progress_pushed_at")?;

    Ok(Record {
        id: row.try_get("id")?,
        client: row.try_get("client_id")?,
        kind: row.try_get("kind")?,
        state,
        principal: row.try_get("principal_id")?,
        correlation: row.try_get("correlation_id")?,
        created_at: created_at.0,
        updated_at: updated_at.0,
        started_at: started_at.map(|t| t.0),
        finished_at: finished_at.map(|t| t.0),
        deadline_at: deadline_at.0,
        cancel_at: cancel_at.map(|t| t.0),
        dispatch_seq: row.try_get("dispatch_seq")?,
        steps: row.try_get("steps")?,
        step_failures: row.try_get("step_failures")?,
        next_attempt_at: next_attempt_at.map(|t| t.0),
        done: row.try_get("progress_done")?,
        total: row.try_get("progress_total")?,
        detail: row.try_get("progress_detail")?,
        pushed_at: pushed_at.map(|t| t.0),
        params: row.try_get("params")?,
        checkpoint: row.try_get("checkpoint")?,
        result: row.try_get("result")?,
        obj_store: row.try_get("result_store")?,
        obj_key: row.try_get("result_key")?,
        obj_type: row.try_get("result_content_type")?,
        obj_name: row.try_get("result_filename")?,
        obj_bytes: row.try_get("result_bytes")?,
        err_code: row.try_get("error_code")?,
        err_message: row.try_get("error_message")?,
    })
}

pub(crate) async fn read_record<'e, E>(
    executor: E,
    id: &str,
    client: &ClientId,
) -> Result<Option<Record>, sqlx::Error>
where
    E: Executor<'e, Database = Postgres>,
{
    let row = sqlx::query(SELECT_ONE)
        .bind(id)
        .bind(client.as_str())
        .fetch_optional(executor)
        .await?;
    row.as_ref().map(scan_record).transpose()
}
