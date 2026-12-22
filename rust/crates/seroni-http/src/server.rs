//! The HTTP/1.1 server (http contract section 8): accepts connections, reads each request within
//! its limits, hands it to the [`Dispatcher`] and sees every answer out, also at shutdown.

use std::any::Any;
use std::convert::Infallible;
use std::io;
use std::net::SocketAddr;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::pin::{Pin, pin};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::task::{Context as Task, Poll};
use std::time::Duration;

use axum::body::Body;
use bytes::Bytes;
use http::{Request as HyperRequest, Response};
use http_body::{Body as HttpBody, Frame, SizeHint};
use http_body_util::{BodyExt as _, LengthLimitError, Limited};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use seroni_core::{Boot, DrainSignal, Problem, StartupError};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::{JoinHandle, JoinSet};
use tokio::time::{sleep, timeout};

use crate::error::HttpError;
use crate::router::{CORRELATION_HEADER, Dispatcher, Request};

/// The pause after a failed accept: the usual cause, no file descriptor left, needs time to pass.
const ACCEPT_PAUSE: Duration = Duration::from_secs(1);

/// Where connections come from.
trait Accept {
    type Io: AsyncRead + AsyncWrite + Unpin + Send + 'static;

    async fn accept(&self) -> io::Result<(Self::Io, SocketAddr)>;
}

impl Accept for TcpListener {
    type Io = TcpStream;

    async fn accept(&self) -> io::Result<(TcpStream, SocketAddr)> {
        Self::accept(self).await
    }
}

impl Dispatcher {
    /// Serves this dispatcher over HTTP/1.1 on `listener` until `drain` triggers. It then accepts
    /// no more connections, closes the idle ones and lets the requests in flight finish for up to
    /// [`DispatcherConfig::shutdown_grace`](crate::DispatcherConfig::shutdown_grace) before it
    /// closes theirs, and returns when every connection is closed.
    ///
    /// An application serves with [`Dispatcher::serve_with`], whose shutdown waits for this.
    ///
    /// # Errors
    ///
    /// None at present: an error of one accept is logged, and the server tries again.
    pub async fn serve(self, listener: TcpListener, drain: DrainSignal) -> io::Result<()> {
        serve(&self, listener, &drain).await;
        Ok(())
    }

    /// Makes the server part of the application: it binds `addr` when the application starts, and
    /// the application's shutdown waits for it, before the parts built earlier (the database
    /// among them) close. The requests in flight get `app.shutdown.drain`.
    pub fn serve_with(self, boot: &mut Boot, addr: SocketAddr) {
        let dispatcher = self.with_shutdown_grace(boot.drain());
        let drain = boot.drain_signal();
        let running: Arc<Mutex<Option<JoinHandle<()>>>> = Arc::default();
        let started = Arc::clone(&running);
        boot.on_started("http-server", move || async move {
            let listener = TcpListener::bind(addr).await.map_err(|e| {
                let message = format!("cannot listen on {addr}: {e}");
                StartupError::new(vec![Problem::new(Some("http"), Some("http.port"), message)])
            })?;
            tracing::info!(%addr, "listening");
            let task = tokio::spawn(async move { serve(&dispatcher, listener, &drain).await });
            *started.lock().unwrap_or_else(PoisonError::into_inner) = Some(task);
            Ok(())
        });
        boot.on_shutdown("http-server", move || async move {
            let task = running
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .take();
            if let Some(task) = task
                && let Err(error) = task.await
            {
                tracing::error!(%error, "the HTTP server ended with a panic");
            }
        });
    }
}

async fn serve<A: Accept>(dispatcher: &Dispatcher, listener: A, drain: &DrainSignal) {
    let mut connections = JoinSet::new();
    loop {
        tokio::select! {
            () = drain.draining() => break,
            // Reaps the connections that have ended.
            Some(_) = connections.join_next() => {}
            accepted = listener.accept() => match accepted {
                Ok((io, peer)) => {
                    connections.spawn(connection(dispatcher.clone(), io, peer, drain.clone()));
                }
                Err(e) if is_the_clients(&e) => {}
                Err(error) => {
                    tracing::error!(%error, "a connection could not be accepted; trying again");
                    tokio::select! {
                        () = drain.draining() => break,
                        () = sleep(ACCEPT_PAUSE) => {}
                    }
                }
            },
        }
    }
    drop(listener);
    let grace = dispatcher.config().shutdown_grace;
    let all_closed = async { while connections.join_next().await.is_some() {} };
    if timeout(grace, all_closed).await.is_err() {
        tracing::warn!(
            connections = connections.len(),
            ?grace,
            "requests still running after the grace period; closing their connections"
        );
        connections.shutdown().await;
    }
}

/// The client gave up between connecting and being accepted.
fn is_the_clients(e: &io::Error) -> bool {
    [
        io::ErrorKind::ConnectionRefused,
        io::ErrorKind::ConnectionAborted,
        io::ErrorKind::ConnectionReset,
    ]
    .contains(&e.kind())
}

async fn connection<Io>(dispatcher: Dispatcher, io: Io, peer: SocketAddr, drain: DrainSignal)
where
    Io: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let used = AtomicBool::new(false);
    let service = service_fn(|req: HyperRequest<Incoming>| {
        used.store(true, Ordering::Relaxed);
        let dispatcher = &dispatcher;
        async move { Ok::<_, Infallible>(Watched::new(answer(dispatcher, req, peer).await)) }
    });
    let served = http1::Builder::new()
        .timer(TokioTimer::new())
        // It runs whenever the next request is awaited, so it closes idle connections too.
        .header_read_timeout(dispatcher.config().request_timeout)
        .serve_connection(TokioIo::new(io), service);
    let mut served = pin!(served);
    let ended = tokio::select! {
        ended = served.as_mut() => ended,
        () = drain.draining() => {
            // hyper takes a connection that has had no request yet for a busy one.
            if !used.load(Ordering::Relaxed) {
                return;
            }
            served.as_mut().graceful_shutdown();
            served.await
        }
    };
    if let Err(error) = ended {
        // The client went away or sent no HTTP; a failure of ours is logged where it happens.
        tracing::debug!(%error, "HTTP connection ended");
    }
}

async fn answer(
    dispatcher: &Dispatcher,
    hyper_req: HyperRequest<Incoming>,
    peer: SocketAddr,
) -> Response<Body> {
    let (parts, body) = hyper_req.into_parts();
    let uri = parts.uri.path_and_query().map_or("/", |pq| pq.as_str());
    let mut req = Request::new(parts.method, uri);
    req.headers = parts.headers;
    req.remote_addr = Some(peer.to_string());
    let limit = dispatcher.body_limit(&req.method, &req.raw_path);
    match read_body(body, limit, dispatcher.config().request_timeout).await {
        Ok(body) => req.body = body,
        Err(e) => req.body_error = Some(e),
    }
    dispatcher.dispatch(req).await
}

/// Reads a body of at most `limit` bytes that arrives within `within`.
async fn read_body(body: Incoming, limit: usize, within: Duration) -> Result<Bytes, HttpError> {
    let too_large = || HttpError::payload_too_large("request body exceeds limit");
    if usize::try_from(body.size_hint().lower()).map_or(true, |declared| declared > limit) {
        return Err(too_large());
    }
    match timeout(within, Limited::new(body, limit).collect()).await {
        Ok(Ok(read)) => Ok(read.to_bytes()),
        Ok(Err(e)) if e.is::<LengthLimitError>() => Err(too_large()),
        Ok(Err(_)) => Err(HttpError::validation("failed to read request body")),
        Err(_) => Err(HttpError::new(
            408,
            "REQUEST_TIMEOUT",
            "the request body did not arrive in time",
        )
        .with_header("Connection", "close")),
    }
}

/// A response's body that logs its failure, an error or a panic, and passes it on as an error:
/// the server then closes the connection without the normal end of the body, so the client cannot
/// take what it has for the whole.
struct Watched {
    body: Body,
    correlation_id: String,
}

impl Watched {
    fn new(resp: Response<Body>) -> Response<Self> {
        let correlation_id = resp
            .headers()
            .get(CORRELATION_HEADER)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
            .to_owned();
        resp.map(|body| Self {
            body,
            correlation_id,
        })
    }

    fn failed(&self, error: &str) {
        tracing::error!(
            correlation_id = %self.correlation_id,
            error,
            "a response failed after it had begun; its connection is cut"
        );
    }
}

impl HttpBody for Watched {
    type Data = Bytes;
    type Error = axum::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Task<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, axum::Error>>> {
        let polled = catch_unwind(AssertUnwindSafe(|| Pin::new(&mut self.body).poll_frame(cx)));
        match polled {
            Ok(Poll::Ready(Some(Err(e)))) => {
                self.failed(&e.to_string());
                Poll::Ready(Some(Err(e)))
            }
            Ok(frame) => frame,
            Err(panic) => {
                self.failed(panic_text(panic.as_ref()));
                let e = io::Error::other("the response's body panicked");
                Poll::Ready(Some(Err(axum::Error::new(e))))
            }
        }
    }

    fn is_end_stream(&self) -> bool {
        self.body.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        self.body.size_hint()
    }
}

fn panic_text(panic: &(dyn Any + Send)) -> &str {
    panic
        .downcast_ref::<&str>()
        .copied()
        .or_else(|| panic.downcast_ref::<String>().map(String::as_str))
        .unwrap_or("a panic without a text")
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;
    use std::future::pending;

    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _, DuplexStream, duplex};
    use tokio::time::Instant;

    use super::*;
    use crate::router::{DispatcherConfig, Router};

    /// Hands out what it holds, then waits for ever.
    struct Queue(Mutex<VecDeque<io::Result<DuplexStream>>>);

    impl Accept for Queue {
        type Io = DuplexStream;

        async fn accept(&self) -> io::Result<(DuplexStream, SocketAddr)> {
            let next = self
                .0
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .pop_front();
            match next {
                Some(next) => next.map(|io| (io, SocketAddr::from(([127, 0, 0, 1], 1)))),
                None => pending().await,
            }
        }
    }

    fn start(items: Vec<io::Result<DuplexStream>>, config: DispatcherConfig) -> DrainSignal {
        let mut router = Router::new();
        router.post(
            "/x",
            Arc::new(|_req| Box::pin(async { Ok(Response::new(Body::from("read"))) })),
        );
        router.get("/never", Arc::new(|_req| Box::pin(pending())));
        let dispatcher = router.build(config).unwrap_or_else(|p| panic!("{p:?}"));
        let drain = DrainSignal::new();
        let signal = drain.clone();
        tokio::spawn(async move {
            serve(&dispatcher, Queue(Mutex::new(items.into())), &signal).await;
        });
        drain
    }

    /// Sends `head` and returns what comes back until the server closes, and how long that took.
    async fn exchange(mut client: DuplexStream, head: &str) -> (String, Duration) {
        let began = Instant::now();
        assert!(client.write_all(head.as_bytes()).await.is_ok());
        let mut out = String::new();
        assert!(client.read_to_string(&mut out).await.is_ok());
        (out, began.elapsed())
    }

    const COMPLETE: &str =
        "POST /x HTTP/1.1\r\nhost: a\r\nconnection: close\r\ncontent-length: 2\r\n\r\nab";

    #[tokio::test(start_paused = true)]
    async fn a_failed_accept_is_tried_again_after_a_pause() {
        let (client, server) = duplex(1024);
        let none_left = io::Error::other("too many open files");
        let gone = io::ErrorKind::ConnectionAborted.into();
        let items = vec![Err(gone), Err(none_left), Ok(server)];
        let _drain = start(items, DispatcherConfig::default());
        let (out, took) = exchange(client, COMPLETE).await;
        assert!(out.ends_with("read"), "{out}");
        assert_eq!(took, ACCEPT_PAUSE);
    }

    #[tokio::test(start_paused = true)]
    async fn a_request_that_does_not_arrive_in_time_is_ended() {
        let limit = DispatcherConfig::default().request_timeout;
        for (sent, answer) in [
            ("", ""),
            ("POST /x HTTP/1.1\r\nhos", ""),
            (
                "POST /x HTTP/1.1\r\nhost: a\r\ncontent-length: 2\r\n\r\na",
                "HTTP/1.1 408",
            ),
            // Answered, and then no further request.
            (
                "POST /x HTTP/1.1\r\nhost: a\r\ncontent-length: 2\r\n\r\nab",
                "HTTP/1.1 200",
            ),
        ] {
            let (client, server) = duplex(1024);
            let _drain = start(vec![Ok(server)], DispatcherConfig::default());
            let (out, took) = exchange(client, sent).await;
            assert!(out.starts_with(answer), "{sent:?}: {out}");
            assert_eq!(took.as_secs(), limit.as_secs(), "{sent:?}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_request_that_outlasts_the_grace_period_is_cut() {
        let (client, server) = duplex(1024);
        let config = DispatcherConfig {
            shutdown_grace: Duration::from_secs(7),
            ..DispatcherConfig::default()
        };
        let drain = start(vec![Ok(server)], config);
        tokio::spawn(async move {
            sleep(Duration::from_secs(1)).await;
            drain.trigger();
        });
        let (out, took) = exchange(client, "GET /never HTTP/1.1\r\nhost: a\r\n\r\n").await;
        assert_eq!(out, "");
        assert_eq!(took, Duration::from_secs(8));
    }
}
