//! Request & delivery client-lifecycle gates and active-client registry queries
//! (`docs/contracts/tenant-lifecycle.md` §§4.4, 7, 8).

use std::fmt::Display;
use std::future::Future;
use std::sync::{Arc, PoisonError};
use std::time::Duration;

use jiff::SignedDuration;
use seroni_core::{BoxFuture, ClientId, ClientResult, Context, each_client};
use seroni_http::{ClientGate, HttpError};
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

use crate::module::{CachedRow, ClientRegistry, LifecycleError, MAX_CACHE_ENTRIES};
use crate::state::{Client, ClientState};
use crate::store::{read_row, select_active};

/// HTTP/dispatch refusal code when a client is in `ONBOARDING` (`503`, `Retry-After: 5`).
pub const CODE_NOT_READY: &str = "CLIENT_NOT_READY";
/// HTTP/dispatch refusal code when a client is `SUSPENDED` or `OFFBOARDING` (`403`).
pub const CODE_SUSPENDED: &str = "CLIENT_SUSPENDED";
/// HTTP/dispatch refusal code when a client is `PURGING` or `PURGED` (`403`).
pub const CODE_CLOSED: &str = "CLIENT_CLOSED";
/// HTTP/dispatch refusal code when a client has no registry row (`403`).
pub const CODE_NOT_SERVED: &str = "CLIENT_NOT_SERVED";

/// `Retry-After` duration for `503 CLIENT_NOT_READY` (5 seconds).
pub const NOT_READY_RETRY: Duration = Duration::from_secs(5);
/// Dispatch defer delay for a client in `ONBOARDING` (30 seconds).
pub const ONBOARDING_DEFER: Duration = Duration::from_secs(30);
/// Dispatch defer delay for an unknown client when the platform could not be asked (1 minute).
pub const UNKNOWN_DEFER: Duration = Duration::from_secs(60);

/// Pure HTTP gate refusal returned by [`http_verdict`] (`docs/contracts/tenant-lifecycle.md` §8).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpRefusal {
    /// HTTP status code (`403` or `503`).
    pub status: u16,
    /// Stable error code (`CLIENT_NOT_READY`, `CLIENT_SUSPENDED`, `CLIENT_CLOSED`, `CLIENT_NOT_SERVED`).
    pub code: &'static str,
    /// Caller-safe message (never names a platform suspension reason).
    pub message: &'static str,
    /// Optional `Retry-After` delay (`5s` for `CLIENT_NOT_READY`).
    pub retry_after: Option<Duration>,
}

impl HttpRefusal {
    /// Converts this refusal into a framework [`HttpError`] with `Retry-After` when set.
    #[must_use]
    pub fn into_http_error(self) -> HttpError {
        let mut err = HttpError::new(self.status, self.code, self.message);
        if let Some(delay) = self.retry_after {
            err = err.with_header("Retry-After", delay.as_secs().max(1).to_string());
        }
        err
    }

    /// `503 CLIENT_NOT_READY` with `Retry-After: 5`.
    #[must_use]
    pub const fn not_ready() -> Self {
        Self {
            status: 503,
            code: CODE_NOT_READY,
            message: "This client is being set up. Try again shortly.",
            retry_after: Some(NOT_READY_RETRY),
        }
    }

    /// `403 CLIENT_SUSPENDED`.
    #[must_use]
    pub const fn suspended() -> Self {
        Self {
            status: 403,
            code: CODE_SUSPENDED,
            message: "This client is not available.",
            retry_after: None,
        }
    }

    /// `403 CLIENT_CLOSED`.
    #[must_use]
    pub const fn closed() -> Self {
        Self {
            status: 403,
            code: CODE_CLOSED,
            message: "This client is closed.",
            retry_after: None,
        }
    }

    /// `403 CLIENT_NOT_SERVED`.
    #[must_use]
    pub const fn not_served() -> Self {
        Self {
            status: 403,
            code: CODE_NOT_SERVED,
            message: "This application does not serve this client.",
            retry_after: None,
        }
    }
}

/// Evaluates the HTTP gate for a client that has a registry row (`conformance/client-lifecycle/gate.json`).
///
/// Returns `None` when the request is served, or `Some(HttpRefusal)` when refused.
#[must_use]
pub const fn http_verdict(
    state: ClientState,
    operator: bool,
    open_to_held: bool,
) -> Option<HttpRefusal> {
    match state {
        ClientState::Active => None,
        ClientState::Onboarding => Some(HttpRefusal::not_ready()),
        ClientState::Suspended | ClientState::Offboarding => {
            if operator || open_to_held {
                None
            } else {
                Some(HttpRefusal::suspended())
            }
        }
        ClientState::Purging | ClientState::Purged => Some(HttpRefusal::closed()),
    }
}

/// Dispatch delivery admission decision (`docs/contracts/tenant-lifecycle.md` §8).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Admission {
    /// Run the delivery handler.
    Admit,
    /// Defer the delivery for `Duration`.
    Hold(Duration),
    /// Acknowledge and drop without running (client is `PURGING` or `PURGED`).
    Drop,
    /// Permanently reject (`422`): the platform confirmed this application does not serve the client.
    Refuse(String),
}

/// Evaluates the dispatch gate for a client that has a registry row (`conformance/client-lifecycle/gate.json`).
///
/// Returns `(admission, refusal_code)` where `refusal_code` is `None` when admitted.
#[must_use]
pub const fn dispatch_verdict(
    state: ClientState,
    suspended_defer: Duration,
) -> (Admission, Option<&'static str>) {
    match state {
        ClientState::Active => (Admission::Admit, None),
        ClientState::Onboarding => (Admission::Hold(ONBOARDING_DEFER), Some(CODE_NOT_READY)),
        ClientState::Suspended | ClientState::Offboarding => {
            (Admission::Hold(suspended_defer), Some(CODE_SUSPENDED))
        }
        ClientState::Purging | ClientState::Purged => (Admission::Drop, Some(CODE_CLOSED)),
    }
}

impl ClientRegistry {
    /// Reads a client's registry row through the per-client TTL cache (`client-lifecycle.cache-ttl`).
    ///
    /// Returns `Ok(None)` when the registry has no row for `client`.
    ///
    /// # Errors
    ///
    /// Returns [`LifecycleError::Database`] on database failure.
    pub async fn state(&self, client: &ClientId) -> Result<Option<Client>, LifecycleError> {
        let now = self.inner.clock.now();
        let ttl = SignedDuration::try_from(self.inner.cache_ttl).unwrap_or_default();
        {
            let guard = self
                .inner
                .cache
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if let Some(entry) = guard.get(client)
                && now.duration_since(entry.at) < ttl
            {
                return Ok(entry.client.clone());
            }
        }

        let found = read_row(self.inner.db.pool(), client)
            .await
            .map_err(LifecycleError::Database)?
            .map(|(c, _)| c);

        let mut guard = self
            .inner
            .cache
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if guard.len() >= MAX_CACHE_ENTRIES {
            guard.retain(|_, v| now.duration_since(v.at) < ttl);
            if guard.len() >= MAX_CACHE_ENTRIES {
                guard.clear();
            }
        }
        guard.insert(
            client.clone(),
            CachedRow {
                client: found.clone(),
                at: now,
            },
        );
        Ok(found)
    }

    /// Drops `client`'s cached row immediately on this replica.
    pub(crate) fn forget(&self, client: &ClientId) {
        let mut guard = self
            .inner
            .cache
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        guard.remove(client);
    }

    /// Lists every client code currently in state `ACTIVE`, in lexicographical code order
    /// (the one deliberate non-client-scoped query of core contract §3a).
    ///
    /// # Errors
    ///
    /// Returns [`LifecycleError::Database`] on database failure.
    pub async fn active(&self) -> Result<Vec<ClientId>, LifecycleError> {
        select_active(self.inner.db.pool())
            .await
            .map_err(LifecycleError::Database)
    }

    /// Narrows `clients` to those currently in state `ACTIVE`, preserving input order.
    ///
    /// # Errors
    ///
    /// Returns [`LifecycleError::Database`] on database failure.
    pub async fn only_active(&self, clients: &[ClientId]) -> Result<Vec<ClientId>, LifecycleError> {
        let active = self.active().await?;
        Ok(clients
            .iter()
            .filter(|c| active.binary_search(c).is_ok())
            .cloned()
            .collect())
    }

    /// Runs `task` sequentially for every `ACTIVE` client (`Self::active` followed by
    /// [`seroni_core::each_client`]).
    ///
    /// # Errors
    ///
    /// Returns [`LifecycleError::Database`] if active clients cannot be queried.
    pub async fn each<R, E, F, Fut>(
        &self,
        base: &Context,
        stop: &CancellationToken,
        task: F,
    ) -> Result<Vec<ClientResult<R, E>>, LifecycleError>
    where
        E: Display,
        F: FnMut(Context) -> Fut,
        Fut: Future<Output = Result<R, E>>,
    {
        let clients = self.active().await?;
        Ok(each_client(base, clients, stop, task).await)
    }

    /// Evaluates the HTTP request gate for `cx` (contract §8).
    ///
    /// - `_platform` is never gated (`Ok(())`).
    /// - `ONBOARDING` returns `503 CLIENT_NOT_READY` with `Retry-After: 5`.
    /// - `SUSPENDED` and `OFFBOARDING` return `403 CLIENT_SUSPENDED` unless `open_to_held` is
    ///   `true` or `cx.is_platform_operator()` is `true`.
    /// - `PURGING` and `PURGED` always return `403 CLIENT_CLOSED`.
    /// - Unknown clients (no row) trigger a rate-limited platform recheck (`unknown-recheck`) and
    ///   return `503 CLIENT_NOT_READY` if onboarding started, else `403 CLIENT_NOT_SERVED`.
    ///
    /// # Errors
    ///
    /// Returns [`HttpError`] when the client is refused or the database is unavailable.
    pub async fn check(&self, cx: &Context, open_to_held: bool) -> Result<(), HttpError> {
        let client = cx.client();
        if client.is_platform() {
            return Ok(());
        }
        let found = self
            .state(client)
            .await
            .map_err(|_| HttpError::internal())?;
        let Some(row) = found else {
            if self.recheck(cx, client).await {
                let refusal = HttpRefusal::not_ready();
                self.inner.inc_refused("http", refusal.code);
                return Err(refusal.into_http_error());
            }
            let refusal = HttpRefusal::not_served();
            self.inner.inc_refused("http", refusal.code);
            return Err(refusal.into_http_error());
        };
        if let Some(refusal) = http_verdict(row.state, cx.is_platform_operator(), open_to_held) {
            self.inner.inc_refused("http", refusal.code);
            return Err(refusal.into_http_error());
        }
        Ok(())
    }

    /// Returns a [`ClientGate`] handle suitable for [`seroni_http::Router::client_gate`] and
    /// `seroni_auth::AuthService::gate_clients`.
    #[must_use]
    pub fn gate(&self) -> Arc<dyn ClientGate> {
        Arc::new(self.clone())
    }

    /// Evaluates the dispatch delivery gate for `cx` (contract §8).
    ///
    /// `_platform` is never gated (`Admission::Admit`).
    ///
    /// # Errors
    ///
    /// Returns [`LifecycleError::Database`] on database failure.
    pub async fn admit(&self, cx: &Context) -> Result<Admission, LifecycleError> {
        let client = cx.client();
        if client.is_platform() {
            return Ok(Admission::Admit);
        }
        let found = self.state(client).await?;
        let Some(row) = found else {
            let (served, asked) = self.recheck_asked(cx, client).await;
            if served {
                self.inner.inc_refused("dispatch", CODE_NOT_READY);
                return Ok(Admission::Hold(ONBOARDING_DEFER));
            }
            if asked {
                self.inner.inc_refused("dispatch", CODE_NOT_SERVED);
                return Ok(Admission::Refuse(
                    "the application does not serve this client".to_owned(),
                ));
            }
            self.inner.inc_refused("dispatch", CODE_NOT_SERVED);
            return Ok(Admission::Hold(UNKNOWN_DEFER));
        };
        let (admission, code) = dispatch_verdict(row.state, self.inner.suspended_defer);
        if let Some(c) = code {
            self.inner.inc_refused("dispatch", c);
        }
        Ok(admission)
    }

    async fn recheck(&self, cx: &Context, client: &ClientId) -> bool {
        self.recheck_asked(cx, client).await.0
    }

    /// Asks the platform about a client with no row at most once per `unknown_recheck`.
    /// Returns `(now_being_served_or_onboarded, platform_answered)`.
    async fn recheck_asked(&self, cx: &Context, client: &ClientId) -> (bool, bool) {
        let Some((source, _, _)) = self.inner.platform() else {
            return (false, false);
        };
        let now = self.inner.clock.now();
        let cooldown = SignedDuration::try_from(self.inner.unknown_recheck).unwrap_or_default();
        {
            let mut asked = self
                .inner
                .asked
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if let Some(&last) = asked.get(client)
                && now.duration_since(last) < cooldown
            {
                return (false, false);
            }
            if asked.len() >= MAX_CACHE_ENTRIES {
                asked.retain(|_, &mut v| now.duration_since(v) < cooldown);
                if asked.len() >= MAX_CACHE_ENTRIES {
                    asked.clear();
                }
            }
            asked.insert(client.clone(), now);
        }

        let list = match timeout(Duration::from_secs(5), source.list()).await {
            Ok(Ok(list)) => list,
            Ok(Err(err)) => {
                tracing::warn!(
                    client = %client,
                    error = %err,
                    "client lifecycle: the platform could not be asked about a client with no row"
                );
                return (false, false);
            }
            Err(_) => {
                tracing::warn!(
                    client = %client,
                    "client lifecycle: timed out asking the platform about a client with no row"
                );
                return (false, false);
            }
        };

        for answer in list {
            if answer.client.as_ref() != Some(client) {
                continue;
            }
            if let Err(err) = self.apply(cx, client, &answer, true, "recheck").await {
                tracing::warn!(
                    client = %client,
                    error = %err,
                    "client lifecycle: a client found by the recheck could not be applied"
                );
                return (false, true);
            }
            let served = matches!(
                self.state(client).await,
                Ok(Some(row)) if matches!(row.state, ClientState::Onboarding | ClientState::Active)
            );
            return (served, true);
        }
        (false, true)
    }
}

impl ClientGate for ClientRegistry {
    fn check<'a>(
        &'a self,
        cx: &'a Context,
        open_to_held: bool,
    ) -> BoxFuture<'a, Result<(), HttpError>> {
        Box::pin(async move { Self::check(self, cx, open_to_held).await })
    }
}

/// Runs `task` sequentially for every `ACTIVE` client in `registry` (convenience free function
/// matching Go `clientlifecycle.Each`).
///
/// # Errors
///
/// Returns [`LifecycleError::Database`] if active clients cannot be queried.
pub async fn each<R, E, F, Fut>(
    registry: &ClientRegistry,
    base: &Context,
    stop: &CancellationToken,
    task: F,
) -> Result<Vec<ClientResult<R, E>>, LifecycleError>
where
    E: Display,
    F: FnMut(Context) -> Fut,
    Fut: Future<Output = Result<R, E>>,
{
    registry.each(base, stop, task).await
}
