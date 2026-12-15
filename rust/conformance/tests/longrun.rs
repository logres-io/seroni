//! Conformance tests for `seroni-longrun` (`docs/contracts/long-running-operations.md`):
//! - Byte-for-byte parity of `V0001__create_long_runs.sql` with Go (`go/longrun/migrations/`).
//! - Partition declaration parity (`fw_long_runs`, weekly, by `run` id, lookahead 4).
//! - End-to-end PostgreSQL lifecycle conformance (start inside `UseCases::run`, multi-step
//!   checkpointing, `Ended` event shape, signed `POST /fc/dispatch/long-runs` delivery, HTTP
//!   access control & `404` isolation, and overdue repair + `fw_longrun_repaired_total`).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use http::{Method, StatusCode};
use jiff::{SignedDuration, Timestamp};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use seroni_core::config::Environment;
use seroni_core::metrics::Metrics;
use seroni_core::{
    AppBuilder, AppName, ApplicationCode, Boot, ClientId, Clock, Context, Declarations, Ids,
    ManualClock, Module, ModuleId, Permission, PrincipalId, Secret, ServiceError, StartupError,
};
use seroni_db::{DatabaseModule, Databases, Db};
use seroni_http::{DispatcherConfig, HttpError, Request, Router, TestClient};
use seroni_logres::{
    ReceiverConfig, Receivers, SignatureGate, TestDelivery, deliver_to, serve_long_runs,
};
use seroni_longrun::testing::LongRunTestPlatform;
use seroni_longrun::{
    CODE_LIMIT, CODE_TIMED_OUT, ENDPOINT_NAME, Ended, Kind, LongRunModule, LongRuns, Progress,
    RunView, State, StepOutcome, TABLE_NAME, ended_type, migration_set, table,
};
use seroni_partitions::{Interval, PartitionKey, PartitionManager, PassTrigger};
use seroni_usecase::{
    Authorized, ConflictPolicy, DomainEvent, ErrorKind, EventMetadata, EventType, Grant,
    ModuleStep, OutboxModule, Plan, UseCase, UseCaseError, UseCaseName, UseCases, Valid,
};

const APP: &str = "orders";
const SECRET: &str = "conformance-longrun-webhook-secret-9876";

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

#[derive(Debug, Clone, Serialize)]
struct ExportStarted {
    run_id: String,
    #[serde(skip)]
    meta: EventMetadata,
}

impl DomainEvent for ExportStarted {
    const TYPE: EventType = EventType::of("orders:exports:export:started");

    fn metadata(&self) -> &EventMetadata {
        &self.meta
    }
}

struct StartExport {
    clock: Arc<ManualClock>,
    ids: Ids,
    runs: LongRuns,
    kind: Kind<ExportParams, ExportCp, ExportRes>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ExportParams {
    pages: i32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct ExportCp {
    page: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct ExportRes {
    rows: i32,
}

impl UseCase for StartExport {
    const NAME: UseCaseName = UseCaseName::of("start-export");
    type Command = ExportParams;
    type Event = ExportStarted;

    fn conflict_policy(&self) -> ConflictPolicy {
        ConflictPolicy::Fail
    }

    async fn authorize(
        &self,
        _ctx: &Context,
        _cmd: Valid<'_, Self::Command>,
    ) -> Result<Grant, UseCaseError> {
        Ok(Grant::allowed())
    }

    async fn execute<'a>(
        &'a self,
        ctx: &'a Context,
        cmd: Authorized<'a, Self::Command>,
        _db: &'a Db,
    ) -> Result<Plan<'a, Self::Event>, UseCaseError> {
        let started = self.runs.start(ctx, &self.kind, &cmd)?;
        let run_id = started.id().to_owned();
        let step: ModuleStep<'static> = started.step();
        let meta = EventMetadata::new(
            self.ids.generate(),
            ExportStarted::TYPE,
            &run_id,
            self.clock.now(),
            ctx,
        );
        Ok(Plan::emit(ExportStarted { run_id, meta }).and_step(step))
    }
}

#[test]
fn migration_sql_matches_go_byte_for_byte() {
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
    let go_path = repo_root.join("go/longrun/migrations/V0001__create_long_runs.sql");
    let rust_path =
        repo_root.join("rust/crates/seroni-longrun/migrations/V0001__create_long_runs.sql");

    let go_bytes = fs::read(&go_path).expect("read Go migration");
    let rust_bytes = fs::read(&rust_path).expect("read Rust migration");
    assert_eq!(
        rust_bytes, go_bytes,
        "rust/crates/seroni-longrun/migrations/V0001__create_long_runs.sql must match Go byte-for-byte"
    );

    let set = migration_set();
    assert_eq!(set.files().len(), 1);
    assert_eq!(set.files()[0].name(), "V0001__create_long_runs.sql");
    assert_eq!(
        set.files()[0].bytes(),
        go_bytes.as_slice(),
        "embedded migration_set() bytes must match Go byte-for-byte"
    );

    let managed = table(SignedDuration::from_hours(90 * 24));
    assert_eq!(managed.table, TABLE_NAME);
    assert_eq!(managed.interval, Interval::Week);
    assert_eq!(managed.key, PartitionKey::by_id("run"));
    assert_eq!(managed.lookahead, 4);
    assert_eq!(managed.retention, Some(Duration::from_secs(90 * 24 * 3600)));
}

#[tokio::test]
async fn end_to_end_postgres_lifecycle_conformance() {
    let pg = seroni_test::postgres().await.unwrap();
    let test_db = pg.fresh_database().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let yaml = format!(
        "database:\n  default: main\n  instances:\n    main:\n      url: \"{}\"\n",
        test_db.url
    );
    fs::write(dir.path().join("application.yaml"), yaml).unwrap();

    let clock = Arc::new(ManualClock::starting_at(t0()));
    let env_pairs = BTreeMap::from([
        ("APP_ENV", "test"),
        ("LONGRUN_REPAIR_INTERVAL", "0s"),
        ("LONGRUN_REPAIR_GRACE", "10m"),
    ]);

    let mut app = AppBuilder::new(AppName::of(APP))
        .config_dir(dir.path())
        .clock(clock.clone())
        .environment(Environment::from_pairs(env_pairs));

    let db_decl = app.module(DatabaseModule);
    app.module(PartitionsMigrationModule);
    app.module(OutboxModule);
    let lr_decl = app.module(
        LongRunModule::new()
            .read_all(Permission::new("orders:admin:long-runs:read").unwrap())
            .cancel_all(Permission::new("orders:admin:long-runs:cancel").unwrap()),
    );

    struct ConformanceRig {
        db: Db,
        ids: Ids,
        runs: LongRuns,
        usecases: UseCases,
        client: TestClient,
        metrics: Metrics,
        req_ctx: Arc<Mutex<Option<Context>>>,
    }

    let configured = app.configure().await.unwrap();
    let state_slot: Arc<Mutex<Option<ConformanceRig>>> = Arc::new(Mutex::new(None));
    let out = Arc::clone(&state_slot);
    let clock_c = Arc::clone(&clock);

    let _built = configured
        .build(async move |boot: &mut Boot| {
            let dbs = Databases::connect(boot, &db_decl).await?;
            dbs.migrate(boot).await?;
            let db = dbs.default_db().unwrap().clone();

            let parts = PartitionManager::new(
                db.clone(),
                vec![table(SignedDuration::from_hours(90 * 24))],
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
                .build(boot)?;

            let mut router = Router::new();
            let req_ctx: Arc<Mutex<Option<Context>>> = Arc::new(Mutex::new(None));
            let ctx_ref = Arc::clone(&req_ctx);
            router.context_resolver(Arc::new(move |_| {
                let c = ctx_ref.lock().unwrap().clone();
                Box::pin(
                    async move { c.ok_or_else(|| HttpError::unauthenticated("no test context")) },
                )
            }));
            runs.mount(&mut router);

            let recvs = Arc::new(Receivers::new(ReceiverConfig {
                prefix: "/fc".to_owned(),
                subscription_target_base_url: Some("https://orders.example.test".to_owned()),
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
            let defs = serve_long_runs(&recvs, APP, &runs)?;
            assert_eq!(defs.event_types.len(), 1);
            assert_eq!(defs.event_types[0].code, ended_type(APP));
            recvs.mount(&mut router);

            let dispatcher = router
                .build(DispatcherConfig::default())
                .map_err(|ps| StartupError::of(Some("http"), None, ps.join("; ")))?;
            let client = TestClient::new(dispatcher);
            let usecases = UseCases::build(boot, &dbs)?;
            let metrics = boot.metrics().clone();
            let ids = boot.ids().clone();

            *out.lock().unwrap() = Some(ConformanceRig {
                db,
                ids,
                runs,
                usecases,
                client,
                metrics,
                req_ctx,
            });
            Ok(())
        })
        .await
        .unwrap();

    let ConformanceRig {
        db,
        ids,
        runs,
        usecases,
        client,
        metrics,
        req_ctx,
    } = state_slot.lock().unwrap().take().unwrap();

    let kind = Kind::<ExportParams, ExportCp, ExportRes>::new("orders-export")
        .max_concurrent(1)
        .timeout(Duration::from_secs(60));
    runs.handle(kind.clone(), |step| {
        Box::pin(async move {
            let next_page = step.checkpoint.page + 1;
            if next_page < step.params.pages {
                Ok(StepOutcome::cont(
                    ExportCp { page: next_page },
                    Progress::new(i64::from(next_page), i64::from(step.params.pages)),
                ))
            } else {
                Ok(StepOutcome::done(ExportRes {
                    rows: next_page * 100,
                }))
            }
        })
    })
    .unwrap();

    let uc = StartExport {
        clock: Arc::clone(&clock),
        ids,
        runs: runs.clone(),
        kind: kind.clone(),
    };

    let acme = Context::new(ClientId::new("acme").unwrap())
        .with_principal(PrincipalId::new("usr_alice").unwrap())
        .with_application(ApplicationCode::new(APP).unwrap());
    let beta_admin = Context::new(ClientId::new("beta").unwrap())
        .with_principal(PrincipalId::new("usr_bob").unwrap())
        .with_permissions([
            Permission::new("orders:admin:long-runs:read").unwrap(),
            Permission::new("orders:admin:long-runs:cancel").unwrap(),
        ]);

    // 1. Start atomically inside UseCases::run.
    let run1 = usecases
        .run(&uc, &acme, ExportParams { pages: 3 })
        .await
        .unwrap()
        .event()
        .unwrap()
        .run_id
        .clone();

    // Concurrent limit enforced inside UseCases::run.
    let err = usecases
        .run(&uc, &acme, ExportParams { pages: 1 })
        .await
        .unwrap_err();
    assert_eq!(err.kind(), ErrorKind::BusinessRule);
    assert_eq!(err.code(), CODE_LIMIT);

    // Cross-client HTTP read returns 404 even with read_all + cancel_all.
    *req_ctx.lock().unwrap() = Some(beta_admin);
    assert_eq!(
        client
            .send(Request::new(Method::GET, &format!("/api/long-runs/{run1}")))
            .await
            .status,
        StatusCode::NOT_FOUND
    );

    // 2. Deliver signed job through POST /fc/dispatch/long-runs.
    let job_json: String = sqlx::query_scalar(
        "SELECT payload FROM outbox_messages WHERE type = 'DISPATCH_JOB' ORDER BY id LIMIT 1",
    )
    .fetch_one(db.pool())
    .await
    .unwrap();
    let delivery = TestDelivery::of_job(&job_json).unwrap();
    let resp = deliver_to(&client, SECRET, clock.now(), ENDPOINT_NAME, &delivery)
        .await
        .unwrap();
    assert_eq!(resp.status, StatusCode::OK);
    assert_eq!(resp.json::<Value>().unwrap()["ack"], json!(true));

    // Verify run completed with 3 steps and small result.
    *req_ctx.lock().unwrap() = Some(acme.clone());
    let view: RunView = client
        .send(Request::new(Method::GET, &format!("/api/long-runs/{run1}")))
        .await
        .json()
        .unwrap();
    assert_eq!(view.state, State::Succeeded);
    assert_eq!(view.steps, 3);
    assert_eq!(view.result, Some(json!({"rows": 300})));

    // 3. Verify Ended event in outbox_messages matches contract §10a.
    let ended_payload: String = sqlx::query_scalar(
        "SELECT payload FROM outbox_messages WHERE type = 'EVENT' AND payload LIKE '%long-run:run:ended%'",
    )
    .fetch_one(db.pool())
    .await
    .unwrap();
    let env: Value = serde_json::from_str(&ended_payload).unwrap();
    assert_eq!(env["type"], "orders:long-run:run:ended");
    assert_eq!(env["source"], "orders:long-run");
    assert_eq!(env["subject"], format!("long-run.run.{run1}"));
    assert_eq!(env["messageGroup"], format!("long-run:run:{run1}"));
    assert_eq!(env["clientCode"], "acme");
    let ended: Ended = serde_json::from_str(env["data"].as_str().unwrap()).unwrap();
    assert_eq!(ended.id, run1);
    assert_eq!(ended.kind, "orders-export");
    assert_eq!(ended.state, State::Succeeded);
    assert_eq!(ended.error_code, None);
    assert_eq!(ended.started_by.as_deref(), Some("usr_alice"));

    // 4. Verify overdue repair + fw_longrun_repaired_total.
    let run2 = usecases
        .run(&uc, &acme, ExportParams { pages: 2 })
        .await
        .unwrap()
        .event()
        .unwrap()
        .run_id
        .clone();
    // Advance past timeout (60s) + grace (10m) without delivering jobs.
    clock.advance(SignedDuration::from_secs(700));
    assert_eq!(runs.repair().await.unwrap(), 1);
    let r2_view = runs.view(&acme, &run2).await.unwrap();
    assert_eq!(r2_view.state, State::Failed);
    assert_eq!(r2_view.error.unwrap().code, CODE_TIMED_OUT);

    let repaired_metric = metrics
        .snapshot()
        .families()
        .iter()
        .find(|f| f.name == "fw_longrun_repaired_total")
        .and_then(|f| f.samples.first())
        .map_or(0.0, |s| s.value);
    assert_eq!(repaired_metric, 1.0);

    // 5. Verify LongRunTestPlatform also drives a run cleanly.
    let run3 = usecases
        .run(&uc, &acme, ExportParams { pages: 2 })
        .await
        .unwrap()
        .event()
        .unwrap()
        .run_id
        .clone();
    let mut plat = LongRunTestPlatform::new(runs.clone(), db.clone(), clock.clone());
    plat.run().await.unwrap();
    let r3_view = runs.view(&acme, &run3).await.unwrap();
    assert_eq!(r3_view.state, State::Succeeded);
    assert_eq!(r3_view.result, Some(json!({"rows": 200})));
}
