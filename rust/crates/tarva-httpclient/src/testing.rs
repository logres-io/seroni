//! In-memory outbound HTTP fake for testing services built on [`HttpClient`] without binding TCP
//! sockets or touching the live network.
//!
//! Stray requests are refused by default: any request that does not match a registered stub fails
//! with [`ClientErrorKind::Connect`] so tests never silently hit external hosts.

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use http::header::{CONTENT_TYPE, HeaderValue};
use http::{HeaderMap, Method};
use serde::Serialize;
use url::Url;

use crate::client::{HttpClient, HttpClientConfig, HttpResponse, Transport, TransportRequest};
use crate::error::{ClientError, ClientErrorKind};
use crate::retry::RetryPolicy;

/// One outbound HTTP attempt recorded by [`FakeHttp`].
#[derive(Debug, Clone)]
pub struct RecordedRequest {
    /// HTTP method.
    pub method: Method,
    /// Full resolved URL.
    pub url: Url,
    /// Raw URL path.
    pub path: String,
    /// Request headers.
    pub headers: HeaderMap,
    /// Request body bytes (empty when absent).
    pub body: Bytes,
}

impl RecordedRequest {
    /// Returns the UTF-8 header value for `name`, if present.
    #[must_use]
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).and_then(|v| v.to_str().ok())
    }
}

/// Simulated response or transport failure returned by a stub.
#[derive(Debug, Clone)]
pub enum FakeResponse {
    /// An HTTP response with status, headers, and body.
    Response(HttpResponse),
    /// A simulated transport failure (e.g. connection refused, timeout).
    Failure(ClientErrorKind, String),
}

impl FakeResponse {
    /// Empty HTTP response with `status`.
    #[must_use]
    pub fn status(status: u16) -> Self {
        Self::Response(HttpResponse {
            status,
            headers: HeaderMap::new(),
            body: Bytes::new(),
        })
    }

    /// Plain-text HTTP response.
    #[must_use]
    pub fn text(status: u16, body: impl Into<String>) -> Self {
        let mut headers = HeaderMap::new();
        headers.insert(
            CONTENT_TYPE,
            HeaderValue::from_static("text/plain; charset=utf-8"),
        );
        Self::Response(HttpResponse {
            status,
            headers,
            body: Bytes::from(body.into()),
        })
    }

    /// JSON HTTP response serialized from `value`.
    ///
    /// # Errors
    ///
    /// Fails if `value` cannot be serialized as JSON.
    pub fn json<T: Serialize>(status: u16, value: &T) -> Result<Self, serde_json::Error> {
        let bytes = serde_json::to_vec(value)?;
        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        Ok(Self::Response(HttpResponse {
            status,
            headers,
            body: Bytes::from(bytes),
        }))
    }

    /// Simulates a failed TCP connection (triggers retries and circuit breaker counting).
    #[must_use]
    pub fn failed_connection() -> Self {
        Self::Failure(
            ClientErrorKind::Connect,
            "simulated connection failure".to_owned(),
        )
    }
}

type StubHandler = Arc<dyn Fn(&RecordedRequest) -> FakeResponse + Send + Sync>;

struct Stub {
    method: Option<Method>,
    pattern: String,
    handler: StubHandler,
}

struct State {
    stubs: Vec<Stub>,
    recorded: Vec<RecordedRequest>,
    allow_unmatched: Option<u16>,
}

/// In-memory outbound HTTP fake implementing [`Transport`].
///
/// Cloneable handle sharing recorded requests and stubs; refuses stray requests by default.
#[derive(Clone)]
pub struct FakeHttp {
    state: Arc<Mutex<State>>,
}

impl Default for FakeHttp {
    fn default() -> Self {
        Self::new()
    }
}

impl FakeHttp {
    /// Creates a fake that refuses any unmatched outbound request by default.
    #[must_use]
    pub fn new() -> Self {
        Self {
            state: Arc::new(Mutex::new(State {
                stubs: Vec::new(),
                recorded: Vec::new(),
                allow_unmatched: None,
            })),
        }
    }

    /// Allows unmatched requests to succeed with `status` instead of failing.
    #[must_use]
    pub fn allow_unmatched(self, status: u16) -> Self {
        if let Ok(mut guard) = self.state.lock() {
            guard.allow_unmatched = Some(status);
        }
        self
    }

    /// Refuses unmatched outbound requests (the default).
    #[must_use]
    pub fn prevent_stray_requests(self) -> Self {
        if let Ok(mut guard) = self.state.lock() {
            guard.allow_unmatched = None;
        }
        self
    }

    /// Registers a dynamic stub for `method` (`None` matches any method) and URL/path `pattern`
    /// (supports `*` wildcards). Matched in registration order.
    #[must_use]
    pub fn on(
        self,
        method: Option<Method>,
        pattern: impl Into<String>,
        handler: impl Fn(&RecordedRequest) -> FakeResponse + Send + Sync + 'static,
    ) -> Self {
        if let Ok(mut guard) = self.state.lock() {
            guard.stubs.push(Stub {
                method,
                pattern: pattern.into(),
                handler: Arc::new(handler),
            });
        }
        self
    }

    /// Stubs matching requests with an empty response of `status`.
    #[must_use]
    pub fn on_status(
        self,
        method: Option<Method>,
        pattern: impl Into<String>,
        status: u16,
    ) -> Self {
        self.on(method, pattern, move |_| FakeResponse::status(status))
    }

    /// Stubs matching requests with a JSON response.
    ///
    /// # Errors
    ///
    /// Fails if `value` cannot be serialized as JSON.
    pub fn on_json<T: Serialize>(
        self,
        method: Option<Method>,
        pattern: impl Into<String>,
        status: u16,
        value: &T,
    ) -> Result<Self, serde_json::Error> {
        let resp = FakeResponse::json(status, value)?;
        Ok(self.on(method, pattern, move |_| resp.clone()))
    }

    /// Serves `responses` in order on successive matching requests (useful for retry and
    /// circuit-breaker tests). Fails once exhausted.
    #[must_use]
    pub fn on_sequence(
        self,
        method: Option<Method>,
        pattern: impl Into<String>,
        responses: Vec<FakeResponse>,
    ) -> Self {
        let cursor = Arc::new(AtomicUsize::new(0));
        self.on(method, pattern, move |_| {
            let idx = cursor.fetch_add(1, Ordering::Relaxed);
            responses.get(idx).cloned().unwrap_or_else(|| {
                FakeResponse::Failure(
                    ClientErrorKind::Connect,
                    "fake response sequence exhausted".to_owned(),
                )
            })
        })
    }

    /// Builds an [`HttpClient`] wired to this fake with zero-backoff retries for fast tests.
    ///
    /// # Errors
    ///
    /// Fails if `base_url` is invalid.
    pub fn client(&self, name: impl Into<String>, base_url: &str) -> Result<HttpClient, String> {
        let url = Url::parse(base_url).map_err(|e| format!("invalid base_url: {e}"))?;
        let mut cfg = HttpClientConfig::new(name, url);
        cfg.retry = RetryPolicy {
            base_delay: Duration::ZERO,
            max_delay: Duration::ZERO,
            ..RetryPolicy::default()
        };
        self.client_with(cfg)
    }

    /// Builds an [`HttpClient`] from `config`, attaching this fake as its transport.
    ///
    /// # Errors
    ///
    /// Fails if `config` is invalid.
    pub fn client_with(&self, mut config: HttpClientConfig) -> Result<HttpClient, String> {
        config.transport = Some(Arc::new(self.clone()));
        HttpClient::new(config)
    }

    /// Returns a snapshot of every outbound attempt observed so far.
    #[must_use]
    pub fn recorded(&self) -> Vec<RecordedRequest> {
        self.state
            .lock()
            .map(|g| g.recorded.clone())
            .unwrap_or_default()
    }

    /// Panics unless at least one recorded request satisfies `pred`.
    ///
    /// # Panics
    ///
    /// When no recorded request matches `pred`.
    #[track_caller]
    #[allow(clippy::panic)]
    pub fn assert_sent(&self, pred: impl Fn(&RecordedRequest) -> bool) {
        let all = self.recorded();
        if !all.iter().any(pred) {
            panic!(
                "FakeHttp: no recorded request matched predicate (recorded {})",
                all.len()
            );
        }
    }

    /// Panics if any recorded request satisfies `pred`.
    ///
    /// # Panics
    ///
    /// When a recorded request matches `pred`.
    #[track_caller]
    #[allow(clippy::panic)]
    pub fn assert_not_sent(&self, pred: impl Fn(&RecordedRequest) -> bool) {
        for r in self.recorded() {
            if pred(&r) {
                panic!(
                    "FakeHttp: unexpected request matched predicate: {} {}",
                    r.method, r.url
                );
            }
        }
    }

    /// Panics unless exactly `expected` requests were recorded.
    ///
    /// # Panics
    ///
    /// When the recorded count differs from `expected`.
    #[track_caller]
    #[allow(clippy::panic)]
    pub fn assert_sent_count(&self, expected: usize) {
        let actual = self.recorded().len();
        if actual != expected {
            panic!("FakeHttp: expected {expected} recorded requests, got {actual}");
        }
    }

    /// Panics if any outbound request was recorded.
    ///
    /// # Panics
    ///
    /// When at least one request was recorded.
    #[track_caller]
    pub fn assert_nothing_sent(&self) {
        self.assert_sent_count(0);
    }
}

impl Transport for FakeHttp {
    fn send(
        &self,
        req: TransportRequest,
    ) -> Pin<Box<dyn Future<Output = Result<HttpResponse, ClientError>> + Send + '_>> {
        Box::pin(async move {
            let rec = RecordedRequest {
                method: req.method,
                path: req.url.path().to_owned(),
                url: req.url,
                headers: req.headers,
                body: req.body.unwrap_or_default(),
            };

            let (matched, fallback) = {
                let mut guard = self.state.lock().map_err(|_| {
                    ClientError::new(ClientErrorKind::Io, "fake-http", "fake lock poisoned")
                })?;
                guard.recorded.push(rec.clone());
                let m = guard
                    .stubs
                    .iter()
                    .find(|s| {
                        s.method.as_ref().is_none_or(|m| *m == rec.method)
                            && match_pattern(&s.pattern, &rec.url)
                    })
                    .map(|s| Arc::clone(&s.handler));
                (m, guard.allow_unmatched)
            };

            let resp = if let Some(handler) = matched {
                handler(&rec)
            } else if let Some(status) = fallback {
                FakeResponse::status(status)
            } else {
                return Err(ClientError::new(
                    ClientErrorKind::Connect,
                    "fake-http",
                    format!(
                        "unexpected outbound HTTP request {} {}",
                        rec.method, rec.url
                    ),
                ));
            };

            match resp {
                FakeResponse::Response(r) => Ok(r),
                FakeResponse::Failure(kind, msg) => Err(ClientError::new(kind, "fake-http", msg)),
            }
        })
    }
}

fn match_pattern(pattern: &str, url: &Url) -> bool {
    if pattern == "*" {
        return true;
    }
    if pattern.starts_with('/') {
        return wildcard_match(pattern, url.path());
    }
    let host_path = match (url.host_str(), url.port()) {
        (Some(host), Some(port)) => format!("{host}:{port}{}", url.path()),
        (Some(host), None) => format!("{host}{}", url.path()),
        _ => url.path().to_owned(),
    };
    wildcard_match(pattern, url.as_str()) || wildcard_match(pattern, &host_path)
}

fn wildcard_match(pattern: &str, text: &str) -> bool {
    let parts: Vec<&str> = pattern.split('*').collect();
    if parts.len() == 1 {
        return text == pattern;
    }
    let Some(first) = parts.first() else {
        return false;
    };
    let Some(mut rest) = text.strip_prefix(first) else {
        return false;
    };
    for part in &parts[1..parts.len() - 1] {
        let Some(pos) = rest.find(part) else {
            return false;
        };
        rest = &rest[pos + part.len()..];
    }
    parts.last().is_some_and(|tail| rest.ends_with(tail))
}
