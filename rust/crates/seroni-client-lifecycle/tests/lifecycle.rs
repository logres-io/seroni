//! Comprehensive unit and PostgreSQL integration tests for `seroni-client-lifecycle`.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::too_many_lines,
    clippy::missing_docs_in_private_items
)]

use std::collections::BTreeMap;
use std::fs;
use std::io::Error as IoError;
use std::str::from_utf8;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router as AxumRouter;
use axum::extract::{Path as AxumPath, State as AxumState};
use axum::routing::{get, post};
use bytes::Bytes;
use http::header::CONTENT_TYPE;
use http::{HeaderValue, Method, StatusCode};
use jiff::{SignedDuration, Timestamp};
use serde_json::{Value, json};
use seroni_admin::{AdminRegistry, AdminRuntime};
use seroni_auth::{
    AuthConfig, AuthService, MemorySessionStore, PlatformJwks, Principal, RecordKind,
    SESSION_COOKIE_NAME, SessionStore,
};
use seroni_client_lifecycle::testing::ClientLifecycleTestPlatform;
use seroni_client_lifecycle::{
    ANNOUNCEMENT_TYPE, Admission, CODE_CLOSED, CODE_NOT_READY, CODE_NOT_SERVED, CODE_SUSPENDED,
    ClaimAnswer, ClientDetail, ClientLifecycleModule, ClientList, ClientRegistry, ClientState,
    ENDPOINT_NAME, ExportView, FAILURE_DATE_TOO_NEAR, FAILURE_EXPORT_NOT_DONE,
    FAILURE_GONE_WITHOUT_OFFBOARDING, HookOutcome, Kept, PLATFORM_ACTIVE, PLATFORM_GONE,
    PLATFORM_SUSPENDED, PlatformSource, PlatformState, PurgeProof, SourceError, check_prefix,
    dispatch_verdict, each, http_verdict, lifecycle_definitions,
};
use seroni_core::config::Environment;
use seroni_core::health::Health;
use seroni_core::{
    AppBuilder, AppName, ApplicationCode, Boot, BoxFuture, ClientId, Clock, Context, Declarations,
    FixedClock, Ids, ManualClock, Module, ModuleId, Permission, PrincipalId, PrincipalKind, Secret,
    StartupError, parse_instant,
};
use seroni_db::{DatabaseModule, Databases, Db, PgTimestamptz, migrations};
use seroni_http::{DispatcherConfig, Request, RouteOptions, Router, TestClient, json_response};
use seroni_locks::MemoryLockStore;
use seroni_logres::{
    DispatchResult, PlatformClient, PlatformConfig, PlatformLifecycleSource, ReceiverConfig,
    Receivers, SignatureGate, TestDelivery, deliver, deliver_to, on_dispatch_gated,
    serve_client_lifecycle,
};
use seroni_longrun::{
    LongRunModule, LongRuns, State as RunState, object_prefix as longrun_obj_prefix,
    table as longrun_table,
};
use seroni_objectstore::{MemoryStore as MemoryObjectStore, ObjectStoreFactory, ObjectStores};
use seroni_partitions::{PartitionManager, PassTrigger};
use seroni_protect::{OpenOutcome, ProtectModule, ProtectedField, ProtectedValue, Protector};
use seroni_secrets::{MemorySecretStore, SecretsResolverBuilder};
use seroni_usecase::{ErrorCode, OutboxModule};
use seroni_workflow::{WorkflowConfig, Workflows};
use sqlx::Row;
use tokio::net::TcpListener;
use tokio::time::sleep;
use tokio_util::sync::CancellationToken;

const APP: &str = "orders";
const WEBHOOK_SECRET: &str = "whsec-lifecycle-test";
const TIER_ANCHOR: &str = "ANCHOR";

fn base_time() -> Timestamp {
    parse_instant("2026-06-01T10:00:00Z").unwrap()
}

fn cid(s: &str) -> ClientId {
    ClientId::new(s).unwrap()
}

fn perm(s: &str) -> Permission {
    Permission::new(s).unwrap()
}

fn app_code() -> ApplicationCode {
    ApplicationCode::new(APP).unwrap()
}

fn op_ctx() -> Context {
    Context::new(ClientId::platform())
        .with_principal_of_kind(PrincipalId::new("prn_OP01").unwrap(), PrincipalKind::User)
        .with_tier(TIER_ANCHOR)
        .with_subject_name("alice@example.com")
        .with_permissions([
            perm("orders:admin:clients:view"),
            perm("orders:admin:clients:manage"),
            perm("orders:client:export"),
        ])
}

fn client_ctx(client: &str) -> Context {
    Context::new(cid(client))
        .with_principal_of_kind(PrincipalId::new("prn_U01").unwrap(), PrincipalKind::User)
        .with_tier("CLIENT")
        .with_permissions([perm("orders:client:export")])
}

struct PartitionsMigrationModule;

impl Module for PartitionsMigrationModule {
    type Declared = ();

    fn id(&self) -> ModuleId {
        seroni_partitions::MODULE_ID
    }

    fn declare(self, d: &mut Declarations<'_>) {
        d.migrations(seroni_partitions::migration_set());
    }
}

fn customer_name_field() -> ProtectedField {
    ProtectedField::new("customer.name")
}

struct Rig {
    db: Db,
    #[allow(dead_code)]
    runs: LongRuns,
    stores: ObjectStores,
    protector: Protector,
    field: ProtectedField,
    parts: PartitionManager,
    registry: ClientRegistry,
    platform: ClientLifecycleTestPlatform,
    clock: Arc<ManualClock>,
    _dir: tempfile::TempDir,
    _test_db: seroni_test::TestDatabase,
}

type PrefixFn = Arc<dyn Fn(&ClientId) -> String + Send + Sync>;

#[derive(Default)]
struct RigOptions {
    extra_env: Vec<(&'static str, &'static str)>,
    adopt_existing: bool,
    export_permission: bool,
    purge_prefixes: Vec<(String, PrefixFn)>,
    no_export_store: bool,
}

async fn start_rig(opts: RigOptions) -> Rig {
    let pg = seroni_test::postgres().await.unwrap();
    let test_db = pg.fresh_database().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join(".env"),
        format!("DATABASE_INSTANCES_MAIN_URL=\"{}\"\n", test_db.url),
    )
    .unwrap();

    let clock = Arc::new(ManualClock::starting_at(base_time()));
    let mut env_pairs: BTreeMap<&str, &str> = BTreeMap::from([
        ("APP_ENV", "test"),
        ("LONGRUN_REPAIR_INTERVAL", "0s"),
        ("CLIENT_LIFECYCLE_CACHE_TTL", "1s"),
        ("CLIENT_LIFECYCLE_UNKNOWN_RECHECK", "10s"),
    ]);
    for (k, v) in opts.extra_env {
        env_pairs.insert(k, v);
    }

    let mut app = AppBuilder::new(AppName::of(APP))
        .config_dir(dir.path())
        .clock(clock.clone())
        .environment(Environment::from_pairs(env_pairs));

    let db_decl = app.module(DatabaseModule::default());
    app.module(PartitionsMigrationModule);
    app.module(OutboxModule);
    app.module(ProtectModule);
    let lr_decl = app.module(LongRunModule::new());
    let mut cl_mod = ClientLifecycleModule::new();
    if opts.export_permission {
        cl_mod = cl_mod.export_permission(perm("orders:client:export"));
    }
    let cl_decl = app.module(cl_mod);

    let mem_obj = MemoryObjectStore::new()
        .create("exports", "test")
        .await
        .unwrap();
    let stores = ObjectStores::single("exports", mem_obj);

    struct Inner {
        db: Db,
        runs: LongRuns,
        protector: Protector,
        field: ProtectedField,
        parts: PartitionManager,
        registry: ClientRegistry,
        platform: ClientLifecycleTestPlatform,
    }

    let configured = app.configure().await.unwrap();
    let slot: Arc<Mutex<Option<Inner>>> = Arc::new(Mutex::new(None));
    let out = Arc::clone(&slot);
    let clock_c = Arc::clone(&clock);
    let stores_c = stores.clone();
    let adopt_existing = opts.adopt_existing;
    let no_export_store = opts.no_export_store;
    let purge_prefixes = opts.purge_prefixes;

    let _built = configured
        .build(async move |boot: &mut Boot| {
            let dbs = Databases::connect(boot, &db_decl).await?;
            dbs.migrate(boot).await?;
            let db = dbs.default_db().unwrap().clone();

            sqlx::query(
                "CREATE TABLE IF NOT EXISTS app_items (
                     id TEXT PRIMARY KEY,
                     client TEXT NOT NULL,
                     body TEXT NOT NULL
                 )",
            )
            .execute(db.pool())
            .await
            .map_err(|e| StartupError::of(Some("test"), None, e.to_string()))?;

            let parts = PartitionManager::new(
                db.clone(),
                vec![longrun_table(SignedDuration::from_hours(90 * 24))],
                clock_c.clone(),
            )
            .map_err(|e| StartupError::of(Some("partitions"), None, e.to_string()))?;
            parts
                .run_pass(PassTrigger::Manual, Some("init"))
                .await
                .map_err(|e| StartupError::of(Some("partitions"), None, e.to_string()))?;

            let runs = lr_decl
                .builder()
                .db(db.clone())
                .partitions(&parts)
                .with_object_stores(stores_c.clone())
                .build(boot)?;

            let field = customer_name_field();
            let resolver = SecretsResolverBuilder::default()
                .instance("mem", Arc::new(MemorySecretStore::new()))
                .build(boot)?;
            let protector = Protector::builder(resolver)
                .field(field.clone())
                .memory_lock(Arc::new(MemoryLockStore::new()))
                .build(boot)?;

            let mut rb = cl_decl
                .builder()
                .db(db.clone())
                .long_runs(runs.clone())
                .with_protector(protector.clone());
            if no_export_store {
                rb = rb.object_stores(stores_c.clone());
            } else {
                rb = rb.export_store(stores_c.clone(), "exports");
            }
            if adopt_existing {
                rb = rb.adopt_existing();
            }
            for (store_name, prefix_fn) in purge_prefixes {
                rb = rb.purge_prefix(store_name, move |c| prefix_fn(c));
            }
            let registry = rb.build(boot).await?;

            let platform = ClientLifecycleTestPlatform::new(
                registry.clone(),
                runs.clone(),
                db.clone(),
                clock_c.clone(),
                APP,
            )?;

            *out.lock().unwrap() = Some(Inner {
                db,
                runs,
                protector,
                field,
                parts,
                registry,
                platform,
            });
            Ok(())
        })
        .await
        .unwrap();

    let inner = slot.lock().unwrap().take().unwrap();
    Rig {
        db: inner.db,
        runs: inner.runs,
        stores,
        protector: inner.protector,
        field: inner.field,
        parts: inner.parts,
        registry: inner.registry,
        platform: inner.platform,
        clock,
        _dir: dir,
        _test_db: test_db,
    }
}

impl Rig {
    async fn advance_days(&self, days: i64) {
        self.clock.advance(SignedDuration::from_hours(days * 24));
        self.parts
            .run_pass(PassTrigger::Manual, Some("advance"))
            .await
            .unwrap();
    }
}

// =========================================================================
// 1. Pure unit tests (no DB)
// =========================================================================

#[test]
fn unit_check_prefix_and_state_and_definitions() {
    let acme = cid("acme");
    assert_eq!(check_prefix("clients/acme/", &acme), None);
    assert_eq!(check_prefix("acme/", &acme), None);
    assert_eq!(check_prefix("v1/acme/files/", &acme), None);

    // Missing trailing slash.
    assert!(check_prefix("clients/acme", &acme).is_some());
    // Partial segment match (`acme0` is NOT whole segment `acme`).
    assert!(check_prefix("clients/acme0/", &acme).is_some());
    // Missing client entirely.
    assert!(check_prefix("clients/other/", &acme).is_some());
    // Empty or invalid key prefix.
    assert!(check_prefix("", &acme).is_some());
    assert!(check_prefix("clients/acme/../", &acme).is_some());

    // ClientState parse/display round-trip.
    for st in [
        ClientState::Onboarding,
        ClientState::Active,
        ClientState::Suspended,
        ClientState::Offboarding,
        ClientState::Purging,
        ClientState::Purged,
    ] {
        let parsed: ClientState = st.as_str().parse().unwrap();
        assert_eq!(parsed, st);
        assert_eq!(st.to_string(), st.as_str());
    }
    assert!("PENDING".parse::<ClientState>().is_err());

    // Lifecycle definitions: 1 subscription + 14 event types.
    let defs = lifecycle_definitions("orders", "/fc/");
    assert_eq!(defs.subscription.code, "client-lifecycle");
    assert_eq!(defs.subscription.target, "/fc/dispatch/client-lifecycle");
    assert_eq!(defs.subscription.event_types, vec![ANNOUNCEMENT_TYPE]);
    assert_eq!(defs.event_types.len(), 14);
    assert!(
        defs.event_types
            .iter()
            .any(|e| e.code == "orders:lifecycle:client:onboarded")
    );
    assert!(
        defs.event_types
            .iter()
            .any(|e| e.code == "orders:lifecycle:client:purged")
    );

    // Gate verdict spot-checks (open_to_held & operator).
    assert!(http_verdict(ClientState::Suspended, false, true).is_none());
    assert!(http_verdict(ClientState::Offboarding, false, true).is_none());
    assert!(http_verdict(ClientState::Suspended, true, false).is_none());
    assert_eq!(
        http_verdict(ClientState::Purging, false, true)
            .unwrap()
            .code,
        CODE_CLOSED
    );
    assert_eq!(
        http_verdict(ClientState::Purged, false, true).unwrap().code,
        CODE_CLOSED
    );
    assert_eq!(
        http_verdict(ClientState::Onboarding, false, true)
            .unwrap()
            .code,
        CODE_NOT_READY
    );
    let (adm, _) = dispatch_verdict(ClientState::Suspended, Duration::from_secs(600));
    assert_eq!(adm, Admission::Hold(Duration::from_secs(600)));
}

// =========================================================================
// 2. Startup validation tests
// =========================================================================

#[tokio::test]
async fn startup_refuses_invalid_prefixes_static_platform_conflict_and_settings() {
    let pg = seroni_test::postgres().await.unwrap();
    let test_db = pg.fresh_database().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join(".env"),
        format!("DATABASE_INSTANCES_MAIN_URL=\"{}\"\n", test_db.url),
    )
    .unwrap();

    let mem_obj = MemoryObjectStore::new()
        .create("exports", "test")
        .await
        .unwrap();
    let stores = ObjectStores::single("exports", mem_obj);

    // Case A: purge prefix missing trailing slash, hardcoded prefix, backup-retention > 30d,
    // min-wait = 0s in production.
    {
        let clock = Arc::new(ManualClock::starting_at(base_time()));
        let env_pairs = BTreeMap::from([
            ("APP_ENV", "production"),
            ("DATABASE_INSTANCES_MAIN_URL", test_db.url.as_str()), // no file is read in production
            ("LONGRUN_REPAIR_INTERVAL", "0s"),
            ("CLIENT_LIFECYCLE_BACKUP_RETENTION", "744h"), // 31d > 30d
            ("CLIENT_LIFECYCLE_MIN_WAIT", "0s"),
        ]);
        let mut app = AppBuilder::new(AppName::of(APP))
            .config_dir(dir.path())
            .clock(clock.clone())
            .environment(Environment::from_pairs(env_pairs));
        let db_decl = app.module(DatabaseModule::default());
        app.module(PartitionsMigrationModule);
        app.module(OutboxModule);
        let lr_decl = app.module(LongRunModule::new());
        let cl_decl = app.module(ClientLifecycleModule::new());
        let configured = app.configure().await.unwrap();
        let stores_c = stores.clone();
        let err = configured
            .build(async move |boot: &mut Boot| {
                let dbs = Databases::connect(boot, &db_decl).await?;
                dbs.migrate(boot).await?;
                let db = dbs.default_db().unwrap().clone();
                let parts = PartitionManager::new(
                    db.clone(),
                    vec![longrun_table(SignedDuration::from_hours(90 * 24))],
                    clock.clone(),
                )
                .map_err(|e| StartupError::of(Some("partitions"), None, e.to_string()))?;
                let runs = lr_decl
                    .builder()
                    .db(db.clone())
                    .partitions(&parts)
                    .build(boot)?;
                let _ = cl_decl
                    .builder()
                    .db(db)
                    .long_runs(runs)
                    .object_stores(stores_c)
                    .purge_prefix("exports", |c| format!("clients/{c}")) // missing '/'
                    .purge_prefix("exports", |_c| "static/prefix/".to_owned()) // missing client
                    .build(boot)
                    .await?;
                Ok(())
            })
            .await
            .unwrap_err();
        let msg = err.to_string();
        assert!(msg.contains("must end with '/'"), "got: {msg}");
        assert!(msg.contains("whole segment"), "got: {msg}");
        assert!(msg.contains("backup-retention"), "got: {msg}");
        assert!(msg.contains("min-wait"), "got: {msg}");
    }

    // Case B: static_clients refused alongside platform_enabled(true).
    {
        let clock = Arc::new(ManualClock::starting_at(base_time()));
        let env_pairs = BTreeMap::from([("APP_ENV", "test"), ("LONGRUN_REPAIR_INTERVAL", "0s")]);
        let mut app = AppBuilder::new(AppName::of(APP))
            .config_dir(dir.path())
            .clock(clock.clone())
            .environment(Environment::from_pairs(env_pairs));
        let db_decl = app.module(DatabaseModule::default());
        app.module(PartitionsMigrationModule);
        app.module(OutboxModule);
        let lr_decl = app.module(LongRunModule::new());
        let cl_decl = app.module(ClientLifecycleModule::new());
        let configured = app.configure().await.unwrap();
        let err = configured
            .build(async move |boot: &mut Boot| {
                let dbs = Databases::connect(boot, &db_decl).await?;
                let db = dbs.default_db().unwrap().clone();
                let parts = PartitionManager::new(
                    db.clone(),
                    vec![longrun_table(SignedDuration::from_hours(90 * 24))],
                    clock.clone(),
                )
                .map_err(|e| StartupError::of(Some("partitions"), None, e.to_string()))?;
                let runs = lr_decl
                    .builder()
                    .db(db.clone())
                    .partitions(&parts)
                    .build(boot)?;
                let _ = cl_decl
                    .builder()
                    .db(db)
                    .long_runs(runs)
                    .static_clients([cid("acme")])
                    .platform_enabled(true)
                    .build(boot)
                    .await?;
                Ok(())
            })
            .await
            .unwrap_err();
        assert!(
            err.to_string().contains("static_clients"),
            "expected static_clients refusal, got: {err}"
        );
    }

    // Case C: hook registration validation (on_export without export_store, duplicate & invalid hook names).
    let rig = start_rig(RigOptions {
        no_export_store: true,
        ..Default::default()
    })
    .await;
    assert!(
        rig.registry
            .on_export::<(), _>("orders", |_s| Box::pin(async { Ok(HookOutcome::done(0)) }))
            .is_err()
    );
    assert!(
        rig.registry
            .on_onboard::<(), _>("BAD NAME!", |_s| {
                Box::pin(async { Ok(HookOutcome::done(0)) })
            })
            .is_err()
    );
    rig.registry
        .on_onboard::<(), _>("seed", |_s| Box::pin(async { Ok(HookOutcome::done(0)) }))
        .unwrap();
    assert!(
        rig.registry
            .on_onboard::<(), _>("seed", |_s| Box::pin(async { Ok(HookOutcome::done(0)) }))
            .is_err()
    );
}

// =========================================================================
// 3. Hook ordering, active/only_active/each, Kept accounting & PURGE_INCOMPLETE retry
// =========================================================================

#[tokio::test]
async fn hooks_order_active_iteration_kept_accounting_and_purge_incomplete_retry() {
    let mut rig = start_rig(RigOptions {
        extra_env: vec![("CLIENT_LIFECYCLE_TRANSITION_ATTEMPTS", "1")],
        ..Default::default()
    })
    .await;
    let order: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let fail_purge_once = Arc::new(AtomicBool::new(true));

    // Register 2 hooks at every point to verify registration order vs reverse purge order.
    for tag in ["a", "b"] {
        let log = Arc::clone(&order);
        let name = format!("onb-{tag}");
        let label = format!("onboard:{tag}");
        rig.registry
            .on_onboard::<(), _>(&name, move |_s| {
                let log = Arc::clone(&log);
                let label = label.clone();
                Box::pin(async move {
                    log.lock().unwrap().push(label);
                    Ok(HookOutcome::done(1))
                })
            })
            .unwrap();

        let log = Arc::clone(&order);
        let name = format!("sus-{tag}");
        let label = format!("suspend:{tag}");
        rig.registry
            .on_suspend::<(), _>(&name, move |_s| {
                let log = Arc::clone(&log);
                let label = label.clone();
                Box::pin(async move {
                    log.lock().unwrap().push(label);
                    Ok(HookOutcome::done(1))
                })
            })
            .unwrap();

        let log = Arc::clone(&order);
        let name = format!("res-{tag}");
        let label = format!("resume:{tag}");
        rig.registry
            .on_resume::<(), _>(&name, move |_s| {
                let log = Arc::clone(&log);
                let label = label.clone();
                Box::pin(async move {
                    log.lock().unwrap().push(label);
                    Ok(HookOutcome::done(1))
                })
            })
            .unwrap();

        let log = Arc::clone(&order);
        let name = format!("exp-{tag}");
        let label = format!("export:{tag}");
        rig.registry
            .on_export::<(), _>(&name, move |s| {
                let log = Arc::clone(&log);
                let label = label.clone();
                Box::pin(async move {
                    log.lock().unwrap().push(label);
                    s.write("data.json", "application/json", br#"{"ok":true}"#)
                        .await?;
                    Ok(HookOutcome::done(1))
                })
            })
            .unwrap();

        let log = Arc::clone(&order);
        let name = format!("bef-{tag}");
        let label = format!("before_erase:{tag}");
        rig.registry
            .before_erase::<(), _>(&name, move |_s| {
                let log = Arc::clone(&log);
                let label = label.clone();
                Box::pin(async move {
                    log.lock().unwrap().push(label);
                    Ok(HookOutcome::done(1))
                })
            })
            .unwrap();
    }

    // Two purge hooks: "first" then "second" -> MUST run "second" BEFORE "first"!
    // "first" returns unaccounted remainder on first run, then properly accounts for Kept rows on retry.
    let log_p1 = Arc::clone(&order);
    let fail_flag = Arc::clone(&fail_purge_once);
    let until = parse_instant("2033-01-01T00:00:00Z").unwrap();
    rig.registry
        .on_purge::<(), _>("first", move |_s| {
            let log = Arc::clone(&log_p1);
            let fail = Arc::clone(&fail_flag);
            Box::pin(async move {
                log.lock().unwrap().push("purge:first".to_owned());
                if fail.swap(false, Ordering::SeqCst) {
                    // Unaccounted remainder: remaining=3, kept=1 => MUST fail with PURGE_INCOMPLETE!
                    Ok(HookOutcome::done(5)
                        .remaining(3)
                        .with_kept(Kept::new(1, "tax law", until)))
                } else {
                    // Properly accounted: remaining=2, kept=2 => succeeds and records Kept!
                    Ok(HookOutcome::done(5).remaining(2).with_kept(Kept::new(
                        2,
                        "statutory-tax-7y",
                        until,
                    )))
                }
            })
        })
        .unwrap();

    let log_p2 = Arc::clone(&order);
    rig.registry
        .on_purge::<(), _>("second", move |_s| {
            let log = Arc::clone(&log_p2);
            Box::pin(async move {
                log.lock().unwrap().push("purge:second".to_owned());
                Ok(HookOutcome::done(10))
            })
        })
        .unwrap();

    // Entitle two clients: acme and beta.
    rig.platform.serve(&cid("acme"));
    rig.platform.serve(&cid("beta"));
    rig.platform.run().await.unwrap();

    // Both active -> check active(), only_active(), each().
    let mut active = rig.registry.active().await.unwrap();
    active.sort_by(|a, b| a.as_str().cmp(b.as_str()));
    assert_eq!(active, vec![cid("acme"), cid("beta")]);
    let filtered = rig
        .registry
        .only_active(&[cid("beta"), cid("unknown"), cid("acme")])
        .await
        .unwrap();
    assert_eq!(filtered, vec![cid("beta"), cid("acme")]);

    let visited = Arc::new(Mutex::new(Vec::<String>::new()));
    let visited_ref = Arc::clone(&visited);
    let base_cx = Context::new(ClientId::platform());
    let cancel = CancellationToken::new();
    each(&rig.registry, &base_cx, &cancel, move |cx: Context| {
        let v = Arc::clone(&visited_ref);
        Box::pin(async move {
            v.lock().unwrap().push(cx.client().as_str().to_owned());
            Ok::<_, IoError>(())
        })
    })
    .await
    .unwrap();
    let mut visited_sorted = visited.lock().unwrap().clone();
    visited_sorted.sort();
    assert_eq!(visited_sorted, vec!["acme", "beta"]);

    // Suspend acme -> excluded from active(), only_active(), each().
    rig.platform.suspend(&cid("acme"));
    rig.platform.run().await.unwrap();
    assert_eq!(rig.registry.active().await.unwrap(), vec![cid("beta")]);

    // Resume acme.
    rig.platform.serve(&cid("acme"));
    rig.platform.run().await.unwrap();
    let mut active2 = rig.registry.active().await.unwrap();
    active2.sort_by(|a, b| a.as_str().cmp(b.as_str()));
    assert_eq!(active2, vec![cid("acme"), cid("beta")]);

    // Offboard acme with 60-day deadline.
    let deadline = base_time() + SignedDuration::from_hours(60 * 24);
    rig.platform.offboard(&cid("acme"), deadline);
    rig.platform.run().await.unwrap();
    assert_eq!(rig.registry.active().await.unwrap(), vec![cid("beta")]);

    // Advance 58 days to hit purge_at (deadline - 48h).
    // First purge attempt fails with PURGE_INCOMPLETE because remaining(3) > kept(1).
    rig.advance_days(58).await;
    rig.platform.run().await.unwrap();

    // Reconcile records the failed transition run on fw_clients.
    let _ = rig.registry.reconcile().await.unwrap();
    let row = rig.registry.state(&cid("acme")).await.unwrap().unwrap();
    assert_eq!(row.state, ClientState::Purging);
    assert_eq!(row.failure_code.as_deref(), Some("PURGE_INCOMPLETE"));
    assert_eq!(row.failures, 1);
    assert!(rig.platform.reports().is_empty());

    // Operator retries the failed transition -> second attempt succeeds with Kept { count: 2 }.
    rig.registry
        .retry_transition(&op_ctx(), &cid("acme"))
        .await
        .unwrap();
    rig.platform.run().await.unwrap();

    let row = rig.registry.state(&cid("acme")).await.unwrap().unwrap();
    assert_eq!(row.state, ClientState::Purged);
    assert!(row.failure_code.is_none());

    // Verify Kept accounting persisted in fw_client_purges and purge report sent to platform.
    let proofs = rig.registry.proofs(&cid("acme")).await.unwrap();
    assert_eq!(proofs.len(), 1);
    let first_hook = proofs[0]
        .hooks
        .iter()
        .find(|h| h.name == "first")
        .expect("hook entry for 'first'");
    assert_eq!(first_hook.kept, 2);
    assert_eq!(first_hook.basis, "statutory-tax-7y");
    assert_eq!(first_hook.until, Some(until));
    assert_eq!(rig.platform.reports().len(), 1);

    // Verify exact hook execution order.
    let seq = order.lock().unwrap().clone();
    let idx = |s: &str| seq.iter().position(|x| x == s).unwrap();
    assert!(idx("onboard:a") < idx("onboard:b"));
    assert!(idx("suspend:a") < idx("suspend:b"));
    assert!(idx("resume:a") < idx("resume:b"));
    assert!(idx("export:a") < idx("export:b"));
    assert!(idx("before_erase:a") < idx("before_erase:b"));
    let first_bef = seq.iter().position(|x| x == "before_erase:b").unwrap();
    let first_p2 = seq.iter().position(|x| x == "purge:second").unwrap();
    let first_p1 = seq.iter().position(|x| x == "purge:first").unwrap();
    let last_bef = seq.iter().rposition(|x| x == "before_erase:b").unwrap();
    let last_p2 = seq.iter().rposition(|x| x == "purge:second").unwrap();
    let last_p1 = seq.iter().rposition(|x| x == "purge:first").unwrap();
    assert!(
        first_bef < first_p2 && last_bef < last_p2,
        "before_erase must run before on_purge: {seq:?}"
    );
    assert!(
        first_p2 < first_p1 && last_p2 < last_p1,
        "on_purge must run in reverse registration order: {seq:?}"
    );
}

// =========================================================================
// 4. seroni-protect key destruction BEFORE on_purge + object-store cleanup & c1 vs c10 isolation
// =========================================================================

#[tokio::test]
async fn purge_destroys_key_before_hooks_and_isolates_c1_from_c10() {
    let mut rig = start_rig(RigOptions {
        purge_prefixes: vec![(
            "exports".to_owned(),
            Arc::new(|c: &ClientId| format!("docs/{}/", c.as_str())),
        )],
        ..Default::default()
    })
    .await;

    rig.platform.serve(&cid("c1"));
    rig.platform.serve(&cid("c10"));
    rig.platform.run().await.unwrap();

    // Seal PII for both c1 and c10.
    let field = rig.field.clone();
    let c1_cx = client_ctx("c1");
    let c10_cx = client_ctx("c10");
    let c1_ct = rig
        .protector
        .seal(&c1_cx, &field, &ProtectedValue::new("c1-secret-name"))
        .await
        .unwrap();
    let c10_ct = rig
        .protector
        .seal(&c10_cx, &field, &ProtectedValue::new("c10-secret-name"))
        .await
        .unwrap();

    // Seed app rows + custom prefix objects + orphaned long-run result objects for c1 and c10.
    for c in ["c1", "c10"] {
        sqlx::query("INSERT INTO app_items (id, client, body) VALUES ($1, $2, 'row')")
            .bind(format!("item-{c}"))
            .bind(c)
            .execute(rig.db.pool())
            .await
            .unwrap();
    }
    let store = rig.stores.get("exports").unwrap();
    store
        .put_object("docs/c1/invoice.pdf", b"c1-pdf", "application/pdf")
        .await
        .unwrap();
    store
        .put_object("docs/c10/invoice.pdf", b"c10-pdf", "application/pdf")
        .await
        .unwrap();
    // Orphaned objects directly under `seroni_longrun::object_prefix(client)` (`long-runs/{client}/`).
    let c1_lr_key = format!("{}orphan-run/result.json", longrun_obj_prefix(&cid("c1")));
    let c10_lr_key = format!("{}orphan-run/result.json", longrun_obj_prefix(&cid("c10")));
    store
        .put_object(&c1_lr_key, b"{}", "application/json")
        .await
        .unwrap();
    store
        .put_object(&c10_lr_key, b"{}", "application/json")
        .await
        .unwrap();

    // Verify before_erase can open plaintext, whereas on_purge sees OpenOutcome::Erased!
    let before_opened = Arc::new(AtomicBool::new(false));
    let purge_saw_erased = Arc::new(AtomicBool::new(false));

    let prot_bef = rig.protector.clone();
    let field_bef = field.clone();
    let ct_bef = c1_ct.clone();
    let bef_flag = Arc::clone(&before_opened);
    rig.registry
        .before_erase::<(), _>("read-plaintext", move |s| {
            let prot = prot_bef.clone();
            let f = field_bef.clone();
            let ct = ct_bef.clone();
            let flag = Arc::clone(&bef_flag);
            Box::pin(async move {
                let out = prot.open(&s.cx, &f, &ct).await?;
                match out {
                    OpenOutcome::Plain(val) => assert_eq!(val.reveal(), "c1-secret-name"),
                    OpenOutcome::Erased(_) => panic!("expected Plain in before_erase"),
                }
                flag.store(true, Ordering::SeqCst);
                Ok(HookOutcome::done(1))
            })
        })
        .unwrap();

    let prot_purge = rig.protector.clone();
    let field_purge = field.clone();
    let ct_purge = c1_ct.clone();
    let erased_flag = Arc::clone(&purge_saw_erased);
    let db_purge = rig.db.clone();
    rig.registry
        .on_purge::<(), _>("delete-items", move |s| {
            let prot = prot_purge.clone();
            let f = field_purge.clone();
            let ct = ct_purge.clone();
            let flag = Arc::clone(&erased_flag);
            let db = db_purge.clone();
            Box::pin(async move {
                let out = prot.open(&s.cx, &f, &ct).await?;
                assert!(
                    matches!(out, OpenOutcome::Erased(_)),
                    "Protector::destroy MUST run before on_purge"
                );
                flag.store(true, Ordering::SeqCst);
                let res = sqlx::query("DELETE FROM app_items WHERE client = $1")
                    .bind(s.client.code.as_str())
                    .execute(db.pool())
                    .await?;
                Ok(HookOutcome::done(
                    i64::try_from(res.rows_affected()).unwrap_or(0),
                ))
            })
        })
        .unwrap();

    // Offboard & purge c1 (no export hooks -> export not required).
    let deadline = base_time() + SignedDuration::from_hours(60 * 24);
    rig.platform.offboard(&cid("c1"), deadline);
    rig.platform.run().await.unwrap();
    rig.advance_days(58).await;
    rig.platform.run().await.unwrap();

    assert!(before_opened.load(Ordering::SeqCst));
    assert!(purge_saw_erased.load(Ordering::SeqCst));

    // Check key_destroyed_at and no_copy_after >= key_destroyed_at + 30d.
    let row = rig.registry.state(&cid("c1")).await.unwrap().unwrap();
    assert_eq!(row.state, ClientState::Purged);
    let destroyed_at = row.key_destroyed_at.expect("key_destroyed_at recorded");
    let proofs = rig.registry.proofs(&cid("c1")).await.unwrap();
    assert_eq!(proofs.len(), 1);
    assert_eq!(proofs[0].key_destroyed_at, Some(destroyed_at));
    assert!(
        proofs[0].no_copy_after.as_second() >= destroyed_at.as_second() + 30 * 86_400,
        "no_copy_after must be at least key_destroyed_at + 30d"
    );

    // c1 objects and rows are gone.
    assert!(
        store
            .get_object("docs/c1/invoice.pdf")
            .await
            .unwrap()
            .is_none()
    );
    assert!(store.get_object(&c1_lr_key).await.unwrap().is_none());
    let c1_rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM app_items WHERE client = 'c1'")
        .fetch_one(rig.db.pool())
        .await
        .unwrap();
    assert_eq!(c1_rows, 0);

    // c10 is COMPLETELY untouched!
    assert_eq!(
        rig.registry
            .state(&cid("c10"))
            .await
            .unwrap()
            .unwrap()
            .state,
        ClientState::Active
    );
    assert!(
        store
            .get_object("docs/c10/invoice.pdf")
            .await
            .unwrap()
            .is_some()
    );
    assert!(store.get_object(&c10_lr_key).await.unwrap().is_some());
    let c10_rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM app_items WHERE client = 'c10'")
        .fetch_one(rig.db.pool())
        .await
        .unwrap();
    assert_eq!(c10_rows, 1);
    match rig.protector.open(&c10_cx, &field, &c10_ct).await.unwrap() {
        OpenOutcome::Plain(val) => assert_eq!(val.reveal(), "c10-secret-name"),
        OpenOutcome::Erased(_) => panic!("c10 key must NOT be erased!"),
    }
}

// =========================================================================
// 5. HTTP Gate (seroni-auth gate_clients + open_to_held_clients + _platform + admin + export download)
// =========================================================================

async fn create_session_cookie(
    store: &MemorySessionStore,
    now: Timestamp,
    principal: Principal,
) -> String {
    let exp = now + SignedDuration::from_hours(1);
    let rec = json!({
        "v": 1,
        "principal": {
            "id": principal.id, "kind": principal.kind,
            "name": principal.name, "email": principal.email,
        },
        "tier": principal.tier,
        "homeClient": principal.home_client,
        "clients": principal.clients,
        "applications": principal.applications,
        "roles": principal.roles,
        "authTime": now.to_string(),
        "createdAt": now.to_string(),
        "lastSeenAt": now.to_string(),
        "absoluteExpiresAt": exp.to_string(),
    });
    let handle = store
        .create(RecordKind::Session, serde_json::to_vec(&rec).unwrap(), exp)
        .await
        .unwrap();
    format!("{SESSION_COOKIE_NAME}={handle}")
}

#[tokio::test]
async fn http_gate_auth_open_to_held_export_download_and_admin_routes() {
    let mut rig = start_rig(RigOptions {
        export_permission: true,
        ..Default::default()
    })
    .await;

    rig.registry
        .on_export::<(), _>("orders", |s| {
            Box::pin(async move {
                s.write("orders.json", "application/json", br#"[{"id":"ord_1"}]"#)
                    .await?;
                Ok(HookOutcome::done(1))
            })
        })
        .unwrap();

    // Wire real AuthService with gate_clients(Some(registry.gate())).
    let store = Arc::new(MemorySessionStore::new(
        Arc::clone(&rig.clock) as Arc<dyn Clock>
    ));
    let jwks = Arc::new(
        PlatformJwks::new(
            "https://platform.example.test",
            Duration::from_secs(2),
            Arc::clone(&rig.clock) as Arc<dyn Clock>,
            false,
        )
        .unwrap(),
    );
    let mut auth_cfg = AuthConfig::new("app-client", "https://orders.example.test");
    auth_cfg.permission_mapper = Arc::new(|p: &Principal| p.roles.clone());
    let auth = Arc::new(AuthService::new(
        auth_cfg,
        jwks,
        Arc::clone(&store) as Arc<dyn SessionStore>,
        Arc::clone(&rig.clock) as Arc<dyn Clock>,
    ));
    auth.gate_clients(Some(rig.registry.gate()));

    let mut router = Router::new();
    auth.install_resolvers(&mut router);

    // Ordinary business route (NOT open_to_held_clients).
    router.route(
        Method::GET,
        "/api/orders",
        Arc::new(|_req| Box::pin(async { json_response(StatusCode::OK, &json!({"ok": true})) })),
        RouteOptions::new().require_context(),
    );

    // Mount export routes (open_to_held_clients: true) and admin section.
    rig.registry.mount(&mut router);
    let admin = AdminRegistry::new(
        AdminRuntime {
            application: app_code(),
            framework: None,
            environment: "test".to_owned(),
            started_at: rig.clock.now(),
            health: Arc::new(Health::new(Duration::from_secs(5), vec![], vec![])),
        },
        false,
    );
    rig.registry.register_admin_section(&admin);
    admin.mount(&mut router).unwrap();
    rig.registry.mount_admin_files(&mut router, &app_code());

    let dispatcher = router.build(DispatcherConfig::default()).unwrap();
    let client = TestClient::new(dispatcher);

    // Entitle acme and create cookies for acme user, unknown user, and ANCHOR operator.
    let acme_pid = rig.platform.serve(&cid("acme"));
    rig.platform.run().await.unwrap();

    let acme_cookie = create_session_cookie(
        &store,
        rig.clock.now(),
        Principal {
            id: "prn_ACMEUSER".into(),
            kind: PrincipalKind::User,
            name: "Acme User".into(),
            email: "u@acme.test".into(),
            tier: "CLIENT".into(),
            home_client: acme_pid.clone(),
            clients: vec![format!("{acme_pid}:acme")],
            applications: vec!["*".into()],
            roles: vec!["orders:client:export".into()],
            scopes: vec![],
        },
    )
    .await;

    let ghost_cookie = create_session_cookie(
        &store,
        rig.clock.now(),
        Principal {
            id: "prn_GHOST".into(),
            kind: PrincipalKind::User,
            name: "Ghost".into(),
            email: "g@ghost.test".into(),
            tier: "CLIENT".into(),
            home_client: "clt_GHOST".into(),
            clients: vec!["clt_GHOST:ghost".into()],
            applications: vec!["*".into()],
            roles: vec![],
            scopes: vec![],
        },
    )
    .await;

    let operator_cookie = create_session_cookie(
        &store,
        rig.clock.now(),
        Principal {
            id: "prn_OP01".into(),
            kind: PrincipalKind::User,
            name: "Op".into(),
            email: "op@platform.test".into(),
            tier: TIER_ANCHOR.into(),
            home_client: String::new(),
            clients: vec!["*".into()],
            applications: vec!["*".into()],
            roles: vec![
                "orders:admin:clients:view".into(),
                "orders:admin:clients:manage".into(),
            ],
            scopes: vec![],
        },
    )
    .await;

    let send_with_cookie = |method: Method, path: &str, cookie: &str, body: Option<Value>| {
        let mut req = Request::new(method, path);
        req.headers
            .insert("cookie", HeaderValue::from_str(cookie).unwrap());
        req.headers.insert(
            "origin",
            HeaderValue::from_static("https://orders.example.test"),
        );
        if let Some(v) = body {
            req.headers
                .insert("content-type", HeaderValue::from_static("application/json"));
            req.body = Bytes::from(serde_json::to_vec(&v).unwrap());
        }
        client.send(req)
    };

    // 1. ACTIVE client -> /api/orders 200.
    let resp = send_with_cookie(Method::GET, "/api/orders", &acme_cookie, None).await;
    assert_eq!(resp.status, StatusCode::OK);

    // 2. Unknown client not on platform -> 403 CLIENT_NOT_SERVED.
    let resp = send_with_cookie(Method::GET, "/api/orders", &ghost_cookie, None).await;
    assert_eq!(resp.status, StatusCode::FORBIDDEN);
    assert_eq!(resp.json::<Value>().unwrap()["error"], CODE_NOT_SERVED);

    // 3. Unknown client that IS entitled on platform -> recheck discovers it -> 503 CLIENT_NOT_READY.
    let _ghost_pid = rig.platform.serve(&cid("ghost"));
    rig.platform.drop_announcements();
    rig.clock.advance(SignedDuration::from_secs(15));
    let resp = send_with_cookie(Method::GET, "/api/orders", &ghost_cookie, None).await;
    assert_eq!(resp.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(resp.json::<Value>().unwrap()["error"], CODE_NOT_READY);
    assert!(resp.headers.get("retry-after").is_some());

    // 4. Suspend acme -> /api/orders returns 403 CLIENT_SUSPENDED,
    //    while POST/GET /api/client-export & file download (open_to_held_clients) SUCCEED!
    rig.platform.suspend(&cid("acme"));
    rig.platform.run().await.unwrap();

    let resp = send_with_cookie(Method::GET, "/api/orders", &acme_cookie, None).await;
    assert_eq!(resp.status, StatusCode::FORBIDDEN);
    assert_eq!(resp.json::<Value>().unwrap()["error"], CODE_SUSPENDED);

    let resp = send_with_cookie(Method::POST, "/api/client-export", &acme_cookie, None).await;
    assert_eq!(resp.status, StatusCode::ACCEPTED);
    rig.platform.run().await.unwrap();

    let resp = send_with_cookie(Method::GET, "/api/client-export", &acme_cookie, None).await;
    assert_eq!(resp.status, StatusCode::OK);
    let ev: ExportView = serde_json::from_slice(&resp.body).unwrap();
    assert_eq!(ev.run.state, RunState::Succeeded);
    assert_eq!(ev.files.len(), 1);
    assert_eq!(ev.files[0].hook, "orders");
    assert_eq!(ev.files[0].name, "orders.json");

    // Download exported file via client route (memory store streams bytes with no-store).
    let resp = send_with_cookie(
        Method::GET,
        "/api/client-export/files/orders/orders.json",
        &acme_cookie,
        None,
    )
    .await;
    assert_eq!(resp.status, StatusCode::OK);
    assert_eq!(resp.body.as_ref(), br#"[{"id":"ord_1"}]"#);
    assert_eq!(
        resp.headers.get("cache-control").unwrap(),
        "private, no-store"
    );

    // 5. ANCHOR operator bypasses client gate & accesses admin routes (/api/admin/clients).
    let resp = send_with_cookie(Method::GET, "/api/admin/clients", &operator_cookie, None).await;
    assert_eq!(resp.status, StatusCode::OK);
    let list: ClientList = serde_json::from_slice(&resp.body).unwrap();
    assert!(list.items.iter().any(|c| c.client == "acme"));

    let resp = send_with_cookie(
        Method::GET,
        "/api/admin/clients/acme",
        &operator_cookie,
        None,
    )
    .await;
    assert_eq!(resp.status, StatusCode::OK);
    let detail: ClientDetail = serde_json::from_slice(&resp.body).unwrap();
    assert_eq!(detail.client.state, ClientState::Suspended);
    assert!(detail.client.latest_export_run_id.is_some());

    // What the state does not allow is a conflict, as in every other API.
    let resp = send_with_cookie(
        Method::POST,
        "/api/admin/clients/acme/confirm-date",
        &operator_cookie,
        Some(json!({ "confirm": "acme" })),
    )
    .await;
    assert_eq!(resp.status, StatusCode::CONFLICT);

    // Admin file download works too.
    let resp = send_with_cookie(
        Method::GET,
        "/api/admin/clients/acme/export/files/orders/orders.json",
        &operator_cookie,
        None,
    )
    .await;
    assert_eq!(resp.status, StatusCode::OK);
    assert_eq!(resp.body.as_ref(), br#"[{"id":"ord_1"}]"#);

    // 6. Offboard acme with too-near date (3 days < 7d min_wait) -> DATE_TOO_NEAR -> admin confirm-date.
    let near = rig.clock.now() + SignedDuration::from_hours(3 * 24);
    rig.platform.offboard(&cid("acme"), near);
    rig.platform.run().await.unwrap();
    let row = rig.registry.state(&cid("acme")).await.unwrap().unwrap();
    assert_eq!(row.failure_code.as_deref(), Some(FAILURE_DATE_TOO_NEAR));

    let resp = send_with_cookie(
        Method::POST,
        "/api/admin/clients/acme/confirm-date",
        &operator_cookie,
        Some(json!({ "confirm": "beta" })),
    )
    .await;
    assert_eq!(resp.status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(String::from_utf8_lossy(&resp.body).contains("CONFIRMATION_MISMATCH"));
    let row = rig.registry.state(&cid("acme")).await.unwrap().unwrap();
    assert!(row.date_confirmed_by.is_none());

    let resp = send_with_cookie(
        Method::POST,
        "/api/admin/clients/acme/confirm-date",
        &operator_cookie,
        Some(json!({ "confirm": "acme" })),
    )
    .await;
    assert_eq!(resp.status, StatusCode::OK);
    let row = rig.registry.state(&cid("acme")).await.unwrap().unwrap();
    assert!(row.date_confirmed_by.is_some());
    assert!(row.failure_code.is_none());

    // 7. Complete offboarding & purge -> PURGED rejects BOTH /api/orders AND /api/client-export!
    rig.platform.run().await.unwrap();
    rig.advance_days(4).await;
    rig.platform.run().await.unwrap();
    assert_eq!(
        rig.registry
            .state(&cid("acme"))
            .await
            .unwrap()
            .unwrap()
            .state,
        ClientState::Purged
    );

    let acme_cookie_2 = create_session_cookie(
        &store,
        rig.clock.now(),
        Principal {
            id: "prn_ACMEUSER".into(),
            kind: PrincipalKind::User,
            name: "Acme User".into(),
            email: "u@acme.test".into(),
            tier: "CLIENT".into(),
            home_client: acme_pid.clone(),
            clients: vec![format!("{acme_pid}:acme")],
            applications: vec!["*".into()],
            roles: vec!["orders:client:export".into()],
            scopes: vec![],
        },
    )
    .await;
    let resp = send_with_cookie(Method::GET, "/api/orders", &acme_cookie_2, None).await;
    assert_eq!(resp.status, StatusCode::FORBIDDEN);
    assert_eq!(resp.json::<Value>().unwrap()["error"], CODE_CLOSED);

    let resp = send_with_cookie(Method::POST, "/api/client-export", &acme_cookie_2, None).await;
    assert_eq!(resp.status, StatusCode::FORBIDDEN);
    assert_eq!(resp.json::<Value>().unwrap()["error"], CODE_CLOSED);

    // 8. Admin purge-without-export confirmation mismatch -> 422 CONFIRMATION_MISMATCH.
    let op_cookie_2 = create_session_cookie(
        &store,
        rig.clock.now(),
        Principal {
            id: "prn_OP01".into(),
            kind: PrincipalKind::User,
            name: "Op".into(),
            email: "op@platform.test".into(),
            tier: TIER_ANCHOR.into(),
            home_client: String::new(),
            clients: vec!["*".into()],
            applications: vec!["*".into()],
            roles: vec![
                "orders:admin:clients:view".into(),
                "orders:admin:clients:manage".into(),
            ],
            scopes: vec![],
        },
    )
    .await;
    let resp = send_with_cookie(
        Method::POST,
        "/api/admin/clients/acme/purge-without-export",
        &op_cookie_2,
        Some(json!({"confirm": "wrong-code"})),
    )
    .await;
    assert_eq!(resp.status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(
        resp.json::<Value>().unwrap()["error"],
        "CONFIRMATION_MISMATCH"
    );
}

// =========================================================================
// 6. Platform receiver (serve_client_lifecycle) & dispatch gating
// =========================================================================

#[tokio::test]
async fn platform_receiver_and_dispatch_gating() {
    let mut rig = start_rig(RigOptions::default()).await;

    let recv_cfg = ReceiverConfig {
        prefix: "/fc".to_owned(),
        subscription_target_base_url: Some("https://orders.example.test".to_owned()),
        application: app_code(),
        gate: SignatureGate::new(
            Some(Secret::new(WEBHOOK_SECRET.to_owned())),
            None,
            true,
            Arc::clone(&rig.clock) as Arc<dyn Clock>,
        ),
        principal: Arc::new(|| Box::pin(async { Ok(PrincipalId::new("prn_0SVC01").unwrap()) })),
        dispatch_timeout: Duration::from_secs(5),
        job_default_timeout: Duration::from_secs(5),
        job_lock_lease: Duration::from_secs(10),
        completion_retry_delay: Duration::from_millis(5),
        lock: None,
        completion_reporter: None,
    };
    let receivers = Arc::new(Receivers::new(recv_cfg));

    // Mount client-lifecycle named endpoint!
    let defs =
        serve_client_lifecycle(&receivers, APP, rig.platform.source(), &rig.registry).unwrap();
    assert_eq!(defs.subscription.target, "/fc/dispatch/client-lifecycle");

    // Mount an application dispatch handler gated by the client registry.
    let handled = Arc::new(AtomicUsize::new(0));
    let handled_ref = Arc::clone(&handled);
    on_dispatch_gated(
        &receivers,
        &rig.registry,
        "orders:item:created",
        Arc::new(move |_cx, _d| {
            let c = Arc::clone(&handled_ref);
            Box::pin(async move {
                c.fetch_add(1, Ordering::SeqCst);
                Ok(DispatchResult::Ack)
            })
        }),
    )
    .unwrap();

    let mut router = Router::new();
    receivers.mount(&mut router);
    let dispatcher = router.build(DispatcherConfig::default()).unwrap();
    let client = TestClient::new(dispatcher);

    // Check exemption helper.
    assert!(
        rig.registry
            .is_exempt_delivery(ENDPOINT_NAME, ANNOUNCEMENT_TYPE)
    );
    assert!(rig.registry.is_exempt_delivery(
        seroni_longrun::ENDPOINT_NAME,
        "orders:long-run:client-lifecycle"
    ));
    assert!(rig.registry.is_exempt_delivery(
        seroni_longrun::ENDPOINT_NAME,
        "orders:long-run:client-export"
    ));
    assert!(
        !rig.registry
            .is_exempt_delivery(seroni_longrun::ENDPOINT_NAME, "orders:long-run:bulk-import")
    );
    assert!(!rig.registry.is_exempt_delivery("", "orders:item:created"));

    // 1. Invalid announcement (missing clt_ prefix) -> 422 REJECTED.
    let bad_ann = TestDelivery {
        job_id: "dj_bad_1".to_owned(),
        event_type: ANNOUNCEMENT_TYPE.to_owned(),
        client_header: None,
        body: json!({"clientId": "not-a-client"}).to_string(),
    };
    let resp = deliver_to(
        &client,
        WEBHOOK_SECRET,
        rig.clock.now(),
        ENDPOINT_NAME,
        &bad_ann,
    )
    .await
    .unwrap();
    assert_eq!(resp.status, StatusCode::UNPROCESSABLE_ENTITY);

    // 2. Valid signed platform:lifecycle:client:changed delivery -> discovers & onboards acme!
    let pid = rig.platform.serve(&cid("acme"));
    rig.platform.drop_announcements();
    let ann = TestDelivery {
        job_id: "dj_ann_1".to_owned(),
        event_type: ANNOUNCEMENT_TYPE.to_owned(),
        client_header: None,
        body: json!({"clientId": pid}).to_string(),
    };
    let resp = deliver_to(
        &client,
        WEBHOOK_SECRET,
        rig.clock.now(),
        ENDPOINT_NAME,
        &ann,
    )
    .await
    .unwrap();
    assert_eq!(resp.status, StatusCode::OK);
    assert_eq!(resp.json::<Value>().unwrap()["ack"], true);

    // Drain onboarding run.
    rig.platform.run().await.unwrap();
    assert_eq!(
        rig.registry
            .state(&cid("acme"))
            .await
            .unwrap()
            .unwrap()
            .state,
        ClientState::Active
    );

    // 3. Gated app delivery for ACTIVE client -> Ack and handler called!
    let d_active = TestDelivery {
        job_id: "dj_app_1".to_owned(),
        event_type: "orders:item:created".to_owned(),
        client_header: Some(format!("{pid}:acme")),
        body: json!({"item": 1}).to_string(),
    };
    let resp = deliver(&client, WEBHOOK_SECRET, rig.clock.now(), &d_active)
        .await
        .unwrap();
    assert_eq!(resp.status, StatusCode::OK);
    assert_eq!(resp.json::<Value>().unwrap()["ack"], true);
    assert_eq!(handled.load(Ordering::SeqCst), 1);

    // 4. Gated app delivery for SUSPENDED client -> Deferred (ack: false, delaySeconds > 0), handler NOT called!
    rig.platform.suspend(&cid("acme"));
    rig.platform.run().await.unwrap();
    let d_sus = TestDelivery {
        job_id: "dj_app_2".to_owned(),
        event_type: "orders:item:created".to_owned(),
        client_header: Some(format!("{pid}:acme")),
        body: json!({"item": 2}).to_string(),
    };
    let resp = deliver(&client, WEBHOOK_SECRET, rig.clock.now(), &d_sus)
        .await
        .unwrap();
    assert_eq!(resp.status, StatusCode::OK);
    let body: Value = resp.json().unwrap();
    assert_eq!(body["ack"], false);
    assert!(body["delaySeconds"].as_u64().unwrap() > 0);
    assert_eq!(handled.load(Ordering::SeqCst), 1);

    // 5. Gated app delivery for _platform (no client header) -> admitted!
    let d_plat = TestDelivery {
        job_id: "dj_app_3".to_owned(),
        event_type: "orders:item:created".to_owned(),
        client_header: None,
        body: json!({"item": 3}).to_string(),
    };
    let resp = deliver(&client, WEBHOOK_SECRET, rig.clock.now(), &d_plat)
        .await
        .unwrap();
    assert_eq!(resp.status, StatusCode::OK);
    assert_eq!(resp.json::<Value>().unwrap()["ack"], true);
    assert_eq!(handled.load(Ordering::SeqCst), 2);
}

// =========================================================================
// 7. Offboarding edge cases: EXPORT_NOT_DONE + purge_without_export, cancel,
//    reconcile repair, re-entitlement after PURGED, adopt_existing
// =========================================================================

#[tokio::test]
async fn offboarding_export_not_done_cancel_reconcile_and_re_entitle() {
    let mut rig = start_rig(RigOptions::default()).await;

    let fail_export = Arc::new(AtomicBool::new(true));
    let fail_flag = Arc::clone(&fail_export);
    rig.registry
        .on_export::<(), _>("orders", move |s| {
            let flag = Arc::clone(&fail_flag);
            Box::pin(async move {
                if flag.load(Ordering::SeqCst) {
                    return Ok(HookOutcome::fail(
                        ErrorCode::of("EXPORT_BOOM"),
                        "permanent export failure",
                    ));
                }
                s.write("data.json", "application/json", b"{}").await?;
                Ok(HookOutcome::done(1))
            })
        })
        .unwrap();

    // Case 1: EXPORT_NOT_DONE -> operator forces purge_without_export.
    rig.platform.serve(&cid("acme"));
    rig.platform.run().await.unwrap();

    let deadline = base_time() + SignedDuration::from_hours(60 * 24);
    rig.platform.offboard(&cid("acme"), deadline);
    rig.platform.run().await.unwrap();

    // Advance past purge_at while export failed -> EXPORT_NOT_DONE recorded, purge held!
    rig.advance_days(58).await;
    rig.platform.run().await.unwrap();
    let row = rig.registry.state(&cid("acme")).await.unwrap().unwrap();
    assert_eq!(row.state, ClientState::Offboarding);
    assert_eq!(row.failure_code.as_deref(), Some(FAILURE_EXPORT_NOT_DONE));

    // Operator forces purge without export -> transitions to PURGING -> PURGED!
    rig.registry
        .purge_without_export(&op_ctx(), &cid("acme"))
        .await
        .unwrap();
    rig.platform.run().await.unwrap();
    let row = rig.registry.state(&cid("acme")).await.unwrap().unwrap();
    assert_eq!(row.state, ClientState::Purged);
    assert!(row.purge_forced_by.is_some());
    assert_eq!(rig.registry.proofs(&cid("acme")).await.unwrap().len(), 1);

    // Case 2: Re-entitle after PURGED (delete, advance clock so entitled_at > purged_at, serve -> new platform id)
    // -> re-onboards as fresh client, preserves prior proof!
    fail_export.store(false, Ordering::SeqCst);
    rig.clock.advance(SignedDuration::from_secs(10));
    rig.platform.delete(&cid("acme"));
    rig.platform.drop_announcements();
    let new_pid = rig.platform.serve(&cid("acme"));
    rig.platform.run().await.unwrap();
    let row = rig.registry.state(&cid("acme")).await.unwrap().unwrap();
    assert_eq!(row.state, ClientState::Active);
    assert_eq!(row.platform_id, new_pid);
    assert_eq!(rig.registry.proofs(&cid("acme")).await.unwrap().len(), 1);

    // Case 3: Cancelled offboarding cleans up export objects and returns to ACTIVE!
    let deadline2 = rig.clock.now() + SignedDuration::from_hours(60 * 24);
    rig.platform.offboard(&cid("acme"), deadline2);
    rig.platform.run().await.unwrap();
    let row = rig.registry.state(&cid("acme")).await.unwrap().unwrap();
    assert_eq!(row.state, ClientState::Offboarding);
    let exp_run_id = row.export_run_id.clone().expect("offboarding export ran");
    let store = rig.stores.get("exports").unwrap();
    assert!(
        store
            .get_object(&format!("clients/acme/exports/{exp_run_id}/manifest.json"))
            .await
            .unwrap()
            .is_some()
    );

    assert!(rig.platform.cancel_offboarding(&cid("acme")));
    rig.platform.run().await.unwrap();
    let row = rig.registry.state(&cid("acme")).await.unwrap().unwrap();
    assert_eq!(row.state, ClientState::Active);
    assert!(row.offboarding_id.is_none());
    assert!(
        store
            .get_object(&format!("clients/acme/exports/{exp_run_id}/manifest.json"))
            .await
            .unwrap()
            .is_none(),
        "cancelled offboarding must clean up export objects"
    );

    // Case 4: Lost announcement repaired by reconcile()!
    rig.platform.serve(&cid("lost"));
    rig.platform.drop_announcements();
    let rec = rig.registry.reconcile().await.unwrap();
    assert!(rec.differences >= 1);
    rig.platform.run().await.unwrap();
    assert_eq!(
        rig.registry
            .state(&cid("lost"))
            .await
            .unwrap()
            .unwrap()
            .state,
        ClientState::Active
    );
}

#[tokio::test]
async fn adopt_existing_immediately_serves_active_while_onboarding_runs() {
    let mut rig = start_rig(RigOptions {
        adopt_existing: true,
        ..Default::default()
    })
    .await;

    let onboard_calls = Arc::new(AtomicUsize::new(0));
    let calls_ref = Arc::clone(&onboard_calls);
    rig.registry
        .on_onboard::<(), _>("seed", move |_s| {
            let c = Arc::clone(&calls_ref);
            Box::pin(async move {
                c.fetch_add(1, Ordering::SeqCst);
                Ok(HookOutcome::done(1))
            })
        })
        .unwrap();

    rig.platform.serve(&cid("legacy"));
    rig.platform.drop_announcements();
    let _ = rig.registry.reconcile().await.unwrap();

    // Immediately ACTIVE before onboarding run drains (zero downtime during rollout)!
    let row = rig.registry.state(&cid("legacy")).await.unwrap().unwrap();
    assert_eq!(row.state, ClientState::Active);
    assert_eq!(onboard_calls.load(Ordering::SeqCst), 0);

    // Background onboarding hook still runs idempotently.
    rig.platform.run().await.unwrap();
    let row = rig.registry.state(&cid("legacy")).await.unwrap().unwrap();
    assert_eq!(row.state, ClientState::Active);
    assert!(row.onboarded_at.is_some());
    assert_eq!(onboard_calls.load(Ordering::SeqCst), 1);
}

// =========================================================================
// 8. Static clients mode (no platform)
// =========================================================================

#[tokio::test]
async fn static_clients_onboard_in_process_and_refuse_platform() {
    let pg = seroni_test::postgres().await.unwrap();
    let test_db = pg.fresh_database().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join(".env"),
        format!("DATABASE_INSTANCES_MAIN_URL=\"{}\"\n", test_db.url),
    )
    .unwrap();

    let clock = Arc::new(ManualClock::starting_at(base_time()));
    let env_pairs = BTreeMap::from([("APP_ENV", "test"), ("LONGRUN_REPAIR_INTERVAL", "0s")]);
    let mut app = AppBuilder::new(AppName::of(APP))
        .config_dir(dir.path())
        .clock(clock.clone())
        .environment(Environment::from_pairs(env_pairs));

    let db_decl = app.module(DatabaseModule::default());
    app.module(PartitionsMigrationModule);
    app.module(OutboxModule);
    let lr_decl = app.module(LongRunModule::new());
    let cl_decl = app.module(ClientLifecycleModule::new());

    let configured = app.configure().await.unwrap();
    let slot: Arc<Mutex<Option<ClientRegistry>>> = Arc::new(Mutex::new(None));
    let out = Arc::clone(&slot);
    let clock_c = Arc::clone(&clock);
    let _built = configured
        .build(async move |boot: &mut Boot| {
            let dbs = Databases::connect(boot, &db_decl).await?;
            dbs.migrate(boot).await?;
            let db = dbs.default_db().unwrap().clone();
            let parts = PartitionManager::new(
                db.clone(),
                vec![longrun_table(SignedDuration::from_hours(90 * 24))],
                clock_c.clone(),
            )
            .map_err(|e| StartupError::of(Some("partitions"), None, e.to_string()))?;
            let runs = lr_decl
                .builder()
                .db(db.clone())
                .partitions(&parts)
                .build(boot)?;
            let registry = cl_decl
                .builder()
                .db(db)
                .long_runs(runs)
                .static_clients([cid("alpha"), cid("beta")])
                .build(boot)
                .await?;
            *out.lock().unwrap() = Some(registry);
            Ok(())
        })
        .await
        .unwrap();

    let registry = slot.lock().unwrap().take().unwrap();

    let onboarded = Arc::new(Mutex::new(Vec::<String>::new()));
    let ob_ref = Arc::clone(&onboarded);
    registry
        .on_onboard::<(), _>("seed", move |s| {
            let v = Arc::clone(&ob_ref);
            Box::pin(async move {
                v.lock().unwrap().push(s.client.code.as_str().to_owned());
                Ok(HookOutcome::done(1))
            })
        })
        .unwrap();

    assert!(registry.is_static());
    registry.start_static().await.unwrap();

    let mut active = registry.active().await.unwrap();
    active.sort_by(|a, b| a.as_str().cmp(b.as_str()));
    assert_eq!(active, vec![cid("alpha"), cid("beta")]);
    assert_eq!(*onboarded.lock().unwrap(), vec!["alpha", "beta"]);

    // Second start_static is idempotent (already ACTIVE -> does not re-run hook).
    registry.start_static().await.unwrap();
    assert_eq!(onboarded.lock().unwrap().len(), 2);

    // Refuses serve_client_lifecycle!
    let receivers = Receivers::new(ReceiverConfig {
        prefix: "/fc".to_owned(),
        subscription_target_base_url: Some("https://orders.example.test".to_owned()),
        application: app_code(),
        gate: SignatureGate::new(
            Some(Secret::new(WEBHOOK_SECRET.to_owned())),
            None,
            true,
            Arc::new(FixedClock::at(base_time())),
        ),
        principal: Arc::new(|| Box::pin(async { Ok(PrincipalId::new("prn_0SVC01").unwrap()) })),
        dispatch_timeout: Duration::from_secs(5),
        job_default_timeout: Duration::from_secs(5),
        job_lock_lease: Duration::from_secs(10),
        completion_retry_delay: Duration::from_millis(5),
        lock: None,
        completion_reporter: None,
    });

    struct DummySource;
    impl PlatformSource for DummySource {
        fn list(
            &self,
        ) -> seroni_core::BoxFuture<
            '_,
            Result<Vec<seroni_client_lifecycle::PlatformState>, SourceError>,
        > {
            Box::pin(async { Ok(vec![]) })
        }
        fn one<'a>(
            &'a self,
            _id: &'a str,
        ) -> seroni_core::BoxFuture<
            'a,
            Result<Option<seroni_client_lifecycle::PlatformState>, SourceError>,
        > {
            Box::pin(async { Ok(None) })
        }
        fn claim<'a>(
            &'a self,
            _id: &'a str,
        ) -> seroni_core::BoxFuture<'a, Result<ClaimAnswer, SourceError>> {
            Box::pin(async { Ok(ClaimAnswer::Unknown) })
        }
        fn report<'a>(
            &'a self,
            _id: &'a str,
            _proof: &'a PurgeProof,
        ) -> seroni_core::BoxFuture<'a, Result<Timestamp, SourceError>> {
            Box::pin(async { Ok(base_time()) })
        }
    }

    let err =
        serve_client_lifecycle(&receivers, APP, Arc::new(DummySource), &registry).unwrap_err();
    assert!(err.to_string().contains("static_clients"));
}

// =========================================================================
// 9. PlatformLifecycleSource HTTP wire test (GET /client-states, /{id}, POST /claim, POST /report)
// =========================================================================

fn json_resp(
    status: StatusCode,
    val: &Value,
) -> (StatusCode, [(http::HeaderName, &'static str); 1], String) {
    (
        status,
        [(CONTENT_TYPE, "application/json")],
        serde_json::to_string(val).unwrap(),
    )
}

#[tokio::test]
async fn platform_lifecycle_source_wire_protocol() {
    #[derive(Default)]
    struct MockState {
        claimed: Mutex<Vec<String>>,
        reported: Mutex<Vec<String>>,
    }

    let state = Arc::new(MockState::default());

    let app = AxumRouter::new()
        .route(
            "/oauth/token",
            post(|| async {
                json_resp(
                    StatusCode::OK,
                    &json!({
                        "access_token": "tok_test_123",
                        "token_type": "Bearer",
                        "expires_in": 3600
                    }),
                )
            }),
        )
        .route(
            "/api/applications/orders/client-states",
            get(|| async {
                json_resp(
                    StatusCode::OK,
                    &json!({
                        "items": [{
                            "clientId": "clt_ACME",
                            "identifier": "acme",
                            "enabled": true,
                            "status": "ACTIVE",
                            "revision": 3,
                            "offboarding": null
                        }]
                    }),
                )
            }),
        )
        .route(
            "/api/applications/orders/client-states/{id}",
            get(|AxumPath(id): AxumPath<String>| async move {
                if id == "clt_MISSING" {
                    json_resp(
                        StatusCode::NOT_FOUND,
                        &json!({"code": "CLIENT_STATE_NOT_FOUND", "message": "not found"}),
                    )
                } else {
                    json_resp(
                        StatusCode::OK,
                        &json!({
                            "clientId": id,
                            "identifier": "acme",
                            "enabled": true,
                            "status": "ACTIVE",
                            "revision": 4,
                            "offboarding": null
                        }),
                    )
                }
            }),
        )
        .route(
            "/api/applications/orders/client-offboardings/{id}/claim",
            post(
                |AxumState(st): AxumState<Arc<MockState>>, AxumPath(id): AxumPath<String>| async move {
                    st.claimed.lock().unwrap().push(id);
                    json_resp(StatusCode::OK, &json!({ "result": "ACCEPTED" }))
                },
            ),
        )
        .route(
            "/api/applications/orders/client-offboardings/{id}/report",
            post(
                |AxumState(st): AxumState<Arc<MockState>>,
                 AxumPath(_id): AxumPath<String>,
                 body: String| async move {
                    st.reported.lock().unwrap().push(body);
                    json_resp(
                        StatusCode::OK,
                        &json!({ "reportedAt": "2026-06-01T10:05:00Z" }),
                    )
                },
            ),
        )
        .with_state(Arc::clone(&state));

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let pcfg = PlatformConfig {
        enabled: true,
        base_url: format!("http://{addr}"),
        application: app_code(),
        client_id: "orders-svc".to_owned(),
        client_secret: Some(Secret::new("sec-test".to_owned())),
        static_token: Some(Secret::new("tok_test_123".to_owned())),
        static_service_principal: None,
        timeout: Duration::from_secs(5),
    };
    let platform_client =
        Arc::new(PlatformClient::new(pcfg, Arc::new(FixedClock::at(base_time()))).unwrap());
    let source = PlatformLifecycleSource::new(platform_client);

    // 1. list
    let items = source.list().await.unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].platform_id, "clt_ACME");
    assert_eq!(items[0].revision, 3);

    // 2. one (found)
    let one = source.one("clt_ACME").await.unwrap().unwrap();
    assert_eq!(one.revision, 4);

    // 3. one (404 CLIENT_STATE_NOT_FOUND -> Ok(None))
    let missing = source.one("clt_MISSING").await.unwrap();
    assert!(missing.is_none());

    // 4. claim
    let ans = source.claim("off_1").await.unwrap();
    assert_eq!(ans, ClaimAnswer::Accepted);
    assert_eq!(*state.claimed.lock().unwrap(), vec!["off_1"]);

    // 5. report
    let proof = PurgeProof {
        purge_started_at: base_time(),
        key_destroyed_at: Some(base_time()),
        purged_at: base_time(),
        no_copy_after: base_time() + SignedDuration::from_hours(30 * 24),
    };
    let reported_at = source.report("off_1", &proof).await.unwrap();
    assert_eq!(reported_at, parse_instant("2026-06-01T10:05:00Z").unwrap());
    assert_eq!(state.reported.lock().unwrap().len(), 1);

    server.abort();
}

// Sanity test confirming SQL migration created expected tables.
#[tokio::test]
async fn migration_schema_sanity_check() {
    let rig = start_rig(RigOptions::default()).await;
    let row = sqlx::query(
        "SELECT COUNT(*) AS cnt FROM information_schema.tables
         WHERE table_name IN ('fw_clients', 'fw_client_purges')",
    )
    .fetch_one(rig.db.pool())
    .await
    .unwrap();
    let cnt: i64 = row.get("cnt");
    assert_eq!(cnt, 2);
}

#[tokio::test]
async fn reconcile_does_not_mark_client_arriving_during_listing_gone() {
    struct ArrivalDuringListSource {
        inner: Arc<dyn PlatformSource>,
        registry: ClientRegistry,
        arriving_code: ClientId,
        arriving_platform_id: String,
        one_calls: Arc<AtomicUsize>,
    }

    impl PlatformSource for ArrivalDuringListSource {
        fn list(&self) -> BoxFuture<'_, Result<Vec<PlatformState>, SourceError>> {
            Box::pin(async move {
                // Return a snapshot that predates `arriving_code`.
                let mut snapshot = self.inner.list().await?;
                snapshot.retain(|s| s.client.as_ref() != Some(&self.arriving_code));
                // While `list()` is in flight, an announcement inserts `arriving_code` into fw_clients.
                let base = Context::new(ClientId::platform());
                self.registry
                    .announced(&base, &self.arriving_platform_id)
                    .await
                    .map_err(|e| SourceError::protocol(e.to_string()))?;
                Ok(snapshot)
            })
        }

        fn one<'a>(
            &'a self,
            platform_id: &'a str,
        ) -> BoxFuture<'a, Result<Option<PlatformState>, SourceError>> {
            Box::pin(async move {
                self.one_calls.fetch_add(1, Ordering::SeqCst);
                self.inner.one(platform_id).await
            })
        }

        fn claim<'a>(
            &'a self,
            offboarding_id: &'a str,
        ) -> BoxFuture<'a, Result<ClaimAnswer, SourceError>> {
            self.inner.claim(offboarding_id)
        }

        fn report<'a>(
            &'a self,
            offboarding_id: &'a str,
            proof: &'a PurgeProof,
        ) -> BoxFuture<'a, Result<Timestamp, SourceError>> {
            self.inner.report(offboarding_id, proof)
        }
    }

    let mut rig = start_rig(RigOptions::default()).await;
    let acme = cid("acme");
    let beta = cid("beta");
    rig.platform.serve(&acme);
    rig.platform.run().await.unwrap();
    assert_eq!(
        rig.registry.state(&acme).await.unwrap().unwrap().state,
        ClientState::Active
    );

    let beta_pid = rig.platform.serve(&beta);
    rig.platform.drop_announcements();

    let base_source = rig.platform.source();
    let one_calls = Arc::new(AtomicUsize::new(0));
    let wrapped: Arc<dyn PlatformSource> = Arc::new(ArrivalDuringListSource {
        inner: Arc::clone(&base_source),
        registry: rig.registry.clone(),
        arriving_code: beta.clone(),
        arriving_platform_id: beta_pid,
        one_calls: Arc::clone(&one_calls),
    });
    rig.registry
        .connect_platform(wrapped, APP, &ClientLifecycleTestPlatform::target(APP))
        .unwrap();

    rig.registry.reconcile().await.unwrap();
    // `one()` was called once for beta's announcement, never as a missing-from-list confirmation.
    assert_eq!(one_calls.load(Ordering::SeqCst), 1);

    let row = rig.registry.state(&beta).await.unwrap().unwrap();
    assert_eq!(row.state, ClientState::Active);
    assert_eq!(row.platform_status, PLATFORM_ACTIVE);
    assert_eq!(row.failure_code, None);

    rig.registry
        .connect_platform(base_source, APP, &ClientLifecycleTestPlatform::target(APP))
        .unwrap();
    rig.platform.run().await.unwrap();
    let row = rig.registry.state(&beta).await.unwrap().unwrap();
    assert_eq!(row.state, ClientState::Active);
    assert_eq!(row.platform_status, PLATFORM_ACTIVE);
    assert_eq!(row.failure_code, None);
}

#[tokio::test]
async fn reconcile_confirms_with_one_before_marking_client_gone() {
    struct EmptyListSource {
        inner: Arc<dyn PlatformSource>,
        fail_one: Arc<AtomicBool>,
    }

    impl PlatformSource for EmptyListSource {
        fn list(&self) -> BoxFuture<'_, Result<Vec<PlatformState>, SourceError>> {
            Box::pin(async { Ok(Vec::new()) })
        }

        fn one<'a>(
            &'a self,
            platform_id: &'a str,
        ) -> BoxFuture<'a, Result<Option<PlatformState>, SourceError>> {
            Box::pin(async move {
                if self.fail_one.load(Ordering::SeqCst) {
                    return Err(SourceError::unavailable("temporary platform error"));
                }
                self.inner.one(platform_id).await
            })
        }

        fn claim<'a>(
            &'a self,
            offboarding_id: &'a str,
        ) -> BoxFuture<'a, Result<ClaimAnswer, SourceError>> {
            self.inner.claim(offboarding_id)
        }

        fn report<'a>(
            &'a self,
            offboarding_id: &'a str,
            proof: &'a PurgeProof,
        ) -> BoxFuture<'a, Result<Timestamp, SourceError>> {
            self.inner.report(offboarding_id, proof)
        }
    }

    let mut rig = start_rig(RigOptions::default()).await;
    let acme = cid("acme");
    rig.platform.serve(&acme);
    rig.platform.run().await.unwrap();
    assert_eq!(
        rig.registry.state(&acme).await.unwrap().unwrap().state,
        ClientState::Active
    );

    let base_source = rig.platform.source();
    let fail_one = Arc::new(AtomicBool::new(false));
    let wrapped: Arc<dyn PlatformSource> = Arc::new(EmptyListSource {
        inner: Arc::clone(&base_source),
        fail_one: Arc::clone(&fail_one),
    });
    rig.registry
        .connect_platform(wrapped, APP, &ClientLifecycleTestPlatform::target(APP))
        .unwrap();

    // 1. Omitted from list(), but one() confirms acme is still ACTIVE at the same revision.
    let out = rig.registry.reconcile().await.unwrap();
    assert_eq!(out.differences, 0);
    let row = rig.registry.state(&acme).await.unwrap().unwrap();
    assert_eq!(row.state, ClientState::Active);
    assert_eq!(row.platform_status, PLATFORM_ACTIVE);
    assert_eq!(row.failure_code, None);

    // 2. Omitted from list(), and one() errors: partial reconcile, acme stays ACTIVE (not GONE).
    fail_one.store(true, Ordering::SeqCst);
    assert!(rig.registry.reconcile().await.is_err());
    let row = rig.registry.state(&acme).await.unwrap().unwrap();
    assert_eq!(row.state, ClientState::Active);
    assert_eq!(row.platform_status, PLATFORM_ACTIVE);
    assert_eq!(row.failure_code, None);
    fail_one.store(false, Ordering::SeqCst);

    // 3. Omitted from list(), and one() returns a newer state (SUSPENDED): applied cleanly.
    rig.platform.suspend(&acme);
    rig.platform.drop_announcements();
    let out = rig.registry.reconcile().await.unwrap();
    assert_eq!(out.differences, 1);
    let row = rig.registry.state(&acme).await.unwrap().unwrap();
    assert_eq!(row.state, ClientState::Suspended);
    assert_eq!(row.platform_status, PLATFORM_SUSPENDED);
    assert_eq!(row.failure_code, None);

    // 4. Actually deleted on the platform: one() returns None -> marked GONE.
    rig.platform.serve(&acme);
    rig.platform.run().await.unwrap();
    assert_eq!(
        rig.registry.state(&acme).await.unwrap().unwrap().state,
        ClientState::Active
    );
    rig.platform.delete(&acme);
    rig.platform.drop_announcements();
    let out = rig.registry.reconcile().await.unwrap();
    assert_eq!(out.differences, 1);
    let row = rig.registry.state(&acme).await.unwrap().unwrap();
    assert_eq!(row.state, ClientState::Suspended);
    assert_eq!(row.platform_status, PLATFORM_GONE);
    assert_eq!(
        row.failure_code.as_deref(),
        Some(FAILURE_GONE_WITHOUT_OFFBOARDING)
    );
}

#[tokio::test]
async fn an_export_under_way_stops_when_its_offboarding_is_cancelled() {
    let mut rig = start_rig(RigOptions {
        extra_env: vec![("LONGRUN_DELIVERY_BUDGET", "0s")], // a delivery for each step
        ..Default::default()
    })
    .await;
    rig.registry
        .on_export::<(), _>("orders", |s| {
            Box::pin(async move {
                s.write("data.json", "application/json", b"{}").await?;
                Ok(HookOutcome::done(1))
            })
        })
        .unwrap();
    let acme = cid("acme");
    rig.platform.serve(&acme);
    rig.platform.run().await.unwrap();
    rig.platform
        .offboard(&acme, base_time() + SignedDuration::from_hours(60 * 24));
    rig.platform.drop_announcements();
    rig.registry.reconcile().await.unwrap();
    let run = rig.registry.state(&acme).await.unwrap().unwrap();
    let run = run.latest_export_run_id.unwrap();
    assert!(rig.platform.cancel_offboarding(&acme));
    rig.platform.drop_announcements();
    rig.registry.reconcile().await.unwrap();
    rig.platform.run().await.unwrap();
    let row = rig.registry.state(&acme).await.unwrap().unwrap();
    assert_eq!(row.state, ClientState::Active);
    let store = rig.stores.get("exports").unwrap();
    for key in ["manifest.json", "orders/data.json"] {
        let key = format!("clients/acme/exports/{run}/{key}");
        assert!(store.get_object(&key).await.unwrap().is_none(), "{key}");
    }
    let code: String = sqlx::query_scalar("SELECT error_code FROM fw_long_runs WHERE id = $1")
        .bind(&run)
        .fetch_one(rig.db.pool())
        .await
        .unwrap();
    assert_eq!(code, "OFFBOARDING_CANCELLED");
}

#[tokio::test]
async fn without_hooks_a_client_arrives_and_a_return_that_waits_is_overtaken() {
    let mut rig = start_rig(RigOptions::default()).await;
    let acme = cid("acme");
    rig.platform.serve(&acme);
    rig.platform.run().await.unwrap();
    sqlx::query("UPDATE fw_clients SET state = 'ONBOARDING', onboarded_at = NULL, run_transition = 'onboard', failure_code = 'NO_ROOM', failures = 5")
        .execute(rig.db.pool())
        .await
        .unwrap();
    rig.registry
        .retry_transition(&op_ctx(), &acme)
        .await
        .unwrap();
    let row = rig.registry.state(&acme).await.unwrap().unwrap();
    assert_eq!(row.state, ClientState::Active);
    assert_eq!((row.failures, row.failure_code), (0, None));
    assert!(row.onboarded_at.is_some());

    sqlx::query("UPDATE fw_clients SET run_id = 'run_1', run_transition = 'onboard', pending_transition = 'resume'")
        .execute(rig.db.pool())
        .await
        .unwrap();
    rig.platform.suspend(&acme);
    rig.platform.drop_announcements();
    rig.registry.reconcile().await.unwrap();
    let row = rig.registry.state(&acme).await.unwrap().unwrap();
    assert_eq!(row.state, ClientState::Suspended);
    assert_eq!(row.pending_transition, None);
}

#[tokio::test]
async fn a_return_that_waits_outlives_the_failure_of_the_suspension() {
    let mut rig = start_rig(RigOptions::default()).await;
    let acme = cid("acme");
    let broken = Arc::new(AtomicBool::new(true));
    let returns = Arc::new(AtomicUsize::new(0));
    let flag = Arc::clone(&broken);
    rig.registry
        .on_suspend::<(), _>("pause", move |_s| {
            let flag = Arc::clone(&flag);
            Box::pin(async move {
                if flag.load(Ordering::SeqCst) {
                    return Ok(HookOutcome::fail(
                        ErrorCode::of("NO_ROOM"),
                        "There is no room.",
                    ));
                }
                Ok(HookOutcome::done(0))
            })
        })
        .unwrap();
    let count = Arc::clone(&returns);
    rig.registry
        .on_resume::<(), _>("go-on", move |_s| {
            let count = Arc::clone(&count);
            Box::pin(async move {
                count.fetch_add(1, Ordering::SeqCst);
                Ok(HookOutcome::done(0))
            })
        })
        .unwrap();
    rig.platform.serve(&acme);
    rig.platform.run().await.unwrap();
    rig.platform.suspend(&acme);
    rig.platform.drop_announcements();
    rig.registry.reconcile().await.unwrap();
    rig.platform.serve(&acme);
    rig.platform.drop_announcements();
    rig.registry.reconcile().await.unwrap();
    let row = rig.registry.state(&acme).await.unwrap().unwrap();
    assert_eq!(row.pending_transition.as_deref(), Some("resume"));
    rig.platform.run().await.unwrap();
    broken.store(false, Ordering::SeqCst);
    rig.registry.reconcile().await.unwrap();
    rig.platform.run().await.unwrap();
    let row = rig.registry.state(&acme).await.unwrap().unwrap();
    assert_eq!(row.state, ClientState::Active);
    assert_eq!((row.failures, row.pending_transition), (0, None));
    assert_eq!(returns.load(Ordering::SeqCst), 1);
}

/// By reconcile and by announcement, at the revision the client had.
#[tokio::test]
async fn a_client_the_platform_finds_again_is_served_again() {
    let mut rig = start_rig(RigOptions::default()).await;
    let acme = cid("acme");
    rig.platform.serve(&acme);
    rig.platform.run().await.unwrap();
    for announced in [false, true] {
        rig.platform.delete(&acme);
        rig.platform.run().await.unwrap();
        rig.platform.restore(&acme);
        if !announced {
            rig.platform.drop_announcements();
            rig.registry.reconcile().await.unwrap();
        }
        rig.platform.run().await.unwrap();
        let row = rig.registry.state(&acme).await.unwrap().unwrap();
        assert_eq!(row.state, ClientState::Active, "announced: {announced}");
        assert_eq!(row.failure_code, None);
    }
}

/// Builds the lifecycle module with or without the protection module declared, with or without
/// the protector, and in static-clients mode or not; returns the start-up error text, if any.
async fn build_with_protection(
    declare_protect: bool,
    give_protector: bool,
    is_static: bool,
) -> Option<String> {
    let pg = seroni_test::postgres().await.unwrap();
    let test_db = pg.fresh_database().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join(".env"),
        format!("DATABASE_INSTANCES_MAIN_URL=\"{}\"\n", test_db.url),
    )
    .unwrap();

    let clock = Arc::new(ManualClock::starting_at(base_time()));
    let env_pairs = BTreeMap::from([("APP_ENV", "test"), ("LONGRUN_REPAIR_INTERVAL", "0s")]);
    let mut app = AppBuilder::new(AppName::of(APP))
        .config_dir(dir.path())
        .clock(clock.clone())
        .environment(Environment::from_pairs(env_pairs));
    let db_decl = app.module(DatabaseModule::default());
    app.module(PartitionsMigrationModule);
    app.module(OutboxModule);
    if declare_protect {
        app.module(ProtectModule);
    }
    let lr_decl = app.module(LongRunModule::new());
    let cl_decl = app.module(ClientLifecycleModule::new());
    let configured = app.configure().await.unwrap();
    let clock_c = Arc::clone(&clock);
    let res = configured
        .build(async move |boot: &mut Boot| {
            let dbs = Databases::connect(boot, &db_decl).await?;
            dbs.migrate(boot).await?;
            let db = dbs.default_db().unwrap().clone();
            let parts = PartitionManager::new(
                db.clone(),
                vec![longrun_table(SignedDuration::from_hours(90 * 24))],
                clock_c,
            )
            .map_err(|e| StartupError::of(Some("partitions"), None, e.to_string()))?;
            let runs = lr_decl
                .builder()
                .db(db.clone())
                .partitions(&parts)
                .build(boot)?;
            let mut rb = cl_decl.builder().db(db).long_runs(runs);
            if is_static {
                rb = rb.static_clients([cid("alpha")]);
            }
            if give_protector {
                let resolver = SecretsResolverBuilder::default()
                    .instance("mem", Arc::new(MemorySecretStore::new()))
                    .build(boot)?;
                let protector = Protector::builder(resolver)
                    .field(customer_name_field())
                    .memory_lock(Arc::new(MemoryLockStore::new()))
                    .build(boot)?;
                rb = rb.with_protector(protector);
            }
            rb.build(boot).await?;
            Ok(())
        })
        .await;
    res.err().map(|e| e.to_string())
}

#[tokio::test]
async fn startup_refuses_protected_fields_without_the_protector() {
    // The protection module is declared and no protector was given: a purge would leave the key.
    let err = build_with_protection(true, false, false)
        .await
        .expect("must be a start-up error");
    assert!(err.contains("without the protector"), "{err}");
    // Static clients never purge: exempt.
    assert_eq!(build_with_protection(true, false, true).await, None);
    // No protection module: unaffected.
    assert_eq!(build_with_protection(false, false, false).await, None);
    // With the protector it builds.
    assert_eq!(build_with_protection(true, true, false).await, None);
}

#[tokio::test]
async fn a_near_date_waits_also_when_another_run_cleared_its_failure() {
    let mut rig = start_rig(RigOptions::default()).await;
    let acme = cid("acme");
    rig.platform.serve(&acme);
    rig.platform.run().await.unwrap();
    let near = rig.clock.now() + SignedDuration::from_hours(10 * 24);
    rig.platform.offboard(&acme, near);
    rig.platform.run().await.unwrap();
    // as the end of a suspension's run does that failed before
    sqlx::query("UPDATE fw_clients SET failure_code = NULL, failure_at = NULL")
        .execute(rig.db.pool())
        .await
        .unwrap();
    rig.advance_days(31).await;
    rig.platform.run().await.unwrap();
    let row = rig.registry.state(&acme).await.unwrap().unwrap();
    assert_eq!(row.state, ClientState::Offboarding);
    assert_eq!(row.failure_code.as_deref(), Some(FAILURE_DATE_TOO_NEAR));
    sqlx::query("UPDATE fw_clients SET failure_code = 'HOOK_FAILED'")
        .execute(rig.db.pool())
        .await
        .unwrap();
    rig.registry
        .confirm_purge_date(&op_ctx(), &acme)
        .await
        .unwrap();
    rig.platform.run().await.unwrap();
    let row = rig.registry.state(&acme).await.unwrap().unwrap();
    assert_eq!(row.state, ClientState::Purged);
}

/// Workflow runs leave with their client: `Workflows::register_client_lifecycle`.
#[tokio::test]
async fn the_workflow_runs_of_a_client_are_exported_and_purged() {
    let mut rig = start_rig(RigOptions::default()).await;
    let pool = rig.db.pool().clone();
    migrations::apply("main", &pool, &[seroni_workflow::migration_set()])
        .await
        .unwrap();
    let clock: Arc<dyn Clock> = rig.clock.clone();
    PartitionManager::new(
        rig.db.clone(),
        seroni_workflow::tables(SignedDuration::from_hours(180 * 24)),
        clock.clone(),
    )
    .unwrap()
    .run_pass(PassTrigger::Manual, Some("init"))
    .await
    .unwrap();
    Workflows::new(rig.db.clone(), clock.clone(), WorkflowConfig::default())
        .register_client_lifecycle(&rig.registry)
        .unwrap();

    // a waiting run of each client with a row in every table, and 250 ended runs of acme
    let ids = Ids::new(clock);
    let mut active = Vec::new();
    for client in ["beta", "acme"] {
        rig.platform.serve(&cid(client));
        let run = ids.generate_with("wfr").unwrap();
        for sql in [
            "INSERT INTO fw_workflow_runs (id, client_id, workflow, state, current_state, correlation_id, data, created_at, updated_at) \
             VALUES ($1, $2, 'leave', 'WAITING', 'wait', 'corr', '{\"a\":\"secret\"}', $3, $3)",
            "INSERT INTO fw_workflow_transitions (run_id, seq, client_id, state_name, state_kind, outcome, actor_id, started_at, finished_at) \
             VALUES ($1, 1, $2, 'wait', 'WAIT', 'WAIT', 'usr_1', $3, $3)",
            "INSERT INTO fw_workflow_resumes (run_id, token, seq, client_id, created_at) VALUES ($1, 't', 1, $2, $3)",
            "INSERT INTO fw_workflow_attributes (run_id, name, client_id, value, updated_at) VALUES ($1, 'order', $2, 'o1', $3)",
            "INSERT INTO fw_workflow_unique_keys (client_id, workflow, unique_key, run_id, created_at) VALUES ($2, 'leave', 'k', $1, $3)",
            "INSERT INTO fw_workflow_waits (client_id, token, run_id, created_at) VALUES ($2, 't', $1, $3)",
        ] {
            sqlx::query(sql)
                .bind(&run)
                .bind(client)
                .bind(PgTimestamptz(rig.clock.now()))
                .execute(&pool)
                .await
                .unwrap();
        }
        active.push(run);
    }
    let run = active.pop().unwrap();
    sqlx::query(
        "INSERT INTO fw_workflow_runs (id, client_id, workflow, state, current_state, correlation_id, created_at, updated_at) \
         SELECT id || lpad(g::text, 4, '0'), client_id, workflow, 'COMPLETED', 'done', 'copy', created_at, created_at \
         FROM fw_workflow_runs, generate_series(1, 250) g WHERE client_id = 'acme'",
    )
    .execute(&pool)
    .await
    .unwrap();
    let rows = async |client: &str| {
        let mut out = Vec::new();
        for t in [
            "runs",
            "transitions",
            "resumes",
            "attributes",
            "unique_keys",
            "waits",
        ] {
            let n: i64 = sqlx::query_scalar(&format!(
                "SELECT count(*) FROM fw_workflow_{t} WHERE client_id = $1"
            ))
            .bind(client)
            .fetch_one(&pool)
            .await
            .unwrap();
            out.push(n);
        }
        out
    };
    assert_eq!(rows("acme").await, [251, 1, 1, 1, 1, 1]);
    rig.platform.run().await.unwrap();

    let acme = cid("acme");
    let date = rig.clock.now() + SignedDuration::from_hours(45 * 24);
    rig.platform.offboard(&acme, date);
    rig.platform.run().await.unwrap();
    let export = rig
        .registry
        .latest_export(&client_ctx("acme"))
        .await
        .unwrap()
        .unwrap();
    let store = rig.stores.get("exports").unwrap();
    let mut text = String::new();
    let mut names = Vec::new();
    for f in export.files.iter().filter(|f| f.hook == "workflows") {
        names.push(f.name.split('-').next().unwrap().to_owned());
        let object = store.get_object(&f.key).await.unwrap().unwrap();
        text.push_str(from_utf8(&object.content).unwrap());
    }
    assert_eq!(names, ["runs", "transitions", "runs"]);
    assert_eq!(
        text.lines()
            .filter(|l| l.starts_with(&format!("{{\"id\":\"{run}")))
            .count(),
        251
    );
    let at = base_time();
    assert!(text.contains(&format!(
        "{{\"runId\":\"{run}\",\"seq\":1,\"stateName\":\"wait\",\"stateKind\":\"WAIT\",\"outcome\":\"WAIT\",\
         \"attempts\":1,\"actorId\":\"usr_1\",\"startedAt\":\"{at}\",\"finishedAt\":\"{at}\",\"durationMs\":0}}\n"
    )), "{text:.400}");
    assert!(!text.contains("secret") && !text.contains(&active[0]));

    // a delivery is running the active run: the purge waits for it, and leaves nothing it wrote
    rig.advance_days(43).await;
    let mut delivery = pool.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1))")
        .bind(format!("fw_wf:{run}"))
        .execute(&mut *delivery)
        .await
        .unwrap();
    let writes = async {
        let mut waits = false;
        for _ in 0..4000 {
            let n: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted \
                 AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
            )
            .fetch_one(&pool)
            .await
            .unwrap();
            if n > 0 {
                waits = true;
                break;
            }
            sleep(Duration::from_millis(5)).await;
        }
        sqlx::query(
            "INSERT INTO fw_workflow_transitions (run_id, seq, client_id, state_name, state_kind, outcome, started_at, finished_at) \
             VALUES ($1, 99, 'acme', 'x', 'TX', 'GOTO', now(), now())",
        )
        .bind(&run)
        .execute(&mut *delivery)
        .await
        .unwrap();
        delivery.commit().await.unwrap();
        waits
    };
    let (ran, waited) = tokio::join!(rig.platform.run(), writes);
    ran.unwrap();
    assert!(waited, "the purge did not wait for the delivery");
    assert_eq!(
        rig.registry.state(&acme).await.unwrap().unwrap().state,
        ClientState::Purged
    );
    assert_eq!(rows("acme").await, [0; 6]);
    assert_eq!(rows("beta").await, [1; 6]);
    let proof = rig.registry.proofs(&acme).await.unwrap().remove(0);
    let count = proof.hooks.iter().find(|h| h.name == "workflows").unwrap();
    assert_eq!((count.count, count.remaining), (251, 0));
}
