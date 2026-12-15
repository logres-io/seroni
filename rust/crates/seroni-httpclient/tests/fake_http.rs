//! Integration tests for [`seroni_httpclient::testing::FakeHttp`].

use std::collections::BTreeMap;

use http::Method;
use seroni_httpclient::testing::{FakeHttp, FakeResponse};

#[tokio::test]
async fn fake_http_stubs_sequences_retries_and_prevents_stray_requests() {
    let fake = FakeHttp::new().on_sequence(
        Some(Method::GET),
        "api.example.test/v1/rates/*",
        vec![
            FakeResponse::failed_connection(),
            FakeResponse::status(503),
            FakeResponse::json(200, &BTreeMap::from([("rate", "18.50")])).unwrap(),
        ],
    );

    let client = fake
        .client("rates", "https://api.example.test/v1")
        .expect("client");

    let resp = client.get("/rates/USD-ZAR").await.expect("should succeed");
    assert!(resp.is_success());
    let body: BTreeMap<String, String> = resp.json("rates").expect("json");
    assert_eq!(body.get("rate").map(String::as_str), Some("18.50"));

    fake.assert_sent_count(3);
    fake.assert_sent(|r| r.method == Method::GET && r.path == "/v1/rates/USD-ZAR");
    fake.assert_not_sent(|r| r.path == "/v1/other");

    // Unmatched path is refused by default (no stray requests).
    assert!(client.get("/unmatched").await.is_err());
}
