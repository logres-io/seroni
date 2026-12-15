//! Redis GCRA rate limiter executing the shared Lua script (`redis` feature).

use std::time::Duration;

use redis::Script;
use seroni_core::BoxFuture;
use seroni_redis::RedisConnection;

use crate::gcra::Decision;
use crate::limiter::RateLimiter;
use crate::policy::{RateLimitError, RateLimitPolicy, check_cost, check_name};

const GCRA_LUA: &str = r#"local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000000 + tonumber(t[2])
local interval = tonumber(ARGV[1])
local burst = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])
local window = burst * interval
local stored = redis.call('GET', KEYS[1])
local tat = now
if stored then
  stored = tonumber(stored)
  tat = math.min(math.max(stored, now), now + window)
end
local nxt = tat + interval * cost
local allow_at = nxt - window
if now < allow_at then
  if stored and tat < stored then
    redis.call('SET', KEYS[1], string.format('%d', tat), 'PX', math.ceil((tat - now) / 1000) + 1)
  end
  return {0, allow_at - now, tat - now}
end
redis.call('SET', KEYS[1], string.format('%d', nxt), 'PX', math.ceil((nxt - now) / 1000) + 1)
return {1, math.floor((now - allow_at) / interval), nxt - now}"#;

/// Distributed GCRA rate limiter backed by Redis.
#[derive(Clone)]
pub struct RedisRateLimiter {
    name: String,
    policy: RateLimitPolicy,
    prefix: String,
    redis: RedisConnection,
    script: Script,
}

impl RedisRateLimiter {
    /// Creates a Redis rate limiter with optional key prefix (default `"fw:rl"`).
    pub fn new(
        name: impl Into<String>,
        policy: RateLimitPolicy,
        redis: RedisConnection,
        prefix: Option<String>,
    ) -> Result<Self, RateLimitError> {
        let name = name.into();
        check_name(&name)?;
        let prefix = prefix.unwrap_or_else(|| "fw:rl".to_owned());
        Ok(Self {
            name,
            policy,
            prefix,
            redis,
            script: Script::new(GCRA_LUA),
        })
    }

    fn redis_key(&self, key: &str) -> String {
        format!("{}:{}:{key}", self.prefix, self.name)
    }
}

impl RateLimiter for RedisRateLimiter {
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
        Box::pin(async move {
            check_cost(cost, policy)?;
            let interval_us = policy.interval_nanos() / 1_000;
            let mut conn = self.redis.manager();
            let full_key = self.redis_key(key);
            let res: Vec<i64> = self
                .script
                .key(&full_key)
                .arg(interval_us)
                .arg(policy.burst())
                .arg(cost)
                .invoke_async(&mut conn)
                .await
                .map_err(|e| RateLimitError::Store(e.to_string()))?;
            if res.len() != 3 {
                return Err(RateLimitError::Store(
                    "unexpected reply from Redis GCRA script".to_owned(),
                ));
            }
            if res[0] == 1 {
                Ok(Decision::Allowed {
                    remaining: res[1],
                    reset_after: Duration::from_micros(u64::try_from(res[2]).unwrap_or(0)),
                })
            } else {
                Ok(Decision::Limited {
                    retry_after: Duration::from_micros(u64::try_from(res[1]).unwrap_or(0)),
                    reset_after: Duration::from_micros(u64::try_from(res[2]).unwrap_or(0)),
                })
            }
        })
    }
}
