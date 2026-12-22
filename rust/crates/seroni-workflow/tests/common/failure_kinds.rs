//! The kinds of `conformance/workflows/failures.json`, as its `kinds` member describes them.

use std::sync::atomic::{AtomicU32, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use jiff::SignedDuration;
use seroni_db::Tx;
use seroni_workflow::{
    SignalContext, StateError, StateOptions, Token, Transition, WaitMeta, WaitSpec,
    WorkflowDelivery, Workflows,
};
use tokio::time;

use super::{Kind, PData, PDecision, Spec, out};

type Next = Result<Transition<PData>, StateError>;

const TEN: SignedDuration = SignedDuration::from_secs(10);

async fn effect(tx: &mut Tx, run: &str, label: &str) -> Result<(), StateError> {
    sqlx::query("INSERT INTO wf_effects (run_id, label) VALUES ($1, $2)")
        .bind(run)
        .bind(label)
        .execute(tx.conn())
        .await
        .map(|_| ())
        .map_err(|e| StateError::transient(e.to_string()))
}

fn define(name: &str, initial: &str) -> (Kind, Spec) {
    let kind = Kind::new(name, initial);
    let spec = Spec::define(kind.clone(), |_| PData::default());
    (kind, spec)
}

fn done(spec: Spec) -> Spec {
    spec.tx_state("done", StateOptions::new().terminal(), |ctx| {
        Box::pin(async move { Transition::complete(&out(true), Some(ctx.data)) })
    })
}

/// What goes wrong in the first call of a wait's signal handler.
#[derive(Clone, Copy)]
enum First {
    Fine,
    Flaky,
    Panic,
}

async fn decided(sc: SignalContext<'_, PData>, approved: bool, first: First, call: u32) -> Next {
    if !matches!(first, First::Fine) {
        effect(sc.tx, &sc.meta.id, "w").await?;
        if call == 0 {
            match first {
                First::Panic => panic!("signal handler"),
                First::Flaky | First::Fine => return Err(StateError::transient("flaky")),
            }
        }
    }
    let mut data = sc.data;
    data.n += 1;
    Transition::complete(&out(approved), Some(data))
}

/// The wait on `approval:k1` without a timeout.
fn approval(first: First, calls: &Arc<AtomicU32>) -> WaitSpec<PData> {
    let calls = Arc::clone(calls);
    WaitSpec::new().on_signal(
        Token::<PDecision>::new("approval").for_key("k1"),
        WaitMeta::default(),
        move |sc, payload| {
            let call = calls.fetch_add(1, SeqCst);
            Box::pin(decided(
                sc,
                payload.is_some_and(|p| p.approved),
                first,
                call,
            ))
        },
    )
}

fn waiting(name: &str, first: First, panics: bool) -> (Kind, Spec) {
    let (kind, spec) = define(name, "a");
    let mut options = StateOptions::new().terminal();
    if !matches!(first, First::Fine) {
        options = options.retries(2).backoff(vec![TEN]);
    }
    let calls = Arc::new(AtomicU32::new(0));
    let spec = spec
        .tx_state("a", StateOptions::new().transitions_to(["w"]), |ctx| {
            Box::pin(async move {
                let mut data = ctx.data;
                data.n += 1;
                Ok(Transition::go_to("w", data))
            })
        })
        .wait_state("w", options, move |_meta, _data| {
            assert!(!panics, "wait function");
            approval(first, &calls)
        });
    (kind, spec)
}

/// The kind of the other run of the step `occupy`.
pub(crate) fn occupier() -> (Kind, Spec) {
    let (kind, spec) = define("occupier", "w");
    let calls = Arc::new(AtomicU32::new(0));
    let spec = spec.wait_state("w", StateOptions::new().terminal(), move |_meta, _data| {
        approval(First::Fine, &calls)
    });
    (kind, spec)
}

fn transactional(name: &str, sql_error: bool) -> (Kind, Spec) {
    let (kind, spec) = define(name, "a");
    let calls = Arc::new(AtomicU32::new(0));
    let options = StateOptions::new()
        .transitions_to(["done"])
        .retries(if sql_error { 2 } else { 3 })
        .backoff(vec![TEN]);
    let spec = spec.tx_state("a", options, move |ctx| {
        let call = calls.fetch_add(1, SeqCst);
        Box::pin(async move {
            effect(ctx.tx, &ctx.meta.id, "a").await?;
            if sql_error {
                sqlx::query("SELECT 1/0")
                    .execute(ctx.tx.conn())
                    .await
                    .map_err(|e| StateError::transient(e.to_string()))?;
            }
            if call == 0 {
                return Err(StateError::transient("flaky"));
            }
            let mut data = ctx.data;
            data.n += 1;
            Ok(Transition::go_to("done", data))
        })
    });
    (kind, done(spec))
}

/// The kinds whose external state is delivered again before its first call returns.
fn overlapping(
    name: &str,
    fails: bool,
    sleeps: bool,
    keys: &Arc<Mutex<Vec<String>>>,
    wf: &Workflows,
) -> (Kind, Spec) {
    let (kind, spec) = define(name, "charge");
    let calls = Arc::new(AtomicU32::new(0));
    let (keys, wf) = (Arc::clone(keys), wf.clone());
    let options = StateOptions::new()
        .transitions_to(["ship"])
        .retries(3)
        .backoff(vec![TEN])
        .on_permanent_failure("refund");
    let spec = spec
        .external_state("charge", options, move |ctx| {
            let (keys, wf, calls) = (Arc::clone(&keys), wf.clone(), Arc::clone(&calls));
            Box::pin(async move {
                keys.lock()
                    .unwrap()
                    .push(format!("{}:{}", ctx.attempt, ctx.idempotency_key()));
                if calls.fetch_add(1, SeqCst) == 0 {
                    let again = WorkflowDelivery {
                        run: ctx.meta.id.clone(),
                        seq: 1,
                        deadline: false,
                    };
                    Box::pin(wf.deliver(&ctx.context, &again))
                        .await
                        .map_err(|e| StateError::transient(e.to_string()))?;
                    if fails {
                        return Err(StateError::fatal("duplicate", "already charging"));
                    }
                }
                let mut data = ctx.data;
                data.n += 1;
                Ok(Transition::go_to("ship", data))
            })
        })
        .tx_state(
            "ship",
            StateOptions::new().transitions_to(["done"]),
            move |ctx| {
                Box::pin(async move {
                    effect(ctx.tx, &ctx.meta.id, "ship").await?;
                    Ok(if sleeps {
                        Transition::sleep(SignedDuration::from_hours(1), "done", ctx.data)
                    } else {
                        Transition::go_to("done", ctx.data)
                    })
                })
            },
        );
    let spec = done(spec).tx_state("refund", StateOptions::new().terminal(), |ctx| {
        Box::pin(async move { Transition::complete(&out(false), Some(ctx.data)) })
    });
    (kind, spec)
}

fn step_timeout(name: &str, keys: &Arc<Mutex<Vec<String>>>) -> (Kind, Spec) {
    let (kind, spec) = define(name, "call");
    let keys = Arc::clone(keys);
    let options = StateOptions::new()
        .transitions_to(["done"])
        .step_timeout(SignedDuration::from_millis(100));
    let spec = spec.external_state("call", options, move |ctx| {
        let keys = Arc::clone(&keys);
        Box::pin(async move {
            keys.lock()
                .unwrap()
                .push(format!("{}:{}", ctx.attempt, ctx.idempotency_key()));
            // Cancellation is the drop of this future, here.
            time::sleep(Duration::from_secs(10)).await;
            Ok(Transition::go_to("done", ctx.data))
        })
    });
    (kind, done(spec))
}

pub(crate) fn kind_of(name: &str, keys: &Arc<Mutex<Vec<String>>>, wf: &Workflows) -> (Kind, Spec) {
    match name {
        "f-tx-flaky" => transactional(name, false),
        "f-tx-sql-error" => transactional(name, true),
        "f-wait" => waiting(name, First::Fine, false),
        "f-signal-flaky" => waiting(name, First::Flaky, false),
        "f-signal-panic" => waiting(name, First::Panic, false),
        "f-wait-panic" => waiting(name, First::Fine, true),
        "f-late-failure" => overlapping(name, true, false, keys, wf),
        "f-late-success" => overlapping(name, false, false, keys, wf),
        "f-late-failure-active" => overlapping(name, true, true, keys, wf),
        "f-step-timeout" => step_timeout(name, keys),
        other => panic!("the vector names a kind this runner does not define: {other}"),
    }
}
