//! The server session stores (sessions contract section 6.3): what they keep, when it expires, and
//! what they refuse.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)] // helpers of a test crate, as tests (clippy.toml)

use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use jiff::SignedDuration;
use seroni_auth::{
    MemorySessionStore, PostgresSessionStore, RecordKind, RedisSessionStore, SessionStore,
};
use seroni_core::config::Environment;
use seroni_core::{AppBuilder, AppName, Boot, Clock, ManualClock, SystemClock};
use seroni_db::{Db, migrations};
use seroni_redis::RedisConnection;
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use tokio::time;

const KIND: RecordKind = RecordKind::Session;

fn clock() -> Arc<ManualClock> {
    // near the real time: Redis drops a key by its own clock
    Arc::new(ManualClock::starting_at(SystemClock.now()))
}

fn hash(handle: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(handle.as_bytes()))
}

async fn pool() -> PgPool {
    let database = seroni_test::postgres()
        .await
        .unwrap()
        .fresh_database()
        .await
        .unwrap();
    let pool = PgPool::connect(&database.url).await.unwrap();
    migrations::apply("main", &pool, &[seroni_auth::migration_set()])
        .await
        .unwrap();
    pool
}

/// What every server store does; returns the handle of a record it still holds.
async fn keeps_records(store: &dyn SessionStore, clock: &ManualClock) -> String {
    let soon = clock.now() + SignedDuration::from_mins(10);
    let record = br#"{"n":1}"#.to_vec();
    let handle = store.create(KIND, record.clone(), soon).await.unwrap();
    assert_eq!(handle.len(), 43);
    assert_eq!(store.read(KIND, &handle).await.unwrap(), Some(record));
    assert_eq!(store.read(RecordKind::Login, &handle).await.unwrap(), None);

    let changed = br#"{"n":2}"#.to_vec();
    let later = soon + SignedDuration::from_mins(10);
    let same = store.update(KIND, &handle, changed.clone(), later);
    assert_eq!(same.await.unwrap(), handle);
    clock.advance(SignedDuration::from_mins(15));
    let read = store.read(KIND, &handle).await.unwrap();
    assert_eq!(read, Some(changed.clone()), "until the new expiry");
    assert_eq!(store.take(KIND, &handle).await.unwrap(), Some(changed));
    assert_eq!(store.take(KIND, &handle).await.unwrap(), None, "taken once");
    // gone stays gone
    let back = store.update(KIND, &handle, b"{}".to_vec(), later).await;
    assert!(back.is_ok());
    assert_eq!(store.read(KIND, &handle).await.unwrap(), None);

    for malformed in ["", "short", &format!("{}*", &handle[1..])] {
        assert_eq!(store.read(KIND, malformed).await.unwrap(), None);
        assert_eq!(store.take(KIND, malformed).await.unwrap(), None);
        store.delete(KIND, malformed).await.unwrap();
    }

    let expired = store.create(KIND, b"{}".to_vec(), later).await.unwrap();
    clock.advance(SignedDuration::from_mins(5));
    let read = store.read(KIND, &expired).await.unwrap();
    assert_eq!(read, None, "expired by the application's clock");
    let end = clock.now() + SignedDuration::from_mins(10);
    store.create(KIND, b"{}".to_vec(), end).await.unwrap()
}

#[tokio::test]
async fn the_memory_store() {
    let clock = clock();
    keeps_records(&MemorySessionStore::new(clock.clone()), &clock).await;
}

#[tokio::test]
async fn the_postgres_store_and_its_purge() {
    let (clock, pool) = (clock(), pool().await);
    let db = Db::from_pool("main", pool.clone(), true);
    let store = Arc::new(PostgresSessionStore::new(db, clock.clone()));
    let handle = keeps_records(&*store, &clock).await;

    sqlx::query(
        "INSERT INTO fw_session (id_hash, kind, data, expires_at) \
         SELECT 'old' || n, 'session', '{}', timestamptz '2026-01-01T00:00:00Z' \
         FROM generate_series(1, 2100) n",
    )
    .execute(&pool)
    .await
    .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let purged = Arc::clone(&store);
    let running = AppBuilder::new(AppName::of("orders-app"))
        .config_dir(dir.path())
        .environment(Environment::from_pairs([("APP_ENV", "test")]))
        .configure()
        .await
        .unwrap()
        .build(async |boot: &mut Boot| purged.spawn_purge(boot))
        .await
        .unwrap()
        .start()
        .await
        .unwrap();
    let left = time::timeout(Duration::from_secs(30), async {
        loop {
            let left: Vec<String> = sqlx::query_scalar("SELECT id_hash FROM fw_session")
                .fetch_all(&pool)
                .await
                .unwrap();
            if left.len() < 2 {
                break left;
            }
            time::sleep(Duration::from_millis(5)).await;
        }
    });
    assert_eq!(left.await.unwrap(), [hash(&handle)]);
    running.shutdown().await;
}

#[tokio::test]
async fn the_redis_store() {
    let clock = clock();
    let client = redis::Client::open(seroni_test::redis().await.unwrap().url()).unwrap();
    let mut manager = client.get_connection_manager().await.unwrap();
    let connection = RedisConnection::from_manager("main", manager.clone());
    let store = RedisSessionStore::new(connection, clock.clone());
    let handle = keeps_records(&store, &clock).await;

    let value: String = redis::cmd("GET")
        .arg(format!("fw:sess:session:{}", hash(&handle)))
        .query_async(&mut manager)
        .await
        .unwrap();
    let end = clock.now() + SignedDuration::from_mins(10);
    assert_eq!(value, format!("{}\n{{}}", end.as_millisecond()));
}
