//! CORS handling (`http.cors.*`): never emits `Access-Control-Allow-Credentials`.

use std::time::Duration;

use axum::body::Body;
use http::header::{
    ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS, ACCESS_CONTROL_ALLOW_ORIGIN,
    ACCESS_CONTROL_EXPOSE_HEADERS, ACCESS_CONTROL_MAX_AGE, ACCESS_CONTROL_REQUEST_METHOD, ORIGIN,
    VARY,
};
use http::{HeaderMap, HeaderValue, Method, Response, StatusCode};
use url::Url;

const DEFAULT_METHODS: &[&str] = &["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];
const DEFAULT_HEADERS: &[&str] = &[
    "Authorization",
    "Content-Type",
    "DPoP",
    "Idempotency-Key",
    "Last-Event-ID",
    "X-Correlation-Id",
];
const DEFAULT_EXPOSED: &[&str] = &["X-Correlation-Id", "Idempotency-Replayed"];

/// Validated CORS configuration.
#[derive(Debug, Clone)]
pub struct Cors {
    any: bool,
    origins: Vec<String>,
    methods: String,
    headers: String,
    exposed: String,
    max_age: String,
}

impl Cors {
    /// Builds a CORS handler from configured origins, methods, headers, exposed headers, and max
    /// age. Returns `Ok(None)` when `origins` is empty (CORS disabled).
    pub fn new(
        origins: Vec<String>,
        methods: Vec<String>,
        headers: Vec<String>,
        exposed: Vec<String>,
        max_age: Duration,
    ) -> Result<Option<Self>, String> {
        check_origins(&origins)?;
        let methods = if methods.is_empty() {
            DEFAULT_METHODS.iter().map(|s| (*s).to_owned()).collect()
        } else {
            check_methods(&methods)?;
            methods
        };
        let headers = if headers.is_empty() {
            DEFAULT_HEADERS.iter().map(|s| (*s).to_owned()).collect()
        } else {
            check_tokens(&headers)?;
            headers
        };
        let exposed = if exposed.is_empty() {
            DEFAULT_EXPOSED.iter().map(|s| (*s).to_owned()).collect()
        } else {
            check_tokens(&exposed)?;
            exposed
        };
        if max_age > Duration::from_secs(24 * 3600) {
            return Err("http.cors.max-age must be between 0s and 24h".to_owned());
        }
        if origins.is_empty() {
            return Ok(None);
        }
        let any = origins.iter().any(|o| o == "*");
        Ok(Some(Self {
            any,
            origins,
            methods: methods.join(", "),
            headers: headers.join(", "),
            exposed: exposed.join(", "),
            max_age: max_age.as_secs().to_string(),
        }))
    }

    /// Reports whether `origin` is permitted.
    pub fn allows(&self, origin: &str) -> bool {
        !origin.is_empty() && (self.any || self.origins.iter().any(|o| o == origin))
    }

    /// Checks whether this request is a permitted CORS preflight and returns the `204` response if
    /// so.
    pub fn maybe_preflight(
        &self,
        method: &Method,
        req_headers: &HeaderMap,
    ) -> Option<Response<Body>> {
        if method != Method::OPTIONS {
            return None;
        }
        let acrm = req_headers
            .get(ACCESS_CONTROL_REQUEST_METHOD)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if acrm.is_empty() {
            return None;
        }
        let origin = req_headers
            .get(ORIGIN)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if !self.allows(origin) {
            return None;
        }
        let allow = if self.any { "*" } else { origin };
        let mut b = Response::builder()
            .status(StatusCode::NO_CONTENT)
            .header(VARY, "Origin")
            .header(ACCESS_CONTROL_ALLOW_ORIGIN, allow)
            .header(ACCESS_CONTROL_ALLOW_METHODS, &self.methods)
            .header(ACCESS_CONTROL_MAX_AGE, &self.max_age);
        if !self.headers.is_empty() {
            b = b.header(ACCESS_CONTROL_ALLOW_HEADERS, &self.headers);
        }
        b.body(Body::empty()).ok()
    }

    /// Applies `Vary: Origin` and (when `Origin` is allowed) `Access-Control-Allow-Origin` +
    /// `Access-Control-Expose-Headers` to a response.
    pub fn apply_to_response(&self, req_headers: &HeaderMap, resp_headers: &mut HeaderMap) {
        resp_headers.append(VARY, HeaderValue::from_static("Origin"));
        let origin = req_headers
            .get(ORIGIN)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if !self.allows(origin) {
            return;
        }
        let allow = if self.any { "*" } else { origin };
        if let Ok(hv) = HeaderValue::from_str(allow) {
            resp_headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, hv);
        }
        if !self.exposed.is_empty()
            && let Ok(hv) = HeaderValue::from_str(&self.exposed)
        {
            resp_headers.insert(ACCESS_CONTROL_EXPOSE_HEADERS, hv);
        }
    }
}

/// Validates a list of CORS origins (`scheme://host[:port]` or sole `"*"`).
pub fn check_origins(origins: &[String]) -> Result<(), String> {
    for o in origins {
        if o == "*" {
            if origins.len() > 1 {
                return Err("* allows any origin and cannot be listed with others".to_owned());
            }
            continue;
        }
        let parsed = Url::parse(o).map_err(|_| {
            format!("'{o}' is not an origin: scheme://host[:port], nothing after it")
        })?;
        let scheme = parsed.scheme();
        let host = parsed.host_str().unwrap_or("");
        if (scheme != "http" && scheme != "https") || host.is_empty() {
            return Err(format!(
                "'{o}' is not an origin: scheme://host[:port], nothing after it"
            ));
        }
        let reconstructed = match parsed.port() {
            Some(p) => format!("{scheme}://{host}:{p}"),
            None => format!("{scheme}://{host}"),
        };
        if o != &reconstructed {
            return Err(format!(
                "'{o}' is not an origin: scheme://host[:port], nothing after it"
            ));
        }
    }
    Ok(())
}

/// Validates CORS HTTP methods.
pub fn check_methods(methods: &[String]) -> Result<(), String> {
    for m in methods {
        if !matches!(
            m.as_str(),
            "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS"
        ) {
            return Err(format!(
                "'{m}' is not one of GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS"
            ));
        }
    }
    Ok(())
}

/// Validates RFC 9110 header token names.
pub fn check_tokens(names: &[String]) -> Result<(), String> {
    for n in names {
        if n.is_empty()
            || n.chars()
                .any(|c| c <= ' ' || c > '~' || "\"(),/:;<=>?@[\\]{}".contains(c))
        {
            return Err(format!("'{n}' is not a header name"));
        }
    }
    Ok(())
}
