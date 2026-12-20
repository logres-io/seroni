//! The idempotency key of an external state (`docs/contracts/workflows.md`, `ExternalState`): one
//! key for every attempt of one entry into the state, a new key for a later entry.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

mod common;

use std::sync::{Arc, Mutex};

use jiff::SignedDuration;
use seroni_workflow::{StateError, StateOptions, Transition, WorkflowKind, WorkflowSpec};

use common::rig;

/// `pay` asks for a retry on its first attempt and succeeds on its second; `check` then sends the
/// run back to `pay` once, so `pay` is entered twice. The key of the retried attempt equals the
/// key of the first, and the second entry has a key of its own.
#[tokio::test]
async fn the_key_is_stable_across_retries_of_one_entry_and_new_for_the_next_entry() {
    let rig = rig(false).await;
    let kind: WorkflowKind<String, String, String> = WorkflowKind::new("pay-flow", "pay");
    let seen: Arc<Mutex<Vec<(i32, String)>>> = Arc::new(Mutex::new(Vec::new()));
    let log = Arc::clone(&seen);
    let spec = WorkflowSpec::define(kind.clone(), |_| "first".to_owned())
        .external_state(
            "pay",
            StateOptions::new().retries(3).transitions_to(["check"]),
            move |ctx| {
                let log = Arc::clone(&log);
                Box::pin(async move {
                    log.lock()
                        .unwrap()
                        .push((ctx.attempt, ctx.idempotency_key()));
                    // The first entry's first attempt fails; every other attempt succeeds.
                    if ctx.data == "first" && ctx.attempt == 1 {
                        return Err(StateError::retry_after(
                            SignedDuration::from_secs(30),
                            "gateway 429",
                        ));
                    }
                    Ok(Transition::go_to("check", ctx.data))
                })
            },
        )
        .tx_state(
            "check",
            StateOptions::new().transitions_to(["pay", "end"]),
            |ctx| {
                Box::pin(async move {
                    if ctx.data == "first" {
                        Ok(Transition::go_to("pay", "second".to_owned()))
                    } else {
                        Ok(Transition::go_to("end", ctx.data))
                    }
                })
            },
        )
        .tx_state("end", StateOptions::new().terminal(), |ctx| {
            Box::pin(async move { Transition::complete(&"ok", Some(ctx.data)) })
        });
    rig.wf.register(spec).expect("register");
    let id = rig.start(kind).await;

    rig.run().await;
    rig.clock.advance(SignedDuration::from_secs(31));
    rig.run().await;

    let seen = seen.lock().unwrap().clone();
    assert_eq!(
        seen.iter().map(|(a, _)| *a).collect::<Vec<_>>(),
        vec![1, 2, 1],
        "attempts: first entry twice, second entry once ({seen:?})"
    );
    let prefix = format!("{id}:pay:");
    for (_, key) in &seen {
        assert!(
            key.starts_with(&prefix),
            "{key} does not start with {prefix}"
        );
    }
    assert_eq!(seen[0].1, seen[1].1, "a retry keeps the key: {seen:?}");
    assert_ne!(
        seen[0].1, seen[2].1,
        "a later entry has its own key: {seen:?}"
    );
}
