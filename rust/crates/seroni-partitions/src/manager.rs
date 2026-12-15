//! Managed partitioned table configuration, PostgreSQL DDL manager, retention, and pass recording.

use std::sync::{Arc, OnceLock};
use std::time::Duration;

use jiff::Timestamp;
use regex::Regex;
use serde::{Deserialize, Serialize};
use seroni_core::{Clock, MigrationFile, MigrationSet, ModuleId};
use seroni_db::Db;
use thiserror::Error;

use crate::bounds::{Interval, PartitionKey, lock_key, parse_partition_name, partition_name};

/// Module id of the partitions migration set.
pub const MODULE_ID: ModuleId = ModuleId::of("partitions");

/// Returns the migration set creating `fw_partition_archives` and `fw_partition_passes`.
pub fn migration_set() -> MigrationSet {
    MigrationSet::new(
        MODULE_ID,
        [
            MigrationFile::embedded(
                "V0001__create_partition_archives_table.sql",
                include_bytes!("../migrations/V0001__create_partition_archives_table.sql"),
            ),
            MigrationFile::embedded(
                "V0002__create_partition_passes_table.sql",
                include_bytes!("../migrations/V0002__create_partition_passes_table.sql"),
            ),
            MigrationFile::embedded(
                "V0003__add_partition_pass_trigger.sql",
                include_bytes!("../migrations/V0003__add_partition_pass_trigger.sql"),
            ),
        ],
    )
}

fn ident_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "static regex is valid")]
        Regex::new(r"^[a-z_][a-z0-9_]*$").expect("valid SQL ident regex")
    })
}

/// Errors returned by [`PartitionManager`].
#[derive(Debug, Error)]
pub enum PartitionError {
    /// Invalid managed table declaration.
    #[error("invalid partition table definition: {0}")]
    InvalidConfig(String),
    /// Database error while inspecting or altering partitions.
    #[error("partition database error: {0}")]
    Database(String),
}

/// Declaration of one PostgreSQL range-partitioned table managed by [`PartitionManager`].
#[derive(Debug, Clone)]
pub struct ManagedTable {
    /// PostgreSQL schema (default `"public"`).
    pub schema: String,
    /// Unqualified parent table name.
    pub table: String,
    /// Partition interval (`day`, `week`, `month`, `year`).
    pub interval: Interval,
    /// Partition key (`id`, `timestamptz`, or `date`).
    pub key: PartitionKey,
    /// Number of future intervals to keep pre-created ahead of current (`>= 1`, default `3`).
    pub lookahead: usize,
    /// Optional retention period (`None` keeps partitions forever).
    pub retention: Option<Duration>,
}

impl ManagedTable {
    /// Creates a managed table declaration in `"public"` schema with `lookahead = 3`.
    pub fn new(table: impl Into<String>, interval: Interval, key: PartitionKey) -> Self {
        Self {
            schema: "public".to_owned(),
            table: table.into(),
            interval,
            key,
            lookahead: 3,
            retention: None,
        }
    }

    /// Sets the PostgreSQL schema name.
    pub fn schema(mut self, schema: impl Into<String>) -> Self {
        self.schema = schema.into();
        self
    }

    /// Sets the lookahead partition count (`>= 1`).
    pub const fn lookahead(mut self, count: usize) -> Self {
        self.lookahead = count;
        self
    }

    /// Sets the retention duration (must be at least one [`Interval::span`]).
    pub const fn retention(mut self, retention: Duration) -> Self {
        self.retention = Some(retention);
        self
    }

    /// Validates identifiers, PostgreSQL 63-byte name limit, lookahead, and retention bounds.
    pub fn validate(&self) -> Result<(), PartitionError> {
        if !ident_re().is_match(&self.schema) || self.schema.len() > 63 {
            return Err(PartitionError::InvalidConfig(format!(
                "invalid schema name {:?}",
                self.schema
            )));
        }
        if !ident_re().is_match(&self.table) || self.table.len() + 10 > 63 {
            return Err(PartitionError::InvalidConfig(format!(
                "table name {:?} must match [a-z_][a-z0-9_]* and leave room for _pYYYYMMDD (max 53 chars)",
                self.table
            )));
        }
        if self.lookahead == 0 || self.lookahead > 366 {
            return Err(PartitionError::InvalidConfig(
                "lookahead must be 1..=366".to_owned(),
            ));
        }
        if let Some(ret) = self.retention
            && ret < self.interval.span()
        {
            return Err(PartitionError::InvalidConfig(
                "retention must be at least one interval span".to_owned(),
            ));
        }
        Ok(())
    }
}

/// How a partition pass was initiated (`LOOP` vs `MANUAL`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum PassTrigger {
    /// Background maintenance loop.
    Loop,
    /// Manual operator invocation.
    Manual,
}

impl PassTrigger {
    /// Wire text stored in `fw_partition_passes.pass_trigger`.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Loop => "LOOP",
            Self::Manual => "MANUAL",
        }
    }
}

/// Summary of one pass over a managed table.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PassSummary {
    /// Parent table name.
    pub table_name: String,
    /// Number of new partitions created.
    pub created: i32,
    /// Number of expired partitions dropped.
    pub dropped: i32,
    /// Number of partitions archived.
    pub archived: i32,
    /// Pass completion timestamp.
    #[serde(with = "seroni_core::instant_serde")]
    pub ended_at: Timestamp,
    /// Trigger kind (`LOOP` or `MANUAL`).
    pub pass_trigger: PassTrigger,
    /// Principal id when manually triggered.
    pub actor: Option<String>,
}

/// Status of one partition child table.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PartitionInfo {
    /// Child partition name.
    pub name: String,
    /// Interval start (UTC) if it matches the framework naming pattern.
    #[serde(default, with = "seroni_core::instant_serde::option")]
    pub start: Option<Timestamp>,
    /// Interval end (UTC, exclusive) if known.
    #[serde(default, with = "seroni_core::instant_serde::option")]
    pub end: Option<Timestamp>,
}

/// Operational manager executing partition creation, retention drops, and status inspection.
#[derive(Clone)]
pub struct PartitionManager {
    db: Db,
    tables: Vec<ManagedTable>,
    clock: Arc<dyn Clock>,
}

impl PartitionManager {
    /// Validates all managed table declarations and builds a [`PartitionManager`].
    pub fn new(
        db: Db,
        tables: Vec<ManagedTable>,
        clock: Arc<dyn Clock>,
    ) -> Result<Self, PartitionError> {
        for t in &tables {
            t.validate()?;
        }
        Ok(Self { db, tables, clock })
    }

    /// Returns the managed table declarations.
    pub fn tables(&self) -> &[ManagedTable] {
        &self.tables
    }

    /// Runs an ensure + retention pass across all managed tables.
    pub async fn run_pass(
        &self,
        trigger: PassTrigger,
        actor: Option<&str>,
    ) -> Result<Vec<PassSummary>, PartitionError> {
        let mut summaries = Vec::with_capacity(self.tables.len());
        for t in &self.tables {
            summaries.push(self.run_table_pass(t, trigger, actor).await?);
        }
        Ok(summaries)
    }

    /// Runs an ensure + retention pass for one table under its PostgreSQL advisory lock.
    pub async fn run_table_pass(
        &self,
        t: &ManagedTable,
        trigger: PassTrigger,
        actor: Option<&str>,
    ) -> Result<PassSummary, PartitionError> {
        let now = self.clock.now();
        let mut tx = self
            .db
            .begin_read_committed()
            .await
            .map_err(|e| PartitionError::Database(e.to_string()))?;

        let key = lock_key(&t.schema, &t.table);
        sqlx::query("SELECT pg_advisory_xact_lock($1)")
            .bind(key)
            .execute(tx.conn())
            .await
            .map_err(|e| PartitionError::Database(e.to_string()))?;

        let existing = self
            .list_child_names_tx(&mut tx, &t.schema, &t.table)
            .await?;
        let mut created = 0_i32;

        let mut cursor = t.interval.start(now);
        for _ in 0..=t.lookahead {
            let next = t.interval.next(cursor);
            let pname = partition_name(&t.table, cursor);
            if !existing.contains(&pname) {
                let lo = t.key.bound(cursor);
                let hi = t.key.bound(next);
                let ddl = format!(
                    "CREATE TABLE IF NOT EXISTS \"{}\".\"{pname}\" PARTITION OF \"{}\".\"{}\" FOR VALUES FROM ('{lo}') TO ('{hi}')",
                    t.schema, t.schema, t.table
                );
                sqlx::query(&ddl)
                    .execute(tx.conn())
                    .await
                    .map_err(|e| PartitionError::Database(e.to_string()))?;
                created += 1;
            }
            cursor = next;
        }

        let mut dropped = 0_i32;
        if let Some(retention) = t.retention {
            let cutoff = now - jiff::SignedDuration::try_from(retention).unwrap_or_default();
            let guard_cutoff =
                now - jiff::SignedDuration::try_from(t.interval.span()).unwrap_or_default();
            let effective_cutoff = cutoff.min(guard_cutoff);
            for child in &existing {
                if let Some(start) = parse_partition_name(&t.table, t.interval, child) {
                    let end = t.interval.next(start);
                    if end <= effective_cutoff {
                        let ddl = format!("DROP TABLE IF EXISTS \"{}\".\"{child}\"", t.schema);
                        sqlx::query(&ddl)
                            .execute(tx.conn())
                            .await
                            .map_err(|e| PartitionError::Database(e.to_string()))?;
                        dropped += 1;
                    }
                }
            }
        }

        let ended_at = self.clock.now();
        let _record = sqlx::query(
            "INSERT INTO fw_partition_passes \
             (table_name, ended_at, ensure_status, retention_status, archive_status, created, dropped, archived, pass_trigger, actor) \
             VALUES ($1, $2, 'OK', $3, 'SKIPPED', $4, $5, 0, $6, $7) \
             ON CONFLICT (table_name) DO UPDATE SET \
               ended_at = EXCLUDED.ended_at, \
               ensure_status = EXCLUDED.ensure_status, \
               retention_status = EXCLUDED.retention_status, \
               archive_status = EXCLUDED.archive_status, \
               created = EXCLUDED.created, \
               dropped = EXCLUDED.dropped, \
               archived = EXCLUDED.archived, \
               pass_trigger = EXCLUDED.pass_trigger, \
               actor = EXCLUDED.actor",
        )
        .bind(&t.table)
        .bind(seroni_db::PgTimestamptz(ended_at))
        .bind(if t.retention.is_some() { "OK" } else { "SKIPPED" })
        .bind(created)
        .bind(dropped)
        .bind(trigger.as_str())
        .bind(actor)
        .execute(tx.conn())
        .await;
        if let Err(err) = _record {
            tracing::debug!(error = %err, table = %t.table, "fw_partition_passes table not present; skipping pass log");
        }

        tx.commit()
            .await
            .map_err(|e| PartitionError::Database(e.to_string()))?;

        Ok(PassSummary {
            table_name: t.table.clone(),
            created,
            dropped,
            archived: 0,
            ended_at,
            pass_trigger: trigger,
            actor: actor.map(ToOwned::to_owned),
        })
    }

    /// Lists existing partitions of `t` from PostgreSQL `pg_inherits`.
    pub async fn list_partitions(
        &self,
        t: &ManagedTable,
    ) -> Result<Vec<PartitionInfo>, PartitionError> {
        let names: Vec<String> = sqlx::query_scalar(
            "SELECT c.relname::text \
             FROM pg_inherits i \
             JOIN pg_class p ON p.oid = i.inhparent \
             JOIN pg_namespace pn ON pn.oid = p.relnamespace \
             JOIN pg_class c ON c.oid = i.inhrelid \
             WHERE pn.nspname = $1 AND p.relname = $2 \
             ORDER BY c.relname",
        )
        .bind(&t.schema)
        .bind(&t.table)
        .fetch_all(self.db.pool())
        .await
        .map_err(|e| PartitionError::Database(e.to_string()))?;

        Ok(names
            .into_iter()
            .map(|name| {
                let start = parse_partition_name(&t.table, t.interval, &name);
                let end = start.map(|s| t.interval.next(s));
                PartitionInfo { name, start, end }
            })
            .collect())
    }

    async fn list_child_names_tx(
        &self,
        tx: &mut seroni_db::Tx,
        schema: &str,
        table: &str,
    ) -> Result<Vec<String>, PartitionError> {
        sqlx::query_scalar(
            "SELECT c.relname::text \
             FROM pg_inherits i \
             JOIN pg_class p ON p.oid = i.inhparent \
             JOIN pg_namespace pn ON pn.oid = p.relnamespace \
             JOIN pg_class c ON c.oid = i.inhrelid \
             WHERE pn.nspname = $1 AND p.relname = $2",
        )
        .bind(schema)
        .bind(table)
        .fetch_all(tx.conn())
        .await
        .map_err(|e| PartitionError::Database(e.to_string()))
    }
}
