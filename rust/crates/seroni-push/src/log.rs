//! Durable push log trait and Memory / PostgreSQL (A1) / Redis Streams (A2) drivers.

use std::collections::BTreeMap;
use std::sync::Mutex;

use jiff::Timestamp;
use serde::{Deserialize, Serialize};
use seroni_core::{BoxFuture, ClientId};
use thiserror::Error;

/// One row taken from `fw_push_outbox` by the relay.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutboxRow {
    /// Outbox row id.
    pub id: i64,
    /// Concrete push topic.
    pub topic: String,
    /// Push event type.
    pub event_type: String,
    /// Owning client identifier, or `None` for the platform client (`NULL` in SQL).
    pub client: Option<String>,
    /// Compact JSON object text.
    pub data: String,
    /// Timestamp when the outbox row was written.
    pub created_at: Timestamp,
}

/// Names the open streams to end via `fw_push_end` (push contract section 7 & amendment 7):
/// a stream ends when its principal, field device, or field login family matches any non-empty
/// field.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct StreamHolder {
    /// Principal id whose streams should end.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub principal: Option<String>,
    /// Field device id whose streams should end.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device: Option<String>,
    /// Session or field login family id whose streams should end.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
}

impl StreamHolder {
    /// Reports whether no target field is set (or all set fields are empty).
    #[must_use]
    pub fn is_zero(&self) -> bool {
        self.principal.as_deref().is_none_or(str::is_empty)
            && self.device.as_deref().is_none_or(str::is_empty)
            && self.session.as_deref().is_none_or(str::is_empty)
    }
}

/// Asynchronous notification emitted on the PostgreSQL A1 log channels (`fw_push_log`,
/// `fw_push_end`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LogNotification {
    /// The log grew to at least this id (`pg_notify('fw_push_log', <highest id>)`).
    Grown(u64),
    /// End open streams matching this holder (`pg_notify('fw_push_end', <holder JSON>)`).
    End(StreamHolder),
}

/// One persisted push log entry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushEntry {
    /// Monotonically increasing log id (`>= 1`).
    pub id: u64,
    /// Concrete push topic.
    pub topic: String,
    /// Push event type.
    pub event_type: String,
    /// Owning client identifier, or `None` for the platform client (`_platform`).
    pub client: Option<String>,
    /// Compact JSON object text.
    pub data: String,
    /// Log timestamp.
    pub logged_at: Timestamp,
}

impl PushEntry {
    /// Reports whether a stream belonging to `stream_client` should receive this entry
    /// (push contract section 5: `_platform` sees everything; a client sees its own + platform pushes).
    #[must_use]
    pub fn visible_to(&self, stream_client: &str) -> bool {
        if stream_client == ClientId::platform().as_str() {
            return true;
        }
        match &self.client {
            None => true,
            Some(c) => c == stream_client,
        }
    }
}

/// Outcome of a replay query for a resuming stream.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReplayOutcome {
    /// Deliver these matching entries in ascending id order.
    Events(Vec<PushEntry>),
    /// Emit a `reset` frame with `reason` (`"retention"` or `"unknown-id"`) and `latest`.
    Reset {
        /// Reset reason.
        reason: &'static str,
        /// Highest log id currently known.
        latest: u64,
    },
}

/// Errors produced by a push log driver.
#[derive(Debug, Error)]
#[error("{0}")]
pub struct PushLogError(pub String);

/// Durable push log backend (`memory`, `postgres`, or `redis`).
pub trait PushLog: Send + Sync {
    /// Appends a push entry and returns the assigned log id.
    fn append<'a>(
        &'a self,
        topic: String,
        event_type: String,
        client: Option<String>,
        compact_data: String,
        now: Timestamp,
    ) -> BoxFuture<'a, Result<PushEntry, PushLogError>>;

    /// Returns `(trimmed_id, latest_id)`: `trimmed_id` is the highest id removed by retention
    /// (0 when nothing trimmed); `latest_id` is the highest id present (0 when empty).
    fn bounds<'a>(&'a self) -> BoxFuture<'a, Result<(u64, u64), PushLogError>>;

    /// Reads all entries with `id > after_id` matching any topic in `topics` and visible to `client`,
    /// in ascending id order.
    fn read_after<'a>(
        &'a self,
        after_id: u64,
        topics: &'a [String],
        client: &'a str,
    ) -> BoxFuture<'a, Result<Vec<PushEntry>, PushLogError>>;

    /// Deletes entries logged before `cutoff` and returns the deleted count.
    fn trim_before<'a>(&'a self, cutoff: Timestamp) -> BoxFuture<'a, Result<u64, PushLogError>>;
}

/// Computes the replay outcome for a resuming stream given raw `last_event_id`
/// (push contract 6.2 step 2, sections 5 & 7, `conformance/push/replay.json`).
///
/// # Errors
///
/// Returns [`PushLogError`] if the underlying log cannot be queried.
pub async fn replay_for(
    log: &dyn PushLog,
    topics: &[String],
    client: &str,
    last_event_id: Option<&str>,
) -> Result<ReplayOutcome, PushLogError> {
    let Some(raw_id) = last_event_id else {
        return Ok(ReplayOutcome::Events(Vec::new()));
    };
    if raw_id.trim().is_empty() {
        return Ok(ReplayOutcome::Events(Vec::new()));
    }
    let (trimmed, latest) = log.bounds().await?;
    let parsed = parse_non_negative_u64(raw_id);
    let Some(after_id) = parsed else {
        return Ok(ReplayOutcome::Reset {
            reason: "unknown-id",
            latest,
        });
    };
    if after_id > latest {
        return Ok(ReplayOutcome::Reset {
            reason: "unknown-id",
            latest,
        });
    }
    if after_id < trimmed {
        return Ok(ReplayOutcome::Reset {
            reason: "retention",
            latest,
        });
    }
    if after_id == latest {
        return Ok(ReplayOutcome::Events(Vec::new()));
    }
    let entries = log.read_after(after_id, topics, client).await?;
    Ok(ReplayOutcome::Events(entries))
}

fn parse_non_negative_u64(s: &str) -> Option<u64> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse::<u64>().ok()
}

struct MemState {
    entries: BTreeMap<u64, PushEntry>,
    trimmed: u64,
    latest: u64,
}

/// In-memory [`PushLog`] for tests and single-instance development.
pub struct MemoryPushLog {
    state: Mutex<MemState>,
}

impl Default for MemoryPushLog {
    fn default() -> Self {
        Self::new()
    }
}

impl MemoryPushLog {
    /// Creates an empty in-memory push log.
    #[must_use]
    pub fn new() -> Self {
        Self {
            state: Mutex::new(MemState {
                entries: BTreeMap::new(),
                trimmed: 0,
                latest: 0,
            }),
        }
    }

    /// Seeds explicit entries and trimmed watermark (for conformance testing).
    pub fn seed(&self, entries: Vec<PushEntry>, trimmed: u64) {
        if let Ok(mut st) = self.state.lock() {
            st.entries.clear();
            st.trimmed = trimmed;
            st.latest = trimmed;
            for e in entries {
                if e.id > st.latest {
                    st.latest = e.id;
                }
                st.entries.insert(e.id, e);
            }
        }
    }
}

impl PushLog for MemoryPushLog {
    fn append<'a>(
        &'a self,
        topic: String,
        event_type: String,
        client: Option<String>,
        compact_data: String,
        now: Timestamp,
    ) -> BoxFuture<'a, Result<PushEntry, PushLogError>> {
        Box::pin(async move {
            let mut st = self
                .state
                .lock()
                .map_err(|_| PushLogError("push log lock poisoned".to_owned()))?;
            st.latest += 1;
            let entry = PushEntry {
                id: st.latest,
                topic,
                event_type,
                client,
                data: compact_data,
                logged_at: now,
            };
            st.entries.insert(entry.id, entry.clone());
            Ok(entry)
        })
    }

    fn bounds<'a>(&'a self) -> BoxFuture<'a, Result<(u64, u64), PushLogError>> {
        Box::pin(async move {
            let st = self
                .state
                .lock()
                .map_err(|_| PushLogError("push log lock poisoned".to_owned()))?;
            Ok((st.trimmed, st.latest))
        })
    }

    fn read_after<'a>(
        &'a self,
        after_id: u64,
        topics: &'a [String],
        client: &'a str,
    ) -> BoxFuture<'a, Result<Vec<PushEntry>, PushLogError>> {
        Box::pin(async move {
            let st = self
                .state
                .lock()
                .map_err(|_| PushLogError("push log lock poisoned".to_owned()))?;
            let out = st
                .entries
                .range((after_id + 1)..)
                .map(|(_, e)| e)
                .filter(|e| topics.iter().any(|t| t == &e.topic) && e.visible_to(client))
                .cloned()
                .collect();
            Ok(out)
        })
    }

    fn trim_before<'a>(&'a self, cutoff: Timestamp) -> BoxFuture<'a, Result<u64, PushLogError>> {
        Box::pin(async move {
            let mut st = self
                .state
                .lock()
                .map_err(|_| PushLogError("push log lock poisoned".to_owned()))?;
            let to_remove: Vec<u64> = st
                .entries
                .iter()
                .filter(|(_, e)| e.logged_at < cutoff)
                .map(|(id, _)| *id)
                .collect();
            let count = to_remove.len() as u64;
            for id in to_remove {
                st.entries.remove(&id);
                if id > st.trimmed {
                    st.trimmed = id;
                }
            }
            Ok(count)
        })
    }
}

#[cfg(feature = "postgres")]
mod pg {
    use std::time::Duration;

    use jiff::Timestamp;
    use seroni_core::{BoxFuture, MigrationFile, MigrationSet, ModuleId, StartupError};
    use seroni_db::{Db, PgTimestamptz};
    use seroni_partitions::{Interval, ManagedTable, PartitionKey, PartitionManager};
    use sqlx::postgres::PgListener;
    use sqlx::{PgConnection, query, query_as, query_scalar};
    use tokio_util::sync::CancellationToken;

    use super::{LogNotification, OutboxRow, PushEntry, PushLog, PushLogError, StreamHolder};

    /// Module id of the push PostgreSQL migration set.
    pub const PUSH_MODULE_ID: ModuleId = ModuleId::of("push");

    /// Name of the partitioned A1 push log table (`fw_push_log`), registered with `seroni-partitions`.
    pub const LOG_TABLE: &str = "fw_push_log";

    /// PostgreSQL `NOTIFY` channel fired when a push is inserted into `fw_push_outbox`.
    pub const CHANNEL_OUTBOX: &str = "fw_push_outbox";

    /// PostgreSQL `NOTIFY` channel fired when the relay logs pushes (payload: highest id).
    pub const CHANNEL_LOG: &str = "fw_push_log";

    /// PostgreSQL `NOTIFY` channel fired to end open streams of a [`StreamHolder`] (payload: JSON).
    pub const CHANNEL_END: &str = "fw_push_end";

    /// SQL statement taking the oldest outbox rows in id order under `FOR UPDATE` (matching Go
    /// `takeSQL`).
    pub const TAKE_OUTBOX_SQL: &str = "SELECT id, topic, type, coalesce(client, ''), data, created_at\n\
FROM fw_push_outbox ORDER BY id LIMIT $1 FOR UPDATE";

    /// SQL statement advancing `fw_push_log_head.last_id` by `$1` under its row lock (matching Go
    /// `takeIDsSQL`).
    pub const TAKE_IDS_SQL: &str = "UPDATE fw_push_log_head\n\
SET last_id = GREATEST(last_id, (SELECT coalesce(max(id), 0) FROM fw_push_log)) + $1\n\
RETURNING last_id";

    /// SQL statement bulk-inserting relayed rows into `fw_push_log` (matching Go `appendSQL`).
    pub const APPEND_SQL: &str = "INSERT INTO fw_push_log (id, topic, type, client, data, logged_at)\n\
SELECT r.id, r.topic, r.type, r.client, r.data, $6\n\
FROM unnest($1::bigint[], $2::text[], $3::text[], $4::text[], $5::text[]) AS r(id, topic, type, client, data)";

    /// SQL statement reading entries above `GREATEST($1, trimmed_id)` in primary-key order
    /// (matching Go `readAfterSQL`).
    pub const READ_AFTER_SQL: &str = "SELECT id, topic, type, coalesce(client, ''), data, logged_at FROM fw_push_log\n\
WHERE id > GREATEST($1::bigint, (SELECT trimmed_id FROM fw_push_log_head)) ORDER BY id LIMIT $2";

    /// SQL statement reading the newest `$1` entries above `trimmed_id`, returned oldest first
    /// (matching Go `newestSQL`).
    pub const NEWEST_SQL: &str = "SELECT id, topic, type, client, data, logged_at FROM (\n\
SELECT id, topic, type, coalesce(client, '') AS client, data, logged_at FROM fw_push_log\n\
WHERE id > (SELECT trimmed_id FROM fw_push_log_head) ORDER BY id DESC LIMIT $1\n\
) newest ORDER BY id";

    /// SQL statement reading `last_id` from `fw_push_log_head` (matching Go `latestSQL`).
    pub const LATEST_SQL: &str = "SELECT last_id FROM fw_push_log_head";

    /// SQL statement computing the retention edge (matching Go `trimmedSQL`).
    pub const TRIMMED_SQL: &str = "SELECT GREATEST(trimmed_id, coalesce((SELECT min(id) FROM fw_push_log) - 1, last_id))\n\
FROM fw_push_log_head";

    /// SQL statement advancing `trimmed_id` without deleting rows and keeping the newest row
    /// (matching Go `pruneSQL`).
    pub const PRUNE_SQL: &str = "WITH head AS (SELECT trimmed_id FROM fw_push_log_head FOR UPDATE),\n\
     newest AS (SELECT coalesce(max(id), 0) AS id FROM fw_push_log)\n\
UPDATE fw_push_log_head h\n\
SET trimmed_id = GREATEST(head.trimmed_id, LEAST(newest.id - 1, GREATEST(\n\
    coalesce((SELECT max(l.id) FROM fw_push_log l\n\
              WHERE l.logged_at < date_trunc('day', $1::timestamptz, 'UTC')), 0),\n\
    coalesce((SELECT min(l.id) FROM fw_push_log l\n\
              WHERE l.id > head.trimmed_id AND l.logged_at >= $1), newest.id) - 1)))\n\
FROM head, newest\n\
RETURNING h.trimmed_id - head.trimmed_id";

    type RawLogRow = (i64, String, String, String, String, PgTimestamptz);

    fn map_raw_row((id, topic, event_type, client_text, data, logged_at): RawLogRow) -> PushEntry {
        PushEntry {
            id: id.max(0).cast_unsigned(),
            topic,
            event_type,
            client: if client_text.is_empty() {
                None
            } else {
                Some(client_text)
            },
            data,
            logged_at: logged_at.0,
        }
    }

    /// Returns the migration set creating `fw_push_outbox`, `fw_push_log_head`, and the
    /// day-partitioned `fw_push_log` table (`V0001` and `V0002`, byte-identical to Go and Java).
    #[must_use]
    pub fn migration_set() -> MigrationSet {
        MigrationSet::new(
            PUSH_MODULE_ID,
            [
                MigrationFile::embedded(
                    "V0001__create_push_tables.sql",
                    include_bytes!("../migrations/V0001__create_push_tables.sql"),
                ),
                MigrationFile::embedded(
                    "V0002__partition_push_log.sql",
                    include_bytes!("../migrations/V0002__partition_push_log.sql"),
                ),
            ],
        )
    }

    /// Declares `fw_push_log`, the A1 log's table, for [`PartitionManager`] (push contract
    /// section 4 & amendment 18): partitioned by UTC day on `logged_at`, three days created
    /// ahead, and a partition dropped once its whole day ended 24 hours ago.
    #[must_use]
    pub fn log_table() -> ManagedTable {
        ManagedTable::new(
            LOG_TABLE,
            Interval::Day,
            PartitionKey::by_column("logged_at"),
        )
        .lookahead(3)
        .retention(Duration::from_secs(24 * 3600))
    }

    /// Verifies that `fw_push_log` is registered with `parts` (matching Go's
    /// `push.LogPartitions(parts)` start-up check in push contract amendment 18).
    ///
    /// # Errors
    ///
    /// Returns a [`StartupError`] keyed `(module = "push", key = "fw_push_log")` when `parts` is
    /// `None` or does not manage `fw_push_log`.
    pub fn log_partitions(parts: Option<&PartitionManager>) -> Result<(), StartupError> {
        let registered = parts.is_some_and(|p| p.tables().iter().any(|t| t.table == LOG_TABLE));
        if registered {
            return Ok(());
        }
        Err(StartupError::of(
            Some(PUSH_MODULE_ID.as_str()),
            Some(LOG_TABLE),
            "the table fw_push_log is not registered with the partition manager: add seroni_push::log_table() to PartitionManager::new, pass the PartitionManager to seroni_push::log_partitions / PostgresPushLog::with_partitions, and build the partitions before this module",
        ))
    }

    /// PostgreSQL push log driver A1 (`fw_push_outbox`, `fw_push_log_head`, and partitioned
    /// `fw_push_log`; push contract section 4 & amendment 18).
    #[derive(Clone)]
    pub struct PostgresPushLog {
        db: Db,
    }

    impl PostgresPushLog {
        /// Creates a PostgreSQL push log backed by `db`.
        ///
        /// The partitions of `fw_push_log` must exist for the instants given to append: use
        /// [`log_table`] with [`PartitionManager`] and prefer [`Self::with_partitions`] at
        /// start-up to enforce registration.
        #[must_use]
        pub const fn new(db: Db) -> Self {
            Self { db }
        }

        /// Verifies that `fw_push_log` is registered with `parts` via [`log_partitions`] and
        /// returns a [`PostgresPushLog`] backed by `db`.
        ///
        /// # Errors
        ///
        /// Returns [`StartupError`] when `parts` is `None` or does not manage `fw_push_log`.
        pub fn with_partitions(
            db: Db,
            parts: Option<&PartitionManager>,
        ) -> Result<Self, StartupError> {
            log_partitions(parts)?;
            Ok(Self::new(db))
        }

        /// Returns the underlying database handle.
        #[must_use]
        pub const fn db(&self) -> &Db {
            &self.db
        }

        /// Appends `rows` inside the caller's transaction (`conn`), acquiring contiguous ids from
        /// `fw_push_log_head.last_id`, inserting into `fw_push_log`, and issuing
        /// `pg_notify('fw_push_log', <last_id>)` (matching Go's `PostgresLog.Append`).
        ///
        /// # Errors
        ///
        /// Returns [`PushLogError`] on database error (including missing partition `23514` or
        /// missing `fw_push_log_head` row).
        pub async fn append_in_tx(
            &self,
            conn: &mut PgConnection,
            rows: &[OutboxRow],
            at: Timestamp,
        ) -> Result<Vec<PushEntry>, PushLogError> {
            if rows.is_empty() {
                return Ok(Vec::new());
            }
            let count = i64::try_from(rows.len())
                .map_err(|_| PushLogError("batch too large".to_owned()))?;
            let last: i64 = query_scalar(TAKE_IDS_SQL)
                .bind(count)
                .fetch_one(&mut *conn)
                .await
                .map_err(|e| {
                    PushLogError(format!(
                        "push: take the log's next ids from fw_push_log_head: {e}"
                    ))
                })?;
            let first = last - count + 1;
            let mut ids = Vec::with_capacity(rows.len());
            let mut topics = Vec::with_capacity(rows.len());
            let mut types = Vec::with_capacity(rows.len());
            let mut clients: Vec<Option<&str>> = Vec::with_capacity(rows.len());
            let mut data = Vec::with_capacity(rows.len());
            let mut entries = Vec::with_capacity(rows.len());
            for (i, r) in rows.iter().enumerate() {
                let offset = i64::try_from(i)
                    .map_err(|_| PushLogError("batch index overflow".to_owned()))?;
                let id = first + offset;
                let client_opt = r.client.as_deref().filter(|c| !c.is_empty());
                ids.push(id);
                topics.push(r.topic.as_str());
                types.push(r.event_type.as_str());
                clients.push(client_opt);
                data.push(r.data.as_str());
                entries.push(PushEntry {
                    id: id.max(0).cast_unsigned(),
                    topic: r.topic.clone(),
                    event_type: r.event_type.clone(),
                    client: client_opt.map(ToOwned::to_owned),
                    data: r.data.clone(),
                    logged_at: at,
                });
            }
            query(APPEND_SQL)
                .bind(&ids)
                .bind(&topics)
                .bind(&types)
                .bind(&clients)
                .bind(&data)
                .bind(PgTimestamptz(at))
                .execute(&mut *conn)
                .await
                .map_err(|e| PushLogError(format!("push: append to the log: {e}")))?;
            query("SELECT pg_notify($1, $2)")
                .bind(CHANNEL_LOG)
                .bind(last.to_string())
                .execute(&mut *conn)
                .await
                .map_err(|e| PushLogError(format!("push: notify the log's followers: {e}")))?;
            Ok(entries)
        }

        /// Relays up to `limit` pending rows from `fw_push_outbox` into `fw_push_log` in id order
        /// inside a single `READ COMMITTED` transaction, deleting them from `fw_push_outbox` and
        /// issuing `pg_notify('fw_push_log', <last_id>)`.
        ///
        /// # Errors
        ///
        /// Returns [`PushLogError`] on database error.
        pub async fn relay_batch(
            &self,
            limit: i64,
            now: Timestamp,
        ) -> Result<Vec<PushEntry>, PushLogError> {
            let mut tx = self
                .db
                .begin_read_committed()
                .await
                .map_err(|e| PushLogError(e.to_string()))?;
            let raw: Vec<RawLogRow> = query_as(TAKE_OUTBOX_SQL)
                .bind(limit)
                .fetch_all(tx.conn())
                .await
                .map_err(|e| PushLogError(e.to_string()))?;

            if raw.is_empty() {
                tx.commit().await.map_err(|e| PushLogError(e.to_string()))?;
                return Ok(Vec::new());
            }

            let mut outbox_ids = Vec::with_capacity(raw.len());
            let mut rows = Vec::with_capacity(raw.len());
            for (id, topic, event_type, client_text, data, created_at) in raw {
                outbox_ids.push(id);
                rows.push(OutboxRow {
                    id,
                    topic,
                    event_type,
                    client: if client_text.is_empty() {
                        None
                    } else {
                        Some(client_text)
                    },
                    data,
                    created_at: created_at.0,
                });
            }

            let relayed = self.append_in_tx(tx.conn(), &rows, now).await?;
            query("DELETE FROM fw_push_outbox WHERE id = ANY($1)")
                .bind(&outbox_ids)
                .execute(tx.conn())
                .await
                .map_err(|e| PushLogError(e.to_string()))?;
            tx.commit().await.map_err(|e| PushLogError(e.to_string()))?;
            Ok(relayed)
        }

        /// Reads up to `limit` entries with `id > GREATEST(after_id, trimmed_id)` in ascending id
        /// order using each partition's primary-key index (matching Go's `PostgresLog.ReadAfter`).
        ///
        /// # Errors
        ///
        /// Returns [`PushLogError`] on database error.
        pub async fn read_after_limit(
            &self,
            after_id: u64,
            limit: i64,
        ) -> Result<Vec<PushEntry>, PushLogError> {
            let rows: Vec<RawLogRow> = query_as(READ_AFTER_SQL)
                .bind(i64::try_from(after_id).unwrap_or(i64::MAX))
                .bind(limit)
                .fetch_all(self.db.pool())
                .await
                .map_err(|e| PushLogError(format!("push: read the log: {e}")))?;
            Ok(rows.into_iter().map(map_raw_row).collect())
        }

        /// Reads the newest `limit` entries above `trimmed_id`, returned oldest first (matching
        /// Go's `PostgresLog.Newest`).
        ///
        /// # Errors
        ///
        /// Returns [`PushLogError`] on database error.
        pub async fn newest(&self, limit: i64) -> Result<Vec<PushEntry>, PushLogError> {
            let rows: Vec<RawLogRow> = query_as(NEWEST_SQL)
                .bind(limit)
                .fetch_all(self.db.pool())
                .await
                .map_err(|e| PushLogError(format!("push: read the log: {e}")))?;
            Ok(rows.into_iter().map(map_raw_row).collect())
        }

        /// Returns `fw_push_log_head.last_id` (matching Go's `PostgresLog.Latest`). Never falls,
        /// even when every partition has been dropped.
        ///
        /// # Errors
        ///
        /// Returns [`PushLogError`] on database error.
        pub async fn latest(&self) -> Result<u64, PushLogError> {
            let id: i64 = query_scalar(LATEST_SQL)
                .fetch_one(self.db.pool())
                .await
                .map_err(|e| PushLogError(format!("push: read the log's last id: {e}")))?;
            Ok(id.max(0).cast_unsigned())
        }

        /// Returns the highest id retention or a dropped partition has removed (matching Go's
        /// `PostgresLog.Trimmed`). On an empty table this equals `last_id`.
        ///
        /// # Errors
        ///
        /// Returns [`PushLogError`] on database error.
        pub async fn trimmed(&self) -> Result<u64, PushLogError> {
            let id: i64 = query_scalar(TRIMMED_SQL)
                .fetch_one(self.db.pool())
                .await
                .map_err(|e| PushLogError(format!("push: read the log's first id: {e}")))?;
            Ok(id.max(0).cast_unsigned())
        }

        /// Advances `fw_push_log_head.trimmed_id` past entries older than `before` without
        /// deleting any rows, always keeping the newest row visible, and returns how far
        /// `trimmed_id` moved (matching Go's `PostgresLog.Prune`).
        ///
        /// # Errors
        ///
        /// Returns [`PushLogError`] on database error.
        pub async fn prune(&self, before: Timestamp) -> Result<u64, PushLogError> {
            let moved: i64 = query_scalar(PRUNE_SQL)
                .bind(PgTimestamptz(before))
                .fetch_one(self.db.pool())
                .await
                .map_err(|e| PushLogError(format!("push: prune the log: {e}")))?;
            Ok(moved.max(0).cast_unsigned())
        }

        /// Broadcasts `pg_notify('fw_push_end', <holder JSON>)` to end matching streams across
        /// every host instance (matching Go's `PostgresLog.End`).
        ///
        /// # Errors
        ///
        /// Returns [`PushLogError`] if `holder` is empty, serialization fails, or the database
        /// rejects the notification.
        pub async fn end_streams(&self, holder: &StreamHolder) -> Result<(), PushLogError> {
            if holder.is_zero() {
                return Err(PushLogError(
                    "push: end_streams of a holder that names nobody".to_owned(),
                ));
            }
            let payload = serde_json::to_string(holder)
                .map_err(|e| PushLogError(format!("push: encode holder: {e}")))?;
            query("SELECT pg_notify($1, $2)")
                .bind(CHANNEL_END)
                .bind(payload)
                .execute(self.db.pool())
                .await
                .map_err(|e| PushLogError(format!("push: notify the end of streams: {e}")))?;
            Ok(())
        }

        /// Checks that the log's PostgreSQL database is reachable (matching Go's
        /// `PostgresLog.Ping`).
        ///
        /// # Errors
        ///
        /// Returns [`PushLogError`] when the database ping fails.
        pub async fn ping(&self) -> Result<(), PushLogError> {
            self.db
                .ping()
                .await
                .map_err(|e| PushLogError(e.to_string()))
        }

        /// Listens on `fw_push_log` and `fw_push_end` on a dedicated connection, invoking
        /// `on_listening` once the `LISTEN`s are active and `on_note` for each notification until
        /// `cancel` is triggered (matching Go's `PostgresLog.Follow`).
        ///
        /// # Errors
        ///
        /// Returns [`PushLogError`] if the listener connection cannot be established or fails.
        pub async fn follow<R, F>(
            &self,
            cancel: CancellationToken,
            on_listening: R,
            mut on_note: F,
        ) -> Result<(), PushLogError>
        where
            R: FnOnce(),
            F: FnMut(LogNotification),
        {
            let mut listener = PgListener::connect_with(self.db.pool())
                .await
                .map_err(|e| PushLogError(format!("push: take a connection to listen: {e}")))?;
            listener
                .listen_all([CHANNEL_LOG, CHANNEL_END])
                .await
                .map_err(|e| PushLogError(format!("push: listen on push channels: {e}")))?;
            on_listening();
            loop {
                tokio::select! {
                    () = cancel.cancelled() => return Ok(()),
                    res = listener.recv() => {
                        let note = res.map_err(|e| {
                            PushLogError(format!("push: wait for a notification: {e}"))
                        })?;
                        match note.channel() {
                            CHANNEL_LOG => {
                                let id = note.payload().parse::<u64>().unwrap_or(0);
                                on_note(LogNotification::Grown(id));
                            }
                            CHANNEL_END => {
                                if let Ok(h) = serde_json::from_str::<StreamHolder>(note.payload())
                                    && !h.is_zero()
                                {
                                    on_note(LogNotification::End(h));
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }
        }
    }

    impl PushLog for PostgresPushLog {
        fn append<'a>(
            &'a self,
            topic: String,
            event_type: String,
            client: Option<String>,
            compact_data: String,
            now: Timestamp,
        ) -> BoxFuture<'a, Result<PushEntry, PushLogError>> {
            Box::pin(async move {
                let row = OutboxRow {
                    id: 0,
                    topic,
                    event_type,
                    client,
                    data: compact_data,
                    created_at: now,
                };
                let mut tx = self
                    .db
                    .begin_read_committed()
                    .await
                    .map_err(|e| PushLogError(e.to_string()))?;
                let mut inserted = self.append_in_tx(tx.conn(), &[row], now).await?;
                tx.commit().await.map_err(|e| PushLogError(e.to_string()))?;
                inserted
                    .pop()
                    .ok_or_else(|| PushLogError("push: append returned no entry".to_owned()))
            })
        }

        fn bounds<'a>(&'a self) -> BoxFuture<'a, Result<(u64, u64), PushLogError>> {
            Box::pin(async move {
                let (trimmed, latest): (i64, i64) = query_as(
                    "SELECT GREATEST(trimmed_id, coalesce((SELECT min(id) FROM fw_push_log) - 1, last_id)), last_id \
                     FROM fw_push_log_head",
                )
                .fetch_one(self.db.pool())
                .await
                .map_err(|e| PushLogError(e.to_string()))?;
                Ok((
                    trimmed.max(0).cast_unsigned(),
                    latest.max(0).cast_unsigned(),
                ))
            })
        }

        fn read_after<'a>(
            &'a self,
            after_id: u64,
            topics: &'a [String],
            client: &'a str,
        ) -> BoxFuture<'a, Result<Vec<PushEntry>, PushLogError>> {
            Box::pin(async move {
                let rows: Vec<RawLogRow> = query_as(
                    "SELECT id, topic, type, coalesce(client, ''), data, logged_at FROM fw_push_log \
                     WHERE id > GREATEST($1::bigint, (SELECT trimmed_id FROM fw_push_log_head)) \
                       AND topic = ANY($2) \
                     ORDER BY id ASC",
                )
                .bind(i64::try_from(after_id).unwrap_or(i64::MAX))
                .bind(topics)
                .fetch_all(self.db.pool())
                .await
                .map_err(|e| PushLogError(e.to_string()))?;
                Ok(rows
                    .into_iter()
                    .map(map_raw_row)
                    .filter(|e| e.visible_to(client))
                    .collect())
            })
        }

        fn trim_before<'a>(
            &'a self,
            cutoff: Timestamp,
        ) -> BoxFuture<'a, Result<u64, PushLogError>> {
            Box::pin(async move { self.prune(cutoff).await })
        }
    }
}

#[cfg(feature = "postgres")]
pub use pg::{
    APPEND_SQL, CHANNEL_END, CHANNEL_LOG, CHANNEL_OUTBOX, LATEST_SQL, LOG_TABLE, NEWEST_SQL,
    PRUNE_SQL, PUSH_MODULE_ID, PostgresPushLog, READ_AFTER_SQL, TAKE_IDS_SQL, TAKE_OUTBOX_SQL,
    TRIMMED_SQL, log_partitions, log_table, migration_set,
};

#[cfg(feature = "redis")]
mod rd {
    use jiff::Timestamp;
    use serde::{Deserialize, Serialize};
    use seroni_core::BoxFuture;
    use seroni_redis::RedisConnection;

    use super::{PushEntry, PushLog, PushLogError};

    /// Redis Streams push log driver A2 (`XADD`/`XRANGE`/`XTRIM`).
    pub struct RedisPushLog {
        conn: RedisConnection,
        stream_key: String,
        seq_key: String,
        trimmed_key: String,
    }

    #[derive(Serialize, Deserialize)]
    struct StoredStreamEntry {
        id: u64,
        topic: String,
        event_type: String,
        client: Option<String>,
        data: String,
        #[serde(with = "seroni_core::instant_serde")]
        logged_at: Timestamp,
    }

    impl RedisPushLog {
        /// Creates a Redis Streams push log using `prefix` (e.g. `"fw:push"`).
        #[must_use]
        pub fn new(conn: RedisConnection, prefix: impl Into<String>) -> Self {
            let p = prefix.into();
            Self {
                conn,
                stream_key: format!("{p}:stream"),
                seq_key: format!("{p}:seq"),
                trimmed_key: format!("{p}:trimmed"),
            }
        }
    }

    impl PushLog for RedisPushLog {
        fn append<'a>(
            &'a self,
            topic: String,
            event_type: String,
            client: Option<String>,
            compact_data: String,
            now: Timestamp,
        ) -> BoxFuture<'a, Result<PushEntry, PushLogError>> {
            Box::pin(async move {
                let mut mgr = self.conn.manager();
                let id: u64 = redis::cmd("INCR")
                    .arg(&self.seq_key)
                    .query_async(&mut mgr)
                    .await
                    .map_err(|e| PushLogError(e.to_string()))?;
                let payload = serde_json::to_string(&StoredStreamEntry {
                    id,
                    topic: topic.clone(),
                    event_type: event_type.clone(),
                    client: client.clone(),
                    data: compact_data.clone(),
                    logged_at: now,
                })
                .map_err(|e| PushLogError(e.to_string()))?;
                let stream_id = format!("{id}-0");
                let _: String = redis::cmd("XADD")
                    .arg(&self.stream_key)
                    .arg(&stream_id)
                    .arg("v")
                    .arg(&payload)
                    .query_async(&mut mgr)
                    .await
                    .map_err(|e| PushLogError(e.to_string()))?;
                Ok(PushEntry {
                    id,
                    topic,
                    event_type,
                    client,
                    data: compact_data,
                    logged_at: now,
                })
            })
        }

        fn bounds<'a>(&'a self) -> BoxFuture<'a, Result<(u64, u64), PushLogError>> {
            Box::pin(async move {
                let mut mgr = self.conn.manager();
                let latest: Option<u64> = redis::cmd("GET")
                    .arg(&self.seq_key)
                    .query_async(&mut mgr)
                    .await
                    .map_err(|e| PushLogError(e.to_string()))?;
                let trimmed: Option<u64> = redis::cmd("GET")
                    .arg(&self.trimmed_key)
                    .query_async(&mut mgr)
                    .await
                    .map_err(|e| PushLogError(e.to_string()))?;
                Ok((trimmed.unwrap_or(0), latest.unwrap_or(0)))
            })
        }

        fn read_after<'a>(
            &'a self,
            after_id: u64,
            topics: &'a [String],
            client: &'a str,
        ) -> BoxFuture<'a, Result<Vec<PushEntry>, PushLogError>> {
            Box::pin(async move {
                let mut mgr = self.conn.manager();
                let start = format!("{}-0", after_id + 1);
                let rows: Vec<(String, Vec<(String, String)>)> = redis::cmd("XRANGE")
                    .arg(&self.stream_key)
                    .arg(&start)
                    .arg("+")
                    .query_async(&mut mgr)
                    .await
                    .map_err(|e| PushLogError(e.to_string()))?;
                let mut out = Vec::new();
                for (_, fields) in rows {
                    if let Some((_, json_str)) = fields.into_iter().find(|(k, _)| k == "v")
                        && let Ok(s) = serde_json::from_str::<StoredStreamEntry>(&json_str)
                    {
                        let entry = PushEntry {
                            id: s.id,
                            topic: s.topic,
                            event_type: s.event_type,
                            client: s.client,
                            data: s.data,
                            logged_at: s.logged_at,
                        };
                        if topics.iter().any(|t| t == &entry.topic) && entry.visible_to(client) {
                            out.push(entry);
                        }
                    }
                }
                Ok(out)
            })
        }

        fn trim_before<'a>(
            &'a self,
            cutoff: Timestamp,
        ) -> BoxFuture<'a, Result<u64, PushLogError>> {
            Box::pin(async move {
                let mut mgr = self.conn.manager();
                let rows: Vec<(String, Vec<(String, String)>)> = redis::cmd("XRANGE")
                    .arg(&self.stream_key)
                    .arg("-")
                    .arg("+")
                    .query_async(&mut mgr)
                    .await
                    .map_err(|e| PushLogError(e.to_string()))?;
                let mut deleted = 0_u64;
                let mut max_trimmed = 0_u64;
                for (sid, fields) in rows {
                    if let Some((_, json_str)) = fields.into_iter().find(|(k, _)| k == "v")
                        && let Ok(s) = serde_json::from_str::<StoredStreamEntry>(&json_str)
                        && s.logged_at < cutoff
                    {
                        let _: i64 = redis::cmd("XDEL")
                            .arg(&self.stream_key)
                            .arg(&sid)
                            .query_async(&mut mgr)
                            .await
                            .map_err(|e| PushLogError(e.to_string()))?;
                        deleted += 1;
                        if s.id > max_trimmed {
                            max_trimmed = s.id;
                        }
                    }
                }
                if max_trimmed > 0 {
                    let _: () = redis::cmd("SET")
                        .arg(&self.trimmed_key)
                        .arg(max_trimmed)
                        .query_async(&mut mgr)
                        .await
                        .map_err(|e| PushLogError(e.to_string()))?;
                }
                Ok(deleted)
            })
        }
    }
}

#[cfg(feature = "redis")]
pub use rd::RedisPushLog;
