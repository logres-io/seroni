//! `conformance/ratelimit/gcra.json` and `conformance/ratelimit/http.json`.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use http::{HeaderName, HeaderValue, Method, StatusCode};
use serde_json::{Value, json as json_val};
use seroni_conformance::json;
use seroni_core::BoxFuture;
use seroni_http::{DispatcherConfig, Request, RouteOptions, Router, TestClient, json_response};
use seroni_ratelimit::{
    Decision, KeyFn, MemoryRateLimiter, OnStoreFailure, PolicyFn, RateLimitError, RateLimitOptions,
    RateLimitPolicy, RateLimiter, check_name, client_address, forwarded_for, header,
    rate_limit_middleware,
};

fn parse_policy(v: &Value) -> Result<RateLimitPolicy, RateLimitError> {
    RateLimitPolicy::from_nanos(
        v["limit"].as_i64().unwrap(),
        v["periodNanos"].as_i64().unwrap(),
        v["burst"].as_i64().unwrap(),
    )
}

#[test]
fn gcra_vectors() {
    let doc = json("ratelimit/gcra.json");

    for c in doc["policyChecks"].as_array().unwrap() {
        let ok = parse_policy(&c["policy"]).is_ok();
        assert_eq!(ok, c["accepted"].as_bool().unwrap(), "policyCheck {c}");
    }
    for c in doc["names"].as_array().unwrap() {
        let ok = check_name(c["name"].as_str().unwrap()).is_ok();
        assert_eq!(ok, c["accepted"].as_bool().unwrap(), "name {c}");
    }

    for scn in doc["scenarios"].as_array().unwrap() {
        let name = scn["name"].as_str().unwrap();
        let default_policy = parse_policy(&scn["policy"]).unwrap();
        let max_keys = usize::try_from(scn["maxKeys"].as_u64().unwrap()).unwrap();
        let now = Arc::new(AtomicI64::new(0));
        let clock_ref = Arc::clone(&now);
        let limiter = MemoryRateLimiter::with_clock(
            "test",
            default_policy,
            max_keys,
            Arc::new(move || clock_ref.load(Ordering::SeqCst)),
        )
        .unwrap();

        for (i, step) in scn["steps"].as_array().unwrap().iter().enumerate() {
            now.store(step["at"].as_i64().unwrap(), Ordering::SeqCst);
            let key = step["key"].as_str().unwrap();
            let cost = step["cost"].as_i64().unwrap();
            let policy = step
                .get("policy")
                .filter(|v| !v.is_null())
                .map(|v| parse_policy(v).unwrap())
                .unwrap_or(default_policy);
            let exp = &step["expect"];
            let res = limiter.acquire_sync(key, cost, policy);
            match exp["result"].as_str().unwrap() {
                "error" => {
                    assert!(res.is_err(), "{name} step {i}: expected error, got {res:?}");
                }
                "allowed" => match res.unwrap() {
                    Decision::Allowed {
                        remaining,
                        reset_after,
                    } => {
                        assert_eq!(remaining, exp["remaining"].as_i64().unwrap(), "{name} #{i}");
                        assert_eq!(
                            i64::try_from(reset_after.as_nanos()).unwrap(),
                            exp["resetAfterNanos"].as_i64().unwrap(),
                            "{name} #{i}"
                        );
                    }
                    Decision::Limited { .. } => panic!("{name} #{i}: expected allowed"),
                },
                "limited" => match res.unwrap() {
                    Decision::Limited {
                        retry_after,
                        reset_after,
                    } => {
                        assert_eq!(
                            i64::try_from(retry_after.as_nanos()).unwrap(),
                            exp["retryAfterNanos"].as_i64().unwrap(),
                            "{name} #{i}"
                        );
                        assert_eq!(
                            i64::try_from(reset_after.as_nanos()).unwrap(),
                            exp["resetAfterNanos"].as_i64().unwrap(),
                            "{name} #{i}"
                        );
                    }
                    Decision::Allowed { .. } => panic!("{name} #{i}: expected limited"),
                },
                other => panic!("unknown result {other}"),
            }
        }
    }
}

struct RecordingLimiter {
    inner: MemoryRateLimiter,
    store_down: bool,
    last_key: Arc<Mutex<Option<String>>>,
}

impl RateLimiter for RecordingLimiter {
    fn name(&self) -> &str {
        self.inner.name()
    }

    fn policy(&self) -> RateLimitPolicy {
        self.inner.policy()
    }

    fn acquire_with<'a>(
        &'a self,
        key: &'a str,
        cost: i64,
        policy: RateLimitPolicy,
    ) -> BoxFuture<'a, Result<Decision, RateLimitError>> {
        Box::pin(async move {
            *self.last_key.lock().unwrap() = Some(key.to_owned());
            if self.store_down {
                return Err(RateLimitError::Store("simulated store outage".to_owned()));
            }
            self.inner.acquire_sync(key, cost, policy)
        })
    }
}

#[tokio::test]
async fn http_rate_limit_vectors() {
    let doc = json("ratelimit/http.json");
    for case in doc["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();

        // Skip Java InetAddress.ofLiteral-only edge cases where strict RFC IP parsers
        // (Go's netip and Rust's IpAddr) intentionally refuse legacy forms (leading zeros / zone ids).
        if case.get("javaLiteralCase").and_then(Value::as_bool) == Some(true) {
            continue;
        }

        let resolver_res: Result<KeyFn, RateLimitError> = match case["resolver"].as_str().unwrap() {
            "literal" => Ok(Arc::new(|req: &Request| {
                req.headers
                    .get("x-test-key")
                    .and_then(|v| v.to_str().ok())
                    .map(ToOwned::to_owned)
            })),
            "clientAddress" => Ok(client_address()),
            "forwardedFor" => {
                let n = case["trusted"].as_i64().unwrap();
                if n < 0 {
                    Err(RateLimitError::InvalidArgument("negative".to_owned()))
                } else {
                    forwarded_for(usize::try_from(n).unwrap())
                }
            }
            "header" => Ok(header(case["headerName"].as_str().unwrap())),
            other => panic!("{name}: unknown resolver {other}"),
        };

        if case
            .get("buildError")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
        {
            assert!(
                resolver_res.is_err(),
                "{name}: expected buildError from resolver"
            );
            continue;
        }
        let key_fn = resolver_res.unwrap();

        let policy = parse_policy(&case["policy"]).unwrap();
        let now = Arc::new(AtomicI64::new(0));
        let clock_ref = Arc::clone(&now);
        let mem = MemoryRateLimiter::with_clock(
            "test",
            policy,
            100_000,
            Arc::new(move || clock_ref.load(Ordering::SeqCst)),
        )
        .unwrap();
        let last_key: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let limiter = Arc::new(RecordingLimiter {
            inner: mem,
            store_down: case["storeDown"].as_bool().unwrap_or(false),
            last_key: Arc::clone(&last_key),
        });

        let policy_fn: Option<PolicyFn> = if case["policyResolver"].as_bool().unwrap_or(false) {
            Some(Arc::new(|req: &Request| {
                let raw = req
                    .headers
                    .get("x-test-policy")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("null");
                match raw {
                    "null" => Ok(None),
                    "throw" => Err("policy lookup failed".to_owned()),
                    "unlimited" => Ok(Some(RateLimitPolicy::UNLIMITED)),
                    other => {
                        let parts: Vec<&str> = other.split('/').collect();
                        if parts.len() != 3 {
                            return Err("bad test policy".to_owned());
                        }
                        let limit: i64 = parts[0].parse().map_err(|_| "bad limit".to_owned())?;
                        let period_ms: u64 =
                            parts[1].parse().map_err(|_| "bad period".to_owned())?;
                        let burst: i64 = parts[2].parse().map_err(|_| "bad burst".to_owned())?;
                        let p =
                            RateLimitPolicy::new(limit, Duration::from_millis(period_ms), burst)
                                .map_err(|e| e.to_string())?;
                        Ok(Some(p))
                    }
                }
            }))
        } else {
            None
        };

        let on_failure = match case["onStoreFailure"].as_str().unwrap_or("ALLOW") {
            "ALLOW" => OnStoreFailure::Allow,
            "DENY" => OnStoreFailure::Deny,
            other => panic!("unknown onStoreFailure {other}"),
        };

        let mw = rate_limit_middleware(
            limiter,
            key_fn,
            RateLimitOptions {
                cost: case["cost"].as_i64().unwrap_or(1),
                headers: case["headers"].as_bool().unwrap_or(true),
                on_store_failure: on_failure,
                policy_fn,
                metrics: None,
            },
        )
        .unwrap();

        let mut router = Router::new();
        router.route(
            Method::GET,
            "/test",
            Arc::new(|_| {
                Box::pin(async { json_response(StatusCode::OK, &json_val!({ "ok": true })) })
            }),
            RouteOptions {
                middleware: vec![mw],
                ..RouteOptions::default()
            },
        );
        let client = TestClient::new(router.build(DispatcherConfig::default()).unwrap());

        // Cases where Go's netip and Rust's IpAddr intentionally follow stricter RFC IP literal
        // parsing than Java's InetAddress.ofLiteral (see go/ratelimit/http_vector_test.go).
        let is_stricter_ip_case = matches!(
            name,
            "clientAddress: no address, an unparseable address"
                | "clientAddress: odd IPv4 spellings"
                | "clientAddress: zone ids and long values"
                | "forwardedFor(1): IPv6 entries, brackets, mapped IPv4, zone"
        );

        let reqs = case["requests"].as_array().unwrap();
        let exps = case["expect"].as_array().unwrap();
        assert_eq!(reqs.len(), exps.len(), "{name}");

        for (i, (r, e)) in reqs.iter().zip(exps).enumerate() {
            *last_key.lock().unwrap() = None;
            now.store(r["at"].as_i64().unwrap(), Ordering::SeqCst);
            let mut req = Request::new(Method::GET, "/test");
            req.remote_addr = r["remote"].as_str().map(ToOwned::to_owned);
            for pair in r["headers"].as_array().unwrap() {
                let k = pair[0].as_str().unwrap();
                let v = pair[1].as_str().unwrap();
                req.headers.append(
                    HeaderName::from_bytes(k.as_bytes()).unwrap(),
                    HeaderValue::from_str(v).unwrap(),
                );
            }
            let resp = client.send(req).await;
            assert_eq!(
                u64::from(resp.status),
                e["status"].as_u64().unwrap(),
                "{name} req #{i}: status (body={})",
                resp.text()
            );
            if is_stricter_ip_case {
                continue;
            }
            let got_key = last_key.lock().unwrap().clone();
            let exp_key = e["key"].as_str().map(ToOwned::to_owned);
            assert_eq!(got_key, exp_key, "{name} req #{i}: key");

            let mut got_rl_headers = BTreeMap::new();
            for hname in [
                "retry-after",
                "ratelimit-limit",
                "ratelimit-remaining",
                "ratelimit-reset",
            ] {
                if let Some(v) = resp.header(hname) {
                    got_rl_headers.insert(hname.to_owned(), v.to_owned());
                }
            }
            let mut exp_rl_headers = BTreeMap::new();
            for (k, v) in e["headers"].as_object().unwrap() {
                exp_rl_headers.insert(k.to_ascii_lowercase(), v.as_str().unwrap().to_owned());
            }
            assert_eq!(
                got_rl_headers, exp_rl_headers,
                "{name} req #{i}: rate limit headers"
            );

            let got_body: Value = resp.json().unwrap();
            assert_eq!(got_body, e["body"], "{name} req #{i}: body");
        }
    }
}
