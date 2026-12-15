//! [`RateLimiter`] trait shared by memory, Redis, and test stores.

use seroni_core::BoxFuture;

use crate::gcra::Decision;
use crate::policy::{RateLimitError, RateLimitPolicy};

/// Rate limiter supporting both default and per-request policies.
pub trait RateLimiter: Send + Sync + 'static {
    /// Limiter name (`[a-z][a-z0-9_-]{0,62}`).
    fn name(&self) -> &str;

    /// Default policy.
    fn policy(&self) -> RateLimitPolicy;

    /// Acquires `cost` units for `key` under the default policy.
    fn acquire<'a>(
        &'a self,
        key: &'a str,
        cost: i64,
    ) -> BoxFuture<'a, Result<Decision, RateLimitError>> {
        self.acquire_with(key, cost, self.policy())
    }

    /// Acquires `cost` units for `key` under an explicit `policy`.
    fn acquire_with<'a>(
        &'a self,
        key: &'a str,
        cost: i64,
        policy: RateLimitPolicy,
    ) -> BoxFuture<'a, Result<Decision, RateLimitError>>;
}
