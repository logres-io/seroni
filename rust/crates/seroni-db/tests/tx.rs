//! `Tx`: what a commit promises.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};

use seroni_db::Db;
use sqlx::PgPool;

// PostgreSQL answers COMMIT in an aborted transaction with ROLLBACK and no error: a caller that
// swallowed a failed statement would be told that its rows were stored.
#[tokio::test]
async fn committing_an_aborted_transaction_is_an_error_and_runs_no_after_commit_work() {
    let test = seroni_test::postgres()
        .await
        .unwrap()
        .fresh_database()
        .await
        .unwrap();
    let db = Db::from_pool("main", PgPool::connect(&test.url).await.unwrap(), true);
    sqlx::query("CREATE TABLE t (n int)")
        .execute(db.pool())
        .await
        .unwrap();

    let mut tx = db.begin_read_committed().await.unwrap();
    sqlx::query("INSERT INTO t VALUES (1)")
        .execute(tx.conn())
        .await
        .unwrap();
    let ran = Arc::new(AtomicBool::new(false));
    let flag = Arc::clone(&ran);
    tx.queue_after_commit("test", move || {
        Box::pin(async move { flag.store(true, SeqCst) })
    });
    assert!(sqlx::query("SELECT 1/0").execute(tx.conn()).await.is_err());
    let error = tx.commit().await.expect_err("nothing was committed");
    assert_eq!(
        error.as_database_error().and_then(|e| e.code()).as_deref(),
        Some("25P02")
    );
    assert!(!ran.load(SeqCst));

    // The connection goes back to the pool clean, and READ COMMITTED is what a transaction gets.
    let mut tx = db.begin_read_committed().await.unwrap();
    let level: String = sqlx::query_scalar("SHOW transaction_isolation")
        .fetch_one(tx.conn())
        .await
        .unwrap();
    assert_eq!(level, "read committed");
    sqlx::query("INSERT INTO t VALUES (2)")
        .execute(tx.conn())
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let rows: Vec<i32> = sqlx::query_scalar("SELECT n FROM t")
        .fetch_all(db.pool())
        .await
        .unwrap();
    assert_eq!(rows, [2]);
}
