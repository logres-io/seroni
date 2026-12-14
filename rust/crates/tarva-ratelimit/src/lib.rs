//! GCRA rate limiting with bounded in-memory and Redis drivers (`docs/contracts/rate-limiting.md`).

mod gcra;
pub mod keys;
mod limiter;
mod memory;
mod middleware;
mod policy;
#[cfg(feature = "redis")]
mod redis;

pub use gcra::Decision;
pub use keys::{KeyFn, client, client_address, forwarded_for, header, principal, resolve_key};
pub use limiter::RateLimiter;
pub use memory::{DEFAULT_MAX_KEYS, MemoryRateLimiter, NanoClock};
pub use middleware::{
    OnStoreFailure, PolicyFn, RateLimitOptions, ceil_seconds, rate_limit_middleware,
};
pub use policy::{MAX_LIMIT, RateLimitError, RateLimitPolicy, check_cost, check_name};
#[cfg(feature = "redis")]
pub use redis::RedisRateLimiter;
