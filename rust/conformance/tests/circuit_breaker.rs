//! `conformance/httpclient/circuit-breaker.json`: circuit breaker state machine parity with Go & Java.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::Duration;

use serde_json::Value;
use seroni_conformance::json;
use seroni_httpclient::{
    AcquireOutcome, CircuitBreaker, CircuitBreakerPolicy, CircuitOutcome, CircuitPermit,
    ClientErrorKind,
};

fn overlay_policy(base: &CircuitBreakerPolicy, v: &Value) -> CircuitBreakerPolicy {
    let mut p = base.clone();
    if let Some(n) = v.get("failureRateThreshold").and_then(Value::as_i64) {
        p.failure_rate_threshold = u32::try_from(n).unwrap_or(0);
    }
    if let Some(n) = v.get("minimumAttempts").and_then(Value::as_i64) {
        p.minimum_attempts = usize::try_from(n).unwrap_or(0);
    }
    if let Some(n) = v.get("windowSize").and_then(Value::as_i64) {
        p.window_size = usize::try_from(n).unwrap_or(0);
    }
    if let Some(n) = v.get("windowAgeMs").and_then(Value::as_i64) {
        p.window_age = Duration::from_millis(u64::try_from(n).unwrap_or(0));
    }
    if let Some(n) = v.get("openDurationMs").and_then(Value::as_i64) {
        p.open_duration = Duration::from_millis(u64::try_from(n).unwrap_or(0));
    }
    if let Some(n) = v.get("maxOpenDurationMs").and_then(Value::as_i64) {
        p.max_open_duration = Duration::from_millis(u64::try_from(n).unwrap_or(0));
    }
    if let Some(n) = v.get("halfOpenProbes").and_then(Value::as_i64) {
        p.half_open_probes = usize::try_from(n).unwrap_or(0);
    }
    if let Some(n) = v.get("successesToClose").and_then(Value::as_i64) {
        p.successes_to_close = usize::try_from(n).unwrap_or(0);
    }
    if let Some(arr) = v.get("failureStatuses").and_then(Value::as_array) {
        p.failure_statuses = arr
            .iter()
            .map(|x| u16::try_from(x.as_i64().unwrap()).unwrap_or(0))
            .collect();
    }
    p
}

fn parse_kind(s: &str) -> ClientErrorKind {
    match s {
        "connect" => ClientErrorKind::Connect,
        "timeout" => ClientErrorKind::Timeout,
        "io" => ClientErrorKind::Io,
        "canceled" => ClientErrorKind::Canceled,
        "closed" => ClientErrorKind::Closed,
        "response_too_large" => ClientErrorKind::ResponseTooLarge,
        other => panic!("unknown error kind {other}"),
    }
}

#[test]
fn circuit_breaker_vectors() {
    let doc = json("httpclient/circuit-breaker.json");
    let defaults = CircuitBreakerPolicy::default_policy();

    // 1. Compare defaults field by field.
    let exp_def = &doc["defaults"];
    assert_eq!(
        u64::from(defaults.failure_rate_threshold),
        exp_def["failureRateThreshold"].as_u64().unwrap()
    );
    assert_eq!(
        defaults.minimum_attempts as u64,
        exp_def["minimumAttempts"].as_u64().unwrap()
    );
    assert_eq!(
        defaults.window_size as u64,
        exp_def["windowSize"].as_u64().unwrap()
    );
    assert_eq!(
        defaults.window_age.as_millis() as u64,
        exp_def["windowAgeMs"].as_u64().unwrap()
    );
    assert_eq!(
        defaults.open_duration.as_millis() as u64,
        exp_def["openDurationMs"].as_u64().unwrap()
    );
    assert_eq!(
        defaults.max_open_duration.as_millis() as u64,
        exp_def["maxOpenDurationMs"].as_u64().unwrap()
    );
    assert_eq!(
        defaults.half_open_probes as u64,
        exp_def["halfOpenProbes"].as_u64().unwrap()
    );
    assert_eq!(
        defaults.successes_to_close as u64,
        exp_def["successesToClose"].as_u64().unwrap()
    );
    let exp_statuses: Vec<u16> = exp_def["failureStatuses"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| u16::try_from(x.as_u64().unwrap()).unwrap())
        .collect();
    assert_eq!(defaults.failure_statuses, exp_statuses);

    // 2. Policy validation checks.
    for c in doc["policyChecks"].as_array().unwrap() {
        let p = overlay_policy(&defaults, &c["policy"]);
        assert_eq!(
            p.validate().is_ok(),
            c["accepted"].as_bool().unwrap(),
            "policyCheck {c}"
        );
    }

    // 3. Outcome classification checks.
    for c in doc["outcomes"].as_array().unwrap() {
        let p = c
            .get("policy")
            .filter(|v| !v.is_null())
            .map_or_else(|| defaults.clone(), |v| overlay_policy(&defaults, v));
        let status = c
            .get("status")
            .and_then(Value::as_u64)
            .map(|n| u16::try_from(n).unwrap());
        let kind = c.get("kind").and_then(Value::as_str).map(parse_kind);
        let got = p.classify(status, kind);
        assert_eq!(got.as_str(), c["outcome"].as_str().unwrap(), "outcome {c}");
    }

    // 4. State machine scenario cases.
    for case in doc["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let policy = overlay_policy(&defaults, &case["policy"]);
        let now = Arc::new(AtomicI64::new(0));
        let clock_ref = Arc::clone(&now);
        let breaker = CircuitBreaker::with_clock(
            "test",
            policy,
            Arc::new(move || clock_ref.load(Ordering::SeqCst)),
            None,
        )
        .unwrap();

        let mut permits: HashMap<String, CircuitPermit> = HashMap::new();
        for (i, step) in case["steps"].as_array().unwrap().iter().enumerate() {
            now.store(step["at"].as_i64().unwrap(), Ordering::SeqCst);
            let exp = &step["expect"];
            match step["op"].as_str().unwrap() {
                "acquire" => {
                    let res = breaker.acquire();
                    match exp["permit"].as_str().unwrap() {
                        "normal" => match res {
                            AcquireOutcome::Normal(p) => {
                                if let Some(alias) = step.get("as").and_then(Value::as_str) {
                                    permits.insert(alias.to_owned(), p);
                                }
                            }
                            other @ (AcquireOutcome::Probe(_) | AcquireOutcome::Refused { .. }) => {
                                panic!("{name} step {i}: expected normal, got {other:?}")
                            }
                        },
                        "probe" => match res {
                            AcquireOutcome::Probe(p) => {
                                if let Some(alias) = step.get("as").and_then(Value::as_str) {
                                    permits.insert(alias.to_owned(), p);
                                }
                            }
                            other
                            @ (AcquireOutcome::Normal(_) | AcquireOutcome::Refused { .. }) => {
                                panic!("{name} step {i}: expected probe, got {other:?}")
                            }
                        },
                        "refused" => match res {
                            AcquireOutcome::Refused { retry_after } => {
                                let exp_ra = exp.get("retryAfterMs").and_then(Value::as_u64);
                                let got_ra = retry_after.map(|d| d.as_millis() as u64);
                                assert_eq!(got_ra, exp_ra, "{name} step {i}: retryAfterMs");
                            }
                            other @ (AcquireOutcome::Normal(_) | AcquireOutcome::Probe(_)) => {
                                panic!("{name} step {i}: expected refused, got {other:?}")
                            }
                        },
                        other => panic!("unknown permit expectation {other}"),
                    }
                }
                "record" => {
                    let pname = step["permit"].as_str().unwrap();
                    let p = *permits.get(pname).unwrap();
                    let outcome = match step["outcome"].as_str().unwrap() {
                        "success" => CircuitOutcome::Success,
                        "failure" => CircuitOutcome::Failure,
                        "neutral" => CircuitOutcome::Neutral,
                        other => panic!("unknown outcome {other}"),
                    };
                    breaker.record(p, outcome);
                }
                "reset" => breaker.reset(),
                other => panic!("unknown op {other}"),
            }
            assert_eq!(
                breaker.state().as_str(),
                exp["state"].as_str().unwrap(),
                "{name} step {i}: state"
            );
        }
    }
}
