//! HTTP error types and the platform JSON error envelope.

use std::collections::BTreeMap;
use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::time::Duration;

use axum::body::Body;
use http::header::{CONNECTION, CONTENT_LENGTH, CONTENT_TYPE, RETRY_AFTER};
use http::{HeaderValue, Response, StatusCode};
use serde_json::{Map, Value};

use seroni_core::{ServiceError, Unavailability};

/// Caller-safe HTTP error carrying status, code, message, and ordered detail entries.
#[derive(Debug, Clone)]
pub struct HttpError(Box<HttpErrorInner>);

#[derive(Debug, Clone)]
struct HttpErrorInner {
    status: u16,
    code: String,
    message: String,
    details: Vec<(String, String)>,
    headers: Vec<(String, String)>,
    details_map: BTreeMap<String, String>,
    /// The framework has logged this failure already ([`ServiceError::reported`]).
    reported: bool,
}

impl HttpError {
    /// Creates an HTTP error with status (`400..=599`), stable code, and caller-safe message.
    pub fn new(status: u16, code: impl Into<String>, message: impl Into<String>) -> Self {
        Self(Box::new(HttpErrorInner {
            status,
            code: code.into(),
            message: message.into(),
            details: Vec::new(),
            headers: Vec::new(),
            details_map: BTreeMap::new(),
            reported: false,
        }))
    }

    /// Attaches ordered key-value detail pairs (such as field validation paths).
    pub fn with_details(mut self, details: Vec<(String, String)>) -> Self {
        self.0.details_map = details.iter().cloned().collect();
        self.0.details = details;
        self
    }

    /// Attaches an extra response header (for example `Retry-After` or `Allow`).
    pub fn with_header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.0.headers.push((name.into(), value.into()));
        self
    }

    /// `400 VALIDATION`.
    pub fn validation(message: impl Into<String>) -> Self {
        Self::new(400, "VALIDATION", message)
    }

    /// `401 UNAUTHENTICATED`.
    pub fn unauthenticated(message: impl Into<String>) -> Self {
        Self::new(401, "UNAUTHENTICATED", message)
    }

    /// `403` with caller-supplied code and message.
    pub fn forbidden(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self::new(403, code, message)
    }

    /// `404 NOT_FOUND`.
    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(404, "NOT_FOUND", message)
    }

    /// `405 METHOD_NOT_ALLOWED`.
    pub fn method_not_allowed(allow: &str) -> Self {
        Self::new(
            405,
            "METHOD_NOT_ALLOWED",
            "method not allowed for this path",
        )
        .with_header("Allow", allow)
    }

    /// `409` conflict.
    pub fn conflict(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self::new(409, code, message)
    }

    /// `413 PAYLOAD_TOO_LARGE`.
    pub fn payload_too_large(message: impl Into<String>) -> Self {
        Self::new(413, "PAYLOAD_TOO_LARGE", message)
    }

    /// `415 UNSUPPORTED_MEDIA_TYPE`.
    pub fn unsupported_media_type(message: impl Into<String>) -> Self {
        Self::new(415, "UNSUPPORTED_MEDIA_TYPE", message)
    }

    /// `429 RATE_LIMITED`.
    pub fn rate_limited(retry_after_secs: u64) -> Self {
        Self::new(429, "RATE_LIMITED", "too many requests")
            .with_header("Retry-After", retry_after_secs.max(1).to_string())
    }

    /// `503 UNAVAILABLE` with `Retry-After`.
    pub fn unavailable(message: impl Into<String>, retry_after_secs: u64) -> Self {
        Self::new(503, "UNAVAILABLE", message)
            .with_header("Retry-After", retry_after_secs.max(1).to_string())
    }

    /// `500 INTERNAL`.
    pub fn internal() -> Self {
        Self::new(500, "INTERNAL", "internal error")
    }

    /// Returns the HTTP status code.
    pub const fn status_code(&self) -> u16 {
        self.0.status
    }

    /// Returns the ordered detail pairs.
    pub fn ordered_details(&self) -> &[(String, String)] {
        &self.0.details
    }

    /// Returns any extra response headers.
    pub fn extra_headers(&self) -> &[(String, String)] {
        &self.0.headers
    }

    /// Builds an `HttpError` from any [`ServiceError`].
    pub fn from_service_error(err: &dyn ServiceError) -> Self {
        let details: Vec<(String, String)> = err
            .details()
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        let mut e = Self::new(err.http_status(), err.code(), err.message()).with_details(details);
        e.0.reported = err.reported();
        e
    }

    /// Converts this error into an HTTP response carrying the platform JSON error envelope.
    pub fn into_response(self) -> Response<Body> {
        let inner = *self.0;
        let body = error_envelope_bytes(&inner.code, &inner.message, &inner.details);
        let status =
            StatusCode::from_u16(inner.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let mut builder = Response::builder()
            .status(status)
            .header(CONTENT_TYPE, "application/json")
            .header(CONTENT_LENGTH, body.len().to_string());
        if inner.status == 413 {
            builder = builder.header(CONNECTION, "close");
        }
        for (name, val) in &inner.headers {
            if let Ok(hv) = HeaderValue::from_str(val) {
                builder = builder.header(name.as_str(), hv);
            }
        }
        builder.body(Body::from(body)).unwrap_or_else(|_| {
            Response::new(Body::from(
                r#"{"error":"INTERNAL","message":"internal error"}"#,
            ))
        })
    }
}

impl Display for HttpError {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        write!(f, "{} {}: {}", self.0.status, self.0.code, self.0.message)
    }
}

impl Error for HttpError {}

impl ServiceError for HttpError {
    fn http_status(&self) -> u16 {
        self.0.status
    }

    fn code(&self) -> &str {
        &self.0.code
    }

    fn message(&self) -> &str {
        &self.0.message
    }

    fn details(&self) -> &BTreeMap<String, String> {
        &self.0.details_map
    }

    fn reported(&self) -> bool {
        self.0.reported
    }

    fn mark_reported(&mut self) {
        self.0.reported = true;
    }
}

/// Converts any boxed error into an HTTP response:
/// 1. [`HttpError`] directly (keeping extra headers and ordered details)
/// 2. [`ServiceError`] (notably `seroni-usecase` and `seroni-measure` errors)
/// 3. [`UnavailableError`] or [`Unavailability`] detector -> `503 UNAVAILABLE` + `Retry-After`
/// 4. Everything else -> `500 INTERNAL` `"internal error"` (never leaks cause text).
pub fn error_to_response(
    err: &(dyn Error + Send + Sync + 'static),
    unavailability: Option<&Unavailability>,
) -> Response<Body> {
    if let Some(http_err) = err.downcast_ref::<HttpError>() {
        return http_err.clone().into_response();
    }
    if let Some(m_err) = err.downcast_ref::<seroni_measure::MeasureError>() {
        return HttpError::from_service_error(m_err).into_response();
    }
    if let Some(detector) = unavailability
        && let Some(info) = detector.find(err)
    {
        return unavailable_response(info.retry_after_secs());
    }
    // Check cause chain for HttpError / MeasureError.
    let mut cur = err.source();
    while let Some(src) = cur {
        if let Some(http_err) = src.downcast_ref::<HttpError>() {
            return http_err.clone().into_response();
        }
        if let Some(m_err) = src.downcast_ref::<seroni_measure::MeasureError>() {
            return HttpError::from_service_error(m_err).into_response();
        }
        cur = src.source();
    }
    HttpError::internal().into_response()
}

/// Builds a `503 UNAVAILABLE` response with `Retry-After`.
pub fn unavailable_response(seconds: u64) -> Response<Body> {
    let body = error_envelope_bytes(
        "UNAVAILABLE",
        "a service this request needs is unavailable",
        &[],
    );
    let secs = seconds.max(1);
    Response::builder()
        .status(StatusCode::SERVICE_UNAVAILABLE)
        .header(CONTENT_TYPE, "application/json")
        .header(CONTENT_LENGTH, body.len().to_string())
        .header(RETRY_AFTER, secs.to_string())
        .body(Body::from(body))
        .unwrap_or_else(|_| {
            Response::new(Body::from(
                r#"{"error":"UNAVAILABLE","message":"a service this request needs is unavailable"}"#,
            ))
        })
}

/// Rounds a retry duration up to whole seconds, minimum `1`.
pub fn retry_after_seconds(wait: Option<Duration>) -> u64 {
    let Some(d) = wait else {
        return 1;
    };
    if d.is_zero() {
        return 1;
    }
    let nanos = d.as_nanos();
    let secs = nanos.div_ceil(1_000_000_000);
    u64::try_from(secs).unwrap_or(u64::MAX).max(1)
}

/// Renders the compact JSON error envelope `{"error":...,"message":...,"details":{...}}`.
pub fn error_envelope_bytes(code: &str, message: &str, details: &[(String, String)]) -> Vec<u8> {
    let mut obj = Map::new();
    obj.insert("error".to_owned(), Value::String(code.to_owned()));
    obj.insert("message".to_owned(), Value::String(message.to_owned()));
    if !details.is_empty() {
        let mut d = Map::new();
        for (k, v) in details {
            d.insert(k.clone(), Value::String(v.clone()));
        }
        obj.insert("details".to_owned(), Value::Object(d));
    }
    serde_json::to_vec(&Value::Object(obj))
        .unwrap_or_else(|_| br#"{"error":"INTERNAL","message":"internal error"}"#.to_vec())
}

/// Wrapper converting any [`ServiceError`] into an [`HttpError`].
pub fn service_error_to_http<E: ServiceError>(err: &E) -> HttpError {
    HttpError::from_service_error(err)
}
