//! Distributed tracing, W3C Trace Context propagation, task-local spans, sampling,
//! `tracing-capture` integration, SQL statement naming, structured log correlation, and
//! OTLP/HTTP JSON export (`docs/contracts/tracing.md`).

mod config;
mod exporter;
mod ids;
mod log;
mod span;
mod sql;
mod tracer;
mod wire;

pub use config::{
    BuildOptions, MODULE_ID, TraceExporterKind, TracingConfig, TracingHandles, TracingModule,
    TracingRuntime, build_tracing, parse_otlp_headers, parse_sample_ratio, settings,
};
pub use exporter::{
    CountedHook, DEFAULT_BACKOFF, DEFAULT_BATCH_SIZE, DEFAULT_EXPORT_INTERVAL,
    DEFAULT_EXPORT_TIMEOUT, DEFAULT_QUEUE_SIZE, ExportError, ExportQueue, FAILING_AFTER,
    LogExporter, MemoryExporter, OtlpHttpExporter, OtlpOptions, QueueOptions,
    RESULT_DROPPED_PART_LIMIT, RESULT_DROPPED_QUEUE, RESULT_DROPPED_SEND, RESULT_EXPORTED,
    RESULT_NOT_KEPT, Recorder, SEND_RETRIES, SpanExporter, TimedHook, encode_otlp,
    validate_otlp_endpoint,
};
pub use ids::{IdGenerator, ParseIdError, SpanId, TraceFlags, TraceId};
pub use log::log_fields;
pub use span::{
    ATTR_ERROR_TYPE, ATTR_QUERY_TEXT, ATTR_TRUNCATED, ActiveSpan, Attr, AttrValue, CompletedSpan,
    Decision, KeepReason, MAX_ATTR_VALUE_BYTES, MAX_ATTRS, MAX_EVENTS, MAX_QUERY_TEXT_BYTES, Span,
    SpanEvent, SpanGuard, SpanKind, SpanLink, SpanStatus, attr_bool, attr_f64, attr_i64, attr_str,
    current, current_span, scope, start, start_guarded, traced, traced_with,
};
pub use sql::{scrub_sql, sql_query_name, sql_span_name};
pub use tracer::{
    CapturePredicate, DEFAULT_MAX_PART_AGE, DEFAULT_MAX_SPANS, DEFAULT_SAMPLE_RATIO,
    DEFAULT_SLOW_THRESHOLD, DecisionHook, RootOptions, SpanSink, TraceError, Tracer, TracerOptions,
    apply_trace_keep, capture_permission, register_capture_gauges,
};
pub use wire::{
    HEADER_TRACE_KEEP, HEADER_TRACEPARENT, HEADER_TRACESTATE, LATE_AFTER, MAX_TRACESTATE_LEN,
    SpanContext, extract_headers, extract_map, format_traceparent, inject_headers,
    inject_http_headers, inject_outgoing_http_headers, is_late_delivery, outbox_headers,
    outbox_headers_at, parse_traceparent, state_without_written_at, state_written_at,
    valid_tracestate, written_at,
};
