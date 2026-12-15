//! Conformance & integration tests for `seroni-trace` (`docs/contracts/tracing.md`).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU16, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap as AxumHeaderMap, StatusCode};
use axum::routing::post;
use http::HeaderMap;
use http::header::{HeaderName, HeaderValue};
use jiff::{SignedDuration, Timestamp};
use serde_json::Value;
use seroni_core::config::Environment;
use seroni_core::health::CheckResult;
use seroni_core::metrics::{Metrics, Snapshot};
use seroni_core::{
    AppBuilder, AppName, ApplicationCode, BoxFuture, CausationId, ClientId, Clock, Context,
    CorrelationId, ExecutionId, FixedClock, ManualClock, Permission, PrincipalId, PrincipalKind,
};
use seroni_flags::{
    ClientOverride, FlagState, Flags, TRACING_CAPTURE_KEY, ValueType, tracing_capture,
};
use seroni_trace::{
    ATTR_QUERY_TEXT, ATTR_TRUNCATED, AttrValue, BuildOptions, CompletedSpan, ExportError,
    ExportQueue, IdGenerator, KeepReason, MAX_ATTRS, MAX_EVENTS, MemoryExporter, OtlpHttpExporter,
    OtlpOptions, QueueOptions, RESULT_DROPPED_QUEUE, RESULT_DROPPED_SEND, RESULT_EXPORTED,
    RootOptions, SpanContext, SpanExporter, SpanId, SpanKind, SpanStatus, TraceId, Tracer,
    TracerOptions, TracingModule, apply_trace_keep, attr_bool, attr_f64, attr_i64, attr_str,
    build_tracing, current, extract_headers, format_traceparent, inject_headers,
    inject_http_headers, inject_outgoing_http_headers, is_late_delivery, log_fields,
    outbox_headers, outbox_headers_at, parse_traceparent, scope, sql_span_name, start,
    state_without_written_at, state_written_at, traced, traced_with, valid_tracestate, written_at,
};
use tokio::net::TcpListener;

const TRACE_HEX: &str = "4bf92f3577b34da6a3ce929d0e0e4736";
const SPAN_HEX: &str = "00f067aa0ba902b7";

fn metric_value(snapshot: &Snapshot, name: &str, labels: &[&str]) -> Option<f64> {
    snapshot
        .families()
        .iter()
        .find(|f| f.name == name)
        .and_then(|f| {
            f.samples
                .iter()
                .find(|s| {
                    s.label_values
                        .iter()
                        .map(String::as_str)
                        .eq(labels.iter().copied())
                })
                .map(|s| s.value)
        })
}

#[test]
fn w3c_traceparent_parsing_and_formatting_edge_cases() {
    for flags in ["00", "01"] {
        let raw = format!("00-{TRACE_HEX}-{SPAN_HEX}-{flags}");
        let sc = parse_traceparent(&raw).expect("valid traceparent");
        assert_eq!(sc.trace_id.to_hex(), TRACE_HEX);
        assert_eq!(sc.span_id.to_hex(), SPAN_HEX);
        assert_eq!(sc.is_sampled(), flags == "01");
        assert_eq!(format_traceparent(&sc), raw);
    }

    // Only bit 0 is read; framework always writes 00 or 01.
    let unsampled = parse_traceparent(&format!("00-{TRACE_HEX}-{SPAN_HEX}-fe")).unwrap();
    assert!(!unsampled.is_sampled());
    assert_eq!(
        format_traceparent(&unsampled),
        format!("00-{TRACE_HEX}-{SPAN_HEX}-00")
    );
    let sampled = parse_traceparent(&format!("00-{TRACE_HEX}-{SPAN_HEX}-03")).unwrap();
    assert!(sampled.is_sampled());
    assert_eq!(
        format_traceparent(&sampled),
        format!("00-{TRACE_HEX}-{SPAN_HEX}-01")
    );

    // Future versions: 55 chars or 55 + '-' + trailing ignored.
    let future =
        parse_traceparent(&format!("01-{TRACE_HEX}-{SPAN_HEX}-01-extra-future-field")).unwrap();
    assert_eq!(future.trace_id.to_hex(), TRACE_HEX);
    assert!(future.is_sampled());
    assert!(parse_traceparent(&format!("cc-{TRACE_HEX}-{SPAN_HEX}-00")).is_some());

    // Invalid inputs rejected.
    let invalid = [
        String::new(),
        format!("00-{TRACE_HEX}-{SPAN_HEX}-0"),
        format!("ff-{TRACE_HEX}-{SPAN_HEX}-01"),
        format!("00-{TRACE_HEX}-{SPAN_HEX}-01-extra"),
        format!("01-{TRACE_HEX}-{SPAN_HEX}-01extra"),
        format!("00-{}-{SPAN_HEX}-01", TRACE_HEX.to_uppercase()),
        format!("00-{TRACE_HEX}-{}-01", SPAN_HEX.to_uppercase()),
        format!("00-{}-{SPAN_HEX}-01", "0".repeat(32)),
        format!("00-{TRACE_HEX}-{}-01", "0".repeat(16)),
        format!("00-{}-{SPAN_HEX}-01", "z".repeat(32)),
        format!("00-{TRACE_HEX}-{SPAN_HEX}-gg"),
        format!("00_{TRACE_HEX}_{SPAN_HEX}_01"),
        format!("0x-{TRACE_HEX}-{SPAN_HEX}-01"),
    ];
    for case in &invalid {
        assert!(parse_traceparent(case).is_none(), "should reject {case:?}");
    }
}

#[test]
fn header_extraction_injection_and_outbox_headers() {
    // Multiple tracestate headers joined; duplicate traceparent rejected.
    let mut headers = HeaderMap::new();
    headers.insert(
        HeaderName::from_static("traceparent"),
        HeaderValue::from_str(&format!("  00-{TRACE_HEX}-{SPAN_HEX}-01  ")).unwrap(),
    );
    headers.append(
        HeaderName::from_static("tracestate"),
        HeaderValue::from_static("vendor=a"),
    );
    headers.append(
        HeaderName::from_static("tracestate"),
        HeaderValue::from_static("other=b"),
    );
    let sc = extract_headers(&headers).unwrap();
    assert_eq!(sc.trace_state, "vendor=a,other=b");

    // Duplicate traceparent -> None.
    headers.append(
        HeaderName::from_static("traceparent"),
        HeaderValue::from_str(&format!("00-{TRACE_HEX}-{SPAN_HEX}-01")).unwrap(),
    );
    assert!(extract_headers(&headers).is_none());

    // Invalid tracestate (>512 bytes, control char, non-ASCII) dropped while keeping traceparent.
    for bad_state in [
        format!("k={}", "v".repeat(511)),
        "k=a\tb".to_owned(),
        "k=é".to_owned(),
    ] {
        assert!(!valid_tracestate(&bad_state));
    }
    assert!(valid_tracestate(&format!("k={}", "v".repeat(510))));

    // BTreeMap inject_headers & HeaderMap inject_http_headers.
    let mut map = BTreeMap::new();
    inject_headers(&sc, &mut map);
    assert_eq!(
        map.get("traceparent").map(String::as_str),
        Some(format!("00-{TRACE_HEX}-{SPAN_HEX}-01").as_str())
    );
    assert_eq!(
        map.get("tracestate").map(String::as_str),
        Some("vendor=a,other=b")
    );

    // Outbox JSONB headers + fw=t{secs} timestamp + 512-byte truncation + outgoing strip.
    let written = Timestamp::from_second(1_796_290_200).unwrap();
    let json_plain = outbox_headers(&sc);
    assert_eq!(
        json_plain["traceparent"],
        format!("00-{TRACE_HEX}-{SPAN_HEX}-01")
    );
    assert_eq!(json_plain["tracestate"], "vendor=a,other=b");
    assert_eq!(outbox_headers(&SpanContext::invalid()), Value::Null);

    let json_stamped = outbox_headers_at(&sc, written);
    let ts_str = json_stamped["tracestate"].as_str().unwrap();
    assert_eq!(ts_str, "fw=t1796290200,vendor=a,other=b");
    assert_eq!(written_at(ts_str), Some(written));
    assert!(!is_late_delivery(
        ts_str,
        written + SignedDuration::from_hours(1)
    ));
    assert!(is_late_delivery(
        ts_str,
        written + SignedDuration::from_secs(3601)
    ));

    // Outgoing HTTP strips fw=... entry.
    let mut out_http = HeaderMap::new();
    let sc_with_fw = sc.clone().with_trace_state(ts_str);
    inject_outgoing_http_headers(&sc_with_fw, &mut out_http);
    assert_eq!(
        out_http.get("tracestate").unwrap().to_str().unwrap(),
        "vendor=a,other=b"
    );
    assert_eq!(state_without_written_at(ts_str), "vendor=a,other=b");

    // Truncates trailing entries to stay <= 512 bytes.
    let long = format!("a={},b={}", "x".repeat(300), "y".repeat(300));
    let truncated = state_written_at(&long, written);
    assert!(truncated.len() <= 512);
    assert_eq!(truncated, format!("fw=t1796290200,a={}", "x".repeat(300)));

    // inject_http_headers preserves full context when valid and skips invalid.
    let mut http_hdrs = HeaderMap::new();
    inject_http_headers(&sc, &mut http_hdrs);
    assert_eq!(
        http_hdrs.get("traceparent").unwrap().to_str().unwrap(),
        format!("00-{TRACE_HEX}-{SPAN_HEX}-01")
    );
}

#[tokio::test]
async fn nested_task_local_spans_limits_and_noop_fast_path() {
    // Outside any trace: no-op fast path.
    assert!(current().is_none());
    let orphan = start("orphan", SpanKind::Internal, [attr_str("k", "v")]);
    assert!(!orphan.is_recording());
    assert!(!orphan.context().is_valid());
    orphan.end();

    let clock = Arc::new(ManualClock::starting_at(
        Timestamp::from_second(1_796_288_400).unwrap(),
    ));
    let recorder = MemoryExporter::new();
    let tracer = Tracer::new(
        TracerOptions::new(Arc::clone(&clock) as Arc<dyn Clock>)
            .with_ids(Arc::new(IdGenerator::seeded([7; 32])))
            .with_sink(recorder.sink())
            .with_sample_ratio(0.0)
            .with_slow_threshold(Duration::from_secs(2))
            .with_max_spans(10),
    )
    .unwrap();

    // Error in a nested child keeps the entire local part in completion order.
    let clock_in_db = Arc::clone(&clock);
    tracer
        .in_root(
            SpanKind::Server,
            "POST /orders",
            RootOptions::new().with_attr(attr_str("http.route", "/orders")),
            async {
                let root_ctx = current().unwrap();
                traced("usecase place-order", SpanKind::Internal, [], async {
                    let uc_ctx = current().unwrap();
                    assert_eq!(uc_ctx.trace_id, root_ctx.trace_id);
                    assert_ne!(uc_ctx.span_id, root_ctx.span_id);

                    traced_with(
                        "db InsertOrder",
                        SpanKind::Client,
                        [attr_str(
                            ATTR_QUERY_TEXT,
                            "INSERT INTO orders (id) VALUES ($1)",
                        )],
                        |db_span| async move {
                            assert!(db_span.is_recording());
                            clock_in_db.advance(SignedDuration::from_millis(5));
                            db_span.add_event("retry", [attr_i64("attempt", 1)]);
                            db_span.fail("connection reset");
                        },
                    )
                    .await;
                })
                .await;
            },
        )
        .await;

    let spans = recorder.spans();
    assert_eq!(spans.len(), 3);
    assert_eq!(spans[0].name, "db InsertOrder");
    assert_eq!(spans[1].name, "usecase place-order");
    assert_eq!(spans[2].name, "POST /orders");
    assert_eq!(spans[0].status, SpanStatus::Error);
    assert_eq!(spans[0].status_message.as_deref(), Some("connection reset"));
    assert_eq!(spans[0].duration(), SignedDuration::from_millis(5));
    assert_eq!(spans[0].parent_span_id, Some(spans[1].span_id));
    assert_eq!(spans[1].parent_span_id, Some(spans[2].span_id));
    assert_eq!(spans[2].parent_span_id, None);
    assert_eq!(spans[0].trace_id, spans[2].trace_id);

    // Attribute truncation (200 bytes for normal, 4000 for db.query.text), max 32 attrs & events.
    recorder.clear();
    let long_normal = "a".repeat(300);
    let long_sql = "S".repeat(4500);
    let root = tracer.root(SpanKind::Internal, "limits", RootOptions::new());
    root.keep(KeepReason::Capture);
    root.set_attr(attr_str("normal", long_normal));
    root.set_attr(attr_str(ATTR_QUERY_TEXT, long_sql));
    for i in 0..40 {
        root.set_attr(attr_i64(format!("k{i}"), i));
        root.add_event(format!("ev{i}"), []);
    }
    // Unclosed child is automatically ended when parent ends.
    let unclosed = tracer.start_child(&root, SpanKind::Internal, "forgot-to-end", []);
    assert!(unclosed.is_recording());
    root.end();
    assert!(!unclosed.is_recording());

    let recorded = recorder.spans();
    assert_eq!(recorded.len(), 2);
    assert_eq!(recorded[0].name, "forgot-to-end");
    let lim = &recorded[1];
    assert_eq!(lim.attrs.len(), MAX_ATTRS);
    assert!(lim.dropped_attrs > 0);
    assert_eq!(lim.events.len(), MAX_EVENTS);
    assert_eq!(lim.dropped_events, 8);
    assert_eq!(lim.attr("normal"), Some(&AttrValue::Str("a".repeat(200))));
    assert_eq!(
        lim.attr(ATTR_QUERY_TEXT),
        Some(&AttrValue::Str("S".repeat(4000)))
    );

    // Max spans per part drops excess non-root spans and tags fw.trace.truncated = true on root.
    recorder.clear();
    let cap_root = tracer.root(SpanKind::Server, "many", RootOptions::new());
    cap_root.keep(KeepReason::Capture);
    for i in 0..15 {
        let c = tracer.start_child(&cap_root, SpanKind::Internal, format!("child-{i}"), []);
        c.end();
    }
    cap_root.end();
    let capped = recorder.spans();
    // 10 children + 1 root = 11 spans; 5 children dropped.
    assert_eq!(capped.len(), 11);
    let root_span = capped.last().unwrap();
    assert_eq!(root_span.name, "many");
    assert_eq!(root_span.attr(ATTR_TRUNCATED), Some(&AttrValue::Bool(true)));

    // Non-recording tracer (exporter=none) propagates IDs without recording.
    let noop_tracer = Tracer::noop(Arc::clone(&clock) as Arc<dyn Clock>);
    assert!(!noop_tracer.is_recording());
    let noop_root = noop_tracer.root(SpanKind::Server, "GET /ping", RootOptions::new());
    assert!(!noop_root.is_recording());
    assert!(noop_root.context().is_valid());
    scope(noop_root.clone(), async {
        let child = start("child", SpanKind::Internal, []);
        assert!(!child.is_recording());
        assert_eq!(child.context().trace_id, noop_root.context().trace_id);
        child.end();
    })
    .await;
    noop_root.end();
}

#[tokio::test]
async fn sampling_late_delivery_keep_header_and_tracing_capture_flag_gauges() {
    let clock = Arc::new(ManualClock::starting_at(
        Timestamp::from_second(1_796_290_200).unwrap(),
    ));
    let decisions: Arc<Mutex<Vec<seroni_trace::Decision>>> = Arc::new(Mutex::new(Vec::new()));
    let decisions_hook = Arc::clone(&decisions);
    let recorder = MemoryExporter::new();

    // Deterministic head sampling agreement across two independent tracers.
    let t1 = Tracer::new(
        TracerOptions::new(Arc::clone(&clock) as Arc<dyn Clock>).with_sample_ratio(0.1),
    )
    .unwrap();
    let t2 = Tracer::new(
        TracerOptions::new(Arc::clone(&clock) as Arc<dyn Clock>)
            .with_ids(Arc::new(IdGenerator::seeded([99; 32])))
            .with_sample_ratio(0.1),
    )
    .unwrap();
    let id_gen = IdGenerator::seeded([5; 32]);
    let mut in_share_count = 0usize;
    for _ in 0..2000 {
        let tid = id_gen.trace_id();
        assert_eq!(t1.in_share(tid), t2.in_share(tid));
        if t1.in_share(tid) {
            in_share_count += 1;
        }
    }
    assert!(
        (120..=280).contains(&in_share_count),
        "expected ~200 in share of 0.1, got {in_share_count}"
    );

    // Tracer with ratio 0 so only explicit rules keep parts.
    let tracer = Tracer::new(
        TracerOptions::new(Arc::clone(&clock) as Arc<dyn Clock>)
            .with_sink(recorder.sink())
            .with_sample_ratio(0.0)
            .with_slow_threshold(Duration::from_secs(2))
            .with_decided(Arc::new(move |d| {
                decisions_hook.lock().unwrap().push(d);
            })),
    )
    .unwrap();

    // Parent-based sampling: verified vs unverified caller.
    let caller = parse_traceparent(&format!("00-{TRACE_HEX}-{SPAN_HEX}-01"))
        .unwrap()
        .with_trace_state("vendor=a");
    let unverified = tracer.root(
        SpanKind::Consumer,
        "unverified",
        RootOptions::new().child_of(caller.clone(), false),
    );
    assert_eq!(unverified.context().trace_id, caller.trace_id);
    assert!(!unverified.context().is_sampled());
    unverified.end();
    assert_eq!(
        decisions.lock().unwrap().pop().unwrap().reason,
        KeepReason::No
    );
    assert!(recorder.spans().is_empty());

    let verified = tracer.root(
        SpanKind::Consumer,
        "verified",
        RootOptions::new().child_of(caller.clone(), true),
    );
    assert_eq!(verified.context().trace_id, caller.trace_id);
    assert!(verified.context().is_sampled());
    verified.end();
    assert_eq!(
        decisions.lock().unwrap().pop().unwrap().reason,
        KeepReason::Caller
    );
    assert_eq!(recorder.spans().len(), 1);
    recorder.clear();

    // Late delivery (> 1 hour) starts a new trace linked back to producer.
    let old_ts = clock.now() - SignedDuration::from_secs(3700);
    let late_caller = caller
        .clone()
        .with_trace_state(state_written_at("vendor=a", old_ts));
    let late_root = tracer.root(
        SpanKind::Consumer,
        "late-delivery",
        RootOptions::new().from_incoming(late_caller.clone(), true, clock.now()),
    );
    assert_ne!(late_root.context().trace_id, late_caller.trace_id);
    assert!(late_root.context().is_sampled());
    late_root.end();
    let late_spans = recorder.spans();
    assert_eq!(late_spans.len(), 1);
    assert_eq!(late_spans[0].parent_span_id, None);
    assert_eq!(late_spans[0].links.len(), 1);
    assert_eq!(late_spans[0].links[0].trace_id, late_caller.trace_id);
    assert_eq!(late_spans[0].links[0].span_id, late_caller.span_id);
    recorder.clear();
    decisions.lock().unwrap().clear();

    // Slow threshold keeps normal root, but exempts streamed root.
    let slow_root = tracer.root(SpanKind::Server, "GET /slow", RootOptions::new());
    clock.advance(SignedDuration::from_secs(2));
    slow_root.end();
    assert_eq!(
        decisions.lock().unwrap().pop().unwrap().reason,
        KeepReason::Slow
    );
    recorder.clear();

    let sse_root = tracer.root(SpanKind::Server, "GET /events", RootOptions::new());
    sse_root.mark_stream();
    clock.advance(SignedDuration::from_secs(10));
    sse_root.end();
    assert_eq!(
        decisions.lock().unwrap().pop().unwrap().reason,
        KeepReason::No
    );

    // X-Trace-Keep: 1 requires {app}:admin:tracing:capture permission.
    let mut keep_hdrs = HeaderMap::new();
    keep_hdrs.insert(
        HeaderName::from_static("x-trace-keep"),
        HeaderValue::from_static("1"),
    );
    let cx_no_perm = Context::new(ClientId::new("clt_1").unwrap());
    let s1 = tracer.root(SpanKind::Server, "no-perm", RootOptions::new());
    apply_trace_keep(&s1, &keep_hdrs, &cx_no_perm, Some("orders"));
    s1.end();
    assert_eq!(
        decisions.lock().unwrap().pop().unwrap().reason,
        KeepReason::No
    );

    let cx_with_perm = Context::new(ClientId::new("clt_1").unwrap())
        .with_permissions([Permission::new("orders:admin:tracing:capture").unwrap()]);
    let s2 = tracer.root(SpanKind::Server, "with-perm", RootOptions::new());
    apply_trace_keep(&s2, &keep_hdrs, &cx_with_perm, Some("orders"));
    assert!(s2.context().is_sampled());
    s2.end();
    assert_eq!(
        decisions.lock().unwrap().pop().unwrap().reason,
        KeepReason::Asked
    );
    recorder.clear();

    // Per-client tracing-capture flag override + live gauges fw_tracing_capture_clients/all.
    let metrics = Metrics::memory(100).unwrap();
    let flags = Flags::new(vec![tracing_capture()]).unwrap();
    tracer.attach_flags(flags.clone(), Some(&metrics)).unwrap();

    let snap0 = metrics.snapshot();
    assert_eq!(
        metric_value(&snap0, "fw_tracing_capture_clients", &[]),
        Some(0.0)
    );
    assert_eq!(
        metric_value(&snap0, "fw_tracing_capture_all", &[]),
        Some(0.0)
    );

    let mut overrides = BTreeMap::new();
    overrides.insert(
        "clt_watched".to_owned(),
        ClientOverride {
            client_identifier: "watched".to_owned(),
            value: Some(Value::Bool(true)),
            locked: false,
            sub_rules: Vec::new(),
        },
    );
    flags.set_state(FlagState {
        key: TRACING_CAPTURE_KEY.to_owned(),
        value_type: ValueType::Bool,
        default_value: Some(Value::Bool(false)),
        killed: false,
        salt: String::new(),
        rules: Vec::new(),
        client_overrides: overrides.clone(),
    });

    let snap1 = metrics.snapshot();
    assert_eq!(
        metric_value(&snap1, "fw_tracing_capture_clients", &[]),
        Some(1.0)
    );
    assert_eq!(
        metric_value(&snap1, "fw_tracing_capture_all", &[]),
        Some(0.0)
    );

    // Watched client is captured; unwatched client is not.
    let cx_watched = Context::new(ClientId::new("clt_watched").unwrap());
    let cx_other = Context::new(ClientId::new("clt_other").unwrap());

    let sw = tracer.root(SpanKind::Server, "watched-req", RootOptions::new());
    tracer.apply_context(&sw, &cx_watched);
    assert!(sw.context().is_sampled());
    sw.end();
    assert_eq!(
        decisions.lock().unwrap().pop().unwrap().reason,
        KeepReason::Capture
    );
    assert_eq!(recorder.spans().len(), 1);
    recorder.clear();

    let so = tracer.root(SpanKind::Server, "other-req", RootOptions::new());
    tracer.apply_context(&so, &cx_other);
    assert!(!so.context().is_sampled());
    so.end();
    assert_eq!(
        decisions.lock().unwrap().pop().unwrap().reason,
        KeepReason::No
    );
    assert!(recorder.spans().is_empty());

    // Global default true sets fw_tracing_capture_all = 1 and captures every client.
    flags.set_state(FlagState {
        key: TRACING_CAPTURE_KEY.to_owned(),
        value_type: ValueType::Bool,
        default_value: Some(Value::Bool(true)),
        killed: false,
        salt: String::new(),
        rules: Vec::new(),
        client_overrides: overrides,
    });
    let snap2 = metrics.snapshot();
    assert_eq!(
        metric_value(&snap2, "fw_tracing_capture_clients", &[]),
        Some(1.0)
    );
    assert_eq!(
        metric_value(&snap2, "fw_tracing_capture_all", &[]),
        Some(1.0)
    );

    let so2 = tracer.root(SpanKind::Server, "all-captured", RootOptions::new());
    tracer.apply_context(&so2, &cx_other);
    so2.end();
    assert_eq!(
        decisions.lock().unwrap().pop().unwrap().reason,
        KeepReason::Capture
    );
}

#[test]
fn sql_statement_naming_and_log_correlation() {
    assert_eq!(
        sql_span_name("-- name: FindOrderById :one\nSELECT * FROM orders WHERE id = $1"),
        "db FindOrderById"
    );
    assert_eq!(
        sql_span_name("\n  -- name: list_open_orders :many\nSELECT id FROM orders"),
        "db list_open_orders"
    );
    assert_eq!(
        sql_span_name("-- name: Bad-Name :one\nSELECT 1"),
        "db OTHER"
    );
    assert_eq!(sql_span_name("select 1"), "db SELECT");
    assert_eq!(sql_span_name("  INSERT INTO t VALUES ($1)"), "db INSERT");
    assert_eq!(sql_span_name("BEGIN"), "db BEGIN");
    assert_eq!(sql_span_name("COMMIT"), "db COMMIT");
    assert_eq!(sql_span_name("ROLLBACK"), "db ROLLBACK");
    assert_eq!(
        sql_span_name("WITH cte AS (SELECT 1) SELECT * FROM cte"),
        "db WITH"
    );
    assert_eq!(sql_span_name("unknown_verb foo"), "db OTHER");
    assert_eq!(sql_span_name(""), "db OTHER");
}

#[tokio::test]
async fn log_fields_correlate_active_span_and_context_without_leaking_names() {
    let clock = Arc::new(FixedClock::at(
        Timestamp::from_second(1_796_288_400).unwrap(),
    ));
    let tracer = Tracer::noop(clock);
    let cx = Context::new(ClientId::new("acme").unwrap())
        .with_principal_of_kind(PrincipalId::new("usr_42").unwrap(), PrincipalKind::User)
        .with_subject_name("Secret Display Name")
        .with_application(ApplicationCode::new("orders").unwrap())
        .with_correlation(CorrelationId::new("corr-99").unwrap())
        .with_causation(CausationId::new("evt-7").unwrap())
        .with_execution(ExecutionId::new("exec-3").unwrap());

    tracer
        .in_root(SpanKind::Server, "GET /orders", RootOptions::new(), async {
            let sc = current().unwrap();
            let fields = log_fields(Some(&cx));
            assert_eq!(fields.get("trace_id"), Some(&sc.trace_id.to_hex()));
            assert_eq!(fields.get("span_id"), Some(&sc.span_id.to_hex()));
            assert_eq!(fields.get("client").map(String::as_str), Some("acme"));
            assert_eq!(fields.get("subject").map(String::as_str), Some("usr_42"));
            assert_eq!(
                fields.get("correlation_id").map(String::as_str),
                Some("corr-99")
            );
            assert_eq!(
                fields.get("principal_kind").map(String::as_str),
                Some("USER")
            );
            assert_eq!(
                fields.get("application").map(String::as_str),
                Some("orders")
            );
            assert_eq!(
                fields.get("causation_id").map(String::as_str),
                Some("evt-7")
            );
            assert_eq!(
                fields.get("execution_id").map(String::as_str),
                Some("exec-3")
            );
            assert!(
                fields.values().all(|v| !v.contains("Secret Display Name")),
                "subject_name must never appear in log_fields"
            );
        })
        .await;
}

struct ReceivedBatch {
    content_type: String,
    api_key: String,
    traceparent: Option<String>,
    body: Value,
}

#[derive(Clone)]
struct CollectorState {
    status: Arc<AtomicU16>,
    received: Arc<Mutex<Vec<ReceivedBatch>>>,
}

async fn collect_traces(
    State(state): State<CollectorState>,
    headers: AxumHeaderMap,
    body: Bytes,
) -> StatusCode {
    let content_type = headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
    let api_key = headers
        .get("x-collector-key")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
    let traceparent = headers
        .get("traceparent")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let parsed: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    state.received.lock().unwrap().push(ReceivedBatch {
        content_type,
        api_key,
        traceparent,
        body: parsed,
    });
    StatusCode::from_u16(state.status.load(Ordering::Relaxed)).unwrap_or(StatusCode::OK)
}

#[tokio::test]
async fn otlp_http_exporter_posts_to_local_axum_server_and_handles_errors() {
    let state = CollectorState {
        status: Arc::new(AtomicU16::new(200)),
        received: Arc::new(Mutex::new(Vec::new())),
    };
    let app = Router::new()
        .route("/v1/traces", post(collect_traces))
        .with_state(state.clone());

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    let clock = Arc::new(FixedClock::at(
        Timestamp::from_second(1_796_288_400).unwrap(),
    ));
    let recorder = MemoryExporter::new();
    let tracer = Tracer::new(
        TracerOptions::new(clock)
            .with_sink(recorder.sink())
            .with_sample_ratio(1.0),
    )
    .unwrap();
    let root = tracer.root(
        SpanKind::Server,
        "GET /orders/{id}",
        RootOptions::new().with_attrs([
            attr_str("http.request.method", "GET"),
            attr_i64("http.response.status_code", 200),
            attr_bool("fw.cached", false),
            attr_f64("fw.ratio", 0.25),
        ]),
    );
    let child = tracer.start_child(&root, SpanKind::Client, "db FindOrder", []);
    child.end();
    root.end();
    let spans = recorder.spans();

    let exporter = OtlpHttpExporter::new(
        OtlpOptions::new(format!("http://{addr}"))
            .with_header("X-Collector-Key", "secret-collector-key")
            .with_resource(vec![attr_str("service.name", "orders")]),
    )
    .unwrap();
    assert_eq!(exporter.endpoint(), format!("http://{addr}/v1/traces"));

    // Empty batch sends nothing.
    exporter.export(&[]).await.unwrap();
    assert!(state.received.lock().unwrap().is_empty());

    // Non-empty batch posts OTLP JSON with custom header and no traceparent.
    exporter.export(&spans).await.unwrap();
    {
        let rec = state.received.lock().unwrap();
        assert_eq!(rec.len(), 1);
        let batch = &rec[0];
        assert_eq!(batch.content_type, "application/json");
        assert_eq!(batch.api_key, "secret-collector-key");
        assert!(
            batch.traceparent.is_none(),
            "exporter calls must never carry traceparent"
        );
        let res_attrs = batch.body["resourceSpans"][0]["resource"]["attributes"]
            .as_array()
            .unwrap();
        assert_eq!(res_attrs[0]["key"], "service.name");
        assert_eq!(res_attrs[0]["value"]["stringValue"], "orders");
        let out_spans = batch.body["resourceSpans"][0]["scopeSpans"][0]["spans"]
            .as_array()
            .unwrap();
        assert_eq!(out_spans.len(), 2);
        assert_eq!(out_spans[0]["name"], "db FindOrder");
        assert_eq!(out_spans[1]["name"], "GET /orders/{id}");
    }

    // Collector returning 503 yields ExportError::HttpStatus(503) without leaking endpoint.
    state.status.store(503, Ordering::Relaxed);
    let err = exporter.export(&spans).await.unwrap_err();
    assert_eq!(err, ExportError::HttpStatus(503));
    assert!(!err.to_string().contains(&addr.to_string()));

    server.abort();
}

#[tokio::test]
async fn bounded_queue_drop_metrics_and_failure_health_threshold() {
    let clock = Arc::new(FixedClock::at(
        Timestamp::from_second(1_796_288_400).unwrap(),
    ));
    let metrics = Metrics::memory(100).unwrap();
    let mem = Arc::new(MemoryExporter::new());
    let queue = ExportQueue::new(
        QueueOptions::new(mem.clone(), Arc::clone(&clock) as Arc<dyn Clock>)
            .with_max_queue(5)
            .with_batch_size(3)
            .with_backoff(Duration::from_millis(1))
            .with_metrics(metrics.clone()),
    )
    .unwrap();

    let make_spans = |n: usize| -> Vec<CompletedSpan> {
        let now = clock.now();
        (0..n)
            .map(|i| CompletedSpan {
                trace_id: TraceId::from_bytes([1; 16]),
                span_id: SpanId::from_bytes([u8::try_from(i + 1).unwrap(); 8]),
                parent_span_id: None,
                trace_state: String::new(),
                name: format!("span-{i}"),
                kind: SpanKind::Internal,
                start_time: now,
                end_time: now,
                attrs: Vec::new(),
                events: Vec::new(),
                links: Vec::new(),
                status: SpanStatus::Unset,
                status_message: None,
                dropped_attrs: 0,
                dropped_events: 0,
            })
            .collect()
    };

    // Push 3 + 4 + 1 = 8 spans into capacity 5 -> 3 dropped immediately, 5 queued.
    queue.keep(make_spans(3));
    queue.keep(make_spans(4));
    queue.keep(make_spans(1));
    assert_eq!(queue.queued_len(), 5);

    queue.flush().await;
    assert_eq!(mem.spans().len(), 5);
    assert_eq!(mem.batches().len(), 2); // 3 + 2

    let snap = metrics.snapshot();
    assert_eq!(
        metric_value(&snap, "fw_tracing_dropped_spans_total", &[]),
        Some(3.0)
    );
    assert_eq!(
        metric_value(&snap, "fw_tracing_spans_total", &[RESULT_DROPPED_QUEUE]),
        Some(3.0)
    );
    assert_eq!(
        metric_value(&snap, "fw_tracing_spans_total", &[RESULT_EXPORTED]),
        Some(5.0)
    );

    // Close shuts down exporter and drops any spans arriving afterwards.
    queue.close().await.unwrap();
    assert!(mem.is_shutdown());
    queue.keep(make_spans(2));
    let snap_after = metrics.snapshot();
    assert_eq!(
        metric_value(&snap_after, "fw_tracing_dropped_spans_total", &[]),
        Some(5.0)
    );

    // Three consecutive failing batches flip is_failing() -> true (drives health check).
    struct FailingExporter {
        fail_remaining: AtomicUsize,
    }
    impl SpanExporter for FailingExporter {
        fn export<'a>(
            &'a self,
            _spans: &'a [CompletedSpan],
        ) -> BoxFuture<'a, Result<(), ExportError>> {
            let prev = self.fail_remaining.load(Ordering::Relaxed);
            if prev > 0 {
                self.fail_remaining.fetch_sub(1, Ordering::Relaxed);
                Box::pin(async { Err(ExportError::HttpStatus(503)) })
            } else {
                Box::pin(async { Ok(()) })
            }
        }
        fn shutdown<'a>(&'a self) -> BoxFuture<'a, Result<(), ExportError>> {
            Box::pin(async { Ok(()) })
        }
    }

    let fail_metrics = Metrics::memory(100).unwrap();
    let fail_exp = Arc::new(FailingExporter {
        fail_remaining: AtomicUsize::new(9), // 3 batches * 3 attempts each
    });
    let fail_q = ExportQueue::new(
        QueueOptions::new(fail_exp, Arc::clone(&clock) as Arc<dyn Clock>)
            .with_backoff(Duration::from_millis(1))
            .with_metrics(fail_metrics.clone()),
    )
    .unwrap();
    for _ in 0..3 {
        assert!(!fail_q.is_failing());
        fail_q.keep(make_spans(2));
        fail_q.flush().await;
    }
    assert!(fail_q.is_failing());
    let fsnap = fail_metrics.snapshot();
    assert_eq!(
        metric_value(&fsnap, "fw_tracing_spans_total", &[RESULT_DROPPED_SEND]),
        Some(6.0)
    );
    assert_eq!(
        metric_value(&fsnap, "fw_tracing_dropped_spans_total", &[]),
        Some(6.0)
    );

    // Next successful batch clears is_failing().
    fail_q.keep(make_spans(1));
    fail_q.flush().await;
    assert!(!fail_q.is_failing());
}

#[tokio::test]
async fn tracing_module_lifecycle_config_and_health_integration() {
    let dir = tempfile::tempdir().unwrap();
    let clock = Arc::new(FixedClock::at(
        Timestamp::from_second(1_796_288_400).unwrap(),
    ));
    let recorder = Arc::new(MemoryExporter::new());
    let flags = Flags::new(vec![tracing_capture()]).unwrap();

    let mut builder = AppBuilder::new(AppName::of("orders"))
        .config_dir(dir.path())
        .clock(clock)
        .environment(Environment::from_pairs([
            ("APP_ENV", "test"),
            ("TRACING_ENABLED", "true"),
            ("TRACING_SAMPLE_RATE", "1.0"),
            ("TRACING_SERVICE_NAME", "orders-svc"),
            ("TRACING_EXPORT_INTERVAL", "50ms"),
            ("TRACING_MAX_QUEUE", "128"),
        ]));
    let handles = builder.module(TracingModule);
    let configured = builder.configure().await.unwrap();

    let runtime_slot = Arc::new(Mutex::new(None));
    let slot_build = Arc::clone(&runtime_slot);
    let rec_build = Arc::clone(&recorder);
    let built = configured
        .build(async move |boot| {
            let rt = build_tracing(
                boot,
                &handles,
                BuildOptions {
                    exporter: Some(rec_build),
                    flags: Some(flags),
                    service_version: Some("1.2.3".to_owned()),
                    ids: None,
                },
            )?;
            assert_eq!(rt.config().service_name, "orders-svc");
            assert_eq!(rt.config().queue_size, 128);
            assert!(rt.database_tracing());
            *slot_build.lock().unwrap() = Some(rt);
            Ok(())
        })
        .await
        .unwrap();

    let running = built.start().await.unwrap();
    let report = running.health().check().await;
    assert_eq!(report.result("tracing"), Some(&CheckResult::Up));

    let rt = runtime_slot.lock().unwrap().clone().unwrap();
    rt.tracer()
        .in_root(
            SpanKind::Server,
            "GET /health-trace",
            RootOptions::new(),
            async {
                traced("child", SpanKind::Internal, [], async {}).await;
            },
        )
        .await;

    // Shutdown flushes queued spans and closes exporter.
    running.shutdown().await;
    assert!(recorder.is_shutdown());
    assert_eq!(recorder.spans().len(), 2);

    // Log exporter refused outside local/test.
    let mut prod_builder = AppBuilder::new(AppName::of("orders"))
        .config_dir(dir.path())
        .environment(Environment::from_pairs([
            ("APP_ENV", "production"),
            ("TRACING_EXPORTER", "log"),
        ]));
    let prod_handles = prod_builder.module(TracingModule);
    let prod_configured = prod_builder.configure().await.unwrap();
    let err = prod_configured
        .build(async move |boot| {
            let _ = build_tracing(boot, &prod_handles, BuildOptions::default())?;
            Ok(())
        })
        .await
        .unwrap_err();
    assert!(
        err.to_string().contains("local or test"),
        "expected env restriction error, got: {err}"
    );
}
