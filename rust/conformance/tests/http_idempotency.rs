//! The PostgreSQL store of the `Idempotency-Key` middleware (http contract section 13.6).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)] // helpers of a test crate, as tests (clippy.toml)

use std::time::Duration;

use jiff::{SignedDuration, Timestamp};
use seroni_db::Db;
use seroni_http::idempotency::{
    CompletedResponse, IdempotencyConfig, IdempotencyScope, IdempotencyStore, MIGRATION_V0001,
    PostgresIdempotencyStore, ReserveOutcome,
};
use sqlx::PgPool;

const SCOPE: IdempotencyScope<'static> = IdempotencyScope {
    client_id: "acme",
    principal_id: "usr_ann",
    key: "k1",
};

async fn reserve(store: &PostgresIdempotencyStore, hash: &str, now: Timestamp) -> ReserveOutcome {
    let config = IdempotencyConfig {
        in_flight_timeout: Duration::from_secs(300),
        ..IdempotencyConfig::default()
    };
    store.reserve(SCOPE, hash, now, &config).await.unwrap()
}

fn token(outcome: ReserveOutcome) -> String {
    match outcome {
        ReserveOutcome::Acquired { token } => token,
        ReserveOutcome::Existing(kept) => panic!("the key is taken: {kept:?}"),
    }
}

#[tokio::test]
async fn only_the_token_that_holds_the_key_completes_or_frees_it() {
    let database = seroni_test::postgres()
        .await
        .unwrap()
        .fresh_database()
        .await
        .unwrap();
    let pool = PgPool::connect(&database.url).await.unwrap();
    sqlx::raw_sql(MIGRATION_V0001).execute(&pool).await.unwrap();
    let store = PostgresIdempotencyStore::new(Db::from_pool("main", pool, true));
    let t0: Timestamp = "2026-12-22T10:00:00Z".parse().unwrap();

    let first = token(reserve(&store, "h1", t0).await);
    let ReserveOutcome::Existing(running) = reserve(&store, "h1", t0).await else {
        panic!("one key, two holders")
    };
    assert_eq!((&*running.request_hash, running.status), ("h1", None));

    // freed: the next request takes it
    store.release(SCOPE, &first).await.unwrap();
    let second = token(reserve(&store, "h2", t0).await);

    // unfinished past the in-flight timeout: taken over, and the old token has no say any more
    let later = t0 + SignedDuration::from_mins(6);
    let third = token(reserve(&store, "h3", later).await);
    let answer = |body| CompletedResponse {
        status: 201,
        content_type: "text/plain",
        body,
        now: later,
    };
    store.release(SCOPE, &second).await.unwrap();
    store
        .complete(SCOPE, &second, answer(b"old"))
        .await
        .unwrap();
    store.complete(SCOPE, &third, answer(b"new")).await.unwrap();
    let ReserveOutcome::Existing(kept) = reserve(&store, "h3", later).await else {
        panic!("the kept answer is gone")
    };
    assert_eq!((kept.status, &*kept.body), (Some(201), &b"new"[..]));
}

#[tokio::test]
async fn old_keys_are_pruned_in_batches_and_the_others_stay() {
    let database = seroni_test::postgres()
        .await
        .unwrap()
        .fresh_database()
        .await
        .unwrap();
    let pool = PgPool::connect(&database.url).await.unwrap();
    sqlx::raw_sql(MIGRATION_V0001).execute(&pool).await.unwrap();
    sqlx::query(
        "INSERT INTO fw_idempotency_keys \
         (client_id, principal_id, idempotency_key, request_hash, token, created_at) \
         SELECT 'acme', 'usr_ann', 'k' || n, 'h', 't', \
                CASE WHEN n > 2100 THEN timestamptz '2026-12-22T10:00:00Z' \
                     ELSE timestamptz '2026-12-22T09:59:59Z' END \
         FROM generate_series(1, 2103) n",
    )
    .execute(&pool)
    .await
    .unwrap();
    let store = PostgresIdempotencyStore::new(Db::from_pool("main", pool.clone(), true));
    let before = "2026-12-22T10:00:00Z".parse().unwrap();
    assert_eq!(store.prune(before).await.unwrap(), 2100);
    let left: i64 = sqlx::query_scalar("SELECT count(*) FROM fw_idempotency_keys")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(left, 3);
}
