//! What the module does when a client leaves (contract section 10, "Client lifecycle").

use serde::{Deserialize, Serialize};
use seroni_client_lifecycle::{ClientRegistry, ExportStep, HookError, HookOutcome, HookStep};
use seroni_core::StartupError;
use seroni_db::PgTimestamptz;

use crate::engine::Workflows;
use crate::store::take_run_lock;

const PAGE: i64 = 200;

/// The tables of the module with the column of the run. The runs come last: a run is found again
/// until everything of it is gone.
const TABLES: [(&str, &str); 6] = [
    ("fw_workflow_waits", "run_id"),
    ("fw_workflow_unique_keys", "run_id"),
    ("fw_workflow_attributes", "run_id"),
    ("fw_workflow_resumes", "run_id"),
    ("fw_workflow_transitions", "run_id"),
    ("fw_workflow_runs", "id"),
];

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Checkpoint {
    /// Export: the last run written.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    after_id: String,
    #[serde(default)]
    total: i64,
}

/// A line of `runs-NNNN.ndjson`: never the input, the data, the output or an error's text.
#[derive(sqlx::FromRow, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportedRun {
    id: String,
    workflow: String,
    version: i32,
    state: String,
    current_state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    started_by: Option<String>,
    correlation_id: String,
    #[serde(serialize_with = "instant")]
    created_at: PgTimestamptz,
    #[serde(serialize_with = "maybe", skip_serializing_if = "Option::is_none")]
    started_at: Option<PgTimestamptz>,
    #[serde(serialize_with = "maybe", skip_serializing_if = "Option::is_none")]
    finished_at: Option<PgTimestamptz>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_code: Option<String>,
}

/// A line of `transitions-NNNN.ndjson`.
#[derive(sqlx::FromRow, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportedTransition {
    run_id: String,
    seq: i32,
    state_name: String,
    state_kind: String,
    outcome: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    next_state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    signal_token: Option<String>,
    attempts: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    actor_id: Option<String>,
    #[serde(serialize_with = "instant")]
    started_at: PgTimestamptz,
    #[serde(serialize_with = "instant")]
    finished_at: PgTimestamptz,
    duration_ms: i64,
}

fn instant<S: serde::Serializer>(t: &PgTimestamptz, s: S) -> Result<S::Ok, S::Error> {
    s.collect_str(&t.0)
}

fn maybe<S: serde::Serializer>(t: &Option<PgTimestamptz>, s: S) -> Result<S::Ok, S::Error> {
    match t {
        Some(t) => instant(t, s),
        None => s.serialize_none(),
    }
}

impl Workflows {
    /// Makes the engine take part when a client leaves: the export of `registry` then has the
    /// client's runs and their transitions as NDJSON, and its purge deletes the client's rows from
    /// all six `fw_workflow_*` tables. An active run is cancelled by that.
    ///
    /// # Errors
    ///
    /// [`StartupError`] when `registry` has no export store, has hooks named `workflows` already,
    /// or has started.
    pub fn register_client_lifecycle(&self, registry: &ClientRegistry) -> Result<(), StartupError> {
        registry.on_export::<Checkpoint, _>("workflows", |s| Box::pin(export_step(s)))?;
        registry.on_purge::<Checkpoint, _>("workflows", |s| Box::pin(purge_step(s)))
    }
}

/// One page of runs and their transitions, a file of each.
async fn export_step(s: ExportStep<'_, Checkpoint>) -> Result<HookOutcome<Checkpoint>, HookError> {
    let ExportStep { step, files } = s;
    let client = step.cx.client().as_str();
    let runs: Vec<ExportedRun> = sqlx::query_as(
        "SELECT id, workflow, version, state, current_state, started_by, correlation_id, \
                created_at, started_at, finished_at, error_code \
         FROM fw_workflow_runs WHERE client_id = $1 AND id > $2 ORDER BY id LIMIT $3",
    )
    .bind(client)
    .bind(&step.checkpoint.after_id)
    .bind(PAGE)
    .fetch_all(step.tx.conn())
    .await?;
    let count = i64::try_from(runs.len())?;
    let total = step.checkpoint.total + count;
    let ids: Vec<&str> = runs.iter().map(|r| r.id.as_str()).collect();
    let transitions: Vec<ExportedTransition> = sqlx::query_as(
        "SELECT run_id, seq, state_name, state_kind, outcome, next_state, signal_token, attempts, \
                error_code, actor_id, started_at, finished_at, duration_ms \
         FROM fw_workflow_transitions WHERE client_id = $1 AND run_id = ANY($2) \
         ORDER BY run_id, seq",
    )
    .bind(client)
    .bind(&ids)
    .fetch_all(step.tx.conn())
    .await?;
    for (name, content) in [
        ("runs", ndjson(&runs)?),
        ("transitions", ndjson(&transitions)?),
    ] {
        if !content.is_empty() {
            let name = format!("{name}-{:04}.ndjson", step.number);
            files.write(&name, "application/x-ndjson", &content).await?;
        }
    }
    Ok(match runs.last() {
        Some(last) if count == PAGE => HookOutcome::cont(Checkpoint {
            after_id: last.id.clone(),
            total,
        }),
        _ => HookOutcome::done(total),
    })
}

fn ndjson<T: Serialize>(items: &[T]) -> Result<Vec<u8>, serde_json::Error> {
    let mut out = Vec::new();
    for item in items {
        serde_json::to_writer(&mut out, item)?;
        out.push(b'\n');
    }
    Ok(out)
}

/// Deletes one page of the client's runs with everything of theirs. Taking the lock of each active
/// run first waits for a delivery that is running it and turns away the next one, which then finds
/// no run: deleting an active run is what cancels it. The last step sweeps all six tables.
async fn purge_step(s: HookStep<'_, Checkpoint>) -> Result<HookOutcome<Checkpoint>, HookError> {
    let client = s.cx.client().as_str();
    let page: Vec<(String, bool)> = sqlx::query_as(
        "SELECT id, state IN ('COMPLETED', 'FAILED', 'CANCELLED') FROM fw_workflow_runs \
         WHERE client_id = $1 ORDER BY id LIMIT $2",
    )
    .bind(client)
    .bind(PAGE)
    .fetch_all(s.tx.conn())
    .await?;
    for (id, _) in page.iter().filter(|(_, ended)| !ended) {
        take_run_lock(s.tx.conn(), id).await?;
    }
    let more = i64::try_from(page.len())? == PAGE;
    let ids: Vec<&str> = page.iter().map(|(id, _)| id.as_str()).collect();
    let mut deleted = 0;
    for (table, run) in TABLES {
        // both names are constants of this file
        let sql =
            format!("DELETE FROM {table} WHERE client_id = $1 AND (NOT $2 OR {run} = ANY($3))");
        deleted = sqlx::query(&sql)
            .bind(client)
            .bind(more)
            .bind(&ids)
            .execute(s.tx.conn())
            .await?
            .rows_affected();
    }
    let total = s.checkpoint.total + i64::try_from(deleted)?;
    if more {
        return Ok(HookOutcome::cont(Checkpoint {
            after_id: String::new(),
            total,
        }));
    }
    let left: i64 =
        sqlx::query_scalar("SELECT count(*) FROM fw_workflow_runs WHERE client_id = $1")
            .bind(client)
            .fetch_one(s.tx.conn())
            .await?;
    Ok(HookOutcome::done(total).remaining(left))
}
