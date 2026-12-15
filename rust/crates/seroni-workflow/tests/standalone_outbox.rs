//! Standalone PostgreSQL `OutboxWorker` + durable workflow end-to-end tests
//! (`docs/contracts/standalone.md` §2). Runs under `APP_ENV=production` with zero platform crate.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use jiff::SignedDuration;
use serde::Serialize;
use seroni_core::config::Environment;
use seroni_core::{
    AppBuilder, AppName, ClientId, Clock, Context, Ids, ManualClock, PrincipalId, parse_instant,
};
use seroni_db::{Db, PgTimestamptz, migrations};
use seroni_partitions::{PartitionManager, PassTrigger};
use seroni_usecase::{
    Authorized, ConflictPolicy, DispatchJob, DomainEvent, ErrorCode, EventMetadata, EventType,
    Grant, OutboxDispatchResult, OutboxModule, OutboxWorker, OutboxWorkerOptions, OutboxWriter,
    Plan, Sink, UseCase, UseCaseError, UseCaseName, UseCases, Valid,
};
use seroni_workflow::{
    RunState, StartOptions, StateOptions, Transition, WorkflowConfig, WorkflowKind, WorkflowSpec,
    Workflows, migration_set, tables,
};
use sqlx::{PgPool, Row};

async fn fresh_db() -> Db {
    let server = seroni_test::postgres().await.unwrap();
    let test_db = server.fresh_database().await.unwrap();
    let pool = PgPool::connect(&test_db.url).await.unwrap();
    migrations::apply(
        "main",
        &pool,
        &[
            seroni_usecase::migration_set(),
            seroni_partitions::migration_set(),
            migration_set(),
        ],
    )
    .await
    .unwrap();
    Db::from_pool("main", pool, true)
}

#[derive(Debug, Clone, Serialize)]
struct OrderEvent {
    #[serde(skip)]
    meta: EventMetadata,
    run_id: String,
}

impl DomainEvent for OrderEvent {
    const TYPE: EventType = EventType::of("orders:core:order:created");

    fn metadata(&self) -> &EventMetadata {
        &self.meta
    }
}

struct StartOrder {
    wf: Workflows,
    kind: WorkflowKind<String, String, String>,
    ids: Ids,
    clock: Arc<dyn Clock>,
}

impl UseCase for StartOrder {
    const NAME: UseCaseName = UseCaseName::of("start-order");
    type Command = String;
    type Event = OrderEvent;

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
        let input: &String = &cmd;
        let started = self
            .wf
            .start(ctx, &self.kind, input, StartOptions::new())
            .map_err(|e| UseCaseError::conflict(ErrorCode::of("WF_START"), e.to_string()))?;
        let run_id = started.id().to_owned();
        let meta = EventMetadata::new(
            self.ids.generate(),
            OrderEvent::TYPE,
            &run_id,
            self.clock.now(),
            ctx,
        );
        Ok(Plan::emit(OrderEvent { meta, run_id }).and_step(started.into_step()))
    }
}

#[tokio::test]
async fn standalone_outbox_worker_runs_sleeping_workflow_timers_retries_recovery_and_prune() {
    let db = fresh_db().await;
    let start = parse_instant("2026-12-13T10:00:00Z").unwrap();
    let clock = Arc::new(ManualClock::starting_at(start));
    let clock_dyn: Arc<dyn Clock> = clock.clone();

    let env = Environment::from_pairs([("APP_ENV", "production")]);
    let mut app = AppBuilder::new(AppName::of("orders"))
        .clock(clock_dyn.clone())
        .environment(env);
    app.module(OutboxModule);
    let configured = app.configure().await.unwrap();

    // Ensure workflow partitions exist for 2026-12.
    let pm = PartitionManager::new(
        db.clone(),
        tables(SignedDuration::from_hours(90 * 24)),
        clock_dyn.clone(),
    )
    .unwrap();
    pm.run_pass(PassTrigger::Loop, None).await.unwrap();

    let worker_slot = Arc::new(Mutex::new(None));
    let use_cases_slot = Arc::new(Mutex::new(None));
    let ids_slot = Arc::new(Mutex::new(None));
    let worker_c = Arc::clone(&worker_slot);
    let uc_c = Arc::clone(&use_cases_slot);
    let ids_c = Arc::clone(&ids_slot);
    let db_c = db.clone();
    configured
        .build(async move |boot| {
            let worker = OutboxWorker::build(
                boot,
                db_c.clone(),
                OutboxWorkerOptions {
                    disable_loops: true,
                    lease: Duration::from_secs(60),
                    base_backoff: Duration::from_secs(5),
                    max_backoff: Duration::from_secs(30),
                    max_retries: 2,
                    retention: Duration::from_secs(3600),
                    ..OutboxWorkerOptions::default()
                },
            )?;
            let use_cases =
                UseCases::new(db_c, boot.clock(), boot.ids().clone(), boot.metrics()).unwrap();
            *worker_c.lock().unwrap() = Some(worker);
            *uc_c.lock().unwrap() = Some(use_cases);
            *ids_c.lock().unwrap() = Some(boot.ids().clone());
            Ok(())
        })
        .await
        .unwrap();

    let worker = worker_slot.lock().unwrap().take().unwrap();
    let use_cases = use_cases_slot.lock().unwrap().take().unwrap();
    let ids = ids_slot.lock().unwrap().take().unwrap();

    let workflows = Workflows::new(db.clone(), clock_dyn.clone(), WorkflowConfig::default());

    let kind: WorkflowKind<String, String, String> = WorkflowKind::new("order-sleep", "start");
    let spec = WorkflowSpec::define(kind.clone(), |input| input)
        .tx_state(
            "start",
            StateOptions::new().transitions_to(["finish"]),
            |ctx| {
                Box::pin(async move {
                    Ok(Transition::sleep(
                        SignedDuration::from_mins(5),
                        "finish",
                        format!("{}-slept", ctx.data),
                    ))
                })
            },
        )
        .tx_state("finish", StateOptions::new().terminal(), |ctx| {
            Box::pin(
                async move { Transition::complete(&format!("{}-done", ctx.data), Some(ctx.data)) },
            )
        });
    workflows.register(spec).unwrap();
    workflows.serve_with_outbox(&worker, "orders").unwrap();

    // Event listener (wildcard) + retry/dead-letter dispatch endpoint.
    let events_seen = Arc::new(Mutex::new(Vec::<String>::new()));
    let events_cb = Arc::clone(&events_seen);
    worker
        .on_event(
            "orders:core:*",
            Arc::new(move |_cx, ev| {
                let events_cb = Arc::clone(&events_cb);
                Box::pin(async move {
                    events_cb.lock().unwrap().push(ev.event_type);
                    Ok(())
                })
            }),
        )
        .unwrap();

    let flaky_attempts = Arc::new(AtomicUsize::new(0));
    let flaky_cb = Arc::clone(&flaky_attempts);
    worker
        .on_dispatch(
            "flaky",
            Arc::new(move |_cx, _d| {
                let flaky_cb = Arc::clone(&flaky_cb);
                Box::pin(async move {
                    let n = flaky_cb.fetch_add(1, Ordering::SeqCst) + 1;
                    if n == 1 {
                        Ok(OutboxDispatchResult::Defer {
                            delay: Duration::from_secs(10),
                            reason: "busy".to_owned(),
                        })
                    } else {
                        Err("permanent-ish failure".to_owned())
                    }
                })
            }),
        )
        .unwrap();

    // Start workflow + emit domain event via a use case.
    let cx = Context::service(
        ClientId::new("acme").unwrap(),
        PrincipalId::new("svc_test").unwrap(),
    );
    let uc = StartOrder {
        wf: workflows.clone(),
        kind: kind.clone(),
        ids: ids.clone(),
        clock: clock_dyn.clone(),
    };
    let committed = use_cases.run(&uc, &cx, "ord-1".to_owned()).await.unwrap();
    let run_id = committed.event().unwrap().run_id.clone();

    // Poll 1: delivers the EVENT and the initial workflow wake (which sleeps 5 minutes).
    let n1 = worker.poll_once().await.unwrap();
    assert!(n1 >= 2, "expected at least 2 rows handled, got {n1}");
    assert_eq!(
        *events_seen.lock().unwrap(),
        vec!["orders:core:order:created".to_owned()]
    );
    let view = workflows.view(&cx, &run_id).await.unwrap().unwrap();
    assert_eq!(view.state, RunState::Sleeping);
    assert_eq!(view.current_state, "finish");

    // Polling before the 5m durable timer expires claims nothing.
    clock.advance(SignedDuration::from_mins(2));
    assert_eq!(worker.poll_once().await.unwrap(), 0);

    // Advance past 5m -> timer fires and completes the workflow!
    clock.advance(SignedDuration::from_mins(4));
    let n2 = worker.poll_once().await.unwrap();
    assert_eq!(n2, 1);
    let done = workflows.view(&cx, &run_id).await.unwrap().unwrap();
    assert_eq!(done.state, RunState::Completed);

    // Drain the terminal workflow ended event emitted on completion.
    let _ = worker.poll_once().await.unwrap();

    // Test defer + retry -> dead-letter on the flaky endpoint.
    let writer = OutboxWriter::new(ids, clock_dyn.clone());
    let mut tx = db.begin_read_committed().await.unwrap();
    let target = worker.dispatch_target("flaky");
    let job = DispatchJob::builder("orders:flaky:test", &target)
        .payload(r#"{"k":1}"#, "application/json")
        .build()
        .unwrap();
    writer
        .write_dispatch_jobs(&mut tx, &cx, &[job])
        .await
        .unwrap();
    tx.commit().await.unwrap();

    // Attempt 1 defers by 10s.
    assert_eq!(worker.poll_once().await.unwrap(), 1);
    assert_eq!(flaky_attempts.load(Ordering::SeqCst), 1);
    assert_eq!(worker.poll_once().await.unwrap(), 0);

    // Attempt 2 returns Err -> retry_count becomes 2 == max_retries -> dead-letter (status = 2).
    clock.advance(SignedDuration::from_secs(11));
    assert_eq!(worker.poll_once().await.unwrap(), 1);
    let dl_count: i64 = sqlx::query("SELECT COUNT(*) FROM outbox_messages WHERE status = 2")
        .fetch_one(db.pool())
        .await
        .unwrap()
        .get(0);
    assert_eq!(dl_count, 1);

    // Test crash recovery (stuck status = 9 past lease).
    sqlx::query(
        "INSERT INTO outbox_messages (id, type, payload, status, retry_count, created_at, updated_at, client_id) \
         VALUES ('01STUCKROW000', 'EVENT', '{\"type\":\"orders:core:order:stuck\",\"subject\":\"s\",\"source\":\"s\",\"data\":\"{}\"}', 9, 0, $1, $1, 'acme')",
    )
    .bind(PgTimestamptz(clock.now()))
    .execute(db.pool())
    .await
    .unwrap();
    clock.advance(SignedDuration::from_secs(65));
    let recovered = worker.recover_stuck().await.unwrap();
    assert_eq!(recovered, 1);

    // Test retention pruning of old status = 1 rows.
    clock.advance(SignedDuration::from_hours(2));
    let pruned = worker.prune().await.unwrap();
    assert!(
        pruned >= 3,
        "expected at least 3 handled rows pruned, got {pruned}"
    );
}
