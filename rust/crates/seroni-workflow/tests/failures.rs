//! Failed attempts, repeated deliveries and time limits (workflows contract section 7a).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

mod common;

use std::sync::atomic::{AtomicU32, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use common::{Rig, rig};
use jiff::SignedDuration;
use serde::Serialize;
use seroni_core::metrics::Metrics;
use seroni_core::{ClientId, Clock, Context, Ids, PrincipalId};
use seroni_db::{Reader, Tx};
use seroni_usecase::{
    Authorized, DomainEvent, EventMetadata, EventType, Grant, ModuleStep, Plan, UseCase,
    UseCaseError, UseCaseName, UseCases, Valid,
};
use seroni_workflow::{
    ResumeOptions, StartOptions, StateError, StateOptions, Token, Transition, WaitMeta, WaitSpec,
    WorkflowDelivery, WorkflowDisposition, WorkflowKind, WorkflowSpec, Workflows,
};
use tokio::sync::Notify;
use tokio::time::timeout;
use tokio::{task, time};

type K = WorkflowKind<String, String, String>;
type S = WorkflowSpec<String, String, String>;

const TEN: SignedDuration = SignedDuration::from_secs(10);

fn cx() -> Context {
    Context::new(ClientId::new("acme").unwrap())
        .with_principal(PrincipalId::new("usr_ann").unwrap())
}

fn decision() -> Token<i64> {
    Token::new("decision")
}

async fn effects_table(rig: &Rig) {
    sqlx::query("CREATE TABLE effects (label text NOT NULL, n serial)")
        .execute(rig.db.pool())
        .await
        .unwrap();
}

async fn effect(tx: &mut Tx, label: &str) {
    sqlx::query("INSERT INTO effects (label) VALUES ($1)")
        .bind(label)
        .execute(tx.conn())
        .await
        .unwrap();
}

async fn effects(rig: &Rig) -> Vec<String> {
    sqlx::query_scalar("SELECT label FROM effects ORDER BY n")
        .fetch_all(rig.db.pool())
        .await
        .unwrap()
}

/// `(state, error_code, state_attempts)`.
async fn ended(rig: &Rig, run: &str) -> (String, Option<String>, i32) {
    sqlx::query_as("SELECT state, error_code, state_attempts FROM fw_workflow_runs WHERE id = $1")
        .bind(run)
        .fetch_one(rig.db.pool())
        .await
        .unwrap()
}

async fn outcomes(rig: &Rig, run: &str) -> Vec<String> {
    rig.transition_rows(run)
        .await
        .into_iter()
        .map(|r| r.3)
        .collect()
}

fn failed(code: &str, attempts: i32) -> (String, Option<String>, i32) {
    ("FAILED".to_owned(), Some(code.to_owned()), attempts)
}

/// How the first attempt of a handler goes wrong.
#[derive(Clone, Copy)]
enum Trouble {
    Error,
    Panic,
    /// The handler ignores PostgreSQL's refusal and returns success.
    IgnoredSql,
}

async fn trouble(how: Trouble, tx: &mut Tx) -> Result<(), StateError> {
    match how {
        Trouble::Error => Err(StateError::transient("flaky")),
        Trouble::Panic => panic!("a bug in the handler"),
        Trouble::IgnoredSql => {
            assert!(
                sqlx::query("SELECT 1/0").execute(tx.conn()).await.is_err(),
                "a refused statement"
            );
            Ok(())
        }
    }
}

#[tokio::test]
async fn a_failed_transactional_attempt_leaves_only_its_record() {
    for how in [Trouble::Error, Trouble::Panic, Trouble::IgnoredSql] {
        let rig = rig(false).await;
        effects_table(&rig).await;
        let kind = K::new("tx-once", "a");
        let calls = Arc::new(AtomicU32::new(0));
        let seen = Arc::clone(&calls);
        rig.wf
            .register(S::define(kind.clone(), |_| String::new()).tx_state(
                "a",
                StateOptions::new().retries(3).backoff(vec![TEN]).terminal(),
                move |ctx| {
                    let seen = Arc::clone(&seen);
                    Box::pin(async move {
                        effect(ctx.tx, "a").await;
                        if seen.fetch_add(1, SeqCst) == 0 {
                            trouble(how, ctx.tx).await?;
                        }
                        Transition::complete(&"ok", Some(ctx.data))
                    })
                },
            ))
            .unwrap();
        let run = rig.start(kind).await;
        rig.run().await;
        assert_eq!(effects(&rig).await, Vec::<String>::new());
        rig.clock.advance(TEN);
        rig.run().await;
        assert_eq!(outcomes(&rig, &run).await, ["RETRY", "COMPLETED"]);
        assert_eq!(effects(&rig).await, ["a"]);
        assert_eq!(calls.load(SeqCst), 2);
    }
}

#[tokio::test]
async fn an_attempt_whose_sql_is_refused_is_counted() {
    let rig = rig(false).await;
    let kind = K::new("tx-sql", "a");
    rig.wf
        .register(S::define(kind.clone(), |_| String::new()).tx_state(
            "a",
            StateOptions::new().retries(2).backoff(vec![TEN]).terminal(),
            |ctx| {
                Box::pin(async move {
                    sqlx::query("SELECT 1/0")
                        .execute(ctx.tx.conn())
                        .await
                        .map_err(|e| StateError::transient(e.to_string()))?;
                    Transition::complete(&"ok", Some(ctx.data))
                })
            },
        ))
        .unwrap();
    let run = rig.start(kind).await;
    rig.run().await;
    rig.clock.advance(TEN);
    rig.run().await;
    assert_eq!(ended(&rig, &run).await, failed("STEP_FAILED", 2));
}

// A deferred constraint is checked by the commit: the refusal is the attempt's, not the engine's.
#[tokio::test]
async fn an_attempt_refused_at_commit_is_counted() {
    let rig = rig(false).await;
    sqlx::query("CREATE TABLE d (n int UNIQUE DEFERRABLE INITIALLY DEFERRED)")
        .execute(rig.db.pool())
        .await
        .unwrap();
    let kind = K::new("tx-deferred", "a");
    rig.wf
        .register(S::define(kind.clone(), |_| String::new()).tx_state(
            "a",
            StateOptions::new().terminal(),
            |ctx| {
                Box::pin(async move {
                    sqlx::query("INSERT INTO d VALUES (1), (1)")
                        .execute(ctx.tx.conn())
                        .await
                        .map_err(|e| StateError::transient(e.to_string()))?;
                    Transition::complete(&"ok", Some(ctx.data))
                })
            },
        ))
        .unwrap();
    let run = rig.start(kind).await;
    rig.run().await;
    assert_eq!(ended(&rig, &run).await, failed("STEP_FAILED", 1));
}

#[tokio::test]
async fn a_failed_signal_handler_gives_the_signal_back() {
    for how in [Trouble::Error, Trouble::Panic, Trouble::IgnoredSql] {
        let rig = rig(false).await;
        effects_table(&rig).await;
        let kind = K::new("signal-once", "w");
        let calls = Arc::new(AtomicU32::new(0));
        rig.wf
            .register(S::define(kind.clone(), |_| String::new()).wait_state(
                "w",
                StateOptions::new().retries(2).backoff(vec![TEN]).terminal(),
                move |_meta, _data| {
                    let calls = Arc::clone(&calls);
                    WaitSpec::<String>::new().on_signal(
                        decision().for_key("k"),
                        WaitMeta::label_only("decision"),
                        move |sc, payload| {
                            let calls = Arc::clone(&calls);
                            Box::pin(async move {
                                assert_eq!(payload, Some(7));
                                effect(sc.tx, "w").await;
                                if calls.fetch_add(1, SeqCst) == 0 {
                                    trouble(how, sc.tx).await?;
                                }
                                Transition::complete(&"ok", Some(sc.data))
                            })
                        },
                    )
                },
            ))
            .unwrap();
        let run = rig.start(kind).await;
        rig.run().await;
        rig.wf
            .resume_direct(
                &cx(),
                &decision().for_key("k"),
                Some(&7),
                ResumeOptions::new().require_active(),
            )
            .await
            .unwrap();
        rig.run().await;
        let owner: String = sqlx::query_scalar("SELECT run_id FROM fw_workflow_waits")
            .fetch_one(rig.db.pool())
            .await
            .unwrap();
        assert_eq!(owner, run, "the run still owns the token");
        rig.clock.advance(TEN);
        rig.run().await;
        assert_eq!(outcomes(&rig, &run).await, ["WAIT", "RETRY", "COMPLETED"]);
        assert_eq!(effects(&rig).await, ["w"]);
    }
}

#[tokio::test]
async fn a_panic_in_a_waits_functions_ends_the_run() {
    let rig = rig(false).await;
    let kind = K::new("wait-panics", "w");
    rig.wf
        .register(S::define(kind.clone(), |_| String::new()).wait_state(
            "w",
            StateOptions::new().retries(3).terminal(),
            |_meta, _data| panic!("a bug in the wait's function"),
        ))
        .unwrap();
    let run = rig.start(kind).await;
    rig.run().await;
    assert_eq!(ended(&rig, &run).await, failed("DATA_DECODE_FAILED", 0));

    let kind = K::new("timeout-panics", "w");
    rig.wf
        .register(
            S::define(kind.clone(), |_| String::new())
                .wait_state(
                    "w",
                    StateOptions::new().timeout_target("late"),
                    |_meta, _data| {
                        WaitSpec::<String>::new()
                            .on_signal(
                                decision().for_key("t"),
                                WaitMeta::label_only("decision"),
                                |sc, _| {
                                    Box::pin(
                                        async move { Transition::complete(&"ok", Some(sc.data)) },
                                    )
                                },
                            )
                            .with_timeout(TEN, "late", |_| panic!("a bug in the data function"))
                    },
                )
                .tx_state("late", StateOptions::new().terminal(), |ctx| {
                    Box::pin(async move { Transition::complete(&"late", Some(ctx.data)) })
                }),
        )
        .unwrap();
    let run = rig.start(kind).await;
    rig.run().await;
    rig.clock.advance(TEN);
    rig.run().await;
    assert_eq!(ended(&rig, &run).await, failed("DATA_DECODE_FAILED", 0));
}

/// Delivers the run's first wake job again from inside the first call of `charge`, so the second
/// attempt decides the state before the first one returns; then the first returns `late`.
async fn overtaken(late_error: bool) -> (Rig, String) {
    let rig = rig(false).await;
    effects_table(&rig).await;
    let kind = K::new("overtaken", "charge");
    let calls = Arc::new(AtomicU32::new(0));
    let wf: Arc<Mutex<Option<Workflows>>> = Arc::new(Mutex::new(Some(rig.wf.clone())));
    rig.wf
        .register(
            S::define(kind.clone(), |_| String::new())
                .external_state(
                    "charge",
                    StateOptions::new()
                        .transitions_to(["ship"])
                        .retries(3)
                        .backoff(vec![TEN])
                        .on_permanent_failure("refund"),
                    move |ctx| {
                        let calls = Arc::clone(&calls);
                        let wf = wf.lock().unwrap().clone().unwrap();
                        Box::pin(async move {
                            if calls.fetch_add(1, SeqCst) == 0 {
                                let again = WorkflowDelivery {
                                    run: ctx.meta.id.clone(),
                                    seq: 1,
                                    deadline: false,
                                };
                                let answer = Box::pin(wf.deliver(&cx(), &again)).await.unwrap();
                                assert_eq!(answer, WorkflowDisposition::Ack);
                                if late_error {
                                    return Err(StateError::fatal("duplicate", "charged already"));
                                }
                            }
                            Ok(Transition::go_to("ship", ctx.data))
                        })
                    },
                )
                .tx_state("ship", StateOptions::new().terminal(), |ctx| {
                    Box::pin(async move {
                        effect(ctx.tx, "ship").await;
                        Transition::complete(&"shipped", Some(ctx.data))
                    })
                })
                .tx_state("refund", StateOptions::new().terminal(), |ctx| {
                    Box::pin(async move { Transition::complete(&"refunded", Some(ctx.data)) })
                }),
        )
        .unwrap();
    let run = rig.start(kind).await;
    rig.run().await;
    (rig, run)
}

#[tokio::test]
async fn an_overtaken_attempts_outcome_is_dropped() {
    for late_error in [true, false] {
        let (rig, run) = overtaken(late_error).await;
        assert_eq!(outcomes(&rig, &run).await, ["GOTO", "COMPLETED"]);
        assert_eq!(effects(&rig).await, ["ship"]);
    }
}

// The state the overtaking attempt moved to is a wait: the run is still active, so only the
// comparison with where the attempt started can tell that its outcome is late.
#[tokio::test]
async fn an_overtaken_attempts_outcome_is_dropped_while_the_run_goes_on() {
    let rig = rig(false).await;
    let kind = K::new("overtaken-wait", "call");
    let calls = Arc::new(AtomicU32::new(0));
    let wf = rig.wf.clone();
    rig.wf
        .register(
            S::define(kind.clone(), |_| String::new())
                .external_state(
                    "call",
                    StateOptions::new().transitions_to(["w"]),
                    move |ctx| {
                        let calls = Arc::clone(&calls);
                        let wf = wf.clone();
                        Box::pin(async move {
                            if calls.fetch_add(1, SeqCst) == 0 {
                                let again = WorkflowDelivery {
                                    run: ctx.meta.id.clone(),
                                    seq: 1,
                                    deadline: false,
                                };
                                Box::pin(wf.deliver(&cx(), &again)).await.unwrap();
                            }
                            Ok(Transition::go_to("w", ctx.data))
                        })
                    },
                )
                .wait_state("w", StateOptions::new().terminal(), |_meta, _data| {
                    WaitSpec::<String>::new().on_signal(
                        decision().for_key("k"),
                        WaitMeta::label_only("decision"),
                        |sc, _| Box::pin(async move { Transition::complete(&"ok", Some(sc.data)) }),
                    )
                }),
        )
        .unwrap();
    let run = rig.start(kind).await;
    rig.run().await;
    assert_eq!(ended(&rig, &run).await, ("WAITING".to_owned(), None, 0));
    assert_eq!(outcomes(&rig, &run).await, ["GOTO", "WAIT"]);
}

/// Sets its flag when it is dropped: how a handler sees that it was cancelled.
struct Dropped(Arc<AtomicU32>);

impl Drop for Dropped {
    fn drop(&mut self) {
        self.0.fetch_add(1, SeqCst);
    }
}

#[tokio::test]
async fn an_external_attempt_is_cancelled_at_its_step_timeout() {
    let rig = rig(false).await;
    let kind = K::new("slow", "call");
    let cancelled = Arc::new(AtomicU32::new(0));
    let flag = Arc::clone(&cancelled);
    rig.wf
        .register(
            S::define(kind.clone(), |_| String::new()).external_state(
                "call",
                StateOptions::new()
                    .step_timeout(SignedDuration::from_millis(50))
                    .terminal(),
                move |ctx| {
                    let guard = Dropped(Arc::clone(&flag));
                    Box::pin(async move {
                        time::sleep(Duration::from_secs(10)).await;
                        drop(guard);
                        Transition::complete(&"ok", Some(ctx.data))
                    })
                },
            ),
        )
        .unwrap();
    let run = rig.start(kind).await;
    rig.run().await;
    assert_eq!(ended(&rig, &run).await, failed("STEP_FAILED", 1));
    assert_eq!(cancelled.load(SeqCst), 1);
}

/// A kind of one wait, without a timeout, on `decision:k`.
fn asks(name: &str) -> (K, S) {
    let kind = K::new(name, "w");
    let spec = S::define(kind.clone(), |_| String::new()).wait_state(
        "w",
        StateOptions::new().terminal(),
        |_meta, _data| {
            WaitSpec::<String>::new().on_signal(
                decision().for_key("k"),
                WaitMeta::label_only("decision"),
                |sc, _| Box::pin(async move { Transition::complete(&"ok", Some(sc.data)) }),
            )
        },
    );
    (kind, spec)
}

#[tokio::test]
async fn a_wait_on_a_token_of_another_run_fails() {
    let rig = rig(false).await;
    let (kind, spec) = asks("asks");
    rig.wf.register(spec).unwrap();
    let first = rig.start(kind.clone()).await;
    rig.run().await;
    let second = rig.start(kind).await;
    rig.run().await;
    assert_eq!(ended(&rig, &first).await.0, "WAITING");
    assert_eq!(
        ended(&rig, &second).await,
        failed("WORKFLOW_TOKEN_IN_USE", 0)
    );
}

#[tokio::test]
async fn a_repeated_delivery_to_a_waiting_run_changes_nothing() {
    let rig = rig(false).await;
    let (kind, spec) = asks("asks");
    rig.wf.register(spec).unwrap();
    let run = rig.start(kind).await;
    rig.run().await;
    let before = rig.run_row(&run).await;
    let again = WorkflowDelivery {
        run: run.clone(),
        seq: 1,
        deadline: false,
    };
    for _ in 0..2 {
        let answer = rig.wf.deliver(&cx(), &again).await.unwrap();
        assert_eq!(answer, WorkflowDisposition::Ack);
    }
    assert_eq!(rig.run_row(&run).await, before);
    assert_eq!(outcomes(&rig, &run).await, ["WAIT"]);
}

#[derive(Serialize)]
struct Told {
    #[serde(skip)]
    meta: EventMetadata,
}

impl DomainEvent for Told {
    const TYPE: EventType = EventType::of("orders:decisions:decision:told");

    fn metadata(&self) -> &EventMetadata {
        &self.meta
    }
}

/// A use case that sends the signal and then keeps its transaction open until it is let go.
struct SlowResume {
    wf: Workflows,
    clock: Arc<dyn Clock>,
    sent: Arc<Notify>,
    go: Arc<Notify>,
}

impl UseCase for SlowResume {
    const NAME: UseCaseName = UseCaseName::of("slow-resume");
    type Command = ();
    type Event = Told;

    async fn authorize(&self, _ctx: &Context, _cmd: Valid<'_, ()>) -> Result<Grant, UseCaseError> {
        Ok(Grant::allowed())
    }

    async fn execute<'a>(
        &'a self,
        ctx: &'a Context,
        _cmd: Authorized<'a, ()>,
        _db: &'a Reader<'_>,
    ) -> Result<Plan<'a, Told>, UseCaseError> {
        let resumed = self
            .wf
            .resume(
                ctx,
                &decision().for_key("k"),
                Some(&1),
                ResumeOptions::new().require_active(),
            )
            .expect("resume");
        let ids = Ids::new(Arc::clone(&self.clock));
        let meta = EventMetadata::new(ids.generate(), Told::TYPE, "k", self.clock.now(), ctx);
        let (sent, go) = (Arc::clone(&self.sent), Arc::clone(&self.go));
        Ok(Plan::emit(Told { meta })
            .and_step(resumed.into_step())
            .and_step(ModuleStep::statement(ctx, move |_tx| {
                let (sent, go) = (Arc::clone(&sent), Arc::clone(&go));
                Box::pin(async move {
                    sent.notify_one();
                    go.notified().await;
                    Ok(())
                })
            })))
    }
}

/// Waits until a backend of this database waits for a lock.
async fn until_blocked(rig: &Rig) {
    timeout(Duration::from_secs(10), async {
        loop {
            let blocked: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM pg_stat_activity \
                 WHERE datname = current_database() AND wait_event_type = 'Lock'",
            )
            .fetch_one(rig.db.pool())
            .await
            .unwrap();
            if blocked > 0 {
                return;
            }
            task::yield_now().await;
        }
    })
    .await
    .expect("the run must wait for the signal's transaction before it decides to wait");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_signal_in_flight_is_not_missed_by_the_run_entering_its_wait() {
    let rig = rig(false).await;
    let (kind, spec) = asks("asks");
    rig.wf.register(spec).unwrap();
    let run = rig
        .start_with(kind, StartOptions::new().claim(&decision().for_key("k")))
        .await;
    let (sent, go) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let slow = SlowResume {
        wf: rig.wf.clone(),
        clock: Arc::clone(&rig.clock_dyn),
        sent: Arc::clone(&sent),
        go: Arc::clone(&go),
    };
    let cases = UseCases::new(
        rig.db.clone(),
        Arc::clone(&rig.clock_dyn),
        Ids::new(Arc::clone(&rig.clock_dyn)),
        &Metrics::noop(),
    )
    .unwrap();
    let signal = tokio::spawn(async move { cases.run(&slow, &cx(), ()).await.map(|_| ()) });
    sent.notified().await;
    let wf = rig.wf.clone();
    let first = WorkflowDelivery {
        run: run.clone(),
        seq: 1,
        deadline: false,
    };
    let entering = tokio::spawn(async move { wf.deliver(&cx(), &first).await });
    until_blocked(&rig).await;
    go.notify_one();
    signal.await.unwrap().unwrap();
    entering.await.unwrap().unwrap();
    rig.run().await;
    assert_eq!(ended(&rig, &run).await.0, "COMPLETED");
}

/// A run of one transactional state left `RUNNING` with its hand-over job lost.
async fn strand(rig: &Rig, kind: &K) -> String {
    let run = rig.start(kind.clone()).await;
    sqlx::query("UPDATE fw_workflow_runs SET state = 'RUNNING' WHERE id = $1")
        .bind(&run)
        .execute(rig.db.pool())
        .await
        .unwrap();
    run
}

#[tokio::test]
async fn repair_reaches_every_stranded_run() {
    let rig = rig(false).await;
    let kind = K::new("one", "a");
    rig.wf
        .register(S::define(kind.clone(), |_| String::new()).tx_state(
            "a",
            StateOptions::new().terminal(),
            |ctx| Box::pin(async move { Transition::complete(&"ok", Some(ctx.data)) }),
        ))
        .unwrap();
    let (asking, spec) = asks("asks");
    rig.wf.register(spec).unwrap();

    // The first run by id cannot be advanced: its next ledger row is taken.
    let broken = strand(&rig, &kind).await;
    let now = rig.clock_dyn.now();
    sqlx::query(
        "INSERT INTO fw_workflow_transitions (run_id, seq, client_id, state_name, state_kind, \
         outcome, attempts, started_at, finished_at, duration_ms) \
         VALUES ($1, 1, 'acme', 'a', 'TX', 'GOTO', 1, $2, $2, 0)",
    )
    .bind(&broken)
    .bind(seroni_db::PgTimestamptz(now))
    .execute(rig.db.pool())
    .await
    .unwrap();
    let stranded = strand(&rig, &kind).await;
    let signalled = rig.start(asking).await;
    let first = WorkflowDelivery {
        run: signalled.clone(),
        seq: 1,
        deadline: false,
    };
    rig.wf.deliver(&cx(), &first).await.unwrap();
    rig.wf
        .resume_direct(
            &cx(),
            &decision().for_key("k"),
            Some(&1),
            ResumeOptions::new(),
        )
        .await
        .unwrap();

    // Inside the time a step may take, a RUNNING run is not stranded; a lost signal is.
    rig.clock.advance(SignedDuration::from_mins(3));
    assert_eq!(rig.wf.repair().await.unwrap(), 1);
    assert_eq!(ended(&rig, &signalled).await.0, "COMPLETED");
    assert_eq!(ended(&rig, &stranded).await.0, "RUNNING");

    rig.clock.advance(SignedDuration::from_mins(10));
    assert!(rig.wf.repair().await.is_err(), "the broken run is reported");
    assert_eq!(ended(&rig, &stranded).await.0, "COMPLETED");
    assert_eq!(ended(&rig, &broken).await.0, "RUNNING");
}

/// How a run of the kind in [`a_run_that_is_purged_keeps_no_data_however_it_ends`] ends.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Ends {
    Completed,
    Failed,
    Cancelled,
    AtDeadline,
}

#[tokio::test]
async fn a_run_that_is_purged_keeps_no_data_however_it_ends() {
    const SIGNAL: &str = "s3cret-signal-5a0d";
    const DETAIL: &str = "s3cret-detail-77e1";
    let (told, later, never) = (
        Token::<String>::new("told").for_key("k"),
        Token::<String>::new("later").for_key("k"),
        Token::<String>::new("never").for_key("k"),
    );
    for (ends, purge) in [
        (Ends::Completed, true),
        (Ends::Failed, true),
        (Ends::Cancelled, true),
        (Ends::AtDeadline, true),
        (Ends::Failed, false),
    ] {
        let rig = rig(true).await;
        let kind = K::new("purged", "w")
            .purge_when_finished(purge)
            .time_limit(SignedDuration::from_hours(1));
        let (told_here, never_here) = (told.clone(), never.clone());
        rig.wf
            .register(
                S::define(kind.clone(), |_| common::SECRET_DATA.to_owned())
                    .wait_state(
                        "w",
                        StateOptions::new().transitions_to(["hold"]).terminal(),
                        move |_meta, _data| {
                            WaitSpec::<String>::new().on_signal(
                                told_here.clone(),
                                WaitMeta::label_only("told"),
                                move |sc, _| {
                                    Box::pin(async move {
                                        let data = Some(sc.data.clone());
                                        match ends {
                                            Ends::Completed => {
                                                Transition::complete(&common::SECRET_OUTPUT, data)
                                            }
                                            Ends::Failed => {
                                                Ok(Transition::fail("REFUSED", "refused", data))
                                            }
                                            Ends::Cancelled | Ends::AtDeadline => {
                                                Ok(Transition::go_to("hold", sc.data))
                                            }
                                        }
                                    })
                                },
                            )
                        },
                    )
                    .wait_state(
                        "hold",
                        StateOptions::new().terminal(),
                        move |_meta, _data| {
                            WaitSpec::<String>::new().on_signal(
                                never_here.clone(),
                                WaitMeta::label_only("never"),
                                |sc, _| {
                                    Box::pin(
                                        async move { Transition::complete(&"ok", Some(sc.data)) },
                                    )
                                },
                            )
                        },
                    ),
            )
            .unwrap();
        let run = rig
            .start_with(kind, StartOptions::new().claim(&later).claim(&told))
            .await;
        rig.run().await;
        sqlx::query("UPDATE fw_workflow_transitions SET detail = to_jsonb($1::text)")
            .bind(DETAIL)
            .execute(rig.db.pool())
            .await
            .unwrap();
        // the first is never consumed, the second is, by the turn that ends the run or before it
        for token in [&later, &told] {
            rig.wf
                .resume_direct(&cx(), token, Some(&SIGNAL.to_owned()), ResumeOptions::new())
                .await
                .unwrap();
        }
        rig.run().await;
        match ends {
            Ends::Completed | Ends::Failed => {}
            Ends::Cancelled => {
                sqlx::query("UPDATE fw_workflow_runs SET cancel_requested_at = updated_at")
                    .execute(rig.db.pool())
                    .await
                    .unwrap();
                let seq = sqlx::query_scalar("SELECT dispatch_seq::bigint FROM fw_workflow_runs")
                    .fetch_one(rig.db.pool())
                    .await
                    .unwrap();
                let wake = WorkflowDelivery {
                    run: run.clone(),
                    seq,
                    deadline: false,
                };
                rig.wf.deliver(&cx(), &wake).await.unwrap();
            }
            Ends::AtDeadline => {
                rig.clock.advance(SignedDuration::from_hours(1));
                rig.run().await;
            }
        }

        let state = ended(&rig, &run).await.0;
        let want = match ends {
            Ends::Completed => "COMPLETED",
            Ends::Failed | Ends::AtDeadline => "FAILED",
            Ends::Cancelled => "CANCELLED",
        };
        assert_eq!(state, want, "{ends:?}");
        let (signals, consumed): (i64, i64) =
            sqlx::query_as("SELECT count(*), count(consumed_at) FROM fw_workflow_resumes")
                .fetch_one(rig.db.pool())
                .await
                .unwrap();
        assert_eq!((signals, consumed), (2, 1), "{ends:?}");
        let stamped: bool = sqlx::query_scalar(
            "SELECT purged_at IS NOT DISTINCT FROM finished_at FROM fw_workflow_runs",
        )
        .fetch_one(rig.db.pool())
        .await
        .unwrap();
        assert_eq!(stamped, purge, "{ends:?}: purged_at");
        let kept: String = sqlx::query_scalar(
            "SELECT concat((SELECT string_agg(r::text, ' ') FROM fw_workflow_runs r), \
             (SELECT string_agg(s::text, ' ') FROM fw_workflow_resumes s), \
             (SELECT string_agg(t::text, ' ') FROM fw_workflow_transitions t), \
             (SELECT string_agg(o::text, ' ') FROM outbox_messages o))",
        )
        .fetch_one(rig.db.pool())
        .await
        .unwrap();
        for secret in [
            common::SECRET_INPUT,
            common::SECRET_DATA,
            common::SECRET_OUTPUT,
            SIGNAL,
            DETAIL,
        ] {
            let there = !purge && secret != common::SECRET_OUTPUT;
            assert_eq!(kept.contains(secret), there, "{ends:?}: {secret} in {kept}");
        }
    }
}
