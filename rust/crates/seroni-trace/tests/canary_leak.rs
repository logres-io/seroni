//! Planted-canary telemetry leak test reading `conformance/trace/canaries.json`.
//!
//! Pushes planted PII, secret, SQL literal, file path, and JSON body values through tracing,
//! SQL scrubbing, and error scrubbing, then asserts none of them appear in exported spans or
//! encoded OTLP JSON.

#![allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]

use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::Path;
use std::sync::{Arc, Mutex};

use serde::Deserialize;
use seroni_core::{FixedClock, Secret};
use seroni_trace::{
    ATTR_QUERY_TEXT, CompletedSpan, RootOptions, SpanKind, Tracer, TracerOptions, attr_str,
    encode_otlp, scrub_sql,
};

#[derive(Deserialize)]
struct CanaryFile {
    canaries: BTreeMap<String, String>,
}

fn load_canaries() -> BTreeMap<String, String> {
    let path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../conformance/trace/canaries.json");
    let raw = fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("failed to read {}: {e}", path.display()));
    let parsed: CanaryFile = serde_json::from_str(&raw).expect("valid canaries.json");
    parsed.canaries
}

#[tokio::test]
async fn planted_canaries_never_reach_exported_spans_or_otlp() {
    let canaries = load_canaries();
    let collected: Arc<Mutex<Vec<CompletedSpan>>> = Arc::new(Mutex::new(Vec::new()));
    let sink_collected = Arc::clone(&collected);
    let clock = Arc::new(FixedClock::at(
        "2026-12-12T07:00:00Z".parse().expect("valid timestamp"),
    ));

    let mut opts = TracerOptions::new(clock).with_sink(Arc::new(move |batch| {
        sink_collected.lock().expect("lock").extend(batch);
    }));
    opts.sample_ratio = 1.0;
    let tracer = Tracer::new(opts).expect("valid tracer");

    let sql_raw = format!(
        "-- name: FindCustomer :one\nSELECT id FROM customers WHERE email = '{}' AND note = $tag${}$tag$ AND seq = {} AND id = $1",
        canaries["sqlStringLiteral"], canaries["sqlDollarLiteral"], canaries["sqlNumberLiteral"],
    );
    let scrubbed = scrub_sql(&sql_raw);
    assert!(scrubbed.contains("-- name: FindCustomer :one"));
    assert!(scrubbed.contains("$1"));

    let secret = Secret::new(canaries["secretToken"].clone());

    let root = tracer.root(SpanKind::Server, "GET /customers/{id}", RootOptions::new());
    seroni_trace::scope(root.clone(), async {
        let db_span = seroni_trace::start(
            "db FindCustomer",
            SpanKind::Client,
            [attr_str(ATTR_QUERY_TEXT, scrubbed)],
        );
        db_span.end();

        let json_span = seroni_trace::start("decode-body", SpanKind::Internal, []);
        let bad_json = format!("{{\"bad\": {}}}", canaries["jsonBodyFragment"]);
        let json_err = serde_json::from_str::<serde_json::Value>(&bad_json).unwrap_err();
        json_span.fail_error(&json_err);
        json_span.end();

        let io_span = seroni_trace::start("read-key", SpanKind::Internal, []);
        let io_err = io::Error::new(
            io::ErrorKind::NotFound,
            format!("open {}: no such file", canaries["filePathSecret"]),
        );
        io_span.fail_error(&io_err);
        io_span.end();

        let secret_span = seroni_trace::start(
            "secret-format",
            SpanKind::Internal,
            [attr_str("secret.debug", format!("{secret:?}"))],
        );
        secret_span.end();
    })
    .await;
    root.end();

    let spans = collected.lock().expect("lock").clone();
    assert!(!spans.is_empty(), "expected exported spans");
    let otlp = String::from_utf8(encode_otlp(
        &[attr_str("service.name", "canary-test")],
        &spans,
    ))
    .expect("valid utf-8 otlp");

    for (name, canary) in &canaries {
        assert!(
            !otlp.contains(canary.as_str()),
            "canary `{name}` ({canary}) leaked into exported OTLP payload:\n{otlp}"
        );
    }
}
