//! Bounded in-memory GCRA rate limiter with once-per-second purge and overflow bucket.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use seroni_core::BoxFuture;

use crate::gcra::{Decision, gcra};
use crate::limiter::RateLimiter;
use crate::policy::{RateLimitError, RateLimitPolicy, check_cost, check_name};

/// Default maximum keys held by [`MemoryRateLimiter`] (`100,000`).
pub const DEFAULT_MAX_KEYS: usize = 100_000;

const OVERFLOW_KEY: &str = "\0overflow";
const PURGE_EVERY_NANOS: i64 = 1_000_000_000;
const WARN_EVERY_NANOS: i64 = 60_000_000_000;

/// Monotonic nanosecond clock function (used for deterministic tests).
pub type NanoClock = Arc<dyn Fn() -> i64 + Send + Sync>;

struct Inner {
    tats: HashMap<String, i64>,
    last_purge: i64,
    purged: bool,
    last_warn: i64,
    warned: bool,
}

/// Process-local bounded GCRA rate limiter.
#[derive(Clone)]
pub struct MemoryRateLimiter {
    name: String,
    policy: RateLimitPolicy,
    max_keys: usize,
    clock: NanoClock,
    inner: Arc<Mutex<Inner>>,
}

impl MemoryRateLimiter {
    /// Creates a bounded in-memory limiter using the system monotonic clock.
    pub fn new(
        name: impl Into<String>,
        policy: RateLimitPolicy,
        max_keys: usize,
    ) -> Result<Self, RateLimitError> {
        let origin = Instant::now();
        let clock: NanoClock =
            Arc::new(move || i64::try_from(origin.elapsed().as_nanos()).unwrap_or(i64::MAX));
        Self::with_clock(name, policy, max_keys, clock)
    }

    /// Creates a bounded in-memory limiter with an explicit nanosecond clock (for tests).
    pub fn with_clock(
        name: impl Into<String>,
        policy: RateLimitPolicy,
        max_keys: usize,
        clock: NanoClock,
    ) -> Result<Self, RateLimitError> {
        let name = name.into();
        check_name(&name)?;
        if !(1..=10_000_000).contains(&max_keys) {
            return Err(RateLimitError::InvalidArgument(
                "max_keys must be 1 to 10000000".to_owned(),
            ));
        }
        Ok(Self {
            name,
            policy,
            max_keys,
            clock,
            inner: Arc::new(Mutex::new(Inner {
                tats: HashMap::new(),
                last_purge: 0,
                purged: false,
                last_warn: 0,
                warned: false,
            })),
        })
    }

    /// Synchronous acquisition helper (also used by [`RateLimiter`]).
    pub fn acquire_sync(
        &self,
        key: &str,
        cost: i64,
        policy: RateLimitPolicy,
    ) -> Result<Decision, RateLimitError> {
        check_cost(cost, policy)?;
        let now = (self.clock)();
        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let mut k = key;
        if !st.tats.contains_key(k) && st.tats.len() >= self.max_keys {
            purge(&mut st, now);
            if st.tats.len() >= self.max_keys {
                k = OVERFLOW_KEY;
                if !st.warned || now - st.last_warn >= WARN_EVERY_NANOS {
                    st.warned = true;
                    st.last_warn = now;
                    tracing::warn!(
                        limiter = %self.name,
                        max_keys = self.max_keys,
                        "rate limiter at max_keys; new callers share overflow bucket"
                    );
                }
            }
        }
        let stored = st.tats.get(k).copied().unwrap_or(now);
        let step = gcra(stored, now, policy.interval_nanos(), policy.burst(), cost);
        if step.store {
            st.tats.insert(k.to_owned(), step.new_tat);
        }
        Ok(step.into_decision(1))
    }

    /// Returns the number of keys currently held (for tests and diagnostics).
    pub fn len(&self) -> usize {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .tats
            .len()
    }

    /// Reports whether no keys are currently held.
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

fn purge(st: &mut Inner, now: i64) {
    if st.purged && now - st.last_purge < PURGE_EVERY_NANOS {
        return;
    }
    st.purged = true;
    st.last_purge = now;
    st.tats.retain(|k, tat| k == OVERFLOW_KEY || *tat > now);
}

impl RateLimiter for MemoryRateLimiter {
    fn name(&self) -> &str {
        &self.name
    }

    fn policy(&self) -> RateLimitPolicy {
        self.policy
    }

    fn acquire_with<'a>(
        &'a self,
        key: &'a str,
        cost: i64,
        policy: RateLimitPolicy,
    ) -> BoxFuture<'a, Result<Decision, RateLimitError>> {
        Box::pin(async move { self.acquire_sync(key, cost, policy) })
    }
}
