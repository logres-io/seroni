//! `conformance/http/spa.json`: SPA fallback, caching, ETag, CSP, and API prefix rules.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::BTreeMap;
use std::sync::Arc;

use http::{HeaderName, HeaderValue, Method, StatusCode};
use serde_json::json as json_val;
use seroni_conformance::json;
use seroni_http::{
    DispatcherConfig, Request, RouteOptions, Router, Spa, SpaOptions, TestClient, json_response,
};
use sha2::{Digest, Sha256};

#[tokio::test]
async fn spa_fallback_matches_vectors() {
    let doc = json("http/spa.json");
    let mut files = BTreeMap::new();
    for (k, v) in doc["fixture"].as_object().unwrap() {
        files.insert(k.clone(), v.as_str().unwrap().as_bytes().to_vec());
    }
    let spa_cfg = &doc["spa"];
    let api_prefixes: Vec<String> = spa_cfg["apiPrefixes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_owned())
        .collect();
    let spa = Spa::from_files(
        files,
        SpaOptions {
            prefix: spa_cfg["prefix"].as_str().unwrap().to_owned(),
            api_prefixes,
            ..SpaOptions::default()
        },
    )
    .unwrap();

    let mut router = Router::new();
    for r in doc["routes"].as_array().unwrap() {
        let method: Method = r["method"].as_str().unwrap().parse().unwrap();
        let pattern = r["pattern"].as_str().unwrap().to_owned();
        let pat_clone = pattern.clone();
        router.route(
            method,
            &pattern,
            Arc::new(move |_| {
                let p = pat_clone.clone();
                Box::pin(async move { json_response(StatusCode::OK, &json_val!({ "route": p })) })
            }),
            RouteOptions::default(),
        );
    }
    router.spa(spa, "test");

    let dispatcher = router
        .build(DispatcherConfig {
            environment: "test".to_owned(),
            ..DispatcherConfig::default()
        })
        .unwrap();
    let client = TestClient::new(dispatcher);

    for (idx, case) in doc["cases"].as_array().unwrap().iter().enumerate() {
        let req_spec = &case["request"];
        let method: Method = req_spec["method"].as_str().unwrap().parse().unwrap();
        let path = req_spec["path"].as_str().unwrap();
        let mut req = Request::new(method.clone(), path);
        for (k, v) in req_spec["headers"].as_object().unwrap() {
            req.headers.insert(
                HeaderName::from_bytes(k.as_bytes()).unwrap(),
                HeaderValue::from_str(v.as_str().unwrap()).unwrap(),
            );
        }
        let resp = client.send(req).await;
        let exp = &case["expect"];
        assert_eq!(
            u64::from(resp.status),
            exp["status"].as_u64().unwrap(),
            "case #{idx} ({method} {path}): status"
        );

        // Compare all headers except X-Correlation-Id and Content-Length (case-insensitive names).
        let mut got_headers: BTreeMap<String, String> = BTreeMap::new();
        for (k, v) in &resp.headers {
            let lower = k.as_str().to_ascii_lowercase();
            if lower == "x-correlation-id" || lower == "content-length" {
                continue;
            }
            got_headers.insert(lower, v.to_str().unwrap().to_owned());
        }
        let mut exp_headers: BTreeMap<String, String> = BTreeMap::new();
        for (k, v) in exp["headers"].as_object().unwrap() {
            exp_headers.insert(k.to_ascii_lowercase(), v.as_str().unwrap().to_owned());
        }
        assert_eq!(
            got_headers, exp_headers,
            "case #{idx} ({method} {path}): headers"
        );

        let exp_len = exp["bodyLength"].as_u64().unwrap();
        if method == Method::HEAD {
            assert!(resp.body.is_empty(), "case #{idx} HEAD must send no body");
            if exp_len > 0 {
                let cl: u64 = resp
                    .header("content-length")
                    .expect("HEAD must carry Content-Length")
                    .parse()
                    .unwrap();
                assert_eq!(cl, exp_len, "case #{idx} HEAD Content-Length");
            }
        } else {
            assert_eq!(
                resp.body.len() as u64,
                exp_len,
                "case #{idx} ({method} {path}): body length"
            );
            let sha = hex::encode(Sha256::digest(&resp.body));
            assert_eq!(
                sha,
                exp["bodySha256"].as_str().unwrap(),
                "case #{idx} ({method} {path}): body SHA-256 (body={:?})",
                resp.text()
            );
        }
    }
}
