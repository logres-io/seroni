//! Bounded LRU, single-flight, stale-if-error cache over any [`SecretStore`].

use std::collections::HashMap;
use std::num::NonZeroUsize;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use jiff::Timestamp;
use lru::LruCache;
use seroni_core::{BoxFuture, ClientId, Clock};
use tokio::sync::Notify;

use crate::store::{SecretResult, SecretStore, SecretStoreError, SecretValue};

/// Maximum cache TTL (`24h`).
pub const MAX_CACHE_TTL: Duration = Duration::from_secs(24 * 3600);
/// Maximum cache capacity (`1,000,000` entries).
pub const MAX_CACHE_ENTRIES: usize = 1_000_000;
/// Default `stale_if_error` grace window (`5m`).
pub const DEFAULT_STALE_IF_ERROR: Duration = Duration::from_secs(5 * 60);

/// Cache policy for a [`CachedSecretStore`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CachePolicy {
    /// Fresh TTL (`0` disables caching; max `24h`).
    pub ttl: Duration,
    /// Maximum cached entries (`1..=1,000,000`).
    pub max_entries: usize,
    /// Grace window past TTL during which an expired secret may be served on `Store` errors (`0..=24h`).
    pub stale_if_error: Duration,
}

impl Default for CachePolicy {
    fn default() -> Self {
        Self::default_policy()
    }
}

impl CachePolicy {
    /// Default policy: 5m TTL, 10,000 entries, 5m `stale_if_error`.
    pub const fn default_policy() -> Self {
        Self {
            ttl: Duration::from_secs(5 * 60),
            max_entries: 10_000,
            stale_if_error: DEFAULT_STALE_IF_ERROR,
        }
    }

    /// Disables caching completely.
    pub const fn no_cache() -> Self {
        Self {
            ttl: Duration::from_secs(0),
            max_entries: 1,
            stale_if_error: Duration::from_secs(0),
        }
    }

    /// Validates contract bounds.
    pub fn validate(&self) -> Result<(), String> {
        if self.ttl > MAX_CACHE_TTL {
            return Err("ttl must be 0 to 24h".to_owned());
        }
        if !(1..=MAX_CACHE_ENTRIES).contains(&self.max_entries) {
            return Err(format!("max_entries must be 1 to {MAX_CACHE_ENTRIES}"));
        }
        if self.stale_if_error > MAX_CACHE_TTL {
            return Err("stale_if_error must be 0 to 24h".to_owned());
        }
        Ok(())
    }
}

#[derive(Clone)]
struct CacheEntry {
    value: SecretValue,
    expires_at: Timestamp,
    stale_until: Timestamp,
}

struct InFlight {
    notify: Arc<Notify>,
    result: Mutex<Option<Result<SecretResult, String>>>,
}

type CacheKey = (String, String);

struct CacheState {
    lru: LruCache<CacheKey, CacheEntry>,
    in_flight: HashMap<CacheKey, Arc<InFlight>>,
    epoch: u64,
}

/// Caching wrapper implementing LRU eviction, single-flight coalescing, canonical aliasing, and
/// `stale_if_error`.
pub struct CachedSecretStore {
    inner: Arc<dyn SecretStore>,
    policy: CachePolicy,
    clock: Arc<dyn Clock>,
    state: Mutex<CacheState>,
}

impl CachedSecretStore {
    /// Wraps `inner` in a cache if `policy.ttl > 0`; returns `inner` directly when TTL is zero.
    pub fn wrap(
        inner: Arc<dyn SecretStore>,
        policy: CachePolicy,
        clock: Arc<dyn Clock>,
    ) -> Result<Arc<dyn SecretStore>, String> {
        policy.validate()?;
        if policy.ttl.is_zero() {
            return Ok(inner);
        }
        let cap = NonZeroUsize::new(policy.max_entries)
            .ok_or_else(|| "max_entries must be >= 1".to_owned())?;
        Ok(Arc::new(Self {
            inner,
            policy,
            clock,
            state: Mutex::new(CacheState {
                lru: LruCache::new(cap),
                in_flight: HashMap::new(),
                epoch: 0,
            }),
        }))
    }
}

impl SecretStore for CachedSecretStore {
    fn find<'a>(
        &'a self,
        client: &'a ClientId,
        name: &'a str,
    ) -> BoxFuture<'a, Result<SecretResult, SecretStoreError>> {
        Box::pin(async move {
            let canonical_before = self.inner.canonical(client);
            let key = (canonical_before.as_str().to_owned(), name.to_owned());
            let now = self.clock.now();

            let (stale_fallback, existing_flight, my_flight, start_epoch) = {
                let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                let mut stale = None;
                if let Some(entry) = st.lru.get(&key).cloned() {
                    if now < entry.expires_at {
                        return Ok(SecretResult::Found(entry.value));
                    }
                    if !self.policy.stale_if_error.is_zero() && now < entry.stale_until {
                        stale = Some(entry.value);
                    } else {
                        st.lru.pop(&key);
                    }
                }
                if let Some(flight) = st.in_flight.get(&key).cloned() {
                    (stale, Some(flight), None, st.epoch)
                } else {
                    let flight = Arc::new(InFlight {
                        notify: Arc::new(Notify::new()),
                        result: Mutex::new(None),
                    });
                    st.in_flight.insert(key.clone(), Arc::clone(&flight));
                    (stale, None, Some(flight), st.epoch)
                }
            };

            // Wait for an in-flight lookup from another caller.
            if let Some(flight) = existing_flight {
                loop {
                    let notified = flight.notify.notified();
                    if let Some(res) = flight
                        .result
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .clone()
                    {
                        return res.map_err(SecretStoreError::Store);
                    }
                    notified.await;
                }
            }

            let fetched = self.inner.find(client, name).await;
            let resolved: Result<SecretResult, SecretStoreError> = match fetched {
                Ok(SecretResult::Found(val)) => {
                    let canonical_after = self.inner.canonical(client);
                    let store_key = (canonical_after.as_str().to_owned(), name.to_owned());
                    let done_now = self.clock.now();
                    let ttl_cd =
                        jiff::SignedDuration::try_from(self.policy.ttl).unwrap_or_default();
                    let stale_cd = jiff::SignedDuration::try_from(self.policy.stale_if_error)
                        .unwrap_or_default();
                    let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                    if st.epoch == start_epoch {
                        st.lru.put(
                            store_key,
                            CacheEntry {
                                value: val.clone(),
                                expires_at: done_now + ttl_cd,
                                stale_until: done_now + ttl_cd + stale_cd,
                            },
                        );
                    }
                    Ok(SecretResult::Found(val))
                }
                Ok(other) => {
                    // NotFound or Refused drops any stale entry and is never cached.
                    let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.lru.pop(&key);
                    Ok(other)
                }
                Err(SecretStoreError::Store(msg)) => {
                    if let Some(stale) = stale_fallback {
                        tracing::warn!(
                            secret = name,
                            error = %msg,
                            "secret store failed; serving stale cached secret"
                        );
                        Ok(SecretResult::Found(stale))
                    } else {
                        Err(SecretStoreError::Store(msg))
                    }
                }
                Err(other) => Err(other),
            };

            if let Some(flight) = my_flight {
                let wire = match &resolved {
                    Ok(r) => Ok(r.clone()),
                    Err(e) => Err(e.to_string()),
                };
                *flight.result.lock().unwrap_or_else(|e| e.into_inner()) = Some(wire);
                {
                    let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.in_flight.remove(&key);
                }
                flight.notify.notify_waiters();
            }

            resolved
        })
    }

    fn is_writable(&self) -> bool {
        self.inner.is_writable()
    }

    fn put<'a>(
        &'a self,
        client: &'a ClientId,
        name: &'a str,
        value: &'a SecretValue,
    ) -> BoxFuture<'a, Result<(), SecretStoreError>> {
        Box::pin(async move {
            let res = self.inner.put(client, name, value).await;
            // Whatever happened, the cached value may no longer match the backing store.
            self.evict(client, name);
            res
        })
    }

    fn canonical(&self, client: &ClientId) -> ClientId {
        self.inner.canonical(client)
    }

    fn evict(&self, client: &ClientId, name: &str) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.epoch = st.epoch.wrapping_add(1);
        let canonical = self.inner.canonical(client);
        st.lru
            .pop(&(canonical.as_str().to_owned(), name.to_owned()));
        st.lru.pop(&(client.as_str().to_owned(), name.to_owned()));
    }

    fn evict_all(&self) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.epoch = st.epoch.wrapping_add(1);
        st.lru.clear();
    }
}
