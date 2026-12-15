//! PostgreSQL persistence for `fw_clients` and `fw_client_purges`
//! (`docs/contracts/tenant-lifecycle.md` §§4.1, 9.5).

use std::str::FromStr;

use jiff::Timestamp;
use serde::{Deserialize, Serialize};
use seroni_core::ClientId;
use seroni_db::PgTimestamptz;
use seroni_openapi_derive::ApiSchema;
use sqlx::postgres::PgRow;
use sqlx::{Executor, Postgres, Row};

use crate::hooks::HookCount;
use crate::state::{Client, ClientState};

/// Name of the client registry table.
pub const TABLE_NAME: &str = "fw_clients";
/// Name of the purge proof table.
pub const PURGES_TABLE: &str = "fw_client_purges";

/// Proof of a completed purge stored in `fw_client_purges` (contract §9.5).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[serde(rename_all = "camelCase")]
pub struct PurgeRecord {
    /// Proof id (`cpg_<TSID>`).
    pub id: String,
    /// Client code.
    pub client: String,
    /// Platform client id (`clt_...`).
    pub platform_id: String,
    /// Platform offboarding id (`cof_...`).
    pub offboarding_id: String,
    /// When the platform announced the offboarding.
    #[serde(with = "seroni_core::instant_serde")]
    pub announced_at: Timestamp,
    /// Platform offboarding deadline date.
    #[serde(with = "seroni_core::instant_serde")]
    pub offboard_date: Timestamp,
    /// Offboarding export run id, if an export ran.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub export_run_id: Option<String>,
    /// When the offboarding export succeeded, if any.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "seroni_core::instant_serde::option"
    )]
    pub exported_at: Option<Timestamp>,
    /// Purge long-run id (`run_<TSID>`).
    pub purge_run_id: String,
    /// When the purge started.
    #[serde(with = "seroni_core::instant_serde")]
    pub purge_started_at: Timestamp,
    /// When the client's data key was destroyed, if applicable.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "seroni_core::instant_serde::option"
    )]
    pub key_destroyed_at: Option<Timestamp>,
    /// When the purge completed.
    #[serde(with = "seroni_core::instant_serde")]
    pub purged_at: Timestamp,
    /// Date after which no backup holds the client's rows or key.
    #[serde(with = "seroni_core::instant_serde")]
    pub no_copy_after: Timestamp,
    /// Per-hook deletion and retention counts.
    pub hooks: Vec<HookCount>,
    /// Operator who forced purge without export or confirmed a near date, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forced_by: Option<String>,
    /// When the platform acknowledged the report, if reported.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "seroni_core::instant_serde::option"
    )]
    pub reported_at: Option<Timestamp>,
}

const SELECT_ONE: &str = "SELECT client_id, platform_id, state, version, platform_entitled, \
    platform_status, platform_revision, platform_checked_at, first_seen_at, onboarded_at, \
    suspended_at, resumed_at, offboarding_id, offboarding_announced_at, offboard_date, purge_at, \
    date_confirmed_by, exported_at, export_run_id, latest_export_run_id, purge_forced_by, \
    purge_started_at, key_destroyed_at, purged_at, run_id, run_transition, pending_transition, \
    failure_code, failure_at, failures, created_at, updated_at \
    FROM fw_clients WHERE client_id = $1";

const SELECT_ALL: &str = "SELECT client_id, platform_id, state, version, platform_entitled, \
    platform_status, platform_revision, platform_checked_at, first_seen_at, onboarded_at, \
    suspended_at, resumed_at, offboarding_id, offboarding_announced_at, offboard_date, purge_at, \
    date_confirmed_by, exported_at, export_run_id, latest_export_run_id, purge_forced_by, \
    purge_started_at, key_destroyed_at, purged_at, run_id, run_transition, pending_transition, \
    failure_code, failure_at, failures, created_at, updated_at \
    FROM fw_clients ORDER BY client_id";

const SELECT_ACTIVE: &str =
    "SELECT client_id FROM fw_clients WHERE state = 'ACTIVE' ORDER BY client_id";

const INSERT_ROW: &str = "INSERT INTO fw_clients (client_id, platform_id, state, version, \
    platform_entitled, platform_status, platform_revision, platform_checked_at, first_seen_at, \
    onboarded_at, suspended_at, resumed_at, offboarding_id, offboarding_announced_at, \
    offboard_date, purge_at, date_confirmed_by, exported_at, export_run_id, latest_export_run_id, \
    purge_forced_by, purge_started_at, key_destroyed_at, purged_at, run_id, run_transition, \
    pending_transition, failure_code, failure_at, failures, created_at, updated_at) \
    VALUES ($1, $2, $3, 1, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, \
    $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31)";

const UPDATE_ROW: &str = "UPDATE fw_clients SET platform_id = $2, state = $3, version = $32, \
    platform_entitled = $4, platform_status = $5, platform_revision = $6, \
    platform_checked_at = $7, first_seen_at = $8, onboarded_at = $9, suspended_at = $10, \
    resumed_at = $11, offboarding_id = $12, offboarding_announced_at = $13, offboard_date = $14, \
    purge_at = $15, date_confirmed_by = $16, exported_at = $17, export_run_id = $18, \
    latest_export_run_id = $19, purge_forced_by = $20, purge_started_at = $21, \
    key_destroyed_at = $22, purged_at = $23, run_id = $24, run_transition = $25, \
    pending_transition = $26, failure_code = $27, failure_at = $28, failures = $29, \
    created_at = $30, updated_at = $31 WHERE client_id = $1 AND version = $33";

const PROOF_COLUMNS: &str = "id, client_id, platform_id, offboarding_id, announced_at, \
    offboard_date, export_run_id, exported_at, purge_run_id, purge_started_at, key_destroyed_at, \
    purged_at, no_copy_after, hooks::text AS hooks_text, forced_by, reported_at";

fn opt_ts(v: Option<Timestamp>) -> Option<PgTimestamptz> {
    v.map(PgTimestamptz)
}

fn opt_str(v: &Option<String>) -> Option<&str> {
    v.as_deref().filter(|s| !s.is_empty())
}

fn get_opt_ts(row: &PgRow, col: &str) -> Result<Option<Timestamp>, String> {
    row.try_get::<Option<PgTimestamptz>, _>(col)
        .map(|o| o.map(|t| t.0))
        .map_err(|e| format!("column {col}: {e}"))
}

fn get_ts(row: &PgRow, col: &str) -> Result<Timestamp, String> {
    row.try_get::<PgTimestamptz, _>(col)
        .map(|t| t.0)
        .map_err(|e| format!("column {col}: {e}"))
}

fn get_opt_str(row: &PgRow, col: &str) -> Result<Option<String>, String> {
    row.try_get::<Option<String>, _>(col)
        .map(|o| o.filter(|s| !s.is_empty()))
        .map_err(|e| format!("column {col}: {e}"))
}

pub(crate) fn scan_client(row: &PgRow) -> Result<(Client, i64), String> {
    let code_str: String = row
        .try_get("client_id")
        .map_err(|e| format!("column client_id: {e}"))?;
    let code = ClientId::new(&code_str)
        .map_err(|e| format!("fw_clients row has invalid client_id '{code_str}': {e}"))?;
    let state_str: String = row
        .try_get("state")
        .map_err(|e| format!("column state: {e}"))?;
    let state = ClientState::from_str(&state_str).map_err(|e| e.to_string())?;
    let version: i64 = row
        .try_get("version")
        .map_err(|e| format!("column version: {e}"))?;

    let client = Client {
        code,
        platform_id: row
            .try_get("platform_id")
            .map_err(|e| format!("column platform_id: {e}"))?,
        state,
        platform_entitled: row
            .try_get("platform_entitled")
            .map_err(|e| format!("column platform_entitled: {e}"))?,
        platform_status: row
            .try_get("platform_status")
            .map_err(|e| format!("column platform_status: {e}"))?,
        platform_revision: row
            .try_get("platform_revision")
            .map_err(|e| format!("column platform_revision: {e}"))?,
        platform_checked_at: get_ts(row, "platform_checked_at")?,
        first_seen_at: get_ts(row, "first_seen_at")?,
        onboarded_at: get_opt_ts(row, "onboarded_at")?,
        suspended_at: get_opt_ts(row, "suspended_at")?,
        resumed_at: get_opt_ts(row, "resumed_at")?,
        offboarding_id: get_opt_str(row, "offboarding_id")?,
        offboarding_announced_at: get_opt_ts(row, "offboarding_announced_at")?,
        offboard_date: get_opt_ts(row, "offboard_date")?,
        purge_at: get_opt_ts(row, "purge_at")?,
        date_confirmed_by: get_opt_str(row, "date_confirmed_by")?,
        exported_at: get_opt_ts(row, "exported_at")?,
        export_run_id: get_opt_str(row, "export_run_id")?,
        latest_export_run_id: get_opt_str(row, "latest_export_run_id")?,
        purge_forced_by: get_opt_str(row, "purge_forced_by")?,
        purge_started_at: get_opt_ts(row, "purge_started_at")?,
        key_destroyed_at: get_opt_ts(row, "key_destroyed_at")?,
        purged_at: get_opt_ts(row, "purged_at")?,
        run_id: get_opt_str(row, "run_id")?,
        run_transition: get_opt_str(row, "run_transition")?,
        pending_transition: get_opt_str(row, "pending_transition")?,
        failure_code: get_opt_str(row, "failure_code")?,
        failure_at: get_opt_ts(row, "failure_at")?,
        failures: row
            .try_get("failures")
            .map_err(|e| format!("column failures: {e}"))?,
        created_at: get_ts(row, "created_at")?,
        updated_at: get_ts(row, "updated_at")?,
    };
    Ok((client, version))
}

pub(crate) async fn read_row<'e, E>(
    exec: E,
    client: &ClientId,
) -> Result<Option<(Client, i64)>, String>
where
    E: Executor<'e, Database = Postgres>,
{
    let row = sqlx::query(SELECT_ONE)
        .bind(client.as_str())
        .fetch_optional(exec)
        .await
        .map_err(|e| format!("read fw_clients: {e}"))?;
    row.as_ref().map(scan_client).transpose()
}

pub(crate) async fn read_all<'e, E>(exec: E) -> Result<Vec<Client>, String>
where
    E: Executor<'e, Database = Postgres>,
{
    let rows = sqlx::query(SELECT_ALL)
        .fetch_all(exec)
        .await
        .map_err(|e| format!("list fw_clients: {e}"))?;
    let mut out = Vec::with_capacity(rows.len());
    for row in &rows {
        let (c, _) = scan_client(row)?;
        out.push(c);
    }
    Ok(out)
}

pub(crate) async fn select_active<'e, E>(exec: E) -> Result<Vec<ClientId>, String>
where
    E: Executor<'e, Database = Postgres>,
{
    let codes: Vec<String> = sqlx::query_scalar(SELECT_ACTIVE)
        .fetch_all(exec)
        .await
        .map_err(|e| format!("select active clients: {e}"))?;
    codes
        .into_iter()
        .map(|s| ClientId::new(&s).map_err(|e| format!("invalid client_id '{s}': {e}")))
        .collect()
}

pub(crate) async fn count_rows<'e, E>(exec: E) -> Result<i64, String>
where
    E: Executor<'e, Database = Postgres>,
{
    sqlx::query_scalar("SELECT count(*) FROM fw_clients")
        .fetch_one(exec)
        .await
        .map_err(|e| format!("count fw_clients: {e}"))
}

pub(crate) async fn find_code_by_platform_id<'e, E>(
    exec: E,
    platform_id: &str,
) -> Result<Option<ClientId>, String>
where
    E: Executor<'e, Database = Postgres>,
{
    let code: Option<String> = sqlx::query_scalar(
        "SELECT client_id FROM fw_clients WHERE platform_id = $1 ORDER BY client_id LIMIT 1",
    )
    .bind(platform_id)
    .fetch_optional(exec)
    .await
    .map_err(|e| format!("lookup client by platform_id: {e}"))?;
    code.map(|c| ClientId::new(&c).map_err(|e| format!("invalid client_id '{c}': {e}")))
        .transpose()
}

pub(crate) async fn insert_row<'e, E>(exec: E, c: &Client) -> Result<(), sqlx::Error>
where
    E: Executor<'e, Database = Postgres>,
{
    sqlx::query(INSERT_ROW)
        .bind(c.code.as_str())
        .bind(&c.platform_id)
        .bind(c.state.as_str())
        .bind(c.platform_entitled)
        .bind(&c.platform_status)
        .bind(c.platform_revision)
        .bind(PgTimestamptz(c.platform_checked_at))
        .bind(PgTimestamptz(c.first_seen_at))
        .bind(opt_ts(c.onboarded_at))
        .bind(opt_ts(c.suspended_at))
        .bind(opt_ts(c.resumed_at))
        .bind(opt_str(&c.offboarding_id))
        .bind(opt_ts(c.offboarding_announced_at))
        .bind(opt_ts(c.offboard_date))
        .bind(opt_ts(c.purge_at))
        .bind(opt_str(&c.date_confirmed_by))
        .bind(opt_ts(c.exported_at))
        .bind(opt_str(&c.export_run_id))
        .bind(opt_str(&c.latest_export_run_id))
        .bind(opt_str(&c.purge_forced_by))
        .bind(opt_ts(c.purge_started_at))
        .bind(opt_ts(c.key_destroyed_at))
        .bind(opt_ts(c.purged_at))
        .bind(opt_str(&c.run_id))
        .bind(opt_str(&c.run_transition))
        .bind(opt_str(&c.pending_transition))
        .bind(opt_str(&c.failure_code))
        .bind(opt_ts(c.failure_at))
        .bind(c.failures)
        .bind(PgTimestamptz(c.created_at))
        .bind(PgTimestamptz(c.updated_at))
        .execute(exec)
        .await?;
    Ok(())
}

pub(crate) async fn update_row<'e, E>(
    exec: E,
    c: &Client,
    expected_version: i64,
) -> Result<bool, sqlx::Error>
where
    E: Executor<'e, Database = Postgres>,
{
    let res = sqlx::query(UPDATE_ROW)
        .bind(c.code.as_str())
        .bind(&c.platform_id)
        .bind(c.state.as_str())
        .bind(c.platform_entitled)
        .bind(&c.platform_status)
        .bind(c.platform_revision)
        .bind(PgTimestamptz(c.platform_checked_at))
        .bind(PgTimestamptz(c.first_seen_at))
        .bind(opt_ts(c.onboarded_at))
        .bind(opt_ts(c.suspended_at))
        .bind(opt_ts(c.resumed_at))
        .bind(opt_str(&c.offboarding_id))
        .bind(opt_ts(c.offboarding_announced_at))
        .bind(opt_ts(c.offboard_date))
        .bind(opt_ts(c.purge_at))
        .bind(opt_str(&c.date_confirmed_by))
        .bind(opt_ts(c.exported_at))
        .bind(opt_str(&c.export_run_id))
        .bind(opt_str(&c.latest_export_run_id))
        .bind(opt_str(&c.purge_forced_by))
        .bind(opt_ts(c.purge_started_at))
        .bind(opt_ts(c.key_destroyed_at))
        .bind(opt_ts(c.purged_at))
        .bind(opt_str(&c.run_id))
        .bind(opt_str(&c.run_transition))
        .bind(opt_str(&c.pending_transition))
        .bind(opt_str(&c.failure_code))
        .bind(opt_ts(c.failure_at))
        .bind(c.failures)
        .bind(PgTimestamptz(c.created_at))
        .bind(PgTimestamptz(c.updated_at))
        .bind(expected_version + 1)
        .bind(expected_version)
        .execute(exec)
        .await?;
    Ok(res.rows_affected() == 1)
}

pub(crate) async fn append_proof<'e, E>(exec: E, p: &PurgeRecord) -> Result<(), String>
where
    E: Executor<'e, Database = Postgres>,
{
    let hooks =
        serde_json::to_string(&p.hooks).map_err(|e| format!("encode purge proof hooks: {e}"))?;
    sqlx::query(
        "INSERT INTO fw_client_purges (id, client_id, platform_id, offboarding_id, announced_at, \
         offboard_date, export_run_id, exported_at, purge_run_id, purge_started_at, \
         key_destroyed_at, purged_at, no_copy_after, hooks, forced_by, created_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15, $12)",
    )
    .bind(&p.id)
    .bind(&p.client)
    .bind(&p.platform_id)
    .bind(&p.offboarding_id)
    .bind(PgTimestamptz(p.announced_at))
    .bind(PgTimestamptz(p.offboard_date))
    .bind(opt_str(&p.export_run_id))
    .bind(opt_ts(p.exported_at))
    .bind(&p.purge_run_id)
    .bind(PgTimestamptz(p.purge_started_at))
    .bind(opt_ts(p.key_destroyed_at))
    .bind(PgTimestamptz(p.purged_at))
    .bind(PgTimestamptz(p.no_copy_after))
    .bind(&hooks)
    .bind(opt_str(&p.forced_by))
    .execute(exec)
    .await
    .map_err(|e| format!("insert fw_client_purges: {e}"))?;
    Ok(())
}

pub(crate) fn scan_proof(row: &PgRow) -> Result<PurgeRecord, String> {
    let hooks_text: String = row
        .try_get("hooks_text")
        .map_err(|e| format!("column hooks: {e}"))?;
    let hooks: Vec<HookCount> =
        serde_json::from_str(&hooks_text).map_err(|e| format!("decode proof hooks: {e}"))?;
    Ok(PurgeRecord {
        id: row.try_get("id").map_err(|e| format!("column id: {e}"))?,
        client: row
            .try_get("client_id")
            .map_err(|e| format!("column client_id: {e}"))?,
        platform_id: row
            .try_get("platform_id")
            .map_err(|e| format!("column platform_id: {e}"))?,
        offboarding_id: row
            .try_get("offboarding_id")
            .map_err(|e| format!("column offboarding_id: {e}"))?,
        announced_at: get_ts(row, "announced_at")?,
        offboard_date: get_ts(row, "offboard_date")?,
        export_run_id: get_opt_str(row, "export_run_id")?,
        exported_at: get_opt_ts(row, "exported_at")?,
        purge_run_id: row
            .try_get("purge_run_id")
            .map_err(|e| format!("column purge_run_id: {e}"))?,
        purge_started_at: get_ts(row, "purge_started_at")?,
        key_destroyed_at: get_opt_ts(row, "key_destroyed_at")?,
        purged_at: get_ts(row, "purged_at")?,
        no_copy_after: get_ts(row, "no_copy_after")?,
        hooks,
        forced_by: get_opt_str(row, "forced_by")?,
        reported_at: get_opt_ts(row, "reported_at")?,
    })
}

pub(crate) async fn read_proof<'e, E>(
    exec: E,
    proof_id: &str,
) -> Result<Option<PurgeRecord>, String>
where
    E: Executor<'e, Database = Postgres>,
{
    let sql = format!("SELECT {PROOF_COLUMNS} FROM fw_client_purges WHERE id = $1");
    let row = sqlx::query(&sql)
        .bind(proof_id)
        .fetch_optional(exec)
        .await
        .map_err(|e| format!("read purge proof: {e}"))?;
    row.as_ref().map(scan_proof).transpose()
}

pub(crate) async fn read_proofs<'e, E>(
    exec: E,
    client: &ClientId,
) -> Result<Vec<PurgeRecord>, String>
where
    E: Executor<'e, Database = Postgres>,
{
    let sql = format!(
        "SELECT {PROOF_COLUMNS} FROM fw_client_purges WHERE client_id = $1 ORDER BY id DESC"
    );
    let rows = sqlx::query(&sql)
        .bind(client.as_str())
        .fetch_all(exec)
        .await
        .map_err(|e| format!("list purge proofs: {e}"))?;
    rows.iter().map(scan_proof).collect()
}

pub(crate) async fn read_unreported_proof_ids<'e, E>(exec: E) -> Result<Vec<String>, String>
where
    E: Executor<'e, Database = Postgres>,
{
    sqlx::query_scalar(
        "SELECT id FROM fw_client_purges WHERE reported_at IS NULL ORDER BY id LIMIT 100",
    )
    .fetch_all(exec)
    .await
    .map_err(|e| format!("list unreported purge proofs: {e}"))
}

pub(crate) async fn mark_proof_reported<'e, E>(
    exec: E,
    proof_id: &str,
    reported_at: Timestamp,
) -> Result<(), String>
where
    E: Executor<'e, Database = Postgres>,
{
    sqlx::query(
        "UPDATE fw_client_purges SET reported_at = $2 WHERE id = $1 AND reported_at IS NULL",
    )
    .bind(proof_id)
    .bind(PgTimestamptz(reported_at))
    .execute(exec)
    .await
    .map_err(|e| format!("mark purge proof reported: {e}"))?;
    Ok(())
}

pub(crate) fn is_unique_violation(err: &sqlx::Error) -> bool {
    if let sqlx::Error::Database(db_err) = err {
        return db_err.code().as_deref() == Some("23505");
    }
    false
}
