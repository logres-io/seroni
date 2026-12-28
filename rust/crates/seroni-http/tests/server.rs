//! The server over real sockets (http contract section 8): limits while reading, time limits,
//! shutdown, and what is logged for an answer that fails.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::io::{self, Write};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use bytes::Bytes;
use futures::stream;
use http::{Method, Response};
use seroni_core::DrainSignal;
use seroni_http::{DispatcherConfig, HandlerFn, HttpError, RouteOptions, Router, compress};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Notify;
use tokio::task::JoinHandle;
use tokio::time::timeout;
use tracing::subscriber::{DefaultGuard, set_default, set_global_default};
use tracing_subscriber::fmt::MakeWriter;

/// Longer than anything here takes; reaching it is the failure.
const PATIENCE: Duration = Duration::from_secs(10);

#[derive(Clone, Default)]
struct Logs(Arc<Mutex<Vec<u8>>>);

impl Logs {
    fn text(&self) -> String {
        String::from_utf8(self.0.lock().unwrap().clone()).unwrap()
    }

    fn lines_with(&self, needle: &str) -> Vec<String> {
        self.text()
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

struct Server {
    addr: SocketAddr,
    drain: DrainSignal,
    logs: Logs,
    task: JoinHandle<()>,
    /// The tests run on one thread, so this reaches the tasks of the server's connections too.
    _logged: DefaultGuard,
}

async fn start(router: Router, config: DispatcherConfig) -> Server {
    let dispatcher = router.build(config).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (drain, logs) = (DrainSignal::new(), Logs::default());
    // Without a listener for the whole process, another test may have `tracing` turn an event off for all.
    set_global_default(tracing_subscriber::registry()).ok();
    let logged = set_default(
        tracing_subscriber::fmt()
            .with_writer(logs.clone())
            .with_ansi(false)
            .finish(),
    );
    let signal = drain.clone();
    let task = tokio::spawn(async move { dispatcher.serve(listener, signal).await.unwrap() });
    Server {
        addr,
        drain,
        logs,
        task,
        _logged: logged,
    }
}

impl Server {
    async fn send(&self, head: &str) -> TcpStream {
        let mut socket = TcpStream::connect(self.addr).await.unwrap();
        socket.write_all(head.as_bytes()).await.unwrap();
        socket
    }
}

/// Everything the server sends until it closes the connection.
async fn rest(socket: &mut TcpStream) -> String {
    let mut out = Vec::new();
    timeout(PATIENCE, socket.read_to_end(&mut out))
        .await
        .expect("the server closes the connection")
        .ok();
    String::from_utf8_lossy(&out).into_owned()
}

fn echo_length() -> HandlerFn {
    Arc::new(|req| {
        Box::pin(async move { Ok(Response::new(Body::from(req.body.len().to_string()))) })
    })
}

fn echo() -> Router {
    let mut router = Router::new();
    router.post("/x", echo_length());
    let mut large = RouteOptions::new();
    large.max_body_bytes = Some(64);
    router.route(Method::POST, "/large", echo_length(), large);
    router
}

fn small() -> DispatcherConfig {
    DispatcherConfig {
        max_body_bytes: 16,
        ..DispatcherConfig::default()
    }
}

#[tokio::test]
async fn a_body_declared_too_large_is_refused_before_it_is_read() {
    let server = start(echo(), small()).await;
    let mut socket = server
        .send("POST /x HTTP/1.1\r\nhost: a\r\ncontent-length: 17\r\n\r\n")
        .await;
    let answer = rest(&mut socket).await;
    assert!(answer.starts_with("HTTP/1.1 413"), "{answer}");
    assert!(answer.contains("PAYLOAD_TOO_LARGE"), "{answer}");
}

#[tokio::test]
async fn a_body_that_grows_too_large_is_refused_while_it_is_read() {
    let server = start(echo(), small()).await;
    // Two chunks of ten bytes, and the body goes on.
    let mut socket = server
        .send("POST /x HTTP/1.1\r\nhost: a\r\ntransfer-encoding: chunked\r\n\r\na\r\n0123456789\r\na\r\n0123456789\r\n")
        .await;
    let answer = rest(&mut socket).await;
    assert!(answer.starts_with("HTTP/1.1 413"), "{answer}");
}

#[tokio::test]
async fn a_route_with_its_own_limit_reads_up_to_it() {
    let server = start(echo(), small()).await;
    let mut socket = server
        .send(&format!(
            "POST /large HTTP/1.1\r\nhost: a\r\nconnection: close\r\ncontent-length: 64\r\n\r\n{}",
            "a".repeat(64)
        ))
        .await;
    let answer = rest(&mut socket).await;
    assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
    assert!(answer.ends_with("64"), "{answer}");
}

fn held(arrived: &Arc<Notify>, release: &Arc<Notify>) -> Router {
    let (arrived, release) = (Arc::clone(arrived), Arc::clone(release));
    let mut router = Router::new();
    router.get(
        "/held",
        Arc::new(move |_req| {
            let (arrived, release) = (Arc::clone(&arrived), Arc::clone(&release));
            Box::pin(async move {
                arrived.notify_one();
                release.notified().await;
                Ok(Response::new(Body::from("finished")))
            })
        }),
    );
    router
}

#[tokio::test]
async fn shutdown_lets_a_request_in_flight_finish() {
    let (arrived, release) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let mut server = start(held(&arrived, &release), DispatcherConfig::default()).await;
    // A connection that has not sent a request does not hold the shutdown.
    let _unused = TcpStream::connect(server.addr).await.unwrap();
    let mut socket = server.send("GET /held HTTP/1.1\r\nhost: a\r\n\r\n").await;
    arrived.notified().await;

    server.drain.trigger();
    assert!(
        timeout(Duration::from_millis(100), &mut server.task)
            .await
            .is_err(),
        "serve waits for the request in flight"
    );
    assert!(
        TcpStream::connect(server.addr).await.is_err(),
        "no new connection is accepted"
    );
    release.notify_one();
    let answer = rest(&mut socket).await;
    assert!(answer.ends_with("finished"), "{answer}");
    timeout(PATIENCE, &mut server.task).await.unwrap().unwrap();
}

/// A route whose body sends one part and, once told to, fails: with an error, or with a panic.
fn broken(panics: bool, compressed: bool, fail: &Arc<Notify>) -> Router {
    let fail = Arc::clone(fail);
    let mut router = Router::new();
    if compressed {
        router.use_middleware(compress::middleware());
    }
    router.get(
        "/broken",
        Arc::new(move |_req| {
            let fail = Arc::clone(&fail);
            Box::pin(async move {
                let parts = stream::unfold(0, move |n| {
                    let fail = Arc::clone(&fail);
                    async move {
                        if n == 1 {
                            fail.notified().await;
                            assert!(!panics, "the stream panicked");
                        }
                        match n {
                            0 => Some((Ok(Bytes::from_static(b"data: part\n\n")), 1)),
                            1 => Some((Err(io::Error::other("the source broke")), 2)),
                            _ => None,
                        }
                    }
                });
                Ok(Response::builder()
                    .header("content-type", "text/event-stream")
                    .body(Body::from_stream(parts))
                    .unwrap())
            })
        }),
    );
    router
}

#[tokio::test]
async fn a_stream_that_fails_is_cut_off_and_logged() {
    for (panics, compressed) in [(false, false), (false, true), (true, false), (true, true)] {
        let fail = Arc::new(Notify::new());
        let router = broken(panics, compressed, &fail);
        let server = start(router, DispatcherConfig::default()).await;
        let mut socket = server
            .send("GET /broken HTTP/1.1\r\nhost: a\r\nx-correlation-id: cor-7\r\naccept-encoding: gzip\r\n\r\n")
            .await;
        let mut first = [0; 12];
        timeout(PATIENCE, socket.read_exact(&mut first))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(&first, b"HTTP/1.1 200");
        fail.notify_one();
        let answer = rest(&mut socket).await;
        assert!(!answer.ends_with("0\r\n\r\n"), "no normal end: {answer}");
        let lines = server.logs.lines_with("ERROR");
        assert_eq!(lines.len(), 1, "{lines:?}");
        assert!(lines[0].contains("cor-7"), "{lines:?}");
    }
}

#[tokio::test]
async fn a_server_error_is_logged_once_with_its_correlation_id() {
    let mut router = Router::new();
    router.get(
        "/orders/{id}",
        Arc::new(|_req| Box::pin(async { Err(HttpError::new(500, "LEDGER_DOWN", "no ledger")) })),
    );
    router.get(
        "/missing",
        Arc::new(|_req| Box::pin(async { Err(HttpError::not_found("no such thing")) })),
    );
    let server = start(router, DispatcherConfig::default()).await;
    for path in ["/missing", "/orders/o-41"] {
        let mut socket = server
            .send(&format!(
                "GET {path} HTTP/1.1\r\nhost: a\r\nconnection: close\r\nx-correlation-id: cor-8\r\n\r\n"
            ))
            .await;
        rest(&mut socket).await;
    }
    let lines = server.logs.lines_with("cor-8");
    assert_eq!(lines.len(), 1, "{lines:?}");
    for part in ["ERROR", "LEDGER_DOWN", "GET", "/orders/{id}"] {
        assert!(lines[0].contains(part), "{part}: {lines:?}");
    }
    assert!(!lines[0].contains("o-41"), "the path is not logged");
}
