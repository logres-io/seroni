//! The platform client and the receivers built from the settings `logres.*`: the start-up checks,
//! the per-receiver secrets, and the purge of the once records.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use axum::routing::post;
use http::StatusCode;
use jiff::Timestamp;
use seroni_core::config::Environment;
use seroni_core::health::CheckResult;
use seroni_core::{AppBuilder, AppName, Boot, FixedClock, StartupError};
use seroni_db::{Db, migrations};
use seroni_http::{DispatcherConfig, Router, TestClient};
use seroni_locks::{Locks, MemoryLockStore};
use seroni_logres::{
    DispatchResult, JobOptions, JobResult, Logres, LogresSettings, TestDelivery, deliver,
};
use sqlx::PgPool;
use tokio::net::TcpListener;
use tokio::time;

fn now() -> Timestamp {
    "2026-12-22T10:00:00Z".parse().unwrap()
}

/// The settings a service needs while the platform is on.
const ON: &[(&str, &str)] = &[
    ("LOGRES_BASE_URL", "http://127.0.0.1:9"),
    ("LOGRES_APPLICATION", "orders"),
    ("LOGRES_CLIENT_ID", "svc"),
    ("LOGRES_CLIENT_SECRET", "test-only"),
    (
        "LOGRES_SUBSCRIPTION_TARGET_BASE_URL",
        "https://orders.example.com",
    ),
];

fn locks() -> Locks {
    Locks::single("main", Arc::new(MemoryLockStore::new()))
}

/// Builds the application with `env`; `wire` gets the module, built with the locks if any, and the
/// router.
async fn build(
    dir: &Path,
    env: &[(&str, &str)],
    locks: Option<Locks>,
    wire: impl FnOnce(&mut Boot, &Logres, &mut Router) -> Result<(), StartupError> + Send,
) -> Result<TestClient, StartupError> {
    let env = [("APP_ENV", "test")]
        .iter()
        .chain(env)
        .copied()
        .collect::<Vec<_>>();
    let mut app = AppBuilder::new(AppName::of("orders-app"))
        .config_dir(dir)
        .clock(Arc::new(FixedClock::at(now())))
        .environment(Environment::from_pairs(env));
    let settings = app.module(LogresSettings);
    let mut client = None;
    app.configure()
        .await?
        .build(async |boot: &mut Boot| {
            let mut builder = settings.builder();
            if let Some(locks) = locks {
                builder = builder.with_locks(locks);
            }
            let logres = builder.build(boot)?;
            let mut router = Router::new();
            wire(boot, &logres, &mut router)?;
            client = Some(TestClient::new(
                router.build(DispatcherConfig::default()).unwrap(),
            ));
            Ok(())
        })
        .await?;
    Ok(client.unwrap())
}

fn with(more: &[(&'static str, &'static str)]) -> Vec<(&'static str, &'static str)> {
    [ON, more].concat()
}

/// The keys of the problems start-up is refused with.
async fn refused(
    env: &[(&str, &str)],
    locks: Option<Locks>,
    wire: impl FnOnce(&mut Boot, &Logres, &mut Router) -> Result<(), StartupError> + Send,
) -> Vec<String> {
    let dir = tempfile::tempdir().unwrap();
    let Err(e) = build(dir.path(), env, locks, wire).await else {
        panic!("start-up was not refused")
    };
    let mut keys: Vec<String> = e
        .problems()
        .iter()
        .map(|p| p.key().unwrap_or_default().to_owned())
        .collect();
    keys.sort();
    keys
}

fn nothing(_: &mut Boot, _: &Logres, _: &mut Router) -> Result<(), StartupError> {
    Ok(())
}

fn both_kinds(logres: &Logres, router: &mut Router) -> Result<(), StartupError> {
    let receivers = logres.receivers();
    receivers
        .on_dispatch(
            "orders:*",
            Arc::new(|_, _| Box::pin(async { Ok(DispatchResult::Ack) })),
        )
        .unwrap();
    receivers
        .on_scheduled_job(
            "nightly",
            JobOptions::default(),
            Arc::new(|_, _, _| Box::pin(async { Ok(JobResult::Success(None)) })),
        )
        .unwrap();
    logres.mount(router)
}

#[tokio::test]
async fn a_value_outside_its_range_is_refused_whether_the_platform_is_on_or_off() {
    let bad = [
        ("LOGRES_ENABLED", "false"),
        ("LOGRES_TIMEOUT", "0s"),
        ("LOGRES_OUTBOX_STALE_AFTER", "0s"),
        ("LOGRES_RECEIVERS_PATH", "/fc/"),
        ("LOGRES_RECEIVERS_DISPATCH_TIMEOUT", "0s"),
        ("LOGRES_RECEIVERS_JOB_TIMEOUT", "0s"),
        ("LOGRES_RECEIVERS_JOB_LOCK_LEASE", "999ms"),
        ("LOGRES_RECEIVERS_COMPLETION_RETRY_DELAY", "61s"),
        ("LOGRES_RECEIVERS_ONCE_RETENTION", "0s"),
        ("LOGRES_RECEIVERS_ONCE_PURGE_INTERVAL", "0s"),
    ];
    assert_eq!(
        refused(&bad, None, nothing).await,
        [
            "logres.outbox.stale-after",
            "logres.receivers.completion-retry-delay",
            "logres.receivers.dispatch-timeout",
            "logres.receivers.job-lock-lease",
            "logres.receivers.job-timeout",
            "logres.receivers.once-purge-interval",
            "logres.receivers.once-retention",
            "logres.receivers.path",
            "logres.timeout",
        ]
    );
}

#[tokio::test]
async fn the_platforms_settings_are_required_only_while_it_is_on() {
    let missing = refused(&[("LOGRES_CLIENT_ID", " ")], None, nothing).await;
    assert_eq!(
        missing,
        [
            "logres.application",
            "logres.base-url",
            "logres.client-id",
            "logres.client-secret"
        ]
    );
    let mut wrong = with(&[]);
    wrong[0].1 = "ftp://platform.example.com";
    assert_eq!(refused(&wrong, None, nothing).await, ["logres.base-url"]);

    let dir = tempfile::tempdir().unwrap();
    let off = [("LOGRES_ENABLED", "false")];
    let client = build(dir.path(), &off, None, |_, logres, router| {
        assert_eq!(logres.application().as_str(), "orders-app");
        both_kinds(logres, router)
    })
    .await
    .unwrap();
    let answer = deliver(&client, "s", now(), &job()).await.unwrap();
    assert_eq!(answer.status, StatusCode::NOT_FOUND, "nothing is mounted");
}

#[tokio::test]
async fn handlers_need_their_receivers_secret_and_exclusive_jobs_a_lock() {
    let wire = |_: &mut Boot, logres: &Logres, router: &mut Router| both_kinds(logres, router);
    assert_eq!(
        refused(&with(&[]), None, wire).await,
        [
            "logres.receivers",
            "logres.receivers.dispatch.signing-secret",
            "logres.receivers.scheduled-jobs.signing-secret",
        ]
    );
    let dispatch_only = with(&[("LOGRES_RECEIVERS_DISPATCH_SIGNING_SECRET", "d")]);
    assert_eq!(
        refused(&dispatch_only, Some(locks()), wire).await,
        ["logres.receivers.scheduled-jobs.signing-secret"]
    );

    let dir = tempfile::tempdir().unwrap();
    let env = with(&[("LOGRES_RECEIVERS_SIGNING_SECRET", "s")]);
    build(dir.path(), &env, Some(locks()), wire).await.unwrap();
    let env = with(&[("LOGRES_RECEIVERS_REQUIRE_SIGNATURE", "false")]);
    build(dir.path(), &env, Some(locks()), wire).await.unwrap();
}

fn job() -> TestDelivery {
    TestDelivery::of_job(r#"{"id":"djb_1","code":"orders:sales:order:placed","payload":"{}"}"#)
        .unwrap()
}

#[tokio::test]
async fn each_receiver_checks_its_own_secret_on_the_path_that_is_set() {
    let dir = tempfile::tempdir().unwrap();
    let env = with(&[
        ("LOGRES_RECEIVERS_PATH", "/hooks"),
        ("LOGRES_RECEIVERS_SIGNING_SECRET", "shared"),
        ("LOGRES_RECEIVERS_SCHEDULED_JOBS_SIGNING_SECRET", "jobs"),
    ]);
    let client = build(dir.path(), &env, Some(locks()), |_, logres, router| {
        both_kinds(logres, router)?;
        let targets = logres.job_targets();
        assert_eq!(targets.receivers_path, "/hooks");
        assert!(targets.receivers_enabled && targets.has_scheduled_job_handler);
        assert_eq!(
            logres.receivers().dispatch_target("").unwrap(),
            "https://orders.example.com/hooks/dispatch"
        );
        Ok(())
    })
    .await
    .unwrap();
    // what passes the gate goes on to ask the platform, which is not there, for the principal
    for (path, secret, status) in [
        ("/hooks/dispatch", "shared", StatusCode::SERVICE_UNAVAILABLE),
        ("/hooks/dispatch", "jobs", StatusCode::UNAUTHORIZED),
        ("/hooks/scheduled-jobs", "shared", StatusCode::UNAUTHORIZED),
        ("/hooks/scheduled-jobs", "jobs", StatusCode::BAD_REQUEST),
    ] {
        let request = job().signed_request(path, secret, now()).unwrap();
        assert_eq!(client.send(request).await.status, status, "{path} {secret}");
    }
}

#[tokio::test]
async fn the_once_records_past_their_retention_are_purged() {
    let database = seroni_test::postgres()
        .await
        .unwrap()
        .fresh_database()
        .await
        .unwrap();
    let pool = PgPool::connect(&database.url).await.unwrap();
    let db = Db::from_pool("main", pool.clone(), true);
    migrations::apply("main", &pool, &[seroni_logres::migration_set()])
        .await
        .unwrap();
    // the clock says 2026-12-22 10:00; the retention is 2 days
    sqlx::query(
        "INSERT INTO fw_dispatch_once (handler, job_id, processed_at) VALUES \
         ('h', 'old', '2026-12-20T09:59:59Z'), ('h', 'new', '2026-12-20T10:00:01Z')",
    )
    .execute(&pool)
    .await
    .unwrap();

    let dir = tempfile::tempdir().unwrap();
    let mut app = AppBuilder::new(AppName::of("orders-app"))
        .config_dir(dir.path())
        .clock(Arc::new(FixedClock::at(now())))
        .environment(Environment::from_pairs([
            ("APP_ENV", "test"),
            ("LOGRES_ENABLED", "false"),
            ("LOGRES_RECEIVERS_ONCE_RETENTION", "2d"),
        ]));
    let settings = app.module(LogresSettings);
    let running = app
        .configure()
        .await
        .unwrap()
        .build(async |boot: &mut Boot| {
            settings
                .builder()
                .with_locks(locks())
                .with_once_records(db)
                .build(boot)?;
            Ok(())
        })
        .await
        .unwrap()
        .start()
        .await
        .unwrap();
    let left = time::timeout(Duration::from_secs(30), async {
        loop {
            let left: Vec<String> = sqlx::query_scalar("SELECT job_id FROM fw_dispatch_once")
                .fetch_all(&pool)
                .await
                .unwrap();
            if left.len() < 2 {
                return left;
            }
            time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the old record is never purged");
    assert_eq!(left, ["new"]);
    running.shutdown().await;
}

/// What the health check `name` of a service with an outbox answers; `None` when it has no such
/// check.
async fn checked(pool: &PgPool, env: &[(&str, &str)], name: &str) -> Option<CheckResult> {
    let dir = tempfile::tempdir().unwrap();
    let env = [&[("APP_ENV", "test")], env].concat();
    let mut app = AppBuilder::new(AppName::of("orders-app"))
        .config_dir(dir.path())
        .clock(Arc::new(FixedClock::at(now())))
        .environment(Environment::from_pairs(env));
    let settings = app.module(LogresSettings);
    let db = Db::from_pool("main", pool.clone(), true);
    let mut health = None;
    app.configure()
        .await
        .unwrap()
        .build(async |boot: &mut Boot| {
            settings.builder().with_outbox(db).build(boot)?;
            health = Some(boot.health().clone());
            Ok(())
        })
        .await
        .unwrap();
    let health = health.unwrap();
    let report = health.check().await;
    assert!(report.is_ready(), "both checks are informational");
    report.result(name).cloned()
}

#[tokio::test]
async fn the_outbox_check_is_down_while_a_row_waits_too_long() {
    let database = seroni_test::postgres()
        .await
        .unwrap()
        .fresh_database()
        .await
        .unwrap();
    let pool = PgPool::connect(&database.url).await.unwrap();
    let down = |r: &Option<CheckResult>, text: &str| matches!(r, Some(CheckResult::Down(why)) if why.contains(text));

    let unreadable = checked(&pool, ON, "outbox").await;
    assert!(down(&unreadable, "could not be read"), "{unreadable:?}");
    migrations::apply("main", &pool, &[seroni_usecase::migration_set()])
        .await
        .unwrap();
    assert_eq!(checked(&pool, ON, "outbox").await, Some(CheckResult::Up));

    // it is 10:00 and a row is stale after 5 minutes; 2 is a row that failed for good
    for (id, status, created_at) in [
        ("failed", 2_i16, "2026-12-22T09:00:00Z"),
        ("in-time", 0, "2026-12-22T09:55:00Z"),
    ] {
        insert(&pool, id, status, created_at).await;
    }
    assert_eq!(checked(&pool, ON, "outbox").await, Some(CheckResult::Up));
    insert(&pool, "in-progress", 9, "2026-12-22T09:54:58Z").await;
    let stale = checked(&pool, ON, "outbox").await;
    assert!(down(&stale, "waited 302s (stale after 300s)"), "{stale:?}");

    let off = with(&[("LOGRES_ENABLED", "false")]);
    for name in ["outbox", "flowcatalyst"] {
        assert_eq!(checked(&pool, &off, name).await, None, "{name}");
    }
}

async fn insert(pool: &PgPool, id: &str, status: i16, created_at: &str) {
    sqlx::query(
        "INSERT INTO outbox_messages (id, type, payload, status, created_at) \
         VALUES ($1, 'EVENT', '{}', $2, $3::timestamptz)",
    )
    .bind(id)
    .bind(status)
    .bind(created_at)
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn the_platform_check_asks_for_a_token() {
    let pool = PgPool::connect_lazy("postgres://nobody@127.0.0.1:9/none").unwrap();
    let router = axum::Router::new().route(
        "/oauth/token",
        post(|| async { r#"{"access_token":"a.b.c","expires_in":300}"# }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await });
    let answers = with(&[("LOGRES_BASE_URL", &*url.leak())]);
    let up = checked(&pool, &answers, "flowcatalyst").await;
    assert_eq!(up, Some(CheckResult::Up));
    // nothing listens at the address of ON
    let unreachable = checked(&pool, ON, "flowcatalyst").await;
    assert!(
        matches!(&unreachable, Some(CheckResult::Down(_))),
        "{unreachable:?}"
    );
}
