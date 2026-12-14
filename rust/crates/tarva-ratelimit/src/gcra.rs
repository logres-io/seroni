//! Generic Cell Rate Algorithm (GCRA) integer arithmetic and [`Decision`].

use std::time::Duration;

/// Outcome of a rate limit acquisition.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    /// Request permitted.
    Allowed {
        /// Remaining burst units available now.
        remaining: i64,
        /// Time until the bucket is completely full again.
        reset_after: Duration,
    },
    /// Request rejected.
    Limited {
        /// Minimum time to wait before retrying this cost.
        retry_after: Duration,
        /// Time until the bucket is completely full again.
        reset_after: Duration,
    },
}

/// One GCRA transition in uniform time units (nanoseconds in memory, microseconds in Redis).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct GcraStep {
    pub(crate) allowed: bool,
    pub(crate) store: bool,
    pub(crate) new_tat: i64,
    pub(crate) remaining: i64,
    pub(crate) retry_after: i64,
    pub(crate) reset_after: i64,
}

impl GcraStep {
    pub(crate) fn into_decision(self, nanos_per_unit: i64) -> Decision {
        if self.allowed {
            Decision::Allowed {
                remaining: self.remaining,
                reset_after: Duration::from_nanos(
                    u64::try_from(self.reset_after.saturating_mul(nanos_per_unit)).unwrap_or(0),
                ),
            }
        } else {
            Decision::Limited {
                retry_after: Duration::from_nanos(
                    u64::try_from(self.retry_after.saturating_mul(nanos_per_unit)).unwrap_or(0),
                ),
                reset_after: Duration::from_nanos(
                    u64::try_from(self.reset_after.saturating_mul(nanos_per_unit)).unwrap_or(0),
                ),
            }
        }
    }
}

/// Pure GCRA transition matching Java/Go and the shared Redis Lua script.
pub(crate) fn gcra(stored_tat: i64, now: i64, interval: i64, burst: i64, cost: i64) -> GcraStep {
    let window = burst * interval;
    let tat = stored_tat.max(now).min(now + window);
    let next = tat + interval * cost;
    let allow_at = next - window;
    if now < allow_at {
        GcraStep {
            allowed: false,
            store: tat < stored_tat,
            new_tat: tat,
            remaining: 0,
            retry_after: allow_at - now,
            reset_after: tat - now,
        }
    } else {
        GcraStep {
            allowed: true,
            store: true,
            new_tat: next,
            remaining: (now - allow_at) / interval,
            retry_after: 0,
            reset_after: next - now,
        }
    }
}
