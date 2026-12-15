//! Operators-only partitions admin section (partitions contract section 11, admin contract 3a).

use std::sync::Arc;

use jiff::Timestamp;
use serde::{Deserialize, Serialize};
use seroni_core::{ApplicationCode, BoxFuture};
use seroni_http::HttpError;
use seroni_http::ops::OperationBuilder;
use seroni_openapi_derive::ApiSchema;
use seroni_partitions::Interval;

use crate::registry::{AdminRegistry, json_ok};
use crate::section::{AdminOperation, AdminSection};

/// Maximum partitions permitted in a single `ensure` request.
pub const MAX_ENSURE_PARTITIONS: usize = 400;

/// Returns the partitions view permission (`"{app}:admin:partitions:view"`).
#[must_use]
pub fn partitions_view_permission(app: &ApplicationCode) -> String {
    format!("{}:admin:partitions:view", app.as_str())
}

/// Returns the partitions manage permission (`"{app}:admin:partitions:manage"`).
#[must_use]
pub fn partitions_manage_permission(app: &ApplicationCode) -> String {
    format!("{}:admin:partitions:manage", app.as_str())
}

/// Formats a duration in seconds as ISO-8601 matching Java `java.time.Duration.toString()`
/// (`PT0S`, `PT30S`, `PT1H`, `PT1H30M`, `PT24H`, `PT2160H`, `PT1.5S`).
#[must_use]
pub fn format_iso_duration_seconds(seconds: f64) -> String {
    if !seconds.is_finite() || seconds <= 0.0 {
        return "PT0S".to_owned();
    }
    #[expect(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        reason = "non-negative finite nanos"
    )]
    let total_nanos = (seconds * 1_000_000_000.0).round() as u128;
    if total_nanos == 0 {
        return "PT0S".to_owned();
    }
    let total_secs = total_nanos / 1_000_000_000;
    let nanos = (total_nanos % 1_000_000_000) as u32;
    let hours = total_secs / 3600;
    let minutes = (total_secs % 3600) / 60;
    let secs = total_secs % 60;

    let mut out = String::from("PT");
    if hours > 0 {
        out.push_str(&format!("{hours}H"));
    }
    if minutes > 0 {
        out.push_str(&format!("{minutes}M"));
    }
    if secs > 0 || nanos > 0 || (hours == 0 && minutes == 0) {
        if nanos == 0 {
            out.push_str(&format!("{secs}S"));
        } else {
            let frac = format!("{nanos:09}");
            let trimmed = frac.trim_end_matches('0');
            out.push_str(&format!("{secs}.{trimmed}S"));
        }
    }
    out
}

/// Partition key descriptor on the wire (`ID` or `COLUMN`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct PartitionKeyView {
    /// `"ID"` or `"COLUMN"`.
    pub kind: String,
    /// Column name.
    pub column: String,
    /// Optional ID prefix (present when `kind == "ID"`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prefix: Option<String>,
    /// Optional SQL column type (`"TIMESTAMPTZ"` or `"DATE"`, present when `kind == "COLUMN"`).
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub column_type: Option<String>,
}

/// Retention policy descriptor on the wire.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct PartitionRetentionView {
    /// `"KEEP"`, `"DROP"`, or `"ARCHIVE_THEN_DROP"`.
    pub kind: String,
    /// ISO-8601 retention duration when applicable.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after: Option<String>,
    /// Object store name when archiving.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub store: Option<String>,
}

/// Last maintenance pass summary on the wire.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct PartitionPassView {
    /// Pass completion timestamp.
    #[serde(with = "seroni_core::instant_serde")]
    pub ended_at: Timestamp,
    /// Ensure step status (`OK`, `FAILED`, `SKIPPED`).
    pub ensure: String,
    /// Retention step status.
    pub retention: String,
    /// Archive step status.
    pub archive: String,
    /// Partitions created.
    pub created: i32,
    /// Partitions dropped.
    pub dropped: i32,
    /// Partitions archived.
    pub archived: i32,
    /// Optional trigger (`LOOP` or `MANUAL`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trigger: Option<String>,
    /// Optional operator principal id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actor: Option<String>,
}

/// Archive record summary embedded on a partition.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct PartitionArchivedView {
    /// Archived object count.
    pub objects: i32,
    /// Archived row count.
    pub rows: i64,
    /// Archived total bytes.
    pub bytes: i64,
    /// Archive timestamp.
    #[serde(with = "seroni_core::instant_serde")]
    pub archived_at: Timestamp,
}

/// Individual child partition view on the wire.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct PartitionChildView {
    /// Child partition name.
    pub name: String,
    /// Inclusive start timestamp.
    #[serde(with = "seroni_core::instant_serde")]
    pub from: Timestamp,
    /// Exclusive end timestamp.
    #[serde(with = "seroni_core::instant_serde")]
    pub to: Timestamp,
    /// `"PAST"`, `"CURRENT"`, or `"FUTURE"`.
    pub position: String,
    /// Relation size in bytes.
    pub bytes: i64,
    /// Estimated rows (omitted when unanalyzed).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rows: Option<i64>,
    /// Scheduled removal timestamp when retention applies.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(default, with = "seroni_core::instant_serde::option")]
    pub removal_due: Option<Timestamp>,
    /// Archive metadata if archived.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archived: Option<PartitionArchivedView>,
}

/// Summary row in `GET /api/admin/partitions` (`listAdminPartitions`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct AdminPartitionSummary {
    /// Table name.
    pub name: String,
    /// Optional non-primary database name.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub database: Option<String>,
    /// Partition key description.
    pub key: PartitionKeyView,
    /// Interval (`DAY`, `WEEK`, `MONTH`, `YEAR`).
    pub interval: String,
    /// Pre-created intervals ahead.
    pub ahead: i32,
    /// Retention policy.
    pub retention: PartitionRetentionView,
    /// Overall health flag.
    pub healthy: bool,
    /// Last recorded maintenance pass.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_pass: Option<PartitionPassView>,
    /// Total child partition count.
    pub partition_count: i32,
    /// Sum of partition sizes in bytes.
    pub bytes: i64,
    /// Sum of known row estimates (omitted when partitions exist and none have estimates; `0` when empty).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rows: Option<i64>,
    /// Earliest child partition `from`.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(default, with = "seroni_core::instant_serde::option")]
    pub oldest_from: Option<Timestamp>,
    /// Earliest child partition `removalDue`.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(default, with = "seroni_core::instant_serde::option")]
    pub next_removal_due: Option<Timestamp>,
    /// Count of partitions lacking a row estimate.
    pub partitions_without_estimate: i32,
}

/// Detailed view in `GET /api/admin/partitions/{table}` (`getAdminPartitionTable`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct AdminPartitionTable {
    /// Table name.
    pub name: String,
    /// Optional non-primary database name.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub database: Option<String>,
    /// Partition key description.
    pub key: PartitionKeyView,
    /// Interval (`DAY`, `WEEK`, `MONTH`, `YEAR`).
    pub interval: String,
    /// Pre-created intervals ahead.
    pub ahead: i32,
    /// Retention policy.
    pub retention: PartitionRetentionView,
    /// Overall health flag.
    pub healthy: bool,
    /// Last recorded pass.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_pass: Option<PartitionPassView>,
    /// Child partitions ordered oldest-first.
    pub partitions: Vec<PartitionChildView>,
    /// Detached partition names.
    pub detached: Vec<String>,
    /// Stray partition names.
    pub strays: Vec<String>,
    /// Sum of partition sizes in bytes.
    pub bytes: i64,
    /// Sum of known row estimates (omitted when partitions exist and none have estimates; `0` when empty).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rows: Option<i64>,
    /// Count of partitions lacking a row estimate.
    pub partitions_without_estimate: i32,
}

/// Response of `GET /api/admin/partitions`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct AdminPartitionList {
    /// Table summaries.
    pub tables: Vec<AdminPartitionSummary>,
}

/// Neutral retention input used for projecting partition status to wire views.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PartitionRetentionInput {
    /// `"KEEP"`, `"DROP"`, or `"ARCHIVE_THEN_DROP"`.
    pub kind: String,
    /// Optional retention duration in seconds.
    pub after_seconds: Option<f64>,
    /// Optional archive store name.
    pub store: Option<String>,
}

/// Neutral table status input used for deterministic projection into [`AdminPartitionSummary`] and
/// [`AdminPartitionTable`].
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PartitionTableStatusInput {
    /// Table name.
    pub name: String,
    /// Optional non-primary database name.
    pub database: Option<String>,
    /// Key descriptor.
    pub key: PartitionKeyView,
    /// Interval (`DAY`, `WEEK`, `MONTH`, `YEAR`).
    pub interval: String,
    /// Intervals ahead.
    pub ahead: i32,
    /// Retention input.
    pub retention: PartitionRetentionInput,
    /// Health flag.
    pub healthy: bool,
    /// Last pass.
    pub last_pass: Option<PartitionPassView>,
    /// Partitions oldest-first.
    pub partitions: Vec<PartitionChildView>,
    /// Detached partitions.
    pub detached: Vec<String>,
    /// Stray partitions.
    pub strays: Vec<String>,
}

/// Projects a [`PartitionTableStatusInput`] into both wire forms (`summary` and `table`).
#[must_use]
pub fn project_partition_status(
    input: &PartitionTableStatusInput,
) -> (AdminPartitionSummary, AdminPartitionTable) {
    let retention = PartitionRetentionView {
        kind: input.retention.kind.clone(),
        after: input
            .retention
            .after_seconds
            .map(format_iso_duration_seconds),
        store: input.retention.store.clone(),
    };
    let bytes: i64 = input.partitions.iter().map(|p| p.bytes).sum();
    let mut without_estimate = 0_i32;
    let mut known_sum = 0_i64;
    let mut has_estimate = false;
    for p in &input.partitions {
        if let Some(r) = p.rows {
            known_sum += r;
            has_estimate = true;
        } else {
            without_estimate += 1;
        }
    }
    let rows = if input.partitions.is_empty() {
        Some(0)
    } else if has_estimate {
        Some(known_sum)
    } else {
        None
    };
    let oldest_from = input.partitions.first().map(|p| p.from);
    let next_removal_due = input.partitions.iter().filter_map(|p| p.removal_due).min();
    let partition_count = i32::try_from(input.partitions.len()).unwrap_or(i32::MAX);

    let summary = AdminPartitionSummary {
        name: input.name.clone(),
        database: input.database.clone(),
        key: input.key.clone(),
        interval: input.interval.clone(),
        ahead: input.ahead,
        retention: retention.clone(),
        healthy: input.healthy,
        last_pass: input.last_pass.clone(),
        partition_count,
        bytes,
        rows,
        oldest_from,
        next_removal_due,
        partitions_without_estimate: without_estimate,
    };

    let table = AdminPartitionTable {
        name: input.name.clone(),
        database: input.database.clone(),
        key: input.key.clone(),
        interval: input.interval.clone(),
        ahead: input.ahead,
        retention,
        healthy: input.healthy,
        last_pass: input.last_pass.clone(),
        partitions: input.partitions.clone(),
        detached: input.detached.clone(),
        strays: input.strays.clone(),
        bytes,
        rows,
        partitions_without_estimate: without_estimate,
    };

    (summary, table)
}

/// Request body of `POST /api/admin/partitions/passes`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct RunPassRequest {
    /// Optional single table name; omitted runs a pass for all declared tables.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub table: Option<String>,
}

/// Response body of `POST /api/admin/partitions/passes`.
#[derive(Debug, Clone, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct RunPassResponse {
    /// Count of tables processed.
    pub tables: i32,
}

/// Request body of `POST /api/admin/partitions/{table}/ensure`.
#[derive(Debug, Clone, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct EnsurePartitionsRequest {
    /// Inclusive range start.
    #[serde(with = "seroni_core::instant_serde")]
    pub from: Timestamp,
    /// Exclusive range end.
    #[serde(with = "seroni_core::instant_serde")]
    pub to: Timestamp,
}

/// Response body of `POST /api/admin/partitions/{table}/ensure`.
#[derive(Debug, Clone, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct EnsurePartitionsResponse {
    /// Table name.
    pub table: String,
    /// Partitions created.
    pub created: i32,
}

/// Archive listing response (`GET /api/admin/partitions/{table}/archives`).
#[derive(Debug, Clone, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct AdminPartitionArchives {
    /// Table name.
    pub table: String,
    /// Archived partition summaries.
    pub items: Vec<PartitionArchivedView>,
}

/// Backend interface supplying live or test partition operations to the admin section.
pub trait PartitionsAdminBackend: Send + Sync {
    /// Lists all declared tables with their current status.
    fn list_tables<'a>(
        &'a self,
    ) -> BoxFuture<'a, Result<Vec<PartitionTableStatusInput>, HttpError>>;

    /// Runs a maintenance pass for `table` (`None` = every declared table).
    fn run_pass<'a>(
        &'a self,
        table: Option<&'a str>,
        actor: Option<&'a str>,
    ) -> BoxFuture<'a, Result<i32, HttpError>>;

    /// Ensures partitions for `table` covering `[from, to)` and returns the created count.
    fn ensure_range<'a>(
        &'a self,
        table: &'a str,
        from: Timestamp,
        to: Timestamp,
    ) -> BoxFuture<'a, Result<i32, HttpError>>;
}

fn match_table_name(declared: &str, requested: &str) -> bool {
    if declared == requested {
        return true;
    }
    let bare_declared = declared.split_once('.').map_or(declared, |(_, t)| t);
    let bare_requested = requested.split_once('.').map_or(requested, |(_, t)| t);
    if !requested.contains('.') {
        return bare_declared == requested;
    }
    if !declared.contains('.') && requested.starts_with("public.") {
        return declared == bare_requested;
    }
    false
}

fn parse_interval(s: &str) -> Interval {
    match s {
        "DAY" => Interval::Day,
        "WEEK" => Interval::Week,
        "YEAR" => Interval::Year,
        _ => Interval::Month,
    }
}

fn count_intervals(interval: Interval, from: Timestamp, to: Timestamp) -> usize {
    let mut cur = interval.start(from);
    let mut count = 0_usize;
    while cur < to {
        count += 1;
        if count > MAX_ENSURE_PARTITIONS + 1 {
            return count;
        }
        cur = interval.next(cur);
    }
    count
}

/// Registers the operators-only `partitions` admin section (all 5 operations).
pub fn register_partitions_section(
    registry: &AdminRegistry,
    backend: Arc<dyn PartitionsAdminBackend>,
) {
    let view_perm = partitions_view_permission(registry.application());
    let manage_perm = partitions_manage_permission(registry.application());

    let list_spec = OperationBuilder::new("GET", "/api/admin/partitions", "listAdminPartitions")
        .summary("Declared partitioned tables and their health")
        .tag("admin")
        .require_permission(&view_perm)
        .operators_only()
        .response::<AdminPartitionList>(200)
        .build();

    let get_spec = OperationBuilder::new(
        "GET",
        "/api/admin/partitions/{table}",
        "getAdminPartitionTable",
    )
    .summary("One partitioned table and its child partitions")
    .tag("admin")
    .path_param::<String>("table")
    .require_permission(&view_perm)
    .operators_only()
    .response::<AdminPartitionTable>(200)
    .error(
        404,
        "PARTITION_TABLE_NOT_FOUND",
        "no such partitioned table",
    )
    .build();

    let archives_spec = OperationBuilder::new(
        "GET",
        "/api/admin/partitions/{table}/archives",
        "listAdminPartitionArchives",
    )
    .summary("Archived partitions of a table")
    .tag("admin")
    .path_param::<String>("table")
    .require_permission(&view_perm)
    .operators_only()
    .response::<AdminPartitionArchives>(200)
    .error(
        404,
        "PARTITION_TABLE_NOT_FOUND",
        "no such partitioned table",
    )
    .build();

    let pass_spec = OperationBuilder::new(
        "POST",
        "/api/admin/partitions/passes",
        "runAdminPartitionPass",
    )
    .summary("Run a partition maintenance pass")
    .tag("admin")
    .body::<RunPassRequest>(None)
    .require_permission(&manage_perm)
    .operators_only()
    .response::<RunPassResponse>(200)
    .error(
        404,
        "PARTITION_TABLE_NOT_FOUND",
        "no such partitioned table",
    )
    .build();

    let ensure_spec = OperationBuilder::new(
        "POST",
        "/api/admin/partitions/{table}/ensure",
        "ensureAdminPartitions",
    )
    .summary("Create partitions covering a time range")
    .tag("admin")
    .path_param::<String>("table")
    .body::<EnsurePartitionsRequest>(None)
    .require_permission(&manage_perm)
    .operators_only()
    .response::<EnsurePartitionsResponse>(200)
    .error(
        404,
        "PARTITION_TABLE_NOT_FOUND",
        "no such partitioned table",
    )
    .error(400, "PARTITION_RANGE_INVALID", "invalid partition range")
    .error(
        400,
        "PARTITION_RANGE_TOO_LARGE",
        "range exceeds 400 partitions",
    )
    .build();

    let b = Arc::clone(&backend);
    let list_op = AdminOperation::new(
        list_spec,
        Arc::new(move |_req| {
            let b = Arc::clone(&b);
            Box::pin(async move {
                let raw = b.list_tables().await?;
                let tables = raw.iter().map(|t| project_partition_status(t).0).collect();
                json_ok(&AdminPartitionList { tables })
            })
        }),
    );

    let b = Arc::clone(&backend);
    let get_op = AdminOperation::new(
        get_spec,
        Arc::new(move |req| {
            let b = Arc::clone(&b);
            Box::pin(async move {
                let table = req.path_param("table").unwrap_or("");
                let raw = b.list_tables().await?;
                let found = raw
                    .iter()
                    .find(|t| match_table_name(&t.name, table))
                    .ok_or_else(|| {
                        HttpError::new(
                            404,
                            "PARTITION_TABLE_NOT_FOUND",
                            format!("no partitioned table '{table}' is declared"),
                        )
                    })?;
                json_ok(&project_partition_status(found).1)
            })
        }),
    );

    let b = Arc::clone(&backend);
    let archives_op = AdminOperation::new(
        archives_spec,
        Arc::new(move |req| {
            let b = Arc::clone(&b);
            Box::pin(async move {
                let table = req.path_param("table").unwrap_or("");
                let raw = b.list_tables().await?;
                let found = raw
                    .iter()
                    .find(|t| match_table_name(&t.name, table))
                    .ok_or_else(|| {
                        HttpError::new(
                            404,
                            "PARTITION_TABLE_NOT_FOUND",
                            format!("no partitioned table '{table}' is declared"),
                        )
                    })?;
                let items = found
                    .partitions
                    .iter()
                    .filter_map(|p| p.archived.clone())
                    .collect();
                json_ok(&AdminPartitionArchives {
                    table: found.name.clone(),
                    items,
                })
            })
        }),
    );

    let b = Arc::clone(&backend);
    let pass_op = AdminOperation::new(
        pass_spec,
        Arc::new(move |req| {
            let b = Arc::clone(&b);
            Box::pin(async move {
                let body: RunPassRequest = if req.body.is_empty() {
                    RunPassRequest::default()
                } else {
                    serde_json::from_slice(&req.body)
                        .map_err(|e| HttpError::validation(format!("invalid JSON body: {e}")))?
                };
                let all = b.list_tables().await?;
                let target = if let Some(ref tbl) = body.table {
                    let found = all
                        .iter()
                        .find(|t| match_table_name(&t.name, tbl))
                        .ok_or_else(|| {
                            HttpError::new(
                                404,
                                "PARTITION_TABLE_NOT_FOUND",
                                format!("no partitioned table '{tbl}' is declared"),
                            )
                        })?;
                    Some(found.name.clone())
                } else {
                    None
                };
                let actor = req
                    .context()
                    .and_then(|c| c.principal())
                    .map(|p| p.as_str().to_owned());
                let count = b.run_pass(target.as_deref(), actor.as_deref()).await?;
                json_ok(&RunPassResponse { tables: count })
            })
        }),
    );

    let b = backend;
    let ensure_op = AdminOperation::new(
        ensure_spec,
        Arc::new(move |req| {
            let b = Arc::clone(&b);
            Box::pin(async move {
                let table = req.path_param("table").unwrap_or("").to_owned();
                let body: EnsurePartitionsRequest = serde_json::from_slice(&req.body)
                    .map_err(|e| HttpError::validation(format!("invalid ensure range: {e}")))?;
                let all = b.list_tables().await?;
                let found = all
                    .iter()
                    .find(|t| match_table_name(&t.name, &table))
                    .ok_or_else(|| {
                        HttpError::new(
                            404,
                            "PARTITION_TABLE_NOT_FOUND",
                            format!("no partitioned table '{table}' is declared"),
                        )
                    })?;
                if body.to <= body.from || body.from.as_second() < 0 {
                    return Err(HttpError::new(
                        400,
                        "PARTITION_RANGE_INVALID",
                        "partition range must be after 1970-01-01 and end after start",
                    ));
                }
                let interval = parse_interval(&found.interval);
                if count_intervals(interval, body.from, body.to) > MAX_ENSURE_PARTITIONS {
                    return Err(HttpError::new(
                        400,
                        "PARTITION_RANGE_TOO_LARGE",
                        format!("range exceeds {MAX_ENSURE_PARTITIONS} partitions"),
                    ));
                }
                let created = b.ensure_range(&found.name, body.from, body.to).await?;
                json_ok(&EnsurePartitionsResponse {
                    table: found.name.clone(),
                    created,
                })
            })
        }),
    );

    registry.section(
        AdminSection::new("partitions", "Partitions", "/admin/partitions", view_perm)
            .with_icon("i-lucide-database")
            .with_description("Managed PostgreSQL time partitions, retention, and archives.")
            .operators_only()
            .serving(vec![list_op, get_op, archives_op, pass_op, ensure_op]),
    );
}
