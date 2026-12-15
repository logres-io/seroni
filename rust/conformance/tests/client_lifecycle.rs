//! Conformance tests for `seroni-client-lifecycle` (`docs/contracts/tenant-lifecycle.md`):
//! - Byte-for-byte parity of `V0001__create_client_lifecycle.sql` with Go (`go/clientlifecycle/migrations/`).
//! - 100% of transition table vectors in `conformance/client-lifecycle/transitions.json`.
//! - 100% of HTTP and dispatch gate vectors in `conformance/client-lifecycle/gate.json`.
//! - End-to-end PostgreSQL lifecycle conformance with signed `POST /fc/dispatch/client-lifecycle`,
//!   hooks, export (`open_to_held_clients`), claim, purge, proof, and report.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use http::{Method, StatusCode};
use jiff::{SignedDuration, Timestamp};
use serde::Deserialize;
use serde_json::{Value, json};
use seroni_client_lifecycle::testing::ClientLifecycleTestPlatform;
use seroni_client_lifecycle::{
    ANNOUNCEMENT_TYPE, Admission, ClientLifecycleModule, ClientRegistry, ClientState,
    ENDPOINT_NAME, ExportView, HookOutcome, Kept, LIFECYCLE_SUBSCRIPTION, PlatformOffboarding,
    PlatformState, RowFacts, TransitionDecision, decide, dispatch_verdict, event_type,
    http_verdict, migration_set,
};
use seroni_core::config::Environment;
use seroni_core::{
    AppBuilder, AppName, ApplicationCode, Boot, ClientId, Clock, Context, Declarations,
    ManualClock, Module, ModuleId, Permission, PrincipalId, Secret, StartupError, TIER_ANCHOR,
};
use seroni_db::{DatabaseModule, Databases, Db};
use seroni_http::{DispatcherConfig, HttpError, Request, RouteOptions, Router, TestClient};
use seroni_logres::{
    DispatchResult, ReceiverConfig, Receivers, SignatureGate, TestDelivery, deliver_to,
    on_dispatch_gated, serve_client_lifecycle, serve_long_runs,
};
use seroni_longrun::{LongRunModule, LongRuns, table as longrun_table};
use seroni_objectstore::{MemoryStore, ObjectStoreFactory, ObjectStores};
use seroni_partitions::{PartitionManager, PassTrigger};
use seroni_usecase::OutboxModule;

const APP: &str = "orders";
const SECRET: &str = "conformance-client-lifecycle-secret-1234";

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn t0() -> Timestamp {
    "2026-12-07T12:00:00Z".parse().unwrap()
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

#[test]
fn migration_sql_matches_go_byte_for_byte() {
    let root = repo_root();
    let go_path = root.join("go/clientlifecycle/migrations/V0001__create_client_lifecycle.sql");
    let rust_path = root
        .join("rust/crates/seroni-client-lifecycle/migrations/V0001__create_client_lifecycle.sql");

    let go_bytes = fs::read(&go_path).expect("read Go migration");
    let rust_bytes = fs::read(&rust_path).expect("read Rust migration");
    assert_eq!(
        rust_bytes, go_bytes,
        "rust/crates/seroni-client-lifecycle/migrations/V0001__create_client_lifecycle.sql must match Go byte-for-byte"
    );

    let set = migration_set();
    assert_eq!(set.files().len(), 1);
    assert_eq!(set.files()[0].name(), "V0001__create_client_lifecycle.sql");
    assert_eq!(
        set.files()[0].bytes(),
        go_bytes.as_slice(),
        "embedded migration_set() bytes must match Go byte-for-byte"
    );
}

#[derive(Deserialize)]
struct TransitionVectorsFile {
    cases: Vec<TransitionVectorCase>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TransitionVectorCase {
    name: String,
    row: Option<VectorRow>,
    answer: VectorAnswer,
    found: bool,
    adopt: bool,
    expect: VectorExpect,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VectorRow {
    state: ClientState,
    platform_id: String,
    revision: i64,
    platform_status: String,
    onboarded: bool,
    #[serde(default)]
    purged_at: Option<String>,
    #[serde(default)]
    offboarding_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VectorAnswer {
    platform_id: String,
    #[serde(default)]
    status: String,
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    entitled_at: Option<String>,
    #[serde(default)]
    revision: i64,
    #[serde(default)]
    offboarding: Option<VectorOffboarding>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VectorOffboarding {
    id: String,
    announced_at: String,
    offboard_date: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VectorExpect {
    change: bool,
    to: String,
    event: String,
    start: String,
    export: bool,
    timer: bool,
    cleanup: bool,
    fresh: bool,
    failure: String,
    refused: bool,
    stale: bool,
}

fn parse_opt_ts(s: Option<&str>) -> Option<Timestamp> {
    s.filter(|v| !v.is_empty())
        .map(|v| seroni_core::parse_instant(v).expect("valid vector timestamp"))
}

#[test]
fn transition_vectors_100_percent() {
    let raw = fs::read_to_string(repo_root().join("conformance/client-lifecycle/transitions.json"))
        .expect("read transitions.json");
    let file: TransitionVectorsFile = serde_json::from_str(&raw).expect("parse transitions.json");
    assert!(
        file.cases.len() >= 30,
        "expected >= 30 transition cases, got {}",
        file.cases.len()
    );

    for case in &file.cases {
        let row = case.row.as_ref().map(|r| RowFacts {
            state: r.state,
            platform_id: r.platform_id.clone(),
            revision: r.revision,
            platform_status: r.platform_status.clone(),
            onboarded: r.onboarded,
            purged_at: parse_opt_ts(r.purged_at.as_deref()),
            offboarding_id: r.offboarding_id.clone().filter(|s| !s.is_empty()),
        });
        let answer = PlatformState {
            platform_id: case.answer.platform_id.clone(),
            client: None,
            status: case.answer.status.clone(),
            enabled: case.answer.enabled,
            entitled_at: parse_opt_ts(case.answer.entitled_at.as_deref()),
            offboarding: case
                .answer
                .offboarding
                .as_ref()
                .map(|o| PlatformOffboarding {
                    id: o.id.clone(),
                    announced_at: seroni_core::parse_instant(&o.announced_at).unwrap(),
                    offboard_date: seroni_core::parse_instant(&o.offboard_date).unwrap(),
                    claimed_at: None,
                }),
            revision: case.answer.revision,
        };

        let got = decide(row.as_ref(), &answer, case.found, case.adopt);
        let want_to = (!case.expect.to.is_empty())
            .then(|| case.expect.to.parse::<ClientState>().expect("valid state"));
        let want = TransitionDecision {
            change: case.expect.change,
            to: want_to,
            event: (!case.expect.event.is_empty()).then(|| match case.expect.event.as_str() {
                "onboarding-started" => "onboarding-started",
                "suspended" => "suspended",
                "resumed" => "resumed",
                "offboarding-started" => "offboarding-started",
                "offboarding-cancelled" => "offboarding-cancelled",
                other => panic!("unexpected vector event '{other}'"),
            }),
            start: (!case.expect.start.is_empty()).then(|| match case.expect.start.as_str() {
                "onboard" => "onboard",
                "suspend" => "suspend",
                "resume" => "resume",
                other => panic!("unexpected vector start '{other}'"),
            }),
            export: case.expect.export,
            timer: case.expect.timer,
            cleanup: case.expect.cleanup,
            fresh: case.expect.fresh,
            failure: (!case.expect.failure.is_empty()).then(|| {
                match case.expect.failure.as_str() {
                    "GONE_WITHOUT_OFFBOARDING" => "GONE_WITHOUT_OFFBOARDING",
                    "IDENTIFIER_REUSED" => "IDENTIFIER_REUSED",
                    other => panic!("unexpected vector failure '{other}'"),
                }
            }),
            refused: case.expect.refused,
            stale: case.expect.stale,
        };

        assert_eq!(
            got, want,
            "transition vector '{}' failed:\n  got:  {got:?}\n  want: {want:?}",
            case.name
        );
    }
}

#[derive(Deserialize)]
struct GateVectorsFile {
    cases: Vec<GateVectorCase>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GateVectorCase {
    name: String,
    state: ClientState,
    open_to_held: bool,
    operator: bool,
    expect: GateExpect,
}

#[derive(Deserialize)]
struct GateExpect {
    http: GateHttpExpect,
    dispatch: GateDispatchExpect,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GateHttpExpect {
    status: u16,
    code: String,
    retry_after_seconds: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GateDispatchExpect {
    outcome: String,
    delay_seconds: u64,
}

#[test]
fn gate_vectors_100_percent() {
    let raw = fs::read_to_string(repo_root().join("conformance/client-lifecycle/gate.json"))
        .expect("read gate.json");
    let file: GateVectorsFile = serde_json::from_str(&raw).expect("parse gate.json");
    assert!(
        file.cases.len() >= 12,
        "expected >= 12 gate cases, got {}",
        file.cases.len()
    );

    for case in &file.cases {
        let http_refusal = http_verdict(case.state, case.operator, case.open_to_held);
        let (status, code, retry_secs) = match http_refusal {
            None => (0_u16, "", 0_u64),
            Some(r) => (r.status, r.code, r.retry_after.map_or(0, |d| d.as_secs())),
        };
        assert_eq!(
            (status, code, retry_secs),
            (
                case.expect.http.status,
                case.expect.http.code.as_str(),
                case.expect.http.retry_after_seconds,
            ),
            "gate HTTP vector '{}' failed",
            case.name
        );

        let (admission, _) = dispatch_verdict(case.state, Duration::from_secs(15 * 60));
        let (outcome, delay_secs) = match admission {
            Admission::Admit => ("run", 0_u64),
            Admission::Hold(d) => ("defer", d.as_secs()),
            Admission::Drop => ("ack", 0_u64),
            Admission::Refuse(_) => ("reject", 0_u64),
        };
        assert_eq!(
            (outcome, delay_secs),
            (
                case.expect.dispatch.outcome.as_str(),
                case.expect.dispatch.delay_seconds,
            ),
            "gate dispatch vector '{}' failed",
            case.name
        );
    }
}

#[tokio::test]
async fn end_to_end_postgres_client_lifecycle_conformance() {
    let pg = seroni_test::postgres().await.unwrap();
    let test_db = pg.fresh_database().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let yaml = format!(
        "database:\n  default: main\n  instances:\n    main:\n      url: \"{}\"\n",
        test_db.url
    );
    fs::write(dir.path().join("application.yaml"), yaml).unwrap();

    let clock = Arc::new(ManualClock::starting_at(t0()));
    let env_pairs = BTreeMap::from([("APP_ENV", "test"), ("LONGRUN_REPAIR_INTERVAL", "0s")]);

    let mut app = AppBuilder::new(AppName::of(APP))
        .config_dir(dir.path())
        .clock(clock.clone())
        .environment(Environment::from_pairs(env_pairs));

    let db_decl = app.module(DatabaseModule);
    app.module(PartitionsMigrationModule);
    app.module(OutboxModule);
    let lr_decl = app.module(LongRunModule::new());
    let cl_decl = app.module(
        ClientLifecycleModule::new()
            .export_permission(Permission::new("orders:client:export:read").unwrap()),
    );

    let store = MemoryStore::new().create("exports", "test").await.unwrap();
    let stores = ObjectStores::single("exports", store.clone());

    struct Rig {
        db: Db,
        parts: PartitionManager,
        runs: LongRuns,
        registry: ClientRegistry,
        client: TestClient,
        req_ctx: Arc<Mutex<Option<Context>>>,
        platform: ClientLifecycleTestPlatform,
    }

    let configured = app.configure().await.unwrap();
    let slot: Arc<Mutex<Option<Rig>>> = Arc::new(Mutex::new(None));
    let out = Arc::clone(&slot);
    let clock_c = Arc::clone(&clock);
    let stores_c = stores.clone();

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
            parts
                .run_pass(PassTrigger::Manual, Some("conformance"))
                .await
                .map_err(|e| StartupError::of(Some("partitions"), None, e.to_string()))?;

            let runs = lr_decl
                .builder()
                .db(db.clone())
                .partitions(&parts)
                .with_object_stores(stores_c.clone())
                .build(boot)?;

            let registry = cl_decl
                .builder()
                .db(db.clone())
                .long_runs(runs.clone())
                .export_store(stores_c.clone(), "exports")
                .purge_prefix("exports", |c| format!("clients/{c}/uploads/"))
                .build(boot)
                .await?;

            let platform = ClientLifecycleTestPlatform::new(
                registry.clone(),
                runs.clone(),
                db.clone(),
                clock_c.clone(),
                APP,
            )?;

            let mut router = Router::new();
            let req_ctx: Arc<Mutex<Option<Context>>> = Arc::new(Mutex::new(None));
            let ctx_ref = Arc::clone(&req_ctx);
            router.context_resolver(Arc::new(move |_| {
                let c = ctx_ref.lock().unwrap().clone();
                Box::pin(
                    async move { c.ok_or_else(|| HttpError::unauthenticated("no test context")) },
                )
            }));
            router.client_gate(registry.gate());

            // Regular application route (gated for suspended/offboarding clients).
            router.route(
                Method::GET,
                "/api/orders",
                Arc::new(|_req| {
                    Box::pin(async {
                        seroni_http::json_response(StatusCode::OK, &json!({"ok": true}))
                    })
                }),
                RouteOptions::new().require_context(),
            );
            registry.mount(&mut router);

            let recvs = Arc::new(Receivers::new(ReceiverConfig {
                prefix: "/fc".to_owned(),
                subscription_target_base_url: Some("https://orders.test".to_owned()),
                application: ApplicationCode::new(APP).unwrap(),
                gate: SignatureGate::new(
                    Some(Secret::new(SECRET.to_owned())),
                    None,
                    true,
                    clock_c.clone(),
                ),
                principal: Arc::new(|| {
                    Box::pin(async { Ok(PrincipalId::new("svc_orders").unwrap()) })
                }),
                dispatch_timeout: Duration::from_secs(25),
                job_default_timeout: Duration::from_secs(300),
                job_lock_lease: Duration::from_secs(30),
                completion_retry_delay: Duration::from_millis(100),
                lock: None,
                completion_reporter: None,
            }));
            let _lr_defs = serve_long_runs(&recvs, APP, &runs)?;
            let cl_defs = serve_client_lifecycle(&recvs, APP, platform.source(), &registry)?;
            assert_eq!(cl_defs.subscription.code, LIFECYCLE_SUBSCRIPTION);
            assert_eq!(cl_defs.subscription.event_types, vec![ANNOUNCEMENT_TYPE]);
            assert_eq!(cl_defs.event_types.len(), 14);

            // Gated application webhook on default endpoint.
            on_dispatch_gated(
                &recvs,
                &registry,
                "orders:sales:order:created",
                Arc::new(|_cx, _del| Box::pin(async { Ok(DispatchResult::Ack) })),
            )
            .map_err(|e| StartupError::of(Some("flowcatalyst"), None, e))?;
            recvs.mount(&mut router);

            let dispatcher = router
                .build(DispatcherConfig::default())
                .map_err(|ps| StartupError::of(Some("http"), None, ps.join("; ")))?;
            let client = TestClient::new(dispatcher);

            *out.lock().unwrap() = Some(Rig {
                db,
                parts,
                runs,
                registry,
                client,
                req_ctx,
                platform,
            });
            Ok(())
        })
        .await
        .unwrap();

    let Rig {
        db,
        parts,
        runs: _runs,
        registry,
        client,
        req_ctx,
        mut platform,
    } = slot.lock().unwrap().take().unwrap();

    // Register onboarding, export, and purge hooks with retention accounting.
    let order_log = Arc::new(Mutex::new(Vec::<String>::new()));
    let log_onb = Arc::clone(&order_log);
    registry
        .on_onboard::<(), _>("seed-defaults", move |_step| {
            let log = Arc::clone(&log_onb);
            Box::pin(async move {
                log.lock().unwrap().push("onboard".to_owned());
                Ok(HookOutcome::done(1))
            })
        })
        .unwrap();
    registry
        .on_export::<(), _>("orders-export", |step| {
            Box::pin(async move {
                step.write("orders.json", "application/json", br#"[{"id":"o1"}]"#)
                    .await?;
                Ok(HookOutcome::done(1))
            })
        })
        .unwrap();
    let keep_until = t0() + SignedDuration::from_hours(365 * 24);
    let log_purge = Arc::clone(&order_log);
    registry
        .on_purge::<(), _>("invoices", move |_step| {
            let log = Arc::clone(&log_purge);
            Box::pin(async move {
                log.lock().unwrap().push("purge:invoices".to_owned());
                Ok(HookOutcome::done(5)
                    .with_kept(Kept::new(2, "invoices-7y", keep_until))
                    .remaining(2))
            })
        })
        .unwrap();

    let acme = ClientId::new("acme").unwrap();
    let acme_user = Context::new(acme.clone())
        .with_principal(PrincipalId::new("usr_1").unwrap())
        .with_permissions([Permission::new("orders:client:export:read").unwrap()]);
    let acme_op = Context::new(acme.clone())
        .with_principal(PrincipalId::new("usr_op").unwrap())
        .with_tier(TIER_ANCHOR);

    // 1. Platform serves acme; deliver signed announcement via POST /fc/dispatch/client-lifecycle.
    let pid = platform.serve(&acme);
    platform.drop_announcements();
    let ann_delivery = TestDelivery {
        job_id: "job_ann_1".to_owned(),
        event_type: ANNOUNCEMENT_TYPE.to_owned(),
        client_header: None,
        body: json!({
            "id": "job_ann_1",
            "type": ANNOUNCEMENT_TYPE,
            "attemptNumber": 1,
            "data": { "clientId": pid }
        })
        .to_string(),
    };
    let resp = deliver_to(&client, SECRET, clock.now(), ENDPOINT_NAME, &ann_delivery)
        .await
        .unwrap();
    assert_eq!(resp.status, StatusCode::OK);
    assert_eq!(resp.json::<Value>().unwrap()["ack"], json!(true));

    // Client is ONBOARDING -> HTTP returns 503 CLIENT_NOT_READY with Retry-After: 5.
    *req_ctx.lock().unwrap() = Some(acme_user.clone());
    let resp = client.send(Request::new(Method::GET, "/api/orders")).await;
    assert_eq!(resp.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(resp.headers.get("retry-after").unwrap(), "5");
    assert_eq!(resp.json::<Value>().unwrap()["error"], "CLIENT_NOT_READY");

    // Finish onboarding run -> client becomes ACTIVE and serves HTTP requests.
    platform.run().await.unwrap();
    assert_eq!(
        registry.state(&acme).await.unwrap().unwrap().state,
        ClientState::Active
    );
    let resp = client.send(Request::new(Method::GET, "/api/orders")).await;
    assert_eq!(resp.status, StatusCode::OK);

    // 2. Suspend client -> ordinary HTTP gets 403 CLIENT_SUSPENDED, operator bypasses, gated dispatch defers 900s.
    platform.suspend(&acme);
    platform.run().await.unwrap();
    let resp = client.send(Request::new(Method::GET, "/api/orders")).await;
    assert_eq!(resp.status, StatusCode::FORBIDDEN);
    assert_eq!(resp.json::<Value>().unwrap()["error"], "CLIENT_SUSPENDED");

    *req_ctx.lock().unwrap() = Some(acme_op.clone());
    let resp = client.send(Request::new(Method::GET, "/api/orders")).await;
    assert_eq!(resp.status, StatusCode::OK);

    let app_delivery = TestDelivery {
        job_id: "job_ord_1".to_owned(),
        event_type: "orders:sales:order:created".to_owned(),
        client_header: Some(format!("{pid}:acme")),
        body: json!({
            "id": "job_ord_1",
            "type": "orders:sales:order:created",
            "attemptNumber": 1,
            "clientCode": "acme",
            "data": {}
        })
        .to_string(),
    };
    let resp = deliver_to(&client, SECRET, clock.now(), "", &app_delivery)
        .await
        .unwrap();
    assert_eq!(resp.status, StatusCode::OK);
    let body: Value = resp.json().unwrap();
    assert_eq!(body["ack"], json!(false));
    assert_eq!(body["delaySeconds"], json!(900));

    // 3. Offboard acme (60 days out) -> export runs and is readable on open_to_held_clients route.
    store
        .put("clients/acme/uploads/doc.txt", b"hello")
        .await
        .unwrap();
    let off_date = clock.now() + SignedDuration::from_hours(60 * 24);
    let off_id = platform.offboard(&acme, off_date);
    platform.run().await.unwrap();

    *req_ctx.lock().unwrap() = Some(acme_user.clone());
    let resp = client
        .send(Request::new(Method::GET, "/api/client-export"))
        .await;
    assert_eq!(resp.status, StatusCode::OK);
    let exp: ExportView = resp.json().unwrap();
    assert_eq!(exp.files.len(), 1);
    assert_eq!(exp.files[0].name, "orders.json");

    // 4. Advance clock past purge_at (offboard_date - 72h) -> ensure partitions for new date -> timer fires -> claim -> purge -> proof -> report.
    clock.advance(SignedDuration::from_hours(58 * 24));
    parts
        .run_pass(PassTrigger::Manual, Some("advance"))
        .await
        .unwrap();
    platform.run().await.unwrap();

    let row = registry.state(&acme).await.unwrap().unwrap();
    assert_eq!(row.state, ClientState::Purged);
    assert_eq!(platform.claims(), vec![off_id.clone()]);
    assert_eq!(platform.reports().len(), 1);
    assert!(
        store
            .get("clients/acme/uploads/doc.txt")
            .await
            .unwrap()
            .is_none()
    );

    let proofs = registry.proofs(&acme).await.unwrap();
    assert_eq!(proofs.len(), 1);
    assert_eq!(proofs[0].offboarding_id, off_id);
    assert!(proofs[0].reported_at.is_some());
    let inv_hook = proofs[0]
        .hooks
        .iter()
        .find(|h| h.name == "invoices")
        .unwrap();
    assert_eq!(inv_hook.count, 5);
    assert_eq!(inv_hook.kept, 2);
    assert_eq!(inv_hook.basis, "invoices-7y");
    assert_eq!(inv_hook.remaining, 2);

    // Purged client gets 403 CLIENT_CLOSED even on open_to_held_clients and even for an operator.
    *req_ctx.lock().unwrap() = Some(acme_op);
    let resp = client
        .send(Request::new(Method::GET, "/api/client-export"))
        .await;
    assert_eq!(resp.status, StatusCode::FORBIDDEN);
    assert_eq!(resp.json::<Value>().unwrap()["error"], "CLIENT_CLOSED");

    // Verify lifecycle events were emitted to outbox_messages.
    let purged_events: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox_messages WHERE type = 'EVENT' AND payload LIKE $1",
    )
    .bind(format!("%{}%", event_type(APP, "purged")))
    .fetch_one(db.pool())
    .await
    .unwrap();
    assert_eq!(purged_events, 1);
}
