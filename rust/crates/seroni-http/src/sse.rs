//! Server-Sent Events (`text/event-stream`) and Datastar SSE helpers.

use std::future::pending;
use std::io::Error as IoError;
use std::time::Duration;

use axum::body::Body;
use bytes::Bytes;
use http::header::{CACHE_CONTROL, CONTENT_TYPE};
use http::{HeaderMap, Response, StatusCode};
use seroni_core::{BoxFuture, DrainSignal};
use tokio::sync::mpsc;
use tokio::time;
use tokio_stream::wrappers::ReceiverStream;

/// Default heartbeat interval for idle SSE streams (`25s`).
pub const DEFAULT_HEARTBEAT: Duration = Duration::from_secs(25);
/// Default replay page size (`1000`).
pub const DEFAULT_REPLAY_LIMIT: usize = 1000;
/// Default client reconnection delay (`3s`).
pub const DEFAULT_RETRY: Duration = Duration::from_secs(3);

/// One server-sent event.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseEvent {
    /// Monotonic event id (`0` omits the `id:` field and is never deduplicated).
    pub id: i64,
    /// Optional event type (`""` uses the default `message` event). Must not contain `\r` or `\n`.
    pub event_type: String,
    /// Event payload (split into multiple `data:` lines on `\n`).
    pub data: String,
}

impl SseEvent {
    /// Creates an event with optional type and data (no id).
    pub fn new(event_type: impl Into<String>, data: impl Into<String>) -> Self {
        Self {
            id: 0,
            event_type: event_type.into(),
            data: data.into(),
        }
    }

    /// Creates an event with a sequence id, type, and data.
    pub fn with_id(id: i64, event_type: impl Into<String>, data: impl Into<String>) -> Self {
        Self {
            id,
            event_type: event_type.into(),
            data: data.into(),
        }
    }

    /// Formats this event into SSE wire bytes. Fails if `event_type` contains a newline.
    pub fn encode(&self) -> Result<String, String> {
        if self.event_type.contains('\n') || self.event_type.contains('\r') {
            return Err("SSE event type must not contain a line break".to_owned());
        }
        let mut out = String::new();
        if self.id > 0 {
            out.push_str("id: ");
            out.push_str(&self.id.to_string());
            out.push('\n');
        }
        if !self.event_type.is_empty() {
            out.push_str("event: ");
            out.push_str(&self.event_type);
            out.push('\n');
        }
        if self.data.is_empty() {
            out.push_str("data:\n");
        } else {
            for line in self.data.split('\n') {
                let line = line.strip_suffix('\r').unwrap_or(line);
                out.push_str("data: ");
                out.push_str(line);
                out.push('\n');
            }
        }
        out.push('\n');
        Ok(out)
    }
}

/// Replay callback returning up to `limit` events strictly after `after_id`.
pub type SseReplayFn = Box<
    dyn Fn(i64, usize) -> BoxFuture<'static, Result<Vec<SseEvent>, String>> + Send + Sync + 'static,
>;

/// Configuration for [`serve_sse`].
pub struct SseOptions {
    /// Optional replay loader invoked when the caller sends `Last-Event-ID` (or `?lastEventId=`).
    pub replay: Option<SseReplayFn>,
    /// Maximum events requested per replay page.
    pub replay_limit: usize,
    /// Heartbeat comment cadence.
    pub heartbeat: Duration,
    /// Reconnection delay emitted at stream start (`retry: N`).
    pub retry: Duration,
    /// Optional drain signal that cleanly closes the stream on shutdown.
    pub drain: Option<DrainSignal>,
}

impl Default for SseOptions {
    fn default() -> Self {
        Self {
            replay: None,
            replay_limit: DEFAULT_REPLAY_LIMIT,
            heartbeat: DEFAULT_HEARTBEAT,
            retry: DEFAULT_RETRY,
            drain: None,
        }
    }
}

/// Extracts `Last-Event-ID` from headers or `lastEventId` query parameter.
pub fn parse_last_event_id(headers: &HeaderMap, query: Option<&str>) -> Option<i64> {
    if let Some(raw) = headers.get("last-event-id").and_then(|v| v.to_str().ok())
        && let Ok(id) = raw.trim().parse::<i64>()
        && id >= 0
    {
        return Some(id);
    }
    if let Some(q) = query {
        for pair in q.split('&') {
            if let Some((k, v)) = pair.split_once('=')
                && k == "lastEventId"
                && let Ok(id) = v.trim().parse::<i64>()
                && id >= 0
            {
                return Some(id);
            }
        }
    }
    None
}

/// Builds a streaming `text/event-stream` HTTP response reading from `live` (after optional replay)
/// until `live` closes, the client disconnects, or `opts.drain` fires.
pub fn serve_sse(
    last_event_id: Option<i64>,
    mut live: mpsc::Receiver<SseEvent>,
    opts: SseOptions,
) -> Response<Body> {
    let replay_limit = if opts.replay_limit == 0 {
        DEFAULT_REPLAY_LIMIT
    } else {
        opts.replay_limit
    };
    let heartbeat = if opts.heartbeat.is_zero() {
        DEFAULT_HEARTBEAT
    } else {
        opts.heartbeat
    };
    let retry_ms = if opts.retry.is_zero() {
        DEFAULT_RETRY.as_millis()
    } else {
        opts.retry.as_millis()
    };

    let (tx, rx) = mpsc::channel::<Result<Bytes, IoError>>(64);
    tokio::spawn(async move {
        let retry_frame = format!("retry: {retry_ms}\n\n");
        if tx.send(Ok(Bytes::from(retry_frame))).await.is_err() {
            return;
        }
        let mut sent_id = 0_i64;
        if let (Some(last), Some(replay)) = (last_event_id, opts.replay) {
            sent_id = last;
            loop {
                match replay(sent_id, replay_limit).await {
                    Ok(page) => {
                        let page_len = page.len();
                        for ev in page {
                            let Ok(frame) = ev.encode() else {
                                return;
                            };
                            if tx.send(Ok(Bytes::from(frame))).await.is_err() {
                                return;
                            }
                            if ev.id > sent_id {
                                sent_id = ev.id;
                            }
                        }
                        if page_len < replay_limit {
                            break;
                        }
                    }
                    Err(err) => {
                        // The client must not take what it has for all there is.
                        let e = format!("the replay after event {sent_id} failed: {err}");
                        tx.send(Err(IoError::other(e))).await.ok();
                        return;
                    }
                }
            }
        }

        let mut ticker = time::interval(heartbeat);
        ticker.set_missed_tick_behavior(time::MissedTickBehavior::Delay);
        let _ = ticker.tick().await; // consume immediate first tick

        loop {
            let drain_fut = async {
                match &opts.drain {
                    Some(d) => d.draining().await,
                    None => pending::<()>().await,
                }
            };
            tokio::select! {
                _ = drain_fut => {
                    break;
                }
                _ = ticker.tick() => {
                    if tx.send(Ok(Bytes::from_static(b": keep-alive\n\n"))).await.is_err() {
                        break;
                    }
                }
                maybe_ev = live.recv() => {
                    let Some(ev) = maybe_ev else {
                        break;
                    };
                    if ev.id > 0 && ev.id <= sent_id {
                        continue;
                    }
                    let Ok(frame) = ev.encode() else {
                        break;
                    };
                    if tx.send(Ok(Bytes::from(frame))).await.is_err() {
                        break;
                    }
                    if ev.id > sent_id {
                        sent_id = ev.id;
                    }
                }
            }
        }
    });

    let stream = ReceiverStream::new(rx);
    Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, "text/event-stream")
        .header(CACHE_CONTROL, "no-cache")
        .header("X-Accel-Buffering", "no")
        .body(Body::from_stream(stream))
        .unwrap_or_else(|_| Response::new(Body::empty()))
}

// ---- Datastar SSE helpers -----------------------------------------------------------------------

/// Datastar element patch modes (`datastar-patch-elements`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DatastarPatchMode {
    /// Default morph outer HTML (`outer`).
    Outer,
    /// Replace inner HTML (`inner`).
    Inner,
    /// Replace element (`replace`).
    Replace,
    /// Prepend inside target (`prepend`).
    Prepend,
    /// Append inside target (`append`).
    Append,
    /// Insert before target (`before`).
    Before,
    /// Insert after target (`after`).
    After,
    /// Remove target (`remove`).
    Remove,
}

impl DatastarPatchMode {
    /// Wire mode string.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Outer => "outer",
            Self::Inner => "inner",
            Self::Replace => "replace",
            Self::Prepend => "prepend",
            Self::Append => "append",
            Self::Before => "before",
            Self::After => "after",
            Self::Remove => "remove",
        }
    }
}

/// Builds a Datastar `datastar-patch-elements` SSE event.
pub fn datastar_patch_elements(
    selector: Option<&str>,
    mode: DatastarPatchMode,
    html: &str,
) -> SseEvent {
    let mut lines = Vec::new();
    if let Some(sel) = selector {
        lines.push(format!("selector {sel}"));
    }
    if mode != DatastarPatchMode::Outer {
        lines.push(format!("mode {}", mode.as_str()));
    }
    for line in html.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        lines.push(format!("elements {line}"));
    }
    SseEvent::new("datastar-patch-elements", lines.join("\n"))
}

/// Builds a Datastar `datastar-patch-signals` SSE event.
pub fn datastar_patch_signals(signals_json: &str, only_if_missing: bool) -> SseEvent {
    let mut lines = Vec::new();
    if only_if_missing {
        lines.push("onlyIfMissing true".to_owned());
    }
    for line in signals_json.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        lines.push(format!("signals {line}"));
    }
    SseEvent::new("datastar-patch-signals", lines.join("\n"))
}
