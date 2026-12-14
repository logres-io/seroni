//! Outbound HTTP client with path/header safety, streaming size cap, retries, auth, and circuit breaker.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use bytes::{Bytes, BytesMut};
use http::header::{CONTENT_TYPE, HeaderName, HeaderValue};
use http::{HeaderMap, Method};
use reqwest::redirect::Policy as RedirectPolicy;
use serde::Serialize;
use serde::de::DeserializeOwned;
use tokio::time;
use url::Url;

use crate::auth::AuthStrategy;
use crate::breaker::{AcquireOutcome, CircuitBreaker, CircuitBreakerPolicy, CircuitObserver};
use crate::error::{ClientError, ClientErrorKind};
use crate::retry::{RetryPolicy, parse_retry_after};

/// Default maximum response size (`10 MiB`).
pub const DEFAULT_MAX_RESPONSE_BYTES: usize = 10 * 1024 * 1024;
/// Default connect timeout (`5s`).
pub const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// Default request timeout (`30s`).
pub const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// Resolved outbound HTTP attempt passed to a custom [`Transport`] (e.g. [`crate::testing::FakeHttp`]).
#[derive(Debug, Clone)]
pub struct TransportRequest {
    /// HTTP method.
    pub method: Method,
    /// Fully resolved URL (including query parameters).
    pub url: Url,
    /// Outgoing headers (including auth headers).
    pub headers: HeaderMap,
    /// Optional request body bytes.
    pub body: Option<Bytes>,
}

/// Pluggable async transport seam for [`HttpClient`] (used by [`crate::testing::FakeHttp`]).
pub trait Transport: Send + Sync {
    /// Executes one outbound HTTP attempt.
    fn send(
        &self,
        req: TransportRequest,
    ) -> Pin<Box<dyn Future<Output = Result<HttpResponse, ClientError>> + Send + '_>>;
}

/// Configuration for building an [`HttpClient`].
#[derive(Clone)]
pub struct HttpClientConfig {
    /// Logical service name (for logs, metrics, health checks, and errors).
    pub name: String,
    /// Base URL (`https://api.example.com` or `http://localhost:8080/v1`).
    pub base_url: Url,
    /// Connect timeout.
    pub connect_timeout: Duration,
    /// Per-attempt request timeout.
    pub request_timeout: Duration,
    /// Maximum response body size in bytes (enforced while streaming).
    pub max_response_bytes: usize,
    /// Authentication strategy.
    pub auth: AuthStrategy,
    /// Retry policy.
    pub retry: RetryPolicy,
    /// Circuit breaker policy (default disabled for standalone client; enabled in framework module).
    pub circuit_breaker: CircuitBreakerPolicy,
    /// Optional circuit breaker observer.
    pub observer: Option<Arc<dyn CircuitObserver>>,
    /// Optional custom transport (tests, such as [`crate::testing::FakeHttp`]).
    pub transport: Option<Arc<dyn Transport>>,
}

impl HttpClientConfig {
    /// Creates a config with sensible defaults for `name` and `base_url`.
    pub fn new(name: impl Into<String>, base_url: Url) -> Self {
        Self {
            name: name.into(),
            base_url,
            connect_timeout: DEFAULT_CONNECT_TIMEOUT,
            request_timeout: DEFAULT_REQUEST_TIMEOUT,
            max_response_bytes: DEFAULT_MAX_RESPONSE_BYTES,
            auth: AuthStrategy::None,
            retry: RetryPolicy::default(),
            circuit_breaker: CircuitBreakerPolicy::disabled(),
            observer: None,
            transport: None,
        }
    }
}

/// Outbound HTTP response with status, headers, and buffered body (capped at `max_response_bytes`).
#[derive(Debug, Clone)]
pub struct HttpResponse {
    /// HTTP status code.
    pub status: u16,
    /// Response headers.
    pub headers: HeaderMap,
    /// Response body bytes.
    pub body: Bytes,
}

impl HttpResponse {
    /// Reports whether status is `2xx`.
    pub const fn is_success(&self) -> bool {
        self.status >= 200 && self.status < 300
    }

    /// Parses the response body as JSON.
    pub fn json<T: DeserializeOwned>(&self, service: &str) -> Result<T, ClientError> {
        serde_json::from_slice(&self.body).map_err(|_| {
            ClientError::new(
                ClientErrorKind::Decode,
                service,
                "failed to decode JSON response body",
            )
            .with_status(self.status)
        })
    }
}

/// Outbound HTTP request parameters.
#[derive(Debug, Clone)]
pub struct OutboundRequest {
    /// HTTP method.
    pub method: Method,
    /// Relative path (must start with `/`, never contain `..` or control chars).
    pub path: String,
    /// Query parameter pairs.
    pub query: Vec<(String, String)>,
    /// Additional request headers.
    pub headers: HeaderMap,
    /// Optional request body bytes.
    pub body: Option<Bytes>,
}

impl OutboundRequest {
    /// Creates a request with `method` and relative `path`.
    pub fn new(method: Method, path: impl Into<String>) -> Self {
        Self {
            method,
            path: path.into(),
            query: Vec::new(),
            headers: HeaderMap::new(),
            body: None,
        }
    }

    /// Appends a query parameter.
    pub fn query(mut self, k: impl Into<String>, v: impl Into<String>) -> Self {
        self.query.push((k.into(), v.into()));
        self
    }

    /// Sets a JSON request body.
    pub fn json_body<T: Serialize>(mut self, value: &T) -> Result<Self, ClientError> {
        let bytes = serde_json::to_vec(value).map_err(|_| {
            ClientError::new(
                ClientErrorKind::Decode,
                "request",
                "failed to serialize JSON request body",
            )
        })?;
        self.headers
            .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        self.body = Some(Bytes::from(bytes));
        Ok(self)
    }
}

/// Validates a path parameter value so interpolated segments can never traverse paths (`..`, `/`,
/// `\`, NUL).
pub fn check_path_segment(segment: &str) -> Result<(), String> {
    if segment.is_empty()
        || segment == "."
        || segment == ".."
        || segment
            .bytes()
            .any(|b| b == b'/' || b == b'\\' || b < 0x20 || b == 0x7f)
    {
        return Err("invalid path segment".to_owned());
    }
    Ok(())
}

/// Validates a header value against CRLF / control-character injection.
pub fn check_header_value(value: &str) -> Result<HeaderValue, String> {
    if value.bytes().any(|b| b == b'\r' || b == b'\n' || b == 0) {
        return Err("header value contains forbidden control characters".to_owned());
    }
    HeaderValue::from_str(value).map_err(|_| "invalid header value".to_owned())
}

/// Configured outbound HTTP client for one named upstream service.
#[derive(Clone)]
pub struct HttpClient {
    name: String,
    base_url: Url,
    client: reqwest::Client,
    max_response_bytes: usize,
    auth: AuthStrategy,
    retry: RetryPolicy,
    breaker: CircuitBreaker,
    transport: Option<Arc<dyn Transport>>,
}

impl HttpClient {
    /// Builds an [`HttpClient`] using `rustls` TLS and no automatic redirects.
    pub fn new(config: HttpClientConfig) -> Result<Self, String> {
        if config.base_url.scheme() != "http" && config.base_url.scheme() != "https" {
            return Err(format!(
                "http client '{}' base_url must use http or https",
                config.name
            ));
        }
        let breaker =
            CircuitBreaker::new(config.name.clone(), config.circuit_breaker, config.observer)?;
        let client = reqwest::Client::builder()
            .connect_timeout(config.connect_timeout)
            .timeout(config.request_timeout)
            .redirect(RedirectPolicy::none())
            .build()
            .map_err(|e| format!("building reqwest client '{}': {e}", config.name))?;
        Ok(Self {
            name: config.name,
            base_url: config.base_url,
            client,
            max_response_bytes: config.max_response_bytes,
            auth: config.auth,
            retry: config.retry,
            breaker,
            transport: config.transport,
        })
    }

    /// Returns the service name.
    pub fn name(&self) -> &str {
        &self.name
    }

    /// Returns the base URL.
    pub const fn base_url(&self) -> &Url {
        &self.base_url
    }

    /// Returns a handle to this client's circuit breaker.
    pub const fn circuit_breaker(&self) -> &CircuitBreaker {
        &self.breaker
    }

    /// Executes an [`OutboundRequest`] with circuit breaker, auth (including single 401 refresh),
    /// retries, and streaming response size cap.
    pub async fn send(&self, req: OutboundRequest) -> Result<HttpResponse, ClientError> {
        let url = self.resolve_url(&req.path, &req.query)?;
        let has_idem = req.headers.contains_key("idempotency-key");
        let can_retry = RetryPolicy::method_is_retryable(&req.method, has_idem);
        let max_attempts = if can_retry {
            self.retry.max_attempts.max(1)
        } else {
            1
        };

        let mut refreshed_auth = false;
        let mut attempt = 0_usize;

        loop {
            attempt += 1;
            let permit = match self.breaker.acquire() {
                AcquireOutcome::Normal(p) | AcquireOutcome::Probe(p) => p,
                AcquireOutcome::Refused { retry_after } => {
                    let mut err = ClientError::new(
                        ClientErrorKind::CircuitOpen,
                        &self.name,
                        "circuit breaker is open",
                    );
                    if let Some(ra) = retry_after {
                        err = err.with_retry_after(ra);
                    }
                    return Err(err);
                }
            };

            let auth_hdr = self
                .auth
                .header_for_request(&self.name, refreshed_auth)
                .await?;
            if let Some(transport) = &self.transport {
                let mut headers = req.headers.clone();
                if let Some((k, v)) = auth_hdr {
                    headers.insert(k, v);
                }
                let treq = TransportRequest {
                    method: req.method.clone(),
                    url: url.clone(),
                    headers,
                    body: req.body.clone(),
                };
                match transport.send(treq).await {
                    Ok(resp) => {
                        let status = resp.status;
                        if status == 401 && !refreshed_auth && self.auth.supports_refresh() {
                            refreshed_auth = true;
                            let outcome = self.breaker.policy().classify(Some(status), None);
                            self.breaker.record(permit, outcome);
                            attempt = attempt.saturating_sub(1);
                            continue;
                        }
                        if resp.body.len() > self.max_response_bytes {
                            let err = ClientError::new(
                                ClientErrorKind::ResponseTooLarge,
                                &self.name,
                                "response body exceeded max_response_bytes",
                            )
                            .with_status(status);
                            let outcome = self.breaker.policy().classify(None, Some(err.kind()));
                            self.breaker.record(permit, outcome);
                            return Err(err);
                        }
                        let outcome = self.breaker.policy().classify(Some(status), None);
                        self.breaker.record(permit, outcome);
                        if attempt < max_attempts && self.retry.retry_statuses.contains(&status) {
                            let delay = self
                                .retry
                                .delay_for(attempt, parse_retry_after(&resp.headers));
                            time::sleep(delay).await;
                            continue;
                        }
                        return Ok(resp);
                    }
                    Err(err) => {
                        let kind = err.kind();
                        let outcome = self.breaker.policy().classify(None, Some(kind));
                        self.breaker.record(permit, outcome);
                        if attempt < max_attempts
                            && matches!(
                                kind,
                                ClientErrorKind::Connect
                                    | ClientErrorKind::Timeout
                                    | ClientErrorKind::Io
                            )
                        {
                            let delay = self.retry.delay_for(attempt, None);
                            time::sleep(delay).await;
                            continue;
                        }
                        return Err(err);
                    }
                }
            }

            let mut builder = self.client.request(req.method.clone(), url.clone());
            for (k, v) in &req.headers {
                builder = builder.header(k, v);
            }
            if let Some((k, v)) = auth_hdr {
                builder = builder.header(k, v);
            }
            if let Some(body) = &req.body {
                builder = builder.body(body.clone());
            }

            match builder.send().await {
                Ok(resp) => {
                    let status = resp.status().as_u16();
                    let headers = resp.headers().clone();

                    // Single 401 token refresh for OAuth2 ClientCredentials.
                    if status == 401 && !refreshed_auth && self.auth.supports_refresh() {
                        refreshed_auth = true;
                        let outcome = self.breaker.policy().classify(Some(status), None);
                        self.breaker.record(permit, outcome);
                        attempt = attempt.saturating_sub(1);
                        continue;
                    }

                    match self.read_capped_body(resp, status).await {
                        Ok(body) => {
                            let outcome = self.breaker.policy().classify(Some(status), None);
                            self.breaker.record(permit, outcome);
                            if attempt < max_attempts && self.retry.retry_statuses.contains(&status)
                            {
                                let delay =
                                    self.retry.delay_for(attempt, parse_retry_after(&headers));
                                time::sleep(delay).await;
                                continue;
                            }
                            return Ok(HttpResponse {
                                status,
                                headers,
                                body,
                            });
                        }
                        Err(err) => {
                            let outcome = self.breaker.policy().classify(None, Some(err.kind()));
                            self.breaker.record(permit, outcome);
                            return Err(err);
                        }
                    }
                }
                Err(err) => {
                    let kind = classify_reqwest_error(&err);
                    let outcome = self.breaker.policy().classify(None, Some(kind));
                    self.breaker.record(permit, outcome);
                    let client_err =
                        ClientError::new(kind, &self.name, "outbound HTTP request failed");
                    if attempt < max_attempts
                        && matches!(
                            kind,
                            ClientErrorKind::Connect
                                | ClientErrorKind::Timeout
                                | ClientErrorKind::Io
                        )
                    {
                        let delay = self.retry.delay_for(attempt, None);
                        time::sleep(delay).await;
                        continue;
                    }
                    return Err(client_err);
                }
            }
        }
    }

    /// Convenience `GET` returning [`HttpResponse`].
    pub async fn get(&self, path: &str) -> Result<HttpResponse, ClientError> {
        self.send(OutboundRequest::new(Method::GET, path)).await
    }

    /// Convenience `POST` with JSON body.
    pub async fn post_json<T: Serialize>(
        &self,
        path: &str,
        body: &T,
    ) -> Result<HttpResponse, ClientError> {
        let req = OutboundRequest::new(Method::POST, path).json_body(body)?;
        self.send(req).await
    }

    /// Convenience `PUT` with JSON body.
    pub async fn put_json<T: Serialize>(
        &self,
        path: &str,
        body: &T,
    ) -> Result<HttpResponse, ClientError> {
        let req = OutboundRequest::new(Method::PUT, path).json_body(body)?;
        self.send(req).await
    }

    /// Convenience `DELETE`.
    pub async fn delete(&self, path: &str) -> Result<HttpResponse, ClientError> {
        self.send(OutboundRequest::new(Method::DELETE, path)).await
    }

    async fn read_capped_body(
        &self,
        mut resp: reqwest::Response,
        status: u16,
    ) -> Result<Bytes, ClientError> {
        if let Some(cl) = resp.content_length()
            && cl as usize > self.max_response_bytes
        {
            return Err(ClientError::new(
                ClientErrorKind::ResponseTooLarge,
                &self.name,
                "response body exceeded max_response_bytes",
            )
            .with_status(status));
        }
        let mut buf = BytesMut::new();
        while let Some(chunk) = resp.chunk().await.map_err(|e| {
            ClientError::new(
                classify_reqwest_error(&e),
                &self.name,
                "failed while reading response body",
            )
        })? {
            if buf.len().saturating_add(chunk.len()) > self.max_response_bytes {
                return Err(ClientError::new(
                    ClientErrorKind::ResponseTooLarge,
                    &self.name,
                    "response body exceeded max_response_bytes",
                )
                .with_status(status));
            }
            buf.extend_from_slice(&chunk);
        }
        Ok(buf.freeze())
    }

    fn resolve_url(&self, path: &str, query: &[(String, String)]) -> Result<Url, ClientError> {
        if !path.starts_with('/') || path.contains("..") || path.contains('\0') {
            return Err(ClientError::new(
                ClientErrorKind::Io,
                &self.name,
                "invalid relative request path",
            ));
        }
        let mut base = self.base_url.clone();
        let base_path = base.path().trim_end_matches('/');
        let full_path = format!("{base_path}{path}");
        base.set_path(&full_path);
        if !query.is_empty() {
            let mut pairs = base.query_pairs_mut();
            for (k, v) in query {
                pairs.append_pair(k, v);
            }
        }
        Ok(base)
    }
}

fn classify_reqwest_error(err: &reqwest::Error) -> ClientErrorKind {
    if err.is_timeout() {
        ClientErrorKind::Timeout
    } else if err.is_connect() {
        ClientErrorKind::Connect
    } else {
        ClientErrorKind::Io
    }
}

/// Helper to build a validated `HeaderName`.
pub fn header_name(name: &str) -> Result<HeaderName, String> {
    HeaderName::from_bytes(name.as_bytes()).map_err(|_| format!("invalid header name: {name:?}"))
}
