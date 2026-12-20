//! `conformance/workflows/tokens.json`: how long a run holds a wait token, and what a signal for
//! that token does at each moment. The kinds are the ones the file describes (`t-release`,
//! `t-keep`); every case's resume outcomes and its final status, `data.got` and waiting state are
//! checked.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

mod common;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::{env, fs};

use jiff::SignedDuration;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use seroni_core::metrics::Metrics;
use seroni_core::{BoxFuture, ClientId, Context, Ids, PrincipalId};
use seroni_db::Reader;
use seroni_usecase::{
    Authorized, DomainEvent, ErrorCode, ErrorKind, EventMetadata, EventType, Grant, ModuleStep,
    Plan, UseCase, UseCaseError, UseCaseName, UseCases, Valid,
};
use seroni_workflow::testing::WorkflowTestPlatform;
use seroni_workflow::{
    CODE_WAIT_NOT_FOUND, ResumeOptions, SignalContext, StartOptions, StateError, StateOptions,
    Token, TokenRef, Transition, WaitMeta, WaitSpec, WorkflowError, WorkflowKind, WorkflowSpec,
};

use common::{Rig, rig};

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct TIn {}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct TData {
    got: Vec<i64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct TOut {
    ok: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Decision {
    v: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct GoOn {}

type Kind = WorkflowKind<TIn, TData, TOut>;
type Spec = WorkflowSpec<TIn, TData, TOut>;

/// `t-release` and `t-keep`: `ask` waits on `decision:k1` (timeout 1h to `hold`); its handler
/// appends `v` and completes at two entries, otherwise goes to `hold`; `hold` waits on `go-on:k1`
/// and goes back to `ask`. `t-keep` declares the wait of `ask` to keep its tokens.
fn kind_of(name: &str) -> (Kind, Spec) {
    let keep = match name {
        "t-release" => false,
        "t-keep" => true,
        other => panic!("the file names a kind this runner does not define: {other}"),
    };
    let kind = Kind::new(name, "ask");
    let decision: Token<Decision> = Token::new("decision");
    let go_on: Token<GoOn> = Token::new("go-on");
    let spec = Spec::define(kind.clone(), |_| TData::default())
        .wait_state(
            "ask",
            StateOptions::new()
                .transitions_to(["hold"])
                .timeout_target("hold")
                .terminal(),
            move |_meta, _data| {
                let wait = WaitSpec::<TData>::new()
                    .on_signal(
                        decision.for_key("k1"),
                        WaitMeta::label_only("decision"),
                        |sc, payload: Option<Decision>| {
                            Box::pin(async move {
                                let mut data = sc.data;
                                data.got.push(payload.expect("decision payload").v);
                                if data.got.len() == 2 {
                                    Transition::complete(&TOut { ok: true }, Some(data))
                                } else {
                                    Ok(Transition::go_to("hold", data))
                                }
                            })
                        },
                    )
                    .with_timeout(SignedDuration::from_hours(1), "hold", |d| d);
                if keep { wait.keep_tokens() } else { wait }
            },
        )
        .wait_state(
            "hold",
            StateOptions::new().transitions_to(["ask"]),
            move |_meta, _data| {
                WaitSpec::<TData>::new().on_signal(
                    go_on.for_key("k1"),
                    WaitMeta::label_only("go on"),
                    |sc, _payload: Option<GoOn>| {
                        Box::pin(async move { Ok(Transition::go_to("ask", sc.data)) })
                    },
                )
            },
        );
    (kind, spec)
}

#[derive(Serialize)]
struct Acted {
    #[serde(skip)]
    meta: EventMetadata,
}

impl DomainEvent for Acted {
    const TYPE: EventType = EventType::of("orders:test:wf:acted");

    fn metadata(&self) -> &EventMetadata {
        &self.meta
    }
}

type MakeStep =
    Box<dyn Fn(&Context) -> Result<(String, ModuleStep<'static>), WorkflowError> + Send + Sync>;

/// A use case that carries one plan step of the workflow module (start or resume).
struct Act {
    make: MakeStep,
    ids: Ids,
    clock: Arc<dyn seroni_core::Clock>,
    subject: Arc<Mutex<String>>,
}

impl UseCase for Act {
    const NAME: UseCaseName = UseCaseName::of("tokens-act");
    type Command = String;
    type Event = Acted;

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
        let (subject, step) = (self.make)(ctx)
            .map_err(|e| UseCaseError::conflict(ErrorCode::of("TOKENS_STEP"), e.to_string()))?;
        *self.subject.lock().unwrap() = subject.clone();
        let meta = EventMetadata::new(
            self.ids.generate(),
            Acted::TYPE,
            &subject,
            self.clock.now(),
            ctx,
        );
        Ok(Plan::emit(Acted { meta }).and_step(step))
    }
}

async fn act(rig: &Rig, cx: &Context, make: MakeStep) -> Result<String, UseCaseError> {
    let ids = Ids::new(rig.clock_dyn.clone());
    let runner = UseCases::new(
        rig.db.clone(),
        rig.clock_dyn.clone(),
        ids.clone(),
        &Metrics::noop(),
    )
    .expect("use case runner");
    let subject = Arc::new(Mutex::new(String::new()));
    let uc = Act {
        make,
        ids,
        clock: rig.clock_dyn.clone(),
        subject: Arc::clone(&subject),
    };
    runner.run(&uc, cx, "act".to_owned()).await?;
    let id = subject.lock().unwrap().clone();
    Ok(id)
}

fn parse_duration(s: &str) -> SignedDuration {
    let (n, unit) = s.split_at(s.len() - 1);
    let n: i64 = n.parse().expect("duration");
    match unit {
        "s" => SignedDuration::from_secs(n),
        "m" => SignedDuration::from_mins(n),
        "h" => SignedDuration::from_hours(n),
        other => panic!("duration unit {other}"),
    }
}

fn raw(token: &str) -> TokenRef<Value> {
    TokenRef::raw_token(token)
}

/// Runs one case; returns its differences from the file.
async fn run_case(case: &Value) -> Vec<String> {
    let mut diffs = Vec::new();
    let rig = rig(false).await;
    let (kind, spec) = kind_of(case["kind"].as_str().expect("kind"));
    rig.wf.register(spec).expect("register");
    let cx = Context::new(ClientId::new("acme").unwrap())
        .with_principal(PrincipalId::new("usr_1").unwrap());

    let claims: Vec<String> = case
        .get("claim")
        .and_then(Value::as_array)
        .map(|a| a.iter().map(|t| t.as_str().unwrap().to_owned()).collect())
        .unwrap_or_default();
    let wf = rig.wf.clone();
    let run_id = act(
        &rig,
        &cx,
        Box::new(move |ctx| {
            let mut opts = StartOptions::new();
            for t in &claims {
                opts = opts.claim(&raw(t));
            }
            let started = wf.start(ctx, &kind, &TIn {}, opts)?;
            Ok((started.id().to_owned(), started.into_step()))
        }),
    )
    .await
    .expect("start");

    let mut platform = WorkflowTestPlatform::new(rig.wf.clone(), rig.clock_dyn.clone());
    for (i, step) in case["steps"].as_array().expect("steps").iter().enumerate() {
        if step.get("deliver").is_some() {
            platform.run().await.expect("deliver");
        } else if let Some(d) = step.get("advance").and_then(Value::as_str) {
            rig.clock.advance(parse_duration(d));
        } else if let Some(token) = step.get("resume").and_then(Value::as_str) {
            let wf = rig.wf.clone();
            let token = token.to_owned();
            let data = step["data"].clone();
            let res = act(
                &rig,
                &cx,
                Box::new(move |ctx| {
                    let resumed = wf.resume(
                        ctx,
                        &raw(&token),
                        Some(&data),
                        ResumeOptions::new().require_active(),
                    )?;
                    Ok((token.clone(), resumed.into_step()))
                }),
            )
            .await;
            let outcome = match &res {
                Ok(_) => "stored".to_owned(),
                Err(e)
                    if e.kind() == ErrorKind::NotFound
                        && e.error_code().as_str() == CODE_WAIT_NOT_FOUND =>
                {
                    "not_found".to_owned()
                }
                Err(e) => format!("error {:?}: {e}", e.kind()),
            };
            let want = step["outcome"].as_str().expect("outcome");
            if outcome != want {
                diffs.push(format!(
                    "step {i} resume {}: expected {want}, Rust {outcome}",
                    step["resume"]
                ));
            }
        } else {
            panic!("the file has a step this runner does not know: {step}");
        }
    }

    let (status, current, data): (String, String, String) = sqlx::query_as(
        "SELECT state, current_state, data::text FROM fw_workflow_runs WHERE id = $1",
    )
    .bind(&run_id)
    .fetch_one(rig.db.pool())
    .await
    .expect("run row");
    let expect = &case["expect"];
    let want_status = expect["status"].as_str().expect("status");
    if status != want_status {
        diffs.push(format!("status: expected {want_status}, Rust {status}"));
    }
    let data: Value = serde_json::from_str(&data).expect("data");
    if data["got"] != expect["got"] {
        diffs.push(format!(
            "got: expected {}, Rust {}",
            expect["got"], data["got"]
        ));
    }
    if let Some(state) = expect.get("state").and_then(Value::as_str)
        && current != state
    {
        diffs.push(format!("state: expected {state}, Rust {current}"));
    }
    diffs
}

#[tokio::test]
async fn every_token_case_gives_the_files_outcomes() {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../conformance/workflows/tokens.json");
    let file: Value = serde_json::from_str(&fs::read_to_string(&path).expect("read tokens.json"))
        .expect("parse tokens.json");
    let cases = file["cases"].as_array().expect("cases");
    assert!(!cases.is_empty(), "the file holds cases");
    let mut failed = Vec::new();
    for case in cases {
        let name = case["name"].as_str().expect("name");
        let diffs = run_case(case).await;
        for d in &diffs {
            println!("DIFF {name}: {d}");
        }
        if !diffs.is_empty() {
            failed.push(format!("{name}: {} differences", diffs.len()));
        }
    }
    assert!(failed.is_empty(), "{failed:#?}");
}

fn to_hold(
    sc: SignalContext<'_, TData>,
    _payload: Option<GoOn>,
) -> BoxFuture<'_, Result<Transition<TData>, StateError>> {
    Box::pin(async move { Ok(Transition::go_to("hold", sc.data)) })
}

/// A wait on two signals: whichever branch wins, both tokens are released when the wait ends,
/// unless the wait keeps its tokens, in which case both stay with the run.
fn two_branch_kind(name: &str, keep: bool) -> (Kind, Spec) {
    let kind = Kind::new(name, "w");
    let a: Token<GoOn> = Token::new("a");
    let b: Token<GoOn> = Token::new("b");
    let go_on: Token<GoOn> = Token::new("go-on");
    let spec = Spec::define(kind.clone(), |_| TData::default())
        .wait_state(
            "w",
            StateOptions::new().transitions_to(["hold"]),
            move |_meta, _data| {
                let wait = WaitSpec::<TData>::new()
                    .on_signal(a.for_key("k1"), WaitMeta::label_only("a"), to_hold)
                    .on_signal(b.for_key("k1"), WaitMeta::label_only("b"), to_hold);
                if keep { wait.keep_tokens() } else { wait }
            },
        )
        .wait_state(
            "hold",
            StateOptions::new().terminal(),
            move |_meta, _data| {
                WaitSpec::<TData>::new().on_signal(
                    go_on.for_key("k1"),
                    WaitMeta::label_only("go on"),
                    |sc, _payload: Option<GoOn>| {
                        Box::pin(
                            async move { Transition::complete(&TOut { ok: true }, Some(sc.data)) },
                        )
                    },
                )
            },
        );
    (kind, spec)
}

#[tokio::test]
async fn a_two_branch_wait_releases_or_keeps_both_tokens() {
    for (keep, want) in [(false, "not_found"), (true, "stored")] {
        let rig = rig(false).await;
        let (kind, spec) = two_branch_kind(if keep { "t-two-keep" } else { "t-two" }, keep);
        rig.wf.register(spec).expect("register");
        let cx = Context::new(ClientId::new("acme").unwrap())
            .with_principal(PrincipalId::new("usr_1").unwrap());
        let wf = rig.wf.clone();
        act(
            &rig,
            &cx,
            Box::new(move |ctx| {
                let started = wf.start(ctx, &kind, &TIn {}, StartOptions::new())?;
                Ok((started.id().to_owned(), started.into_step()))
            }),
        )
        .await
        .expect("start");
        let mut platform = WorkflowTestPlatform::new(rig.wf.clone(), rig.clock_dyn.clone());
        platform.run().await.expect("deliver");
        let resume = |token: &'static str| {
            let wf = rig.wf.clone();
            Box::new(move |ctx: &Context| {
                let resumed = wf.resume(
                    ctx,
                    &raw(token),
                    Some(&serde_json::json!({})),
                    ResumeOptions::new().require_active(),
                )?;
                Ok((token.to_owned(), resumed.into_step()))
            }) as MakeStep
        };
        act(&rig, &cx, resume("a:k1")).await.expect("signal a");
        platform.run().await.expect("deliver");
        let res = act(&rig, &cx, resume("b:k1")).await;
        let got = match res {
            Ok(_) => "stored",
            Err(e) if e.error_code().as_str() == CODE_WAIT_NOT_FOUND => "not_found",
            Err(e) => panic!("unexpected error: {e}"),
        };
        assert_eq!(got, want, "keep = {keep}: the losing branch's token");
    }
}
