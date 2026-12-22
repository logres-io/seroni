//! Auth conformance suites:
//! - `conformance/openapi/auth.json` (byte-for-byte OpenAPI match)
//! - `conformance/auth/login-failure.json` (all 20 sign-in failure cases)
//! - `conformance/field/cases.json` + `conformance/field/jwks.json` (all 22 DPoP field vectors)
//! - Stateless `FieldNonces` and `CookieKeys` unit invariants.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::sync::Arc;
use std::time::Duration;

use http::{HeaderName, HeaderValue, Method};
use jiff::Timestamp;
use serde_json::Value;
use seroni_auth::{
    AuthConfig, AuthService, CookieKeys, FieldActor, FieldNonces, FieldPermissions, FieldResult,
    FieldTokens, LoginRateLimit, MemoryFieldReplayCache, MemorySessionStore, PlatformJwks,
    RecordKind, redirect_failures_to,
};
use seroni_conformance::{json, text};
use seroni_core::{FixedClock, PrincipalKind};
use seroni_http::{DispatcherConfig, Request, Router, TestClient};
use seroni_ratelimit::{MemoryRateLimiter, RateLimitPolicy, RateLimiter, client_address};

#[test]
fn openapi_auth_document_matches_byte_for_byte() {
    let clock = Arc::new(FixedClock::at("2026-10-18T12:00:00Z".parse().unwrap()));
    let platform = Arc::new(
        PlatformJwks::new(
            "https://platform.example.test",
            Duration::from_secs(2),
            clock.clone(),
            false,
        )
        .unwrap(),
    );
    let store = Arc::new(MemorySessionStore::new(clock.clone()));
    let svc = Arc::new(AuthService::new(
        AuthConfig::new("app-client", "https://app.example.test"),
        platform,
        store,
        clock,
    ));
    let mut router = Router::new();
    router.openapi_info("flowcatalyst-auth", "1");
    svc.mount(&mut router);

    let got = String::from_utf8(router.emit_openapi().unwrap()).unwrap();
    let expected = text("openapi/auth.json");
    assert_eq!(got, expected, "auth OpenAPI document mismatch");
}

#[tokio::test]
async fn login_failure_conformance_vectors() {
    let doc = json("auth/login-failure.json");
    let failure_page = doc["failurePage"].as_str().unwrap();
    let cases = doc["cases"].as_array().unwrap();
    assert!(!cases.is_empty());

    for case in cases {
        let name = case["name"].as_str().unwrap();
        let condition = case["condition"].as_str().unwrap();
        let clock = Arc::new(FixedClock::at("2026-10-18T12:00:00Z".parse().unwrap()));

        // Point issuer to a guaranteed-unreachable local port (127.0.0.1:1) for PLATFORM_UNAVAILABLE.
        let platform = Arc::new(
            PlatformJwks::new(
                "http://127.0.0.1:1",
                Duration::from_millis(200),
                clock.clone(),
                true,
            )
            .unwrap(),
        );
        let store = Arc::new(MemorySessionStore::new(clock.clone()));
        let mut cfg = AuthConfig::new("app-client", "https://app.example.test");
        cfg.failure_handler = redirect_failures_to(failure_page).unwrap();

        if condition == "RATE_LIMITED" {
            let policy = RateLimitPolicy::of(1, Duration::from_secs(60)).unwrap();
            let limiter = Arc::new(MemoryRateLimiter::new("login", policy, 100).unwrap());
            // Exhaust the single token of the connection's address.
            let _ = limiter.acquire("ip:127.0.0.1", 1).await.unwrap();
            cfg.login_rate_limit = Some(LoginRateLimit::new(limiter, client_address()));
        }

        let svc = Arc::new(AuthService::new(cfg, platform, store, clock));
        let mut router = Router::new();
        svc.mount(&mut router);
        let client = TestClient::new(router.build(DispatcherConfig::default()).unwrap());

        let req_obj = &case["request"];
        let method = Method::from_bytes(req_obj["method"].as_str().unwrap().as_bytes()).unwrap();
        let path = req_obj["path"].as_str().unwrap();
        let mut req = Request::new(method, path);
        req.remote_addr = Some("127.0.0.1".to_owned());
        if let Some(hdrs) = req_obj["headers"].as_object() {
            for (k, v) in hdrs {
                req.headers.insert(
                    HeaderName::from_bytes(k.as_bytes()).unwrap(),
                    HeaderValue::from_str(v.as_str().unwrap()).unwrap(),
                );
            }
        }

        let resp = client.send(req).await;
        let expect = &case["expect"];
        let exp_status = expect["status"].as_u64().unwrap() as u16;
        assert_eq!(resp.status, exp_status, "{name}: status mismatch");

        // No answer sets a login binding cookie.
        for sc in resp.headers.get_all("set-cookie") {
            let s = sc.to_str().unwrap();
            assert!(
                !s.contains("fw_login_"),
                "{name}: unexpected login cookie {s}"
            );
        }

        if let Some(loc) = expect.get("location").and_then(Value::as_str) {
            let got_loc = resp.headers.get("location").unwrap().to_str().unwrap();
            assert_eq!(got_loc, loc, "{name}: location mismatch");
            assert_eq!(
                resp.headers
                    .get("cache-control")
                    .and_then(|v| v.to_str().ok()),
                Some("no-store"),
                "{name}: redirect must be Cache-Control: no-store"
            );
        }
        if let Some(err_code) = expect.get("error").and_then(Value::as_str) {
            let body: Value = serde_json::from_slice(&resp.body).unwrap();
            assert_eq!(
                body["error"].as_str().unwrap(),
                err_code,
                "{name}: error code"
            );
            if exp_status == 502 {
                assert_eq!(
                    resp.headers
                        .get("cache-control")
                        .and_then(|v| v.to_str().ok()),
                    Some("no-store"),
                    "{name}: 502 must be Cache-Control: no-store"
                );
            }
        }
    }
}

#[tokio::test]
async fn field_worker_dpop_conformance_vectors() {
    let jwks = json("field/jwks.json");
    let fixture = json("field/cases.json");
    let issuer = fixture["issuer"].as_str().unwrap();
    let app_code = fixture["appCode"].as_str().unwrap();
    let cases = fixture["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 22, "expected 22 platform field-worker cases");

    for case in cases {
        let name = case["name"].as_str().unwrap();
        let now: Timestamp = case["now"].as_str().unwrap().parse().unwrap();
        let clock = Arc::new(FixedClock::at(now));
        let platform = Arc::new(
            PlatformJwks::new(issuer, Duration::from_secs(1), clock.clone(), false).unwrap(),
        );
        platform.load_static_jwks(&jwks).await;
        let replay = Arc::new(MemoryFieldReplayCache::new(clock.clone()));
        let tokens = FieldTokens::for_conformance(
            platform,
            clock,
            app_code,
            "https://app.example.test",
            replay,
            Duration::from_secs(5 * 60),
        );

        let url = case["url"].as_str().unwrap();
        let htu = url.split('?').next().unwrap();
        let res = tokens
            .verify_with_htu(
                case["accessToken"].as_str().unwrap(),
                case["dpopProof"].as_str().unwrap(),
                case["method"].as_str().unwrap(),
                htu,
            )
            .await;

        let got = match res {
            FieldResult::Valid(p) => {
                let mut want_mode = "PERSONAL";
                if let Some(exp_p) = case.get("principal").filter(|v| !v.is_null()) {
                    want_mode = exp_p["deviceMode"].as_str().unwrap();
                    assert_eq!(p.device_id, exp_p["deviceId"].as_str().unwrap(), "{name}");
                    assert_eq!(p.test, exp_p["test"].as_bool().unwrap(), "{name}");
                    assert_eq!(
                        p.linked_principal_id,
                        exp_p["linkedPrincipalId"].as_str().unwrap(),
                        "{name}"
                    );
                    let exp_amr: Vec<String> = exp_p["amr"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|v| v.as_str().unwrap().to_owned())
                        .collect();
                    assert_eq!(p.amr, exp_amr, "{name}");
                    if let Some(exp_act) = exp_p.get("actor").filter(|v| !v.is_null()) {
                        assert_eq!(
                            p.actor,
                            Some(FieldActor {
                                id: exp_act["id"].as_str().unwrap().to_owned(),
                                actor_type: exp_act["type"].as_str().unwrap().to_owned(),
                                name: exp_act["name"].as_str().unwrap().to_owned(),
                            }),
                            "{name}"
                        );
                    } else {
                        assert_eq!(p.actor, None, "{name}");
                    }
                } else {
                    assert!(p.linked_principal_id.is_empty(), "{name}");
                }
                assert_eq!(p.worker_id, "fwu_0FIXTUREWORKER", "{name}");
                assert_eq!(p.client_identifier, "fixture-client", "{name}");
                assert_eq!(p.device_mode, want_mode, "{name}");
                "valid"
            }
            FieldResult::Invalid(reason) => {
                if matches!(
                    reason,
                    "malformed" | "alg" | "crit" | "kid" | "unknown_kid" | "signature"
                ) || (name == "missing_exp" && reason == "expired")
                {
                    "invalid_token"
                } else {
                    reason
                }
            }
            FieldResult::NonceRequired => "nonce",
            FieldResult::Unavailable(msg) => panic!("{name}: unexpected unavailable: {msg}"),
        };

        assert_eq!(got, case["expect"].as_str().unwrap(), "{name}");
    }
}

#[tokio::test]
async fn a_field_workers_request_is_one_whoever_asks() {
    let fixture = json("field/cases.json");
    let case = &fixture["cases"][0];
    assert_eq!(case["expect"], "valid");
    let clock = Arc::new(FixedClock::at(
        case["now"].as_str().unwrap().parse().unwrap(),
    ));
    let platform = Arc::new(
        PlatformJwks::new(
            fixture["issuer"].as_str().unwrap(),
            Duration::from_secs(1),
            clock.clone(),
            false,
        )
        .unwrap(),
    );
    platform.load_static_jwks(&json("field/jwks.json")).await;
    let url = case["url"].as_str().unwrap();
    let (base, path) = url.split_at(url.match_indices('/').nth(2).unwrap().0);
    let service = || {
        let tokens = FieldTokens::for_conformance(
            Arc::clone(&platform),
            clock.clone(),
            fixture["appCode"].as_str().unwrap(),
            base,
            Arc::new(MemoryFieldReplayCache::new(clock.clone())),
            Duration::from_secs(5 * 60),
        );
        AuthService::new(
            AuthConfig::new("app-client", base),
            Arc::clone(&platform),
            Arc::new(MemorySessionStore::new(clock.clone())),
            clock.clone(),
        )
        .with_field_workers(Arc::new(tokens), Arc::new(FieldPermissions::None))
    };
    let mut req = Request::new(case["method"].as_str().unwrap().parse().unwrap(), path);
    let authorization = format!("DPoP {}", case["accessToken"].as_str().unwrap());
    req.headers
        .insert("authorization", authorization.parse().unwrap());
    req.headers
        .insert("dpop", case["dpopProof"].as_str().unwrap().parse().unwrap());

    let page = service().authenticate(&req).await.unwrap().context;
    let route = service().resolve_context_from_request(&req).await.unwrap();
    for cx in [&page, &route] {
        assert_eq!(cx.principal_kind(), Some(PrincipalKind::FieldWorker));
        assert_eq!(cx.principal().unwrap().as_str(), "fwu_0FIXTUREWORKER");
    }
}

#[test]
fn cookie_keys_and_field_nonces_rotation_and_isolation() {
    let k1 = CookieKeys::generate("k1").unwrap();
    let k2 = CookieKeys::generate("k2").unwrap();
    let keys_old = CookieKeys::parse(&k1).unwrap();
    let keys_rot = CookieKeys::parse(&format!("{k2},{k1}")).unwrap();

    // Sealed under k1 opens under rotated [k2, k1] for same kind, rejected for different kind.
    let sealed = keys_old
        .seal(RecordKind::Session, br#"{"ok":true}"#)
        .unwrap();
    assert_eq!(
        keys_rot.open(RecordKind::Session, &sealed).as_deref(),
        Some(br#"{"ok":true}"#.as_slice())
    );
    assert!(keys_rot.open(RecordKind::Login, &sealed).is_none());

    // Stateless field nonces survive key rotation and 1-bucket advance, expire after 2 buckets.
    let nonces_old = FieldNonces::from_cookie_keys(&keys_old);
    let nonces_rot = FieldNonces::from_cookie_keys(&keys_rot);
    let t0: Timestamp = "2026-10-18T12:00:00Z".parse().unwrap();
    let n0 = nonces_old.issue(t0);
    assert!(nonces_rot.is_valid(&n0, t0));
    assert!(nonces_rot.is_valid(&n0, t0 + jiff::SignedDuration::from_secs(300)));
    assert!(!nonces_rot.is_valid(&n0, t0 + jiff::SignedDuration::from_secs(600)));
}
