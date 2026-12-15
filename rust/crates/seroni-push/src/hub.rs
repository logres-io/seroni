//! In-process SSE push hub and HTTP endpoints (`GET /push/keys`, `POST /push/subscriptions`, `GET /push/stream`).

use std::collections::HashMap;
use std::fmt::{Debug, Display, Formatter, Result as FmtResult};
use std::io::Error as IoError;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use bytes::Bytes;
use futures::Stream;
use http::{HeaderValue, Method, Response, StatusCode, header};
use jiff::{SignedDuration, Timestamp};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use seroni_core::{Clock, Context};
use seroni_http::{HttpError, Request, RouteOptions, Router};
use tokio::sync::broadcast::error::RecvError;
use tokio::sync::{broadcast, mpsc};
use tokio::time::interval;
use tokio_stream::StreamExt;
use tokio_stream::wrappers::{BroadcastStream, ReceiverStream};
use tokio_util::sync::CancellationToken;

use crate::log::{PushEntry, PushLog, ReplayOutcome, replay_for};
use crate::tickets::{Credentials, Granter, TopicDenial};
use crate::topic::{
    DEFAULT_MAX_DATA_BYTES, PushValidationError, encode_push_data, validate_topic, validate_type,
};
use crate::wire::{
    HEARTBEAT_BYTES, STREAM_START_BYTES, format_auth_expired_event, format_push_event,
    format_reset_event, format_subscribed_event,
};

const SUBSCRIPTION_TOKEN_TTL_SECS: i64 = 60;
const DEFAULT_MAX_TOPICS: usize = 100;

/// Options for [`PushHub::watch`] (push contract amendment 19).
#[derive(Default)]
pub struct WatchOptions {
    on_open: Option<Box<dyn FnOnce() + Send>>,
}

impl Debug for WatchOptions {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        f.debug_struct("WatchOptions")
            .field("has_on_open", &self.on_open.is_some())
            .finish()
    }
}

impl WatchOptions {
    /// Creates default watch options with no `on_open` callback.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers a callback invoked once as soon as the watch subscription is in the hub, before
    /// the first entry is delivered (push contract amendment 19). Never called when the watch
    /// fails before opening (invalid topics, drain, etc.).
    #[must_use]
    pub fn on_open<F>(mut self, f: F) -> Self
    where
        F: FnOnce() + Send + 'static,
    {
        self.on_open = Some(Box::new(f));
        self
    }
}

/// Convenience constructor for [`WatchOptions::on_open`] (matching Go's `push.OnOpen`).
#[must_use]
pub fn on_open<F>(f: F) -> WatchOptions
where
    F: FnOnce() + Send + 'static,
{
    WatchOptions::new().on_open(f)
}

/// Request body of `POST /push/subscriptions`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscribeRequest {
    /// Concrete topics requested.
    pub topics: Vec<String>,
    /// Optional Ed25519 push tickets.
    #[serde(default)]
    pub tickets: Vec<String>,
    /// Optional explicit client identifier.
    #[serde(default)]
    pub client: Option<String>,
}

/// Response body of `POST /push/subscriptions`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscribeResponse {
    /// One-time opaque stream token (`GET /push/stream?token=...`).
    pub token: String,
    /// Stream URL path.
    pub stream_url: String,
    /// Granted topics.
    pub granted: Vec<String>,
    /// Denied topics with codes.
    pub denied: Vec<TopicDenial>,
    /// Stream expiration timestamp.
    #[serde(with = "seroni_core::instant_serde")]
    pub expires_at: Timestamp,
}

#[derive(Clone)]
struct PendingSubscription {
    client: String,
    topics: Vec<String>,
    expires_at: Timestamp,
    token_expires_at: Timestamp,
}

/// Real-time push hub combining durable log replay with live SSE fan-out.
pub struct PushHub {
    granter: Arc<Granter>,
    log: Arc<dyn PushLog>,
    clock: Arc<dyn Clock>,
    max_data_bytes: usize,
    max_topics: usize,
    heartbeat: Duration,
    tx: broadcast::Sender<PushEntry>,
    pending: Mutex<HashMap<String, PendingSubscription>>,
    drain: CancellationToken,
}

impl PushHub {
    /// Creates a [`PushHub`] backed by `granter` and `log`.
    #[must_use]
    pub fn new(granter: Arc<Granter>, log: Arc<dyn PushLog>, clock: Arc<dyn Clock>) -> Self {
        let (tx, _) = broadcast::channel(1024);
        Self {
            granter,
            log,
            clock,
            max_data_bytes: DEFAULT_MAX_DATA_BYTES,
            max_topics: DEFAULT_MAX_TOPICS,
            heartbeat: Duration::from_secs(15),
            tx,
            pending: Mutex::new(HashMap::new()),
            drain: CancellationToken::new(),
        }
    }

    /// Configures maximum push data payload size (`push.max-data-bytes`).
    #[must_use]
    pub const fn with_max_data_bytes(mut self, max_bytes: usize) -> Self {
        self.max_data_bytes = max_bytes;
        self
    }

    /// Configures maximum topics allowed in one subscribe or watch (`push.max-topics`).
    #[must_use]
    pub const fn with_max_topics(mut self, max_topics: usize) -> Self {
        self.max_topics = max_topics;
        self
    }

    /// Configures SSE heartbeat interval.
    #[must_use]
    pub const fn with_heartbeat(mut self, heartbeat: Duration) -> Self {
        self.heartbeat = heartbeat;
        self
    }

    /// Begins draining the hub (push contract section 8): ends all open streams and watches and
    /// refuses new subscriptions, streams, and watches. Safe to call more than once.
    pub fn drain(&self) {
        self.drain.cancel();
    }

    /// Reports whether [`Self::drain`] has been initiated.
    #[must_use]
    pub fn is_draining(&self) -> bool {
        self.drain.is_cancelled()
    }

    /// Validates, appends to the durable log, and broadcasts a live push.
    ///
    /// # Errors
    ///
    /// Returns [`PushValidationError`] on invalid topic/type/data, or a string on log failure.
    pub async fn publish(
        &self,
        topic: &str,
        event_type: &str,
        client: Option<&str>,
        raw_json: &str,
    ) -> Result<PushEntry, String> {
        validate_topic(topic).map_err(|e: PushValidationError| e.to_string())?;
        validate_type(event_type).map_err(|e: PushValidationError| e.to_string())?;
        let compact = encode_push_data(raw_json, self.max_data_bytes)
            .map_err(|e: PushValidationError| e.to_string())?;
        let entry = self
            .log
            .append(
                topic.to_owned(),
                event_type.to_owned(),
                client.map(ToOwned::to_owned),
                compact,
                self.clock.now(),
            )
            .await
            .map_err(|e| e.to_string())?;
        drop(self.tx.send(entry.clone()));
        Ok(entry)
    }

    /// Subscribes directly to the in-process broadcast stream (for `seroni-ui` `PushLive` bridge).
    #[must_use]
    pub fn subscribe_live(&self) -> broadcast::Receiver<PushEntry> {
        self.tx.subscribe()
    }

    /// Subscribes in-process to concrete `topics` for `cx`'s client, invoking `on_entry` in
    /// delivery order for each matching push until `cancel` is triggered, the hub drains, or
    /// `on_entry` returns an error (push contract amendment 19, matching Go's `Pushes.Watch`).
    ///
    /// If `opts` provides an [`WatchOptions::on_open`] callback, it is invoked once as soon as the
    /// subscription is registered in the hub and before the first entry is delivered. It is never
    /// invoked when the watch fails before opening (empty/too many/malformed topics, or draining).
    ///
    /// # Errors
    ///
    /// Returns an error if `topics` is empty, exceeds `max_topics`, contains a malformed topic,
    /// the hub is draining, or `on_entry` returns an error.
    pub async fn watch<F, E>(
        &self,
        cancel: CancellationToken,
        cx: &Context,
        topics: &[String],
        opts: WatchOptions,
        mut on_entry: F,
    ) -> Result<(), String>
    where
        F: FnMut(PushEntry) -> Result<(), E>,
        E: Display,
    {
        if topics.is_empty() {
            return Err("push: watch requires at least one topic".to_owned());
        }
        if topics.len() > self.max_topics {
            return Err(format!(
                "push: watch accepts at most {} topics",
                self.max_topics
            ));
        }
        let mut cleaned = Vec::with_capacity(topics.len());
        for t in topics {
            validate_topic(t).map_err(|e: PushValidationError| e.to_string())?;
            if !cleaned.iter().any(|existing| existing == t) {
                cleaned.push(t.clone());
            }
        }
        if self.is_draining() {
            return Err("push: hub is draining".to_owned());
        }

        let mut rx = self.tx.subscribe();
        if let Some(cb) = opts.on_open {
            cb();
        }

        let client = cx.client().as_str();
        loop {
            tokio::select! {
                () = cancel.cancelled() => return Ok(()),
                () = self.drain.cancelled() => return Ok(()),
                res = rx.recv() => {
                    match res {
                        Ok(entry) => {
                            if cleaned.iter().any(|t| t == &entry.topic) && entry.visible_to(client) {
                                on_entry(entry).map_err(|e| e.to_string())?;
                            }
                        }
                        Err(RecvError::Lagged(_)) => return Ok(()),
                        Err(RecvError::Closed) => return Ok(()),
                    }
                }
            }
        }
    }

    /// Mounts `GET /push/keys`, `POST /push/subscriptions`, and `GET /push/stream` on `router`.
    pub fn mount(self: &Arc<Self>, router: &mut Router) {
        let opts = RouteOptions {
            registrant: "push".to_owned(),
            ..RouteOptions::default()
        };

        let hub = Arc::clone(self);
        router.route(
            Method::GET,
            "/push/keys",
            Arc::new(move |_req| {
                let hub = Arc::clone(&hub);
                Box::pin(async move { Ok(hub.handle_keys()) })
            }),
            opts.clone(),
        );

        let hub = Arc::clone(self);
        router.route(
            Method::POST,
            "/push/subscriptions",
            Arc::new(move |req| {
                let hub = Arc::clone(&hub);
                Box::pin(async move { hub.handle_subscribe(&req) })
            }),
            opts.clone(),
        );

        let hub = Arc::clone(self);
        router.route(
            Method::GET,
            "/push/stream",
            Arc::new(move |req| {
                let hub = Arc::clone(&hub);
                Box::pin(async move { hub.handle_stream(&req).await })
            }),
            opts,
        );
    }

    /// Handles `GET /push/keys`.
    #[must_use]
    pub fn handle_keys(&self) -> Response<Body> {
        let bytes = serde_json::to_vec(&self.granter.jwks_value()).unwrap_or_default();
        let mut resp = Response::new(Body::from(bytes));
        resp.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
        resp.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("public, max-age=300"),
        );
        resp
    }

    /// Handles `POST /push/subscriptions`.
    ///
    /// # Errors
    ///
    /// Returns [`HttpError`] for validation, authentication, or authorization failure.
    pub fn handle_subscribe(&self, req: &Request) -> Result<Response<Body>, HttpError> {
        if self.is_draining() {
            return Err(HttpError::unavailable("push hub is draining", 3));
        }
        let body: SubscribeRequest = serde_json::from_slice(&req.body)
            .map_err(|e| HttpError::validation(format!("invalid subscribe body: {e}")))?;
        if body.topics.is_empty() || body.topics.len() > self.max_topics {
            return Err(HttpError::validation(format!(
                "topics must have 1..={} entries",
                self.max_topics
            )));
        }
        let mut deduped = Vec::with_capacity(body.topics.len());
        for t in &body.topics {
            validate_topic(t).map_err(|e| HttpError::new(400, e.code, e.message))?;
            if !deduped.iter().any(|existing| existing == t) {
                deduped.push(t.clone());
            }
        }
        let creds = req.context().map(|ctx| Credentials {
            context: ctx.clone(),
            proof_key: None,
            expires_at: None,
        });
        let now = self.clock.now();
        let decision = self
            .granter
            .decide(
                &deduped,
                &body.tickets,
                creds.as_ref(),
                body.client.as_deref(),
                now,
            )
            .map_err(|(err, _, _)| err)?;

        let mut token_bytes = [0_u8; 32];
        rand::rng().fill_bytes(&mut token_bytes);
        let token = URL_SAFE_NO_PAD.encode(token_bytes);
        let sub = PendingSubscription {
            client: decision.client,
            topics: decision.granted.clone(),
            expires_at: decision.expires_at,
            token_expires_at: now + SignedDuration::from_secs(SUBSCRIPTION_TOKEN_TTL_SECS),
        };
        if let Ok(mut map) = self.pending.lock() {
            map.insert(token.clone(), sub);
        }
        let out = SubscribeResponse {
            stream_url: format!("/push/stream?token={token}"),
            token,
            granted: decision.granted,
            denied: decision.denied,
            expires_at: decision.expires_at,
        };
        let bytes = serde_json::to_vec(&out).map_err(|_| HttpError::internal())?;
        let mut resp = Response::new(Body::from(bytes));
        *resp.status_mut() = StatusCode::CREATED;
        resp.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
        resp.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        Ok(resp)
    }

    /// Handles `GET /push/stream?token=...`.
    ///
    /// # Errors
    ///
    /// Returns `401 UNAUTHENTICATED` when the stream token is missing, unknown, or expired.
    pub async fn handle_stream(&self, req: &Request) -> Result<Response<Body>, HttpError> {
        if self.is_draining() {
            return Err(HttpError::unavailable("push hub is draining", 3));
        }
        let query_pairs = req.query_pairs();
        let token = query_pairs
            .iter()
            .find(|(k, _)| k == "token")
            .map(|(_, v)| v.clone())
            .ok_or_else(|| HttpError::unauthenticated("missing stream token"))?;

        let now = self.clock.now();
        let sub = self
            .pending
            .lock()
            .ok()
            .and_then(|mut map| map.remove(&token))
            .filter(|s| now < s.token_expires_at)
            .ok_or_else(|| HttpError::unauthenticated("invalid or expired stream token"))?;

        let last_event_id = req
            .headers
            .get("last-event-id")
            .and_then(|v| v.to_str().ok())
            .map(ToOwned::to_owned)
            .or_else(|| {
                query_pairs
                    .iter()
                    .find(|(k, _)| k == "lastEventId")
                    .map(|(_, v)| v.clone())
            });

        let rx = self.tx.subscribe();
        let (_, latest) = self
            .log
            .bounds()
            .await
            .map_err(|_| HttpError::unavailable("push log unavailable", 2))?;
        let replay = replay_for(
            self.log.as_ref(),
            &sub.topics,
            &sub.client,
            last_event_id.as_deref(),
        )
        .await
        .map_err(|_| HttpError::unavailable("push log unavailable", 2))?;

        let mut initial_chunks: Vec<Bytes> = Vec::new();
        initial_chunks.push(Bytes::from_static(STREAM_START_BYTES));
        initial_chunks.push(Bytes::from(format_subscribed_event(&sub.topics, latest)));
        let mut last_sent = latest;
        match replay {
            ReplayOutcome::Events(events) => {
                for ev in events {
                    last_sent = last_sent.max(ev.id);
                    initial_chunks.push(Bytes::from(format_push_event(
                        ev.id,
                        &ev.event_type,
                        &ev.topic,
                        &ev.data,
                    )));
                }
            }
            ReplayOutcome::Reset { reason, latest: l } => {
                last_sent = last_sent.max(l);
                initial_chunks.push(Bytes::from(format_reset_event(reason, l)));
            }
        }

        let topics = sub.topics;
        let client = sub.client;
        let expires_at = sub.expires_at;
        let clock = Arc::clone(&self.clock);
        let hb_dur = self.heartbeat;
        let drain = self.drain.clone();

        let stream = async_stream_body(
            initial_chunks,
            rx,
            topics,
            client,
            last_sent,
            expires_at,
            clock,
            hb_dur,
            drain,
        );

        let mut resp = Response::new(Body::from_stream(stream));
        resp.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/event-stream"),
        );
        resp.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("no-cache, no-store"),
        );
        resp.headers_mut()
            .insert("x-accel-buffering", HeaderValue::from_static("no"));
        Ok(resp)
    }
}

#[expect(clippy::too_many_arguments, reason = "internal SSE stream state")]
fn async_stream_body(
    initial: Vec<Bytes>,
    rx: broadcast::Receiver<PushEntry>,
    topics: Vec<String>,
    client: String,
    mut last_sent: u64,
    expires_at: Timestamp,
    clock: Arc<dyn Clock>,
    hb_dur: Duration,
    drain: CancellationToken,
) -> impl Stream<Item = Result<Bytes, IoError>> + Send + 'static {
    let (tx, rx_out) = mpsc::channel::<Result<Bytes, IoError>>(64);
    tokio::spawn(async move {
        for chunk in initial {
            if tx.send(Ok(chunk)).await.is_err() {
                return;
            }
        }
        let mut live = BroadcastStream::new(rx);
        let mut hb = interval(hb_dur);
        let _ = hb.tick().await;
        loop {
            if clock.now() >= expires_at {
                drop(tx.send(Ok(Bytes::from(format_auth_expired_event()))).await);
                return;
            }
            tokio::select! {
                () = drain.cancelled() => return,
                maybe = live.next() => {
                    match maybe {
                        Some(Ok(ev)) => {
                            if ev.id > last_sent
                                && topics.iter().any(|t| t == &ev.topic)
                                && ev.visible_to(&client)
                            {
                                last_sent = ev.id;
                                let frame = format_push_event(ev.id, &ev.event_type, &ev.topic, &ev.data);
                                if tx.send(Ok(Bytes::from(frame))).await.is_err() {
                                    return;
                                }
                            }
                        }
                        Some(Err(_)) => {
                            // Lagged receiver: close so client reconnects with Last-Event-ID.
                            return;
                        }
                        None => return,
                    }
                }
                _ = hb.tick() => {
                    if tx.send(Ok(Bytes::from_static(HEARTBEAT_BYTES))).await.is_err() {
                        return;
                    }
                }
            }
        }
    });
    ReceiverStream::new(rx_out)
}
