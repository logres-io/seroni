//! `conformance/workflows/ledger.json`: the record a workflow run leaves (its row, ledger rows,
//! wake jobs, pushes, end event, delivery answers and the external state's key per attempt), for
//! fourteen small runs, and `conformance/workflows/failures.json`: the same record of runs in which
//! something fails or arrives twice, with the rows the handlers committed. The kinds and the steps
//! are the ones the vectors describe; the references are `go/workflow/ledger_vector_test.go` and
//! `go/workflow/failures_vector_test.go`.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

mod common;
#[path = "common/failure_kinds.rs"]
mod failure_kinds;

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::{env, fs};

use jiff::{SignedDuration, Timestamp};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use seroni_core::metrics::Metrics;
use seroni_core::{ClientId, Context, ExecutionId, Ids, PrincipalId};
use seroni_db::{Db, Reader};
use seroni_usecase::{
    Authorized, DomainEvent, ErrorCode, EventMetadata, EventType, Grant, ModuleStep, Plan, UseCase,
    UseCaseError, UseCaseName, UseCases, Valid,
};
use seroni_workflow::testing::WorkflowTestPlatform;
use seroni_workflow::{
    ResumeOptions, Stage, StartOptions, StateError, StateOptions, Token, Transition, WaitMeta,
    WaitSpec, WorkflowDelivery, WorkflowDisposition, WorkflowError, WorkflowKind, WorkflowSpec,
};
use sqlx::{Column, Row};

use common::{Rig, rig};

/// Runs of the vector Rust does not yet equal, each with the reason: the test prints the gap and
/// fails if the run unexpectedly passes.
const GAPS: &[(&str, &str)] = &[];

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct PIn {}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct PData {
    n: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct POut {
    ok: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    late: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PDecision {
    approved: bool,
}

type Kind = WorkflowKind<PIn, PData, POut>;
type Spec = WorkflowSpec<PIn, PData, POut>;

fn out(ok: bool) -> POut {
    POut { ok, late: false }
}

/// The kinds of the vector, by name.
fn kind_of(name: &str, keys: &Arc<Mutex<Vec<String>>>) -> (Kind, Spec) {
    let ten = SignedDuration::from_secs(10);
    let external = |retries: u32, target: bool, fatal: bool, once: bool| {
        let kind = Kind::new(name, "call");
        let keys = Arc::clone(keys);
        let mut opts = StateOptions::new()
            .transitions_to(["done"])
            .retries(retries)
            .backoff(vec![ten]);
        if target {
            opts = opts.on_permanent_failure("refund");
        }
        let mut spec = Spec::define(kind.clone(), |_| PData::default())
            .external_state("call", opts, move |ctx| {
                let keys = Arc::clone(&keys);
                Box::pin(async move {
                    keys.lock()
                        .unwrap()
                        .push(format!("{}:{}", ctx.attempt, ctx.idempotency_key()));
                    if fatal {
                        return Err(StateError::fatal("card_declined", "declined"));
                    }
                    if once && ctx.attempt == 1 {
                        return Err(StateError::transient("flaky"));
                    }
                    if !once {
                        return Err(StateError::transient("boom"));
                    }
                    let mut data = ctx.data;
                    data.n += 1;
                    Ok(Transition::go_to("done", data))
                })
            })
            .tx_state("done", StateOptions::new().terminal(), |ctx| {
                Box::pin(async move { Transition::complete(&out(true), Some(ctx.data)) })
            });
        if target {
            spec = spec.tx_state("refund", StateOptions::new().terminal(), |ctx| {
                Box::pin(async move { Transition::complete(&out(false), Some(ctx.data)) })
            });
        }
        (kind, spec)
    };
    let sleeper = |hours: i64, time_limit: bool| {
        let mut kind = Kind::new(name, "a");
        if time_limit {
            kind = kind.time_limit(SignedDuration::from_hours(1));
        }
        let spec = Spec::define(kind.clone(), |_| PData::default())
            .tx_state("a", StateOptions::new().transitions_to(["b"]), move |ctx| {
                Box::pin(async move {
                    let mut data = ctx.data;
                    data.n += 1;
                    Ok(Transition::sleep(
                        SignedDuration::from_hours(hours),
                        "b",
                        data,
                    ))
                })
            })
            .tx_state("b", StateOptions::new().terminal(), |ctx| {
                Box::pin(async move {
                    let mut data = ctx.data;
                    data.n += 1;
                    Transition::complete(&out(true), Some(data))
                })
            });
        (kind, spec)
    };
    match name {
        "p-tx" => {
            let kind = Kind::new(name, "a").stages(vec![
                Stage::new("prep", "Preparing"),
                Stage::new("done", "Done"),
            ]);
            let spec = Spec::define(kind.clone(), |_| PData::default())
                .tx_state(
                    "a",
                    StateOptions::new().transitions_to(["b"]).stage("prep"),
                    |ctx| {
                        Box::pin(async move {
                            let mut data = ctx.data;
                            data.n += 1;
                            Ok(Transition::go_to("b", data))
                        })
                    },
                )
                .tx_state("b", StateOptions::new().terminal().stage("done"), |ctx| {
                    Box::pin(async move {
                        let mut data = ctx.data;
                        data.n += 1;
                        Transition::complete(&out(true), Some(data))
                    })
                });
            (kind, spec)
        }
        "p-ext-once" => external(3, false, false, true),
        "p-exhausted" => external(2, false, false, false),
        "p-exhausted-target" => external(2, true, false, false),
        "p-fatal" => external(3, false, true, false),
        "p-fatal-target" => external(3, true, true, false),
        "p-sleep" => sleeper(1, false),
        "p-deadline" => sleeper(2, true),
        "p-wait" => {
            let kind = Kind::new(name, "a");
            let tok: Token<PDecision> = Token::new("approval");
            let spec = Spec::define(kind.clone(), |_| PData::default())
                .tx_state("a", StateOptions::new().transitions_to(["w"]), |ctx| {
                    Box::pin(async move {
                        let mut data = ctx.data;
                        data.n += 1;
                        Ok(Transition::go_to("w", data))
                    })
                })
                .wait_state(
                    "w",
                    StateOptions::new().timeout_target("late").terminal(),
                    move |_meta, _data| {
                        WaitSpec::<PData>::new()
                            .on_signal(
                                tok.for_key("k1"),
                                WaitMeta::label_only("approval"),
                                |sc, payload: Option<PDecision>| {
                                    Box::pin(async move {
                                        let mut data = sc.data;
                                        data.n += 1;
                                        let approved = payload.is_some_and(|p| p.approved);
                                        Transition::complete(&out(approved), Some(data))
                                    })
                                },
                            )
                            .with_timeout(SignedDuration::from_hours(1), "late", |d| d)
                    },
                )
                .tx_state("late", StateOptions::new().terminal(), |ctx| {
                    Box::pin(async move {
                        let mut data = ctx.data;
                        data.n += 1;
                        Transition::complete(
                            &POut {
                                ok: false,
                                late: true,
                            },
                            Some(data),
                        )
                    })
                });
            (kind, spec)
        }
        "p-loop" => {
            let kind = Kind::new(name, "a").max_transitions(3);
            let spec = Spec::define(kind.clone(), |_| PData::default())
                .tx_state("a", StateOptions::new().transitions_to(["b"]), |ctx| {
                    Box::pin(async move {
                        let mut data = ctx.data;
                        data.n += 1;
                        Ok(Transition::go_to("b", data))
                    })
                })
                .tx_state("b", StateOptions::new().transitions_to(["a"]), |ctx| {
                    Box::pin(async move {
                        let mut data = ctx.data;
                        data.n += 1;
                        Ok(Transition::go_to("a", data))
                    })
                });
            (kind, spec)
        }
        other => panic!("the vector names a kind this runner does not define: {other}"),
    }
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

/// A use case that carries one plan step of the workflow module (start, resume, cancel).
struct Act {
    make: MakeStep,
    ids: Ids,
    clock: Arc<dyn seroni_core::Clock>,
    subject: Arc<Mutex<String>>,
}

impl UseCase for Act {
    const NAME: UseCaseName = UseCaseName::of("ledger-act");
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
            .map_err(|e| UseCaseError::conflict(ErrorCode::of("LEDGER_STEP"), e.to_string()))?;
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

async fn act(rig: &Rig, cx: &Context, make: MakeStep) -> Result<String, String> {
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
    runner
        .run(&uc, cx, "act".to_owned())
        .await
        .map_err(|e| e.to_string())?;
    let id = subject.lock().unwrap().clone();
    Ok(id)
}

// ---- reading the record ------------------------------------------------------------------------

async fn rows(db: &Db, sql: &str, bind: Option<&str>) -> Vec<Map<String, Value>> {
    let q = sqlx::query(sql);
    let q = if let Some(b) = bind { q.bind(b) } else { q };
    let rows = q.fetch_all(db.pool()).await.expect("query");
    rows.iter()
        .map(|r| {
            r.columns()
                .iter()
                .enumerate()
                .map(|(i, c)| {
                    let v: Option<String> = r.try_get(i).expect("text column");
                    (c.name().to_owned(), v.map_or(Value::Null, Value::String))
                })
                .collect()
        })
        .collect()
}

fn tcol(c: &str) -> String {
    format!("(extract(epoch from {c})*1000)::bigint::text AS {c}")
}

fn offset(ms: i64, t0: i64) -> String {
    let d = ms - t0;
    if d % 1000 == 0 {
        format!("+{}s", d / 1000)
    } else {
        let s = format!("{}", d as f64 / 1000.0);
        format!("+{s}s")
    }
}

struct Mask {
    run: String,
    t0: i64,
    iso: Regex,
    dl: Regex,
}

impl Mask {
    fn string(&self, s: &str) -> String {
        let s = s.replace(&self.run, "RUN");
        let s = self
            .iso
            .replace_all(&s, |c: &regex::Captures<'_>| {
                let ts: Timestamp = c[1].parse().expect("timestamp");
                offset(ts.as_millisecond(), self.t0)
            })
            .into_owned();
        self.dl
            .replace(&s, |c: &regex::Captures<'_>| {
                let secs: i64 = c[1].parse().expect("seconds");
                format!(":dl:{}", offset(secs * 1000, self.t0))
            })
            .into_owned()
    }

    fn deep(&self, v: &Value) -> Value {
        match v {
            Value::String(s) => Value::String(self.string(s)),
            Value::Array(a) => Value::Array(a.iter().map(|x| self.deep(x)).collect()),
            Value::Object(o) => {
                Value::Object(o.iter().map(|(k, x)| (k.clone(), self.deep(x))).collect())
            }
            Value::Null | Value::Bool(_) | Value::Number(_) => v.clone(),
        }
    }

    fn row(&self, r: &Map<String, Value>) -> Value {
        const TIME: &[&str] = &[
            "started_at",
            "finished_at",
            "wake_at",
            "deadline_at",
            "progress_pushed_at",
            "cancel_requested_at",
        ];
        Value::Object(
            r.iter()
                .map(|(k, v)| {
                    let v = match (TIME.contains(&k.as_str()), v) {
                        (true, Value::String(ms)) => {
                            Value::String(offset(ms.parse().expect("ms"), self.t0))
                        }
                        _ => self.deep(v),
                    };
                    (k.clone(), v)
                })
                .collect(),
        )
    }
}

struct Trace {
    failures: Vec<String>,
    dispositions: Vec<String>,
}

async fn dump(rig: &Rig, run: &str, t0: i64, keys: &[String], trace: &Trace) -> Value {
    let mask = Mask {
        run: run.to_owned(),
        t0,
        iso: Regex::new(r"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)").unwrap(),
        dl: Regex::new(r":dl:(\d+)$").unwrap(),
    };
    let run_sql = format!(
        "SELECT workflow, state, current_state, stage, transitions::text AS transitions, \
         state_attempts::text AS state_attempts, dispatch_seq::text AS dispatch_seq, {}, {}, {}, {}, {}, {}, \
         cancel_reason, error_code, error_step, error_message, output::text AS output, data::text AS data \
         FROM fw_workflow_runs WHERE id = $1",
        tcol("started_at"),
        tcol("finished_at"),
        tcol("wake_at"),
        tcol("deadline_at"),
        tcol("progress_pushed_at"),
        tcol("cancel_requested_at"),
    );
    let run_row = rows(&rig.db, &run_sql, Some(run)).await;
    let tr_sql = format!(
        "SELECT seq::text AS seq, state_name, state_kind, outcome, next_state, signal_token, \
         attempts::text AS attempts, error_code, error_message, detail::text AS detail, actor_id, {}, {}, \
         duration_ms::text AS duration_ms FROM fw_workflow_transitions WHERE run_id = $1 ORDER BY seq",
        tcol("started_at"),
        tcol("finished_at"),
    );
    let transitions: Vec<Value> = rows(&rig.db, &tr_sql, Some(run))
        .await
        .iter()
        .map(|r| mask.row(r))
        .collect();
    let outbox = rows(
        &rig.db,
        "SELECT type, message_group, client_id, payload FROM outbox_messages \
         WHERE type IN ('DISPATCH_JOB','PUSH','EVENT') ORDER BY id",
        None,
    )
    .await;
    let (mut jobs, mut pushes, mut events) = (Vec::new(), Vec::new(), Vec::new());
    for o in &outbox {
        let kind = o["type"].as_str().unwrap();
        let group = o["message_group"].clone();
        let p: Value = serde_json::from_str(o["payload"].as_str().unwrap()).expect("payload");
        let p = p.as_object().unwrap().clone();
        match kind {
            "EVENT" => {
                if p.get("type").and_then(Value::as_str) == Some("orders:test:wf:acted") {
                    continue;
                }
                let mut e: Map<String, Value> = p
                    .iter()
                    .filter(|(k, _)| {
                        !["correlationId", "causationId", "deduplicationId"].contains(&k.as_str())
                    })
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect();
                if let Some(Value::String(s)) = e.get("data").cloned() {
                    e.insert("data".into(), serde_json::from_str(&s).expect("event data"));
                }
                let ctx: Vec<Value> = e
                    .get("contextData")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default()
                    .into_iter()
                    .map(|mut c| {
                        if c["key"] == "executionId" {
                            c["value"] = json!("(generated)");
                        }
                        c
                    })
                    .collect();
                e.insert("contextData".into(), Value::Array(ctx));
                e.insert("rowMessageGroup".into(), group);
                events.push(mask.deep(&Value::Object(e)));
            }
            "DISPATCH_JOB" => {
                let inner: Value =
                    serde_json::from_str(p.get("payload").and_then(Value::as_str).unwrap_or("{}"))
                        .expect("job payload");
                let mut j = Map::new();
                j.insert(
                    "idempotencyKey".into(),
                    p.get("idempotencyKey").cloned().unwrap_or(Value::Null),
                );
                j.insert(
                    "scheduledFor".into(),
                    p.get("scheduledFor").cloned().unwrap_or(Value::Null),
                );
                j.insert("code".into(), p.get("code").cloned().unwrap_or(Value::Null));
                j.insert("payload".into(), inner);
                j.insert("messageGroup".into(), group);
                const SKIP: &[&str] = &[
                    "id",
                    "correlationId",
                    "payload",
                    "idempotencyKey",
                    "scheduledFor",
                    "code",
                    "targetUrl",
                    "kind",
                    "source",
                    "payloadContentType",
                    "dataOnly",
                    "externalId",
                    "clientCode",
                ];
                for (k, v) in &p {
                    if !SKIP.contains(&k.as_str()) {
                        j.insert(k.clone(), v.clone());
                    }
                }
                jobs.push(mask.deep(&Value::Object(j)));
            }
            _ => {
                let mut q: Map<String, Value> = p
                    .iter()
                    .filter(|(k, _)| k.as_str() != "pushId")
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect();
                q.insert("messageGroup".into(), group);
                pushes.push(mask.deep(&Value::Object(q)));
            }
        }
    }
    json!({
        "run": run_row.first().map_or(json!({}), |r| mask.row(r)),
        "transitions": transitions,
        "wakeJobs": jobs,
        "pushes": pushes,
        "events": events,
        "dispositions": trace.dispositions,
        "externalKeys": keys.iter().map(|k| mask.string(k)).collect::<Vec<_>>(),
        "failures": trace.failures,
    })
}

// ---- running a case ----------------------------------------------------------------------------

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

/// Delivers `delivery` as the test platform does and records the answer.
async fn deliver_recorded(rig: &Rig, cx: &Context, delivery: &WorkflowDelivery, trace: &mut Trace) {
    match rig.wf.deliver(cx, delivery).await {
        Ok(WorkflowDisposition::Ack) => trace.dispositions.push("retryInMs=0".into()),
        Ok(WorkflowDisposition::Retry(d)) => trace
            .dispositions
            .push(format!("retryInMs={}", d.as_millis())),
        Err(e) => trace.failures.push(format!("deliver: {e}")),
    }
}

fn service() -> Context {
    Context::service(
        ClientId::new("acme").unwrap(),
        PrincipalId::new("svc_workflowtest").unwrap(),
    )
}

/// Starts another run that waits on `approval:k1`, and takes its rows out of the outbox.
async fn occupy(rig: &Rig, cx: &Context) {
    let (kind, spec) = failure_kinds::occupier();
    rig.wf.register(spec).expect("register the occupier");
    let wf = rig.wf.clone();
    let run = act(
        rig,
        cx,
        Box::new(move |ctx| {
            let started = wf.start(ctx, &kind, &PIn {}, StartOptions::new())?;
            Ok((started.id().to_owned(), started.into_step()))
        }),
    )
    .await
    .expect("start the occupier");
    let delivery = WorkflowDelivery {
        run: run.clone(),
        seq: 1,
        deadline: false,
    };
    rig.wf
        .deliver(&service(), &delivery)
        .await
        .expect("deliver the occupier's job");
    sqlx::query("DELETE FROM outbox_messages WHERE payload::text LIKE '%' || $1 || '%'")
        .bind(&run)
        .execute(rig.db.pool())
        .await
        .expect("drop the occupier's rows");
}

async fn run_case(kind_name: &str, steps: &[String]) -> Value {
    let rig = rig(true).await;
    let t0 = rig.clock_dyn.now().as_millisecond();
    let keys = Arc::new(Mutex::new(Vec::new()));
    let failures = kind_name.starts_with("f-");
    let (kind, spec) = if failures {
        sqlx::query(
            "CREATE TABLE wf_effects (run_id text NOT NULL, label text NOT NULL, n serial)",
        )
        .execute(rig.db.pool())
        .await
        .expect("wf_effects");
        failure_kinds::kind_of(kind_name, &keys, &rig.wf)
    } else {
        kind_of(kind_name, &keys)
    };
    rig.wf.register(spec).expect("register");
    let cx = Context::new(ClientId::new("acme").unwrap())
        .with_principal(PrincipalId::new("usr_1").unwrap());

    let wf = rig.wf.clone();
    let k = kind.clone();
    let run_id = act(
        &rig,
        &cx,
        Box::new(move |ctx| {
            let started = wf.start(ctx, &k, &PIn {}, StartOptions::new())?;
            Ok((started.id().to_owned(), started.into_step()))
        }),
    )
    .await
    .expect("start");

    let mut platform = WorkflowTestPlatform::new(rig.wf.clone(), rig.clock_dyn.clone());
    let mut trace = Trace {
        failures: Vec::new(),
        dispositions: Vec::new(),
    };
    let tok: Token<PDecision> = Token::new("approval");
    for step in steps {
        match step.as_str() {
            "run" => {
                if let Err(e) = platform.run().await {
                    trace.failures.push(format!("run: {e}"));
                }
            }
            s if s.starts_with("advance:") => rig.clock.advance(parse_duration(&s[8..])),
            "resume" => {
                let wf = rig.wf.clone();
                let tok = tok.clone();
                let r = act(
                    &rig,
                    &cx,
                    Box::new(move |ctx| {
                        let resumed = wf.resume(
                            ctx,
                            &tok.for_key("k1"),
                            Some(&PDecision { approved: true }),
                            ResumeOptions::new(),
                        )?;
                        Ok(("k1".to_owned(), resumed.into_step()))
                    }),
                )
                .await;
                if let Err(e) = r {
                    trace.failures.push(format!("resume: {e}"));
                }
            }
            "cancel" => {
                let wf = rig.wf.clone();
                let id = run_id.clone();
                let r = act(&rig, &cx, cancel_step(wf, id)).await;
                if let Err(e) = r {
                    trace.failures.push(format!("cancel: {e}"));
                }
            }
            "ghost" => {
                sqlx::query("UPDATE fw_workflow_runs SET workflow = 'ghost' WHERE id = $1")
                    .bind(&run_id)
                    .execute(rig.db.pool())
                    .await
                    .expect("ghost");
            }
            "deliver" => {
                let jobs = platform.jobs().await.expect("jobs");
                let Some(job) = jobs.first() else {
                    trace.failures.push("deliver: 0 jobs".to_owned());
                    continue;
                };
                let dcx = Context::service(
                    ClientId::new(&job.client_code).unwrap(),
                    PrincipalId::new("svc_workflowtest").unwrap(),
                )
                .with_execution(ExecutionId::new("exec-ledger").unwrap());
                deliver_recorded(&rig, &dcx, &job.delivery, &mut trace).await;
            }
            "occupy" => occupy(&rig, &cx).await,
            "redeliver" => {
                let pending: BTreeSet<String> = platform
                    .jobs()
                    .await
                    .expect("jobs")
                    .into_iter()
                    .map(|j| j.id)
                    .collect();
                let all = WorkflowTestPlatform::new(rig.wf.clone(), rig.clock_dyn.clone())
                    .jobs()
                    .await
                    .expect("jobs");
                let last = all
                    .iter()
                    .rfind(|j| !pending.contains(&j.id))
                    .expect("an acknowledged wake job");
                deliver_recorded(&rig, &service(), &last.delivery, &mut trace).await;
            }
            other => panic!("the vector has a step this runner does not know: {other}"),
        }
    }
    let keys = keys.lock().unwrap().clone();
    let mut record = dump(&rig, &run_id, t0, &keys, &trace).await;
    if failures {
        let effects: Vec<String> =
            sqlx::query_scalar("SELECT label FROM wf_effects WHERE run_id = $1 ORDER BY n")
                .bind(&run_id)
                .fetch_all(rig.db.pool())
                .await
                .expect("effects");
        record["effects"] = json!(effects);
    }
    record
}

fn cancel_step(wf: seroni_workflow::Workflows, id: String) -> MakeStep {
    Box::new(move |ctx| {
        let cancelled = wf.cancel(ctx, &id, "no longer needed")?;
        Ok((id.clone(), cancelled.into_step()))
    })
}

// ---- comparing ---------------------------------------------------------------------------------

fn diff(path: &str, expected: &Value, actual: &Value, out: &mut Vec<String>) {
    match (expected, actual) {
        (Value::Object(a), Value::Object(b)) => {
            let names: BTreeSet<&String> = a.keys().chain(b.keys()).collect();
            for k in names {
                match (a.get(k), b.get(k)) {
                    (Some(x), Some(y)) => diff(&format!("{path}.{k}"), x, y, out),
                    (Some(x), None) => out.push(format!("{path}.{k}: expected {x}, Rust absent")),
                    (None, Some(y)) => out.push(format!("{path}.{k}: expected absent, Rust {y}")),
                    (None, None) => {}
                }
            }
        }
        (Value::Array(a), Value::Array(b)) => {
            if a.len() != b.len() {
                out.push(format!(
                    "{path}: expected {} items, Rust {} items",
                    a.len(),
                    b.len()
                ));
            }
            for (i, (x, y)) in a.iter().zip(b).enumerate() {
                diff(&format!("{path}[{i}]"), x, y, out);
            }
        }
        (a, b) if a != b => out.push(format!("{path}: expected {a}, Rust {b}")),
        _ => {}
    }
}

#[tokio::test]
async fn the_record_of_every_run_is_the_vector() {
    check("ledger.json", 14).await;
}

#[tokio::test]
async fn the_record_of_every_failing_run_is_the_vector() {
    check("failures.json", 11).await;
}

async fn check(file: &str, count: usize) {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../conformance/workflows")
        .join(file);
    let vector: Value = serde_json::from_str(&fs::read_to_string(&path).expect("read the vector"))
        .expect("parse the vector");
    let runs: BTreeMap<String, Value> = vector["runs"]
        .as_object()
        .expect("runs")
        .iter()
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    assert_eq!(runs.len(), count, "the runs of {file}");
    let only = env::var("LEDGER_ONLY").ok();

    let mut failed = Vec::new();
    for (name, run) in &runs {
        if only.as_deref().is_some_and(|o| o != name) {
            continue;
        }
        let steps: Vec<String> = run["steps"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s.as_str().unwrap().to_owned())
            .collect();
        let actual = run_case(run["kind"].as_str().unwrap(), &steps).await;
        let mut d = Vec::new();
        diff("", &run["expect"], &actual, &mut d);
        let gap = GAPS.iter().find(|(n, _)| n == name);
        match (d.is_empty(), gap) {
            (true, None) => {}
            (true, Some((_, why))) => failed.push(format!("{name}: named gap passes now ({why})")),
            (false, Some((_, why))) => {
                println!("GAP {name}: {why}");
                for x in &d {
                    println!("  {x}");
                }
            }
            (false, None) => {
                for x in &d {
                    println!("DIFF {name} {x}");
                }
                failed.push(format!("{name}: {} differences", d.len()));
            }
        }
    }
    assert!(failed.is_empty(), "{failed:#?}");
}
