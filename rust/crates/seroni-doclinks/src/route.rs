//! Public unauthenticated document-link redirect route (`docs/contracts/document-links.md` §§5,
//! 11, 19, 20).

use std::collections::BTreeMap;
use std::error::Error;
use std::sync::{Arc, OnceLock};

use axum::Router as AxumRouter;
use axum::body::Body;
use axum::extract::{Path, Request as AxumRequest, State};
use axum::routing::any;
use http::header::{
    ACCEPT_LANGUAGE, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_SECURITY_POLICY, CONTENT_TYPE,
    LOCATION, REFERRER_POLICY, X_CONTENT_TYPE_OPTIONS,
};
use http::{HeaderName, HeaderValue, Method, Response, StatusCode};
use jiff::Timestamp;
use seroni_core::ClientId;
use seroni_db::PgTimestamptz;
use seroni_http::{HandlerFn, HandlerResult, HttpError, Next, Request, RouteOptions, Router};
use seroni_objectstore::{
    ListOptions, ObjectStore, ObjectStoreError, ReadUrlOptions, list, open_stream, read_url,
};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use zeroize::Zeroize;

use crate::link::{SECRET_BYTES, hash_secret, is_valid_id, parse_secret_query};
use crate::module::{Links, LinksInner, MODULE_ID, REDIRECT_EXPIRY};

/// Outcome label when a request answered `303 See Other`.
pub const OUTCOME_REDIRECTED: &str = "redirected";
/// Outcome label when a request answered the uniform `404` refusal page.
pub const OUTCOME_REFUSED: &str = "refused";
/// Outcome label when a request answered `503 UNAVAILABLE`.
pub const OUTCOME_FAILED: &str = "failed";

/// Refusal reason: malformed link id or query secret (DB not queried).
pub const REFUSED_MALFORMED: &str = "malformed";
/// Refusal reason: unknown id or wrong secret.
pub const REFUSED_UNKNOWN: &str = "unknown";
/// Refusal reason: link expiry is not after current clock time.
pub const REFUSED_EXPIRED: &str = "expired";
/// Refusal reason: link has reached `max_uses`.
pub const REFUSED_USED_UP: &str = "used_up";
/// Refusal reason: link has been revoked.
pub const REFUSED_REVOKED: &str = "revoked";
/// Refusal reason: client gate reported the client is not `ACTIVE`.
pub const REFUSED_NOT_SERVED: &str = "not_served";
/// Refusal reason: object store no longer exists or object key is absent.
pub const REFUSED_MISSING: &str = "missing";
/// Refusal reason: conditional use-count update matched zero rows (race with revocation/expiry/limit).
pub const REFUSED_RACED: &str = "raced";

const CACHE_CONTROL_VAL: &str = "private, no-store";
const REFERRER_POLICY_VAL: &str = "no-referrer";
const ROBOTS_TAG_VAL: &str = "noindex, nofollow";
const NOSNIFF_VAL: &str = "nosniff";
const REFUSAL_CSP_VAL: &str = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const REFUSAL_CONTENT_TYPE_VAL: &str = "text/html; charset=utf-8";

const X_ROBOTS_TAG: HeaderName = HeaderName::from_static("x-robots-tag");

const DEFAULT_REFUSAL_HTML: &[u8] = b"\
<!DOCTYPE html>\n\
<html lang=\"en\">\n\
<head>\n\
<meta charset=\"utf-8\">\n\
<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n\
<meta name=\"robots\" content=\"noindex, nofollow\">\n\
<title>This link is not valid</title>\n\
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5;color:#222}</style>\n\
</head>\n\
<body>\n\
<h1>This link is not valid</h1>\n\
<p>The link is not valid or has expired. The sender can send you a new one.</p>\n\
</body>\n\
</html>\n";

/// Returns a fresh copy of the framework's default `404` refusal HTML page (byte-for-byte
/// identical to the Go and Java implementations: 491 bytes, no scripts, no external resources).
#[must_use]
pub fn default_refusal_page() -> Vec<u8> {
    DEFAULT_REFUSAL_HTML.to_vec()
}

/// Returns the fixed protective and content headers set on every uniform `404` refusal response
/// (contract §5.2).
#[must_use]
pub fn refusal_headers() -> BTreeMap<&'static str, &'static str> {
    BTreeMap::from([
        ("Cache-Control", CACHE_CONTROL_VAL),
        ("Referrer-Policy", REFERRER_POLICY_VAL),
        ("X-Robots-Tag", ROBOTS_TAG_VAL),
        ("X-Content-Type-Options", NOSNIFF_VAL),
        ("Content-Type", REFUSAL_CONTENT_TYPE_VAL),
        ("Content-Security-Policy", REFUSAL_CSP_VAL),
    ])
}

/// Extracts the first language tag from an `Accept-Language` header, lower-cased, when it matches
/// `[a-z0-9-]{1,35}` and is not `*`; returns `""` otherwise (contract §19).
#[must_use]
pub fn parse_language(accept_language: &str) -> String {
    let first = accept_language.split(',').next().unwrap_or("");
    let tag = first.split(';').next().unwrap_or("").trim();
    if tag.is_empty() || tag == "*" || tag.len() > 35 {
        return String::new();
    }
    let lowered = tag.to_ascii_lowercase();
    if lowered
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        lowered
    } else {
        String::new()
    }
}

fn fixed_hash() -> &'static [u8; SECRET_BYTES] {
    static FIXED: OnceLock<[u8; SECRET_BYTES]> = OnceLock::new();
    FIXED.get_or_init(|| {
        let digest = Sha256::digest(b"fw document links: no such link");
        let mut out = [0u8; SECRET_BYTES];
        out.copy_from_slice(&digest);
        out
    })
}

const READ_SQL: &str = "\
SELECT client_id, token_hash, store, object_key, download_name, expires_at, max_uses, uses, revoked_at
FROM fw_document_links WHERE id = $1";

const COUNT_SQL: &str = "\
UPDATE fw_document_links
SET uses = uses + 1, first_used_at = COALESCE(first_used_at, $3), last_used_at = $3
WHERE id = $1 AND token_hash = $2 AND revoked_at IS NULL AND expires_at > $3 AND (max_uses IS NULL OR uses < max_uses)
RETURNING uses";

struct FoundRow {
    client_id: String,
    token_hash: Vec<u8>,
    store: String,
    object_key: String,
    download_name: Option<String>,
    expires_at: Timestamp,
    max_uses: Option<i32>,
    uses: i32,
    revoked_at: Option<Timestamp>,
}

const ALL_METHODS: [Method; 7] = [
    Method::GET,
    Method::HEAD,
    Method::POST,
    Method::PUT,
    Method::PATCH,
    Method::DELETE,
    Method::OPTIONS,
];

impl Links {
    /// Registers the unauthenticated document-link route (`GET {path}/{id}` and `405 Allow: GET`
    /// for all other methods, including `HEAD` and `OPTIONS`) on `router` (contract §5).
    ///
    /// No sign-in, session, or bearer token is required or read.
    pub fn mount(&self, router: &mut Router) {
        let pattern = format!("{}/{{id}}", self.inner.path);
        for method in ALL_METHODS {
            let inner = Arc::clone(&self.inner);
            let handler: HandlerFn = Arc::new(move |req: Request| {
                let inner = Arc::clone(&inner);
                Box::pin(async move { serve(&inner, req).await })
            });
            router.route(
                method,
                &pattern,
                handler,
                RouteOptions {
                    registrant: MODULE_ID.as_str().to_owned(),
                    ..RouteOptions::default()
                },
            );
        }
    }

    /// Builds a standalone [`axum::Router`] serving the document-link route at `{path}/{id}` with
    /// the configured rate limiter and protective headers.
    pub fn axum_router(&self) -> AxumRouter {
        let pattern = format!("{}/{{id}}", self.inner.path);
        AxumRouter::new()
            .route(&pattern, any(axum_serve))
            .with_state(self.clone())
    }
}

async fn axum_serve(
    State(links): State<Links>,
    Path(id): Path<String>,
    axum_req: AxumRequest,
) -> Response<Body> {
    let method = axum_req.method().clone();
    let uri = axum_req
        .uri()
        .path_and_query()
        .map_or("/", |pq| pq.as_str());
    let mut req = Request::new(method.clone(), uri);
    req.headers = axum_req.headers().clone();
    req.path_params.insert("id".to_owned(), id);

    let mut resp = match serve(&links.inner, req).await {
        Ok(r) => r,
        Err(err) => err.into_response(),
    };
    resp.headers_mut()
        .entry(X_CONTENT_TYPE_OPTIONS)
        .or_insert(HeaderValue::from_static(NOSNIFF_VAL));
    if method == Method::HEAD {
        let (parts, _) = resp.into_parts();
        return Response::from_parts(parts, Body::empty());
    }
    resp
}

/// Step 1 (method check) and step 2 (rate limit) of contract §5.1.
async fn serve(inner: &Arc<LinksInner>, req: Request) -> HandlerResult {
    if req.method != Method::GET {
        return Err(HttpError::method_not_allowed("GET")
            .with_header("Cache-Control", CACHE_CONTROL_VAL)
            .with_header("Referrer-Policy", REFERRER_POLICY_VAL));
    }

    let link_inner = Arc::clone(inner);
    let next: Next =
        Box::new(move |r: Request| Box::pin(async move { serve_link(&link_inner, r).await }));

    match (inner.limit)(req, next).await {
        Ok(resp) => Ok(resp),
        Err(err) => Err(ensure_error_protective_headers(err)),
    }
}

fn ensure_error_protective_headers(mut err: HttpError) -> HttpError {
    let has_cc = err
        .extra_headers()
        .iter()
        .any(|(k, _)| k.eq_ignore_ascii_case("cache-control"));
    if !has_cc {
        err = err.with_header("Cache-Control", CACHE_CONTROL_VAL);
    }
    let has_rp = err
        .extra_headers()
        .iter()
        .any(|(k, _)| k.eq_ignore_ascii_case("referrer-policy"));
    if !has_rp {
        err = err.with_header("Referrer-Policy", REFERRER_POLICY_VAL);
    }
    err
}

/// Steps 3 through 9 of contract §5.1, after the method check and rate limit.
async fn serve_link(inner: &LinksInner, req: Request) -> HandlerResult {
    let raw_id = req.path_param("id").unwrap_or("");
    let raw_query = req.query.as_deref().unwrap_or("");

    let id_ok = is_valid_id(raw_id);
    let parsed_secret = parse_secret_query(raw_query);

    let id = if id_ok { raw_id } else { "" };

    let Some(mut secret) = parsed_secret else {
        return refuse(inner, &req, REFUSED_MALFORMED, id);
    };
    if !id_ok {
        secret.zeroize();
        return refuse(inner, &req, REFUSED_MALFORMED, "");
    }

    let given = hash_secret(&secret);
    secret.zeroize();

    // Step 4: read row by id (single partition lookup) and compare hash in constant time.
    let maybe_row = match fetch_row(inner, id).await {
        Ok(r) => r,
        Err(e) => return Err(fail_db_or_gate(inner, id, "read", &e)),
    };

    let want: &[u8] = match &maybe_row {
        Some(r) if r.token_hash.len() == SECRET_BYTES => &r.token_hash,
        Some(_) | None => fixed_hash().as_slice(),
    };
    let same: bool = given.as_slice().ct_eq(want).into();

    // Step 5: decide from row state + clock + optional client gate.
    let now = inner.clock.now();
    let Some(row) = maybe_row.filter(|_| same) else {
        return refuse(inner, &req, REFUSED_UNKNOWN, id);
    };
    if row.revoked_at.is_some() {
        return refuse(inner, &req, REFUSED_REVOKED, id);
    }
    if row.expires_at <= now {
        return refuse(inner, &req, REFUSED_EXPIRED, id);
    }
    if row.max_uses.is_some_and(|max| row.uses >= max) {
        return refuse(inner, &req, REFUSED_USED_UP, id);
    }

    if let Some(gate) = &inner.gate {
        let Ok(client_id) = ClientId::new(&row.client_id) else {
            return refuse(inner, &req, REFUSED_NOT_SERVED, id);
        };
        let active = match gate.only_active(&[client_id]).await {
            Ok(list) => list,
            Err(e) => return Err(fail_db_or_gate(inner, id, "client gate", e.as_ref())),
        };
        if active.is_empty() {
            return refuse(inner, &req, REFUSED_NOT_SERVED, id);
        }
    }

    // Step 6: confirm store and object existence before signing.
    let Some(store) = inner.stores.get(&row.store) else {
        tracing::warn!(
            link_id = %id,
            store = %row.store,
            "a document link names an object store this application does not have"
        );
        return refuse(inner, &req, REFUSED_MISSING, id);
    };

    let present = match object_present(store.as_ref(), &row.object_key).await {
        Ok(v) => v,
        Err(_) => return Err(fail_store(inner, id, "look-up")),
    };
    if !present {
        return refuse(inner, &req, REFUSED_MISSING, id);
    }

    // Step 7: sign a fresh 1-minute read URL.
    let mut read_opts = ReadUrlOptions::new().with_expires(REDIRECT_EXPIRY);
    if let Some(ref download) = row.download_name {
        read_opts = read_opts.with_download_as(download.clone());
    }
    let signed = match read_url(store.as_ref(), &row.object_key, read_opts).await {
        Ok(s) => s,
        Err(_) => return Err(fail_store(inner, id, "sign")),
    };

    // Step 8: count the use atomically after all checks and signing succeeded.
    let uses: Option<i32> = match sqlx::query_scalar(COUNT_SQL)
        .bind(id)
        .bind(given.as_slice())
        .bind(PgTimestamptz(now))
        .fetch_optional(inner.db.pool())
        .await
    {
        Ok(u) => u,
        Err(e) => return Err(fail_db_or_gate(inner, id, "count", &e)),
    };
    let Some(uses) = uses else {
        return refuse(inner, &req, REFUSED_RACED, id);
    };

    // Step 9: record success and answer 303 See Other.
    record_request(inner, OUTCOME_REDIRECTED, "");
    tracing::info!(
        link_id = %id,
        client = %row.client_id,
        uses,
        "document link used"
    );

    let location = HeaderValue::from_str(signed.url()).map_err(|_| HttpError::internal())?;
    Response::builder()
        .status(StatusCode::SEE_OTHER)
        .header(LOCATION, location)
        .header(CACHE_CONTROL, CACHE_CONTROL_VAL)
        .header(REFERRER_POLICY, REFERRER_POLICY_VAL)
        .header(X_ROBOTS_TAG, ROBOTS_TAG_VAL)
        .header(X_CONTENT_TYPE_OPTIONS, NOSNIFF_VAL)
        .body(Body::empty())
        .map_err(|_| HttpError::internal())
}

async fn fetch_row(inner: &LinksInner, id: &str) -> Result<Option<FoundRow>, sqlx::Error> {
    type RawRow = (
        String,
        Vec<u8>,
        String,
        String,
        Option<String>,
        PgTimestamptz,
        Option<i32>,
        i32,
        Option<PgTimestamptz>,
    );
    let raw: Option<RawRow> = sqlx::query_as(READ_SQL)
        .bind(id)
        .fetch_optional(inner.db.pool())
        .await?;
    Ok(raw.map(
        |(
            client_id,
            token_hash,
            store,
            object_key,
            download_name,
            expires_at,
            max_uses,
            uses,
            revoked_at,
        )| FoundRow {
            client_id,
            token_hash,
            store,
            object_key,
            download_name,
            expires_at: expires_at.0,
            max_uses,
            uses,
            revoked_at: revoked_at.map(|t| t.0),
        },
    ))
}

async fn object_present(store: &dyn ObjectStore, key: &str) -> Result<bool, ObjectStoreError> {
    match list(store, ListOptions::new().with_prefix(key).with_limit(1)).await {
        Ok(page) => Ok(page.entries.first().is_some_and(|e| e.key == key)),
        Err(ObjectStoreError::Unsupported(_)) => match open_stream(store, key).await {
            Ok(Some(stream)) => {
                drop(stream);
                Ok(true)
            }
            Ok(None) => Ok(false),
            Err(ObjectStoreError::Unsupported(_)) => store.get(key).await.map(|v| v.is_some()),
            Err(err) => Err(err),
        },
        Err(err) => Err(err),
    }
}

fn refuse(inner: &LinksInner, req: &Request, reason: &str, id: &str) -> HandlerResult {
    record_request(inner, OUTCOME_REFUSED, reason);
    if id.is_empty() {
        tracing::debug!(reason = %reason, "document link refused");
    } else {
        tracing::debug!(reason = %reason, link_id = %id, "document link refused");
    }

    let accept_lang = req
        .headers
        .get(ACCEPT_LANGUAGE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let mut page = match &inner.page {
        Some(render) => render(&parse_language(accept_lang)),
        None => Vec::new(),
    };
    if page.is_empty() {
        page = default_refusal_page();
    }

    Response::builder()
        .status(StatusCode::NOT_FOUND)
        .header(CACHE_CONTROL, CACHE_CONTROL_VAL)
        .header(REFERRER_POLICY, REFERRER_POLICY_VAL)
        .header(X_ROBOTS_TAG, ROBOTS_TAG_VAL)
        .header(X_CONTENT_TYPE_OPTIONS, NOSNIFF_VAL)
        .header(CONTENT_TYPE, REFUSAL_CONTENT_TYPE_VAL)
        .header(CONTENT_SECURITY_POLICY, REFUSAL_CSP_VAL)
        .header(CONTENT_LENGTH, page.len().to_string())
        .body(Body::from(page))
        .map_err(|_| HttpError::internal())
}

fn fail_db_or_gate(
    inner: &LinksInner,
    id: &str,
    step: &str,
    err: &(dyn Error + Send + Sync),
) -> HttpError {
    record_request(inner, OUTCOME_FAILED, "");
    tracing::warn!(
        link_id = %id,
        step = %step,
        error = %err,
        "document link request failed; no use was spent"
    );
    HttpError::unavailable("a service this request needs is unavailable", 1)
}

fn fail_store(inner: &LinksInner, id: &str, step: &str) -> HttpError {
    record_request(inner, OUTCOME_FAILED, "");
    // Withhold object store error text: it may contain the object key (contract §19).
    tracing::warn!(
        link_id = %id,
        step = %step,
        "document link object store operation failed (error text withheld); no use was spent"
    );
    HttpError::unavailable("a service this request needs is unavailable", 1)
}

fn record_request(inner: &LinksInner, outcome: &str, reason: &str) {
    if let Ok(series) = inner.requests.labels(&[outcome, reason]) {
        series.inc();
    }
}
