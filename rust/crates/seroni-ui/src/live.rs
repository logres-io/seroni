//! Bridge between `seroni-push` (`PushHub`) and Datastar SSE live HTML morphing
//! (matching `go/ui/fwui/live.go`).

use std::future::pending;
use std::io;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use bytes::Bytes;
use http::header::{CACHE_CONTROL, CONNECTION, CONTENT_TYPE};
use http::{HeaderValue, Response, StatusCode};
use seroni_core::Context;
use seroni_push::PushHub;
use tokio::sync::broadcast::error::RecvError;
use tokio::sync::mpsc;
use tokio::time::{Instant, interval, sleep_until};
use tokio_stream::wrappers::ReceiverStream;

use crate::ds::DatastarError;
use crate::views::Patches;

/// Default burst debounce window (`150ms`).
pub const DEFAULT_LIVE_DEBOUNCE: Duration = Duration::from_millis(150);

/// Default periodic fallback poll interval (`15s`) when no local push hub is available.
pub const DEFAULT_LIVE_FALLBACK_POLL: Duration = Duration::from_secs(15);

/// Configuration for [`live_stream`].
#[derive(Debug, Clone, Copy)]
pub struct LiveOptions {
    /// Burst coalescing window before re-rendering (default `150ms`).
    pub debounce: Duration,
    /// Fallback polling interval when `hub` is `None` (default `15s`; `Duration::ZERO` disables).
    pub fallback_poll: Duration,
    /// Render immediately upon connect (default `true`).
    pub initial_render: bool,
}

impl Default for LiveOptions {
    fn default() -> Self {
        Self {
            debounce: DEFAULT_LIVE_DEBOUNCE,
            fallback_poll: DEFAULT_LIVE_FALLBACK_POLL,
            initial_render: true,
        }
    }
}

/// Bridges an optional local [`PushHub`] to a long-lived Datastar `text/event-stream` response:
/// 1. Optionally performs an initial render on connect.
/// 2. Subscribes to `hub` live broadcast events matching `topics` and visible to `cx.client()`.
/// 3. Coalesces bursts over `opts.debounce` and invokes `render` once per burst.
/// 4. Falls back to periodic polling (`opts.fallback_poll`) when `hub` is `None`.
#[must_use]
pub fn live_stream<F>(
    hub: Option<Arc<PushHub>>,
    cx: Context,
    topics: Vec<String>,
    opts: LiveOptions,
    mut render: F,
) -> Response<Body>
where
    F: FnMut(&mut Patches) -> Result<(), DatastarError> + Send + 'static,
{
    let (tx, rx) = mpsc::channel::<Result<Bytes, io::Error>>(32);
    let client_id = cx.client().as_str().to_owned();

    tokio::spawn(async move {
        if opts.initial_render {
            let mut patches = Patches::new();
            if render(&mut patches).is_err() {
                return;
            }
            let data = patches.into_string();
            if !data.is_empty() && tx.send(Ok(Bytes::from(data))).await.is_err() {
                return;
            }
        }

        let mut push_rx = hub.as_ref().map(|h| h.subscribe_live());
        let mut fallback = if push_rx.is_none() && !opts.fallback_poll.is_zero() {
            let mut iv = interval(opts.fallback_poll);
            iv.tick().await;
            Some(iv)
        } else {
            None
        };
        let mut debounce_deadline: Option<Instant> = None;

        loop {
            tokio::select! {
                () = tx.closed() => break,
                res = async {
                    match &mut push_rx {
                        Some(rx) => Some(rx.recv().await),
                        None => pending().await,
                    }
                } => {
                    match res {
                        Some(Ok(entry)) => {
                            if topics.iter().any(|t| t == &entry.topic) && entry.visible_to(&client_id) {
                                if opts.debounce.is_zero() {
                                    let mut patches = Patches::new();
                                    if render(&mut patches).is_err() {
                                        break;
                                    }
                                    let data = patches.into_string();
                                    if !data.is_empty() && tx.send(Ok(Bytes::from(data))).await.is_err() {
                                        break;
                                    }
                                } else if debounce_deadline.is_none() {
                                    debounce_deadline = Some(Instant::now() + opts.debounce);
                                }
                            }
                        }
                        Some(Err(RecvError::Lagged(_))) => {
                            if debounce_deadline.is_none() {
                                debounce_deadline = Some(Instant::now() + opts.debounce);
                            }
                        }
                        Some(Err(RecvError::Closed)) | None => break,
                    }
                }
                () = async {
                    match debounce_deadline {
                        Some(dl) => sleep_until(dl).await,
                        None => pending().await,
                    }
                } => {
                    debounce_deadline = None;
                    let mut patches = Patches::new();
                    if render(&mut patches).is_err() {
                        break;
                    }
                    let data = patches.into_string();
                    if !data.is_empty() && tx.send(Ok(Bytes::from(data))).await.is_err() {
                        break;
                    }
                }
                _ = async {
                    match &mut fallback {
                        Some(iv) => { iv.tick().await; }
                        None => pending().await,
                    }
                } => {
                    let mut patches = Patches::new();
                    if render(&mut patches).is_err() {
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
