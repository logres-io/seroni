//! F16 CSRF guard (`Sec-Fetch-Site`, `Origin`, JSON/form body rules) and security response headers.

use http::header::{CONTENT_LENGTH, CONTENT_TYPE, ORIGIN, TRANSFER_ENCODING};
use http::{HeaderMap, HeaderName, HeaderValue, Method};
use url::Url;

use crate::error::HttpError;
use crate::spa::Csp;

/// F16 CSRF guard for unsafe requests (`sessions-and-login.md` section 7.2).
#[derive(Debug, Clone)]
pub struct CsrfGuard {
    origin: String,
    refuse_without_provenance: bool,
    honour_form_routes: bool,
}

impl CsrfGuard {
    /// Guard for cookie-authenticated session requests: requires `Sec-Fetch-Site: same-origin|none`
    /// or matching `Origin`; refuses requests with neither (`403 CROSS_ORIGIN_REQUEST`); enforces
    /// JSON body unless `accept_forms = true` on the matched route.
    pub fn sessions_guard(public_base_url: &Url) -> Self {
        Self {
            origin: origin_of(public_base_url),
            refuse_without_provenance: true,
            honour_form_routes: true,
        }
    }

    /// Guard for public unsafe routes: checks `Sec-Fetch-Site` / `Origin` when present, allows
    /// requests with neither, and enforces JSON body.
    pub fn public_form_guard(public_base_url: &Url) -> Self {
        Self {
            origin: origin_of(public_base_url),
            refuse_without_provenance: false,
            honour_form_routes: false,
        }
    }

    /// Checks a request against the F16 CSRF rules.
    pub fn check(
        &self,
        method: &Method,
        path: &str,
        headers: &HeaderMap,
        body_len: usize,
        accept_forms: bool,
    ) -> Result<(), HttpError> {
        if !unsafe_method(method) {
            return Ok(());
        }
        let sec_fetch_present = headers.contains_key("sec-fetch-site");
        let site = headers
            .get("sec-fetch-site")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        let sent_origin = headers
            .get(ORIGIN)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");

        let allowed = if sec_fetch_present {
            let s = site.trim().to_ascii_lowercase();
            s == "same-origin" || s == "none"
        } else if !sent_origin.is_empty() {
            normalised_origin(sent_origin).as_deref() == Some(self.origin.as_str())
        } else {
            !self.refuse_without_provenance
        };

        if !allowed {
            tracing::info!(
                method = %method,
                path,
                sec_fetch_site = %log_safe(site),
                origin = %log_safe(sent_origin),
                "refused a cross-origin request"
            );
            return Err(HttpError::forbidden(
                "CROSS_ORIGIN_REQUEST",
                "cross-origin requests are not allowed here",
            ));
        }

        if has_body(headers, body_len) && !self.body_allowed(headers, accept_forms) {
            return Err(HttpError::unsupported_media_type(
                "content type must be application/json",
            ));
        }
        Ok(())
    }

    fn body_allowed(&self, headers: &HeaderMap, accept_forms: bool) -> bool {
        let ct = headers
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        is_json_media_type(ct)
            || (self.honour_form_routes && accept_forms && is_form_media_type(ct))
    }
}

/// Reports whether `method` mutates state in the CSRF sense (anything except `GET`, `HEAD`,
/// `OPTIONS`).
pub fn unsafe_method(method: &Method) -> bool {
    method != Method::GET && method != Method::HEAD && method != Method::OPTIONS
}

/// Reports whether a `Content-Type` header is `application/json` or `application/*+json`.
pub fn is_json_media_type(content_type: &str) -> bool {
    if content_type.is_empty() {
        return false;
    }
    let media = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    media == "application/json" || (media.starts_with("application/") && media.ends_with("+json"))
}

/// Reports whether a `Content-Type` header is a standard HTML form media type.
pub fn is_form_media_type(content_type: &str) -> bool {
    let media = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    media == "application/x-www-form-urlencoded" || media == "multipart/form-data"
}

fn has_body(headers: &HeaderMap, body_len: usize) -> bool {
    if body_len > 0 {
        return true;
    }
    if let Some(len) = headers.get(CONTENT_LENGTH).and_then(|v| v.to_str().ok()) {
        match len.trim().parse::<i64>() {
            Ok(n) if n > 0 => return true,
            Err(_) => return true,
            Ok(_) => {}
        }
    }
    headers.contains_key(TRANSFER_ENCODING)
}

/// Computes the canonical browser origin (`scheme://host[:port]`, omitting default 80/443 ports).
pub fn origin_of(u: &Url) -> String {
    let scheme = u.scheme().to_ascii_lowercase();
    let host = u.host_str().unwrap_or("").to_ascii_lowercase();
    match u.port() {
        None => format!("{scheme}://{host}"),
        Some(443) if scheme == "https" => format!("{scheme}://{host}"),
        Some(80) if scheme == "http" => format!("{scheme}://{host}"),
        Some(port) => format!("{scheme}://{host}:{port}"),
    }
}

fn normalised_origin(value: &str) -> Option<String> {
    let trimmed = value.trim();
    let u = Url::parse(trimmed).ok()?;
    if u.host_str().is_none() || (u.path() != "/" && !u.path().is_empty()) {
        return None;
    }
    if trimmed.ends_with('/') {
        return None;
    }
    Some(origin_of(&u))
}

fn log_safe(value: &str) -> String {
    if value.is_empty() {
        return "-".to_owned();
    }
    value
        .chars()
        .take(100)
        .map(|c| {
            if (c as u32) < 0x20 || (c as u32) == 0x7f {
                '?'
            } else {
                c
            }
        })
        .collect()
}

/// Applies the static-assets contract's section 6.1 default security headers to any response that
/// does not already carry them.
pub fn apply_security_headers(headers: &mut HeaderMap, csp: Option<&Csp>) {
    let policy = csp.map_or_else(Csp::baseline, Clone::clone);
    set_if_absent(headers, "referrer-policy", "same-origin");
    set_if_absent(headers, "x-frame-options", "DENY");
    set_if_absent(headers, "content-security-policy", policy.as_str());
    if policy.is_strict() {
        set_if_absent(headers, "cross-origin-opener-policy", "same-origin");
        set_if_absent(
            headers,
            "permissions-policy",
            "camera=(), microphone=(), geolocation=()",
        );
    }
}

fn set_if_absent(headers: &mut HeaderMap, name: &'static str, value: &str) {
    if let Ok(hn) = HeaderName::from_bytes(name.as_bytes())
        && !headers.contains_key(&hn)
        && let Ok(hv) = HeaderValue::from_str(value)
    {
        headers.insert(hn, hv);
    }
}
