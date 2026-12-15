//! HTTP rate-limiting middleware (`docs/contracts/rate-limiting.md` section 3).

use std::sync::Arc;
use std::time::Duration;

use http::{HeaderMap, HeaderName, HeaderValue};
use seroni_core::metrics::Metrics;
use seroni_http::{HttpError, Middleware, Next, Request};

use crate::gcra::Decision;
use crate::keys::{KeyFn, resolve_key};
use crate::limiter::RateLimiter;
use crate::policy::{RateLimitError, RateLimitPolicy, check_cost};

/// Behaviour when the backing store or per-request policy resolver fails.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum OnStoreFailure {
    /// Fail open (default): allow on store failure; fall back to default policy on policy failure.
    #[default]
    Allow,
    /// Fail closed: answer `503 UNAVAILABLE`.
    Deny,
}

/// Per-request policy resolver (must be a fast in-memory lookup).
///
/// - `Ok(None)`: use the limiter's default policy.
/// - `Ok(Some(RateLimitPolicy::UNLIMITED))`: bypass rate limiting completely.
/// - `Ok(Some(policy))`: decide with `policy`.
/// - `Err(msg)`: policy resolution failed (counted and governed by [`OnStoreFailure`]).
pub type PolicyFn = Arc<dyn Fn(&Request) -> Result<Option<RateLimitPolicy>, String> + Send + Sync>;

/// Options for [`rate_limit_middleware`].
#[derive(Clone)]
pub struct RateLimitOptions {
    /// Cost per request (`1..=burst`, default `1`).
    pub cost: i64,
    /// Whether to emit `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` (default `true`).
    pub headers: bool,
    /// Store/policy failure behavior (default [`OnStoreFailure::Allow`]).
    pub on_store_failure: OnStoreFailure,
    /// Optional per-request policy resolver.
    pub policy_fn: Option<PolicyFn>,
    /// Optional framework metrics registry.
    pub metrics: Option<Metrics>,
}

impl Default for RateLimitOptions {
    fn default() -> Self {
        Self {
            cost: 1,
            headers: true,
            on_store_failure: OnStoreFailure::Allow,
            policy_fn: None,
            metrics: None,
        }
    }
}

/// Builds an [`seroni_http::Middleware`] enforcing rate limits with `limiter` and `keys`.
pub fn rate_limit_middleware(
    limiter: Arc<dyn RateLimiter>,
    keys: KeyFn,
    opts: RateLimitOptions,
) -> Result<Middleware, RateLimitError> {
    check_cost(opts.cost, limiter.policy())?;
    let limited_counter = opts.metrics.as_ref().and_then(|m| {
        m.counter(
            "fw_http_rate_limited_total",
            "Requests answered 429 by a rate limiter.",
            &["limiter"],
        )
        .ok()
        .and_then(|c| c.labels(&[limiter.name()]).ok())
    });
    let store_fail_counter = opts.metrics.as_ref().and_then(|m| {
        m.counter(
            "fw_http_rate_limit_store_failures_total",
            "Requests a rate limiter could not decide because its store failed.",
            &["limiter"],
        )
        .ok()
        .and_then(|c| c.labels(&[limiter.name()]).ok())
    });
    let policy_fail_counter = if opts.policy_fn.is_some() {
        opts.metrics.as_ref().and_then(|m| {
            m.counter(
                "fw_http_rate_limit_policy_failures_total",
                "Requests whose rate limit policy could not be resolved.",
                &["limiter"],
            )
            .ok()
            .and_then(|c| c.labels(&[limiter.name()]).ok())
        })
    } else {
        None
    };

    Ok(Arc::new(move |req: Request, next: Next| {
        let limiter = Arc::clone(&limiter);
        let keys = Arc::clone(&keys);
        let opts = opts.clone();
        let limited_counter = limited_counter.clone();
        let store_fail_counter = store_fail_counter.clone();
        let policy_fail_counter = policy_fail_counter.clone();

        Box::pin(async move {
            let key = resolve_key(&keys, &req);
            let mut policy = limiter.policy();

            if let Some(pfn) = &opts.policy_fn {
                match pfn(&req) {
                    Ok(None) => {}
                    Ok(Some(p)) if p.is_unlimited() => return next(req).await,
                    Ok(Some(p)) => {
                        if p.burst() < opts.cost {
                            if let Some(c) = &policy_fail_counter {
                                c.inc();
                            }
                            if opts.on_store_failure == OnStoreFailure::Deny {
                                return Err(HttpError::new(
                                    503,
                                    "UNAVAILABLE",
                                    "rate limiting is unavailable",
                                ));
                            }
                        } else {
                            policy = p;
                        }
                    }
                    Err(err) => {
                        tracing::warn!(
                            limiter = %limiter.name(),
                            error = %err,
                            "rate limit policy resolution failed"
                        );
                        if let Some(c) = &policy_fail_counter {
                            c.inc();
                        }
                        if opts.on_store_failure == OnStoreFailure::Deny {
                            return Err(HttpError::new(
                                503,
                                "UNAVAILABLE",
                                "rate limiting is unavailable",
                            ));
                        }
                    }
                }
            }

            let decision = match limiter.acquire_with(&key, opts.cost, policy).await {
                Ok(d) => d,
                Err(RateLimitError::Store(err)) => {
                    tracing::warn!(
                        limiter = %limiter.name(),
                        error = %err,
                        "rate limit store failed"
                    );
                    if let Some(c) = &store_fail_counter {
                        c.inc();
                    }
                    if opts.on_store_failure == OnStoreFailure::Deny {
                        return Err(HttpError::new(
                            503,
                            "UNAVAILABLE",
                            "rate limiting is unavailable",
                        ));
                    }
                    return next(req).await;
                }
                Err(RateLimitError::InvalidArgument(_)) => {
                    return Err(HttpError::internal());
                }
            };

            let burst = policy.burst();
            match decision {
                Decision::Allowed {
                    remaining,
                    reset_after,
                } => {
                    let mut resp = next(req).await?;
                    if opts.headers {
                        set_rate_limit_headers(resp.headers_mut(), burst, remaining, reset_after);
                    }
                    Ok(resp)
                }
                Decision::Limited {
                    retry_after,
                    reset_after,
                } => {
                    if let Some(c) = &limited_counter {
                        c.inc();
                    }
                    let mut err = HttpError::new(429, "RATE_LIMITED", "too many requests")
                        .with_header("Retry-After", ceil_seconds(retry_after).to_string());
                    if opts.headers {
                        err = err
                            .with_header("RateLimit-Limit", burst.to_string())
                            .with_header("RateLimit-Remaining", "0")
                            .with_header("RateLimit-Reset", ceil_seconds(reset_after).to_string());
                    }
                    Err(err)
                }
            }
        })
    }))
}

fn set_rate_limit_headers(
    headers: &mut HeaderMap,
    burst: i64,
    remaining: i64,
    reset_after: Duration,
) {
    if let Ok(v) = HeaderValue::from_str(&burst.to_string()) {
        headers.insert(HeaderName::from_static("ratelimit-limit"), v);
    }
    if let Ok(v) = HeaderValue::from_str(&remaining.to_string()) {
        headers.insert(HeaderName::from_static("ratelimit-remaining"), v);
    }
    if let Ok(v) = HeaderValue::from_str(&ceil_seconds(reset_after).to_string()) {
        headers.insert(HeaderName::from_static("ratelimit-reset"), v);
    }
}

/// Rounds `d` up to whole seconds, minimum `1`.
pub fn ceil_seconds(d: Duration) -> u64 {
    let nanos = d.as_nanos();
    let secs = nanos.div_ceil(1_000_000_000);
    u64::try_from(secs).unwrap_or(u64::MAX).max(1)
}
