//! Test kit for document links (`docs/contracts/document-links.md` §§13, 19, 20).
//!
//! Provides read-only inspection of committed rows ([`records`]), extraction of link URLs from
//! rendered message bodies ([`find`]), in-process HTTP visits ([`visit`], [`visit_with`]), and
//! uniform-refusal assertions ([`refused`], [`refused_with`], [`alike`]).
//!
//! There is intentionally no back door to fabricate links or secrets: tests create links through
//! use cases (or [`crate::Links::write`]) and test expiry by advancing the injected
//! [`seroni_core::Clock`].

use std::sync::OnceLock;

use bytes::Bytes;
use http::header::LOCATION;
use http::{HeaderMap, Method};
use jiff::Timestamp;
use regex::Regex;
use seroni_db::{Db, DbError, PgTimestamptz};
use seroni_http::{Request, TestClient};
use url::Url;

use crate::route::{default_refusal_page, refusal_headers};

/// A committed row of `fw_document_links` (without any secret: none is stored).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinkRecord {
    /// Link id (`dl_<TSID>`).
    pub id: String,
    /// Owning client id.
    pub client_id: String,
    /// Object store name.
    pub store: String,
    /// Object store key.
    pub object_key: String,
    /// Optional attachment download filename.
    pub download_name: Option<String>,
    /// Business reference (e.g. `invoice:inv_...`).
    pub reference: String,
    /// Creation timestamp from the injected clock.
    pub created_at: Timestamp,
    /// Expiry timestamp.
    pub expires_at: Timestamp,
    /// Optional use limit (`None` means unlimited).
    pub max_uses: Option<i32>,
    /// Number of successful redirects answered.
    pub uses: i32,
    /// Timestamp of the first successful redirect.
    pub first_used_at: Option<Timestamp>,
    /// Timestamp of the most recent successful redirect.
    pub last_used_at: Option<Timestamp>,
    /// Timestamp when the link was revoked (`None` if not revoked).
    pub revoked_at: Option<Timestamp>,
    /// Correlation id of the use case that revoked the link.
    pub revoked_correlation_id: Option<String>,
    /// Principal id that created the link.
    pub principal_id: Option<String>,
    /// Correlation id of the use case that created the link.
    pub correlation_id: String,
}

const RECORDS_SQL: &str = "\
SELECT id, client_id, store, object_key, download_name, reference,
       created_at, expires_at, max_uses, uses, first_used_at, last_used_at,
       revoked_at, revoked_correlation_id, principal_id, correlation_id
FROM fw_document_links
ORDER BY id";

/// Returns all committed rows of `fw_document_links`, ordered oldest first (`ORDER BY id`).
///
/// # Errors
///
/// [`DbError`] if the query fails.
pub async fn records(db: &Db) -> Result<Vec<LinkRecord>, DbError> {
    type RawRecord = (
        String,
        String,
        String,
        String,
        Option<String>,
        String,
        PgTimestamptz,
        PgTimestamptz,
        Option<i32>,
        i32,
        Option<PgTimestamptz>,
        Option<PgTimestamptz>,
        Option<PgTimestamptz>,
        Option<String>,
        Option<String>,
        String,
    );

    let rows: Vec<RawRecord> = sqlx::query_as(RECORDS_SQL).fetch_all(db.pool()).await?;
    Ok(rows
        .into_iter()
        .map(
            |(
                id,
                client_id,
                store,
                object_key,
                download_name,
                reference,
                created_at,
                expires_at,
                max_uses,
                uses,
                first_used_at,
                last_used_at,
                revoked_at,
                revoked_correlation_id,
                principal_id,
                correlation_id,
            )| LinkRecord {
                id,
                client_id,
                store,
                object_key,
                download_name,
                reference,
                created_at: created_at.0,
                expires_at: expires_at.0,
                max_uses,
                uses,
                first_used_at: first_used_at.map(|t| t.0),
                last_used_at: last_used_at.map(|t| t.0),
                revoked_at: revoked_at.map(|t| t.0),
                revoked_correlation_id,
                principal_id,
                correlation_id,
            },
        )
        .collect())
}

/// Extracts all document-link URLs from `text` (such as a rendered mail body), in order.
#[must_use]
pub fn find(text: &str) -> Vec<String> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "static regex is valid")]
        Regex::new(r#"https?://[^\s"'<>]*?/dl_[0-9A-HJKMNP-TV-Z]{13}\?k=[A-Za-z0-9_-]{43}"#)
            .expect("valid document link find regex")
    });
    re.find_iter(text).map(|m| m.as_str().to_owned()).collect()
}

/// Captured HTTP response from [`visit`] or [`visit_with`].
#[derive(Debug, Clone)]
pub struct Answer {
    /// HTTP status code.
    pub status: u16,
    /// Response headers.
    pub headers: HeaderMap,
    /// Response body bytes.
    pub body: Bytes,
    /// `Location` header value, if present.
    pub location: Option<String>,
}

impl Answer {
    /// Returns the first header value matching `name` (case-insensitive).
    #[must_use]
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).and_then(|v| v.to_str().ok())
    }
}

/// Sends `GET` for `link`'s path and query through `client` in process (rate limit and middleware
/// included). Only the path and query are sent; scheme and host are ignored.
pub async fn visit(client: &TestClient, link: &str) -> Answer {
    visit_with(client, Method::GET, link, HeaderMap::new()).await
}

/// Like [`visit`], allowing another HTTP method or extra request headers (`Accept-Language`,
/// `Cookie`, `Authorization`, etc.).
pub async fn visit_with(
    client: &TestClient,
    method: Method,
    link: &str,
    headers: HeaderMap,
) -> Answer {
    let target = match Url::parse(link) {
        Ok(u) => match u.query() {
            Some(q) => format!("{}?{q}", u.path()),
            None => u.path().to_owned(),
        },
        Err(_) => link.to_owned(),
    };
    let mut req = Request::new(method, &target);
    req.headers = headers;
    let resp = client.send(req).await;
    let location = resp
        .headers
        .get(LOCATION)
        .and_then(|v| v.to_str().ok())
        .map(ToOwned::to_owned);
    Answer {
        status: resp.status,
        headers: resp.headers,
        body: resp.body,
        location,
    }
}

/// Reports whether `answer` is the uniform `404` refusal with the framework's default HTML page
/// (`default_refusal_page()`), exact protective headers, and no `Location`.
#[must_use]
pub fn refused(answer: &Answer) -> bool {
    refused_with(answer, &default_refusal_page())
}

/// Reports whether `answer` is the uniform `404` refusal with a custom application `page`.
#[must_use]
pub fn refused_with(answer: &Answer, page: &[u8]) -> bool {
    if answer.status != 404 || answer.body.as_ref() != page || answer.location.is_some() {
        return false;
    }
    for (name, want) in refusal_headers() {
        let vals: Vec<_> = answer.headers.get_all(name).iter().collect();
        if vals.len() != 1 || vals[0].to_str().ok() != Some(want) {
            return false;
        }
    }
    answer.header("content-length") == Some(page.len().to_string().as_str())
}

fn is_per_request_header(name: &str) -> bool {
    matches!(
        name,
        "x-correlation-id"
            | "traceparent"
            | "ratelimit-limit"
            | "ratelimit-remaining"
            | "ratelimit-reset"
    )
}

/// Reports whether two [`Answer`] values are indistinguishable to a client: identical status,
/// identical body bytes, and identical headers excluding per-request framework headers
/// (`X-Correlation-Id`, `traceparent`, `RateLimit-*`).
#[must_use]
pub fn alike(a: &Answer, b: &Answer) -> bool {
    if a.status != b.status || a.body != b.body {
        return false;
    }
    same_headers(&a.headers, &b.headers) && same_headers(&b.headers, &a.headers)
}

fn same_headers(a: &HeaderMap, b: &HeaderMap) -> bool {
    for name in a.keys() {
        if is_per_request_header(name.as_str()) {
            continue;
        }
        let va: Vec<&[u8]> = a.get_all(name).iter().map(|v| v.as_bytes()).collect();
        let vb: Vec<&[u8]> = b.get_all(name).iter().map(|v| v.as_bytes()).collect();
        if va != vb {
            return false;
        }
    }
    true
}
