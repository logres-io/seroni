//! The `Idempotency-Key` middleware (http contract section 13.6).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::VecDeque;
use std::future;
use std::io;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use bytes::Bytes;
use futures::stream;
use http::{HeaderValue, Method, Response, StatusCode};
use seroni_core::{ClientId, Context, FixedClock, PrincipalId};
use seroni_http::{
    DispatcherConfig, HttpError, IDEMPOTENCY_KEY_HEADER, IDEMPOTENCY_REPLAYED_HEADER,
    IdempotencyConfig, MemoryIdempotencyStore, Request, RouteOptions, Router, TestClient,
    TestResponse, idempotency_middleware,
};
use tokio::sync::Notify;
use tokio::time::{self, Instant};

/// What the handler does on one call.
enum Act {
    Answer(u16),
    Refuse(u16),
    Panic,
    Stream,
    /// Tells `started`, then never ends.
    Hang,
    /// Tells `started`, then answers after this long.
    Slow(Duration),
}

struct Rig {
    client: Arc<TestClient>,
    calls: Arc<AtomicU32>,
    started: Arc<Notify>,
}

/// `POST /things` under the middleware; the principal is the header `x-user`, if any.
fn rig(acts: impl IntoIterator<Item = Act>) -> Rig {
    let acts = Arc::new(Mutex::new(acts.into_iter().collect::<VecDeque<_>>()));
    let calls = Arc::new(AtomicU32::new(0));
    let started = Arc::new(Notify::new());
    let mut router = Router::new();
    router.context_resolver(Arc::new(|req: &mut Request| {
        let user = req.headers.get("x-user").cloned();
        Box::pin(async move {
            let cx = Context::new(ClientId::new("acme").unwrap());
            Ok(match user {
                Some(u) => cx.with_principal(PrincipalId::new(u.to_str().unwrap()).unwrap()),
                None => cx,
            })
        })
    }));
    let (seen, tell) = (Arc::clone(&calls), Arc::clone(&started));
    let clock = Arc::new(FixedClock::at("2026-12-22T10:00:00Z".parse().unwrap()));
    router.route(
        Method::POST,
        "/things",
        Arc::new(move |_req| {
            let n = seen.fetch_add(1, Ordering::SeqCst) + 1;
            let act = acts.lock().unwrap().pop_front().unwrap_or(Act::Answer(200));
            let tell = Arc::clone(&tell);
            Box::pin(async move {
                let answer = |status: u16, body: Body| {
                    Response::builder()
                        .status(status)
                        .header("content-type", "text/plain")
                        .header("x-only-the-first", "yes")
                        .body(body)
                        .unwrap()
                };
                match act {
                    Act::Answer(status) => Ok(answer(status, Body::from(format!("run {n}")))),
                    Act::Refuse(status) => Err(HttpError::new(status, "REFUSED", "refused")),
                    Act::Panic => panic!("a bug in the handler"),
                    Act::Stream => {
                        let one = stream::iter([Ok::<_, io::Error>(Bytes::from("chunk"))]);
                        Ok(answer(200, Body::from_stream(one)))
                    }
                    Act::Hang => {
                        tell.notify_one();
                        future::pending().await
                    }
                    Act::Slow(d) => {
                        tell.notify_one();
                        time::sleep(d).await;
                        Ok(answer(201, Body::from(format!("run {n}"))))
                    }
                }
            })
        }),
        RouteOptions {
            require_context: true,
            middleware: vec![idempotency_middleware(
                Arc::new(MemoryIdempotencyStore::new()),
                IdempotencyConfig::default(),
                Some(clock),
            )],
            ..RouteOptions::default()
        },
    );
    Rig {
        client: Arc::new(TestClient::new(
            router.build(DispatcherConfig::default()).unwrap(),
        )),
        calls,
        started,
    }
}

fn request(uri: &str, keys: &[&str], body: &'static str) -> Request {
    let mut req = Request::new(Method::POST, uri);
    req.headers
        .insert("x-user", HeaderValue::from_static("usr_ann"));
    for key in keys {
        req.headers.append(
            IDEMPOTENCY_KEY_HEADER
                .to_lowercase()
                .parse::<http::HeaderName>()
                .unwrap(),
            HeaderValue::from_str(key).unwrap(),
        );
    }
    req.body = Bytes::from(body);
    req
}

impl Rig {
    async fn post(&self) -> TestResponse {
        self.client.send(request("/things", &["k1"], "{}")).await
    }

    fn calls(&self) -> u32 {
        self.calls.load(Ordering::SeqCst)
    }
}

fn replayed(r: &TestResponse) -> bool {
    r.headers
        .contains_key(&*IDEMPOTENCY_REPLAYED_HEADER.to_lowercase())
}

#[tokio::test]
async fn a_success_is_kept_and_replayed_without_the_other_headers() {
    let rig = rig([Act::Answer(201)]);
    let first = rig.post().await;
    assert_eq!((first.status, replayed(&first)), (201, false));
    let again = rig.post().await;
    assert_eq!((again.status, replayed(&again)), (201, true));
    assert_eq!(again.text(), "run 1");
    assert_eq!(again.headers["content-type"], "text/plain");
    assert!(!again.headers.contains_key("x-only-the-first"));
    assert_eq!(rig.calls(), 1);
}

#[tokio::test]
async fn an_answer_that_is_not_a_success_frees_the_key() {
    for act in [
        Act::Answer(302),
        Act::Answer(404),
        Act::Answer(500),
        Act::Refuse(400),
        Act::Refuse(409),
        Act::Refuse(503),
        Act::Panic,
        Act::Stream,
    ] {
        let rig = rig([act]);
        rig.post().await;
        let retry = rig.post().await;
        assert_eq!(retry.text(), "run 2");
        assert!(!replayed(&retry));
        assert_eq!(rig.calls(), 2);
    }
}

#[tokio::test(start_paused = true)]
async fn a_request_whose_client_went_away_frees_the_key() {
    let rig = rig([Act::Hang]);
    let client = Arc::clone(&rig.client);
    let gone = tokio::spawn(async move { client.send(request("/things", &["k1"], "{}")).await });
    rig.started.notified().await;
    gone.abort();
    assert!(gone.await.unwrap_err().is_cancelled());
    let retry = rig.post().await;
    assert_eq!((retry.status, &*retry.text()), (200, "run 2"));
}

#[tokio::test(start_paused = true)]
async fn a_repeat_waits_for_the_first_and_takes_over_when_it_fails() {
    let rig = rig([Act::Slow(Duration::from_secs(3))]);
    let (first, repeat) = tokio::join!(rig.post(), async {
        rig.started.notified().await;
        rig.post().await
    });
    assert_eq!((first.text(), replayed(&first)), ("run 1".into(), false));
    assert_eq!((repeat.text(), replayed(&repeat)), ("run 1".into(), true));

    let rig = self::rig([Act::Hang]);
    let client = Arc::clone(&rig.client);
    let hanging = tokio::spawn(async move { client.send(request("/things", &["k1"], "{}")).await });
    rig.started.notified().await;
    let began = Instant::now();
    let refused = rig.post().await;
    assert_eq!(refused.status, StatusCode::CONFLICT);
    assert!(refused.text().contains("IDEMPOTENCY_IN_PROGRESS"));
    assert_eq!(began.elapsed(), Duration::from_secs(10));

    let (_, taken_over) = tokio::join!(
        async {
            time::sleep(Duration::from_secs(1)).await;
            hanging.abort();
        },
        rig.post()
    );
    assert_eq!(taken_over.text(), "run 2");
}

#[tokio::test]
async fn another_request_under_the_key_is_refused() {
    for other in [
        request("/things?dry-run=true", &["k1"], "{}"),
        request("/things", &["k1"], "{ }"),
    ] {
        let rig = rig([]);
        rig.post().await;
        let refused = rig.client.send(other).await;
        assert_eq!(refused.status, StatusCode::UNPROCESSABLE_ENTITY);
        assert!(refused.text().contains("IDEMPOTENCY_KEY_REUSED"));
        assert_eq!(rig.calls(), 1);
    }
}

#[tokio::test]
async fn a_key_is_one_of_an_authenticated_caller() {
    let rig = rig([]);
    let mut anonymous = request("/things", &["k1"], "{}");
    anonymous.headers.remove("x-user");
    let refused = rig.client.send(anonymous).await;
    assert_eq!(refused.status, StatusCode::BAD_REQUEST);
    assert!(refused.text().contains("IDEMPOTENCY_KEY_UNSUPPORTED"));

    let long = "k".repeat(201);
    for keys in [&["k1", "k2"][..], &[""], &["a b"], &["a\tb"], &[&long]] {
        let refused = rig.client.send(request("/things", keys, "{}")).await;
        assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{keys:?}");
        assert!(
            refused.text().contains("IDEMPOTENCY_KEY_INVALID"),
            "{keys:?}"
        );
    }
    assert_eq!(rig.calls(), 0);

    rig.post().await;
    let mut other_user = request("/things", &["k1"], "{}");
    other_user
        .headers
        .insert("x-user", HeaderValue::from_static("usr_bob"));
    assert_eq!(rig.client.send(other_user).await.text(), "run 2");
}
