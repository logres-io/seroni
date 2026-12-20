//! Comprehensive unit and PostgreSQL integration tests for `seroni-longrun`
//! (`docs/contracts/long-running-operations.md`).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use http::header::{CACHE_CONTROL, CONTENT_DISPOSITION, LOCATION, REFERRER_POLICY};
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
use seroni_db::{DatabaseModule, Databases, Db, Reader};
use seroni_http::{DispatcherConfig, HttpError, Request, Router, TestClient};
use seroni_locks::{Locks, MemoryLockStore};
use seroni_logres::{
    ReceiverConfig, Receivers, SignatureGate, TestDelivery, deliver_to, serve_long_runs,
};
use seroni_longrun::testing::LongRunTestPlatform;
use seroni_longrun::{
    AUDIT_ENTITY_TYPE, CODE_CHECKPOINT_TOO_LARGE, CODE_LIMIT, CODE_MAX_STEPS_EXCEEDED,
    CODE_PARAMS_TOO_LARGE, CODE_RESULT_TOO_LARGE, CODE_STEP_FAILED, CODE_TIMED_OUT, Delivery,
    ENDPOINT_NAME, Ended, Kind, LOCAL_TARGET, ListOptions, LongRunModule, LongRunPushes, LongRuns,
    Progress, RESULT_LINK_EXPIRY, ResultObject, RunPage, RunView, StartError, State, StepError,
    StepOutcome, TABLE_NAME, any_topic_pattern, ended_type, job_code_pattern,
    long_runs_definitions, object_key, object_prefix, operation_specs, own_topic_pattern, table,
};
use seroni_objectstore::{MemoryStore, ObjectStores, ObjectStoresModule};
use seroni_partitions::{Interval, PartitionKey, PartitionManager, PassTrigger};
use seroni_push::PushModule;
use seroni_usecase::{
    Authorized, DomainEvent, ErrorCode, ErrorKind, EventMetadata, EventType, Grant, ModuleStep,
    OutboxModule, Plan, UseCase, UseCaseError, UseCaseName, UseCases, Valid,
};
use sqlx::Row;

const APP_CODE: &str = "orders";
const BASE_URL: &str = "https://orders.example.test";
const READ_ALL: &str = "orders:admin:long-runs:read";
const CANCEL_ALL: &str = "orders:admin:long-runs:cancel";
const WEBHOOK_SECRET: &str = "test-signing-secret-longrun-1234";

fn t0() -> Timestamp {
    "2026-12-07T10:00:00Z".parse().unwrap()
}

fn client_id(code: &str) -> ClientId {
    ClientId::new(code).unwrap()
}

fn principal_id(id: &str) -> PrincipalId {
    PrincipalId::new(id).unwrap()
}

fn perm(p: &str) -> Permission {
    Permission::new(p).unwrap()
}

fn user_ctx(client: &str, user: &str, perms: &[&str]) -> Context {
    Context::new(client_id(client))
        .with_principal(principal_id(user))
        .with_application(ApplicationCode::new(APP_CODE).unwrap())
        .with_permissions(perms.iter().map(|p| perm(p)))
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
struct RunRequested {
    run_id: String,
    #[serde(skip)]
    meta: EventMetadata,
}

impl DomainEvent for RunRequested {
    const TYPE: EventType = EventType::of("orders:exports:export:requested");

    fn metadata(&self) -> &EventMetadata {
        &self.meta
    }
}

struct StartRunUseCase<F> {
    clock: Arc<ManualClock>,
    ids: Ids,
    f: F,
}

impl<F> UseCase for StartRunUseCase<F>
where
    F: Fn(&Context) -> Result<(String, Vec<ModuleStep<'static>>), UseCaseError> + Send + Sync,
{
    const NAME: UseCaseName = UseCaseName::of("start-long-run");
    type Command = ();
    type Event = RunRequested;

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
        _cmd: Authorized<'a, Self::Command>,
        _db: &'a Reader<'_>,
    ) -> Result<Plan<'a, Self::Event>, UseCaseError> {
        let (run_id, steps) = (self.f)(ctx)?;
        let meta = EventMetadata::new(
            self.ids.generate(),
            RunRequested::TYPE,
            &run_id,
            self.clock.now(),
            ctx,
        );
        let mut plan = Plan::emit(RunRequested { run_id, meta });
        for s in steps {
            plan = plan.and_step(s);
        }
        Ok(plan)
    }
}

#[derive(Default)]
struct RigOpts {
    env: Vec<(String, String)>,
    base_path: Option<String>,
    no_table: bool,
    with_stores: bool,
    signed_results: bool,
    with_pushes: bool,
    with_locks: bool,
    empty_locks: bool,
    local_delivery: bool,
    serve_receiver: bool,
}

struct Rig {
    clock: Arc<ManualClock>,
    ids: Ids,
    db: Db,
    runs: LongRuns,
    usecases: UseCases,
    client: TestClient,
    metrics: Metrics,
    stores: Option<ObjectStores>,
    receivers: Option<Arc<Receivers>>,
    current_ctx: Arc<Mutex<Option<Context>>>,
}

impl Rig {
    async fn start_via_usecase<P, C, R>(
        &self,
        cx: &Context,
        kind: &Kind<P, C, R>,
        params: &P,
    ) -> Result<String, UseCaseError>
    where
        P: Serialize + Clone + Send + Sync + 'static,
        C: 'static,
        R: 'static,
    {
        let runs = self.runs.clone();
        let kind = kind.clone();
        let params = params.clone();
        let uc = StartRunUseCase {
            clock: Arc::clone(&self.clock),
            ids: self.ids.clone(),
            f: move |c: &Context| {
                let started = runs.start(c, &kind, &params)?;
                Ok((started.id().to_owned(), vec![started.step()]))
            },
        };
        let committed = self.usecases.run(&uc, cx, ()).await?;
        Ok(committed.event().unwrap().run_id.clone())
    }

    fn platform(&self) -> LongRunTestPlatform {
        LongRunTestPlatform::new(self.runs.clone(), self.db.clone(), self.clock.clone())
    }

    fn set_request_context(&self, cx: Option<Context>) {
        *self.current_ctx.lock().unwrap() = cx;
    }

    async fn read_ended_events(&self) -> Vec<(String, Ended, Value)> {
        let rows =
            sqlx::query("SELECT id, payload FROM outbox_messages WHERE type = 'EVENT' ORDER BY id")
                .fetch_all(self.db.pool())
                .await
                .unwrap();
        let mut out = Vec::new();
        for row in rows {
            let payload_str: String = row.try_get("payload").unwrap();
            let envelope: Value = serde_json::from_str(&payload_str).unwrap();
            let ev_type = envelope["type"].as_str().unwrap_or("");
            if ev_type.ends_with(":long-run:run:ended") {
                let data_str = envelope["data"].as_str().unwrap();
                let ended: Ended = serde_json::from_str(data_str).unwrap();
                out.push((ev_type.to_owned(), ended, envelope));
            }
        }
        out
    }

    fn metric_value(&self, name: &str, label_vals: &[&str]) -> f64 {
        let snap = self.metrics.snapshot();
        snap.families()
            .iter()
            .find(|f| f.name == name)
            .and_then(|f| {
                f.samples.iter().find(|s| {
                    s.label_values
                        .iter()
                        .map(String::as_str)
                        .eq(label_vals.iter().copied())
                })
            })
            .map_or(0.0, |s| s.value)
    }
}

async fn try_rig(opts: RigOpts) -> Result<Rig, StartupError> {
    let pg = seroni_test::postgres().await.unwrap();
    let test_db = pg.fresh_database().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let yaml = format!(
        "database:\n  default: main\n  instances:\n    main:\n      url: \"{}\"\n",
        test_db.url
    );
    fs::write(dir.path().join("application.yaml"), yaml).unwrap();
    let clock = Arc::new(ManualClock::starting_at(t0()));

    let mut env_pairs: BTreeMap<String, String> = BTreeMap::from([
        ("APP_ENV".to_owned(), "test".to_owned()),
        ("LONGRUN_REPAIR_INTERVAL".to_owned(), "0s".to_owned()),
        (
            "PUSH_TICKET_KEY".to_owned(),
            "test-key:5BgJptHbkz4uIeRqgLz3Ws_38Ovwi1uCpSdyW45yMdc".to_owned(),
        ),
    ]);
    if opts.signed_results {
        env_pairs.insert(
            "OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL".to_owned(),
            BASE_URL.to_owned(),
        );
    }
    for (k, v) in opts.env {
        env_pairs.insert(k, v);
    }

    let mut app = AppBuilder::new(AppName::of(APP_CODE))
        .config_dir(dir.path())
        .clock(clock.clone())
        .environment(Environment::from_pairs(
            env_pairs
                .iter()
                .map(|(k, v)| (k.as_str(), v.as_str()))
                .collect::<Vec<_>>(),
        ));

    let push_decl = opts.with_pushes.then(|| {
        app.module(
            PushModule::new(APP_CODE)
                .topic(&own_topic_pattern(APP_CODE), &[])
                .topic(&any_topic_pattern(APP_CODE), &[READ_ALL]),
        )
    });
    let db_decl = app.module(DatabaseModule);
    app.module(PartitionsMigrationModule);
    app.module(OutboxModule);
    let os_decl = app.module(ObjectStoresModule);
    let mut lr_mod = LongRunModule::new()
        .read_all(perm(READ_ALL))
        .cancel_all(perm(CANCEL_ALL));
    if let Some(bp) = opts.base_path {
        lr_mod = lr_mod.base_path(bp);
    }
    let lr_decl = app.module(lr_mod);

    let configured = app.configure().await?;
    let slot: Arc<Mutex<Option<Rig>>> = Arc::new(Mutex::new(None));
    let out = Arc::clone(&slot);
    let clock_c = Arc::clone(&clock);

    let _built = configured
        .build(async move |boot: &mut Boot| {
            let dbs = Databases::connect(boot, &db_decl).await?;
            dbs.migrate(boot).await?;
            let db = dbs.default_db().unwrap().clone();

            let tables = if opts.no_table {
                Vec::new()
            } else {
                vec![table(SignedDuration::from_hours(90 * 24))]
            };
            let parts = PartitionManager::new(db.clone(), tables, clock_c.clone())
                .map_err(|e| StartupError::of(Some("partitions"), None, e.to_string()))?;
            if !opts.no_table {
                parts
                    .run_pass(PassTrigger::Manual, Some("test"))
                    .await
                    .map_err(|e| StartupError::of(Some("partitions"), None, e.to_string()))?;
            }

            let stores = if opts.with_stores {
                let s = ObjectStores::builder()
                    .declared(os_decl)
                    .store("exports", MemoryStore::new())
                    .default_store("exports")
                    .build(boot)
                    .await?;
                Some(s)
            } else {
                None
            };

            let pushes = match &push_decl {
                Some(d) => Some(d.build(boot, &dbs)?),
                None => None,
            };

            let mut builder = lr_decl.builder().db(db.clone()).partitions(&parts);
            if let Some(ref s) = stores {
                builder = builder.with_object_stores(s.clone());
            }
            if opts.signed_results {
                builder = builder.with_signed_results();
            }
            if let Some(ref p) = pushes {
                builder = builder.with_pushes(LongRunPushes::new(p));
            }
            if opts.with_locks {
                let locks = Locks::single("local", Arc::new(MemoryLockStore::new()));
                builder = builder.with_locks(locks);
            } else if opts.empty_locks {
                let locks = Locks::builder().build().await?;
                builder = builder.with_locks(locks);
            }
            if opts.local_delivery {
                builder = builder.with_local_delivery();
            }

            let runs = builder.build(boot)?;

            let mut router = Router::new();
            let current_ctx: Arc<Mutex<Option<Context>>> = Arc::new(Mutex::new(None));
            let ctx_ref = Arc::clone(&current_ctx);
            router.context_resolver(Arc::new(move |_req| {
                let ctx = ctx_ref.lock().unwrap().clone();
                Box::pin(
                    async move { ctx.ok_or_else(|| HttpError::unauthenticated("no test context")) },
                )
            }));
            runs.mount(&mut router);

            let receivers = if opts.serve_receiver {
                let cfg = ReceiverConfig {
                    prefix: "/fc".to_owned(),
                    subscription_target_base_url: Some(BASE_URL.to_owned()),
                    application: ApplicationCode::new(APP_CODE).unwrap(),
                    gate: SignatureGate::new(
                        Some(Secret::new(WEBHOOK_SECRET.to_owned())),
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
                };
                let recvs = Arc::new(Receivers::new(cfg));
                let _defs = serve_long_runs(&recvs, APP_CODE, &runs)?;
                recvs.mount(&mut router);
                Some(recvs)
            } else if !opts.local_delivery {
                runs.deliver_to(APP_CODE, &format!("{BASE_URL}/fc/dispatch/{ENDPOINT_NAME}"))?;
                None
            } else {
                None
            };

            let dispatcher = router
                .build(DispatcherConfig::default())
                .map_err(|ps| StartupError::of(Some("http"), None, ps.join("; ")))?;
            let client = TestClient::new(dispatcher);

            let usecases = UseCases::build(boot, &dbs)?;
            let metrics = boot.metrics().clone();
            let ids = boot.ids().clone();

            *out.lock().unwrap() = Some(Rig {
                clock: clock_c,
                ids,
                db,
                runs,
                usecases,
                client,
                metrics,
                stores,
                receivers,
                current_ctx,
            });
            Ok(())
        })
        .await?;

    Ok(slot.lock().unwrap().take().unwrap())
}

// ---- Unit tests --------------------------------------------------------------------------------

#[test]
fn unit_helpers_and_constants_match_contract() {
    let acme = client_id("acme");
    assert_eq!(object_prefix(&acme), "long-runs/acme/");
    assert_eq!(
        object_key(&acme, "run_0123456789ABC", "export.csv"),
        "long-runs/acme/run_0123456789ABC/export.csv"
    );
    assert_eq!(ended_type("orders"), "orders:long-run:run:ended");
    assert_eq!(job_code_pattern("orders"), "orders:long-run:*");
    assert_eq!(
        own_topic_pattern("orders"),
        "orders:long-run:{principal}:{run}"
    );
    assert_eq!(any_topic_pattern("orders"), "orders:long-run:{owner}:{run}");

    let defs = long_runs_definitions("orders");
    assert_eq!(defs.event_types.len(), 1);
    assert_eq!(defs.event_types[0].code, "orders:long-run:run:ended");

    assert!(!State::Queued.is_terminal());
    assert!(!State::Running.is_terminal());
    assert!(State::Succeeded.is_terminal());
    assert!(State::Failed.is_terminal());
    assert!(State::Cancelled.is_terminal());
    assert_eq!("RUNNING".parse::<State>().unwrap(), State::Running);
    assert!("BOGUS".parse::<State>().is_err());

    let t = table(SignedDuration::from_hours(30 * 24));
    assert_eq!(t.table, TABLE_NAME);
    assert_eq!(t.interval, Interval::Week);
    assert_eq!(t.key, PartitionKey::by_id("run"));
    assert_eq!(t.lookahead, 4);
    assert_eq!(t.retention, Some(Duration::from_secs(30 * 24 * 3600)));

    let k = Kind::<(), (), ()>::new("bulk-export")
        .max_concurrent(5)
        .timeout(Duration::from_secs(300))
        .step_attempts(3)
        .max_steps(50)
        .idempotent(true);
    assert_eq!(k.name(), "bulk-export");
    assert_eq!(k.get_max_active(), 5);
    assert_eq!(k.get_time_limit(), Duration::from_secs(300));
    assert_eq!(k.get_step_attempts(), 3);
    assert_eq!(k.get_max_steps(), Some(50));
    assert!(k.is_idempotent());

    let (get_op, list_op, cancel_op) = operation_specs("/api");
    assert_eq!(get_op.id, "getLongRun");
    assert_eq!(list_op.id, "listLongRuns");
    assert_eq!(cancel_op.id, "cancelLongRun");
}

// ---- PostgreSQL integration tests --------------------------------------------------------------

#[tokio::test]
async fn startup_refuses_missing_partition_table_and_invalid_options() {
    let err = try_rig(RigOpts {
        no_table: true,
        ..RigOpts::default()
    })
    .await
    .err()
    .expect("must fail without fw_long_runs registered in PartitionManager");
    assert!(err.to_string().contains("fw_long_runs"), "{err}");

    let err = try_rig(RigOpts {
        base_path: Some("/api/".to_owned()),
        ..RigOpts::default()
    })
    .await
    .err()
    .expect("trailing slash base path must be refused");
    assert!(err.to_string().contains("base path"), "{err}");

    let err = try_rig(RigOpts {
        signed_results: true,
        with_stores: false,
        ..RigOpts::default()
    })
    .await
    .err()
    .expect("signed_results without object_stores must be refused");
    assert!(err.to_string().contains("with_object_stores"), "{err}");

    let err = try_rig(RigOpts {
        local_delivery: true,
        env: vec![("APP_ENV".to_owned(), "prod".to_owned())],
        ..RigOpts::default()
    })
    .await
    .err()
    .expect("local_delivery outside local/test must be refused");
    assert!(err.to_string().contains("with_local_delivery"), "{err}");

    let err = try_rig(RigOpts {
        local_delivery: true,
        serve_receiver: true,
        ..RigOpts::default()
    })
    .await
    .err()
    .expect("local_delivery beside platform receiver must be refused");
    assert!(err.to_string().contains("with_local_delivery"), "{err}");

    let err = try_rig(RigOpts {
        empty_locks: true,
        env: vec![("LONGRUN_REPAIR_INTERVAL".to_owned(), "1h".to_owned())],
        ..RigOpts::default()
    })
    .await
    .err()
    .expect("with_locks without default lock must be refused");
    assert!(err.to_string().contains("with_locks"), "{err}");
}

#[tokio::test]
async fn handle_rejects_invalid_kind_and_duplicate_registration() {
    let rig = try_rig(RigOpts::default()).await.unwrap();
    let bad_name = Kind::<(), (), ()>::new("Bad_Name");
    assert!(
        rig.runs
            .handle(bad_name, |_| Box::pin(async { Ok(StepOutcome::done(())) }))
            .is_err()
    );
    let bad_limits = Kind::<(), (), ()>::new("good-name")
        .max_active(0)
        .time_limit(Duration::from_secs(10))
        .step_attempts(99)
        .max_steps(0);
    let err = rig
        .runs
        .handle(bad_limits, |_| {
            Box::pin(async { Ok(StepOutcome::done(())) })
        })
        .unwrap_err();
    assert_eq!(err.problems().len(), 4, "{err}");

    let valid = Kind::<(), (), ()>::new("export-orders");
    rig.runs
        .handle(valid.clone(), |_| {
            Box::pin(async { Ok(StepOutcome::done(())) })
        })
        .unwrap();
    let dup = rig
        .runs
        .handle(valid, |_| Box::pin(async { Ok(StepOutcome::done(())) }))
        .unwrap_err();
    assert!(dup.to_string().contains("handled twice"), "{dup}");
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct BatchParams {
    total: i32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct BatchCheckpoint {
    cursor: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct BatchResult {
    written: i32,
}

#[tokio::test]
async fn multistep_checkpointing_rollback_safety_and_handover() {
    let rig = try_rig(RigOpts {
        // Force hand-over after every step to verify dispatch_seq + duplicate suppression.
        env: vec![("LONGRUN_DELIVERY_BUDGET".to_owned(), "0s".to_owned())],
        ..RigOpts::default()
    })
    .await
    .unwrap();

    sqlx::query(
        "CREATE TABLE work_log (id SERIAL PRIMARY KEY, run_id TEXT NOT NULL, item INT NOT NULL)",
    )
    .execute(rig.db.pool())
    .await
    .unwrap();

    let kind =
        Kind::<BatchParams, BatchCheckpoint, BatchResult>::new("batch-import").step_attempts(3);
    let fail_once = Arc::new(AtomicI32::new(0));
    let fail_once_c = Arc::clone(&fail_once);

    rig.runs
        .handle(kind.clone(), move |step| {
            let fail_once = Arc::clone(&fail_once_c);
            Box::pin(async move {
                let next_item = step.checkpoint.cursor + 1;
                sqlx::query("INSERT INTO work_log (run_id, item) VALUES ($1, $2)")
                    .bind(&step.run_id)
                    .bind(next_item)
                    .execute(step.tx.conn())
                    .await
                    .map_err(|e| Box::new(e) as StepError)?;

                // Fail transiently once on item 2 AFTER writing to work_log; rollback must undo it!
                if next_item == 2 && fail_once.fetch_add(1, Ordering::SeqCst) == 0 {
                    return Err(Box::new(io::Error::other("transient downstream blip")) as _);
                }

                if next_item >= step.params.total {
                    return Ok(StepOutcome::done(BatchResult { written: next_item }));
                }

                Ok(StepOutcome::cont(
                    BatchCheckpoint { cursor: next_item },
                    Progress::new(i64::from(next_item), i64::from(step.params.total))
                        .with_label(format!("item {next_item}")),
                ))
            })
        })
        .unwrap();

    let cx = user_ctx("acme", "usr_ann", &[]);
    let run_id = rig
        .start_via_usecase(&cx, &kind, &BatchParams { total: 3 })
        .await
        .unwrap();

    // Immediately after start: QUEUED, 2 outbox dispatch jobs (work seq=1 + deadline timer).
    let mut plat = rig.platform();
    let initial_jobs = plat.jobs().await.unwrap();
    assert_eq!(initial_jobs.len(), 2);
    assert_eq!(
        initial_jobs[0].delivery,
        Delivery {
            run: run_id.clone(),
            seq: 1,
            deadline: false
        }
    );
    assert_eq!(
        initial_jobs[0].message_group.as_deref(),
        Some(run_id.as_str())
    );
    assert_eq!(
        initial_jobs[1].delivery,
        Delivery {
            run: run_id.clone(),
            seq: 0,
            deadline: true
        }
    );
    assert_eq!(initial_jobs[1].message_group, None);

    // Run until the transient failure on item 2 schedules a retry after backoff (5s).
    let delivered = plat.run().await.unwrap();
    assert!(delivered >= 2);

    let mid = rig.runs.view(&cx, &run_id).await.unwrap();
    assert_eq!(mid.state, State::Running);
    assert_eq!(mid.steps, 1);
    assert_eq!(mid.step_failures, Some(1));
    assert!(mid.next_attempt_at.is_some());
    assert_eq!(mid.progress.done, 1);
    assert_eq!(mid.progress.total, 3);
    assert_eq!(mid.progress.detail, Some(json!({"label": "item 1"})));

    // Confirm item 2's rolled-back insert is NOT in work_log!
    let count_mid: i64 = sqlx::query_scalar("SELECT count(*) FROM work_log WHERE run_id = $1")
        .bind(&run_id)
        .fetch_one(rig.db.pool())
        .await
        .unwrap();
    assert_eq!(count_mid, 1);

    // Re-delivering stale seq=1 is safely acknowledged without touching state.
    let stale_disp = rig
        .runs
        .deliver(
            &plat.context(&initial_jobs[0]),
            Delivery {
                run: run_id.clone(),
                seq: 1,
                deadline: false,
            },
        )
        .await
        .unwrap();
    assert!(stale_disp.is_ack());

    // Advance clock past 5s retry backoff and finish the remaining steps.
    rig.clock.advance(SignedDuration::from_secs(6));
    plat.run().await.unwrap();

    let final_view = rig.runs.view(&cx, &run_id).await.unwrap();
    assert_eq!(final_view.state, State::Succeeded);
    assert_eq!(final_view.steps, 3);
    assert_eq!(final_view.progress.done, 3);
    assert_eq!(final_view.progress.total, 3);
    assert_eq!(final_view.result, Some(json!({"written": 3})));
    assert!(!final_view.can_cancel);

    // Exactly 3 items written (1, 2, 3) — no duplicates from the rolled-back attempt!
    let items: Vec<i32> =
        sqlx::query_scalar("SELECT item FROM work_log WHERE run_id = $1 ORDER BY item")
            .bind(&run_id)
            .fetch_all(rig.db.pool())
            .await
            .unwrap();
    assert_eq!(items, vec![1, 2, 3]);

    // Ended event emitted once with no params/checkpoint/result.
    let ended = rig.read_ended_events().await;
    assert_eq!(ended.len(), 1);
    assert_eq!(ended[0].0, "orders:long-run:run:ended");
    assert_eq!(ended[0].1.id, run_id);
    assert_eq!(ended[0].1.kind, "batch-import");
    assert_eq!(ended[0].1.state, State::Succeeded);
    assert_eq!(ended[0].1.error_code, None);
    assert_eq!(ended[0].1.started_by.as_deref(), Some("usr_ann"));
    assert!(ended[0].1.started_at.is_some());
    let data_str = ended[0].2["data"].as_str().unwrap();
    assert!(!data_str.contains("written"));
    assert!(!data_str.contains("cursor"));
    assert!(!data_str.contains("total"));

    // Metrics recorded.
    assert_eq!(
        rig.metric_value("fw_longrun_started_total", &["batch-import"]),
        1.0
    );
    assert_eq!(
        rig.metric_value("fw_longrun_finished_total", &["batch-import", "SUCCEEDED"]),
        1.0
    );
    assert_eq!(
        rig.metric_value("fw_longrun_steps_total", &["batch-import", "error"]),
        1.0
    );
    assert_eq!(
        rig.metric_value("fw_longrun_steps_total", &["batch-import", "succeeded"]),
        1.0
    );
}

#[tokio::test]
async fn transient_exhaustion_vs_terminal_fail_vs_panic_and_limits() {
    let rig = try_rig(RigOpts::default()).await.unwrap();

    // 1. Transient failure exhausts step_attempts -> STEP_FAILED.
    let retry_kind = Kind::<(), (), ()>::new("always-err").step_attempts(2);
    rig.runs
        .handle(retry_kind.clone(), |_| {
            Box::pin(async { Err(Box::new(io::Error::other("db timeout")) as _) })
        })
        .unwrap();

    // 2. Terminal StepOutcome::Fail -> immediate FAILED, no retry, caller-visible message.
    let fail_kind = Kind::<(), (), ()>::new("terminal-fail").step_attempts(5);
    rig.runs
        .handle(fail_kind.clone(), |_| {
            Box::pin(async {
                Ok(StepOutcome::fail(
                    ErrorCode::of("INVALID_CSV"),
                    "Column 3 is missing.",
                ))
            })
        })
        .unwrap();

    // 3. Panic inside step -> caught, counted as attempt, fails on exhaustion.
    let panic_kind = Kind::<(), (), ()>::new("panicker").step_attempts(1);
    rig.runs
        .handle(panic_kind.clone(), |_| {
            Box::pin(async {
                panic!("boom inside step");
            })
        })
        .unwrap();

    // 4. Max steps cap exceeded -> MAX_STEPS_EXCEEDED.
    let max_steps_kind = Kind::<(), (), ()>::new("capped").max_steps(2);
    rig.runs
        .handle(max_steps_kind.clone(), |step| {
            Box::pin(async move {
                Ok(StepOutcome::cont(
                    (),
                    Progress::new(i64::from(step.number + 1), 10),
                ))
            })
        })
        .unwrap();

    // 5. Oversized checkpoint & oversized result.
    let big_cp_kind = Kind::<(), String, ()>::new("big-cp");
    rig.runs
        .handle(big_cp_kind.clone(), |_| {
            Box::pin(async { Ok(StepOutcome::cont("x".repeat(70_000), Progress::new(1, 2))) })
        })
        .unwrap();

    let big_res_kind = Kind::<(), (), String>::new("big-res");
    rig.runs
        .handle(big_res_kind.clone(), |_| {
            Box::pin(async { Ok(StepOutcome::done("y".repeat(70_000))) })
        })
        .unwrap();

    let cx = user_ctx("acme", "usr_ann", &[]);
    let mut plat = rig.platform();

    // Transient retry exhaustion
    let r1 = rig.start_via_usecase(&cx, &retry_kind, &()).await.unwrap();
    plat.run().await.unwrap();
    let v1 = rig.runs.view(&cx, &r1).await.unwrap();
    assert_eq!(v1.state, State::Running);
    assert_eq!(v1.step_failures, Some(1));
    rig.clock.advance(SignedDuration::from_secs(10));
    plat.run().await.unwrap();
    let v1 = rig.runs.view(&cx, &r1).await.unwrap();
    assert_eq!(v1.state, State::Failed);
    assert_eq!(v1.error.as_ref().unwrap().code, CODE_STEP_FAILED);
    // Internal error text ("db timeout") must never leak into RunView.
    assert!(!v1.error.as_ref().unwrap().message.contains("db timeout"));

    // Terminal Fail (no retry)
    let r2 = rig.start_via_usecase(&cx, &fail_kind, &()).await.unwrap();
    plat.run().await.unwrap();
    let v2 = rig.runs.view(&cx, &r2).await.unwrap();
    assert_eq!(v2.state, State::Failed);
    assert_eq!(v2.error.as_ref().unwrap().code, "INVALID_CSV");
    assert_eq!(v2.error.as_ref().unwrap().message, "Column 3 is missing.");

    // Panic
    let r3 = rig.start_via_usecase(&cx, &panic_kind, &()).await.unwrap();
    plat.run().await.unwrap();
    let v3 = rig.runs.view(&cx, &r3).await.unwrap();
    assert_eq!(v3.state, State::Failed);
    assert_eq!(v3.error.as_ref().unwrap().code, CODE_STEP_FAILED);

    // Max steps
    let r4 = rig
        .start_via_usecase(&cx, &max_steps_kind, &())
        .await
        .unwrap();
    plat.run().await.unwrap();
    let v4 = rig.runs.view(&cx, &r4).await.unwrap();
    assert_eq!(v4.state, State::Failed);
    assert_eq!(v4.error.as_ref().unwrap().code, CODE_MAX_STEPS_EXCEEDED);

    // Checkpoint too large
    let r5 = rig.start_via_usecase(&cx, &big_cp_kind, &()).await.unwrap();
    plat.run().await.unwrap();
    assert_eq!(
        rig.runs.view(&cx, &r5).await.unwrap().error.unwrap().code,
        CODE_CHECKPOINT_TOO_LARGE
    );

    // Result too large
    let r6 = rig
        .start_via_usecase(&cx, &big_res_kind, &())
        .await
        .unwrap();
    plat.run().await.unwrap();
    assert_eq!(
        rig.runs.view(&cx, &r6).await.unwrap().error.unwrap().code,
        CODE_RESULT_TOO_LARGE
    );

    // Params too large refused before DB transaction
    let big_params_kind = Kind::<String, (), ()>::new("big-params");
    rig.runs
        .handle(big_params_kind.clone(), |_| {
            Box::pin(async { Ok(StepOutcome::done(())) })
        })
        .unwrap();
    let err = rig
        .runs
        .start(&cx, &big_params_kind, &"z".repeat(70_000))
        .unwrap_err();
    match err {
        StartError::UseCase(u) => {
            assert_eq!(u.kind(), ErrorKind::Validation);
            assert_eq!(u.code(), CODE_PARAMS_TOO_LARGE);
        }
        other @ (StartError::UnknownKind(_)
        | StartError::NoDeliverer
        | StartError::SerializeParams { .. }) => {
            panic!("expected UseCase validation error, got {other:?}");
        }
    }
}

#[tokio::test]
async fn concurrent_limit_cancellation_and_deadline_timeout() {
    let rig = try_rig(RigOpts {
        env: vec![("LONGRUN_DELIVERY_BUDGET".to_owned(), "0s".to_owned())],
        ..RigOpts::default()
    })
    .await
    .unwrap();

    let kind = Kind::<(), i32, ()>::new("slow-job")
        .max_concurrent(1)
        .timeout(Duration::from_secs(120));
    rig.runs
        .handle(kind.clone(), |step| {
            Box::pin(async move {
                Ok(StepOutcome::cont(
                    step.checkpoint + 1,
                    Progress::new(i64::from(step.checkpoint + 1), 10),
                ))
            })
        })
        .unwrap();

    let acme_ann = user_ctx("acme", "usr_ann", &[]);
    let beta_bob = user_ctx("beta", "usr_bob", &[]);

    let r1 = rig.start_via_usecase(&acme_ann, &kind, &()).await.unwrap();
    // Second concurrent run for acme fails with BUSINESS_RULE / LONG_RUN_LIMIT.
    let limit_err = rig
        .start_via_usecase(&acme_ann, &kind, &())
        .await
        .unwrap_err();
    assert_eq!(limit_err.kind(), ErrorKind::BusinessRule);
    assert_eq!(limit_err.code(), CODE_LIMIT);
    assert_eq!(
        limit_err.details().get("kind").map(String::as_str),
        Some("slow-job")
    );
    assert_eq!(
        limit_err.details().get("limit").map(String::as_str),
        Some("1")
    );

    // Different client has its own independent limit.
    let r_beta = rig.start_via_usecase(&beta_bob, &kind, &()).await.unwrap();

    // Cancel acme's run before delivery -> worker sees mark and transitions to CANCELLED.
    let cancelled_view = rig.runs.cancel(&acme_ann, &r1).await.unwrap();
    assert!(cancelled_view.cancel_requested);
    assert!(!cancelled_view.can_cancel);
    assert_eq!(cancelled_view.state, State::Queued);

    let mut plat = rig.platform();
    // Deliver acme's seq=1 job only.
    let jobs = plat.jobs().await.unwrap();
    let acme_work = jobs
        .iter()
        .find(|j| j.delivery.run == r1 && !j.delivery.deadline)
        .unwrap()
        .clone();
    plat.deliver(&acme_work).await.unwrap();

    let after_cancel = rig.runs.view(&acme_ann, &r1).await.unwrap();
    assert_eq!(after_cancel.state, State::Cancelled);
    assert!(after_cancel.finished_at.is_some());

    // Now acme can start another run because r1 is terminal.
    let r2 = rig.start_via_usecase(&acme_ann, &kind, &()).await.unwrap();

    // Advance clock past deadline (120s) and deliver beta's deadline timer -> TIMED_OUT!
    rig.clock.advance(SignedDuration::from_secs(121));
    let jobs = plat.jobs().await.unwrap();
    let beta_deadline = jobs
        .iter()
        .find(|j| j.delivery.run == r_beta && j.delivery.deadline)
        .unwrap()
        .clone();
    plat.deliver(&beta_deadline).await.unwrap();

    let beta_view = rig.runs.view(&beta_bob, &r_beta).await.unwrap();
    assert_eq!(beta_view.state, State::Failed);
    assert_eq!(beta_view.error.as_ref().unwrap().code, CODE_TIMED_OUT);

    // Delivering r2's work job past deadline also fails it as TIMED_OUT without running step 0.
    let r2_work = jobs
        .iter()
        .find(|j| j.delivery.run == r2 && !j.delivery.deadline)
        .unwrap()
        .clone();
    plat.deliver(&r2_work).await.unwrap();
    let r2_view = rig.runs.view(&acme_ann, &r2).await.unwrap();
    assert_eq!(r2_view.state, State::Failed);
    assert_eq!(r2_view.error.as_ref().unwrap().code, CODE_TIMED_OUT);

    let ended = rig.read_ended_events().await;
    assert_eq!(ended.len(), 3);
    assert!(
        ended
            .iter()
            .any(|(_, e, _)| e.id == r1 && e.state == State::Cancelled && e.error_code.is_none())
    );
    assert!(ended.iter().any(|(_, e, _)| e.id == r_beta
        && e.state == State::Failed
        && e.error_code.as_deref() == Some(CODE_TIMED_OUT)));
    assert!(ended.iter().any(|(_, e, _)| e.id == r2
        && e.state == State::Failed
        && e.error_code.as_deref() == Some(CODE_TIMED_OUT)));
}

#[tokio::test]
async fn http_routes_permissions_cross_client_404_list_and_accepted() {
    let rig = try_rig(RigOpts::default()).await.unwrap();
    let kind = Kind::<(), (), ()>::new("report-gen").max_concurrent(5);
    rig.runs
        .handle(kind.clone(), |_| {
            Box::pin(async { Ok(StepOutcome::done(())) })
        })
        .unwrap();

    let ann = user_ctx("acme", "usr_ann", &[]);
    let other_same_client = user_ctx("acme", "usr_eve", &[]);
    let reader_all = user_ctx("acme", "usr_auditor", &[READ_ALL]);
    let admin_all = user_ctx("acme", "usr_admin", &[READ_ALL, CANCEL_ALL]);
    let other_client_admin = user_ctx("beta", "usr_beta_admin", &[READ_ALL, CANCEL_ALL]);

    let r1 = rig.start_via_usecase(&ann, &kind, &()).await.unwrap();
    rig.clock.advance(SignedDuration::from_millis(5));
    let r2 = rig.start_via_usecase(&ann, &kind, &()).await.unwrap();

    // accepted() helper returns 202 Accepted + Location header + JSON RunView.
    let acc_resp = rig.runs.accepted(&ann, &r1).await.unwrap();
    assert_eq!(acc_resp.status(), StatusCode::ACCEPTED);
    assert_eq!(
        acc_resp.headers().get(LOCATION).unwrap().to_str().unwrap(),
        format!("/api/long-runs/{r1}")
    );

    // 1. Starter can GET (canCancel=true) and cancel.
    rig.set_request_context(Some(ann.clone()));
    let resp = rig
        .client
        .send(Request::new(Method::GET, &format!("/api/long-runs/{r1}")))
        .await;
    assert_eq!(resp.status, StatusCode::OK);
    let view: RunView = resp.json().unwrap();
    assert_eq!(view.id, r1);
    assert!(view.can_cancel);

    // 2. Same client, different user without read_all -> 404 on GET and 404 on POST /cancel.
    rig.set_request_context(Some(other_same_client.clone()));
    assert_eq!(
        rig.client
            .send(Request::new(Method::GET, &format!("/api/long-runs/{r1}")))
            .await
            .status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        rig.client
            .send(Request::new(
                Method::POST,
                &format!("/api/long-runs/{r1}/cancel")
            ))
            .await
            .status,
        StatusCode::NOT_FOUND
    );

    // 3. Another client -> ALWAYS 404 even with read_all + cancel_all!
    rig.set_request_context(Some(other_client_admin));
    assert_eq!(
        rig.client
            .send(Request::new(Method::GET, &format!("/api/long-runs/{r1}")))
            .await
            .status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        rig.client
            .send(Request::new(
                Method::POST,
                &format!("/api/long-runs/{r1}/cancel")
            ))
            .await
            .status,
        StatusCode::NOT_FOUND
    );

    // 4. Reader with read_all (no cancel_all): GET -> 200 (canCancel=false), cancel -> 403!
    rig.set_request_context(Some(reader_all.clone()));
    let resp = rig
        .client
        .send(Request::new(Method::GET, &format!("/api/long-runs/{r1}")))
        .await;
    assert_eq!(resp.status, StatusCode::OK);
    let rv: RunView = resp.json().unwrap();
    assert!(!rv.can_cancel);
    assert_eq!(
        rig.client
            .send(Request::new(
                Method::POST,
                &format!("/api/long-runs/{r1}/cancel")
            ))
            .await
            .status,
        StatusCode::FORBIDDEN
    );

    // 5. Admin with read_all + cancel_all: GET -> canCancel=true, cancel -> 200!
    rig.set_request_context(Some(admin_all));
    let resp = rig
        .client
        .send(Request::new(Method::GET, &format!("/api/long-runs/{r1}")))
        .await;
    assert!(resp.json::<RunView>().unwrap().can_cancel);
    let cancel_resp = rig
        .client
        .send(Request::new(
            Method::POST,
            &format!("/api/long-runs/{r1}/cancel"),
        ))
        .await;
    assert_eq!(cancel_resp.status, StatusCode::OK);
    let cv: RunView = cancel_resp.json().unwrap();
    assert!(cv.cancel_requested);
    assert!(!cv.can_cancel);

    // 6. List: own runs newest-first with pagination; all=true without read_all -> 403.
    rig.set_request_context(Some(ann.clone()));
    let p1: RunPage = rig
        .client
        .send(Request::new(Method::GET, "/api/long-runs?limit=1"))
        .await
        .json()
        .unwrap();
    assert_eq!(p1.items.len(), 1);
    assert_eq!(p1.items[0].id, r2);
    let cursor = p1.next_cursor.expect("expected nextCursor");
    let p2: RunPage = rig
        .client
        .send(Request::new(
            Method::GET,
            &format!("/api/long-runs?limit=1&after={cursor}"),
        ))
        .await
        .json()
        .unwrap();
    assert_eq!(p2.items.len(), 1);
    assert_eq!(p2.items[0].id, r1);
    assert_eq!(p2.next_cursor, None);

    // all=true without read_all -> 403.
    assert_eq!(
        rig.client
            .send(Request::new(Method::GET, "/api/long-runs?all=true"))
            .await
            .status,
        StatusCode::FORBIDDEN
    );
    // all=true with read_all -> 200.
    rig.set_request_context(Some(reader_all));
    let all_page: RunPage = rig
        .client
        .send(Request::new(Method::GET, "/api/long-runs?all=true"))
        .await
        .json()
        .unwrap();
    assert_eq!(all_page.items.len(), 2);

    // Direct list via Rust API matches.
    let list_res = rig
        .runs
        .list(
            &ann,
            ListOptions {
                kind: Some("report-gen".to_owned()),
                state: Some(State::Queued),
                ..ListOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(list_res.items.len(), 2);
}

#[tokio::test]
async fn signed_result_303_redirect_and_proxied_result_download() {
    // Part A: with_signed_results -> 303 See Other to fresh 1-minute signed URL.
    let rig = try_rig(RigOpts {
        with_stores: true,
        signed_results: true,
        ..RigOpts::default()
    })
    .await
    .unwrap();

    let stores = rig.stores.clone().unwrap();
    let kind = Kind::<(), (), ()>::new("csv-export");
    rig.runs
        .handle(kind.clone(), move |step| {
            let stores = stores.clone();
            Box::pin(async move {
                let key = object_key(step.cx.client(), &step.run_id, "orders.csv");
                let body = b"id,total\n1,42\n";
                stores
                    .get("exports")
                    .unwrap()
                    .put_object(&key, body, "text/csv")
                    .await
                    .map_err(|e| Box::new(e) as StepError)?;
                Ok(StepOutcome::done_with_object(
                    (),
                    ResultObject::new("exports", key, i64::try_from(body.len()).unwrap())
                        .with_filename("orders.csv")
                        .with_content_type("text/csv"),
                ))
            })
        })
        .unwrap();

    let ann = user_ctx("acme", "usr_ann", &[]);
    let run_id = rig.start_via_usecase(&ann, &kind, &()).await.unwrap();
    let mut plat = rig.platform();
    plat.run().await.unwrap();

    // View exposes href, never store or key.
    let view = rig.runs.view(&ann, &run_id).await.unwrap();
    let ro = view.result_object.as_ref().expect("resultObject present");
    assert_eq!(ro.file_name.as_deref(), Some("orders.csv"));
    assert_eq!(ro.content_type.as_deref(), Some("text/csv"));
    assert_eq!(ro.bytes, 14);
    assert_eq!(
        ro.href.as_deref(),
        Some(format!("/api/long-runs/{run_id}/result").as_str())
    );
    let view_json = serde_json::to_string(&view).unwrap();
    assert!(!view_json.contains("long-runs/acme/"));

    // Unauthorized caller gets 404 on /result.
    rig.set_request_context(Some(user_ctx("beta", "usr_bob", &[READ_ALL])));
    assert_eq!(
        rig.client
            .send(Request::new(
                Method::GET,
                &format!("/api/long-runs/{run_id}/result")
            ))
            .await
            .status,
        StatusCode::NOT_FOUND
    );

    // Starter gets 303 See Other with fresh signed URL + security headers.
    rig.set_request_context(Some(ann.clone()));
    let resp = rig
        .client
        .send(Request::new(
            Method::GET,
            &format!("/api/long-runs/{run_id}/result"),
        ))
        .await;
    assert_eq!(resp.status, StatusCode::SEE_OTHER);
    let loc = resp.header(LOCATION.as_str()).expect("Location header");
    assert!(loc.starts_with(BASE_URL), "signed url: {loc}");
    assert!(loc.contains("orders.csv"), "download name in url: {loc}");
    assert_eq!(
        resp.header(CACHE_CONTROL.as_str()),
        Some("private, no-store")
    );
    assert_eq!(resp.header(REFERRER_POLICY.as_str()), Some("no-referrer"));
    assert_eq!(RESULT_LINK_EXPIRY, Duration::from_secs(60));

    // If the object is deleted from the store, /result answers 404 (never redirects to store 404).
    let key = object_key(ann.client(), &run_id, "orders.csv");
    rig.stores
        .as_ref()
        .unwrap()
        .get("exports")
        .unwrap()
        .delete(&key)
        .await
        .unwrap();
    let gone = rig
        .client
        .send(Request::new(
            Method::GET,
            &format!("/api/long-runs/{run_id}/result"),
        ))
        .await;
    assert_eq!(gone.status, StatusCode::NOT_FOUND);

    // Part B: without with_signed_results -> streams bytes directly with attachment disposition.
    let rig_plain = try_rig(RigOpts {
        with_stores: true,
        signed_results: false,
        ..RigOpts::default()
    })
    .await
    .unwrap();
    let stores_p = rig_plain.stores.clone().unwrap();
    rig_plain
        .runs
        .handle(kind.clone(), move |step| {
            let stores = stores_p.clone();
            Box::pin(async move {
                let key = object_key(step.cx.client(), &step.run_id, "report.txt");
                stores
                    .get("exports")
                    .unwrap()
                    .put_object(&key, b"hello", "text/plain")
                    .await
                    .map_err(|e| Box::new(e) as StepError)?;
                Ok(StepOutcome::done_with_object(
                    (),
                    ResultObject::new("exports", key, 5)
                        .with_filename("report.txt")
                        .with_content_type("text/plain"),
                ))
            })
        })
        .unwrap();
    let r_plain = rig_plain.start_via_usecase(&ann, &kind, &()).await.unwrap();
    rig_plain.platform().run().await.unwrap();
    rig_plain.set_request_context(Some(ann));
    let dl = rig_plain
        .client
        .send(Request::new(
            Method::GET,
            &format!("/api/long-runs/{r_plain}/result"),
        ))
        .await;
    assert_eq!(dl.status, StatusCode::OK);
    assert_eq!(dl.text(), "hello");
    assert_eq!(
        dl.header(CONTENT_DISPOSITION.as_str()),
        Some("attachment; filename=\"report.txt\"")
    );
    assert_eq!(dl.header(CACHE_CONTROL.as_str()), Some("private, no-store"));
}

#[tokio::test]
async fn push_notifications_and_throttling() {
    let rig = try_rig(RigOpts {
        with_pushes: true,
        ..RigOpts::default()
    })
    .await
    .unwrap();

    let clock = Arc::clone(&rig.clock);
    let kind = Kind::<(), i32, String>::new("push-demo");
    rig.runs
        .handle(kind.clone(), move |step| {
            let clock = Arc::clone(&clock);
            Box::pin(async move {
                match step.checkpoint {
                    0 => {
                        // Same second as RUNNING push -> throttled!
                        Ok(StepOutcome::cont(1, Progress::new(1, 3)))
                    }
                    1 => {
                        // Advance past 1s progress-interval -> pushed!
                        clock.advance(SignedDuration::from_secs(2));
                        Ok(StepOutcome::cont(2, Progress::new(2, 3)))
                    }
                    _ => Ok(StepOutcome::done("secret-result".to_owned())),
                }
            })
        })
        .unwrap();

    let ann = user_ctx("acme", "usr_ann", &[]);
    let run_id = rig.start_via_usecase(&ann, &kind, &()).await.unwrap();

    let view = rig.runs.view(&ann, &run_id).await.unwrap();
    let expected_topic = format!("orders:long-run:usr_ann:{run_id}");
    assert_eq!(view.topic.as_deref(), Some(expected_topic.as_str()));

    assert!(
        seroni_test::outbox_pushes(rig.db.pool())
            .await
            .unwrap()
            .is_empty(),
        "nothing is pushed before the run is taken"
    );
    rig.platform().run().await.unwrap();

    let received = seroni_test::outbox_pushes(rig.db.pool()).await.unwrap();
    // Expect: RUNNING (state change), progress step 2 (after 2s interval), SUCCEEDED (state change).
    assert_eq!(received.len(), 3, "got pushes: {received:?}");
    for e in &received {
        assert_eq!(e.topic(), expected_topic);
        assert_eq!(e.event_type(), "long-run.changed");
        assert_eq!(e.message_group.as_deref(), Some(expected_topic.as_str()));
        assert_eq!(e.client_id, "acme");
        assert_eq!(e.client_code(), Some("acme"));
        assert!(!e.payload.to_string().contains("secret-result"));
    }
    assert_eq!(received[0].data()["state"], "RUNNING");
    assert_eq!(received[1].data()["done"], 2);
    assert_eq!(received[2].data()["state"], "SUCCEEDED");
}

#[tokio::test]
async fn repair_loop_ends_overdue_runs_and_increments_metric() {
    let rig = try_rig(RigOpts {
        with_locks: true,
        env: vec![
            ("LONGRUN_REPAIR_INTERVAL".to_owned(), "1h".to_owned()),
            ("LONGRUN_REPAIR_GRACE".to_owned(), "10m".to_owned()),
        ],
        ..RigOpts::default()
    })
    .await
    .unwrap();

    let kind = Kind::<(), (), ()>::new("lost-job").timeout(Duration::from_secs(60));
    rig.runs
        .handle(kind.clone(), |_| {
            Box::pin(async { Ok(StepOutcome::done(())) })
        })
        .unwrap();

    let ann = user_ctx("acme", "usr_ann", &[]);
    let run_id = rig.start_via_usecase(&ann, &kind, &()).await.unwrap();

    // Past deadline (60s) but still within grace (10m) -> repair finds 0.
    rig.clock.advance(SignedDuration::from_secs(120));
    assert_eq!(rig.runs.repair().await.unwrap(), 0);
    assert_eq!(
        rig.runs.view(&ann, &run_id).await.unwrap().state,
        State::Queued
    );

    // Past deadline + grace (60s + 600s) -> repair ends it via deadline path!
    rig.clock.advance(SignedDuration::from_secs(600));
    assert_eq!(rig.runs.repair().await.unwrap(), 1);

    let view = rig.runs.view(&ann, &run_id).await.unwrap();
    assert_eq!(view.state, State::Failed);
    assert_eq!(view.error.as_ref().unwrap().code, CODE_TIMED_OUT);
    assert_eq!(
        rig.metric_value("fw_longrun_repaired_total", &["lost-job"]),
        1.0
    );

    // Second pass is a no-op.
    assert_eq!(rig.runs.repair().await.unwrap(), 0);

    // Ended event was emitted by repair path with TIMED_OUT.
    let ended = rig.read_ended_events().await;
    assert_eq!(ended.len(), 1);
    assert_eq!(ended[0].1.error_code.as_deref(), Some(CODE_TIMED_OUT));
}

#[tokio::test]
async fn local_delivery_runs_in_process_and_marks_outbox_handled() {
    let rig = try_rig(RigOpts {
        local_delivery: true,
        ..RigOpts::default()
    })
    .await
    .unwrap();

    assert!(rig.runs.delivers_locally());
    assert!(
        rig.runs
            .deliver_to(APP_CODE, "https://example.test/fc/dispatch/long-runs")
            .is_err()
    );

    let kind = Kind::<(), i32, i32>::new("local-calc");
    rig.runs
        .handle(kind.clone(), |step| {
            Box::pin(async move {
                if step.checkpoint < 2 {
                    Ok(StepOutcome::cont(
                        step.checkpoint + 1,
                        Progress::new(i64::from(step.checkpoint + 1), 2),
                    ))
                } else {
                    Ok(StepOutcome::done(99))
                }
            })
        })
        .unwrap();

    let ann = user_ctx("acme", "usr_ann", &[]);
    let run_id = rig.start_via_usecase(&ann, &kind, &()).await.unwrap();

    // Outbox job targets LOCAL_TARGET (unresolvable RFC 2606 host).
    let payload: String = sqlx::query_scalar(
        "SELECT payload FROM outbox_messages WHERE type = 'DISPATCH_JOB' ORDER BY id LIMIT 1",
    )
    .fetch_one(rig.db.pool())
    .await
    .unwrap();
    assert!(payload.contains(LOCAL_TARGET), "{payload}");

    let n = rig.runs.poll_local().await.unwrap();
    assert!(n >= 1);

    let view = rig.runs.view(&ann, &run_id).await.unwrap();
    assert_eq!(view.state, State::Succeeded);
    assert_eq!(view.result, Some(json!(99)));

    // Work job row marked handled (status = 1).
    let handled: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox_messages WHERE type = 'DISPATCH_JOB' AND status = 1",
    )
    .fetch_one(rig.db.pool())
    .await
    .unwrap();
    assert_eq!(handled, 1);
}

#[tokio::test]
async fn serve_long_runs_handles_signed_platform_dispatch_endpoint() {
    let rig = try_rig(RigOpts {
        serve_receiver: true,
        ..RigOpts::default()
    })
    .await
    .unwrap();
    assert!(rig.receivers.is_some());

    let kind = Kind::<(), (), String>::new("sync-job");
    rig.runs
        .handle(kind.clone(), |_| {
            Box::pin(async { Ok(StepOutcome::done("ok".to_owned())) })
        })
        .unwrap();

    let ann = user_ctx("acme", "usr_ann", &[]);
    let run_id = rig.start_via_usecase(&ann, &kind, &()).await.unwrap();

    // Read the written work job from outbox_messages and deliver it through the signed
    // POST /fc/dispatch/long-runs endpoint via seroni_logres::deliver_to!
    let job_json: String = sqlx::query_scalar(
        "SELECT payload FROM outbox_messages WHERE type = 'DISPATCH_JOB' ORDER BY id LIMIT 1",
    )
    .fetch_one(rig.db.pool())
    .await
    .unwrap();
    let delivery = TestDelivery::of_job(&job_json).unwrap();
    let resp = deliver_to(
        &rig.client,
        WEBHOOK_SECRET,
        rig.clock.now(),
        ENDPOINT_NAME,
        &delivery,
    )
    .await
    .unwrap();
    assert_eq!(resp.status, StatusCode::OK, "body: {}", resp.text());
    let body: Value = resp.json().unwrap();
    assert_eq!(body["ack"], json!(true));

    let view = rig.runs.view(&ann, &run_id).await.unwrap();
    assert_eq!(view.state, State::Succeeded);
    assert_eq!(view.result, Some(json!("ok")));
}

#[tokio::test]
async fn failed_usecase_rolls_back_run_and_delayed_step_honors_schedule() {
    let rig = try_rig(RigOpts::default()).await.unwrap();
    let kind = Kind::<(), i32, i32>::new("delayed-work");
    rig.runs
        .handle(kind.clone(), |step| {
            Box::pin(async move {
                if step.checkpoint == 0 {
                    Ok(StepOutcome::cont_after(
                        1,
                        Progress::new(1, 2),
                        Duration::from_secs(30),
                    ))
                } else {
                    Ok(StepOutcome::done(42))
                }
            })
        })
        .unwrap();

    let ann = user_ctx("acme", "usr_ann", &[]);

    // 1. If a later step in the starting use case fails, neither the run row nor its dispatch
    //    jobs are committed.
    let runs_c = rig.runs.clone();
    let kind_c = kind.clone();
    let uc_fail = StartRunUseCase {
        clock: Arc::clone(&rig.clock),
        ids: rig.ids.clone(),
        f: move |c: &Context| {
            let started = runs_c.start(c, &kind_c, &())?;
            let boom = ModuleStep::statement(c, |_tx| {
                Box::pin(async {
                    Err(UseCaseError::business_rule(
                        ErrorCode::of("ABORTED"),
                        "later step aborted",
                    ))
                })
            });
            Ok((started.id().to_owned(), vec![started.step(), boom]))
        },
    };
    let err = rig.usecases.run(&uc_fail, &ann, ()).await.unwrap_err();
    assert_eq!(err.code(), "ABORTED");

    let run_count: i64 = sqlx::query_scalar("SELECT count(*) FROM fw_long_runs")
        .fetch_one(rig.db.pool())
        .await
        .unwrap();
    let job_count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM outbox_messages WHERE type = 'DISPATCH_JOB'")
            .fetch_one(rig.db.pool())
            .await
            .unwrap();
    assert_eq!(run_count, 0);
    assert_eq!(job_count, 0);

    // 2. Successful start with delayed step hand-over waits until clock advances 30s.
    let run_id = rig.start_via_usecase(&ann, &kind, &()).await.unwrap();
    let mut plat = rig.platform();
    plat.run().await.unwrap();

    // Internal read() works for same client regardless of principal, and returns None for other client.
    let other_same_client = user_ctx("acme", "usr_eve", &[]);
    let other_client = user_ctx("beta", "usr_bob", &[]);
    let stored = rig
        .runs
        .read(&other_same_client, &run_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(stored.state, State::Running);
    assert_eq!(stored.steps, 1);
    assert!(
        rig.runs
            .read(&other_client, &run_id)
            .await
            .unwrap()
            .is_none()
    );

    // Advancing 10s is not enough for the 30s delayed follow-up job.
    rig.clock.advance(SignedDuration::from_secs(10));
    assert_eq!(plat.run().await.unwrap(), 0);
    assert_eq!(
        rig.runs.view(&ann, &run_id).await.unwrap().state,
        State::Running
    );

    // Advancing another 25s runs step 1 to completion.
    rig.clock.advance(SignedDuration::from_secs(25));
    assert_eq!(plat.run().await.unwrap(), 1);
    let done = rig.runs.view(&ann, &run_id).await.unwrap();
    assert_eq!(done.state, State::Succeeded);
    assert_eq!(done.result, Some(json!(42)));
}

#[tokio::test]
async fn a_use_case_that_only_starts_a_run_is_audited_as_the_long_run() {
    let rig = try_rig(RigOpts::default()).await.unwrap();
    let kind = Kind::<(), i32, i32>::new("audited-work");
    rig.runs
        .handle(kind.clone(), |_step| {
            Box::pin(async move { Ok(StepOutcome::done(1)) })
        })
        .unwrap();
    let ann = user_ctx("acme", "usr_ann", &[]);
    let run_id = rig.start_via_usecase(&ann, &kind, &()).await.unwrap();

    let audit: String =
        sqlx::query_scalar("SELECT payload FROM outbox_messages WHERE type = 'AUDIT_LOG'")
            .fetch_one(rig.db.pool())
            .await
            .unwrap();
    let audit: Value = serde_json::from_str(&audit).unwrap();
    assert_eq!(audit["entityType"], AUDIT_ENTITY_TYPE);
    assert_eq!(audit["entityId"], run_id.as_str());
}
