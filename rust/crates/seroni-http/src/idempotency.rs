//! Inbound `Idempotency-Key` middleware (`fw_idempotency_keys` and in-memory store).

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use std::{fmt, mem};

use axum::body::{Body, HttpBody};
use http::header::CONTENT_TYPE;
use http::response::Parts;
use http::{HeaderMap, HeaderValue, Response, StatusCode};
use http_body_util::BodyExt;
use jiff::{SignedDuration, Timestamp};
use seroni_core::background::LoopOptions;
use seroni_core::{Boot, BoxFuture, Clock, ServiceError, StartupError, SystemClock};
#[cfg(feature = "postgres")]
use seroni_db::PgTimestamptz;
use sha2::{Digest, Sha256};
use tokio::runtime::Handle;
use tokio::time::{self, Instant};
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

/// How often the answers past their retention are deleted.
const PRUNE_INTERVAL: Duration = Duration::from_secs(3600);
/// How many rows one statement of the PostgreSQL store's prune deletes at most.
#[cfg(feature = "postgres")]
const PRUNE_BATCH: u32 = 1000;

/// How often a repeat looks whether the first request has ended: doubling between these.
const POLL_START: Duration = Duration::from_millis(20);
const POLL_MAX: Duration = Duration::from_millis(250);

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
    /// Principal id.
    pub principal_id: &'a str,
    /// Caller-provided `Idempotency-Key` value.
    pub key: &'a str,
}

/// Completed response payload passed to [`IdempotencyStore::complete`].
#[derive(Debug, Clone, Copy)]
pub struct CompletedResponse<'a> {
    /// HTTP status code.
    pub status: u16,
    /// Response `Content-Type`, empty when it has none.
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

    /// Releases an in-flight reservation: the request did not succeed.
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

            loop {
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
                // a key that was freed between the two statements is taken
                if let Some(kept) = self.get(scope).await? {
                    return Ok(ReserveOutcome::Existing(kept));
                }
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
            let mut total = 0;
            loop {
                // the outer condition keeps a key that was taken again since the inner read
                let deleted = sqlx::query(
                    "DELETE FROM fw_idempotency_keys WHERE created_at < $1 \
                     AND (client_id, principal_id, idempotency_key) IN (\
                     SELECT client_id, principal_id, idempotency_key FROM fw_idempotency_keys \
                     WHERE created_at < $1 LIMIT $2)",
                )
                .bind(PgTimestamptz(before))
                .bind(i64::from(PRUNE_BATCH))
                .execute(self.db.pool())
                .await
                .map_err(|e| format!("idempotency prune: {e}"))?
                .rows_affected();
                total += deleted;
                if deleted < u64::from(PRUNE_BATCH) {
                    return Ok(total);
                }
            }
        })
    }
}

/// Starts the loop `http-idempotency-prune`, which deletes the answers older than `retention`
/// every hour, on every replica. Call it once for the store given to [`idempotency_middleware`],
/// with the retention of its [`IdempotencyConfig`].
///
/// # Errors
///
/// When the application has the loop already.
pub fn spawn_idempotency_prune(
    boot: &Boot,
    store: Arc<dyn IdempotencyStore>,
    retention: Duration,
) -> Result<(), StartupError> {
    let retention = SignedDuration::try_from(retention).unwrap_or(SignedDuration::MAX);
    let clock = boot.clock();
    boot.background().spawn_loop(
        "http-idempotency-prune",
        LoopOptions::every(PRUNE_INTERVAL),
        move |_tick| {
            let (store, clock) = (Arc::clone(&store), Arc::clone(&clock));
            Box::pin(async move {
                // a retention that reaches back before all time keeps every answer
                let Ok(before) = clock.now().checked_sub(retention) else {
                    return Ok(());
                };
                let deleted = store.prune(before).await?;
                if deleted > 0 {
                    tracing::debug!(deleted, "pruned old idempotency keys");
                }
                Ok(())
            })
        },
    )
}

/// Builds route middleware that runs a request with an `Idempotency-Key` once per client, principal
/// and key (http contract section 13.6), for routes that resolve a context:
///
/// - the first request takes the key. A `2xx` answer is kept: its status, `Content-Type` and body.
///   Anything else frees the key, so that a retry does the work: another status, an error, a
///   panic, a streamed answer, or a client that went away before the handler ended;
/// - a repeat of the same request (method, path, query and body) gets the kept answer with
///   `Idempotency-Replayed: true`. While the first runs it waits, [`IdempotencyConfig::wait`] at
///   most, then `409 IDEMPOTENCY_IN_PROGRESS`;
/// - another request under the key is `422 IDEMPOTENCY_KEY_REUSED`;
/// - a key that is not 1 to 200 printable ASCII characters, sent once, is
///   `400 IDEMPOTENCY_KEY_INVALID`, and one from a caller without a principal
///   `400 IDEMPOTENCY_KEY_UNSUPPORTED`.
///
/// A request without the header runs as it is.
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
            let Some(key) = sent_key(&req.headers)? else {
                return next(req).await;
            };
            // without a principal the key would be shared by every anonymous caller
            let caller = req
                .context()
                .and_then(|cx| Some((cx.client().as_str(), cx.principal()?.as_str())));
            let Some((client_id, principal_id)) = caller else {
                return Err(HttpError::new(
                    400,
                    "IDEMPOTENCY_KEY_UNSUPPORTED",
                    "an Idempotency-Key needs an authenticated caller",
                ));
            };
            let owner = KeyOwner {
                client_id: client_id.to_owned(),
                principal_id: principal_id.to_owned(),
                key,
            };
            let hash = request_hash(&req);
            match take_key(&store, &owner, &hash, &config, clock.as_ref()).await? {
                Taken::Reserved(token) => {
                    let reservation = Reservation {
                        store,
                        owner,
                        token,
                        open: true,
                    };
                    let resp = next(req).await?;
                    reservation.answer(resp, clock).await
                }
                Taken::Answered(kept, status) => replay(kept, status),
            }
        })
    })
}

/// The key a request carries, `None` without the header.
fn sent_key(headers: &HeaderMap) -> Result<Option<String>, HttpError> {
    let mut sent = headers.get_all(IDEMPOTENCY_KEY_HEADER).iter();
    let Some(key) = sent.next() else {
        return Ok(None);
    };
    let key = key.as_bytes().trim_ascii();
    let valid = sent.next().is_none()
        && (1..=MAX_KEY_LENGTH).contains(&key.len())
        && key.iter().all(u8::is_ascii_graphic);
    str::from_utf8(key)
        .ok()
        .filter(|_| valid)
        .map(|k| Some(k.to_owned()))
        .ok_or_else(|| {
            HttpError::new(
                400,
                "IDEMPOTENCY_KEY_INVALID",
                format!(
                    "an Idempotency-Key is 1 to {MAX_KEY_LENGTH} printable ASCII characters, sent once"
                ),
            )
        })
}

/// What a key was used for: hex SHA-256 of `METHOD SP path "?" query LF body`.
fn request_hash(req: &Request) -> String {
    let mut h = Sha256::new();
    h.update(req.method.as_str());
    h.update(" ");
    h.update(&req.raw_path);
    h.update("?");
    h.update(req.query.as_deref().unwrap_or_default());
    h.update("\n");
    h.update(&req.body);
    hex::encode(h.finalize())
}

/// An [`IdempotencyScope`] that owns its parts.
struct KeyOwner {
    client_id: String,
    principal_id: String,
    key: String,
}

impl KeyOwner {
    fn scope(&self) -> IdempotencyScope<'_> {
        IdempotencyScope {
            client_id: &self.client_id,
            principal_id: &self.principal_id,
            key: &self.key,
        }
    }
}

enum Taken {
    /// This request runs; the reservation's token.
    Reserved(String),
    /// An earlier request has the answer, with its status.
    Answered(StoredResponse, u16),
}

/// Takes the key, or waits for the request that holds it; a key that is freed meanwhile is taken.
async fn take_key(
    store: &Arc<dyn IdempotencyStore>,
    owner: &KeyOwner,
    hash: &str,
    config: &IdempotencyConfig,
    clock: &dyn Clock,
) -> Result<Taken, HttpError> {
    let deadline = Instant::now() + config.wait;
    let mut poll = POLL_START;
    loop {
        let kept = match store
            .reserve(owner.scope(), hash, clock.now(), config)
            .await
        {
            Ok(ReserveOutcome::Acquired { token }) => return Ok(Taken::Reserved(token)),
            Ok(ReserveOutcome::Existing(kept)) => kept,
            Err(e) => return Err(internal(&e)),
        };
        if kept.request_hash != hash {
            return Err(HttpError::new(
                422,
                "IDEMPOTENCY_KEY_REUSED",
                "Idempotency-Key was already used for a different request",
            ));
        }
        if let Some(status) = kept.status {
            return Ok(Taken::Answered(kept, status));
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(HttpError::conflict(
                "IDEMPOTENCY_IN_PROGRESS",
                "a request with this Idempotency-Key is still in progress",
            ));
        }
        time::sleep(poll.min(left)).await;
        poll = (poll * 2).min(POLL_MAX);
    }
}

/// `500 INTERNAL`, with the cause in the log.
fn internal(error: &dyn fmt::Display) -> HttpError {
    tracing::error!(%error, "a request with an Idempotency-Key failed in the middleware");
    let mut e = HttpError::internal();
    e.mark_reported();
    e
}

/// A key this request holds. Dropping it frees the key: that is what an error of the handler, its
/// panic and a client that went away have in common.
struct Reservation {
    store: Arc<dyn IdempotencyStore>,
    owner: KeyOwner,
    token: String,
    open: bool,
}

impl Reservation {
    /// Keeps a `2xx` answer and hands the answer on.
    async fn answer(
        self,
        resp: Response<Body>,
        clock: Arc<dyn Clock>,
    ) -> Result<Response<Body>, HttpError> {
        // a body of unknown length is a stream, which may never end
        if !resp.status().is_success() || resp.body().size_hint().exact().is_none() {
            return Ok(resp);
        }
        // The work is done: from here on a client that goes away must not free the key, so this is
        // a task of its own.
        let keeping = tokio::spawn(async move {
            let (parts, body) = resp.into_parts();
            let body = body.collect().await?.to_bytes();
            self.keep(&parts, &body, clock.now()).await;
            Ok::<_, axum::Error>(Response::from_parts(parts, Body::from(body)))
        });
        match keeping.await {
            Ok(Ok(resp)) => Ok(resp),
            Ok(Err(e)) => Err(internal(&e)),
            Err(e) => Err(internal(&e)),
        }
    }

    async fn keep(mut self, parts: &Parts, body: &[u8], now: Timestamp) {
        let content_type = parts
            .headers
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default();
        let response = CompletedResponse {
            status: parts.status.as_u16(),
            content_type,
            body,
            now,
        };
        match self
            .store
            .complete(self.owner.scope(), &self.token, response)
            .await
        {
            Ok(()) => self.open = false,
            Err(error) => {
                tracing::error!(%error, "the answer of an Idempotency-Key could not be kept; a retry with the key runs the request again");
            }
        }
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        if !self.open {
            return;
        }
        let store = Arc::clone(&self.store);
        let owner = KeyOwner {
            client_id: mem::take(&mut self.owner.client_id),
            principal_id: mem::take(&mut self.owner.principal_id),
            key: mem::take(&mut self.owner.key),
        };
        let token = mem::take(&mut self.token);
        // without a runtime (it is shutting down) the reservation times out by itself
        if let Ok(runtime) = Handle::try_current() {
            runtime.spawn(async move {
                if let Err(error) = store.release(owner.scope(), &token).await {
                    tracing::warn!(%error, "an Idempotency-Key could not be freed; it is freed when its reservation times out");
                }
            });
        }
    }
}

fn replay(kept: StoredResponse, status: u16) -> Result<Response<Body>, HttpError> {
    let mut resp = Response::new(Body::from(kept.body));
    *resp.status_mut() = StatusCode::from_u16(status).map_err(|e| internal(&e))?;
    let headers = resp.headers_mut();
    headers.insert(
        IDEMPOTENCY_REPLAYED_HEADER,
        HeaderValue::from_static("true"),
    );
    if let Some(content_type) = kept
        .content_type
        .filter(|ct| !ct.is_empty())
        .and_then(|ct| HeaderValue::from_str(&ct).ok())
    {
        headers.insert(CONTENT_TYPE, content_type);
    }
    Ok(resp)
}
