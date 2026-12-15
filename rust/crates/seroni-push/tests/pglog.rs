//! PostgreSQL A1 partitioned push log tests (push contract section 4, amendments 18 & 19).
#![cfg(feature = "postgres")]
#![expect(clippy::unwrap_used, reason = "integration test suite")]

use std::convert::Infallible;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use jiff::{SignedDuration, Timestamp};
use seroni_core::{ClientId, Clock, Context, FixedClock, ManualClock, MigrationFile, MigrationSet};
use seroni_db::{Db, PgTimestamptz, migrations};
use seroni_partitions::{
    Interval, ManagedTable, PartitionKey, PartitionManager, PassTrigger,
    migration_set as partitions_migration_set,
};
use seroni_push::{
    Granter, LogNotification, MemoryPushLog, NEWEST_SQL, OutboxRow, PUSH_MODULE_ID,
    PostgresPushLog, PushHub, PushLog, READ_AFTER_SQL, ReplayOutcome, StreamHolder, log_partitions,
    log_table, migration_set, on_open, replay_for,
};
use sqlx::postgres::PgPoolOptions;
use sqlx::{PgPool, query, query_scalar};
use tokio::sync::{mpsc, oneshot};
use tokio::time::{sleep, timeout};
use tokio_util::sync::CancellationToken;

fn begin_ts() -> Timestamp {
    "2026-11-08T12:00:00Z".parse().unwrap()
}

fn utc(day: i8, hour: i8) -> Timestamp {
    format!("2026-11-{day:02}T{hour:02}:00:00Z")
        .parse()
        .unwrap()
}

async fn fresh_pool() -> PgPool {
    let db = seroni_test::postgres()
        .await
        .unwrap()
        .fresh_database()
        .await
        .unwrap();
    PgPoolOptions::new()
        .max_connections(10)
        .connect(&db.url)
        .await
        .unwrap()
}

struct PgFixture {
    db: Db,
    log: PostgresPushLog,
    clock: Arc<ManualClock>,
    parts: PartitionManager,
}

impl PgFixture {
    async fn new() -> Self {
        let pool = fresh_pool().await;
        migrations::apply(
            "main",
            &pool,
            &[partitions_migration_set(), migration_set()],
        )
        .await
        .unwrap();
        let db = Db::from_pool("main", pool, true);
        let clock = Arc::new(ManualClock::starting_at(begin_ts()));
        let parts = PartitionManager::new(db.clone(), vec![log_table()], clock.clone()).unwrap();
        parts.run_pass(PassTrigger::Manual, None).await.unwrap();
        let log = PostgresPushLog::with_partitions(db.clone(), Some(&parts)).unwrap();
        Self {
            db,
            log,
            clock,
            parts,
        }
    }

    async fn append_rows(&self, note: &str, n: usize) {
        let rows = outbox_rows(note, n, self.clock.now());
        let mut tx = self.db.begin_read_committed().await.unwrap();
        self.log
            .append_in_tx(tx.conn(), &rows, self.clock.now())
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }

    async fn ids(&self, after: u64) -> Vec<u64> {
        self.log
            .read_after_limit(after, 1000)
            .await
            .unwrap()
            .into_iter()
            .map(|e| e.id)
            .collect()
    }

    async fn partition_names(&self) -> Vec<String> {
        query_scalar(
            "SELECT c.relname::text FROM pg_inherits i \
             JOIN pg_class c ON c.oid = i.inhrelid \
             WHERE i.inhparent = 'fw_push_log'::regclass ORDER BY 1",
        )
        .fetch_all(self.db.pool())
        .await
        .unwrap()
    }

    async fn waiting_on_lock(&self) -> i64 {
        query_scalar(
            "SELECT count(*) FROM pg_stat_activity \
             WHERE datname = current_database() AND wait_event_type = 'Lock'",
        )
        .fetch_one(self.db.pool())
        .await
        .unwrap()
    }
}

fn outbox_rows(note: &str, n: usize, at: Timestamp) -> Vec<OutboxRow> {
    (0..n)
        .map(|i| OutboxRow {
            id: i64::try_from(i + 1).unwrap(),
            topic: "test:order:1".to_owned(),
            event_type: "order.updated".to_owned(),
            client: Some("acme".to_owned()),
            data: format!(r#"{{"note":"{note}{i}"}}"#),
            created_at: at,
        })
        .collect()
}

#[tokio::test]
async fn log_table_is_partitioned_by_day_and_manager_creates_partitions() {
    let tb = log_table();
    assert_eq!(tb.table, "fw_push_log");
    assert_eq!(tb.interval, Interval::Day);
    assert_eq!(tb.key, PartitionKey::by_column("logged_at"));
    assert_eq!(tb.lookahead, 3);
    assert_eq!(tb.retention, Some(Duration::from_secs(24 * 3600)));

    let f = PgFixture::new().await;
    assert_eq!(
        f.partition_names().await,
        vec![
            "fw_push_log_p20261108",
            "fw_push_log_p20261109",
            "fw_push_log_p20261110",
            "fw_push_log_p20261111",
        ]
    );
    assert!(f.parts.tables().iter().any(|t| t.table == "fw_push_log"));

    let def: String = query_scalar(
        "SELECT pg_get_constraintdef(oid) FROM pg_constraint \
         WHERE conname = 'fw_push_log_id_after_migration' AND conrelid = 'fw_push_log'::regclass",
    )
    .fetch_one(f.db.pool())
    .await
    .unwrap();
    assert_eq!(def, "CHECK ((id > 0))");
    assert_eq!(f.log.latest().await.unwrap(), 0);
    assert_eq!(f.log.trimmed().await.unwrap(), 0);
}

#[tokio::test]
async fn startup_refuses_postgres_driver_without_registered_table() {
    let pool = fresh_pool().await;
    let db = Db::from_pool("main", pool, false);
    let clock = Arc::new(FixedClock::at(begin_ts()));

    let err_none = log_partitions(None).unwrap_err();
    assert_eq!(err_none.problems().len(), 1);
    assert_eq!(err_none.problems()[0].module(), Some("push"));
    assert_eq!(err_none.problems()[0].key(), Some("fw_push_log"));
    assert!(
        err_none.problems()[0]
            .message()
            .contains("seroni_push::log_table()")
    );

    let other_table =
        ManagedTable::new("other_events", Interval::Day, PartitionKey::by_column("at"));
    let other_parts = PartitionManager::new(db.clone(), vec![other_table], clock.clone()).unwrap();
    let err_other = PostgresPushLog::with_partitions(db.clone(), Some(&other_parts))
        .err()
        .unwrap();
    assert_eq!(err_other.problems()[0].module(), Some("push"));
    assert_eq!(err_other.problems()[0].key(), Some("fw_push_log"));

    let valid_parts = PartitionManager::new(db.clone(), vec![log_table()], clock).unwrap();
    assert!(PostgresPushLog::with_partitions(db, Some(&valid_parts)).is_ok());
}

#[tokio::test]
async fn two_relays_appending_at_once_get_distinct_gapless_ids_in_commit_order() {
    let f = PgFixture::new().await;
    let mut first = f.db.begin_read_committed().await.unwrap();
    f.log
        .append_in_tx(first.conn(), &outbox_rows("a", 2, begin_ts()), begin_ts())
        .await
        .unwrap();

    let db2 = f.db.clone();
    let log2 = f.log.clone();
    let second = tokio::spawn(async move {
        let mut tx = db2.begin_read_committed().await.unwrap();
        log2.append_in_tx(tx.conn(), &outbox_rows("b", 3, begin_ts()), begin_ts())
            .await
            .unwrap();
        tx.commit().await.unwrap();
    });

    timeout(Duration::from_secs(5), async {
        while f.waiting_on_lock().await != 1 {
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("second relay waits on fw_push_log_head row lock");

    assert!(f.ids(0).await.is_empty(), "nothing committed yet");

    first.commit().await.unwrap();
    second.await.unwrap();

    let entries = f.log.read_after_limit(0, 100).await.unwrap();
    let ids: Vec<u64> = entries.iter().map(|e| e.id).collect();
    let notes: Vec<&str> = entries.iter().map(|e| e.data.as_str()).collect();
    assert_eq!(ids, vec![1, 2, 3, 4, 5]);
    assert_eq!(
        notes,
        vec![
            r#"{"note":"a0"}"#,
            r#"{"note":"a1"}"#,
            r#"{"note":"b0"}"#,
            r#"{"note":"b1"}"#,
            r#"{"note":"b2"}"#,
        ]
    );
    assert_eq!(f.log.latest().await.unwrap(), 5);
}

#[tokio::test]
async fn relay_ids_have_no_gap_after_rollback_and_under_many_relays() {
    let f = PgFixture::new().await;
    {
        let mut tx = f.db.begin_read_committed().await.unwrap();
        f.log
            .append_in_tx(tx.conn(), &outbox_rows("lost", 4, begin_ts()), begin_ts())
            .await
            .unwrap();
        tx.rollback().await.unwrap();
    }
    assert_eq!(f.log.latest().await.unwrap(), 0);

    const RELAYS: usize = 8;
    const ROUNDS: usize = 3;
    const BATCH: usize = 5;
    let mut handles = Vec::with_capacity(RELAYS);
    for i in 0..RELAYS {
        let db = f.db.clone();
        let log = f.log.clone();
        handles.push(tokio::spawn(async move {
            for j in 0..ROUNDS {
                let mut tx = db.begin_read_committed().await.unwrap();
                let note = format!("r{i}.{j}.");
                log.append_in_tx(
                    tx.conn(),
                    &outbox_rows(&note, BATCH, begin_ts()),
                    begin_ts(),
                )
                .await
                .unwrap();
                tx.commit().await.unwrap();
            }
        }));
    }
    for h in handles {
        h.await.unwrap();
    }

    let entries = f.log.read_after_limit(0, 1000).await.unwrap();
    let expected_total = RELAYS * ROUNDS * BATCH;
    assert_eq!(entries.len(), expected_total);
    assert_eq!(
        f.log.latest().await.unwrap(),
        u64::try_from(expected_total).unwrap()
    );
    for (idx, e) in entries.iter().enumerate() {
        assert_eq!(e.id, u64::try_from(idx + 1).unwrap());
        let suffix = format!(r#".{}"}}"#, idx % BATCH);
        assert!(
            e.data.ends_with(&suffix),
            "entry {idx} ({}) interleaved across batches",
            e.data
        );
    }
}

#[tokio::test]
async fn prune_moves_edge_hides_rows_keeps_newest_and_deletes_nothing() {
    let f = PgFixture::new().await;
    f.append_rows("a", 2).await; // ids 1, 2 at 12:00
    f.clock.advance(SignedDuration::from_hours(1));
    f.append_rows("b", 2).await; // ids 3, 4 at 13:00
    f.clock.advance(SignedDuration::from_hours(1));
    f.append_rows("c", 1).await; // id 5 at 14:00

    assert_eq!(f.log.prune(begin_ts()).await.unwrap(), 0);
    assert_eq!(f.log.trimmed().await.unwrap(), 0);

    let half_hour = begin_ts() + SignedDuration::from_mins(30);
    assert_eq!(f.log.prune(half_hour).await.unwrap(), 2);
    assert_eq!(f.log.trimmed().await.unwrap(), 2);
    assert_eq!(f.log.latest().await.unwrap(), 5);

    for after in [0, 1, 2] {
        assert_eq!(f.ids(after).await, vec![3, 4, 5]);
    }
    let newest_ids: Vec<u64> = f
        .log
        .newest(10)
        .await
        .unwrap()
        .into_iter()
        .map(|e| e.id)
        .collect();
    assert_eq!(newest_ids, vec![3, 4, 5]);
    assert_eq!(f.log.prune(half_hour).await.unwrap(), 0);

    // Every row older than the edge: the newest stays.
    let ten_hours = begin_ts() + SignedDuration::from_hours(10);
    assert_eq!(f.log.prune(ten_hours).await.unwrap(), 2);
    assert_eq!(f.ids(0).await, vec![5]);
    assert_eq!(f.log.trimmed().await.unwrap(), 4);
    let newest_ids: Vec<u64> = f
        .log
        .newest(10)
        .await
        .unwrap()
        .into_iter()
        .map(|e| e.id)
        .collect();
    assert_eq!(newest_ids, vec![5]);

    // Earlier edge never moves trimmed_id backwards.
    assert_eq!(
        f.log
            .prune(begin_ts() - SignedDuration::from_hours(1))
            .await
            .unwrap(),
        0
    );
    assert_eq!(f.log.trimmed().await.unwrap(), 4);

    // Physical rows are NOT deleted by prune.
    let total_rows: i64 = query_scalar("SELECT count(*) FROM fw_push_log")
        .fetch_one(f.db.pool())
        .await
        .unwrap();
    assert_eq!(total_rows, 5);

    // Next push allows id 5 to be pruned.
    f.append_rows("d", 1).await;
    assert_eq!(f.ids(0).await, vec![5, 6]);
    assert_eq!(f.log.prune(ten_hours).await.unwrap(), 1);
    assert_eq!(f.log.trimmed().await.unwrap(), 5);
}

#[tokio::test]
async fn prune_stops_at_young_row_inside_day_and_removes_earlier_days_whole() {
    // Inside the edge's day
    let f = PgFixture::new().await;
    f.append_rows("day8.", 2).await; // ids 1, 2 on day 8
    for (note, ts) in [
        ("old", utc(9, 1)),     // id 3
        ("young", utc(9, 10)),  // id 4
        ("old", utc(9, 2)),     // id 5
        ("old", utc(9, 2)),     // id 6
        ("newest", utc(9, 11)), // id 7
    ] {
        f.clock.set(ts);
        f.append_rows(note, 1).await;
    }
    assert_eq!(f.log.prune(utc(9, 6)).await.unwrap(), 3);
    assert_eq!(f.log.trimmed().await.unwrap(), 3);
    assert_eq!(f.ids(0).await, vec![4, 5, 6, 7]);
    assert_eq!(f.log.prune(utc(9, 6)).await.unwrap(), 0);
    assert_eq!(
        f.log
            .prune(utc(9, 10) + SignedDuration::from_mins(1))
            .await
            .unwrap(),
        3
    );
    assert_eq!(f.log.trimmed().await.unwrap(), 6);
    assert_eq!(f.ids(0).await, vec![7]);

    // Across midnight: earlier day removed whole, taking lower young id with it
    let f2 = PgFixture::new().await;
    f2.clock.set(utc(9, 5));
    f2.append_rows("young", 1).await; // id 1
    f2.clock.set(utc(8, 23));
    f2.append_rows("day8.", 2).await; // ids 2, 3
    f2.clock.set(utc(9, 8));
    f2.append_rows("newest", 1).await; // id 4
    assert_eq!(f2.log.prune(utc(9, 1)).await.unwrap(), 3);
    assert_eq!(f2.log.trimmed().await.unwrap(), 3);
    assert_eq!(f2.ids(0).await, vec![4]);
}

#[tokio::test]
async fn ids_do_not_restart_after_every_partition_is_dropped() {
    let f = PgFixture::new().await;
    f.append_rows("a", 3).await;
    assert_eq!(
        f.log
            .prune(f.clock.now() - SignedDuration::from_hours(24))
            .await
            .unwrap(),
        0
    );

    f.clock.advance(SignedDuration::from_hours(72)); // 2026-11-11 12:00
    f.parts.run_pass(PassTrigger::Loop, None).await.unwrap();
    let names = f.partition_names().await;
    assert!(!names.iter().any(|n| n == "fw_push_log_p20261108"));
    assert!(!names.iter().any(|n| n == "fw_push_log_p20261109"));
    assert!(names.iter().any(|n| n == "fw_push_log_p20261110"));
    assert!(names.iter().any(|n| n == "fw_push_log_p20261114"));

    let row_count: i64 = query_scalar("SELECT count(*) FROM fw_push_log")
        .fetch_one(f.db.pool())
        .await
        .unwrap();
    assert_eq!(row_count, 0);
    assert_eq!(f.log.latest().await.unwrap(), 3);
    assert_eq!(f.log.trimmed().await.unwrap(), 3);
    assert!(f.log.newest(10).await.unwrap().is_empty());
    assert!(f.ids(0).await.is_empty());
    assert_eq!(
        f.log
            .prune(f.clock.now() - SignedDuration::from_hours(24))
            .await
            .unwrap(),
        0
    );

    f.append_rows("b", 2).await;
    assert_eq!(f.ids(0).await, vec![4, 5]);
    assert_eq!(f.log.latest().await.unwrap(), 5);
    assert_eq!(f.log.trimmed().await.unwrap(), 3);
}

#[tokio::test]
async fn trimmed_follows_dropped_partition_when_edge_is_behind() {
    let f = PgFixture::new().await;
    f.append_rows("a", 3).await; // day 8
    f.clock.advance(SignedDuration::from_hours(48)); // day 10 12:00
    f.append_rows("b", 2).await; // day 10
    f.clock.advance(SignedDuration::from_hours(12)); // day 11 00:00
    f.parts.run_pass(PassTrigger::Loop, None).await.unwrap();

    assert!(
        !f.partition_names()
            .await
            .iter()
            .any(|n| n == "fw_push_log_p20261108")
    );
    let head_trimmed: i64 = query_scalar("SELECT trimmed_id FROM fw_push_log_head")
        .fetch_one(f.db.pool())
        .await
        .unwrap();
    assert_eq!(head_trimmed, 0);
    assert_eq!(f.log.trimmed().await.unwrap(), 3);
    assert_eq!(f.log.latest().await.unwrap(), 5);
    assert_eq!(f.ids(0).await, vec![4, 5]);
}

#[tokio::test]
async fn reads_use_primary_key_of_each_partition() {
    let f = PgFixture::new().await;
    f.append_rows("a", 200).await;

    let parts = f.partition_names().await;

    for (name, explain_sql, is_read_after) in [
        (
            "ReadAfter",
            format!("EXPLAIN (COSTS OFF) {READ_AFTER_SQL}"),
            true,
        ),
        ("Newest", format!("EXPLAIN (COSTS OFF) {NEWEST_SQL}"), false),
    ] {
        let mut tx = f.db.begin_read_committed().await.unwrap();
        query("SET LOCAL enable_seqscan = off")
            .execute(tx.conn())
            .await
            .unwrap();
        query("SET LOCAL enable_bitmapscan = off")
            .execute(tx.conn())
            .await
            .unwrap();
        let lines: Vec<String> = if is_read_after {
            query_scalar(&explain_sql)
                .bind(10_i64)
                .bind(100_i64)
                .fetch_all(tx.conn())
                .await
                .unwrap()
        } else {
            query_scalar(&explain_sql)
                .bind(100_i64)
                .fetch_all(tx.conn())
                .await
                .unwrap()
        };
        tx.rollback().await.unwrap();
        let plan = lines.join("\n");
        for part in &parts {
            assert!(
                plan.contains(&format!("using {part}_pkey on {part}")),
                "{name} does not use {part}_pkey:\n{plan}"
            );
        }
        assert!(
            !plan.contains("Seq Scan on fw_push_log_p") && plan.contains("Merge Append"),
            "{name} plan:\n{plan}"
        );
        if is_read_after {
            assert!(
                !plan.contains("Sort\n") && !plan.contains("Sort ("),
                "ReadAfter should not sort:\n{plan}"
            );
        }
    }
}

#[tokio::test]
async fn pushes_across_midnight_land_in_different_partitions_and_read_in_order() {
    let f = PgFixture::new().await;
    f.clock.set("2026-11-08T23:59:59Z".parse().unwrap());
    f.append_rows("before_midnight", 1).await;
    f.clock.advance(SignedDuration::from_secs(2));
    f.append_rows("after_midnight", 1).await;

    let distinct_parts: i64 = query_scalar("SELECT count(DISTINCT tableoid) FROM fw_push_log")
        .fetch_one(f.db.pool())
        .await
        .unwrap();
    assert_eq!(distinct_parts, 2);
    assert_eq!(f.ids(0).await, vec![1, 2]);
}

#[tokio::test]
async fn relay_batch_and_pg_notify_channels() {
    let f = PgFixture::new().await;
    let cancel = CancellationToken::new();
    let (ready_tx, ready_rx) = oneshot::channel();
    let (note_tx, mut note_rx) = mpsc::channel(8);

    let follow_log = f.log.clone();
    let follow_cancel = cancel.clone();
    let follower = tokio::spawn(async move {
        follow_log
            .follow(
                follow_cancel,
                move || {
                    ready_tx.send(()).unwrap();
                },
                move |note| {
                    note_tx.try_send(note).unwrap();
                },
            )
            .await
            .unwrap();
    });
    timeout(Duration::from_secs(5), ready_rx)
        .await
        .unwrap()
        .unwrap();

    query(
        "INSERT INTO fw_push_outbox (topic, type, client, data, created_at) \
         VALUES ('test:order:1', 'order.updated', 'acme', '{\"n\":1}', $1), \
                ('test:order:1', 'order.updated', NULL, '{\"n\":2}', $1)",
    )
    .bind(PgTimestamptz(begin_ts()))
    .execute(f.db.pool())
    .await
    .unwrap();

    let relayed = f.log.relay_batch(10, begin_ts()).await.unwrap();
    assert_eq!(relayed.len(), 2);
    assert_eq!(relayed[0].id, 1);
    assert_eq!(relayed[0].client.as_deref(), Some("acme"));
    assert_eq!(relayed[1].id, 2);
    assert_eq!(relayed[1].client, None);

    let remaining: i64 = query_scalar("SELECT count(*) FROM fw_push_outbox")
        .fetch_one(f.db.pool())
        .await
        .unwrap();
    assert_eq!(remaining, 0);

    let note1 = timeout(Duration::from_secs(5), note_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(note1, LogNotification::Grown(2));

    let holder = StreamHolder {
        principal: Some("prn_123".to_owned()),
        device: None,
        session: Some("ses_456".to_owned()),
    };
    f.log.end_streams(&holder).await.unwrap();

    let note2 = timeout(Duration::from_secs(5), note_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(note2, LogNotification::End(holder));

    cancel.cancel();
    follower.await.unwrap();
}

#[tokio::test]
async fn migration_from_v0001_to_v0002_carries_last_id_enforces_check_and_resets_behind_cursor() {
    let pool = fresh_pool().await;
    let v1_set = MigrationSet::new(
        PUSH_MODULE_ID,
        [MigrationFile::embedded(
            "V0001__create_push_tables.sql",
            include_bytes!("../migrations/V0001__create_push_tables.sql"),
        )],
    );
    migrations::apply("main", &pool, &[partitions_migration_set(), v1_set])
        .await
        .unwrap();

    let old_append = "INSERT INTO fw_push_log (id, topic, type, client, data, logged_at) \
        SELECT coalesce(max(id), 0) + 1, 'test:order:1', 'order.updated', 'acme', '{\"old\":true}', $1 \
        FROM fw_push_log";
    for _ in 0..7 {
        query(old_append)
            .bind(PgTimestamptz(begin_ts()))
            .execute(&pool)
            .await
            .unwrap();
    }
    query("DELETE FROM fw_push_log WHERE id <= 4")
        .execute(&pool)
        .await
        .unwrap();

    // Apply V0002 on top of V0001.
    migrations::apply("main", &pool, &[migration_set()])
        .await
        .unwrap();

    let db = Db::from_pool("main", pool, true);
    let clock = Arc::new(FixedClock::at(begin_ts()));
    let parts = PartitionManager::new(db.clone(), vec![log_table()], clock).unwrap();
    parts.run_pass(PassTrigger::Manual, None).await.unwrap();
    let log = PostgresPushLog::with_partitions(db.clone(), Some(&parts)).unwrap();

    let last_id: i64 = query_scalar("SELECT last_id FROM fw_push_log_head")
        .fetch_one(db.pool())
        .await
        .unwrap();
    assert_eq!(last_id, 7);
    let log_count: i64 = query_scalar("SELECT count(*) FROM fw_push_log")
        .fetch_one(db.pool())
        .await
        .unwrap();
    assert_eq!(log_count, 0);
    assert_eq!(log.latest().await.unwrap(), 7);
    assert_eq!(log.trimmed().await.unwrap(), 7);
    assert!(log.read_after_limit(0, 100).await.unwrap().is_empty());

    let def: String = query_scalar(
        "SELECT pg_get_constraintdef(oid) FROM pg_constraint \
         WHERE conname = 'fw_push_log_id_after_migration' AND conrelid = 'fw_push_log'::regclass",
    )
    .fetch_one(db.pool())
    .await
    .unwrap();
    assert_eq!(def, "CHECK ((id > 7))");

    // Old-version relay insert computes id = 1 -> refused by CHECK constraint 23514.
    let err = query(old_append)
        .bind(PgTimestamptz(begin_ts()))
        .execute(db.pool())
        .await
        .unwrap_err();
    let db_err = err.as_database_error().expect("database error");
    assert_eq!(db_err.code().as_deref(), Some("23514"));
    assert_eq!(db_err.constraint(), Some("fw_push_log_id_after_migration"));

    // A second head row cannot be inserted.
    assert!(
        query("INSERT INTO fw_push_log_head (last_id) VALUES (0)")
            .execute(db.pool())
            .await
            .is_err()
    );

    // Resuming from id 5 gets reset(retention, 7); resuming from 7 does not reset.
    let topics = vec!["test:order:1".to_owned()];
    assert_eq!(
        replay_for(&log, &topics, "acme", Some("5")).await.unwrap(),
        ReplayOutcome::Reset {
            reason: "retention",
            latest: 7,
        }
    );
    assert_eq!(
        replay_for(&log, &topics, "acme", Some("7")).await.unwrap(),
        ReplayOutcome::Events(Vec::new())
    );

    // Next append continues at id 8.
    let appended = PushLog::append(
        &log,
        "test:order:1".to_owned(),
        "order.updated".to_owned(),
        Some("acme".to_owned()),
        r#"{"new":true}"#.to_owned(),
        begin_ts(),
    )
    .await
    .unwrap();
    assert_eq!(appended.id, 8);
    assert_eq!(log.trimmed().await.unwrap(), 7);

    // Old-version relay inserts id 9 without updating head; next new-version append catches up to 10, 11.
    query(old_append)
        .bind(PgTimestamptz(begin_ts()))
        .execute(db.pool())
        .await
        .unwrap();
    let mut tx = db.begin_read_committed().await.unwrap();
    log.append_in_tx(tx.conn(), &outbox_rows("next", 2, begin_ts()), begin_ts())
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let ids: Vec<u64> = log
        .read_after_limit(7, 100)
        .await
        .unwrap()
        .into_iter()
        .map(|e| e.id)
        .collect();
    assert_eq!(ids, vec![8, 9, 10, 11]);
    assert_eq!(log.latest().await.unwrap(), 11);
}

#[tokio::test]
async fn watch_on_open_fires_once_before_first_entry_and_never_on_refusal() {
    let granter = Arc::new(Granter::new(
        "test",
        Vec::new(),
        None,
        Duration::from_secs(3600),
    ));
    let log = Arc::new(MemoryPushLog::new());
    let clock = Arc::new(FixedClock::at(begin_ts()));
    let hub = Arc::new(PushHub::new(granter, log, clock));
    let cx = Context::new(ClientId::new("acme").unwrap());

    // Push before watch opens: must NOT be delivered.
    hub.publish(
        "test:order:1",
        "order.updated",
        Some("acme"),
        r#"{"v":"before"}"#,
    )
    .await
    .unwrap();

    let calls = Arc::new(AtomicUsize::new(0));
    let entries_at_open = Arc::new(AtomicUsize::new(99));
    let delivered = Arc::new(AtomicUsize::new(0));
    let (opened_tx, opened_rx) = oneshot::channel();
    let (entry_tx, mut entry_rx) = mpsc::channel(8);
    let cancel = CancellationToken::new();

    let hub_w = Arc::clone(&hub);
    let cx_w = cx.clone();
    let cancel_w = cancel.clone();
    let calls_w = Arc::clone(&calls);
    let entries_at_open_w = Arc::clone(&entries_at_open);
    let delivered_w = Arc::clone(&delivered);
    let watch_task = tokio::spawn(async move {
        let mut opened_tx = Some(opened_tx);
        hub_w
            .watch(
                cancel_w,
                &cx_w,
                &["test:order:1".to_owned()],
                on_open(move || {
                    entries_at_open_w.store(delivered_w.load(Ordering::SeqCst), Ordering::SeqCst);
                    if calls_w.fetch_add(1, Ordering::SeqCst) == 0
                        && let Some(tx) = opened_tx.take()
                    {
                        tx.send(()).unwrap();
                    }
                }),
                move |e| -> Result<(), Infallible> {
                    delivered.fetch_add(1, Ordering::SeqCst);
                    entry_tx.try_send(e).unwrap();
                    Ok(())
                },
            )
            .await
    });

    timeout(Duration::from_secs(5), opened_rx)
        .await
        .unwrap()
        .unwrap();

    // Publish right after on_open: must be the first entry delivered.
    hub.publish(
        "test:order:1",
        "order.updated",
        Some("acme"),
        r#"{"v":"after"}"#,
    )
    .await
    .unwrap();

    let first = timeout(Duration::from_secs(5), entry_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(first.data.contains(r#""v":"after""#));

    cancel.cancel();
    watch_task.await.unwrap().unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(entries_at_open.load(Ordering::SeqCst), 0);

    // Refused watches never invoke on_open.
    let refused_calls = Arc::new(AtomicUsize::new(0));
    let mk_opt = || {
        let c = Arc::clone(&refused_calls);
        on_open(move || {
            c.fetch_add(1, Ordering::SeqCst);
        })
    };
    assert!(
        hub.watch(
            CancellationToken::new(),
            &cx,
            &[],
            mk_opt(),
            |_| -> Result<(), Infallible> { Ok(()) }
        )
        .await
        .is_err()
    );
    assert!(
        hub.watch(
            CancellationToken::new(),
            &cx,
            &["Not A Topic".to_owned()],
            mk_opt(),
            |_| -> Result<(), Infallible> { Ok(()) }
        )
        .await
        .is_err()
    );
    hub.drain();
    assert!(
        hub.watch(
            CancellationToken::new(),
            &cx,
            &["test:order:1".to_owned()],
            mk_opt(),
            |_| -> Result<(), Infallible> { Ok(()) }
        )
        .await
        .is_err()
    );
    assert_eq!(refused_calls.load(Ordering::SeqCst), 0);
}
