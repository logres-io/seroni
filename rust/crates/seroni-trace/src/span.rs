//! Spans, attributes, events, links, task-local propagation, and recording data types
//! (`docs/contracts/tracing.md` §1, §4, §6).

use std::any;
use std::error::Error as StdError;
use std::fmt;
use std::future::Future;
use std::io;
use std::sync::Arc;
use std::sync::atomic::Ordering;

use jiff::{SignedDuration, Timestamp};

use crate::ids::{SpanId, TraceFlags, TraceId};
use crate::tracer::Part;
use crate::wire::SpanContext;

/// Maximum number of attributes held on a single span (contract §6.3).
pub const MAX_ATTRS: usize = 32;
/// Maximum number of events held on a single span (contract §6.3).
pub const MAX_EVENTS: usize = 32;
/// Maximum byte length of a regular string attribute or error message (contract §6.3).
pub const MAX_ATTR_VALUE_BYTES: usize = 200;
/// Maximum byte length of `db.query.text` (contract §6.3).
pub const MAX_QUERY_TEXT_BYTES: usize = 4000;

/// Attribute key for SQL statement text with placeholders (allowed up to 4000 bytes).
pub const ATTR_QUERY_TEXT: &str = "db.query.text";
/// Attribute key for the error type on a failed span.
pub const ATTR_ERROR_TYPE: &str = "error.type";
/// Attribute key set on a root span when its local part hit `tracing.max-spans`.
pub const ATTR_TRUNCATED: &str = "fw.trace.truncated";

/// Which side of an operation a span represents (contract §1, §6.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SpanKind {
    /// Internal in-process operation (use case, loop run, client turn, lock wait, app span).
    Internal,
    /// Incoming synchronous request (HTTP server).
    Server,
    /// Outgoing synchronous call (HTTP client attempt, database statement).
    Client,
    /// Message producer.
    Producer,
    /// Asynchronous message/job consumer (dispatch handler, scheduled job).
    Consumer,
}

impl SpanKind {
    /// Contract name (`INTERNAL`, `SERVER`, `CLIENT`, `PRODUCER`, `CONSUMER`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Internal => "INTERNAL",
            Self::Server => "SERVER",
            Self::Client => "CLIENT",
            Self::Producer => "PRODUCER",
            Self::Consumer => "CONSUMER",
        }
    }

    /// OpenTelemetry OTLP numeric kind (`1=INTERNAL`, `2=SERVER`, `3=CLIENT`, `4=PRODUCER`,
    /// `5=CONSUMER`).
    #[must_use]
    pub const fn otlp_code(self) -> u8 {
        match self {
            Self::Internal => 1,
            Self::Server => 2,
            Self::Client => 3,
            Self::Producer => 4,
            Self::Consumer => 5,
        }
    }
}

impl fmt::Display for SpanKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Outcome status of a span (contract §6.3).
///
/// Expected outcomes (4xx, validation failures, business rules, `NotFound`, `NoChange`, nacks)
/// stay [`SpanStatus::Unset`] (or [`SpanStatus::Ok`]) and are recorded as attributes, never errors.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub enum SpanStatus {
    /// Default unset status.
    #[default]
    Unset,
    /// Explicitly succeeded.
    Ok,
    /// Unexpected error.
    Error,
}

/// Typed value carried by a span or event attribute.
#[derive(Debug, Clone, PartialEq)]
pub enum AttrValue {
    /// UTF-8 string (truncated to 200 bytes, or 4000 bytes for `db.query.text`).
    Str(String),
    /// 64-bit signed integer.
    Int(i64),
    /// 64-bit floating-point number.
    Float(f64),
    /// Boolean value.
    Bool(bool),
}

/// One key-value attribute on a span or span event.
#[derive(Debug, Clone, PartialEq)]
pub struct Attr {
    /// Attribute key (e.g. `http.route`, `fw.client`, `db.query.text`).
    pub key: String,
    /// Attribute value.
    pub value: AttrValue,
}

/// Constructs a string attribute.
#[must_use]
pub fn attr_str(key: impl Into<String>, value: impl Into<String>) -> Attr {
    Attr {
        key: key.into(),
        value: AttrValue::Str(value.into()),
    }
}

/// Constructs an `i64` attribute.
#[must_use]
pub fn attr_i64(key: impl Into<String>, value: i64) -> Attr {
    Attr {
        key: key.into(),
        value: AttrValue::Int(value),
    }
}

/// Constructs an `f64` attribute.
#[must_use]
pub fn attr_f64(key: impl Into<String>, value: f64) -> Attr {
    Attr {
        key: key.into(),
        value: AttrValue::Float(value),
    }
}

/// Constructs a `bool` attribute.
#[must_use]
pub fn attr_bool(key: impl Into<String>, value: bool) -> Attr {
    Attr {
        key: key.into(),
        value: AttrValue::Bool(value),
    }
}

impl Attr {
    /// Truncates string values to the contract's byte limit on a UTF-8 boundary.
    pub(crate) fn limited(mut self) -> Self {
        if let AttrValue::Str(ref mut s) = self.value {
            let limit = if self.key == ATTR_QUERY_TEXT {
                MAX_QUERY_TEXT_BYTES
            } else {
                MAX_ATTR_VALUE_BYTES
            };
            if s.len() > limit {
                let cut = cut_utf8(s, limit).to_owned();
                *s = cut;
            }
        }
        self
    }
}

/// Truncates `s` to at most `max_bytes` on a UTF-8 character boundary.
#[must_use]
pub(crate) fn cut_utf8(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

/// Inserts or updates attributes on `list`, enforcing [`MAX_ATTRS`], and returns how many
/// attributes were dropped.
pub(crate) fn apply_attrs(list: &mut Vec<Attr>, attrs: impl IntoIterator<Item = Attr>) -> usize {
    let mut dropped = 0;
    for raw in attrs {
        if raw.key.is_empty() {
            continue;
        }
        let attr = raw.limited();
        if let Some(existing) = list.iter_mut().find(|a| a.key == attr.key) {
            *existing = attr;
            continue;
        }
        if list.len() >= MAX_ATTRS {
            dropped += 1;
            continue;
        }
        list.push(attr);
    }
    dropped
}

/// A timestamped event attached to a span (e.g. a use-case conflict `retry`).
#[derive(Debug, Clone, PartialEq)]
pub struct SpanEvent {
    /// Event name.
    pub name: String,
    /// Instant the event occurred (from the injected [`seroni_core::Clock`]).
    pub time: Timestamp,
    /// Event attributes.
    pub attrs: Vec<Attr>,
}

/// A causal link to a span in another trace (e.g. a late outbox delivery or scheduled job).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct SpanLink {
    /// Linked trace identifier.
    pub trace_id: TraceId,
    /// Linked span identifier.
    pub span_id: SpanId,
}

/// A finished span passed to [`crate::SpanExporter`] and captured by [`crate::MemoryExporter`].
#[derive(Debug, Clone, PartialEq)]
pub struct CompletedSpan {
    /// Trace identifier shared by all spans in the trace.
    pub trace_id: TraceId,
    /// Unique identifier of this span.
    pub span_id: SpanId,
    /// Parent span identifier (`None` for a trace root).
    pub parent_span_id: Option<SpanId>,
    /// W3C `tracestate` carried by the trace (empty when absent).
    pub trace_state: String,
    /// Human/contract span name (e.g. `GET /orders`, `db GetOrder`).
    pub name: String,
    /// Span kind.
    pub kind: SpanKind,
    /// Start instant (from the injected clock).
    pub start_time: Timestamp,
    /// End instant (from the injected clock).
    pub end_time: Timestamp,
    /// Recorded attributes (at most [`MAX_ATTRS`]).
    pub attrs: Vec<Attr>,
    /// Recorded events (at most [`MAX_EVENTS`]).
    pub events: Vec<SpanEvent>,
    /// Causal links to other traces.
    pub links: Vec<SpanLink>,
    /// Span outcome status.
    pub status: SpanStatus,
    /// Short error message when `status == SpanStatus::Error` (truncated to 200 bytes).
    pub status_message: Option<String>,
    /// Count of attributes dropped for exceeding [`MAX_ATTRS`].
    pub dropped_attrs: usize,
    /// Count of events dropped for exceeding [`MAX_EVENTS`].
    pub dropped_events: usize,
}

impl CompletedSpan {
    /// Elapsed wall duration of the span (`end_time - start_time`).
    #[must_use]
    pub fn duration(&self) -> SignedDuration {
        self.end_time.duration_since(self.start_time)
    }

    /// Looks up an attribute value by key.
    #[must_use]
    pub fn attr(&self, key: &str) -> Option<&AttrValue> {
        self.attrs.iter().find(|a| a.key == key).map(|a| &a.value)
    }
}

/// Why a local trace part was kept or discarded (`fw_tracing_parts_total{kept}`, contract §7–§8).
///
/// Ordered from weakest to strongest. Reasons `Share`, `Caller`, `Asked`, and `Capture` are known
/// while the part runs and set the outgoing `sampled` flag; `Slow` and `Error` are decided when
/// the root ends.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[repr(u8)]
pub enum KeepReason {
    /// Not kept.
    No = 0,
    /// Trace ID fell within the deterministic `tracing.sample-ratio` share.
    Share = 1,
    /// Verified caller passed `sampled=1`.
    Caller = 2,
    /// Caller sent `X-Trace-Keep: 1` and held `{app}:admin:tracing:capture`.
    Asked = 3,
    /// Operator enabled the `tracing-capture` flag for the client (or globally).
    Capture = 4,
    /// Root span lasted at least `tracing.slow-threshold` (and was not marked as a stream).
    Slow = 5,
    /// At least one span in the local part ended with [`SpanStatus::Error`].
    Error = 6,
}

impl KeepReason {
    /// Prometheus label value for `fw_tracing_parts_total{kept}`.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::No => "no",
            Self::Share => "share",
            Self::Caller => "caller",
            Self::Asked => "asked",
            Self::Capture => "capture",
            Self::Slow => "slow",
            Self::Error => "error",
        }
    }

    /// Converts from the atomic `u8` representation.
    #[must_use]
    pub(crate) const fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::Share,
            2 => Self::Caller,
            3 => Self::Asked,
            4 => Self::Capture,
            5 => Self::Slow,
            6 => Self::Error,
            _ => Self::No,
        }
    }

    /// Whether this reason causes the local part to be exported.
    #[must_use]
    pub const fn is_kept(self) -> bool {
        !matches!(self, Self::No)
    }
}

impl fmt::Display for KeepReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Summary of the keep/drop decision made for a local part (or aged group).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Decision {
    /// Winning reason for keeping (or [`KeepReason::No`] if discarded).
    pub reason: KeepReason,
    /// Number of finished spans covered by this decision.
    pub spans: usize,
    /// Number of spans dropped because the part reached `tracing.max-spans`.
    pub dropped: usize,
}

#[derive(Clone)]
pub(crate) struct SpanInner {
    pub(crate) part: Arc<Part>,
    pub(crate) span_id: SpanId,
    pub(crate) seq: u64,
    pub(crate) is_root: bool,
}

/// Handle to an active span. Cheaply cloneable; safe for concurrent use; all mutating methods are
/// no-ops on a no-op, non-recording, or already-ended span.
#[derive(Clone, Default)]
pub struct Span {
    pub(crate) inner: Option<SpanInner>,
}

/// Alias for [`Span`], representing a live span handle.
pub type ActiveSpan = Span;

impl fmt::Debug for Span {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.inner {
            None => f.write_str("Span(noop)"),
            Some(inner) => f
                .debug_struct("Span")
                .field("trace_id", &inner.part.trace_id)
                .field("span_id", &inner.span_id)
                .field("recording", &inner.part.recording)
                .finish(),
        }
    }
}

impl Span {
    /// Returns a zero-overhead no-op span that does not record or propagate context.
    #[must_use]
    pub const fn noop() -> Self {
        Self { inner: None }
    }

    /// Returns the W3C [`SpanContext`] of this span (invalid/zero for a no-op span).
    ///
    /// `flags.is_sampled()` reflects whether this span's local part is already known to be kept.
    #[must_use]
    pub fn context(&self) -> SpanContext {
        let Some(inner) = &self.inner else {
            return SpanContext::invalid();
        };
        let sampled = KeepReason::from_u8(inner.part.mark.load(Ordering::Relaxed)).is_kept();
        SpanContext {
            trace_id: inner.part.trace_id,
            span_id: inner.span_id,
            flags: TraceFlags::from_sampled(sampled),
            trace_state: inner.part.trace_state.clone(),
        }
    }

    /// Reports whether this span is actively recording attributes, events, and timing.
    #[must_use]
    pub fn is_recording(&self) -> bool {
        let Some(inner) = &self.inner else {
            return false;
        };
        if !inner.part.recording || inner.seq == 0 {
            return false;
        }
        inner.part.is_live(inner.seq)
    }

    /// Renames the span while live (e.g. once an HTTP route pattern is matched).
    pub fn set_name(&self, name: impl Into<String>) {
        let Some(inner) = &self.inner else {
            return;
        };
        if !inner.part.recording || inner.seq == 0 {
            return;
        }
        inner.part.set_name(inner.seq, name.into());
    }

    /// Sets one attribute on the span, replacing any existing attribute with the same key.
    pub fn set_attr(&self, attr: Attr) {
        self.set_attrs([attr]);
    }

    /// Sets multiple attributes on the span, enforcing [`MAX_ATTRS`] and string length limits.
    pub fn set_attrs(&self, attrs: impl IntoIterator<Item = Attr>) {
        let Some(inner) = &self.inner else {
            return;
        };
        if !inner.part.recording || inner.seq == 0 {
            return;
        }
        inner.part.set_attrs(inner.seq, attrs);
    }

    /// Records a timestamped event on this span, up to [`MAX_EVENTS`].
    pub fn add_event(&self, name: impl Into<String>, attrs: impl IntoIterator<Item = Attr>) {
        let Some(inner) = &self.inner else {
            return;
        };
        if !inner.part.recording || inner.seq == 0 {
            return;
        }
        inner.part.add_event(inner.seq, name.into(), attrs);
    }

    /// Marks the local part as a long-lived stream (e.g. SSE), exempting it from the slow rule.
    pub fn mark_stream(&self) {
        if let Some(inner) = &self.inner {
            inner.part.stream.store(true, Ordering::Relaxed);
        }
    }

    /// Raises the part's keep reason while it runs (`Share`, `Caller`, `Asked`, `Capture`).
    ///
    /// `Slow` and `Error` are decided automatically and ignored here.
    pub fn keep(&self, reason: KeepReason) {
        let Some(inner) = &self.inner else {
            return;
        };
        match reason {
            KeepReason::No | KeepReason::Slow | KeepReason::Error => {}
            KeepReason::Share | KeepReason::Caller | KeepReason::Asked | KeepReason::Capture => {
                inner.part.raise_mark(reason);
            }
        }
    }

    /// Marks the span status as [`SpanStatus::Ok`] unless it has already failed.
    pub fn set_ok(&self) {
        let Some(inner) = &self.inner else {
            return;
        };
        if !inner.part.recording || inner.seq == 0 {
            return;
        }
        inner.part.set_ok(inner.seq);
    }

    /// Marks this span as [`SpanStatus::Error`] with a message truncated to 200 bytes, and marks
    /// the local part as failed (ensuring the entire part is kept).
    pub fn fail(&self, err_text: impl AsRef<str>) {
        let Some(inner) = &self.inner else {
            return;
        };
        if !inner.part.recording || inner.seq == 0 {
            return;
        }
        inner.part.fail(inner.seq, err_text.as_ref(), None);
    }

    /// Like [`Span::fail`], also setting the `error.type` attribute.
    pub fn fail_with_type(&self, message: impl AsRef<str>, error_type: impl Into<String>) {
        let Some(inner) = &self.inner else {
            return;
        };
        if !inner.part.recording || inner.seq == 0 {
            return;
        }
        inner
            .part
            .fail(inner.seq, message.as_ref(), Some(error_type.into()));
    }

    /// Marks the span as failed from a typed Rust error, scrubbing messages of known data-leaking
    /// error types (`serde_json::Error`, `std::io::Error`, URL/SQL/network errors) before
    /// recording on the span while preserving `error.type`.
    pub fn fail_error<E: StdError + 'static>(&self, err: &E) {
        let type_name = any::type_name::<E>();
        let safe = safe_error_message(err, type_name);
        self.fail_with_type(safe, type_name);
    }

    /// Ends the span (and any descendant spans still open beneath it).
    ///
    /// Ending a root span finalizes the local part and runs the keep rule. Calling `end()` more
    /// than once is a no-op.
    pub fn end(&self) {
        let Some(inner) = &self.inner else {
            return;
        };
        if !inner.part.recording || inner.seq == 0 {
            return;
        }
        inner.part.end_span(inner.seq, inner.is_root);
    }

    /// Wraps this span in a [`SpanGuard`] that automatically calls [`Span::end`] when dropped.
    #[must_use]
    pub fn end_guard(self) -> SpanGuard {
        SpanGuard { span: self }
    }
}

/// RAII guard that calls [`Span::end`] on drop if it has not already ended.
#[derive(Debug)]
pub struct SpanGuard {
    span: Span,
}

impl SpanGuard {
    /// Borrows the underlying [`Span`] handle.
    #[must_use]
    pub fn span(&self) -> &Span {
        &self.span
    }

    /// Returns the W3C [`SpanContext`] of the guarded span.
    #[must_use]
    pub fn context(&self) -> SpanContext {
        self.span.context()
    }

    /// Reports whether the guarded span is recording.
    #[must_use]
    pub fn is_recording(&self) -> bool {
        self.span.is_recording()
    }

    /// Sets an attribute on the guarded span.
    pub fn set_attr(&self, attr: Attr) {
        self.span.set_attr(attr);
    }

    /// Marks the guarded span as failed.
    pub fn fail(&self, err_text: impl AsRef<str>) {
        self.span.fail(err_text);
    }

    /// Explicitly ends the span early.
    pub fn end(self) {
        self.span.end();
    }
}

impl Drop for SpanGuard {
    fn drop(&mut self) {
        self.span.end();
    }
}

tokio::task_local! {
    static ACTIVE_SPAN: Span;
}

/// Executes `fut` with `span` bound as the task-local active span.
///
/// Does not end `span` on completion; pair with [`Span::end`], [`SpanGuard`], or use [`traced`] /
/// [`crate::Tracer::in_root`] for automatic span lifecycle management.
pub async fn scope<F: Future>(span: Span, fut: F) -> F::Output {
    ACTIVE_SPAN.scope(span, fut).await
}

/// Returns the [`SpanContext`] of the current task-local active span, or `None` outside a trace.
#[must_use]
pub fn current() -> Option<SpanContext> {
    ACTIVE_SPAN
        .try_with(Span::context)
        .ok()
        .filter(SpanContext::is_valid)
}

/// Returns a handle to the current task-local active [`Span`], or `None` outside a trace.
#[must_use]
pub fn current_span() -> Option<Span> {
    ACTIVE_SPAN
        .try_with(Clone::clone)
        .ok()
        .filter(|s| s.context().is_valid())
}

/// Starts a child [`Span`] beneath the current task-local active span.
///
/// Outside a trace (or when tracing is off), returns [`Span::noop`] with zero allocation.
#[must_use]
pub fn start(
    name: impl Into<String>,
    kind: SpanKind,
    attrs: impl IntoIterator<Item = Attr>,
) -> Span {
    let Ok(parent) = ACTIVE_SPAN.try_with(Clone::clone) else {
        return Span::noop();
    };
    let Some(parent_inner) = &parent.inner else {
        return Span::noop();
    };
    parent_inner
        .part
        .start_child(parent_inner, kind, name.into(), attrs)
}

/// Starts a child span beneath the current task-local active span, wrapped in a [`SpanGuard`]
/// that ends the span when dropped.
#[must_use]
pub fn start_guarded(
    name: impl Into<String>,
    kind: SpanKind,
    attrs: impl IntoIterator<Item = Attr>,
) -> SpanGuard {
    start(name, kind, attrs).end_guard()
}

/// Starts a child span beneath the current task-local active span, binds it for the duration of
/// `fut`, and ends it automatically when `fut` completes or is cancelled.
pub async fn traced<F: Future>(
    name: impl Into<String>,
    kind: SpanKind,
    attrs: impl IntoIterator<Item = Attr>,
    fut: F,
) -> F::Output {
    let guard = start_guarded(name, kind, attrs);
    scope(guard.span().clone(), fut).await
}

/// Like [`traced`], passing the child [`Span`] handle into `f` so the body can add attributes,
/// events, or mark errors.
pub async fn traced_with<F, Fut>(
    name: impl Into<String>,
    kind: SpanKind,
    attrs: impl IntoIterator<Item = Attr>,
    f: F,
) -> Fut::Output
where
    F: FnOnce(Span) -> Fut,
    Fut: Future,
{
    let guard = start_guarded(name, kind, attrs);
    let span = guard.span().clone();
    scope(span.clone(), f(span)).await
}

fn safe_error_message(err: &(dyn StdError + 'static), type_name: &str) -> String {
    if contains_data_leaking_type(err, type_name) {
        return scrubbed_description(err, type_name).to_owned();
    }
    err.to_string()
}

fn contains_data_leaking_type(err: &(dyn StdError + 'static), top_type: &str) -> bool {
    if is_leaking_type_name(top_type) {
        return true;
    }
    let mut current: Option<&(dyn StdError + 'static)> = Some(err);
    while let Some(e) = current {
        if e.downcast_ref::<serde_json::Error>().is_some()
            || e.downcast_ref::<io::Error>().is_some()
        {
            return true;
        }
        current = e.source();
    }
    false
}

fn is_leaking_type_name(name: &str) -> bool {
    name.contains("serde_json")
        || name.contains("std::io::error::Error")
        || name.contains("url::parser::ParseError")
        || name.contains("sqlx")
        || name.contains("reqwest")
        || name.contains("hyper")
}

fn scrubbed_description(err: &(dyn StdError + 'static), top_type: &str) -> &'static str {
    if top_type.contains("serde_json") || err.downcast_ref::<serde_json::Error>().is_some() {
        return "JSON error";
    }
    if top_type.contains("sqlx") {
        return "database error";
    }
    if top_type.contains("url::") {
        return "URL error";
    }
    if top_type.contains("reqwest") || top_type.contains("hyper") {
        return "HTTP client error";
    }
    if top_type.contains("std::io::error::Error") || err.downcast_ref::<io::Error>().is_some() {
        return "I/O error";
    }
    "internal error"
}
