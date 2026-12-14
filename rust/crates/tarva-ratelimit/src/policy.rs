//! Rate-limit policy validation and errors (`docs/contracts/rate-limiting.md` section 1).

use std::sync::OnceLock;
use std::time::Duration;

use regex::Regex;
use thiserror::Error;

/// Largest valid limit and burst (`1,000,000`).
pub const MAX_LIMIT: i64 = 1_000_000;
/// Largest valid window (`i64::MAX / 4`, roughly 73 years in nanoseconds).
const MAX_WINDOW_NANOS: i64 = i64::MAX / 4;
const MIN_PERIOD_NANOS: i64 = 1_000_000; // 1 ms
const MAX_PERIOD_NANOS: i64 = 86_400_000_000_000; // 1 day

/// Errors returned by rate limiter construction and acquisition.
#[derive(Debug, Error)]
pub enum RateLimitError {
    /// Invalid policy, limiter name, cost, or trusted-proxy count.
    #[error("invalid rate limit configuration: {0}")]
    InvalidArgument(String),
    /// Backing store (for example Redis) could not answer.
    #[error("rate limit store unavailable: {0}")]
    Store(String),
}

/// Rate limit policy: `limit` requests per `period`, allowing up to `burst` at once.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RateLimitPolicy {
    limit: i64,
    period_nanos: i64,
    burst: i64,
    unlimited: bool,
}

impl RateLimitPolicy {
    /// Special sentinel returned by a [`crate::PolicyFn`] to bypass rate limiting without touching
    /// store state or setting `RateLimit-*` headers.
    pub const UNLIMITED: Self = Self {
        limit: MAX_LIMIT,
        period_nanos: 1_000_000_000,
        burst: MAX_LIMIT,
        unlimited: true,
    };

    /// Validates and constructs a policy from `(limit, period, burst)`.
    pub fn new(limit: i64, period: Duration, burst: i64) -> Result<Self, RateLimitError> {
        let period_nanos = i64::try_from(period.as_nanos()).map_err(|_| {
            RateLimitError::InvalidArgument("period must be 1ms to 1 day".to_owned())
        })?;
        Self::from_nanos(limit, period_nanos, burst)
    }

    /// Validates and constructs a policy using nanosecond period directly.
    pub fn from_nanos(limit: i64, period_nanos: i64, burst: i64) -> Result<Self, RateLimitError> {
        if !(1..=MAX_LIMIT).contains(&limit) {
            return Err(RateLimitError::InvalidArgument(format!(
                "limit must be 1 to {MAX_LIMIT}"
            )));
        }
        if !(1..=MAX_LIMIT).contains(&burst) {
            return Err(RateLimitError::InvalidArgument(format!(
                "burst must be 1 to {MAX_LIMIT}"
            )));
        }
        if !(MIN_PERIOD_NANOS..=MAX_PERIOD_NANOS).contains(&period_nanos) {
            return Err(RateLimitError::InvalidArgument(
                "period must be 1ms to 1 day".to_owned(),
            ));
        }
        let interval = period_nanos / limit;
        if interval < 1_000 {
            return Err(RateLimitError::InvalidArgument(
                "period / limit must be at least 1 microsecond".to_owned(),
            ));
        }
        if burst > MAX_WINDOW_NANOS / interval {
            return Err(RateLimitError::InvalidArgument(
                "burst * period / limit exceeds maximum window".to_owned(),
            ));
        }
        Ok(Self {
            limit,
            period_nanos,
            burst,
            unlimited: false,
        })
    }

    /// Convenience policy whose `burst` equals `limit`.
    pub fn of(limit: i64, period: Duration) -> Result<Self, RateLimitError> {
        Self::new(limit, period, limit)
    }

    /// Reports whether this policy is [`Self::UNLIMITED`].
    pub const fn is_unlimited(self) -> bool {
        self.unlimited
    }

    /// Requests allowed per period.
    pub const fn limit(self) -> i64 {
        self.limit
    }

    /// Period in nanoseconds.
    pub const fn period_nanos(self) -> i64 {
        self.period_nanos
    }

    /// Period as [`Duration`].
    pub const fn period(self) -> Duration {
        Duration::from_nanos(self.period_nanos as u64)
    }

    /// Burst capacity.
    pub const fn burst(self) -> i64 {
        self.burst
    }

    /// Emission interval `T = period_nanos / limit` in nanoseconds.
    pub const fn interval_nanos(self) -> i64 {
        self.period_nanos / self.limit
    }
}

fn name_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "static regex is valid")]
        Regex::new(r"^[a-z][a-z0-9_-]{0,62}$").expect("valid limiter name regex")
    })
}

/// Validates a limiter name (`^[a-z][a-z0-9_-]{0,62}$`).
pub fn check_name(name: &str) -> Result<(), RateLimitError> {
    if !name_re().is_match(name) {
        return Err(RateLimitError::InvalidArgument(format!(
            "rate limiter name must match [a-z][a-z0-9_-]* (at most 63 chars): {name:?}"
        )));
    }
    Ok(())
}

/// Validates a request `cost` against `policy.burst()`.
pub fn check_cost(cost: i64, policy: RateLimitPolicy) -> Result<(), RateLimitError> {
    if cost < 1 || cost > policy.burst() {
        return Err(RateLimitError::InvalidArgument(format!(
            "cost must be 1 to the burst ({})",
            policy.burst()
        )));
    }
    Ok(())
}
