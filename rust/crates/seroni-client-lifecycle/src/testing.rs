//! Deterministic in-process test platform for `seroni-client-lifecycle`
//! (`docs/contracts/tenant-lifecycle.md` §15, matching Go `clientlifecycletest`).
//!
//! Drive client lifecycle transitions in tests without manual row inserts:
//!
//! - [`ClientLifecycleTestPlatform::serve`], [`suspend`](ClientLifecycleTestPlatform::suspend),
//!   [`deactivate`](ClientLifecycleTestPlatform::deactivate),
//!   [`disable`](ClientLifecycleTestPlatform::disable),
//!   [`delete`](ClientLifecycleTestPlatform::delete),
//!   [`offboard`](ClientLifecycleTestPlatform::offboard), and
//!   [`cancel_offboarding`](ClientLifecycleTestPlatform::cancel_offboarding) update the platform
//!   truth and queue announcements.
//! - [`ClientLifecycleTestPlatform::run`] delivers queued announcements and every due
//!   `outbox_messages` dispatch job targeting `/dispatch/long-runs` or
//!   `/dispatch/client-lifecycle` until none are due.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fmt;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use jiff::{SignedDuration, Timestamp};
use serde::Deserialize;
use seroni_core::{
    BoxFuture, ClientId, Clock, Context, CorrelationId, PrincipalId, StartupError, parse_instant,
};
use seroni_db::Db;
use seroni_longrun::{Delivery, ENDPOINT_NAME as LONGRUN_ENDPOINT, LongRuns};
use sqlx::{PgPool, Row};

use crate::module::{ClientRegistry, LifecycleError};
use crate::receiver::ENDPOINT_NAME;
use crate::runs::LifecycleJob;
use crate::source::{
    ClaimAnswer, PLATFORM_ACTIVE, PLATFORM_INACTIVE, PLATFORM_SUSPENDED, PlatformOffboarding,
    PlatformSource, PlatformState, PurgeProof, SourceError,
};

/// Service principal id used by [`ClientLifecycleTestPlatform`] deliveries.
pub const SERVICE_PRINCIPAL: &str = "svc_clientlifecycletest";

const MAX_DELIVERIES: usize = 10_000;

/// Purge completion report received by [`ClientLifecycleTestPlatform`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TestReport {
    /// Client code.
    pub client: ClientId,
    /// Platform offboarding id (`cof_...`).
    pub offboarding_id: String,
    /// Reported purge instants.
    pub proof: PurgeProof,
    /// When the platform recorded the report.
    pub reported_at: Timestamp,
}

#[derive(Clone)]
struct TestClientEntry {
    state: PlatformState,
    gone: bool,
    offboarding_id: Option<String>,
}

#[derive(Clone)]
struct TestOffboarding {
    claimed_at: Option<Timestamp>,
    reported_at: Option<Timestamp>,
    cancelled: bool,
    closed: bool,
}

struct PlatformStateInner {
    clock: Arc<dyn Clock>,
    clients: HashMap<ClientId, TestClientEntry>,
    by_id: HashMap<String, ClientId>,
    offboardings: HashMap<String, TestOffboarding>,
    revision: i64,
    seq: u64,
    announce: VecDeque<String>,
    unreachable: bool,
    claims: Vec<String>,
    reports: Vec<TestReport>,
}

struct TestPlatformSource {
    state: Arc<Mutex<PlatformStateInner>>,
}

impl PlatformSource for TestPlatformSource {
    fn list(&self) -> BoxFuture<'_, Result<Vec<PlatformState>, SourceError>> {
        Box::pin(async move {
            let guard = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if guard.unreachable {
                return Err(SourceError::unavailable(
                    "clientlifecycletest: the platform cannot be reached",
                ));
            }
            let mut out: Vec<PlatformState> = guard
                .clients
                .values()
                .filter(|c| !c.gone)
                .map(|c| c.state.clone())
                .collect();
            out.sort_by(|a, b| a.platform_id.cmp(&b.platform_id));
            Ok(out)
        })
    }

    fn one<'a>(
        &'a self,
        platform_id: &'a str,
    ) -> BoxFuture<'a, Result<Option<PlatformState>, SourceError>> {
        Box::pin(async move {
            let guard = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if guard.unreachable {
                return Err(SourceError::unavailable(
                    "clientlifecycletest: the platform cannot be reached",
                ));
            }
            let Some(code) = guard.by_id.get(platform_id) else {
                return Ok(None);
            };
            let Some(entry) = guard.clients.get(code) else {
                return Ok(None);
            };
            if entry.gone || entry.state.platform_id != platform_id {
                return Ok(None);
            }
            Ok(Some(entry.state.clone()))
        })
    }

    fn claim<'a>(
        &'a self,
        offboarding_id: &'a str,
    ) -> BoxFuture<'a, Result<ClaimAnswer, SourceError>> {
        Box::pin(async move {
            let mut guard = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if guard.unreachable {
                return Err(SourceError::unavailable(
                    "clientlifecycletest: the platform cannot be reached",
                ));
            }
            let now = guard.clock.now();
            let Some(off) = guard.offboardings.get_mut(offboarding_id) else {
                return Ok(ClaimAnswer::Unknown);
            };
            if off.cancelled {
                return Ok(ClaimAnswer::Cancelled);
            }
            let newly_claimed = if off.claimed_at.is_none() {
                off.claimed_at = Some(now);
                true
            } else {
                false
            };
            if newly_claimed {
                guard.claims.push(offboarding_id.to_owned());
                guard.revision += 1;
                let rev = guard.revision;
                for entry in guard.clients.values_mut() {
                    if entry.offboarding_id.as_deref() == Some(offboarding_id) {
                        if let Some(ref mut po) = entry.state.offboarding {
                            po.claimed_at = Some(now);
                        }
                        entry.state.revision = rev;
                    }
                }
            }
            Ok(ClaimAnswer::Accepted)
        })
    }

    fn report<'a>(
        &'a self,
        offboarding_id: &'a str,
        proof: &'a PurgeProof,
    ) -> BoxFuture<'a, Result<Timestamp, SourceError>> {
        Box::pin(async move {
            let mut guard = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if guard.unreachable {
                return Err(SourceError::unavailable(
                    "clientlifecycletest: the platform cannot be reached",
                ));
            }
            let now = guard.clock.now();
            let Some(off) = guard.offboardings.get_mut(offboarding_id) else {
                return Err(SourceError::protocol("404 OFFBOARDING_NOT_FOUND"));
            };
            if off.claimed_at.is_none() {
                return Err(SourceError::protocol("409 OFFBOARDING_NOT_CLAIMED"));
            }
            if let Some(already) = off.reported_at {
                return Ok(already);
            }
            off.reported_at = Some(now);
            off.closed = true;

            let mut reported_clients = Vec::new();
            for (code, entry) in &mut guard.clients {
                if entry.offboarding_id.as_deref() == Some(offboarding_id) {
                    entry.gone = true;
                    entry.offboarding_id = None;
                    entry.state.offboarding = None;
                    reported_clients.push((code.clone(), entry.state.platform_id.clone()));
                }
            }
            for (code, pid) in reported_clients {
                guard.revision += 1;
                guard.reports.push(TestReport {
                    client: code,
                    offboarding_id: offboarding_id.to_owned(),
                    proof: proof.clone(),
                    reported_at: now,
                });
                guard.announce.push_back(pid);
            }
            Ok(now)
        })
    }
}

/// Deterministic in-process stand-in for the FlowCatalyst platform (contract §15).
pub struct ClientLifecycleTestPlatform {
    registry: ClientRegistry,
    runs: LongRuns,
    db: Db,
    clock: Arc<dyn Clock>,
    state: Arc<Mutex<PlatformStateInner>>,
    source: Arc<dyn PlatformSource>,
    done: HashSet<String>,
    not_before: HashMap<String, Timestamp>,
}

impl fmt::Debug for ClientLifecycleTestPlatform {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ClientLifecycleTestPlatform")
            .field("done_jobs", &self.done.len())
            .finish_non_exhaustive()
    }
}

impl ClientLifecycleTestPlatform {
    /// Returns the synthetic `client-lifecycle` dispatch endpoint URL for `application`.
    #[must_use]
    pub fn target(application: &str) -> String {
        format!("https://{application}.test/fc/dispatch/{ENDPOINT_NAME}")
    }

    /// Returns the synthetic `long-runs` dispatch endpoint URL for `application`.
    #[must_use]
    pub fn longrun_target(application: &str) -> String {
        format!("https://{application}.test/fc/dispatch/{LONGRUN_ENDPOINT}")
    }

    /// Creates a test platform for `application`, connects `registry` to it, and configures
    /// `runs.deliver_to` (unless `runs` uses local delivery).
    ///
    /// # Errors
    ///
    /// Returns [`StartupError`] if `registry` is static or `application` is invalid.
    pub fn new(
        registry: ClientRegistry,
        runs: LongRuns,
        db: Db,
        clock: Arc<dyn Clock>,
        application: &str,
    ) -> Result<Self, StartupError> {
        let state = Arc::new(Mutex::new(PlatformStateInner {
            clock: Arc::clone(&clock),
            clients: HashMap::new(),
            by_id: HashMap::new(),
            offboardings: HashMap::new(),
            revision: 0,
            seq: 0,
            announce: VecDeque::new(),
            unreachable: false,
            claims: Vec::new(),
            reports: Vec::new(),
        }));
        let source: Arc<dyn PlatformSource> = Arc::new(TestPlatformSource {
            state: Arc::clone(&state),
        });
        registry.connect_platform(Arc::clone(&source), application, &Self::target(application))?;
        if !runs.delivers_locally() {
            runs.deliver_to(application, &Self::longrun_target(application))?;
        }
        Ok(Self {
            registry,
            runs,
            db,
            clock,
            state,
            source,
            done: HashSet::new(),
            not_before: HashMap::new(),
        })
    }

    /// Returns the underlying [`PlatformSource`] (for tests wiring [`crate::serve_client_lifecycle`]).
    #[must_use]
    pub fn source(&self) -> Arc<dyn PlatformSource> {
        Arc::clone(&self.source)
    }

    /// Toggles simulated platform unreachability.
    pub fn unreachable(&self, on: bool) {
        let mut guard = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        guard.unreachable = on;
    }

    fn change(
        &self,
        code: &ClientId,
        f: impl FnOnce(&mut PlatformStateInner, &mut TestClientEntry),
    ) -> String {
        let mut guard = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        let now = guard.clock.now();
        let needs_new = guard.clients.get(code).is_none_or(|c| c.gone);
        if needs_new {
            guard.seq += 1;
            let id = format!("clt_{:013}", guard.seq);
            let entry = TestClientEntry {
                state: PlatformState {
                    platform_id: id.clone(),
                    client: Some(code.clone()),
                    status: PLATFORM_ACTIVE.to_owned(),
                    enabled: false,
                    entitled_at: Some(now),
                    offboarding: None,
                    revision: 0,
                },
                gone: false,
                offboarding_id: None,
            };
            guard.clients.insert(code.clone(), entry);
            guard.by_id.insert(id, code.clone());
        }
        let mut entry = guard
            .clients
            .remove(code)
            .unwrap_or_else(|| TestClientEntry {
                state: PlatformState::gone("", Some(code.clone())),
                gone: false,
                offboarding_id: None,
            });
        f(&mut guard, &mut entry);
        guard.revision += 1;
        entry.state.revision = guard.revision;
        let pid = entry.state.platform_id.clone();
        guard.clients.insert(code.clone(), entry);
        guard.announce.push_back(pid.clone());
        pid
    }

    /// Marks `code` as `ACTIVE` and entitled; creates a new platform id if new or previously deleted.
    pub fn serve(&self, code: &ClientId) -> String {
        self.change(code, |_, entry| {
            entry.state.status = PLATFORM_ACTIVE.to_owned();
            entry.state.enabled = true;
        })
    }

    /// Sets `code`'s platform status to `SUSPENDED`.
    pub fn suspend(&self, code: &ClientId) -> String {
        self.change(code, |_, entry| {
            entry.state.status = PLATFORM_SUSPENDED.to_owned();
        })
    }

    /// Sets `code`'s platform status to `INACTIVE`.
    pub fn deactivate(&self, code: &ClientId) -> String {
        self.change(code, |_, entry| {
            entry.state.status = PLATFORM_INACTIVE.to_owned();
        })
    }

    /// Disables the application entitlement for `code`.
    pub fn disable(&self, code: &ClientId) -> String {
        self.change(code, |_, entry| {
            entry.state.enabled = false;
        })
    }

    /// Deletes `code` from the platform (404 / omitted from listing).
    pub fn delete(&self, code: &ClientId) {
        let mut guard = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        let Some(entry) = guard.clients.get_mut(code) else {
            return;
        };
        if entry.gone {
            return;
        }
        entry.gone = true;
        let pid = entry.state.platform_id.clone();
        guard.revision += 1;
        guard.announce.push_back(pid);
    }

    /// Undoes [`Self::delete`]: the platform knows the client again, under its id and at the revision
    /// it had. So it is when the application's service account could not reach the client for a while.
    pub fn restore(&self, code: &ClientId) {
        let mut guard = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        let Some(entry) = guard.clients.get_mut(code) else {
            return;
        };
        if !entry.gone {
            return;
        }
        entry.gone = false;
        let pid = entry.state.platform_id.clone();
        guard.announce.push_back(pid);
    }

    /// Announces an offboarding for `code` with deadline `offboard_date`, returning its `cof_...` id.
    pub fn offboard(&self, code: &ClientId, offboard_date: Timestamp) -> String {
        let mut off_id = String::new();
        self.change(code, |guard, entry| {
            guard.seq += 1;
            let id = format!("cof_{:013}", guard.seq);
            let announced_at = guard.clock.now();
            guard.offboardings.insert(
                id.clone(),
                TestOffboarding {
                    claimed_at: None,
                    reported_at: None,
                    cancelled: false,
                    closed: false,
                },
            );
            entry.offboarding_id = Some(id.clone());
            entry.state.offboarding = Some(PlatformOffboarding {
                id: id.clone(),
                announced_at,
                offboard_date,
                claimed_at: None,
            });
            off_id = id;
        });
        off_id
    }

    /// Cancels `code`'s open offboarding if not yet claimed; returns `true` when cancelled.
    pub fn cancel_offboarding(&self, code: &ClientId) -> bool {
        {
            let guard = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            let Some(entry) = guard.clients.get(code) else {
                return false;
            };
            let Some(ref off_id) = entry.offboarding_id else {
                return false;
            };
            let Some(off) = guard.offboardings.get(off_id) else {
                return false;
            };
            if off.claimed_at.is_some() {
                return false;
            }
        }
        self.change(code, |guard, entry| {
            if let Some(off_id) = entry.offboarding_id.take()
                && let Some(off) = guard.offboardings.get_mut(&off_id)
            {
                off.cancelled = true;
                off.closed = true;
            }
            entry.state.offboarding = None;
        });
        true
    }

    /// Discards all queued announcements (simulating lost deliveries for reconcile/recheck tests).
    pub fn drop_announcements(&self) {
        let mut guard = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        guard.announce.clear();
    }

    /// Returns all offboarding ids claimed by the application, in order.
    #[must_use]
    pub fn claims(&self) -> Vec<String> {
        self.state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .claims
            .clone()
    }

    /// Returns all purge completion reports received by the platform, in order.
    #[must_use]
    pub fn reports(&self) -> Vec<TestReport> {
        self.state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .reports
            .clone()
    }

    /// Delivers queued announcements to [`ClientRegistry::announced`] in order.
    ///
    /// A deferred announcement stops delivery and stays queued.
    ///
    /// # Errors
    ///
    /// Returns [`LifecycleError`] on unexpected delivery failure.
    pub async fn announce(&self) -> Result<usize, LifecycleError> {
        let mut count = 0;
        loop {
            let next_id = {
                let guard = self.state.lock().unwrap_or_else(PoisonError::into_inner);
                guard.announce.front().cloned()
            };
            let Some(platform_id) = next_id else {
                return Ok(count);
            };
            let disp = self
                .registry
                .announced(&service_base_context(), &platform_id)
                .await?;
            if disp.retry_in.is_some() {
                return Ok(count);
            }
            let mut guard = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            let _ = guard.announce.pop_front();
            count += 1;
        }
    }

    /// Delivers queued announcements and every due dispatch job of `seroni-longrun` and
    /// `seroni-client-lifecycle` from `outbox_messages` until no due jobs remain.
    ///
    /// # Errors
    ///
    /// Returns [`LifecycleError`] on delivery failure or if deliveries exceed 10,000.
    pub async fn run(&mut self) -> Result<usize, LifecycleError> {
        let mut count = self.announce().await?;
        let lr_suffix = format!("/dispatch/{LONGRUN_ENDPOINT}");
        let cl_suffix = format!("/dispatch/{ENDPOINT_NAME}");

        while count < MAX_DELIVERIES {
            // Also drain any announcements queued by a purge report during the loop.
            let ann = self.announce().await?;
            count += ann;

            let rows = read_outbox_jobs(self.db.pool(), |target| {
                target.ends_with(&lr_suffix) || target.ends_with(&cl_suffix)
            })
            .await
            .map_err(LifecycleError::Database)?;

            let now = self.clock.now();
            let due = rows.into_iter().find(|r| {
                !self.done.contains(&r.id)
                    && r.scheduled_for.is_none_or(|t| t <= now)
                    && self.not_before.get(&r.id).is_none_or(|&t| t <= now)
            });
            let Some(row) = due else {
                return Ok(count);
            };

            let retry = self.deliver_row(&row, &lr_suffix).await?;
            if let Some(delay) = retry {
                let sd = SignedDuration::try_from(delay).unwrap_or_default();
                let next_at = now.checked_add(sd).unwrap_or(now);
                self.not_before.insert(row.id, next_at);
            } else {
                self.done.insert(row.id.clone());
                self.not_before.remove(&row.id);
            }
            count += 1;
        }
        Err(LifecycleError::Internal(
            "clientlifecycletest: the deliveries did not come to rest".to_owned(),
        ))
    }

    async fn deliver_row(
        &self,
        row: &OutboxRow,
        lr_suffix: &str,
    ) -> Result<Option<Duration>, LifecycleError> {
        let client = ClientId::new(&row.client_code).map_err(|e| {
            LifecycleError::Internal(format!(
                "clientlifecycletest: outbox row {} invalid client '{}': {e}",
                row.id, row.client_code
            ))
        })?;
        #[expect(clippy::expect_used, reason = "SERVICE_PRINCIPAL is valid")]
        let principal = PrincipalId::new(SERVICE_PRINCIPAL).expect("valid test principal");
        let mut cx = Context::service(client, principal);
        if let Ok(corr) = CorrelationId::new(&row.correlation_id) {
            cx = cx.with_correlation(corr);
        }

        if row.target_url.ends_with(lr_suffix) {
            let delivery: Delivery = serde_json::from_str(&row.payload)
                .map_err(|e| LifecycleError::Internal(format!("invalid long-run payload: {e}")))?;
            let disp = self
                .runs
                .deliver(&cx, delivery)
                .await
                .map_err(|e| LifecycleError::Internal(e.to_string()))?;
            Ok(disp.retry_in)
        } else {
            let job: LifecycleJob = serde_json::from_str(&row.payload).map_err(|e| {
                LifecycleError::Internal(format!("invalid lifecycle job payload: {e}"))
            })?;
            let disp = self.registry.deliver(&cx, &job).await?;
            Ok(disp.retry_in)
        }
    }
}

fn service_base_context() -> Context {
    #[expect(clippy::expect_used, reason = "SERVICE_PRINCIPAL is valid")]
    let principal = PrincipalId::new(SERVICE_PRINCIPAL).expect("valid test principal");
    Context::service(ClientId::platform(), principal)
}

struct OutboxRow {
    id: String,
    target_url: String,
    client_code: String,
    correlation_id: String,
    payload: String,
    scheduled_for: Option<Timestamp>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BatchItem {
    #[serde(default)]
    target_url: String,
    #[serde(default)]
    payload: String,
    #[serde(default)]
    correlation_id: String,
    #[serde(default)]
    client_code: String,
    #[serde(default)]
    scheduled_for: Option<String>,
}

async fn read_outbox_jobs(
    pool: &PgPool,
    keep_target: impl Fn(&str) -> bool,
) -> Result<Vec<OutboxRow>, String> {
    let rows = sqlx::query(
        "SELECT id, payload FROM outbox_messages WHERE type = 'DISPATCH_JOB' ORDER BY id",
    )
    .fetch_all(pool)
    .await
    .map_err(|e| format!("read outbox dispatch jobs: {e}"))?;

    let mut out = Vec::new();
    for row in rows {
        let id: String = row.try_get("id").map_err(|e| format!("id: {e}"))?;
        let raw: String = row
            .try_get("payload")
            .map_err(|e| format!("payload: {e}"))?;
        let item: BatchItem =
            serde_json::from_str(&raw).map_err(|e| format!("outbox row {id}: {e}"))?;
        if !keep_target(&item.target_url) {
            continue;
        }
        let scheduled_for = match item.scheduled_for.as_deref().filter(|s| !s.is_empty()) {
            Some(text) => Some(
                parse_instant(text)
                    .map_err(|e| format!("outbox row {id}: scheduledFor '{text}': {e}"))?,
            ),
            None => None,
        };
        out.push(OutboxRow {
            id,
            target_url: item.target_url,
            client_code: item.client_code,
            correlation_id: item.correlation_id,
            payload: item.payload,
            scheduled_for,
        });
    }
    Ok(out)
}
