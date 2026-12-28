//! How the receivers run handlers (flowcatalyst contract sections 4 and 4a): time limits, the
//! overlap lock of an exclusive job, shutdown, and what is logged. Time is tokio's paused clock.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::io::{self, Write};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use http::StatusCode;
use jiff::Timestamp;
use seroni_core::{ApplicationCode, FixedClock, PrincipalId, Secret};
use seroni_http::{DispatcherConfig, Router, TestClient, TestResponse};
use seroni_locks::{Acquire, LeaseLength, Lock, LockKey, LockName, MemoryLockStore};
use seroni_logres::{
    DispatchHandler, JobHandler, JobOptions, JobResult, ReceiverConfig, Receivers, SignatureGate,
    TestDelivery, deliver,
};
use tokio::time::{self, Instant};
use tracing::subscriber::{DefaultGuard, set_default, set_global_default};
use tracing_subscriber::fmt::MakeWriter;

const SECRET: &str = "whsec-test-only";

#[derive(Clone, Default)]
struct Logs(Arc<Mutex<Vec<u8>>>);

impl Logs {
    fn lines_with(&self, needle: &str) -> Vec<String> {
        String::from_utf8(self.0.lock().unwrap().clone())
            .unwrap()
            .lines()
            .filter(|l| l.contains(needle))
            .map(str::to_owned)
            .collect()
    }
}

impl Write for Logs {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl<'a> MakeWriter<'a> for Logs {
    type Writer = Self;

    fn make_writer(&'a self) -> Self {
        self.clone()
    }
}

/// Counts the handlers that are running: one that is dropped is not running any more.
#[derive(Default)]
struct Running {
    now: AtomicU32,
    most: AtomicU32,
    started: AtomicU32,
}

struct Run(Arc<Running>);

impl Running {
    fn enter(self: &Arc<Self>) -> Run {
        self.started.fetch_add(1, Ordering::SeqCst);
        let now = self.now.fetch_add(1, Ordering::SeqCst) + 1;
        self.most.fetch_max(now, Ordering::SeqCst);
        Run(Arc::clone(self))
    }

    fn now(&self) -> u32 {
        self.now.load(Ordering::SeqCst)
    }
}

impl Drop for Run {
    fn drop(&mut self) {
        self.0.now.fetch_sub(1, Ordering::SeqCst);
    }
}

/// One completion: when it was reported, for which instance, and what.
type Completion = (Duration, String, String, String);

struct Rig {
    receivers: Arc<Receivers>,
    client: TestClient,
    lock: Lock,
    completions: Arc<Mutex<Vec<Completion>>>,
    logs: Logs,
    /// The tests run on one thread, so this reaches the handlers' tasks too.
    _logged: DefaultGuard,
}

fn now() -> Timestamp {
    "2026-12-22T10:00:00Z".parse().unwrap()
}

impl Rig {
    /// Dispatch handlers have 2 s, jobs 1 s; the overlap lock's lease is 10 s.
    fn new(register: impl FnOnce(&Receivers)) -> Self {
        let logs = Logs::default();
        // Without a listener for the whole process, another test may have `tracing` turn an event off for all.
        set_global_default(tracing_subscriber::registry()).ok();
        let logged = set_default(
            tracing_subscriber::fmt()
                .with_ansi(false)
                .with_writer(logs.clone())
                .finish(),
        );
        let started = Instant::now();
        let lock = Lock::new(Arc::new(MemoryLockStore::new()));
        let completions = Arc::new(Mutex::new(Vec::new()));
        let reported = Arc::clone(&completions);
        let receivers = Arc::new(Receivers::new(ReceiverConfig {
            prefix: "/fc".to_owned(),
            subscription_target_base_url: None,
            application: ApplicationCode::try_from("orders").unwrap(),
            gate: SignatureGate::new(
                Some(Secret::new(SECRET.to_owned())),
                None,
                true,
                Arc::new(FixedClock::at(now())),
            ),
            principal: Arc::new(|| {
                Box::pin(async { Ok(PrincipalId::try_from("prn_0FAKEAPPSVC01").unwrap()) })
            }),
            dispatch_timeout: Duration::from_secs(2),
            job_default_timeout: Duration::from_secs(1),
            job_lock_lease: Duration::from_secs(10),
            completion_retry_delay: Duration::from_millis(5),
            lock: Some(lock.clone()),
            completion_reporter: Some(Arc::new(move |instance, status, result| {
                reported.lock().unwrap().push((
                    started.elapsed(),
                    instance,
                    status,
                    result.unwrap_or_default(),
                ));
                Box::pin(async { Ok(()) })
            })),
        }));
        register(&receivers);
        let mut router = Router::new();
        receivers.mount(&mut router);
        Self {
            client: TestClient::new(router.build(DispatcherConfig::default()).unwrap()),
            receivers,
            lock,
            completions,
            logs,
            _logged: logged,
        }
    }

    async fn fire(&self, instance: &str) {
        self.fire_with_timeout(instance, None).await;
    }

    async fn fire_with_timeout(&self, instance: &str, seconds: Option<u32>) {
        let firing = TestDelivery {
            job_id: "job".to_owned(),
            event_type: "firing".to_owned(),
            client_header: None,
            body: serde_json::json!({
                "jobId": "sjb_1", "jobCode": "nightly", "instanceId": instance,
                "firedAt": "2026-12-22T10:00:00Z", "triggerKind": "CRON",
                "tracksCompletion": true, "concurrent": false, "correlationId": "corr-1",
                "timeoutSeconds": seconds,
            })
            .to_string(),
        };
        let request = firing
            .signed_request("/fc/scheduled-jobs", SECRET, now())
            .unwrap();
        assert_eq!(self.client.send(request).await.status, StatusCode::ACCEPTED);
    }

    async fn dispatch(&self) -> TestResponse {
        let row = r#"{"id":"djb_1","code":"orders:sales:order:placed","payload":"{}","correlationId":"corr-1"}"#;
        let delivery = TestDelivery::of_job(row).unwrap();
        deliver(&self.client, SECRET, now(), &delivery)
            .await
            .unwrap()
    }

    fn completions(&self) -> Vec<Completion> {
        self.completions.lock().unwrap().clone()
    }

    /// The error lines about the one delivery or firing the test makes.
    fn errors(&self) -> Vec<String> {
        self.logs.lines_with("ERROR")
    }
}

fn nightly(running: &Arc<Running>, takes: Duration) -> JobHandler {
    let running = Arc::clone(running);
    Arc::new(move |_ctx, _firing, _cancel| {
        let running = Arc::clone(&running);
        Box::pin(async move {
            let _run = running.enter();
            time::sleep(takes).await;
            Ok(JobResult::Success(None))
        })
    })
}

fn with_job(handler: JobHandler) -> Rig {
    Rig::new(|r| {
        r.on_scheduled_job("nightly", JobOptions::default(), handler)
            .unwrap();
    })
}

fn with_dispatch(handler: DispatchHandler) -> Rig {
    Rig::new(|r| r.on_dispatch("orders:sales:*", handler).unwrap())
}

const SKIPPED: &str = r#"{"skipped":true,"reason":"lock-held"}"#;

#[tokio::test(start_paused = true)]
async fn a_job_that_outlives_its_timeout_keeps_its_lock_until_it_ends() {
    let running = Arc::new(Running::default());
    let rig = with_job(nightly(&running, Duration::from_secs(30)));

    rig.fire("sji_1").await;
    time::sleep(Duration::from_secs(20)).await; // past the timeout and past the lock's first lease
    let first = (
        Duration::from_secs(1),
        "sji_1".to_owned(),
        "FAILURE".to_owned(),
        r#"{"error":"timed out after 1s"}"#.to_owned(),
    );
    assert_eq!(rig.completions(), [first], "reported when the time was up");

    rig.fire("sji_2").await;
    time::sleep(Duration::from_secs(5)).await;
    let (_, instance, status, result) = rig.completions().pop().unwrap();
    assert_eq!(
        (&*instance, &*status, &*result),
        ("sji_2", "FAILURE", SKIPPED)
    );

    time::sleep(Duration::from_secs(10)).await; // the first run has ended
    rig.fire("sji_3").await;
    time::sleep(Duration::from_millis(1)).await;
    assert_eq!(running.started.load(Ordering::SeqCst), 2);
    assert_eq!(running.most.load(Ordering::SeqCst), 1);
}

#[tokio::test(start_paused = true)]
async fn a_job_that_loses_its_lock_is_stopped_and_reported() {
    let running = Arc::new(Running::default());
    let rig = with_job(nightly(&running, Duration::from_secs(3600)));
    let key = LockKey::service(&LockName::of("scheduled-job:nightly"));

    rig.fire("sji_1").await;
    time::sleep(Duration::from_millis(500)).await;
    rig.lock.expire_now(&key).await.unwrap();
    let lease = LeaseLength::new(Duration::from_secs(60)).unwrap();
    assert!(matches!(
        rig.lock.try_acquire(&key, lease).await.unwrap(),
        Acquire::Acquired(_)
    ));
    time::sleep(Duration::from_secs(10)).await;

    assert_eq!(running.now(), 0, "the handler goes on without the lock");
    assert_eq!(rig.completions().len(), 1, "{:?}", rig.completions());
    let lost = rig.logs.lines_with("lost its overlap lock");
    assert_eq!(lost.len(), 1, "{lost:?}");
    for part in ["ERROR", "nightly", "sji_1", "corr-1"] {
        assert!(lost[0].contains(part), "{lost:?}");
    }
}

#[tokio::test(start_paused = true)]
async fn a_lock_lost_before_the_timeout_is_what_the_run_failed_of() {
    let running = Arc::new(Running::default());
    let rig = with_job(nightly(&running, Duration::from_secs(3600)));
    let key = LockKey::service(&LockName::of("scheduled-job:nightly"));

    // time enough for the refresh that finds the loss to come first
    rig.fire_with_timeout("sji_1", Some(60)).await;
    time::sleep(Duration::from_millis(500)).await;
    rig.lock.expire_now(&key).await.unwrap();
    time::sleep(Duration::from_secs(10)).await;

    assert_eq!(running.now(), 0);
    let done = rig.completions();
    assert_eq!(done.len(), 1, "{done:?}");
    assert_eq!(
        done[0].3,
        r#"{"error":"the overlap lock was lost while the job ran"}"#
    );
}

#[tokio::test(start_paused = true)]
async fn stopping_reports_the_running_job_and_waits_until_it_has_ended() {
    let running = Arc::new(Running::default());
    let (r, finishing) = (Arc::clone(&running), Duration::from_secs(4));
    let rig = with_job(Arc::new(move |_ctx, _firing, cancel| {
        let r = Arc::clone(&r);
        Box::pin(async move {
            let _run = r.enter();
            cancel.cancelled().await;
            time::sleep(finishing).await;
            Ok(JobResult::Success(None))
        })
    }));
    rig.fire("sji_1").await;
    time::sleep(Duration::from_millis(500)).await;

    let started = Instant::now();
    rig.receivers.stop(Duration::from_secs(30)).await;
    assert_eq!(running.now(), 0, "stop() returned while the handler ran");
    assert_eq!(started.elapsed(), finishing);
    let done = rig.completions();
    assert_eq!(done.len(), 1, "{done:?}");
    assert_eq!(done[0].0, Duration::from_millis(500), "reported at once");
    assert_eq!(
        done[0].3,
        r#"{"error":"interrupted: the application is stopping"}"#
    );
}

#[tokio::test(start_paused = true)]
async fn stopping_waits_no_longer_than_it_was_told_to() {
    let running = Arc::new(Running::default());
    let rig = with_job(nightly(&running, Duration::from_secs(3600)));
    rig.fire("sji_1").await;
    time::sleep(Duration::from_millis(500)).await;
    let started = Instant::now();
    rig.receivers.stop(Duration::from_secs(5)).await;
    assert_eq!(started.elapsed(), Duration::from_secs(5));
}

#[tokio::test(start_paused = true)]
async fn a_failed_or_panicked_job_is_logged_with_what_names_it() {
    for panics in [false, true] {
        let rig = with_job(Arc::new(move |_ctx, _firing, _cancel| {
            Box::pin(async move {
                assert!(!panics, "the ledger is closed");
                Err("the ledger is closed".to_owned())
            })
        }));
        rig.fire("sji_1").await;
        time::sleep(Duration::from_millis(1)).await;
        let errors = rig.errors();
        assert_eq!(errors.len(), 1, "{errors:?}");
        for part in ["nightly", "sji_1", "corr-1", "the ledger is closed"] {
            assert!(errors[0].contains(part), "{errors:?}");
        }
    }
}

#[tokio::test(start_paused = true)]
async fn a_dispatch_handler_that_runs_out_of_time_is_cancelled_and_logged() {
    let running = Arc::new(Running::default());
    let r = Arc::clone(&running);
    let rig = with_dispatch(Arc::new(move |_ctx, _delivery| {
        let r = Arc::clone(&r);
        Box::pin(async move {
            let _run = r.enter();
            time::sleep(Duration::from_secs(3600)).await;
            Err("never".to_owned())
        })
    }));
    let started = Instant::now();
    let answer = rig.dispatch().await;
    assert_eq!(answer.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(started.elapsed(), Duration::from_secs(2));
    time::sleep(Duration::from_millis(1)).await;
    assert_eq!(running.now(), 0, "the handler goes on after its delivery");
    let errors = rig.errors();
    assert_eq!(errors.len(), 1, "{errors:?}");
    for part in ["djb_1", "corr-1", "orders:sales:order:placed"] {
        assert!(errors[0].contains(part), "{errors:?}");
    }
}

#[tokio::test(start_paused = true)]
async fn a_failed_or_panicked_dispatch_handler_is_logged_and_never_told_to_the_caller() {
    for panics in [false, true] {
        let rig = with_dispatch(Arc::new(move |_ctx, _delivery| {
            Box::pin(async move {
                assert!(!panics, "no such table: ledger");
                Err("no such table: ledger".to_owned())
            })
        }));
        let answer = rig.dispatch().await;
        assert_eq!(answer.status, StatusCode::SERVICE_UNAVAILABLE);
        assert!(!answer.text().contains("ledger"), "{}", answer.text());
        let errors = rig.errors();
        assert_eq!(errors.len(), 1, "{errors:?}");
        for part in ["djb_1", "corr-1", "no such table: ledger"] {
            assert!(errors[0].contains(part), "{errors:?}");
        }
        let again = rig.logs.lines_with("service unavailable");
        assert_eq!(again, Vec::<String>::new(), "one failure, one line");
    }
}
