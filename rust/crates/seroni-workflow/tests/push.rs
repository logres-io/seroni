//! `workflow.changed` pushes (`docs/contracts/workflows.md` section 9, push contract section 18):
//! `PUSH` rows of the outbox, written in the transaction of the transition they report.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

mod common;

use std::sync::Arc;

use common::{SECRET_DATA, SECRET_INPUT, SECRET_OUTPUT, rig};

use jiff::SignedDuration;
use serde_json::{Value, json};
use seroni_test::OutboxPush;
use seroni_workflow::{
    Stage, StateOptions, Token, Transition, WaitMeta, WaitSpec, WorkflowKind, WorkflowSpec,
};

/// The result of running one workflow to its end: its id and the `PUSH` rows it wrote.
struct Outcome {
    run_id: String,
    pushes: Vec<OutboxPush>,
}

/// Runs `a -> b -> c` to completion. `a` moves the clock on by `advance_in_a` before it goes to
/// `b`, so a test decides whether the first `goto` is inside the progress interval of the push
/// written when the run started. `b` goes to `c` at once; `c` completes the run.
async fn run_flow(with_pushes: bool, advance_in_a: SignedDuration) -> Outcome {
    let rig = rig(with_pushes).await;
    let kind: WorkflowKind<String, String, String> =
        WorkflowKind::new("push-flow", "a").stages(vec![
            Stage::new("review", "Review"),
            Stage::new("done", "Done"),
        ]);
    let tick = Arc::clone(&rig.clock);
    let spec = WorkflowSpec::define(kind.clone(), |_input| SECRET_DATA.to_owned())
        .tx_state("a", StateOptions::new().transitions_to(["b"]), move |ctx| {
            let tick = Arc::clone(&tick);
            Box::pin(async move {
                tick.advance(advance_in_a);
                Ok(Transition::go_to("b", ctx.data))
            })
        })
        .tx_state(
            "b",
            StateOptions::new().stage("review").transitions_to(["c"]),
            |ctx| Box::pin(async move { Ok(Transition::go_to("c", ctx.data)) }),
        )
        .tx_state("c", StateOptions::new().stage("done").terminal(), |ctx| {
            Box::pin(async move { Transition::complete(&SECRET_OUTPUT, Some(ctx.data)) })
        });
    rig.wf.register(spec).expect("register workflow");
    let run_id = rig.start(kind).await;
    rig.run().await;
    Outcome {
        run_id,
        pushes: rig.pushes().await,
    }
}

/// (a) A run that advances writes `workflow.changed` rows with exactly the contract's members on the run's topic, for the run's client.
#[tokio::test]
async fn an_advancing_run_writes_the_push_with_the_exact_data() {
    let o = run_flow(true, SignedDuration::from_secs(2)).await;
    let topic = format!("orders:workflow:{}", o.run_id);
    // The start, `a -> b` (2s after the start's push), and the end; `b -> c` is inside the interval.
    assert_eq!(o.pushes.len(), 3, "{:?}", o.pushes);
    for p in &o.pushes {
        assert_eq!(p.topic(), topic);
        assert_eq!(p.event_type(), "workflow.changed");
        assert_eq!(p.message_group.as_deref(), Some(topic.as_str()));
        assert_eq!(p.client_id, "acme");
    }
    let id = &o.run_id;
    assert_eq!(
        o.pushes[0].data(),
        &json!({"id": id, "workflow": "push-flow", "state": "RUNNING", "currentState": "a", "transitions": 0})
    );
    assert_eq!(
        o.pushes[1].data(),
        &json!({"id": id, "workflow": "push-flow", "state": "RUNNING", "currentState": "b", "stage": "review", "transitions": 1})
    );
    assert_eq!(
        o.pushes[2].data(),
        &json!({"id": id, "workflow": "push-flow", "state": "COMPLETED", "currentState": "c", "stage": "done", "transitions": 3})
    );
}

/// (b) A `goto` inside `workflow.progress-interval` of the run's last push writes nothing; one
/// after it does.
#[tokio::test]
async fn a_goto_inside_the_progress_interval_is_throttled() {
    let inside = run_flow(true, SignedDuration::ZERO).await;
    let after = run_flow(true, SignedDuration::from_secs(2)).await;
    assert_eq!(
        inside.pushes.len(),
        2,
        "start and end only: {:?}",
        inside.pushes
    );
    assert_eq!(after.pushes.len(), 3, "{:?}", after.pushes);
    assert_eq!(inside.pushes[0].data()["currentState"], "a");
}

/// (c) The terminal transition publishes even inside the interval of the last push.
#[tokio::test]
async fn the_terminal_transition_always_publishes() {
    let o = run_flow(true, SignedDuration::ZERO).await;
    let last = o.pushes.last().expect("a push");
    assert_eq!(last.data()["state"], "COMPLETED");
    assert_eq!(last.data()["currentState"], "c");
}

/// (d) A workflow module built without the handle writes no push row.
#[tokio::test]
async fn without_a_handle_no_row_is_written() {
    let o = run_flow(false, SignedDuration::from_secs(2)).await;
    assert!(o.pushes.is_empty(), "{:?}", o.pushes);
}

/// (e) The data holds a run's state and position only: never its input, data or output.
#[tokio::test]
async fn the_data_never_holds_input_data_or_output() {
    let o = run_flow(true, SignedDuration::from_secs(2)).await;
    assert!(!o.pushes.is_empty());
    for p in &o.pushes {
        let text = p.payload.to_string();
        for secret in [SECRET_INPUT, SECRET_DATA, SECRET_OUTPUT] {
            assert!(!text.contains(secret), "{secret} is in {text}");
        }
        let keys: Vec<&String> = p.data().as_object().unwrap().keys().collect();
        for k in keys {
            assert!(
                [
                    "id",
                    "workflow",
                    "state",
                    "currentState",
                    "stage",
                    "transitions"
                ]
                .contains(&k.as_str()),
                "unexpected member {k}"
            );
        }
        assert!(matches!(p.data()["transitions"], Value::Number(_)));
    }
}

fn text(v: &str) -> String {
    v.to_owned()
}

/// A run that goes to a terminal state ends with the count of its transition rows, the same as
/// the Go engine: the terminal transition is counted in the stored `transitions` and in the push.
/// Go's numbers for this workflow: run `COMPLETED`, `transitions` 2; rows 1 `work` `GOTO`
/// `done` and 2 `done` `COMPLETED`; pushes `RUNNING work 0` and `COMPLETED done 2`.
#[tokio::test]
async fn a_completed_run_counts_its_terminal_transition() {
    let rig = rig(true).await;
    let kind: WorkflowKind<String, String, String> = WorkflowKind::new("s1", "work");
    let spec = WorkflowSpec::define(kind.clone(), |_| String::new())
        .tx_state(
            "work",
            StateOptions::new().transitions_to(["done"]),
            |ctx| Box::pin(async move { Ok(Transition::go_to("done", ctx.data)) }),
        )
        .tx_state("done", StateOptions::new().terminal(), |ctx| {
            Box::pin(async move { Transition::complete(&"ok", Some(ctx.data)) })
        });
    rig.wf.register(spec).expect("register");
    let id = rig.start(kind).await;
    rig.run().await;

    assert_eq!(
        rig.run_row(&id).await,
        (text("COMPLETED"), text("done"), 2, true)
    );
    assert_eq!(
        rig.transition_rows(&id).await,
        vec![
            (
                1,
                text("work"),
                text("TX"),
                text("GOTO"),
                Some(text("done"))
            ),
            (2, text("done"), text("TX"), text("COMPLETED"), None),
        ]
    );
    let pushes = rig.pushes().await;
    assert_eq!(pushes.len(), 2, "{pushes:?}");
    assert_eq!(
        pushes[0].data(),
        &json!({"id": id, "workflow": "s1", "state": "RUNNING", "currentState": "work", "transitions": 0})
    );
    assert_eq!(
        pushes[1].data(),
        &json!({"id": id, "workflow": "s1", "state": "COMPLETED", "currentState": "done", "transitions": 2})
    );
}

/// A run that ends by `Transition::fail` counts the failing transition too. Go's numbers: run
/// `FAILED`, `transitions` 1; one row, 1 `work` `FAILED`; pushes `RUNNING work 0`, `FAILED work 1`.
#[tokio::test]
async fn a_permanently_failed_run_counts_its_failing_transition() {
    let rig = rig(true).await;
    let kind: WorkflowKind<String, String, String> = WorkflowKind::new("s2", "work");
    let spec = WorkflowSpec::define(kind.clone(), |_| String::new()).tx_state(
        "work",
        StateOptions::new().terminal(),
        |ctx| Box::pin(async move { Ok(Transition::fail("BAD", "permanent", Some(ctx.data))) }),
    );
    rig.wf.register(spec).expect("register");
    let id = rig.start(kind).await;
    rig.run().await;

    assert_eq!(
        rig.run_row(&id).await,
        (text("FAILED"), text("work"), 1, true)
    );
    assert_eq!(
        rig.transition_rows(&id).await,
        vec![(1, text("work"), text("TX"), text("FAILED"), None)]
    );
    let pushes = rig.pushes().await;
    assert_eq!(pushes.len(), 2, "{pushes:?}");
    assert_eq!(
        pushes[1].data(),
        &json!({"id": id, "workflow": "s2", "state": "FAILED", "currentState": "work", "transitions": 1})
    );
}

/// A run whose first state is a wait state starts like any other: `QUEUED` becomes `RUNNING`
/// (`started_at` set) with its push, then the wait parks it as `WAITING` with a `WAIT` transition.
/// Go's numbers: before delivery `QUEUED`, 0, `started_at` unset; after, `WAITING` on `hold`,
/// `transitions` 1, `started_at` set, one row `1 hold WAIT WAIT`; pushes `RUNNING hold 0` then
/// `WAITING hold 1`.
#[tokio::test]
async fn a_run_whose_first_state_waits_starts_then_waits() {
    let rig = rig(true).await;
    let kind: WorkflowKind<String, String, String> = WorkflowKind::new("s3", "hold");
    let tok: Token<String> = Token::new("s3-signal");
    let spec = WorkflowSpec::define(kind.clone(), |_| String::new())
        .wait_state(
            "hold",
            StateOptions::new().transitions_to(["done"]),
            move |meta, _data| {
                WaitSpec::<String>::new().on_signal(
                    tok.for_key(&meta.id),
                    WaitMeta::for_role("ops", "Release"),
                    |sc, _payload| Box::pin(async move { Ok(Transition::go_to("done", sc.data)) }),
                )
            },
        )
        .tx_state("done", StateOptions::new().terminal(), |ctx| {
            Box::pin(async move { Transition::complete(&"ok", Some(ctx.data)) })
        });
    rig.wf.register(spec).expect("register");
    let id = rig.start(kind).await;
    assert_eq!(
        rig.run_row(&id).await,
        (text("QUEUED"), text("hold"), 0, false)
    );
    assert!(rig.pushes().await.is_empty());

    rig.run().await;
    assert_eq!(
        rig.run_row(&id).await,
        (text("WAITING"), text("hold"), 1, true)
    );
    assert_eq!(
        rig.transition_rows(&id).await,
        vec![(1, text("hold"), text("WAIT"), text("WAIT"), None)]
    );
    let pushes = rig.pushes().await;
    assert_eq!(pushes.len(), 2, "{pushes:?}");
    assert_eq!(
        pushes[0].data(),
        &json!({"id": id, "workflow": "s3", "state": "RUNNING", "currentState": "hold", "transitions": 0})
    );
    assert_eq!(
        pushes[1].data(),
        &json!({"id": id, "workflow": "s3", "state": "WAITING", "currentState": "hold", "transitions": 1})
    );
}
