//! The `workflow` module: the ranges of its settings (contract section 11) and its repair loop.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use jiff::SignedDuration;
use seroni_core::config::Environment;
use seroni_core::{AppBuilder, AppName, Boot, Clock, FixedClock, StartupError};
use seroni_db::Db;
use seroni_partitions::PartitionManager;
use seroni_workflow::{REPAIR_LOOP_NAME, WorkflowModule, tables};
use sqlx::postgres::PgPoolOptions;
use std::sync::Arc;

/// Builds the module with `env`: whether its repair loop is there. Nothing reaches the database.
async fn build(env: &[(&str, &str)]) -> Result<bool, StartupError> {
    let dir = tempfile::tempdir().unwrap();
    let clock: Arc<dyn Clock> = Arc::new(FixedClock::at("2026-12-22T10:00:00Z".parse().unwrap()));
    let pool = PgPoolOptions::new()
        .connect_lazy("postgres://nobody@127.0.0.1:9/none")
        .unwrap();
    let db = Db::from_pool("main", pool, true);
    let mut app = AppBuilder::new(AppName::of("orders"))
        .config_dir(dir.path())
        .clock(Arc::clone(&clock))
        .environment(Environment::from_pairs(
            env.iter().copied().chain([("APP_ENV", "test")]),
        ));
    let workflow = app.module(WorkflowModule);
    let mut has_loop = false;
    app.configure()
        .await?
        .build(async |boot: &mut Boot| {
            let partitions = PartitionManager::new(
                db.clone(),
                tables(SignedDuration::from_hours(90 * 24)),
                Arc::clone(&clock),
            )
            .unwrap();
            workflow
                .builder()
                .db(db)
                .partitions(&partitions)
                .build(boot)?;
            has_loop = boot
                .health()
                .criticality(&format!("background:{REPAIR_LOOP_NAME}"))
                .is_some();
            Ok(())
        })
        .await?;
    Ok(has_loop)
}

#[tokio::test]
async fn the_repair_loop_is_there_unless_its_interval_is_zero() {
    assert!(build(&[]).await.unwrap());
    let off = [("WORKFLOW_REPAIR_INTERVAL", "0s")];
    assert!(!build(&off).await.unwrap());
}

#[tokio::test]
async fn each_setting_is_held_to_its_range() {
    let long_id = "x".repeat(18);
    let long_code = "x".repeat(101);
    for (key, inside, outside) in [
        ("delivery-budget", &["0s", "10m"][..], &["601s"][..]),
        ("max-sleep-hop", &["1h", "720h"], &["59m", "721h"]),
        (
            "max-payload-bytes",
            &["1024", "1048576"],
            &["1023", "1048577"],
        ),
        ("progress-interval", &["0s", "1m"], &["61s"]),
        ("dispatch-pool-id", &["pool_1-A"], &["a b", &long_id]),
        (
            "dispatch-pool-code",
            &["pool_1-A", &long_id],
            &["a:b", &long_code],
        ),
        ("repair-interval", &["0s", "30s", "24h"], &["29s", "25h"]),
        ("repair-grace", &["10s", "24h"], &["9s", "25h"]),
    ] {
        let variable = format!("WORKFLOW_{}", key.replace('-', "_").to_uppercase());
        for value in inside {
            let built = build(&[(&variable, value)]).await;
            assert!(built.is_ok(), "{key}={value}: {built:?}");
        }
        for value in outside {
            let refused = build(&[(&variable, value)]).await;
            let Err(e) = refused else {
                panic!("{key}={value} is not refused")
            };
            let keys: Vec<_> = e.problems().iter().map(|p| p.key().unwrap()).collect();
            assert_eq!(keys, [format!("workflow.{key}")], "{value}: {e}");
        }
    }
    let both = [
        ("WORKFLOW_DISPATCH_POOL_ID", "a"),
        ("WORKFLOW_DISPATCH_POOL_CODE", "b"),
    ];
    assert!(build(&both).await.is_err());
}
