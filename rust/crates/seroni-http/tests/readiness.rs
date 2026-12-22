//! `GET /health/ready` (http contract section 8) and the loop that prunes the idempotency keys.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::future::pending;
use std::sync::Arc;
use std::time::Duration;

use jiff::Timestamp;
use serde_json::{Value, json};
use seroni_core::config::Environment;
use seroni_core::health::{CheckResult, Criticality, Health};
use seroni_core::{AppBuilder, AppName, Boot, DrainSignal, FixedClock};
use seroni_http::idempotency::{IdempotencyConfig, IdempotencyScope, IdempotencyStore};
use seroni_http::{
    DispatcherConfig, MemoryIdempotencyStore, Router, TestClient, spawn_idempotency_prune,
};
use tokio::time;

async fn ready(checks: Vec<(&str, Criticality, CheckResult)>, drain: DrainSignal) -> (u16, Value) {
    let health = Health::new(Duration::from_millis(20), [], []);
    for (name, criticality, result) in checks {
        let check = move || {
            let result = result.clone();
            async move {
                if result == CheckResult::TimedOut {
                    pending::<()>().await;
                }
                result
            }
        };
        health.add(name, criticality, check).unwrap();
    }
    let config = DispatcherConfig {
        health: Some(health),
        drain: Some(drain),
        ..DispatcherConfig::default()
    };
    let client = TestClient::new(Router::new().build(config).unwrap());
    let answer = client.get("/health/ready").await;
    (answer.status, serde_json::from_slice(&answer.body).unwrap())
}

#[tokio::test]
async fn only_a_critical_check_makes_a_replica_unready() {
    use Criticality::{Critical, Informational};
    let down = || CheckResult::Down("no answer".to_owned());

    let up = vec![
        ("db", Critical, CheckResult::Up),
        ("mail", Informational, CheckResult::Up),
    ];
    assert_eq!(
        ready(up, DrainSignal::new()).await,
        (
            200,
            json!({"status": "UP", "checks": {
                "db": {"status": "UP"}, "mail": {"status": "UP", "informational": true},
            }})
        )
    );
    let degraded = vec![
        ("db", Critical, CheckResult::Up),
        ("mail", Informational, down()),
    ];
    assert_eq!(
        ready(degraded, DrainSignal::new()).await,
        (
            200,
            json!({"status": "DEGRADED", "checks": {
                "db": {"status": "UP"},
                "mail": {"status": "DOWN", "reason": "no answer", "informational": true},
            }})
        )
    );
    let unready = vec![
        ("db", Critical, down()),
        ("cache", Critical, CheckResult::TimedOut),
    ];
    assert_eq!(
        ready(unready, DrainSignal::new()).await,
        (
            503,
            json!({"status": "DOWN", "checks": {
                "db": {"status": "DOWN", "reason": "no answer"}, "cache": {"status": "TIMED_OUT"},
            }})
        )
    );
}

#[tokio::test]
async fn a_replica_that_shuts_down_is_not_ready() {
    let drain = DrainSignal::new();
    drain.trigger();
    let up = vec![("db", Criticality::Critical, CheckResult::Up)];
    assert_eq!(
        ready(up, drain).await,
        (503, json!({"status": "DOWN", "reason": "shutting down"}))
    );
}

const fn scope(key: &str) -> IdempotencyScope<'_> {
    IdempotencyScope {
        client_id: "acme",
        principal_id: "prn_ann",
        key,
    }
}

async fn reserve(store: &MemoryIdempotencyStore, key: &str, at: Timestamp) {
    let config = IdempotencyConfig::default();
    store.reserve(scope(key), "h", at, &config).await.unwrap();
}

async fn held(store: &MemoryIdempotencyStore, key: &str) -> bool {
    store.get(scope(key)).await.unwrap().is_some()
}

#[tokio::test]
async fn the_answers_past_their_retention_are_pruned() {
    let now: Timestamp = "2026-12-22T10:00:00Z".parse().unwrap();
    let store = MemoryIdempotencyStore::new();
    for (key, at) in [
        ("old", "2026-12-21T09:59:59Z"),
        ("new", "2026-12-21T10:00:01Z"),
    ] {
        reserve(&store, key, at.parse().unwrap()).await;
    }
    let dir = tempfile::tempdir().unwrap();
    let pruned = store.clone();
    let running = AppBuilder::new(AppName::of("orders-app"))
        .config_dir(dir.path())
        .clock(Arc::new(FixedClock::at(now)))
        .environment(Environment::from_pairs([("APP_ENV", "test")]))
        .configure()
        .await
        .unwrap()
        .build(async |boot: &mut Boot| {
            spawn_idempotency_prune(boot, Arc::new(pruned), Duration::from_secs(24 * 3600))
        })
        .await
        .unwrap()
        .start()
        .await
        .unwrap();
    let patience = time::timeout(Duration::from_secs(10), async {
        while held(&store, "old").await {
            time::sleep(Duration::from_millis(5)).await;
        }
    });
    patience.await.unwrap();
    assert!(held(&store, "new").await);
    running.shutdown().await;
}
