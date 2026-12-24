//! The `database` driver on the tables that Go, Java and TypeScript share, on a real PostgreSQL 18.
#![allow(clippy::unwrap_used, clippy::expect_used)] // helpers of a test crate, as tests (clippy.toml)

use serde_json::json;
use seroni_db::{Db, migrations};
use seroni_flags::{FlagDefinition, FlagStore, Lifecycle, PostgresFlagStore, migration_set};
use sqlx::PgPool;

async fn store() -> (PgPool, PostgresFlagStore) {
    let server = seroni_test::postgres().await.unwrap();
    let database = server.fresh_database().await.unwrap();
    let pool = PgPool::connect(&database.url).await.unwrap();
    migrations::apply("main", &pool, &[migration_set()])
        .await
        .unwrap();
    let db = Db::from_pool("main", pool.clone(), true);
    (pool, PostgresFlagStore::new(db, "orders"))
}

fn defs() -> Vec<FlagDefinition> {
    let modes = vec!["old".to_owned(), "new".to_owned()];
    vec![
        FlagDefinition::bool_flag("orders.archive", false, "", Lifecycle::KillSwitch).unwrap(),
        FlagDefinition::enum_flag("orders.mode", modes, "old", "", Lifecycle::Release)
            .unwrap()
            .review_after("2027-01-31"),
    ]
}

#[tokio::test]
async fn reads_what_another_language_wrote() {
    let (pool, store) = store().await;
    store.sync_definitions(&defs()).await.unwrap();
    // The statements of Go's flagsdb and Java's DatabaseFlagStore.
    sqlx::raw_sql(
        r#"UPDATE fw_feature_flags SET killed = TRUE, default_override = 'true',
              rules = '[{"id":"r1","clauses":[{"attribute":"tier","op":"eq","values":["ANCHOR"]}],"value":true}]'
           WHERE flag_key = 'orders.archive';
           INSERT INTO fw_feature_flag_overrides (flag_key, client_id, value, locked)
           VALUES ('orders.mode', 'clt_1', '"new"', TRUE)"#,
    )
    .execute(&pool)
    .await
    .unwrap();
    let got = store.load().await.unwrap();
    assert_eq!(
        (got.application.as_str(), got.revision.as_str()),
        ("orders", "2")
    );
    let [archive, mode] = &got.flags[..] else {
        panic!("{:?}", got.flags)
    };
    assert!(archive.killed && archive.default_value == Some(json!(true)));
    assert_eq!(archive.rules[0].id, "r1");
    let clt = &mode.client_overrides["clt_1"];
    assert!(clt.locked && clt.value == Some(json!("new")));
}

#[tokio::test]
async fn a_sync_keeps_what_operators_changed_and_marks_what_the_code_lost() {
    let (pool, store) = store().await;
    store.sync_definitions(&defs()).await.unwrap();
    let mut state = store.load().await.unwrap();
    state.flags[0].killed = true;
    state.flags[1].client_overrides.insert(
        "clt_1".to_owned(),
        serde_json::from_value(json!({"value": "new"})).unwrap(),
    );
    store.save(&state).await.unwrap();
    store.sync_definitions(&defs()[..1]).await.unwrap();

    let got = store.load().await.unwrap();
    assert!(got.flags[0].killed);
    assert_eq!(got.flags[1].client_overrides.len(), 1);
    assert_eq!(got.revision, "4", "every write raises the revision");
    let rows: Vec<(String, String, String, bool, i64, Option<String>)> = sqlx::query_as(
        "SELECT flag_key, value_type, lifecycle, in_code, version, review_after::text
         FROM fw_feature_flags ORDER BY flag_key",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    let row = |k: &str, t: &str, l: &str, code, day: Option<&str>| {
        (
            k.to_owned(),
            t.to_owned(),
            l.to_owned(),
            code,
            2_i64,
            day.map(str::to_owned),
        )
    };
    assert_eq!(
        rows,
        [
            row("orders.archive", "BOOL", "KILL_SWITCH", true, None),
            row("orders.mode", "ENUM", "RELEASE", false, Some("2027-01-31")),
        ]
    );

    // An override that the snapshot no longer has is gone.
    let mut state = got;
    state.flags[1].client_overrides.clear();
    store.save(&state).await.unwrap();
    assert!(
        store.load().await.unwrap().flags[1]
            .client_overrides
            .is_empty()
    );
}

#[tokio::test]
async fn a_save_does_not_undo_what_changed_since_its_revision() {
    let (_, store) = store().await;
    store.sync_definitions(&defs()).await.unwrap();
    let old = store.load().await.unwrap();
    let mut killed = old.clone();
    killed.flags[0].killed = true;
    store.save(&killed).await.unwrap();

    let refused = store.save(&old).await.unwrap_err();
    assert!(refused.contains("at revision 3, not 2"), "{refused}");
    let now = store.load().await.unwrap();
    assert!(now.flags[0].killed && now.revision == "3");

    let mut unknown = now;
    unknown.flags[0].key = "orders.none".to_owned();
    let refused = store.save(&unknown).await.unwrap_err();
    assert!(refused.contains("sync_definitions"), "{refused}");
}
