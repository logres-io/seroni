//! The migration runner against a real PostgreSQL 18 (database contract section 2).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)] // helpers of a test crate, as tests (clippy.toml)

use std::slice;
use std::time::Duration;

use seroni_core::{MigrationFile, MigrationSet, ModuleId};
use seroni_db::migrations::{self, checksum};
use sqlx::PgPool;
use tokio::time::sleep;

async fn pool() -> PgPool {
    let db = seroni_test::postgres()
        .await
        .unwrap()
        .fresh_database()
        .await
        .unwrap();
    PgPool::connect(&db.url).await.unwrap()
}

fn set(module: &'static str, files: &[(&'static str, &'static str)]) -> MigrationSet {
    MigrationSet::new(
        ModuleId::of(module),
        files
            .iter()
            .map(|(n, s)| MigrationFile::embedded(n, s.as_bytes())),
    )
}

async fn history(pool: &PgPool) -> Vec<(String, i32, String, String)> {
    sqlx::query_as("SELECT module, version, description, checksum FROM fw_schema_history ORDER BY module, version")
        .fetch_all(pool)
        .await
        .unwrap()
}

fn messages(e: &seroni_core::StartupError) -> Vec<String> {
    e.problems().iter().map(ToString::to_string).collect()
}

#[tokio::test]
async fn applies_sets_in_order_records_history_and_is_idempotent() {
    let pool = pool().await;
    let a = set(
        "alpha",
        &[
            ("V1__create_a.sql", "CREATE TABLE a (x int);"),
            (
                "V2__add_b.sql",
                "ALTER TABLE a ADD COLUMN b text;\nINSERT INTO a VALUES (1, 'x');",
            ),
            ("README.md", "ignored"),
        ],
    );
    let b = set(
        "beta",
        &[("V1__uses_a.sql", "CREATE VIEW v AS SELECT b FROM a;")],
    );
    migrations::apply("main", &pool, &[a.clone(), b.clone()])
        .await
        .unwrap();
    let rows = history(&pool).await;
    assert_eq!(
        rows,
        vec![
            (
                "alpha".into(),
                1,
                "create a".into(),
                checksum(b"CREATE TABLE a (x int);")
            ),
            (
                "alpha".into(),
                2,
                "add b".into(),
                checksum(b"ALTER TABLE a ADD COLUMN b text;\nINSERT INTO a VALUES (1, 'x');")
            ),
            (
                "beta".into(),
                1,
                "uses a".into(),
                checksum(b"CREATE VIEW v AS SELECT b FROM a;")
            ),
        ]
    );
    migrations::apply("main", &pool, &[a, b]).await.unwrap();
    assert_eq!(history(&pool).await.len(), 3);
    let n: i64 = sqlx::query_scalar("SELECT count(*) FROM v")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(n, 1);
}

#[tokio::test]
async fn refuses_changed_missing_out_of_order_and_duplicate_files() {
    let pool = pool().await;
    migrations::apply(
        "main",
        &pool,
        &[set(
            "m",
            &[("V1__a.sql", "SELECT 1;"), ("V3__c.sql", "SELECT 3;")],
        )],
    )
    .await
    .unwrap();
    let e = migrations::apply(
        "main",
        &pool,
        &[set(
            "m",
            &[
                ("V1__a.sql", "SELECT 11;"),
                ("V2__b.sql", "SELECT 2;"),
                ("V4__d.sql", "SELECT 4;"),
                ("V0004__dd.sql", "SELECT 4;"),
            ],
        )],
    )
    .await
    .unwrap_err();
    let got = messages(&e);
    assert_eq!(got.len(), 4, "{got:#?}");
    assert_eq!(
        got[0],
        "module 'm': key 'V0004__dd.sql': has the same version (4) as V4__d.sql"
    );
    assert!(
        got[1].starts_with(
            "module 'm': key 'V1__a.sql': changed after it was applied (applied checksum "
        ),
        "{}",
        got[1]
    );
    assert_eq!(
        got[2],
        "module 'm': key 'V3': version 3 (c) was applied but its file is gone"
    );
    assert_eq!(
        got[3],
        "module 'm': key 'V2__b.sql': was never applied, but a higher version (3) already was; versions must not be added below the applied ones"
    );
    assert_eq!(
        history(&pool).await.len(),
        2,
        "nothing applied when a problem is found"
    );
}

#[tokio::test]
async fn a_failing_file_rolls_back_with_its_history_row() {
    let pool = pool().await;
    let e = migrations::apply(
        "main",
        &pool,
        &[set(
            "m",
            &[
                ("V1__ok.sql", "CREATE TABLE ok (x int);"),
                ("V2__bad.sql", "CREATE TABLE half (x int); SELECT nonsense;"),
            ],
        )],
    )
    .await
    .unwrap_err();
    let got = messages(&e);
    assert!(
        got[0].starts_with("module 'm': key 'V2__bad.sql': migration failed and was rolled back: "),
        "{got:?}"
    );
    assert_eq!(history(&pool).await.len(), 1);
    let half: bool = sqlx::query_scalar("SELECT to_regclass('half') IS NOT NULL")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(!half);
}

#[tokio::test]
async fn bad_names_and_versions_are_refused_before_connecting() {
    let pool = pool().await;
    let e = migrations::apply(
        "main",
        &pool,
        &[set(
            "m",
            &[("create.sql", "SELECT 1;"), ("V0__zero.sql", "SELECT 1;")],
        )],
    )
    .await
    .unwrap_err();
    assert_eq!(
        messages(&e),
        vec![
            "module 'm': key 'create.sql': does not match V<version>__<description>.sql",
            "module 'm': key 'V0__zero.sql': version must be a positive integer",
        ]
    );
}

#[tokio::test]
async fn concurrent_runners_apply_each_file_once() {
    let pool = pool().await;
    let s = set(
        "m",
        &[
            (
                "V1__t.sql",
                "CREATE TABLE t (x int); INSERT INTO t VALUES (1);",
            ),
            ("V2__u.sql", "INSERT INTO t VALUES (2);"),
        ],
    );
    let runs: Vec<_> = (0..4)
        .map(|_| {
            let pool = pool.clone();
            let s = s.clone();
            tokio::spawn(async move { migrations::apply("main", &pool, &[s]).await })
        })
        .collect();
    for r in runs {
        r.await.unwrap().unwrap();
    }
    let n: i64 = sqlx::query_scalar("SELECT count(*) FROM t")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(n, 2);
}

const CREATE_T: &str = "CREATE TABLE t (id int); INSERT INTO t SELECT generate_series(1, 100);";

/// Whether the index exists, and whether it is valid.
async fn index_state(pool: &PgPool, name: &str) -> (bool, bool) {
    sqlx::query_as(
        "SELECT count(*) > 0, coalesce(bool_and(indisvalid), false) FROM pg_index WHERE indexrelid = to_regclass($1)",
    )
    .bind(name)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn versions(pool: &PgPool) -> Vec<i32> {
    sqlx::query_scalar("SELECT version FROM fw_schema_history WHERE module = 'm' ORDER BY version")
        .fetch_all(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn a_file_marked_no_transaction_runs_outside_one() {
    let pool = pool().await;
    let s = set(
        "m",
        &[
            ("V1__create_t.sql", CREATE_T),
            // CRLF line ends and trailing blanks on the marker line are allowed.
            (
                "V2__index_t.sql",
                "-- no-transaction \r\n-- built while t is written\r\nCREATE INDEX CONCURRENTLY IF NOT EXISTS t_id ON t (id);\r\n",
            ),
        ],
    );
    for _ in 0..2 {
        // the second run applies nothing
        migrations::apply("main", &pool, slice::from_ref(&s))
            .await
            .unwrap();
    }
    assert_eq!(index_state(&pool, "t_id").await, (true, true));
    assert_eq!(versions(&pool).await, vec![1, 2]);
}

#[tokio::test]
async fn without_the_marker_on_the_first_line_the_file_runs_in_a_transaction() {
    for body in [
        "CREATE INDEX CONCURRENTLY t_id ON t (id)",
        "-- the index\n-- no-transaction\nCREATE INDEX CONCURRENTLY t_id ON t (id)",
        "--no-transaction\nCREATE INDEX CONCURRENTLY t_id ON t (id)",
    ] {
        let pool = pool().await;
        let e = migrations::apply(
            "main",
            &pool,
            &[set(
                "m",
                &[("V1__create_t.sql", CREATE_T), ("V2__index_t.sql", body)],
            )],
        )
        .await
        .unwrap_err();
        let text = messages(&e).join("\n");
        assert!(
            text.contains("key 'V2__index_t.sql': migration failed and was rolled back: ")
                && text.contains("cannot run inside a transaction block"),
            "{body}: {text}"
        );
    }
}

/// A concurrent build that fails leaves an INVALID index, and IF NOT EXISTS passes over it on the
/// next run: the runner names it and does not record the file until it is dropped.
#[tokio::test]
async fn an_invalid_index_is_reported_and_the_file_is_not_recorded() {
    let pool = pool().await;
    let s = set(
        "m",
        &[
            // 7 twice: the unique build fails
            (
                "V1__create_t.sql",
                "CREATE TABLE t (id int); INSERT INTO t SELECT generate_series(1, 100); INSERT INTO t VALUES (7);",
            ),
            (
                "V2__unique_t.sql",
                "-- no-transaction\nCREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS t_unique ON t (id)",
            ),
        ],
    );
    let sets = slice::from_ref(&s);

    let text = messages(&migrations::apply("main", &pool, sets).await.unwrap_err()).join("\n");
    assert!(
        text.contains(
            "key 'V2__unique_t.sql': migration failed; it ran outside a transaction, so nothing was rolled back: "
        ),
        "first run: {text}"
    );
    assert_eq!(index_state(&pool, "t_unique").await, (true, false));

    let text = messages(&migrations::apply("main", &pool, sets).await.unwrap_err()).join("\n");
    assert!(
        text.contains(
            "key 'V2__unique_t.sql': INVALID index t_unique: a CREATE INDEX CONCURRENTLY that failed or was \
             cancelled leaves one, and IF NOT EXISTS passes over it. The file is not recorded as applied; run DROP \
             INDEX CONCURRENTLY t_unique; and start again"
        ),
        "second run: {text}"
    );
    assert_eq!(versions(&pool).await, vec![1]);

    // The operator's fix: drop the index (and here, the duplicate), then start again.
    sqlx::raw_sql("DROP INDEX CONCURRENTLY t_unique")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::raw_sql("DELETE FROM t WHERE ctid = (SELECT max(ctid) FROM t WHERE id = 7)")
        .execute(&pool)
        .await
        .unwrap();
    migrations::apply("main", &pool, sets).await.unwrap();
    assert_eq!(index_state(&pool, "t_unique").await, (true, true));
    assert_eq!(versions(&pool).await, vec![1, 2]);
}

/// A runner that waits for the advisory lock holds no snapshot while it waits, so a concurrent
/// index build of the lock's holder does not wait for it. Waiting in `pg_advisory_lock` would: the
/// deadlock detector then ends the build or the waiting runner.
#[tokio::test]
async fn a_runner_waiting_for_the_lock_does_not_hold_up_a_concurrent_index_build() {
    let pool = pool().await;
    let mut holder = pool.acquire().await.unwrap();
    sqlx::raw_sql(CREATE_T).execute(&mut *holder).await.unwrap();
    sqlx::query("SELECT pg_advisory_lock($1)")
        .bind(migrations::ADVISORY_LOCK_KEY)
        .execute(&mut *holder)
        .await
        .unwrap();

    let runner = {
        let pool = pool.clone();
        tokio::spawn(async move {
            migrations::apply(
                "main",
                &pool,
                &[set("m", &[("V1__create_u.sql", "CREATE TABLE u (id int)")])],
            )
            .await
        })
    };
    sleep(Duration::from_millis(500)).await; // the runner is waiting for the lock

    sqlx::raw_sql("SET statement_timeout = '20s'")
        .execute(&mut *holder)
        .await
        .unwrap();
    sqlx::raw_sql("CREATE INDEX CONCURRENTLY t_id ON t (id)")
        .execute(&mut *holder)
        .await
        .expect("the concurrent build while a runner waits");
    assert!(
        !runner.is_finished(),
        "the runner did not wait for the lock"
    );
    sqlx::query("SELECT pg_advisory_unlock($1)")
        .bind(migrations::ADVISORY_LOCK_KEY)
        .execute(&mut *holder)
        .await
        .unwrap();
    runner.await.unwrap().unwrap();
    assert_eq!(index_state(&pool, "t_id").await, (true, true));
}
