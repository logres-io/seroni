//! Inbound `Idempotency-Key` middleware (`fw_idempotency_keys` and in-memory store).

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use http::header::{CONTENT_LENGTH, CONTENT_TYPE};
use http::{HeaderValue, Response, StatusCode};
use http_body_util::BodyExt;
use jiff::Timestamp;
use seroni_core::{BoxFuture, Clock, SystemClock};
#[cfg(feature = "postgres")]
use seroni_db::PgTimestamptz;
use sha2::{Digest, Sha256};
use tokio::time;
use uuid::Uuid;

use crate::error::HttpError;
use crate::router::{Middleware, Next, Request};

/// Request header carrying the caller's idempotency key.
pub const IDEMPOTENCY_KEY_HEADER: &str = "Idempotency-Key";
/// Response header marking a replayed answer.
pub const IDEMPOTENCY_REPLAYED_HEADER: &str = "Idempotency-Replayed";
/// Maximum allowed key length in characters.
pub const MAX_KEY_LENGTH: usize = 200;

/// Default retention duration (`24h`).
pub const DEFAULT_RETENTION: Duration = Duration::from_secs(24 * 3600);
/// Default wait duration for an in-flight duplicate (`10s`).
pub const DEFAULT_WAIT: Duration = Duration::from_secs(10);
/// Default in-flight reservation timeout (`5m`).
pub const DEFAULT_IN_FLIGHT_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// SQL migration creating `fw_idempotency_keys`.
pub const MIGRATION_V0001: &str = r#"CREATE TABLE fw_idempotency_keys (
    client_id       TEXT        NOT NULL,
    principal_id    TEXT        NOT NULL,
    idempotency_key TEXT        NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 200),
    request_hash    TEXT        NOT NULL,
    token           TEXT        NOT NULL,
    status          INTEGER,
    content_type    TEXT,
    response_body   BYTEA,
    created_at      TIMESTAMPTZ NOT NULL,
    completed_at    TIMESTAMPTZ,
    PRIMARY KEY (client_id, principal_id, idempotency_key)
);

CREATE INDEX idx_fw_idempotency_keys_created ON fw_idempotency_keys (created_at);
"#;

/// Configuration for [`IdempotencyMiddleware`].
#[derive(Debug, Clone)]
pub struct IdempotencyConfig {
    /// How long completed answers are kept.
    pub retention: Duration,
    /// How long a duplicate waits for an in-flight original before returning `409`.
    pub wait: Duration,
    /// How long an unfinished reservation holds its key before takeover.
    pub in_flight_timeout: Duration,
}

impl Default for IdempotencyConfig {
    fn default() -> Self {
        Self {
            retention: DEFAULT_RETENTION,
            wait: DEFAULT_WAIT,
            in_flight_timeout: DEFAULT_IN_FLIGHT_TIMEOUT,
        }
    }
}

/// Stored idempotent response record.
#[derive(Debug, Clone)]
pub struct StoredResponse {
    /// Original request fingerprint (`sha256` hex).
    pub request_hash: String,
    /// HTTP status code (`None` while still in-flight).
    pub status: Option<u16>,
    /// Response `Content-Type`.
    pub content_type: Option<String>,
    /// Response body bytes.
    pub body: Vec<u8>,
    /// Creation time.
    pub created_at: Timestamp,
}

/// Result of attempting to reserve an idempotency key.
#[derive(Debug, Clone)]
pub enum ReserveOutcome {
    /// Caller owns the reservation token and must run the handler and call `complete` or `release`.
    Acquired {
        /// Reservation ownership token.
        token: String,
    },
    /// Key already exists (either completed or currently in-flight).
    Existing(StoredResponse),
}

/// Identifies one idempotency key within a client + principal scope.
#[derive(Debug, Clone, Copy)]
pub struct IdempotencyScope<'a> {
    /// Client id.
    pub client_id: &'a str,
    /// Principal id (or `"-"`).
    pub principal_id: &'a str,
    /// Caller-provided `Idempotency-Key` value.
    pub key: &'a str,
}

/// Completed response payload passed to [`IdempotencyStore::complete`].
#[derive(Debug, Clone, Copy)]
pub struct CompletedResponse<'a> {
    /// HTTP status code.
    pub status: u16,
    /// Response `Content-Type`.
    pub content_type: &'a str,
    /// Response body bytes.
    pub body: &'a [u8],
    /// Completion timestamp.
    pub now: Timestamp,
}

/// Storage backend for [`IdempotencyMiddleware`].
pub trait IdempotencyStore: Send + Sync + 'static {
    /// Attempts to reserve `scope` or returns an existing non-expired entry.
    fn reserve<'a>(
        &'a self,
        scope: IdempotencyScope<'a>,
        request_hash: &'a str,
        now: Timestamp,
        config: &'a IdempotencyConfig,
    ) -> BoxFuture<'a, Result<ReserveOutcome, String>>;

    /// Reads an existing entry (used while polling an in-flight duplicate).
    fn get<'a>(
        &'a self,
        scope: IdempotencyScope<'a>,
    ) -> BoxFuture<'a, Result<Option<StoredResponse>, String>>;

    /// Records the completed response for a reservation token.
    fn complete<'a>(
        &'a self,
        scope: IdempotencyScope<'a>,
        token: &'a str,
        response: CompletedResponse<'a>,
    ) -> BoxFuture<'a, Result<(), String>>;

    /// Releases an in-flight reservation when the handler failed with a 5xx or error.
    fn release<'a>(
        &'a self,
        scope: IdempotencyScope<'a>,
        token: &'a str,
    ) -> BoxFuture<'a, Result<(), String>>;

    /// Deletes entries created before `before`.
    fn prune<'a>(&'a self, before: Timestamp) -> BoxFuture<'a, Result<u64, String>>;
}

#[derive(Debug, Clone)]
struct MemEntry {
    token: String,
    response: StoredResponse,
}

type MemKey = (String, String, String);
type MemMap = Arc<Mutex<HashMap<MemKey, MemEntry>>>;

/// In-memory [`IdempotencyStore`] for tests and single-process services.
#[derive(Default, Clone)]
pub struct MemoryIdempotencyStore {
    entries: MemMap,
}

impl MemoryIdempotencyStore {
    /// Creates an empty in-memory store.
    pub fn new() -> Self {
        Self::default()
    }
}

impl IdempotencyStore for MemoryIdempotencyStore {
    fn reserve<'a>(
        &'a self,
        scope: IdempotencyScope<'a>,
        request_hash: &'a str,
        now: Timestamp,
        config: &'a IdempotencyConfig,
    ) -> BoxFuture<'a, Result<ReserveOutcome, String>> {
        Box::pin(async move {
            let k = (
                scope.client_id.to_owned(),
                scope.principal_id.to_owned(),
                scope.key.to_owned(),
            );
            let mut map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            let retention_cd = jiff::SignedDuration::try_from(config.retention).unwrap_or_default();
            let in_flight_cd =
                jiff::SignedDuration::try_from(config.in_flight_timeout).unwrap_or_default();
            if let Some(existing) = map.get(&k) {
                let expired = if existing.response.status.is_some() {
                    now - existing.response.created_at >= retention_cd
                } else {
                    now - existing.response.created_at >= in_flight_cd
                };
                if !expired {
                    return Ok(ReserveOutcome::Existing(existing.response.clone()));
                }
            }
            let token = Uuid::new_v4().to_string();
            map.insert(
                k,
                MemEntry {
                    token: token.clone(),
                    response: StoredResponse {
                        request_hash: request_hash.to_owned(),
                        status: None,
                        content_type: None,
                        body: Vec::new(),
                        created_at: now,
                    },
                },
            );
            Ok(ReserveOutcome::Acquired { token })
        })
    }

    fn get<'a>(
        &'a self,
        scope: IdempotencyScope<'a>,
    ) -> BoxFuture<'a, Result<Option<StoredResponse>, String>> {
        Box::pin(async move {
            let map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            Ok(map
                .get(&(
                    scope.client_id.to_owned(),
                    scope.principal_id.to_owned(),
                    scope.key.to_owned(),
                ))
                .map(|e| e.response.clone()))
        })
    }

    fn complete<'a>(
        &'a self,
        scope: IdempotencyScope<'a>,
        token: &'a str,
        response: CompletedResponse<'a>,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let mut map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(entry) = map.get_mut(&(
                scope.client_id.to_owned(),
                scope.principal_id.to_owned(),
                scope.key.to_owned(),
            )) && entry.token == token
            {
                entry.response.status = Some(response.status);
                entry.response.content_type = Some(response.content_type.to_owned());
                entry.response.body = response.body.to_vec();
            }
            Ok(())
        })
    }

    fn release<'a>(
        &'a self,
        scope: IdempotencyScope<'a>,
        token: &'a str,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let mut map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            let k = (
                scope.client_id.to_owned(),
                scope.principal_id.to_owned(),
                scope.key.to_owned(),
            );
            if map.get(&k).is_some_and(|e| e.token == token) {
                map.remove(&k);
            }
            Ok(())
        })
    }

    fn prune<'a>(&'a self, before: Timestamp) -> BoxFuture<'a, Result<u64, String>> {
        Box::pin(async move {
            let mut map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            let old = map.len();
            map.retain(|_, v| v.response.created_at >= before);
            Ok(u64::try_from(old - map.len()).unwrap_or(0))
        })
    }
}

/// PostgreSQL [`IdempotencyStore`] backed by `fw_idempotency_keys`.
#[cfg(feature = "postgres")]
#[derive(Clone)]
pub struct PostgresIdempotencyStore {
    db: seroni_db::Db,
}

#[cfg(feature = "postgres")]
type PgIdemRow = (
    String,
    Option<i32>,
    Option<String>,
    Option<Vec<u8>>,
    PgTimestamptz,
);

#[cfg(feature = "postgres")]
impl PostgresIdempotencyStore {
    /// Creates a PostgreSQL idempotency store over `db`.
    pub const fn new(db: seroni_db::Db) -> Self {
        Self { db }
    }
}

#[cfg(feature = "postgres")]
impl IdempotencyStore for PostgresIdempotencyStore {
    fn reserve<'a>(
        &'a self,
        scope: IdempotencyScope<'a>,
        request_hash: &'a str,
        now: Timestamp,
        config: &'a IdempotencyConfig,
    ) -> BoxFuture<'a, Result<ReserveOutcome, String>> {
        Box::pin(async move {
            let token = Uuid::new_v4().to_string();
            let retention_cutoff =
                now - jiff::SignedDuration::try_from(config.retention).unwrap_or_default();
            let in_flight_cutoff =
                now - jiff::SignedDuration::try_from(config.in_flight_timeout).unwrap_or_default();

            let inserted = sqlx::query(
                "INSERT INTO fw_idempotency_keys \
                 (client_id, principal_id, idempotency_key, request_hash, token, created_at) \
                 VALUES ($1, $2, $3, $4, $5, $6) \
                 ON CONFLICT (client_id, principal_id, idempotency_key) DO UPDATE \
                   SET request_hash = EXCLUDED.request_hash, \
                       token = EXCLUDED.token, \
                       status = NULL, \
                       content_type = NULL, \
                       response_body = NULL, \
                       created_at = EXCLUDED.created_at, \
                       completed_at = NULL \
                 WHERE (fw_idempotency_keys.status IS NOT NULL AND fw_idempotency_keys.created_at <= $7) \
                    OR (fw_idempotency_keys.status IS NULL AND fw_idempotency_keys.created_at <= $8)",
            )
            .bind(scope.client_id)
            .bind(scope.principal_id)
            .bind(scope.key)
            .bind(request_hash)
            .bind(&token)
            .bind(PgTimestamptz(now))
            .bind(PgTimestamptz(retention_cutoff))
            .bind(PgTimestamptz(in_flight_cutoff))
            .execute(self.db.pool())
            .await
            .map_err(|e| format!("idempotency reserve: {e}"))?;

            if inserted.rows_affected() > 0 {
                return Ok(ReserveOutcome::Acquired { token });
            }
            let existing = self.get(scope).await?;
            match existing {
                Some(resp) => Ok(ReserveOutcome::Existing(resp)),
                None => Err("idempotency key disappeared concurrently".to_owned()),
            }
        })
    }

    fn get<'a>(
        &'a self,
        scope: IdempotencyScope<'a>,
    ) -> BoxFuture<'a, Result<Option<StoredResponse>, String>> {
        Box::pin(async move {
            let row: Option<PgIdemRow> = sqlx::query_as(
                "SELECT request_hash, status, content_type, response_body, created_at \
                 FROM fw_idempotency_keys \
                 WHERE client_id = $1 AND principal_id = $2 AND idempotency_key = $3",
            )
            .bind(scope.client_id)
            .bind(scope.principal_id)
            .bind(scope.key)
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| format!("idempotency get: {e}"))?;
            Ok(row.map(
                |(request_hash, status, content_type, body, created_at)| StoredResponse {
                    request_hash,
                    status: status.and_then(|s| u16::try_from(s).ok()),
                    content_type,
                    body: body.unwrap_or_default(),
                    created_at: created_at.0,
                },
            ))
        })
    }

    fn complete<'a>(
        &'a self,
        scope: IdempotencyScope<'a>,
        token: &'a str,
        response: CompletedResponse<'a>,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            sqlx::query(
                "UPDATE fw_idempotency_keys \
                 SET status = $5, content_type = $6, response_body = $7, completed_at = $8 \
                 WHERE client_id = $1 AND principal_id = $2 AND idempotency_key = $3 AND token = $4",
            )
            .bind(scope.client_id)
            .bind(scope.principal_id)
            .bind(scope.key)
            .bind(token)
            .bind(i32::from(response.status))
            .bind(response.content_type)
            .bind(response.body)
            .bind(PgTimestamptz(response.now))
            .execute(self.db.pool())
            .await
            .map_err(|e| format!("idempotency complete: {e}"))?;
            Ok(())
        })
    }

    fn release<'a>(
        &'a self,
        scope: IdempotencyScope<'a>,
        token: &'a str,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            sqlx::query(
                "DELETE FROM fw_idempotency_keys \
                 WHERE client_id = $1 AND principal_id = $2 AND idempotency_key = $3 AND token = $4",
            )
            .bind(scope.client_id)
            .bind(scope.principal_id)
            .bind(scope.key)
            .bind(token)
            .execute(self.db.pool())
            .await
            .map_err(|e| format!("idempotency release: {e}"))?;
            Ok(())
        })
    }

    fn prune<'a>(&'a self, before: Timestamp) -> BoxFuture<'a, Result<u64, String>> {
        Box::pin(async move {
            let res = sqlx::query("DELETE FROM fw_idempotency_keys WHERE created_at < $1")
                .bind(PgTimestamptz(before))
                .execute(self.db.pool())
                .await
                .map_err(|e| format!("idempotency prune: {e}"))?;
            Ok(res.rows_affected())
        })
    }
}

/// Builds route middleware enforcing `Idempotency-Key` semantics per `(client, principal, key)`.
pub fn idempotency_middleware(
    store: Arc<dyn IdempotencyStore>,
    config: IdempotencyConfig,
    clock: Option<Arc<dyn Clock>>,
) -> Middleware {
    let clock: Arc<dyn Clock> = clock.unwrap_or_else(|| Arc::new(SystemClock));
    Arc::new(move |req: Request, next: Next| {
        let store = Arc::clone(&store);
        let config = config.clone();
        let clock = Arc::clone(&clock);
        Box::pin(async move {
            let Some(raw_key) = req
                .headers
                .get(IDEMPOTENCY_KEY_HEADER)
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
            else {
                return next(req).await;
            };
            if raw_key.chars().count() > MAX_KEY_LENGTH {
                return Err(HttpError::validation(
                    "Idempotency-Key must be at most 200 characters",
                ));
            }
            let (client_id, principal_id) = match req.context() {
                Some(cx) => (
                    cx.client().as_str().to_owned(),
                    cx.principal()
                        .map_or_else(|| "-".to_owned(), |p| p.as_str().to_owned()),
                ),
                None => ("-".to_owned(), "-".to_owned()),
            };
            let scope = IdempotencyScope {
                client_id: &client_id,
                principal_id: &principal_id,
                key: &raw_key,
            };
            let request_hash = fingerprint(&req);
            let now = clock.now();
            match store
                .reserve(scope, &request_hash, now, &config)
                .await
                .map_err(|_| HttpError::internal())?
            {
                ReserveOutcome::Acquired { token } => {
                    let res = next(req).await;
                    match res {
                        Ok(resp) => {
                            let status = resp.status().as_u16();
                            if status >= 500 {
                                if let Err(err) = store.release(scope, &token).await {
                                    tracing::warn!(error = %err, "idempotency release failed");
                                }
                                return Ok(resp);
                            }
                            let ct = resp
                                .headers()
                                .get(CONTENT_TYPE)
                                .and_then(|v| v.to_str().ok())
                                .unwrap_or("application/json")
                                .to_owned();
                            let (parts, body) = resp.into_parts();
                            let bytes = body
                                .collect()
                                .await
                                .map(|c| c.to_bytes().to_vec())
                                .unwrap_or_default();
                            if let Err(err) = store
                                .complete(
                                    scope,
                                    &token,
                                    CompletedResponse {
                                        status,
                                        content_type: &ct,
                                        body: &bytes,
                                        now: clock.now(),
                                    },
                                )
                                .await
                            {
                                tracing::warn!(error = %err, "idempotency complete failed");
                            }
                            Ok(Response::from_parts(parts, Body::from(bytes)))
                        }
                        Err(err) => {
                            if err.status_code() >= 500 {
                                if let Err(e) = store.release(scope, &token).await {
                                    tracing::warn!(error = %e, "idempotency release failed");
                                }
                            } else {
                                let resp = err.clone().into_response();
                                let status = resp.status().as_u16();
                                let bytes = resp
                                    .into_body()
                                    .collect()
                                    .await
                                    .map(|c| c.to_bytes().to_vec())
                                    .unwrap_or_default();
                                if let Err(e) = store
                                    .complete(
                                        scope,
                                        &token,
                                        CompletedResponse {
                                            status,
                                            content_type: "application/json",
                                            body: &bytes,
                                            now: clock.now(),
                                        },
                                    )
                                    .await
                                {
                                    tracing::warn!(error = %e, "idempotency complete failed");
                                }
                            }
                            Err(err)
                        }
                    }
                }
                ReserveOutcome::Existing(mut existing) => {
                    if existing.request_hash != request_hash {
                        return Err(HttpError::new(
                            422,
                            "IDEMPOTENCY_KEY_REUSED",
                            "Idempotency-Key was already used for a different request",
                        ));
                    }
                    if existing.status.is_none() {
                        let deadline = time::Instant::now() + config.wait;
                        while existing.status.is_none() && time::Instant::now() < deadline {
                            time::sleep(Duration::from_millis(25)).await;
                            if let Ok(Some(fresh)) = store.get(scope).await {
                                existing = fresh;
                            } else {
                                break;
                            }
                        }
                    }
                    let Some(status) = existing.status else {
                        return Err(HttpError::conflict(
                            "IDEMPOTENCY_IN_PROGRESS",
                            "a request with this Idempotency-Key is still in progress",
                        ));
                    };
                    let mut builder = Response::builder()
                        .status(StatusCode::from_u16(status).unwrap_or(StatusCode::OK))
                        .header(
                            IDEMPOTENCY_REPLAYED_HEADER,
                            HeaderValue::from_static("true"),
                        )
                        .header(CONTENT_LENGTH, existing.body.len().to_string());
                    if let Some(ct) = existing.content_type
                        && let Ok(hv) = HeaderValue::from_str(&ct)
                    {
                        builder = builder.header(CONTENT_TYPE, hv);
                    }
                    Ok(builder
                        .body(Body::from(existing.body))
                        .unwrap_or_else(|_| Response::new(Body::empty())))
                }
            }
        })
    })
}

fn fingerprint(req: &Request) -> String {
    let mut h = Sha256::new();
    h.update(req.method.as_str().as_bytes());
    h.update(b"\0");
    h.update(req.raw_path.as_bytes());
    h.update(b"\0");
    h.update(&req.body);
    hex::encode(h.finalize())
}
