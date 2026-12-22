//! Live-refreshing server-rendered pages over Datastar SSE (matching `go/ui/fwui/live.go`).
//!
//! A service hosts no push streams (push contract section 18), so a page does not learn of a push
//! the instant it is published: it re-renders on a fallback poll, by default every 15 seconds.

use std::future::pending;
use std::io;
use std::time::Duration;

use axum::body::Body;
use bytes::Bytes;
use http::header::{CACHE_CONTROL, CONNECTION, CONTENT_TYPE};
use http::{HeaderValue, Response, StatusCode};
use tokio::sync::mpsc;
use tokio::time::interval;
use tokio_stream::wrappers::ReceiverStream;

use crate::ds::DatastarError;
use crate::views::Patches;

/// Default periodic poll interval (`15s`).
pub const DEFAULT_LIVE_FALLBACK_POLL: Duration = Duration::from_secs(15);

/// Configuration for [`live_stream`].
#[derive(Debug, Clone, Copy)]
pub struct LiveOptions {
    /// Interval between re-renders (default `15s`; `Duration::ZERO` disables polling, so the page
    /// renders once on connect and never again).
    pub fallback_poll: Duration,
    /// Render immediately upon connect (default `true`).
    pub initial_render: bool,
}

impl Default for LiveOptions {
    fn default() -> Self {
        Self {
            fallback_poll: DEFAULT_LIVE_FALLBACK_POLL,
            initial_render: true,
        }
    }
}

/// A long-lived Datastar `text/event-stream` response that:
/// 1. Optionally performs an initial render on connect.
/// 2. Calls `render` again every `opts.fallback_poll` until the client disconnects or `render`
///    fails, which cuts the connection.
#[must_use]
pub fn live_stream<F>(opts: LiveOptions, mut render: F) -> Response<Body>
where
    F: FnMut(&mut Patches) -> Result<(), DatastarError> + Send + 'static,
{
    let (tx, rx) = mpsc::channel::<Result<Bytes, io::Error>>(32);

    tokio::spawn(async move {
        if opts.initial_render {
            let mut patches = Patches::new();
            if let Err(e) = render(&mut patches) {
                tx.send(Err(io::Error::other(e))).await.ok();
                return;
            }
            let data = patches.into_string();
            if !data.is_empty() && tx.send(Ok(Bytes::from(data))).await.is_err() {
                return;
            }
        }

        let mut poll = if opts.fallback_poll.is_zero() {
            None
        } else {
            let mut iv = interval(opts.fallback_poll);
            iv.tick().await;
            Some(iv)
        };

        loop {
            tokio::select! {
                () = tx.closed() => break,
                () = async {
                    match &mut poll {
                        Some(iv) => { iv.tick().await; }
                        None => pending().await,
                    }
                } => {
                    let mut patches = Patches::new();
                    if let Err(e) = render(&mut patches) {
                        tx.send(Err(io::Error::other(e))).await.ok();
                        break;
                    }
                    let data = patches.into_string();
                    if !data.is_empty() && tx.send(Ok(Bytes::from(data))).await.is_err() {
                        break;
                    }
                }
            }
        }
    });

    let body = Body::from_stream(ReceiverStream::new(rx));
    Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, HeaderValue::from_static("text/event-stream"))
        .header(CACHE_CONTROL, HeaderValue::from_static("no-cache"))
        .header(CONNECTION, HeaderValue::from_static("keep-alive"))
        .header("X-Accel-Buffering", HeaderValue::from_static("no"))
        .body(body)
        .unwrap_or_else(|_| Response::new(Body::empty()))
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use http_body_util::BodyExt as _;
    use tokio::time::timeout;

    use super::*;
    use crate::html::Html;

    async fn frames(resp: Response<Body>, n: usize) -> Vec<String> {
        let mut body = resp.into_body();
        let mut out = Vec::new();
        while out.len() < n {
            let frame = timeout(Duration::from_secs(5), body.frame())
                .await
                .expect("a frame in time")
                .expect("the stream is open")
                .unwrap();
            if let Ok(data) = frame.into_data() {
                out.push(String::from_utf8(data.to_vec()).unwrap());
            }
        }
        out
    }

    fn counting(
        calls: &Arc<AtomicUsize>,
    ) -> impl FnMut(&mut Patches) -> Result<(), DatastarError> + Send + 'static {
        let calls = Arc::clone(calls);
        move |p: &mut Patches| {
            let n = calls.fetch_add(1, Ordering::SeqCst) + 1;
            p.outer(&Html::raw(format!("<p id=\"n\">{n}</p>")))?;
            Ok(())
        }
    }

    #[tokio::test]
    async fn renders_on_connect_then_on_every_poll() {
        let calls = Arc::new(AtomicUsize::new(0));
        let resp = live_stream(
            LiveOptions {
                fallback_poll: Duration::from_millis(20),
                initial_render: true,
            },
            counting(&calls),
        );
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.headers()[CONTENT_TYPE], "text/event-stream");
        let got = frames(resp, 3).await;
        for (i, frame) in got.iter().enumerate() {
            assert!(frame.contains(&format!(">{}</p>", i + 1)), "{i}: {frame}");
        }
    }

    #[tokio::test]
    async fn no_initial_render_waits_for_the_first_poll() {
        let calls = Arc::new(AtomicUsize::new(0));
        let resp = live_stream(
            LiveOptions {
                fallback_poll: Duration::from_millis(20),
                initial_render: false,
            },
            counting(&calls),
        );
        let got = frames(resp, 1).await;
        assert!(got[0].contains(">1</p>"), "{}", got[0]);
    }
}
