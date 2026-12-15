//! `conformance/partitions/bounds.json` plus live Postgres partition creation & retention checks.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

#[allow(dead_code)]
mod common;

use std::sync::Arc;
use std::time::Duration;

use jiff::Timestamp;
use seroni_conformance::json;
use seroni_core::FixedClock;
use seroni_db::{Db, migrations};
use seroni_partitions::{
    Interval, ManagedTable, PartitionKey, PartitionManager, PassTrigger, id_bound, lock_key,
    migration_set, partition_name,
};
use sqlx::Executor;

#[test]
fn partition_bounds_and_lock_keys() {
    let doc = json("partitions/bounds.json");

    for c in doc["bounds"].as_array().unwrap() {
        let interval = match c["interval"].as_str().unwrap() {
            "day" => Interval::Day,
            "week" => Interval::Week,
            "month" => Interval::Month,
            "year" => Interval::Year,
            other => panic!("unknown interval {other}"),
        };
        let key = match c["by"].as_str().unwrap() {
            "id" => PartitionKey::by_id(c["prefix"].as_str().unwrap()),
            "column" => PartitionKey::by_column(c["column"].as_str().unwrap()),
            "date" => PartitionKey::by_date_column(c["column"].as_str().unwrap()),
            other => panic!("unknown by {other}"),
        };
        let instant: Timestamp = c["instant"].as_str().unwrap().parse().unwrap();
        let start = interval.start(instant);
        let next = interval.next(start);
        assert_eq!(
            partition_name(c["table"].as_str().unwrap(), start),
            c["partition"].as_str().unwrap(),
            "{c}: partition"
        );
        assert_eq!(key.bound(start), c["lower"].as_str().unwrap(), "{c}: lower");
        assert_eq!(key.bound(next), c["upper"].as_str().unwrap(), "{c}: upper");
    }

    for c in doc["idBounds"].as_array().unwrap() {
        let instant: Timestamp = c["instant"].as_str().unwrap().parse().unwrap();
        assert_eq!(
            id_bound(c["prefix"].as_str().unwrap(), instant),
            c["bound"].as_str().unwrap(),
            "{c}"
        );
    }

    for c in doc["lockKeys"].as_array().unwrap() {
        let got = lock_key(c["schema"].as_str().unwrap(), c["table"].as_str().unwrap());
        assert_eq!(got.to_string(), c["key"].as_str().unwrap(), "{c}");
    }
}

#[tokio::test]
async fn postgres_partition_pass_creates_and_drops() {
    let pool = common::fresh().await;
    let db = Db::from_pool("main", pool.clone(), true);
    migrations::apply("main", &pool, &[migration_set()])
        .await
        .unwrap();

    pool.execute(
        "CREATE TABLE IF NOT EXISTS readings (id text COLLATE \"C\" PRIMARY KEY, v int) PARTITION BY RANGE (id)",
    )
    .await
    .unwrap();

    let table = ManagedTable::new("readings", Interval::Day, PartitionKey::by_id("rdg"))
        .lookahead(2)
        .retention(Duration::from_secs(2 * 24 * 3600));

    let day1: Timestamp = "2026-11-14T10:00:00Z".parse().unwrap();
    let mgr1 = PartitionManager::new(
        db.clone(),
        vec![table.clone()],
        Arc::new(FixedClock::at(day1)),
    )
    .unwrap();
    let s1 = mgr1
        .run_pass(PassTrigger::Manual, Some("op_1"))
        .await
        .unwrap();
    assert_eq!(s1[0].created, 3); // day1, day2, day3
    assert_eq!(s1[0].dropped, 0);

    // Advance 5 days so day1..day3 are past the 2-day retention cutoff.
    let day6: Timestamp = "2026-11-19T10:00:00Z".parse().unwrap();
    let mgr2 = PartitionManager::new(db, vec![table], Arc::new(FixedClock::at(day6))).unwrap();
    let s2 = mgr2.run_pass(PassTrigger::Loop, None).await.unwrap();
    assert_eq!(s2[0].created, 3);
    assert_eq!(s2[0].dropped, 3);
}
