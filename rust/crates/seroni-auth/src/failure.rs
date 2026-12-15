//! Login failure handling, `returnTo` same-origin validation, and browser navigation detection.

use std::collections::BTreeMap;
use std::sync::Arc;

use axum::body::Body;
use http::{HeaderMap, HeaderValue, Method, Response, StatusCode, header};
use seroni_http::HttpError;
use url::form_urlencoded;

/// Reason a browser sign-in did not complete (sessions contract 4.1.1, 4.2, and 8).
#[derive(Debug, Clone)]
pub struct LoginFailure {
    /// Default HTTP status (`400`, `429`, or `502`).
    pub status: u16,
    /// Machine error code (`INVALID_CALLBACK`, `LOGIN_NOT_STARTED_HERE`, `INVALID_STATE`,
    /// `LOGIN_REFUSED`, `LOGIN_FAILED`, `INVALID_ID_TOKEN`, `PLATFORM_UNAVAILABLE`, `RATE_LIMITED`).
    pub code: String,
    /// Human-readable message (never contains tokens, codes, or state).
    pub message: String,
    /// Optional structured details.
    pub details: BTreeMap<String, String>,
}

/// Strategy turning a [`LoginFailure`] into an HTTP response.
pub type LoginFailureHandler = Arc<dyn Fn(&LoginFailure) -> Response<Body> + Send + Sync>;

/// Default login failure handler: standard JSON error envelope with `Cache-Control: no-store`.
#[must_use]
pub fn json_failures() -> LoginFailureHandler {
    Arc::new(|f: &LoginFailure| {
        let details: Vec<(String, String)> = f
            .details
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        let err = HttpError::new(f.status, f.code.clone(), f.message.clone()).with_details(details);
        let mut resp = err.into_response();
        resp.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        resp
    })
}

/// Login failure handler redirecting browser navigations to `path?error=<CODE>` (or `&error=`).
///
/// # Errors
///
/// Returns an error when `path` is not a same-origin path.
pub fn redirect_failures_to(path: impl Into<String>) -> Result<LoginFailureHandler, String> {
    let path = path.into();
    if !is_same_origin_path(&path) {
        return Err(format!(
            "a login failure page must be a same-origin path: {path}"
        ));
    }
    let sep = if path.contains('?') { '&' } else { '?' };
    Ok(Arc::new(move |f: &LoginFailure| {
        let encoded: String = form_urlencoded::byte_serialize(f.code.as_bytes()).collect();
        let location = format!("{path}{sep}error={encoded}");
        let mut resp = Response::new(Body::empty());
        *resp.status_mut() = StatusCode::FOUND;
        if let Ok(val) = HeaderValue::from_str(&location) {
            resp.headers_mut().insert(header::LOCATION, val);
        }
        resp.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        resp
    }))
}

/// Policy deciding where a browser lands after signing in (`returnTo`).
pub type ReturnToPolicy = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;

/// Default `returnTo` policy: allows any same-origin path.
#[must_use]
pub fn same_origin_return_to() -> ReturnToPolicy {
    Arc::new(|requested: &str| {
        if !requested.is_empty() && is_same_origin_path(requested) {
            Some(requested.to_owned())
        } else {
            None
        }
    })
}

/// Reports whether `path` is a safe same-origin relative path (starts with `/`, not `//`, no `\\`,
/// no ASCII control chars).
#[must_use]
pub fn is_same_origin_path(path: &str) -> bool {
    if !path.starts_with('/') || path.starts_with("//") || path.starts_with("/\\") {
        return false;
    }
    !path.bytes().any(|b| b < 0x20 || b == 0x7f || b == b'\\')
}

/// Reports whether a request is a browser HTML navigation (sessions contract 4.1.1 & 7.4):
/// `GET` or `HEAD`, no `Authorization` header, and either `Sec-Fetch-Mode: navigate` or
/// (when `Sec-Fetch-Mode` is absent) `Accept` containing `text/html`.
#[must_use]
pub fn is_navigation(method: &Method, headers: &HeaderMap) -> bool {
    if *method != Method::GET && *method != Method::HEAD {
        return false;
    }
    if headers.contains_key(header::AUTHORIZATION) {
        return false;
    }
    if let Some(mode) = headers.get("sec-fetch-mode").and_then(|v| v.to_str().ok()) {
        return mode.trim().eq_ignore_ascii_case("navigate");
    }
    headers
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|a| a.to_ascii_lowercase().contains("text/html"))
}
