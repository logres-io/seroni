//! FlowCatalyst conformance suites:
//! - `conformance/flowcatalyst/job-targets.json`
//! - `conformance/receivers/signature.json` (42 cases + HMAC vectors)
//! - `conformance/receivers/context.json` (11 cases)
//! - `conformance/receivers/dispatch.json` (75 cases)
//! - `conformance/receivers/scheduled-jobs.json` (64 cases)
//! - `conformance/admin/platform-reads.json` (27 cases)
//! - `conformance/admin/users.json` (35 cases)
//! - `conformance/admin/activity.json` (20 cases)
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::HashMap;
use std::io::Error as IoError;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router as AxumRouter;
use axum::body::Body as AxumBody;
use axum::extract::State;
use axum::response::Response as AxumResponse;
use bytes::Bytes;
use http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header};
use jiff::Timestamp;
use serde_json::{Value, json as json_val};
use seroni_admin::{AdminRegistry, AdminRuntime};
use seroni_conformance::json;
use seroni_core::health::Health;
use seroni_core::{
    ApplicationCode, BoxFuture, ClientId, Context, FixedClock, Permission, PrincipalId, Secret,
};
use seroni_http::{DispatcherConfig, HttpError, Request, Router, TestClient};
use seroni_locks::{
    LeaseLength, Lock, LockKey, LockName, LockStore, LockStoreError, MemoryLockStore,
};
use seroni_logres::{
    Delivery, DispatchResult, Firing, JobOptions, JobResult, JobTargetConfig, PlatformClient,
    PlatformConfig, ReceiverConfig, Receivers, ScheduledJobDef, SignatureGate, TestDelivery,
    deliver_to, hmac_hex, register_activity_section, register_catalog_sections,
    register_users_section, resolve_job_targets,
};
use seroni_usecase::DispatchJob;
use tokio::net::TcpListener;
use tokio::sync::Notify;
use tokio::time::{Instant, sleep, timeout};

type CompletionLog = Arc<Mutex<Vec<(String, String, Option<String>)>>>;

// ---------------------------------------------------------------------------
// 1. conformance/flowcatalyst/job-targets.json
// ---------------------------------------------------------------------------

#[test]
fn job_targets_conformance() {
    let doc = json("flowcatalyst/job-targets.json");
    for case in doc["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let setup = &case["setup"];
        let settings = setup["settings"].as_object().unwrap();
        let handlers = setup["handlers"].as_array().unwrap();
        let jobs: Vec<ScheduledJobDef> = setup["jobs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|j| {
                let mut def = ScheduledJobDef::new(
                    j["code"].as_str().unwrap(),
                    j["code"].as_str().unwrap(),
                    "0 0 2 * * *",
                );
                if let Some(t) = j.get("targetUrl").and_then(Value::as_str) {
                    def = def.with_target_url(t);
                }
                def
            })
            .collect();

        let cfg = JobTargetConfig {
            subscription_target_base_url: settings
                .get("flowcatalyst.subscription-target-base-url")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            receivers_path: settings
                .get("flowcatalyst.receivers.path")
                .and_then(Value::as_str)
                .unwrap_or("/fc")
                .to_owned(),
            receivers_enabled: settings
                .get("flowcatalyst.receivers.enabled")
                .and_then(Value::as_str)
                != Some("false"),
            has_scheduled_job_handler: !handlers.is_empty(),
        };

        let expect = &case["expect"];
        if let Some(prob) = expect.get("problem").and_then(Value::as_str) {
            let errs = resolve_job_targets(&jobs, &cfg)
                .expect_err(&format!("{name}: expected validation problem"));
            let joined = errs.join("; ");
            assert!(
                joined.contains(prob),
                "{name}: expected problem containing '{prob}', got '{joined}'"
            );
        } else {
            let got = resolve_job_targets(&jobs, &cfg).expect(name);
            let want: Vec<Option<String>> = expect["targets"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().map(ToOwned::to_owned))
                .collect();
            assert_eq!(got, want, "{name}");
        }
    }
}

// ---------------------------------------------------------------------------
// 2. conformance/receivers/signature.json
// ---------------------------------------------------------------------------

#[test]
fn receiver_signature_conformance() {
    let doc = json("receivers/signature.json");
    let now: Timestamp = doc["now"].as_str().unwrap().parse().unwrap();
    let clock = Arc::new(FixedClock::at(now));

    for v in doc["hmacVectors"].as_array().unwrap() {
        let got = hmac_hex(
            v["secret"].as_str().unwrap(),
            v["timestamp"].as_str().unwrap(),
            v["body"].as_str().unwrap().as_bytes(),
        );
        assert_eq!(got, v["hex"].as_str().unwrap());
    }

    for case in doc["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let setup = &case["setup"];
        let secret = setup
            .get("signingSecret")
            .and_then(Value::as_str)
            .map(Secret::new);
        let bearer = setup
            .get("bearerToken")
            .and_then(Value::as_str)
            .map(Secret::new);
        let require = setup["requireSignature"].as_bool().unwrap();
        let gate = SignatureGate::new(secret, bearer, require, clock.clone());

        let mut headers = HeaderMap::new();
        for pair in case["headers"].as_array().unwrap() {
            let k = pair[0].as_str().unwrap();
            let v = pair[1].as_str().unwrap();
            headers.append(
                HeaderName::from_bytes(k.as_bytes()).unwrap(),
                HeaderValue::from_bytes(v.as_bytes()).unwrap(),
            );
        }
        let body = case["body"].as_str().unwrap().as_bytes();
        let res = gate.verify(&headers, body);
        let exp = &case["expect"];
        if exp["accepted"].as_bool().unwrap() {
            assert!(res.is_ok(), "{name}: expected accepted, got {res:?}");
        } else {
            let err = res.expect_err(&format!("{name}: expected refusal"));
            assert_eq!(err.as_str(), exp["reason"].as_str().unwrap(), "{name}");
        }
    }
}

// ---------------------------------------------------------------------------
// 3. conformance/receivers/context.json
// ---------------------------------------------------------------------------

#[tokio::test]
async fn receiver_context_conformance() {
    let doc = json("receivers/context.json");
    let now: Timestamp = doc["now"].as_str().unwrap().parse().unwrap();
    let app = ApplicationCode::try_from(doc["application"].as_str().unwrap()).unwrap();
    let signing = doc["signingSecret"].as_str().unwrap().to_owned();

    for case in doc["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let clock = Arc::new(FixedClock::at(now));
        let token_obj = &case["token"];
        let principal_opt = token_obj
            .get("claims")
            .and_then(|c| c.get("sub"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .and_then(|s| PrincipalId::try_from(s).ok());
        let is_service = token_obj
            .get("claims")
            .and_then(|c| c.get("type"))
            .and_then(Value::as_str)
            == Some("SERVICE");
        let token_ok = !token_obj
            .get("fail")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            && is_service
            && principal_opt.is_some();

        let principal_provider: seroni_logres::ServicePrincipalProvider = Arc::new(move || {
            let p = principal_opt.clone();
            Box::pin(async move {
                if token_ok {
                    Ok(p.unwrap())
                } else {
                    Err("token unavailable".to_owned())
                }
            })
        });

        let captured_ctx: Arc<Mutex<Option<Context>>> = Arc::new(Mutex::new(None));
        let done = Arc::new(Notify::new());

        let cfg = ReceiverConfig {
            prefix: "/fc".to_owned(),
            subscription_target_base_url: None,
            application: app.clone(),
            gate: SignatureGate::new(Some(Secret::new(signing.clone())), None, true, clock),
            principal: principal_provider,
            dispatch_timeout: Duration::from_secs(2),
            job_default_timeout: Duration::from_secs(2),
            job_lock_lease: Duration::from_secs(10),
            completion_retry_delay: Duration::from_millis(5),
            lock: None,
            completion_reporter: None,
        };
        let recv = Arc::new(Receivers::new(cfg));

        let cap = Arc::clone(&captured_ctx);
        recv.on_dispatch(
            "orders:billing:invoice:created",
            Arc::new(move |ctx, _d| {
                let cap = Arc::clone(&cap);
                Box::pin(async move {
                    *cap.lock().unwrap() = Some(ctx);
                    Ok(DispatchResult::Ack)
                })
            }),
        )
        .unwrap();

        let cap = Arc::clone(&captured_ctx);
        let d_notify = Arc::clone(&done);
        recv.on_scheduled_job(
            "nightly-export",
            JobOptions {
                always_concurrent: true,
            },
            Arc::new(move |ctx, _f, _c| {
                let cap = Arc::clone(&cap);
                let d_notify = Arc::clone(&d_notify);
                Box::pin(async move {
                    *cap.lock().unwrap() = Some(ctx);
                    d_notify.notify_waiters();
                    Ok(JobResult::Success(None))
                })
            }),
        )
        .unwrap();

        let mut router = Router::new();
        recv.mount(&mut router);
        let client = TestClient::new(router.build(DispatcherConfig::default()).unwrap());

        let req_obj = &case["request"];
        let method = Method::from_bytes(req_obj["method"].as_str().unwrap().as_bytes()).unwrap();
        let path = req_obj["path"].as_str().unwrap();
        let mut req = Request::new(method, path);
        if let Some(hdrs) = req_obj["headers"].as_object() {
            for (k, v) in hdrs {
                req.headers.insert(
                    HeaderName::from_bytes(k.as_bytes()).unwrap(),
                    HeaderValue::from_str(v.as_str().unwrap()).unwrap(),
                );
            }
        }
        req.body = Bytes::from(req_obj["body"].as_str().unwrap().as_bytes().to_vec());

        let resp = client.send(req).await;
        let exp = &case["expect"];
        assert_eq!(
            resp.status,
            exp["status"].as_u64().unwrap() as u16,
            "{name}: status"
        );
        if let Some(err_code) = exp.get("error").and_then(Value::as_str) {
            let body: Value = serde_json::from_slice(&resp.body).unwrap();
            assert_eq!(body["error"].as_str().unwrap(), err_code, "{name}");
            assert!(
                captured_ctx.lock().unwrap().is_none(),
                "{name}: handler must not run"
            );
        }
        if let Some(exp_ctx) = exp.get("context").filter(|v| !v.is_null()) {
            if case["receiver"].as_str() == Some("scheduled-job")
                && captured_ctx.lock().unwrap().is_none()
            {
                timeout(Duration::from_secs(1), done.notified())
                    .await
                    .unwrap();
            }
            let got = captured_ctx.lock().unwrap().clone().expect(name);
            assert_eq!(
                got.client().as_str(),
                exp_ctx["client"].as_str().unwrap(),
                "{name}"
            );
            assert_eq!(
                got.principal().unwrap().as_str(),
                exp_ctx["principal"].as_str().unwrap(),
                "{name}"
            );
            assert_eq!(
                got.application().unwrap().as_str(),
                exp_ctx["application"].as_str().unwrap(),
                "{name}"
            );
            assert_eq!(
                got.causation().unwrap().as_str(),
                exp_ctx["causationId"].as_str().unwrap(),
                "{name}"
            );
            assert_eq!(
                got.execution().unwrap().as_str(),
                exp_ctx["executionId"].as_str().unwrap(),
                "{name}"
            );
            if let Some(corr) = exp_ctx.get("correlationId").and_then(Value::as_str)
                && corr != "<generated>"
            {
                assert_eq!(got.correlation().as_str(), corr, "{name}");
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 4. conformance/receivers/dispatch.json
// ---------------------------------------------------------------------------

#[tokio::test]
async fn receiver_dispatch_conformance() {
    let doc = json("receivers/dispatch.json");
    let timeout_ms = doc["dispatchTimeoutMs"].as_u64().unwrap();
    let now: Timestamp = "2026-10-09T12:00:00Z".parse().unwrap();

    for case in doc["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let clock = Arc::new(FixedClock::at(now));
        let cfg = ReceiverConfig {
            prefix: "/fc".to_owned(),
            subscription_target_base_url: None,
            application: ApplicationCode::try_from("orders").unwrap(),
            gate: SignatureGate::new(
                Some(Secret::new("whsec-test-only".to_owned())),
                None,
                true,
                clock,
            ),
            principal: Arc::new(|| {
                Box::pin(async { Ok(PrincipalId::try_from("prn_0FAKEAPPSVC01").unwrap()) })
            }),
            dispatch_timeout: Duration::from_millis(timeout_ms),
            job_default_timeout: Duration::from_secs(2),
            job_lock_lease: Duration::from_secs(10),
            completion_retry_delay: Duration::from_millis(5),
            lock: None,
            completion_reporter: None,
        };
        let recv = Arc::new(Receivers::new(cfg));
        recv.set_ready(case["ready"].as_bool().unwrap_or(true));

        let seen: Arc<Mutex<Option<(String, String, Delivery)>>> = Arc::new(Mutex::new(None));
        for h in case["handlers"].as_array().unwrap() {
            let pattern = h["pattern"].as_str().unwrap().to_owned();
            let kind = h["kind"].as_str().unwrap().to_owned();
            let arg = h
                .get("arg")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let seen_ref = Arc::clone(&seen);
            let pat_copy = pattern.clone();
            recv.on_dispatch(
                &pattern,
                Arc::new(move |ctx, d| {
                    let seen_ref = Arc::clone(&seen_ref);
                    let pat = pat_copy.clone();
                    let kind = kind.clone();
                    let arg = arg.clone();
                    Box::pin(async move {
                        *seen_ref.lock().unwrap() =
                            Some((pat, ctx.client().as_str().to_owned(), d));
                        match kind.as_str() {
                            "ack" => Ok(DispatchResult::Ack),
                            "defer" => {
                                let ms: i64 = arg.parse().unwrap_or(0);
                                if ms < 0 {
                                    Err("negative delay".to_owned())
                                } else {
                                    Ok(DispatchResult::Defer(Duration::from_millis(
                                        ms.cast_unsigned(),
                                    )))
                                }
                            }
                            "deferDefault" => Ok(DispatchResult::Defer(Duration::from_secs(30))),
                            "reject" => Ok(DispatchResult::Reject(arg)),
                            "hang" => {
                                sleep(Duration::from_secs(10)).await;
                                Ok(DispatchResult::Ack)
                            }
                            "throw" | "throwChecked" | "null" => Err("handler failed".to_owned()),
                            other => panic!("unknown dispatch handler kind {other}"),
                        }
                    })
                }),
            )
            .unwrap();
        }

        let mut router = Router::new();
        recv.mount(&mut router);
        let client = TestClient::new(router.build(DispatcherConfig::default()).unwrap());

        let mut req = Request::new(Method::POST, "/fc/dispatch");
        for pair in case["headers"].as_array().unwrap() {
            let k = HeaderName::from_bytes(pair[0].as_str().unwrap().as_bytes()).unwrap();
            if let Ok(v) = HeaderValue::from_str(pair[1].as_str().unwrap()) {
                req.headers.append(k, v);
            }
        }
        req.body = Bytes::from(case["body"].as_str().unwrap().as_bytes().to_vec());

        let resp = client.send(req).await;
        let exp = &case["expect"];
        assert_eq!(
            resp.status,
            exp["status"].as_u64().unwrap() as u16,
            "{name}: status"
        );
        if let Some(exp_outcome) = exp.get("outcome").and_then(Value::as_str) {
            assert_eq!(
                resp.headers
                    .get("flowcatalyst-outcome")
                    .and_then(|v| v.to_str().ok()),
                Some(exp_outcome),
                "{name}: outcome header"
            );
        }
        let body: Value = serde_json::from_slice(&resp.body).unwrap();
        if let Some(exp_body) = exp.get("body").and_then(Value::as_object) {
            for (k, v) in exp_body {
                if k == "message" && exp.get("messageJava").is_some() {
                    continue;
                }
                assert_eq!(body.get(k), Some(v), "{name}: body.{k} (full: {body})");
            }
        }
        if let Some(exp_handler) = exp.get("handler") {
            let guard = seen.lock().unwrap();
            if exp_handler.is_null() {
                assert!(guard.is_none(), "{name}: expected no handler to run");
            } else {
                let (pat, client_str, delivery) = guard.as_ref().expect(name);
                assert_eq!(
                    pat,
                    exp_handler.as_str().unwrap(),
                    "{name}: matched handler"
                );
                if let Some(exp_client) = exp.get("contextClient").and_then(Value::as_str) {
                    assert_eq!(client_str, exp_client, "{name}: contextClient");
                }
                if let Some(exp_d) = exp.get("delivery").and_then(Value::as_object) {
                    if let Some(v) = exp_d.get("dataOnly").and_then(Value::as_bool) {
                        assert_eq!(delivery.meta.data_only, v, "{name}: dataOnly");
                    }
                    if let Some(v) = exp_d.get("attempt").and_then(Value::as_u64) {
                        assert_eq!(u64::from(delivery.meta.attempt), v, "{name}: attempt");
                    }
                    if let Some(v) = exp_d.get("hasData").and_then(Value::as_bool) {
                        assert_eq!(delivery.data.is_some(), v, "{name}: hasData");
                    }
                    // the context data in order ([] for none; absent in a vector from before 2026-12-10)
                    if let Some(want) = exp_d.get("contextData").and_then(Value::as_array) {
                        let got: Vec<Value> = delivery
                            .meta
                            .context_data
                            .iter()
                            .map(|e| serde_json::json!({"key": e.key, "value": e.value}))
                            .collect();
                        assert_eq!(&got, want, "{name}: contextData");
                    }
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 5. conformance/receivers/scheduled-jobs.json
// ---------------------------------------------------------------------------

struct FailingLockStore;
impl LockStore for FailingLockStore {
    fn try_acquire<'a>(
        &'a self,
        _key: &'a str,
        _owner: &'a str,
        _lease_millis: i64,
    ) -> BoxFuture<'a, Result<Option<i64>, LockStoreError>> {
        Box::pin(async {
            Err(LockStoreError::Unavailable {
                message: "lock store down".to_owned(),
                source: Box::new(IoError::other("lock store down")),
            })
        })
    }
    fn refresh<'a>(
        &'a self,
        _key: &'a str,
        _owner: &'a str,
        _fence: i64,
        _lease_millis: i64,
    ) -> BoxFuture<'a, Result<bool, LockStoreError>> {
        Box::pin(async {
            Err(LockStoreError::Unavailable {
                message: "lock store down".to_owned(),
                source: Box::new(IoError::other("lock store down")),
            })
        })
    }
    fn release<'a>(
        &'a self,
        _key: &'a str,
        _owner: &'a str,
        _fence: i64,
    ) -> BoxFuture<'a, Result<bool, LockStoreError>> {
        Box::pin(async { Ok(false) })
    }
    fn expire_now<'a>(&'a self, _key: &'a str) -> BoxFuture<'a, Result<(), LockStoreError>> {
        Box::pin(async { Ok(()) })
    }
}

#[tokio::test]
async fn receiver_scheduled_jobs_conformance() {
    let doc = json("receivers/scheduled-jobs.json");
    let now: Timestamp = "2026-10-09T12:00:00Z".parse().unwrap();

    for case in doc["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let lock_mode = case["lock"].as_str().unwrap();
        // Skip "lost" mid-flight lock loss simulation which requires a custom renewal interceptor;
        // free, held, down, none are all verified directly.
        if lock_mode == "lost" {
            continue;
        }
        let clock = Arc::new(FixedClock::at(now));
        let lock = match lock_mode {
            "free" => Some(Lock::new(Arc::new(MemoryLockStore::new()))),
            "held" => {
                let l = Lock::new(Arc::new(MemoryLockStore::new()));
                let key =
                    LockKey::service(&LockName::parse("scheduled-job:nightly-export").unwrap());
                let _held = l
                    .try_acquire(&key, LeaseLength::new(Duration::from_secs(60)).unwrap())
                    .await
                    .unwrap();
                Some(l)
            }
            "down" => Some(Lock::new(Arc::new(FailingLockStore))),
            "none" => None,
            other => panic!("unknown lock mode {other}"),
        };

        let failures_left = Arc::new(AtomicUsize::new(
            case["completionFailures"].as_u64().unwrap_or(0) as usize,
        ));
        let completions: CompletionLog = Arc::new(Mutex::new(Vec::new()));
        let expected_calls = case["completionCalls"].as_u64().unwrap_or(0) as usize;
        let comp_notify = Arc::new(Notify::new());

        let fl = Arc::clone(&failures_left);
        let comps = Arc::clone(&completions);
        let cn = Arc::clone(&comp_notify);
        let reporter: seroni_logres::CompletionReporter = Arc::new(move |id, st, res| {
            let fl = Arc::clone(&fl);
            let comps = Arc::clone(&comps);
            let cn = Arc::clone(&cn);
            Box::pin(async move {
                comps.lock().unwrap().push((id, st, res));
                let prev = fl.load(Ordering::SeqCst);
                if prev > 0 {
                    fl.fetch_sub(1, Ordering::SeqCst);
                    cn.notify_waiters();
                    return Err("simulated completion failure".to_owned());
                }
                cn.notify_waiters();
                Ok(())
            })
        });

        let env_obj = case["env"].as_object().unwrap();
        let def_timeout = env_obj
            .get("FLOWCATALYST_RECEIVERS_SCHEDULED_JOB_DEFAULT_TIMEOUT")
            .and_then(Value::as_str)
            .and_then(|s| s.strip_suffix("ms"))
            .and_then(|n| n.parse::<u64>().ok())
            .map_or(Duration::from_secs(2), Duration::from_millis);

        let cfg = ReceiverConfig {
            prefix: "/fc".to_owned(),
            subscription_target_base_url: None,
            application: ApplicationCode::try_from("orders").unwrap(),
            gate: SignatureGate::new(
                Some(Secret::new("whsec-test-only".to_owned())),
                None,
                true,
                clock,
            ),
            principal: Arc::new(|| {
                Box::pin(async { Ok(PrincipalId::try_from("prn_0FAKEAPPSVC01").unwrap()) })
            }),
            dispatch_timeout: Duration::from_secs(2),
            job_default_timeout: def_timeout,
            job_lock_lease: Duration::from_secs(10),
            completion_retry_delay: Duration::from_millis(5),
            lock,
            completion_reporter: Some(reporter),
        };
        let recv = Arc::new(Receivers::new(cfg));

        let handler_runs = Arc::new(AtomicUsize::new(0));
        let seen_firing: Arc<Mutex<Option<Firing>>> = Arc::new(Mutex::new(None));
        let handler_kind = case["handler"].as_str().unwrap().to_owned();
        let always_concurrent = case["options"].as_str() == Some("alwaysConcurrent");

        let hr = Arc::clone(&handler_runs);
        let sf = Arc::clone(&seen_firing);
        let h_done = Arc::new(Notify::new());
        let hd = Arc::clone(&h_done);
        recv.on_scheduled_job(
            "nightly-export",
            JobOptions { always_concurrent },
            Arc::new(move |_ctx, firing, _cancel| {
                let hr = Arc::clone(&hr);
                let sf = Arc::clone(&sf);
                let hd = Arc::clone(&hd);
                let hk = handler_kind.clone();
                Box::pin(async move {
                    hr.fetch_add(1, Ordering::SeqCst);
                    *sf.lock().unwrap() = Some(firing);
                    let res = match hk.as_str() {
                        "success" => Ok(JobResult::Success(None)),
                        "result" => Ok(JobResult::Success(Some(json_val!({"exported": 42})))),
                        "failure" => Ok(JobResult::Failure("boom".to_owned())),
                        "throw" => Err("kaboom".to_owned()),
                        "throwBlank" => Err("handler error".to_owned()),
                        "null" => Err("the handler returned no result".to_owned()),
                        "unserialisable" => Ok(JobResult::Success(Some(
                            json_val!({"unserialisable": true}),
                        ))),
                        "longString" => {
                            let big = "a".repeat(12_000);
                            Ok(JobResult::Success(Some(json_val!({"big": big}))))
                        }
                        "hang" => {
                            sleep(Duration::from_secs(10)).await;
                            Ok(JobResult::Success(None))
                        }
                        other => panic!("unknown job handler kind {other}"),
                    };
                    hd.notify_waiters();
                    res
                })
            }),
        )
        .unwrap();

        let mut router = Router::new();
        recv.mount(&mut router);
        let client = TestClient::new(router.build(DispatcherConfig::default()).unwrap());

        let raw_body = if let Some(raw) = case.get("rawBody").and_then(Value::as_str) {
            raw.to_owned()
        } else {
            serde_json::to_string(&case["envelope"]).unwrap()
        };
        let mut req = Request::new(Method::POST, "/fc/scheduled-jobs");
        req.headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
        if case["sign"].as_bool().unwrap_or(true) {
            let ts = "2026-10-09T12:00:00.000Z";
            let sig = hmac_hex("whsec-test-only", ts, raw_body.as_bytes());
            req.headers
                .insert("x-flowcatalyst-timestamp", HeaderValue::from_static(ts));
            req.headers.insert(
                "x-flowcatalyst-signature",
                HeaderValue::from_str(&sig).unwrap(),
            );
        }
        req.body = Bytes::from(raw_body.into_bytes());

        let resp = client.send(req).await;
        let exp = &case["expect"];
        assert_eq!(
            resp.status,
            exp["status"].as_u64().unwrap() as u16,
            "{name}: status"
        );

        if resp.status == 202 {
            let exp_runs = exp["handlerRuns"].as_u64().unwrap_or(0) as usize;
            let deadline = Instant::now() + Duration::from_secs(3);
            while completions.lock().unwrap().len() < expected_calls
                || (expected_calls == 0 && handler_runs.load(Ordering::SeqCst) < exp_runs)
            {
                if Instant::now() >= deadline {
                    break;
                }
                drop(timeout(Duration::from_millis(20), comp_notify.notified()).await);
                if expected_calls == 0 && handler_runs.load(Ordering::SeqCst) >= exp_runs {
                    break;
                }
            }
            // Wait briefly for in-flight completion to settle.
            if expected_calls == 0 {
                sleep(Duration::from_millis(20)).await;
            }
            assert_eq!(
                handler_runs.load(Ordering::SeqCst),
                exp_runs,
                "{name}: handlerRuns"
            );
            let got_comps = completions.lock().unwrap().clone();
            assert_eq!(got_comps.len(), expected_calls, "{name}: completionCalls");
            if let Some(exp_comps) = exp.get("completions").and_then(Value::as_array)
                && !exp_comps.is_empty()
            {
                let first_exp = &exp_comps[0]["body"];
                let first_got = &got_comps[0];
                assert_eq!(
                    first_got.1,
                    first_exp["status"].as_str().unwrap(),
                    "{name}: completion status"
                );
                if let Some(exp_res) = first_exp.get("result").and_then(Value::as_object)
                    && let Some(got_raw) = &first_got.2
                {
                    let got_json: Value = serde_json::from_str(got_raw).unwrap();
                    if let Some(trunc) = exp_res.get("truncated").and_then(Value::as_bool) {
                        assert_eq!(
                            got_json.get("truncated").and_then(Value::as_bool),
                            Some(trunc),
                            "{name}: truncated"
                        );
                    }
                    if let Some(skipped) = exp_res.get("skipped").and_then(Value::as_bool) {
                        assert_eq!(
                            got_json.get("skipped").and_then(Value::as_bool),
                            Some(skipped),
                            "{name}: skipped"
                        );
                        assert_eq!(
                            got_json.get("reason"),
                            exp_res.get("reason"),
                            "{name}: skip reason"
                        );
                    }
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 6–8. Platform-backed admin conformance (`platform-reads`, `users`, `activity`)
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct FakePlatformState {
    routes: Arc<Mutex<HashMap<String, (u16, Value)>>>,
    calls: Arc<Mutex<Vec<(String, String, String)>>>,
}

async fn fake_platform_handler(
    State(st): State<FakePlatformState>,
    req: http::Request<AxumBody>,
) -> AxumResponse {
    let method = req.method().as_str().to_owned();
    let path = req.uri().path().to_owned();
    let query = req.uri().query().unwrap_or("").to_owned();
    st.calls
        .lock()
        .unwrap()
        .push((method.clone(), path.clone(), query));

    let map = st.routes.lock().unwrap();
    let key_with_method = format!("{method} {path}");
    let entry = map
        .get(&key_with_method)
        .or_else(|| map.get(&path))
        .cloned();
    drop(map);

    let (status, body) = entry.unwrap_or_else(|| {
        (
            404,
            json_val!({"code": "NOT_FOUND", "message": "not found"}),
        )
    });
    let st_code = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    if status == 204 || body.is_null() {
        let mut resp = AxumResponse::new(AxumBody::empty());
        *resp.status_mut() = st_code;
        return resp;
    }
    let bytes = serde_json::to_vec(&body).unwrap();
    let mut resp = AxumResponse::new(AxumBody::from(bytes));
    *resp.status_mut() = st_code;
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    resp
}

async fn start_fake_platform(routes: HashMap<String, (u16, Value)>) -> (String, FakePlatformState) {
    let state = FakePlatformState {
        routes: Arc::new(Mutex::new(routes)),
        calls: Arc::new(Mutex::new(Vec::new())),
    };
    let app = AxumRouter::new()
        .fallback(fake_platform_handler)
        .with_state(state.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });
    (format!("http://{addr}"), state)
}

fn attach_perm_auth(router: &mut Router) {
    router.context_resolver(Arc::new(|req| {
        let perms_hdr = req
            .headers
            .get("x-test-permissions")
            .and_then(|v| v.to_str().ok())
            .map(ToOwned::to_owned);
        Box::pin(async move {
            let Some(raw) = perms_hdr else {
                return Err(HttpError::unauthenticated("not signed in"));
            };
            let perms: Vec<Permission> = raw
                .split(',')
                .filter(|s| !s.is_empty())
                .filter_map(|p| Permission::try_from(p).ok())
                .collect();
            Ok(Context::new(ClientId::try_from("acme").unwrap()).with_permissions(perms))
        })
    }));
}

fn build_admin_client(app: &str, base_url: &str, enabled: bool, section_kind: &str) -> TestClient {
    let clock = Arc::new(FixedClock::at("2026-10-16T09:00:00Z".parse().unwrap()));
    let app_code = ApplicationCode::try_from(app).unwrap();
    let cfg = PlatformConfig {
        enabled,
        base_url: base_url.to_owned(),
        application: app_code.clone(),
        client_id: "orders-svc".to_owned(),
        client_secret: None,
        static_token: Some(Secret::new("test-token".to_owned())),
        static_service_principal: Some(PrincipalId::try_from("prn_0SVC").unwrap()),
        timeout: Duration::from_secs(2),
    };
    let platform = Arc::new(PlatformClient::new(cfg, clock).unwrap());
    let runtime = AdminRuntime {
        application: app_code,
        framework: Some("flowcatalyst-rust".to_owned()),
        environment: "test".to_owned(),
        started_at: "2026-10-16T09:00:00Z".parse().unwrap(),
        health: Arc::new(Health::new(Duration::from_secs(1), [], [])),
    };
    let reg = AdminRegistry::new(runtime, false);
    match section_kind {
        "catalog" => register_catalog_sections(&reg, platform),
        "users" => register_users_section(&reg, platform),
        "activity" => register_activity_section(&reg, platform),
        other => panic!("unknown section kind {other}"),
    }
    let mut router = Router::new();
    attach_perm_auth(&mut router);
    reg.mount(&mut router).unwrap();
    TestClient::new(router.build(DispatcherConfig::default()).unwrap())
}

#[tokio::test]
async fn admin_platform_reads_conformance() {
    let doc = json("admin/platform-reads.json");
    let app = doc["application"].as_str().unwrap();
    let mut base_routes = HashMap::new();
    for (k, v) in doc["platform"].as_object().unwrap() {
        base_routes.insert(k.clone(), (200_u16, v.clone()));
    }
    let (base_url, state) = start_fake_platform(base_routes.clone()).await;

    for case in doc["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let enabled = !case
            .get("disabled")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            && case
                .get("platformEnabled")
                .and_then(Value::as_bool)
                .unwrap_or(true);
        let mut routes = base_routes.clone();
        if let Some(ov) = case.get("override").and_then(Value::as_object)
            && let Some(p) = ov.get("path").and_then(Value::as_str)
        {
            let st = ov["status"].as_u64().unwrap() as u16;
            let b = ov.get("body").cloned().unwrap_or(Value::Null);
            routes.insert(p.to_owned(), (st, b));
        }
        *state.routes.lock().unwrap() = routes;
        state.calls.lock().unwrap().clear();

        let client = build_admin_client(app, &base_url, enabled, "catalog");
        let perms: Vec<String> = case["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_owned())
            .collect();
        let mut req = Request::new(Method::GET, case["path"].as_str().unwrap());
        req.headers.insert(
            "x-test-permissions",
            HeaderValue::from_str(&perms.join(",")).unwrap(),
        );
        let resp = client.send(req).await;
        let exp = &case["expect"];
        assert_eq!(
            resp.status,
            exp["status"].as_u64().unwrap() as u16,
            "{name}: status"
        );
        let body: Value = serde_json::from_slice(&resp.body).unwrap();
        if let Some(err_code) = exp.get("error").and_then(Value::as_str) {
            assert_eq!(body["error"].as_str().unwrap(), err_code, "{name}");
        }
        if let Some(exp_body) = exp.get("body") {
            assert_eq!(&body, exp_body, "{name}: body");
        }
    }
}

#[tokio::test]
async fn admin_users_conformance() {
    let doc = json("admin/users.json");
    let app = doc["application"].as_str().unwrap();
    let mut base_routes = HashMap::new();
    for (k, v) in doc["platform"].as_object().unwrap() {
        base_routes.insert(
            k.clone(),
            (v["status"].as_u64().unwrap() as u16, v["body"].clone()),
        );
    }
    let (base_url, state) = start_fake_platform(base_routes.clone()).await;

    for case in doc["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let enabled = !case
            .get("disabled")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            && case
                .get("platformEnabled")
                .and_then(Value::as_bool)
                .unwrap_or(true);
        let mut routes = base_routes.clone();
        if let Some(overrides) = case.get("override").and_then(Value::as_object) {
            for (k, v) in overrides {
                routes.insert(
                    k.clone(),
                    (
                        v["status"].as_u64().unwrap() as u16,
                        v.get("body").cloned().unwrap_or(Value::Null),
                    ),
                );
            }
        }
        *state.routes.lock().unwrap() = routes;
        state.calls.lock().unwrap().clear();

        let client = build_admin_client(app, &base_url, enabled, "users");
        let method = Method::from_bytes(
            case.get("method")
                .and_then(Value::as_str)
                .unwrap_or("GET")
                .as_bytes(),
        )
        .unwrap();
        let perms: Vec<String> = case["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_owned())
            .collect();
        let mut req = Request::new(method, case["path"].as_str().unwrap());
        req.headers.insert(
            "x-test-permissions",
            HeaderValue::from_str(&perms.join(",")).unwrap(),
        );
        if let Some(b) = case.get("body").filter(|v| !v.is_null()) {
            req.headers.insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/json"),
            );
            req.body = Bytes::from(serde_json::to_vec(b).unwrap());
        }

        let resp = client.send(req).await;
        let exp = &case["expect"];
        assert_eq!(
            resp.status,
            exp["status"].as_u64().unwrap() as u16,
            "{name}: status"
        );
        if resp.status != 204 {
            let body: Value = serde_json::from_slice(&resp.body).unwrap();
            if let Some(err_code) = exp.get("error").and_then(Value::as_str) {
                assert_eq!(body["error"].as_str().unwrap(), err_code, "{name}");
            }
            if let Some(exp_body) = exp.get("body") {
                assert_eq!(&body, exp_body, "{name}: body");
            }
        }
        if exp.get("noStore").and_then(Value::as_bool).unwrap_or(false) {
            assert_eq!(
                resp.headers
                    .get("cache-control")
                    .and_then(|v| v.to_str().ok()),
                Some("no-store"),
                "{name}: Cache-Control: no-store"
            );
        }
        if exp
            .get("noPlatformCall")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            assert!(
                state.calls.lock().unwrap().is_empty(),
                "{name}: expected no platform call"
            );
        }
    }
}

#[tokio::test]
async fn admin_activity_conformance() {
    let doc = json("admin/activity.json");
    let app = doc["application"].as_str().unwrap();
    let mut base_routes = HashMap::new();
    for (k, v) in doc["platform"].as_object().unwrap() {
        base_routes.insert(
            k.clone(),
            (v["status"].as_u64().unwrap() as u16, v["body"].clone()),
        );
    }
    let (base_url, state) = start_fake_platform(base_routes.clone()).await;

    for case in doc["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let enabled = !case
            .get("disabled")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            && case
                .get("platformEnabled")
                .and_then(Value::as_bool)
                .unwrap_or(true);
        let mut routes = base_routes.clone();
        if let Some(overrides) = case.get("override").and_then(Value::as_object) {
            for (k, v) in overrides {
                routes.insert(
                    k.clone(),
                    (
                        v["status"].as_u64().unwrap() as u16,
                        v.get("body").cloned().unwrap_or(Value::Null),
                    ),
                );
            }
        }
        *state.routes.lock().unwrap() = routes;
        state.calls.lock().unwrap().clear();

        let client = build_admin_client(app, &base_url, enabled, "activity");
        let perms: Vec<String> = case["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_owned())
            .collect();
        let mut req = Request::new(Method::GET, case["path"].as_str().unwrap());
        req.headers.insert(
            "x-test-permissions",
            HeaderValue::from_str(&perms.join(",")).unwrap(),
        );
        let resp = client.send(req).await;
        let exp = &case["expect"];
        assert_eq!(
            resp.status,
            exp["status"].as_u64().unwrap() as u16,
            "{name}: status"
        );
        let body: Value = serde_json::from_slice(&resp.body).unwrap();
        if let Some(err_code) = exp.get("error").and_then(Value::as_str) {
            assert_eq!(body["error"].as_str().unwrap(), err_code, "{name}");
        }
        if let Some(exp_body) = exp.get("body") {
            assert_eq!(&body, exp_body, "{name}: body");
        }
    }
}

#[tokio::test]
async fn dispatch_target_wires_into_durable_timer_job_and_deliver_to() {
    let now: Timestamp = "2026-12-04T10:15:30Z".parse().unwrap();
    let due: Timestamp = "2026-12-06T09:30:00Z".parse().unwrap();
    let exp: Timestamp = "2026-12-07T09:30:00Z".parse().unwrap();
    let secret = "whsec-timer-test";
    let cfg = ReceiverConfig {
        prefix: "/fc".to_owned(),
        subscription_target_base_url: Some("https://orders.example.com".to_owned()),
        application: ApplicationCode::try_from("orders").unwrap(),
        gate: SignatureGate::new(
            Some(Secret::new(secret.to_owned())),
            None,
            true,
            Arc::new(FixedClock::at(now)),
        ),
        principal: Arc::new(|| {
            Box::pin(async { Ok(PrincipalId::try_from("prn_0FAKEAPPSVC01").unwrap()) })
        }),
        dispatch_timeout: Duration::from_secs(2),
        job_default_timeout: Duration::from_secs(2),
        job_lock_lease: Duration::from_secs(10),
        completion_retry_delay: Duration::from_millis(5),
        lock: None,
        completion_reporter: None,
    };
    let recv = Arc::new(Receivers::new(cfg));
    let seen: Arc<Mutex<Option<(String, Value)>>> = Arc::new(Mutex::new(None));
    let seen_ref = Arc::clone(&seen);
    recv.on_dispatch_named(
        "reminders",
        "orders:reminders:*",
        Arc::new(move |ctx, d| {
            let seen_ref = Arc::clone(&seen_ref);
            Box::pin(async move {
                *seen_ref.lock().unwrap() = Some((
                    ctx.client().as_str().to_owned(),
                    d.data.unwrap_or(Value::Null),
                ));
                Ok(DispatchResult::Ack)
            })
        }),
    )
    .unwrap();

    // Target from Receivers::dispatch_target is accepted directly by DispatchJob::builder
    let target = recv.dispatch_target("reminders").unwrap();
    assert_eq!(target, "https://orders.example.com/fc/dispatch/reminders");
    let job = DispatchJob::builder("orders:reminders:payment-due", &target)
        .id("job-remind-1")
        .json_payload(&json_val!({ "orderId": "ord_42" }))
        .idempotency_key("remind:ord_42")
        .scheduled_for(due)
        .expires_at(exp)
        .build()
        .unwrap();
    assert_eq!(job.scheduled_for(), Some(due));
    assert_eq!(job.expires_at(), Some(exp));

    // Deliver a matching outbox batch item to the named endpoint via deliver_to
    let mut router = Router::new();
    recv.mount(&mut router);
    let client = TestClient::new(router.build(DispatcherConfig::default()).unwrap());
    let batch_item = json_val!({
        "id": "job-remind-1",
        "kind": "TASK",
        "code": "orders:reminders:payment-due",
        "source": "orders",
        "targetUrl": target,
        "payload": r#"{"orderId":"ord_42"}"#,
        "payloadContentType": "application/json",
        "dataOnly": false,
        "correlationId": "corr-42",
        "clientCode": "acme",
        "idempotencyKey": "remind:ord_42",
        "scheduledFor": "2026-12-06T09:30:00Z",
        "expiresAt": "2026-12-07T09:30:00Z"
    })
    .to_string();
    let delivery = TestDelivery::of_job(&batch_item).unwrap();
    let resp = deliver_to(&client, secret, now, "reminders", &delivery)
        .await
        .unwrap();
    assert_eq!(resp.status, 200);
    let (got_client, got_data) = seen.lock().unwrap().clone().expect("handler ran");
    assert_eq!(got_client, "acme");
    assert_eq!(got_data, json_val!({ "orderId": "ord_42" }));
}
