//! Advisory quota checks, bounded TTL cache, and HTTP refusal mapping
//! (`docs/contracts/metering.md` section 5).

use std::collections::HashMap;
use std::time::Duration;

use jiff::{SignedDuration, Timestamp};
use seroni_core::instant_text;
use seroni_http::{HttpError, retry_after_seconds};

use crate::platform::{CheckReply, QuotaWindow, RemainingLimit};

/// Error code returned on HTTP `429` when a quota is exceeded.
pub const CODE_QUOTA_EXCEEDED: &str = "QUOTA_EXCEEDED";

/// Maximum cached `(client, meter)` entries per process (`docs/contracts/metering.md` section 15.5).
pub const MAX_CACHE_ENTRIES: usize = 10_000;

/// Metric outcome labels for `fw_usage_checks_total{meter,outcome}`.
pub(crate) const OUTCOME_ALLOWED: &str = "allowed";
pub(crate) const OUTCOME_ALLOWED_CACHED: &str = "allowed_cached";
pub(crate) const OUTCOME_EXCEEDED: &str = "exceeded";
pub(crate) const OUTCOME_EXCEEDED_CACHED: &str = "exceeded_cached";
pub(crate) const OUTCOME_UNAVAILABLE: &str = "unavailable";

/// What [`crate::Meters::check`] decides when the platform cannot be asked
/// (`docs/contracts/metering.md` section 5).
///
/// Required on every check with no default: allowing or refusing work during a platform outage is
/// an explicit commercial decision made at each call site.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum WhenUnavailable {
    /// Let the work proceed (`CheckAnswer::Allowed { not_asked: true, .. }`). Some usage over
    /// quota is possible while the platform is unreachable.
    Allow,
    /// Refuse the work (`CheckAnswer::Unavailable`, mapping to HTTP `503 UNAVAILABLE`).
    Refuse,
}

/// Answer to an advisory quota check ([`crate::Meters::check`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CheckAnswer {
    /// The work may proceed. Grants no permission: the caller still enforces RBAC separately.
    Allowed {
        /// Remaining allowance in the tightest configured window, or `None` when unlimited.
        limit: Option<RemainingLimit>,
        /// `true` when the platform could not be asked and [`WhenUnavailable::Allow`] was chosen.
        not_asked: bool,
        /// `true` when the answer was served from the in-process cache.
        cached: bool,
    },
    /// The requested quantity would exceed a configured quota.
    QuotaExceeded {
        /// Declared meter code.
        meter: String,
        /// Configured quota limit for the exceeded window.
        quota: i64,
        /// Current usage recorded in the exceeded window.
        used: i64,
        /// Exceeded UTC window (the one that ends last).
        window: QuotaWindow,
        /// Instant at which `window` ends (UTC).
        window_ends_at: Timestamp,
        /// Wait from the check instant until `window_ends_at` (clamped at zero).
        retry_after: Duration,
        /// `true` when the answer was served from the in-process cache.
        cached: bool,
    },
    /// The platform could not be asked and [`WhenUnavailable::Refuse`] was chosen.
    Unavailable {
        /// Declared meter code.
        meter: String,
    },
}

impl CheckAnswer {
    /// Reports whether the check permits the work to proceed.
    #[must_use]
    pub const fn is_allowed(&self) -> bool {
        matches!(self, Self::Allowed { .. })
    }

    /// Returns `None` when allowed, or the [`HttpError`] an HTTP route should return:
    ///
    /// - [`Self::QuotaExceeded`] → `429 QUOTA_EXCEEDED` with `Retry-After` rounded up to whole
    ///   seconds (at least `1`) and details `meter`, `window`, `windowEndsAt` (never exposing
    ///   `quota` or `used`).
    /// - [`Self::Unavailable`] → `503 UNAVAILABLE` with `Retry-After: 1`.
    #[must_use]
    pub fn refusal(&self) -> Option<HttpError> {
        match self {
            Self::Allowed { .. } => None,
            Self::QuotaExceeded {
                meter,
                window,
                window_ends_at,
                retry_after,
                ..
            } => {
                let secs = retry_after_seconds(Some(*retry_after));
                Some(
                    HttpError::new(
                        429,
                        CODE_QUOTA_EXCEEDED,
                        "The quota for this is used up; try again when its window ends.",
                    )
                    .with_details(vec![
                        ("meter".to_owned(), meter.clone()),
                        ("window".to_owned(), window.as_str().to_owned()),
                        ("windowEndsAt".to_owned(), instant_text(*window_ends_at)),
                    ])
                    .with_header("Retry-After", secs.to_string()),
                )
            }
            Self::Unavailable { .. } => Some(HttpError::unavailable(
                "a service this request needs is unavailable",
                1,
            )),
        }
    }
}

/// Converts a platform [`CheckReply`] into a [`CheckAnswer`].
pub(crate) fn answer_of(
    meter: &str,
    reply: &CheckReply,
    now: Timestamp,
    cached: bool,
) -> CheckAnswer {
    match reply {
        CheckReply::Allowed { limit } => CheckAnswer::Allowed {
            limit: *limit,
            not_asked: false,
            cached,
        },
        CheckReply::Exceeded {
            quota,
            used,
            window,
            window_ends_at,
        } => CheckAnswer::QuotaExceeded {
            meter: meter.to_owned(),
            quota: *quota,
            used: *used,
            window: *window,
            window_ends_at: *window_ends_at,
            retry_after: positive_duration_until(now, *window_ends_at),
            cached,
        },
    }
}

pub(crate) fn positive_duration_until(now: Timestamp, target: Timestamp) -> Duration {
    let diff = target.duration_since(now);
    if diff <= SignedDuration::ZERO {
        Duration::ZERO
    } else {
        Duration::try_from(diff).unwrap_or(Duration::ZERO)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct CacheKey {
    pub(crate) client: String,
    pub(crate) meter: String,
}

#[derive(Debug, Clone)]
struct CachedEntry {
    until: Timestamp,
    reply: CheckReply,
    headroom: i64,
}

/// Bounded in-process TTL cache of quota-check replies keyed by `(client, meter)`.
#[derive(Debug, Default)]
pub(crate) struct CheckCache {
    entries: HashMap<CacheKey, CachedEntry>,
}

impl CheckCache {
    pub(crate) fn new() -> Self {
        Self {
            entries: HashMap::new(),
        }
    }

    pub(crate) fn store(
        &mut self,
        key: CacheKey,
        quantity: i64,
        reply: CheckReply,
        ttl: Duration,
        now: Timestamp,
    ) {
        if ttl.is_zero() {
            return;
        }
        let signed_ttl = SignedDuration::try_from(ttl).unwrap_or(SignedDuration::MAX);
        let mut until = now.checked_add(signed_ttl).unwrap_or(Timestamp::MAX);
        if let CheckReply::Exceeded { window_ends_at, .. } = &reply
            && *window_ends_at < until
        {
            until = *window_ends_at;
        }
        if until <= now {
            return;
        }
        let headroom = match &reply {
            CheckReply::Allowed { limit: Some(l) } => l.remaining.saturating_add(quantity),
            CheckReply::Allowed { limit: None } | CheckReply::Exceeded { .. } => 0,
        };
        if self.entries.len() >= MAX_CACHE_ENTRIES {
            self.entries.retain(|_, v| v.until > now);
            if self.entries.len() >= MAX_CACHE_ENTRIES {
                self.entries.clear();
            }
        }
        self.entries.insert(
            key,
            CachedEntry {
                until,
                reply,
                headroom,
            },
        );
    }

    pub(crate) fn lookup(
        &mut self,
        key: &CacheKey,
        quantity: i64,
        ttl: Duration,
        now: Timestamp,
    ) -> Option<CheckAnswer> {
        if ttl.is_zero() {
            return None;
        }
        let expired = self.entries.get(key).is_some_and(|e| e.until <= now);
        if expired {
            self.entries.remove(key);
            return None;
        }
        let entry = self.entries.get(key)?;
        match &entry.reply {
            CheckReply::Exceeded {
                quota,
                used,
                window,
                window_ends_at,
            } => {
                if *used > quota.saturating_sub(quantity) {
                    Some(CheckAnswer::QuotaExceeded {
                        meter: key.meter.clone(),
                        quota: *quota,
                        used: *used,
                        window: *window,
                        window_ends_at: *window_ends_at,
                        retry_after: positive_duration_until(now, *window_ends_at),
                        cached: true,
                    })
                } else {
                    None
                }
            }
            CheckReply::Allowed { limit: None } => Some(CheckAnswer::Allowed {
                limit: None,
                not_asked: false,
                cached: true,
            }),
            CheckReply::Allowed { limit: Some(l) } => {
                if quantity <= entry.headroom {
                    Some(CheckAnswer::Allowed {
                        limit: Some(RemainingLimit {
                            remaining: entry.headroom - quantity,
                            window: l.window,
                            window_ends_at: l.window_ends_at,
                        }),
                        not_asked: false,
                        cached: true,
                    })
                } else {
                    None
                }
            }
        }
    }
}
