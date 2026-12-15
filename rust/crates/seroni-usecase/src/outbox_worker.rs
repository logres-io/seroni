//! Production-grade standalone PostgreSQL outbox and dispatch delivery worker
//! (`docs/contracts/standalone.md` §2).
//!
//! Operates directly on `outbox_messages` via `FOR UPDATE SKIP LOCKED` so durable timers, dispatch
//! jobs, long-running operations, durable workflows, in-process event listeners, audit drains, and
//! standalone SMTP mail run in production with PostgreSQL alone.
//!
//! Never run this worker against the same `outbox_messages` table as the platform outbox processor.

use std::collections::HashMap;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use futures::future::join_all;
use jiff::SignedDuration;
use serde::Deserialize;
use seroni_core::background::LoopOptions;
use seroni_core::metrics::Counter;
use seroni_core::{
    ApplicationCode, Boot, BoxFuture, CausationId, ClientId, Clock, Context, CorrelationId,
    ExecutionId, PrincipalId, PrincipalKind, Problem, StartupError, parse_instant,
};
use seroni_db::{Db, PgTimestamptz};
use sqlx::Row;
use tokio::sync::Semaphore;
use url::Url;

/// Worker module identifier.
pub const WORKER_MODULE_ID: &str = "outbox-worker";
/// Background polling loop name.
pub const WORKER_LOOP_NAME: &str = "outbox-worker";
/// Stuck-lease recovery loop name.
pub const RECOVERY_LOOP_NAME: &str = "outbox-recovery";
/// Completed-row retention pruning loop name.
pub const PRUNE_LOOP_NAME: &str = "outbox-prune";
/// Non-routable RFC 2606 host for standalone dispatch targets.
pub const STANDALONE_TARGET_HOST: &str = "standalone.invalid";
/// Service principal identifier used for standalone deliveries.
pub const LOCAL_PRINCIPAL: &str = "svc_outbox_worker";

const CLAIM_SQL: &str = r"
WITH candidate AS (
    SELECT id
      FROM outbox_messages
     WHERE status = 0
       AND type = ANY($2)
       AND (
           (retry_count = 0 AND (
               type <> 'DISPATCH_JOB'
               OR COALESCE(NULLIF(payload::jsonb->>'scheduledFor', '')::timestamptz, created_at) <= $1
           ))
           OR (retry_count > 0 AND updated_at <= $1)
       )
     ORDER BY created_at, id
     LIMIT $3
     FOR UPDATE SKIP LOCKED
)
UPDATE outbox_messages m
   SET status = 9, updated_at = $1
  FROM candidate c
 WHERE m.id = c.id
 RETURNING m.id, m.type, COALESCE(m.message_group, ''), m.payload, m.retry_count, COALESCE(m.client_id, '')";

const MARK_HANDLED_SQL: &str = "UPDATE outbox_messages SET status = 1, updated_at = $2, error_message = NULL WHERE id = $1 AND status = 9";
const MARK_RETRY_SQL: &str = "UPDATE outbox_messages SET status = 0, retry_count = retry_count + 1, updated_at = $2, error_message = $3 WHERE id = $1 AND status = 9";
const MARK_DEAD_LETTER_SQL: &str = "UPDATE outbox_messages SET status = 2, updated_at = $2, error_message = $3 WHERE id = $1 AND status = 9";
const RECOVER_STUCK_SQL: &str = "UPDATE outbox_messages SET status = 0, retry_count = retry_count + 1, updated_at = $1, error_message = 'lease expired' WHERE status = 9 AND updated_at < $2";
const PRUNE_HANDLED_SQL: &str = "DELETE FROM outbox_messages WHERE id IN (SELECT id FROM outbox_messages WHERE status = 1 AND updated_at < $1 LIMIT 1000)";

/// Outcome of handling a claimed `DISPATCH_JOB` row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OutboxDispatchResult {
    /// Mark row handled (`status = 1`).
    Ack,
    /// Return row to pending (`status = 0`) scheduled for `now + delay`.
    Defer {
        /// Delay before next attempt.
        delay: Duration,
        /// Human-readable diagnostic reason.
        reason: String,
    },
    /// Dead-letter row (`status = 2`) without retrying.
    Reject(String),
}

/// Claimed `DISPATCH_JOB` row delivered to an [`OutboxDispatchHandler`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutboxDispatchDelivery {
    /// Outbox row id.
    pub id: String,
    /// Job code.
    pub code: String,
    /// Target URL.
    pub target_url: String,
    /// Raw JSON payload string.
    pub payload: String,
    /// Correlation identifier.
    pub correlation_id: String,
    /// Client code (empty if platform-scoped).
    pub client_code: String,
    /// Optional message group.
    pub message_group: String,
    /// Prior retry count.
    pub retry_count: i32,
}

/// Claimed `EVENT` row delivered to an [`OutboxEventHandler`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutboxEventDelivery {
    /// Outbox row id.
    pub id: String,
    /// Event type code.
    pub event_type: String,
    /// Subject string.
    pub subject: String,
    /// Source string.
    pub source: String,
    /// Raw JSON data payload string.
    pub data: String,
    /// Correlation identifier.
    pub correlation_id: String,
    /// Causation identifier.
    pub causation_id: String,
    /// Client code.
    pub client_code: String,
    /// Optional message group.
    pub message_group: String,
}

/// Claimed `AUDIT_LOG` row delivered to an [`OutboxAuditHandler`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutboxAuditDelivery {
    /// Outbox row id.
    pub id: String,
    /// Entity type name.
    pub entity_type: String,
    /// Entity identifier.
    pub entity_id: String,
    /// Operation name.
    pub operation: String,
    /// Serialized operation data JSON.
    pub payload: String,
    /// Principal identifier.
    pub principal_id: String,
    /// Client code.
    pub client_code: String,
}

/// Handler for standalone `DISPATCH_JOB` rows.
pub type OutboxDispatchHandler = Arc<
    dyn Fn(
            Context,
            OutboxDispatchDelivery,
        ) -> BoxFuture<'static, Result<OutboxDispatchResult, String>>
        + Send
        + Sync,
>;

/// Handler for standalone `EVENT` rows.
pub type OutboxEventHandler = Arc<
    dyn Fn(Context, OutboxEventDelivery) -> BoxFuture<'static, Result<(), String>> + Send + Sync,
>;

/// Handler for standalone `AUDIT_LOG` rows.
pub type OutboxAuditHandler = Arc<
    dyn Fn(Context, OutboxAuditDelivery) -> BoxFuture<'static, Result<(), String>> + Send + Sync,
>;

/// Handler for standalone `MAIL` rows (receives raw JSON payload).
pub type OutboxMailHandler =
    Arc<dyn Fn(String) -> BoxFuture<'static, Result<(), String>> + Send + Sync>;

/// Tuning options for [`OutboxWorker`].
#[derive(Debug, Clone)]
pub struct OutboxWorkerOptions {
    /// Poll interval (50ms to 1m; default 250ms).
    pub poll_interval: Duration,
    /// Max rows claimed per poll (1 to 256; default 16).
    pub batch_size: i64,
    /// Max concurrent deliveries per replica (1 to 64; default 4).
    pub concurrency: usize,
    /// In-progress lease before stuck-row recovery (min 10s; default 5m).
    pub lease: Duration,
    /// Stuck-row recovery sweep interval (default 30s).
    pub recovery_interval: Duration,
    /// Base retry backoff (default 5s).
    pub base_backoff: Duration,
    /// Max retry backoff (default 5m).
    pub max_backoff: Duration,
    /// Max attempts before dead-lettering (default 10).
    pub max_retries: i32,
    /// Retention for handled rows (`Duration::ZERO` disables pruning; default 7d).
    pub retention: Duration,
    /// Pruning sweep interval (default 1h).
    pub prune_interval: Duration,
    /// Disable automatic background loops (for deterministic tests calling [`OutboxWorker::poll_once`]).
    pub disable_loops: bool,
}

impl Default for OutboxWorkerOptions {
    fn default() -> Self {
        Self {
            poll_interval: Duration::from_millis(250),
            batch_size: 16,
            concurrency: 4,
            lease: Duration::from_secs(5 * 60),
            recovery_interval: Duration::from_secs(30),
            base_backoff: Duration::from_secs(5),
            max_backoff: Duration::from_secs(5 * 60),
            max_retries: 10,
            retention: Duration::from_secs(7 * 24 * 60 * 60),
            prune_interval: Duration::from_secs(60 * 60),
            disable_loops: false,
        }
    }
}

struct HandlerTable {
    dispatch: HashMap<String, OutboxDispatchHandler>,
    events: Vec<(String, OutboxEventHandler)>,
    audit: Option<OutboxAuditHandler>,
    mail: Option<OutboxMailHandler>,
}

struct Inner {
    db: Db,
    clock: Arc<dyn Clock>,
    app_code: Option<ApplicationCode>,
    deliveries: Counter,
    opts: OutboxWorkerOptions,
    handlers: RwLock<HandlerTable>,
}

/// Production-grade standalone PostgreSQL outbox worker (`docs/contracts/standalone.md` §2).
#[derive(Clone)]
pub struct OutboxWorker {
    inner: Arc<Inner>,
}

impl OutboxWorker {
    /// Builds a standalone worker and registers its background loops on `boot` (unless
    /// `opts.disable_loops` is `true`).
    ///
    /// # Errors
    ///
    /// Returns [`StartupError`] when options are out of range or metrics registration fails.
    pub fn build(boot: &Boot, db: Db, opts: OutboxWorkerOptions) -> Result<Self, StartupError> {
        let mut problems = Vec::new();
        if opts.poll_interval < Duration::from_millis(50)
            || opts.poll_interval > Duration::from_secs(60)
        {
            problems.push(Problem::new(
                Some(WORKER_MODULE_ID),
                Some("poll_interval"),
                "must be between 50ms and 1m",
            ));
        }
        if !(1..=256).contains(&opts.batch_size) {
            problems.push(Problem::new(
                Some(WORKER_MODULE_ID),
                Some("batch_size"),
                "must be between 1 and 256",
            ));
        }
        if !(1..=64).contains(&opts.concurrency) {
            problems.push(Problem::new(
                Some(WORKER_MODULE_ID),
                Some("concurrency"),
                "must be between 1 and 64",
            ));
        }
        if opts.lease < Duration::from_secs(10) {
            problems.push(Problem::new(
                Some(WORKER_MODULE_ID),
                Some("lease"),
                "must be at least 10s",
            ));
        }
        if opts.base_backoff.is_zero() || opts.max_backoff < opts.base_backoff {
            problems.push(Problem::new(
                Some(WORKER_MODULE_ID),
                Some("backoff"),
                "base must be positive and max >= base",
            ));
        }
        if opts.max_retries < 1 {
            problems.push(Problem::new(
                Some(WORKER_MODULE_ID),
                Some("max_retries"),
                "must be at least 1",
            ));
        }
        if !problems.is_empty() {
            return Err(StartupError::new(problems));
        }

        let deliveries = boot
            .metrics()
            .counter(
                "fw_outbox_worker_deliveries_total",
                "Outbox rows processed by the standalone PostgreSQL worker.",
                &["type", "outcome"],
            )
            .map_err(|e| StartupError::of(Some(WORKER_MODULE_ID), None, e.to_string()))?;

        let app_code = ApplicationCode::new(boot.name().as_str()).ok();
        let worker = Self {
            inner: Arc::new(Inner {
                db,
                clock: boot.clock(),
                app_code,
                deliveries,
                opts: opts.clone(),
                handlers: RwLock::new(HandlerTable {
                    dispatch: HashMap::new(),
                    events: Vec::new(),
                    audit: None,
                    mail: None,
                }),
            }),
        };

        if !opts.disable_loops {
            let poll_worker = worker.clone();
            let batch_size = opts.batch_size;
            boot.background()
                .spawn_loop(
                    WORKER_LOOP_NAME,
                    LoopOptions::every(opts.poll_interval),
                    move |tick| {
                        let w = poll_worker.clone();
                        Box::pin(async move {
                            while !tick.stopping() {
                                let n = w.poll_once().await?;
                                if i64::try_from(n).unwrap_or(i64::MAX) < batch_size {
                                    break;
                                }
                            }
                            Ok(())
                        })
                    },
                )
                .map_err(|e| StartupError::of(Some(WORKER_MODULE_ID), None, e.to_string()))?;

            let rec_worker = worker.clone();
            boot.background()
                .spawn_loop(
                    RECOVERY_LOOP_NAME,
                    LoopOptions::every(opts.recovery_interval),
                    move |_tick| {
                        let w = rec_worker.clone();
                        Box::pin(async move {
                            let _ = w.recover_stuck().await?;
                            Ok(())
                        })
                    },
                )
                .map_err(|e| StartupError::of(Some(WORKER_MODULE_ID), None, e.to_string()))?;

            if !opts.retention.is_zero() {
                let prune_worker = worker.clone();
                boot.background()
                    .spawn_loop(
                        PRUNE_LOOP_NAME,
                        LoopOptions::every(opts.prune_interval),
                        move |_tick| {
                            let w = prune_worker.clone();
                            Box::pin(async move {
                                let _ = w.prune().await?;
                                Ok(())
                            })
                        },
                    )
                    .map_err(|e| StartupError::of(Some(WORKER_MODULE_ID), None, e.to_string()))?;
            }
        }

        Ok(worker)
    }

    /// Returns the standalone dispatch target URL for `endpoint` (`""` for default endpoint).
    #[must_use]
    pub fn dispatch_target(&self, endpoint: &str) -> String {
        let clean = endpoint.trim();
        if clean.is_empty() {
            format!("http://{STANDALONE_TARGET_HOST}/dispatch")
        } else {
            format!("http://{STANDALONE_TARGET_HOST}/dispatch/{clean}")
        }
    }

    /// Registers a dispatch handler for `endpoint` (`""` for default endpoint).
    ///
    /// # Errors
    ///
    /// Returns an error if `endpoint` is already registered or the lock is poisoned.
    pub fn on_dispatch(
        &self,
        endpoint: &str,
        handler: OutboxDispatchHandler,
    ) -> Result<(), String> {
        let clean = endpoint.trim().to_owned();
        let mut table = self
            .inner
            .handlers
            .write()
            .map_err(|_| "outbox-worker lock poisoned".to_owned())?;
        if table.dispatch.contains_key(&clean) {
            return Err(format!(
                "outbox-worker: dispatch endpoint '{clean}' is already registered"
            ));
        }
        table.dispatch.insert(clean, handler);
        Ok(())
    }

    /// Registers an in-process event handler (exact type, trailing `*` prefix, or `*`).
    ///
    /// # Errors
    ///
    /// Returns an error if `pattern` is blank or the lock is poisoned.
    pub fn on_event(
        &self,
        pattern: impl Into<String>,
        handler: OutboxEventHandler,
    ) -> Result<(), String> {
        let pat = pattern.into();
        if pat.trim().is_empty() {
            return Err("outbox-worker: event pattern must not be blank".to_owned());
        }
        let mut table = self
            .inner
            .handlers
            .write()
            .map_err(|_| "outbox-worker lock poisoned".to_owned())?;
        table.events.push((pat, handler));
        Ok(())
    }

    /// Registers an optional handler for `AUDIT_LOG` rows.
    ///
    /// # Errors
    ///
    /// Returns an error if an audit handler is already registered or the lock is poisoned.
    pub fn on_audit(&self, handler: OutboxAuditHandler) -> Result<(), String> {
        let mut table = self
            .inner
            .handlers
            .write()
            .map_err(|_| "outbox-worker lock poisoned".to_owned())?;
        if table.audit.is_some() {
            return Err("outbox-worker: audit handler is already registered".to_owned());
        }
        table.audit = Some(handler);
        Ok(())
    }

    /// Registers a handler for `MAIL` rows. Until registered, `MAIL` rows are not claimed.
    ///
    /// # Errors
    ///
    /// Returns an error if a mail handler is already registered or the lock is poisoned.
    pub fn on_mail(&self, handler: OutboxMailHandler) -> Result<(), String> {
        let mut table = self
            .inner
            .handlers
            .write()
            .map_err(|_| "outbox-worker lock poisoned".to_owned())?;
        if table.mail.is_some() {
            return Err("outbox-worker: mail handler is already registered".to_owned());
        }
        table.mail = Some(handler);
        Ok(())
    }

    /// Claims up to `batch_size` due rows and delivers them with bounded `concurrency`.
    ///
    /// # Errors
    ///
    /// Returns a database error if the claim query fails.
    pub async fn poll_once(&self) -> Result<usize, sqlx::Error> {
        let types = self.active_types();
        let now = PgTimestamptz(self.inner.clock.now());
        let rows = sqlx::query(CLAIM_SQL)
            .bind(now)
            .bind(&types)
            .bind(self.inner.opts.batch_size)
            .fetch_all(self.inner.db.pool())
            .await?;

        let mut batch = Vec::with_capacity(rows.len());
        for row in rows {
            batch.push(ClaimedRow {
                id: row.try_get(0)?,
                row_type: row.try_get(1)?,
                message_group: row.try_get(2)?,
                payload: row.try_get(3)?,
                retry_count: i32::from(row.try_get::<i16, _>(4)?),
                client_id: row.try_get(5)?,
            });
        }
        let count = batch.len();
        if count == 0 {
            return Ok(0);
        }
        if self.inner.opts.concurrency == 1 || count == 1 {
            for row in batch {
                self.process_row(row).await;
            }
            return Ok(count);
        }
        let sem = Arc::new(Semaphore::new(self.inner.opts.concurrency));
        let futs = batch.into_iter().map(|row| {
            let worker = self.clone();
            let sem = Arc::clone(&sem);
            async move {
                if let Ok(_permit) = sem.acquire_owned().await {
                    worker.process_row(row).await;
                }
            }
        });
        let _ = join_all(futs).await;
        Ok(count)
    }

    /// Resets claimed `status = 9` rows whose lease expired back to `status = 0`.
    ///
    /// # Errors
    ///
    /// Returns a database error if the update fails.
    pub async fn recover_stuck(&self) -> Result<u64, sqlx::Error> {
        let now = self.inner.clock.now();
        let lease_sd = SignedDuration::try_from(self.inner.opts.lease)
            .unwrap_or_else(|_| SignedDuration::from_secs(300));
        let cutoff = now.checked_sub(lease_sd).unwrap_or(now);
        let res = sqlx::query(RECOVER_STUCK_SQL)
            .bind(PgTimestamptz(now))
            .bind(PgTimestamptz(cutoff))
            .execute(self.inner.db.pool())
            .await?;
        let n = res.rows_affected();
        if n > 0 {
            tracing::warn!(count = n, "outbox-worker: recovered stuck in-progress rows");
        }
        Ok(n)
    }

    /// Deletes up to 1000 handled (`status = 1`) rows older than `retention`.
    ///
    /// # Errors
    ///
    /// Returns a database error if the delete fails.
    pub async fn prune(&self) -> Result<u64, sqlx::Error> {
        if self.inner.opts.retention.is_zero() {
            return Ok(0);
        }
        let now = self.inner.clock.now();
        let ret_sd = SignedDuration::try_from(self.inner.opts.retention)
            .unwrap_or_else(|_| SignedDuration::from_secs(7 * 24 * 60 * 60));
        let cutoff = now.checked_sub(ret_sd).unwrap_or(now);
        let res = sqlx::query(PRUNE_HANDLED_SQL)
            .bind(PgTimestamptz(cutoff))
            .execute(self.inner.db.pool())
            .await?;
        Ok(res.rows_affected())
    }

    fn active_types(&self) -> Vec<String> {
        let has_mail = self.inner.handlers.read().is_ok_and(|t| t.mail.is_some());
        let mut types = vec![
            "DISPATCH_JOB".to_owned(),
            "EVENT".to_owned(),
            "AUDIT_LOG".to_owned(),
        ];
        if has_mail {
            types.push("MAIL".to_owned());
        }
        types
    }

    async fn process_row(&self, row: ClaimedRow) {
        match row.row_type.as_str() {
            "DISPATCH_JOB" => self.handle_dispatch(row).await,
            "EVENT" => self.handle_event(row).await,
            "AUDIT_LOG" => self.handle_audit(row).await,
            "MAIL" => self.handle_mail(row).await,
            other => {
                let msg = format!("unsupported outbox type: {other}");
                self.dead_letter(&row, &msg).await;
            }
        }
    }

    async fn handle_dispatch(&self, row: ClaimedRow) {
        let parsed: DispatchPayload = match serde_json::from_str(&row.payload) {
            Ok(p) => p,
            Err(e) => {
                self.dead_letter(&row, &format!("malformed dispatch payload: {e}"))
                    .await;
                return;
            }
        };
        if !parsed.expires_at.is_empty()
            && let Ok(exp) = parse_instant(&parsed.expires_at)
            && self.inner.clock.now() >= exp
        {
            self.dead_letter(&row, "EXPIRED").await;
            return;
        }
        let endpoint = extract_endpoint(&parsed.target_url);
        let handler = self
            .inner
            .handlers
            .read()
            .ok()
            .and_then(|t| t.dispatch.get(&endpoint).cloned());
        let Some(handler) = handler else {
            self.dead_letter(
                &row,
                &format!("no handler registered for dispatch endpoint '{endpoint}'"),
            )
            .await;
            return;
        };

        let client_str = first_non_empty(&parsed.client_code, &row.client_id);
        let cx = self.build_context(client_str, &parsed.correlation_id, &row.id);
        let delivery = OutboxDispatchDelivery {
            id: row.id.clone(),
            code: parsed.code,
            target_url: parsed.target_url,
            payload: parsed.payload,
            correlation_id: parsed.correlation_id,
            client_code: parsed.client_code,
            message_group: first_non_empty(&parsed.message_group, &row.message_group).to_owned(),
            retry_count: row.retry_count,
        };
        match handler(cx, delivery).await {
            Ok(OutboxDispatchResult::Ack) => self.complete(&row).await,
            Ok(OutboxDispatchResult::Defer { delay, reason }) => {
                let d = if delay.is_zero() {
                    self.inner.opts.base_backoff
                } else {
                    delay
                };
                self.defer_row(&row, d, &reason).await;
            }
            Ok(OutboxDispatchResult::Reject(reason)) => {
                let msg = if reason.is_empty() {
                    "rejected"
                } else {
                    reason.as_str()
                };
                self.dead_letter(&row, msg).await;
            }
            Err(err) => self.retry_or_dead_letter(&row, &err).await,
        }
    }

    async fn handle_event(&self, row: ClaimedRow) {
        let parsed: EventPayload = match serde_json::from_str(&row.payload) {
            Ok(p) => p,
            Err(e) => {
                self.dead_letter(&row, &format!("malformed event payload: {e}"))
                    .await;
                return;
            }
        };
        let matched: Vec<OutboxEventHandler> = self
            .inner
            .handlers
            .read()
            .map(|t| {
                t.events
                    .iter()
                    .filter(|(pat, _)| match_pattern(pat, &parsed.event_type))
                    .map(|(_, h)| Arc::clone(h))
                    .collect()
            })
            .unwrap_or_default();
        if matched.is_empty() {
            self.complete(&row).await;
            return;
        }
        let client_str = first_non_empty(&parsed.client_code, &row.client_id);
        let cx = self.build_context(client_str, &parsed.correlation_id, &row.id);
        let ev = OutboxEventDelivery {
            id: row.id.clone(),
            event_type: parsed.event_type,
            subject: parsed.subject,
            source: parsed.source,
            data: parsed.data,
            correlation_id: parsed.correlation_id,
            causation_id: parsed.causation_id,
            client_code: parsed.client_code,
            message_group: first_non_empty(&parsed.message_group, &row.message_group).to_owned(),
        };
        for h in matched {
            if let Err(err) = h(cx.clone(), ev.clone()).await {
                self.retry_or_dead_letter(&row, &err).await;
                return;
            }
        }
        self.complete(&row).await;
    }

    async fn handle_audit(&self, row: ClaimedRow) {
        let handler = self
            .inner
            .handlers
            .read()
            .ok()
            .and_then(|t| t.audit.clone());
        let Some(handler) = handler else {
            self.complete(&row).await;
            return;
        };
        let parsed: AuditPayload = match serde_json::from_str(&row.payload) {
            Ok(p) => p,
            Err(e) => {
                self.dead_letter(&row, &format!("malformed audit payload: {e}"))
                    .await;
                return;
            }
        };
        let client_str = first_non_empty(&parsed.client_code, &row.client_id);
        let cx = self.build_context(client_str, &parsed.correlation_id, &row.id);
        let ad = OutboxAuditDelivery {
            id: row.id.clone(),
            entity_type: parsed.entity_type,
            entity_id: parsed.entity_id,
            operation: parsed.operation,
            payload: parsed.operation_data,
            principal_id: parsed.principal_id,
            client_code: parsed.client_code,
        };
        if let Err(err) = handler(cx, ad).await {
            self.retry_or_dead_letter(&row, &err).await;
            return;
        }
        self.complete(&row).await;
    }

    async fn handle_mail(&self, row: ClaimedRow) {
        let handler = self.inner.handlers.read().ok().and_then(|t| t.mail.clone());
        let Some(handler) = handler else {
            self.defer_row(
                &row,
                self.inner.opts.base_backoff,
                "no mail handler registered",
            )
            .await;
            return;
        };
        if let Err(err) = handler(row.payload.clone()).await {
            self.retry_or_dead_letter(&row, &err).await;
            return;
        }
        self.complete(&row).await;
    }

    fn build_context(&self, client_str: &str, corr_str: &str, row_id: &str) -> Context {
        let client = ClientId::new(client_str).unwrap_or_else(|_| ClientId::platform());
        let mut cx = Context::new(client);
        if let Ok(pid) = PrincipalId::new(LOCAL_PRINCIPAL) {
            cx = cx.with_principal_of_kind(pid, PrincipalKind::Service);
        }
        if let Ok(corr) = CorrelationId::new(corr_str) {
            cx = cx.with_correlation(corr);
        } else if let Ok(corr) = CorrelationId::new(row_id) {
            cx = cx.with_correlation(corr);
        }
        if let Ok(cause) = CausationId::new(row_id) {
            cx = cx.with_causation(cause);
        }
        if let Ok(exec) = ExecutionId::new(row_id) {
            cx = cx.with_execution(exec);
        }
        if let Some(app) = &self.inner.app_code {
            cx = cx.with_application(app.clone());
        }
        cx
    }

    async fn complete(&self, row: &ClaimedRow) {
        let res = sqlx::query(MARK_HANDLED_SQL)
            .bind(&row.id)
            .bind(PgTimestamptz(self.inner.clock.now()))
            .execute(self.inner.db.pool())
            .await;
        if let Err(e) = res {
            tracing::error!(id = %row.id, error = %e, "outbox-worker: failed to mark row handled");
            return;
        }
        if let Ok(series) = self
            .inner
            .deliveries
            .labels(&[row.row_type.as_str(), "handled"])
        {
            series.inc();
        }
    }

    async fn defer_row(&self, row: &ClaimedRow, delay: Duration, reason: &str) {
        let now = self.inner.clock.now();
        let delay_sd =
            SignedDuration::try_from(delay).unwrap_or_else(|_| SignedDuration::from_secs(5));
        let next_at = now.checked_add(delay_sd).unwrap_or(now);
        let res = sqlx::query(MARK_RETRY_SQL)
            .bind(&row.id)
            .bind(PgTimestamptz(next_at))
            .bind(truncate(reason, 1000))
            .execute(self.inner.db.pool())
            .await;
        if let Err(e) = res {
            tracing::error!(id = %row.id, error = %e, "outbox-worker: failed to defer row");
            return;
        }
        if let Ok(series) = self
            .inner
            .deliveries
            .labels(&[row.row_type.as_str(), "deferred"])
        {
            series.inc();
        }
    }

    async fn retry_or_dead_letter(&self, row: &ClaimedRow, reason: &str) {
        if row.retry_count + 1 >= self.inner.opts.max_retries {
            self.dead_letter(row, reason).await;
            return;
        }
        let delay = self.backoff_delay(row.retry_count);
        self.defer_row(row, delay, reason).await;
    }

    async fn dead_letter(&self, row: &ClaimedRow, reason: &str) {
        let res = sqlx::query(MARK_DEAD_LETTER_SQL)
            .bind(&row.id)
            .bind(PgTimestamptz(self.inner.clock.now()))
            .bind(truncate(reason, 1000))
            .execute(self.inner.db.pool())
            .await;
        if let Err(e) = res {
            tracing::error!(id = %row.id, error = %e, "outbox-worker: failed to dead-letter row");
            return;
        }
        if let Ok(series) = self
            .inner
            .deliveries
            .labels(&[row.row_type.as_str(), "dead_letter"])
        {
            series.inc();
        }
        tracing::warn!(
            id = %row.id,
            row_type = %row.row_type,
            reason = truncate(reason, 200),
            "outbox-worker: dead-lettered row"
        );
    }

    fn backoff_delay(&self, attempt: i32) -> Duration {
        let mut delay = self.inner.opts.base_backoff;
        let max_d = self.inner.opts.max_backoff;
        for _ in 0..attempt.max(0) {
            delay = delay.saturating_mul(2).min(max_d);
            if delay >= max_d {
                break;
            }
        }
        delay
    }
}

struct ClaimedRow {
    id: String,
    row_type: String,
    message_group: String,
    payload: String,
    retry_count: i32,
    client_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DispatchPayload {
    #[serde(default)]
    code: String,
    #[serde(default)]
    target_url: String,
    #[serde(default)]
    payload: String,
    #[serde(default)]
    correlation_id: String,
    #[serde(default)]
    client_code: String,
    #[serde(default)]
    message_group: String,
    #[serde(default)]
    expires_at: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EventPayload {
    #[serde(default, rename = "type")]
    event_type: String,
    #[serde(default)]
    subject: String,
    #[serde(default)]
    source: String,
    #[serde(default)]
    data: String,
    #[serde(default)]
    correlation_id: String,
    #[serde(default)]
    causation_id: String,
    #[serde(default)]
    client_code: String,
    #[serde(default)]
    message_group: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuditPayload {
    #[serde(default)]
    entity_type: String,
    #[serde(default)]
    entity_id: String,
    #[serde(default)]
    operation: String,
    #[serde(default)]
    operation_data: String,
    #[serde(default)]
    principal_id: String,
    #[serde(default)]
    client_code: String,
    #[serde(default)]
    correlation_id: String,
}

fn extract_endpoint(target_url: &str) -> String {
    let Ok(u) = Url::parse(target_url) else {
        return String::new();
    };
    let p = u.path().trim_end_matches('/');
    p.rsplit_once("/dispatch/")
        .map_or_else(String::new, |(_, ep)| ep.to_owned())
}

fn match_pattern(pattern: &str, event_type: &str) -> bool {
    if pattern == "*" {
        return true;
    }
    if let Some(prefix) = pattern.strip_suffix('*') {
        return event_type.starts_with(prefix);
    }
    pattern == event_type
}

fn first_non_empty<'a>(a: &'a str, b: &'a str) -> &'a str {
    if !a.is_empty() { a } else { b }
}

fn truncate(s: &str, max_chars: usize) -> &str {
    match s.char_indices().nth(max_chars) {
        Some((idx, _)) => &s[..idx],
        None => s,
    }
}
