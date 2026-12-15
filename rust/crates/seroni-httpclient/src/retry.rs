//! Retry policy and `Retry-After` parsing for outbound HTTP calls.

use std::time::Duration;

use http::{HeaderMap, Method};
use rand::Rng;

/// Retry policy for idempotent outbound HTTP calls.
#[derive(Debug, Clone)]
pub struct RetryPolicy {
    /// Total attempts including the first (`1` = no retries, default `3`).
    pub max_attempts: usize,
    /// Base delay before first retry (default `100ms`).
    pub base_delay: Duration,
    /// Maximum delay cap (default `5s`).
    pub max_delay: Duration,
    /// HTTP statuses eligible for retry (default `429, 502, 503, 504`).
    pub retry_statuses: Vec<u16>,
}

impl Default for RetryPolicy {
    fn default() -> Self {
        Self {
            max_attempts: 3,
            base_delay: Duration::from_millis(100),
            max_delay: Duration::from_secs(5),
            retry_statuses: vec![429, 502, 503, 504],
        }
    }
}

impl RetryPolicy {
    /// Disables retries (`max_attempts = 1`).
    pub const fn none() -> Self {
        Self {
            max_attempts: 1,
            base_delay: Duration::from_millis(0),
            max_delay: Duration::from_millis(0),
            retry_statuses: Vec::new(),
        }
    }

    /// Reports whether `method` is safely retryable (idempotent methods or explicit idempotency key).
    pub fn method_is_retryable(method: &Method, has_idempotency_key: bool) -> bool {
        has_idempotency_key
            || matches!(
                *method,
                Method::GET | Method::HEAD | Method::OPTIONS | Method::PUT | Method::DELETE
            )
    }

    /// Computes jittered backoff for `attempt` (`1`-based retry index), respecting `Retry-After`.
    pub fn delay_for(&self, retry_index: usize, retry_after: Option<Duration>) -> Duration {
        if let Some(ra) = retry_after {
            return ra.min(self.max_delay);
        }
        let exp = 1_u32.checked_shl(u32::try_from(retry_index.saturating_sub(1)).unwrap_or(10));
        let raw = self
            .base_delay
            .saturating_mul(exp.unwrap_or(u32::MAX))
            .min(self.max_delay);
        let factor = 0.5 + rand::rng().random::<f64>() * 0.5;
        raw.mul_f64(factor)
    }
}

/// Parses an HTTP `Retry-After` header (delta-seconds form).
pub fn parse_retry_after(headers: &HeaderMap) -> Option<Duration> {
    let raw = headers.get("retry-after")?.to_str().ok()?.trim();
    if let Ok(secs) = raw.parse::<u64>() {
        return Some(Duration::from_secs(secs));
    }
    None
}
