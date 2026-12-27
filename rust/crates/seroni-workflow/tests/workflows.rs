//! Conformance and end-to-end PostgreSQL tests for `seroni-workflow`.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicI32, Ordering};

use jiff::SignedDuration;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use seroni_core::metrics::Metrics;
use seroni_core::{ClientId, Clock, Context, Ids, ManualClock, PrincipalId, parse_instant};
use seroni_db::{Db, Reader, migrations};
use seroni_partitions::{PartitionManager, PassTrigger};
use seroni_usecase::{
    Authorized, DispatchJob, DomainEvent, ErrorCode, EventMetadata, EventType, Grant, Plan,
    UseCase, UseCaseError, UseCaseName, UseCases, Valid,
};
use seroni_workflow::testing::WorkflowTestPlatform;
use seroni_workflow::{
    ResumeOptions, RunState, Stage, StartOptions, StateError, StateOptions, Token, Transition,
    WaitMeta, WaitSpec, WorkflowConfig, WorkflowKind, WorkflowSpec, Workflows, migration_set,
    tables, workflow_definitions,
};

#[test]
fn mermaid_matches_shared_conformance_vector_byte_for_byte() {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../conformance/workflows/mermaid.json");
    let raw = fs::read_to_string(&path).expect("read mermaid.json");
    let root: Value = serde_json::from_str(&raw).expect("parse mermaid.json");
    for case in root["cases"].as_array().expect("cases array") {
        let wf_name = case["workflow"].as_str().expect("workflow");
        let initial = case["initial"].as_str().expect("initial");
        let kind: WorkflowKind<Value, Value, String> = WorkflowKind::new(wf_name, initial);
        let mut spec = WorkflowSpec::define(kind, |v| v);
        for st in case["states"].as_array().expect("states") {
            let mut opts = StateOptions::new();
            if let Some(lbl) = st.get("label").and_then(Value::as_str) {
                opts = opts.label(lbl);
            }
            if let Some(trs) = st.get("transitions").and_then(Value::as_array) {
                opts = opts.transitions_to(trs.iter().filter_map(Value::as_str));
            }
            if let Some(tt) = st.get("timeoutTarget").and_then(Value::as_str) {
                opts = opts.timeout_target(tt);
            }
            if let Some(et) = st.get("errorTarget").and_then(Value::as_str) {
                opts = opts.on_permanent_failure(et);
            }
            if st.get("terminal").and_then(Value::as_bool).unwrap_or(false) {
                opts = opts.terminal();
            }
            let st_name = st["name"].as_str().expect("state name");
            match st["kind"].as_str().expect("state kind") {
                "TX" => {
                    spec = spec.tx_state(st_name, opts, |ctx| {
                        Box::pin(async move { Transition::complete(&"ok", Some(ctx.data)) })
                    });
                }
                "EXTERNAL" => {
                    spec = spec.external_state(st_name, opts, |ctx| {
                        Box::pin(async move { Transition::complete(&"ok", Some(ctx.data)) })
                    });
                }
                "WAIT" => {
                    spec = spec.wait_state(st_name, opts, |_meta, _d| WaitSpec::new());
                }
                other => panic!("unexpected state kind {other}"),
            }
        }
        assert!(
            spec.validate().is_empty(),
            "case {:?} invalid",
            case["name"]
        );
        assert_eq!(
            spec.mermaid(),
            case["expected"].as_str().expect("expected"),
            "case {:?}",
            case["name"]
        );
    }
}

#[test]
fn dispatch_job_supports_portable_pool_and_connection_codes() {
    let job = DispatchJob::builder("orders:workflow:demo", "https://orders.example.com/hook")
        .dispatch_pool_code("workflow-pool")
        .connection_code("orders-conn")
        .build()
        .expect("valid job");
    assert_eq!(job.dispatch_pool_code(), Some("workflow-pool"));
    assert_eq!(job.connection_code(), Some("orders-conn"));

    let conflict = DispatchJob::builder("orders:workflow:demo", "https://orders.example.com/hook")
        .dispatch_pool_id("pool123")
        .dispatch_pool_code("workflow-pool")
        .build();
    assert!(conflict.is_err());
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ExpenseInput {
    expense_id: String,
    amount_cents: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ExpenseData {
    expense_id: String,
    amount_cents: i64,
    escalated: bool,
    approved_by: String,
    payout_ref: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct DecisionPayload {
    decision: String,
    approver: String,
}

#[derive(Debug, Clone, Serialize)]
struct StartEvent {
    #[serde(skip)]
    meta: EventMetadata,
    run_id: String,
}

impl DomainEvent for StartEvent {
    const TYPE: EventType = EventType::of("orders:expenses:expense:submitted");

    fn metadata(&self) -> &EventMetadata {
        &self.meta
    }
}

struct SubmitExpenseUseCase {
    wf: Workflows,
    kind: WorkflowKind<ExpenseInput, ExpenseData, String>,
    ids: Ids,
    clock: Arc<dyn Clock>,
}

impl UseCase for SubmitExpenseUseCase {
    const NAME: UseCaseName = UseCaseName::of("submit-expense");
    type Command = ExpenseInput;
    type Event = StartEvent;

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
        _db: &'a Reader<'_>,
    ) -> Result<Plan<'a, Self::Event>, UseCaseError> {
        let input: &ExpenseInput = &cmd;
        let started = self
            .wf
            .start(
                ctx,
                &self.kind,
                input,
                StartOptions::new()
                    .unique(input.expense_id.clone())
                    .pin_bool_flag("fast-track", false),
            )
            .map_err(|e| UseCaseError::conflict(ErrorCode::of("WORKFLOW_START"), e.to_string()))?;
        let run_id = started.id().to_owned();
        let meta = EventMetadata::new(
            self.ids.generate(),
            StartEvent::TYPE,
            &run_id,
            self.clock.now(),
            ctx,
        );
        Ok(Plan::emit(StartEvent { meta, run_id }).and_step(started.into_step()))
    }
}

#[tokio::test]
async fn expense_approval_workflow_end_to_end() {
    let pg = seroni_test::postgres().await.expect("postgres");
    let test_db = pg.fresh_database().await.expect("fresh_database");
    let pool = sqlx::PgPool::connect(&test_db.url)
        .await
        .expect("connect db");
    let db = Db::from_pool("main", pool, true);
    let clock = Arc::new(ManualClock::starting_at(
        parse_instant("2026-12-11T09:00:00Z").expect("instant"),
    ));
    let clock_dyn: Arc<dyn Clock> = clock.clone();

    migrations::apply(
        "main",
        db.pool(),
        &[
            seroni_usecase::migration_set(),
            seroni_partitions::migration_set(),
            migration_set(),
        ],
    )
    .await
    .expect("apply migrations");

    let pm = PartitionManager::new(
        db.clone(),
        tables(SignedDuration::from_hours(90 * 24)),
        clock_dyn.clone(),
    )
    .expect("partition manager");
    pm.run_pass(PassTrigger::Loop, None)
        .await
        .expect("initial partitions");

    let wf = Workflows::new(db.clone(), clock_dyn.clone(), WorkflowConfig::default());
    wf.deliver_to("orders", "https://orders.example.com/fc/dispatch/workflows")
        .expect("deliver_to");

    let kind: WorkflowKind<ExpenseInput, ExpenseData, String> =
        WorkflowKind::new("expense-approval", "validate").stages(vec![
            Stage::new("review", "Manager review"),
            Stage::new("payout", "Payout"),
            Stage::new("done", "Completed"),
        ]);
    let manager_tok: Token<DecisionPayload> = Token::new("manager-decision");
    let payout_calls = Arc::new(AtomicI32::new(0));
    let payout_calls_cl = Arc::clone(&payout_calls);

    let spec = WorkflowSpec::define(kind.clone(), |inp| ExpenseData {
        expense_id: inp.expense_id,
        amount_cents: inp.amount_cents,
        escalated: false,
        approved_by: String::new(),
        payout_ref: String::new(),
    })
    .tx_state(
        "validate",
        StateOptions::new()
            .label("Validate expense")
            .stage("review")
            .transitions_to(["await-manager"]),
        |ctx| {
            Box::pin(async move {
                let id = ctx.data.expense_id.clone();
                Ok(Transition::go_to("await-manager", ctx.data).with_attr("expense_id", id))
            })
        },
    )
    .wait_state(
        "await-manager",
        StateOptions::new()
            .label("Await manager")
            .stage("review")
            .transitions_to(["disburse"])
            .timeout_target("escalate"),
        {
            let manager_tok = manager_tok.clone();
            move |meta, _data| {
                WaitSpec::<ExpenseData>::new()
                    .on_signal(
                        manager_tok.for_key(&meta.id),
                        WaitMeta::for_role("finance-manager", "Approve expense"),
                        |mut sc, payload| {
                            Box::pin(async move {
                                if let Some(p) = payload {
                                    sc.data.approved_by = p.approver;
                                }
                                Ok(Transition::go_to("disburse", sc.data))
                            })
                        },
                    )
                    .with_timeout(SignedDuration::from_hours(48), "escalate", |mut d| {
                        d.escalated = true;
                        d
                    })
            }
        },
    )
    .tx_state(
        "escalate",
        StateOptions::new()
            .label("Escalate to director")
            .stage("review")
            .transitions_to(["await-manager"]),
        |ctx| Box::pin(async move { Ok(Transition::go_to("await-manager", ctx.data)) }),
    )
    .external_state(
        "disburse",
        StateOptions::new()
            .label("Disburse payout")
            .stage("payout")
            .retries(3)
            .terminal(),
        move |mut ctx| {
            let calls = Arc::clone(&payout_calls_cl);
            Box::pin(async move {
                let n = calls.fetch_add(1, Ordering::SeqCst) + 1;
                if n == 1 {
                    return Err(StateError::retry_after(
                        SignedDuration::from_secs(30),
                        "gateway 429",
                    ));
                }
                ctx.data.payout_ref = format!("pay_{}", ctx.idempotency_key());
                let out = format!("PAID:{}", ctx.data.payout_ref);
                Transition::complete(&out, Some(ctx.data))
            })
        },
    );

    wf.register(spec).expect("register workflow");
    let synced = workflow_definitions("orders", &wf);
    assert_eq!(synced.processes.len(), 1);
    assert_eq!(synced.processes[0].code, "orders:workflow:expense-approval");
    assert!(synced.processes[0].body.contains("stateDiagram-v2"));

    let ids = Ids::new(clock_dyn.clone());
    let metrics = Metrics::noop();
    let runner = UseCases::new(db.clone(), clock_dyn.clone(), ids.clone(), &metrics)
        .expect("use case runner");

    let cx = Context::new(ClientId::new("acme").expect("client"))
        .with_principal(PrincipalId::new("usr_ann").expect("principal"));
    let start_uc = SubmitExpenseUseCase {
        wf: wf.clone(),
        kind: kind.clone(),
        ids,
        clock: clock_dyn.clone(),
    };

    let committed = runner
        .run(
            &start_uc,
            &cx,
            ExpenseInput {
                expense_id: "exp_99".to_owned(),
                amount_cents: 45_000,
            },
        )
        .await
        .expect("start usecase");
    let run_id = committed.event().expect("event").run_id.clone();

    let mut plat = WorkflowTestPlatform::new(wf.clone(), clock_dyn.clone());
    let pending = plat.jobs().await.expect("jobs");
    assert!(!pending.is_empty());
    assert!(pending.iter().all(|j| j.message_group.is_none()));

    plat.run().await.expect("advance to waiting");
    let view = wf.view(&cx, &run_id).await.expect("view").expect("exists");
    assert_eq!(view.state, RunState::Waiting);
    assert_eq!(view.current_state, "await-manager");
    assert_eq!(
        view.attributes.get("expense_id").map(String::as_str),
        Some("exp_99")
    );
    assert_eq!(
        wf.pending_waits(&cx, Some("finance-manager"), None, 20)
            .await
            .expect("waits")
            .len(),
        1
    );

    // Timeout after 48h -> escalate -> back to await-manager.
    clock.advance(SignedDuration::from_hours(49));
    plat.run().await.expect("escalate");
    let escalated = wf.view(&cx, &run_id).await.expect("view").expect("exists");
    assert_eq!(escalated.state, RunState::Waiting);
    assert_eq!(escalated.current_state, "await-manager");

    // Signal approval -> disburse retries after 30s -> succeeds -> COMPLETED.
    wf.resume_direct(
        &cx,
        &manager_tok.for_key(&run_id),
        Some(&DecisionPayload {
            decision: "APPROVE".to_owned(),
            approver: "usr_dir".to_owned(),
        }),
        ResumeOptions::new().require_active(),
    )
    .await
    .expect("resume");
    plat.run().await.expect("first payout attempt");
    let retrying = wf.view(&cx, &run_id).await.expect("view").expect("exists");
    assert_eq!(retrying.state, RunState::Retrying);

    clock.advance(SignedDuration::from_secs(31));
    plat.run().await.expect("retry payout");
    let detail = wf
        .detail(&cx, &run_id, false)
        .await
        .expect("detail")
        .expect("exists");
    assert_eq!(detail.run.state, RunState::Completed);
    assert!(detail.transitions.len() >= 5);
    assert!(detail.mermaid.contains("stateDiagram-v2"));
    assert!(detail.mermaid.contains("class s_disburse visited"));
}

struct StartSleepyUseCase {
    wf: Workflows,
    kind: WorkflowKind<String, String, String>,
    ids: Ids,
    clock: Arc<dyn Clock>,
}

impl UseCase for StartSleepyUseCase {
    const NAME: UseCaseName = UseCaseName::of("start-sleepy");
    type Command = String;
    type Event = StartEvent;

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
        _db: &'a Reader<'_>,
    ) -> Result<Plan<'a, Self::Event>, UseCaseError> {
        let input: &String = &cmd;
        let started = self
            .wf
            .start(ctx, &self.kind, input, StartOptions::new())
            .map_err(|e| UseCaseError::conflict(ErrorCode::of("WORKFLOW_START"), e.to_string()))?;
        let run_id = started.id().to_owned();
        let meta = EventMetadata::new(
            self.ids.generate(),
            StartEvent::TYPE,
            &run_id,
            self.clock.now(),
            ctx,
        );
        Ok(Plan::emit(StartEvent { meta, run_id }).and_step(started.into_step()))
    }
}

/// A durable sleep (`Transition::sleep`) wakes only once its timer is due and then completes the
/// run. Moved from the removed standalone-worker test: the delivery now comes from the test
/// platform that stands in for the platform's receivers.
#[tokio::test]
async fn sleeping_workflow_wakes_only_after_its_timer_when_the_platform_delivers() {
    let pg = seroni_test::postgres().await.expect("postgres");
    let test_db = pg.fresh_database().await.expect("fresh_database");
    let pool = sqlx::PgPool::connect(&test_db.url)
        .await
        .expect("connect db");
    let db = Db::from_pool("main", pool, true);
    let clock = Arc::new(ManualClock::starting_at(
        parse_instant("2026-12-13T10:00:00Z").expect("instant"),
    ));
    let clock_dyn: Arc<dyn Clock> = clock.clone();
    migrations::apply(
        "main",
        db.pool(),
        &[
            seroni_usecase::migration_set(),
            seroni_partitions::migration_set(),
            migration_set(),
        ],
    )
    .await
    .expect("apply migrations");
    PartitionManager::new(
        db.clone(),
        tables(SignedDuration::from_hours(90 * 24)),
        clock_dyn.clone(),
    )
    .expect("partition manager")
    .run_pass(PassTrigger::Loop, None)
    .await
    .expect("initial partitions");

    let wf = Workflows::new(db.clone(), clock_dyn.clone(), WorkflowConfig::default());
    wf.deliver_to("orders", "https://orders.example.com/fc/dispatch/workflows")
        .expect("deliver_to");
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
    wf.register(spec).expect("register workflow");

    let ids = Ids::new(clock_dyn.clone());
    let runner = UseCases::new(db.clone(), clock_dyn.clone(), ids.clone(), &Metrics::noop())
        .expect("use case runner");
    let cx = Context::new(ClientId::new("acme").expect("client"))
        .with_principal(PrincipalId::new("usr_ann").expect("principal"));
    let uc = StartSleepyUseCase {
        wf: wf.clone(),
        kind: kind.clone(),
        ids,
        clock: clock_dyn.clone(),
    };
    let committed = runner
        .run(&uc, &cx, "ord-1".to_owned())
        .await
        .expect("start");
    let run_id = committed.event().expect("event").run_id.clone();

    let mut plat = WorkflowTestPlatform::new(wf.clone(), clock_dyn);
    plat.run().await.expect("first wake");
    let view = wf.view(&cx, &run_id).await.expect("view").expect("exists");
    assert_eq!(view.state, RunState::Sleeping);
    assert_eq!(view.current_state, "finish");

    // Before the five minutes are up nothing is due.
    clock.advance(SignedDuration::from_mins(2));
    assert_eq!(plat.run().await.expect("not yet"), 0);
    let view = wf.view(&cx, &run_id).await.expect("view").expect("exists");
    assert_eq!(view.state, RunState::Sleeping);

    // Past the timer the wake job is due, runs `finish`, and completes the run.
    clock.advance(SignedDuration::from_mins(4));
    assert!(plat.run().await.expect("wake") >= 1);
    let done = wf.view(&cx, &run_id).await.expect("view").expect("exists");
    assert_eq!(done.state, RunState::Completed);
}

/// A wait whose timeout names a state the wait did not declare fails the run when the wait is
/// entered, not when the timer fires days later (workflows contract section 4, item 7).
#[tokio::test]
async fn a_wait_with_an_undeclared_timeout_target_fails_the_run_when_it_is_entered() {
    let pg = seroni_test::postgres().await.expect("postgres");
    let test_db = pg.fresh_database().await.expect("fresh_database");
    let pool = sqlx::PgPool::connect(&test_db.url)
        .await
        .expect("connect db");
    let db = Db::from_pool("main", pool, true);
    let clock = Arc::new(ManualClock::starting_at(
        parse_instant("2026-12-20T10:00:00Z").expect("instant"),
    ));
    let clock_dyn: Arc<dyn Clock> = clock.clone();
    migrations::apply(
        "main",
        db.pool(),
        &[
            seroni_usecase::migration_set(),
            seroni_partitions::migration_set(),
            migration_set(),
        ],
    )
    .await
    .expect("apply migrations");
    PartitionManager::new(
        db.clone(),
        tables(SignedDuration::from_hours(90 * 24)),
        clock_dyn.clone(),
    )
    .expect("partition manager")
    .run_pass(PassTrigger::Loop, None)
    .await
    .expect("initial partitions");

    let wf = Workflows::new(db.clone(), clock_dyn.clone(), WorkflowConfig::default());
    wf.deliver_to("orders", "https://orders.example.com/fc/dispatch/workflows")
        .expect("deliver_to");
    let kind: WorkflowKind<String, String, String> =
        WorkflowKind::new("review-undeclared-timeout", "open");
    let verdict: Token<String> = Token::new("review-verdict");
    let spec = WorkflowSpec::define(kind.clone(), |input| input)
        .tx_state(
            "open",
            StateOptions::new().transitions_to(["await", "escalate"]),
            |ctx| Box::pin(async move { Ok(Transition::go_to("await", ctx.data)) }),
        )
        // "escalate" is a state of the workflow, but the wait declares no timeout target for it.
        .wait_state(
            "await",
            StateOptions::new().terminal(),
            move |_meta, _data| {
                WaitSpec::<String>::new()
                    .on_signal(
                        verdict.for_key("r1"),
                        WaitMeta::label_only("verdict"),
                        |sc, payload: Option<String>| {
                            Box::pin(async move {
                                Transition::complete(&payload.unwrap_or_default(), Some(sc.data))
                            })
                        },
                    )
                    .with_timeout(SignedDuration::from_hours(48), "escalate", |d| d)
            },
        )
        .tx_state("escalate", StateOptions::new().terminal(), |ctx| {
            Box::pin(async move { Transition::complete(&"escalated".to_owned(), Some(ctx.data)) })
        });
    wf.register(spec).expect("register workflow");

    let ids = Ids::new(clock_dyn.clone());
    let runner = UseCases::new(db.clone(), clock_dyn.clone(), ids.clone(), &Metrics::noop())
        .expect("use case runner");
    let cx = Context::new(ClientId::new("acme").expect("client"))
        .with_principal(PrincipalId::new("usr_ann").expect("principal"));
    let uc = StartSleepyUseCase {
        wf: wf.clone(),
        kind: kind.clone(),
        ids,
        clock: clock_dyn.clone(),
    };
    let committed = runner.run(&uc, &cx, "r1".to_owned()).await.expect("start");
    let run_id = committed.event().expect("event").run_id.clone();

    // No clock advance: the run reaches the wait and fails there, 48 hours before its timer.
    let mut plat = WorkflowTestPlatform::new(wf.clone(), clock_dyn);
    plat.run().await.expect("enter the wait");
    let view = wf.view(&cx, &run_id).await.expect("view").expect("exists");
    assert_eq!(view.state, RunState::Failed);
    assert_eq!(
        view.error_code.as_deref(),
        Some(seroni_workflow::CODE_UNDECLARED_TRANSITION)
    );
    assert!(
        view.error_message
            .as_deref()
            .is_some_and(|m| m.contains("\"await\"") && m.contains("\"escalate\"")),
        "the message names the state and the target: {:?}",
        view.error_message
    );
    let waits: i64 = sqlx::query_scalar("SELECT count(*) FROM fw_workflow_waits WHERE run_id = $1")
        .bind(&run_id)
        .fetch_one(db.pool())
        .await
        .expect("count waits");
    assert_eq!(waits, 0, "no wait row is left");
}
