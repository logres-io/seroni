//! The outbox migration set against a real PostgreSQL 18.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)] // helpers of a test crate, as tests (clippy.toml)

use seroni_db::migrations;
use seroni_usecase::migration_set;
use sqlx::PgPool;

/// `V0005` builds the index the Logres outbox poller looks for, `(created_at, id) WHERE status = 0`,
/// concurrently and outside a transaction; it is valid, and a second run changes nothing.
#[tokio::test]
async fn the_outbox_migrations_build_the_valid_pending_age_index() {
    let db = seroni_test::postgres()
        .await
        .unwrap()
        .fresh_database()
        .await
        .unwrap();
    let pool = PgPool::connect(&db.url).await.unwrap();
    for run in 1..=2 {
        migrations::apply("main", &pool, &[migration_set()])
            .await
            .unwrap();
        let (definition, valid, indexes, versions): (String, bool, i64, i64) = sqlx::query_as(
            "SELECT pg_get_indexdef(i.indexrelid), i.indisvalid,
                    (SELECT count(*) FROM pg_indexes WHERE tablename = 'outbox_messages'),
                    (SELECT count(*) FROM fw_schema_history WHERE module = 'outbox')
               FROM pg_index i WHERE i.indexrelid = 'idx_outbox_messages_pending_age'::regclass",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(
            definition,
            "CREATE INDEX idx_outbox_messages_pending_age ON public.outbox_messages USING btree (created_at, id) \
             WHERE (status = 0)",
            "run {run}"
        );
        assert!(valid, "run {run}");
        // The primary key, the three indexes of V0001 and this one; five files applied.
        assert_eq!((indexes, versions), (5, 5), "run {run}");
    }
}
