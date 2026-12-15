//! In-flight concurrency limits (`docs/contracts/resilience.md` section 2).

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use seroni_core::metrics::{CounterSeries, GaugeSeries, Metrics};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::time;

use crate::error::HttpError;

/// Configuration for a [`ConcurrencyLimiter`].
#[derive(Debug, Clone)]
pub struct ConcurrencyPolicy {
    /// Maximum concurrent in-flight requests (`>= 1`).
    pub max_in_flight: usize,
    /// Optional queue wait before rejecting (`None` rejects immediately).
    pub max_wait: Option<Duration>,
    /// Maximum queued waiters (`0` means no queueing).
    pub max_queue: usize,
    /// Optional `Retry-After` seconds reported on rejection.
    pub retry_after_secs: u64,
}

impl ConcurrencyPolicy {
    /// Creates a policy with `max_in_flight` slots and immediate rejection when full.
    pub fn new(max_in_flight: usize) -> Result<Self, String> {
        if max_in_flight == 0 {
            return Err("max_in_flight must be >= 1".to_owned());
        }
        Ok(Self {
            max_in_flight,
            max_wait: None,
            max_queue: 0,
            retry_after_secs: 1,
        })
    }

    /// Configures bounded waiting up to `max_wait` and `max_queue` waiters.
    pub const fn with_queue(mut self, max_queue: usize, max_wait: Duration) -> Self {
        self.max_queue = max_queue;
        self.max_wait = Some(max_wait);
        self
    }

    /// Sets the `Retry-After` value in seconds for rejected requests.
    pub const fn with_retry_after(mut self, seconds: u64) -> Self {
        self.retry_after_secs = seconds;
        self
    }
}

/// Active concurrency permit; releases its slot automatically on drop.
pub struct ConcurrencyPermit {
    _permit: OwnedSemaphorePermit,
    in_flight: Option<GaugeSeries>,
}

impl Drop for ConcurrencyPermit {
    fn drop(&mut self) {
        if let Some(gauge) = &self.in_flight {
            gauge.dec(1.0);
        }
    }
}

/// Bounded in-flight concurrency limiter (global or per-route).
#[derive(Clone)]
pub struct ConcurrencyLimiter {
    name: String,
    policy: ConcurrencyPolicy,
    sem: Arc<Semaphore>,
    queued: Arc<Mutex<usize>>,
    in_flight: Option<GaugeSeries>,
    rejected: Option<CounterSeries>,
}

impl ConcurrencyLimiter {
    /// Creates a concurrency limiter with optional framework metrics.
    pub fn new(
        name: impl Into<String>,
        policy: ConcurrencyPolicy,
        metrics: Option<&Metrics>,
    ) -> Self {
        let name = name.into();
        let (in_flight, rejected) = match metrics {
            Some(m) => (
                m.gauge(
                    "fw_http_concurrency_in_flight",
                    "Requests currently executing inside a concurrency limiter.",
                    &["limiter"],
                )
                .ok()
                .and_then(|g| g.labels(&[name.as_str()]).ok()),
                m.counter(
                    "fw_http_concurrency_rejected_total",
                    "Requests rejected by a concurrency limiter.",
                    &["limiter"],
                )
                .ok()
                .and_then(|c| c.labels(&[name.as_str()]).ok()),
            ),
            None => (None, None),
        };
        Self {
            name,
            sem: Arc::new(Semaphore::new(policy.max_in_flight)),
            policy,
            queued: Arc::new(Mutex::new(0)),
            in_flight,
            rejected,
        }
    }

    /// Returns the limiter's name.
    pub fn name(&self) -> &str {
        &self.name
    }

    /// Attempts to acquire a concurrency slot; returns `503 OVERLOADED` (or `429 CONCURRENCY_LIMITED`
    /// when `per_key = true`) if saturated.
    pub async fn acquire(&self, per_key: bool) -> Result<ConcurrencyPermit, HttpError> {
        if let Ok(permit) = Arc::clone(&self.sem).try_acquire_owned() {
            return Ok(self.wrap_permit(permit));
        }
        if let Some(wait) = self.policy.max_wait
            && self.policy.max_queue > 0
        {
            let entered = {
                let mut q = self.queued.lock().unwrap_or_else(|e| e.into_inner());
                if *q < self.policy.max_queue {
                    *q += 1;
                    true
                } else {
                    false
                }
            };
            if entered {
                let res = time::timeout(wait, Arc::clone(&self.sem).acquire_owned()).await;
                {
                    let mut q = self.queued.lock().unwrap_or_else(|e| e.into_inner());
                    *q = q.saturating_sub(1);
                }
                if let Ok(Ok(permit)) = res {
                    return Ok(self.wrap_permit(permit));
                }
            }
        }
        if let Some(c) = &self.rejected {
            c.inc();
        }
        let secs = self.policy.retry_after_secs.max(1).to_string();
        if per_key {
            Err(
                HttpError::new(429, "CONCURRENCY_LIMITED", "too many concurrent requests")
                    .with_header("Retry-After", secs),
            )
        } else {
            Err(HttpError::new(503, "OVERLOADED", "server is overloaded")
                .with_header("Retry-After", secs))
        }
    }

    fn wrap_permit(&self, permit: OwnedSemaphorePermit) -> ConcurrencyPermit {
        if let Some(g) = &self.in_flight {
            g.inc(1.0);
        }
        ConcurrencyPermit {
            _permit: permit,
            in_flight: self.in_flight.clone(),
        }
    }
}

/// Per-key concurrency limiter (for example per client or per principal), rejecting with
/// `429 CONCURRENCY_LIMITED`.
#[derive(Clone)]
pub struct PerKeyConcurrencyLimiter {
    name: String,
    policy: ConcurrencyPolicy,
    limiters: Arc<Mutex<HashMap<String, ConcurrencyLimiter>>>,
    metrics: Option<Metrics>,
}

impl PerKeyConcurrencyLimiter {
    /// Creates a per-key concurrency limiter.
    pub fn new(
        name: impl Into<String>,
        policy: ConcurrencyPolicy,
        metrics: Option<Metrics>,
    ) -> Self {
        Self {
            name: name.into(),
            policy,
            limiters: Arc::new(Mutex::new(HashMap::new())),
            metrics,
        }
    }

    /// Acquires a permit for `key`.
    pub async fn acquire(&self, key: &str) -> Result<ConcurrencyPermit, HttpError> {
        let limiter = {
            let mut map = self.limiters.lock().unwrap_or_else(|e| e.into_inner());
            map.entry(key.to_owned())
                .or_insert_with(|| {
                    ConcurrencyLimiter::new(
                        self.name.clone(),
                        self.policy.clone(),
                        self.metrics.as_ref(),
                    )
                })
                .clone()
        };
        limiter.acquire(true).await
    }
}
