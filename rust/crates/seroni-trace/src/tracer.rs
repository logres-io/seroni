//! Tracer, local-part buffering, head/tail keep decisions, and `tracing-capture` flag
//! integration (`docs/contracts/tracing.md` §1, §5, §7).

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::future::Future;
use std::mem;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::{Arc, Mutex, PoisonError, RwLock};
use std::time::Duration;

use http::HeaderMap;
use jiff::{SignedDuration, Timestamp};
use seroni_core::metrics::{Metrics, MetricsError};
use seroni_core::{Clock, Context, IdTextError, Permission};
use seroni_flags::{Flags, TRACING_CAPTURE_KEY};
use thiserror::Error;

use crate::ids::{IdGenerator, TraceId};
use crate::span::{
    ATTR_ERROR_TYPE, ATTR_TRUNCATED, Attr, CompletedSpan, Decision, KeepReason,
    MAX_ATTR_VALUE_BYTES, MAX_EVENTS, Span, SpanEvent, SpanInner, SpanKind, SpanLink, SpanStatus,
    apply_attrs, attr_bool, attr_str, cut_utf8, scope,
};
use crate::wire::{HEADER_TRACE_KEEP, SpanContext, is_late_delivery};

/// Default maximum spans buffered in one local part (`tracing.max-spans`, contract §7).
pub const DEFAULT_MAX_SPANS: usize = 512;
/// Default maximum age before an open local part flushes a group (`tracing.max-part-age`).
pub const DEFAULT_MAX_PART_AGE: Duration = Duration::from_secs(600);
/// Default slow-request threshold (`tracing.slow-threshold`, contract §7).
pub const DEFAULT_SLOW_THRESHOLD: Duration = Duration::from_secs(2);
/// Default deterministic head-sampling share (`tracing.sample-ratio`, contract §7).
pub const DEFAULT_SAMPLE_RATIO: f64 = 0.1;

/// Callback receiving finished spans for each kept local part (must not block).
pub type SpanSink = Arc<dyn Fn(Vec<CompletedSpan>) + Send + Sync>;
/// Callback notified of every keep/drop decision (must not block; feeds metrics).
pub type DecisionHook = Arc<dyn Fn(Decision) + Send + Sync>;
/// Predicate checking whether operator capture (`tracing-capture`) is active for a [`Context`].
pub type CapturePredicate = Arc<dyn Fn(&Context) -> bool + Send + Sync>;

/// Errors returned when constructing a [`Tracer`].
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("trace: {0}")]
pub struct TraceError(pub String);

/// Options configuring a [`Tracer`].
pub struct TracerOptions {
    /// Injected application wall clock (required).
    pub clock: Arc<dyn Clock>,
    /// Random/seeded ID generator (`None` creates a system-seeded generator).
    pub ids: Option<Arc<IdGenerator>>,
    /// Non-blocking sink for kept spans (`None` disables span recording while still propagating
    /// trace/span IDs).
    pub sink: Option<SpanSink>,
    /// Optional hook notified of every part decision.
    pub decided: Option<DecisionHook>,
    /// Deterministic head-sampling share in `0.0..=1.0` (default `0.1`).
    pub sample_ratio: f64,
    /// Root duration at or above which a non-stream part is kept (`Duration::ZERO` disables).
    pub slow_threshold: Duration,
    /// Maximum spans buffered in a single local part (`0` uses [`DEFAULT_MAX_SPANS`]).
    pub max_spans: usize,
    /// Maximum age before an open part flushes a partial group (`Duration::ZERO` uses
    /// [`DEFAULT_MAX_PART_AGE`]).
    pub max_part_age: Duration,
    /// Optional operator capture predicate (`tracing-capture`).
    pub capture_when: Option<CapturePredicate>,
}

impl fmt::Debug for TracerOptions {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TracerOptions")
            .field("sample_ratio", &self.sample_ratio)
            .field("slow_threshold", &self.slow_threshold)
            .field("max_spans", &self.max_spans)
            .field("max_part_age", &self.max_part_age)
            .field("has_sink", &self.sink.is_some())
            .finish_non_exhaustive()
    }
}

impl TracerOptions {
    /// Constructs default options using `clock` and no sink (non-recording fast path).
    #[must_use]
    pub fn new(clock: Arc<dyn Clock>) -> Self {
        Self {
            clock,
            ids: None,
            sink: None,
            decided: None,
            sample_ratio: DEFAULT_SAMPLE_RATIO,
            slow_threshold: DEFAULT_SLOW_THRESHOLD,
            max_spans: DEFAULT_MAX_SPANS,
            max_part_age: DEFAULT_MAX_PART_AGE,
            capture_when: None,
        }
    }

    /// Sets the ID generator (use [`IdGenerator::seeded`] in tests).
    #[must_use]
    pub fn with_ids(mut self, ids: Arc<IdGenerator>) -> Self {
        self.ids = Some(ids);
        self
    }

    /// Sets the sink receiving kept span batches.
    #[must_use]
    pub fn with_sink(mut self, sink: SpanSink) -> Self {
        self.sink = Some(sink);
        self
    }

    /// Sets the decision hook (typically wired to metrics).
    #[must_use]
    pub fn with_decided(mut self, decided: DecisionHook) -> Self {
        self.decided = Some(decided);
        self
    }

    /// Sets the deterministic head-sampling ratio (`0.0..=1.0`).
    #[must_use]
    pub const fn with_sample_ratio(mut self, ratio: f64) -> Self {
        self.sample_ratio = ratio;
        self
    }

    /// Sets the slow threshold (`Duration::ZERO` disables slow-part keeping).
    #[must_use]
    pub const fn with_slow_threshold(mut self, threshold: Duration) -> Self {
        self.slow_threshold = threshold;
        self
    }

    /// Sets the per-part span cap.
    #[must_use]
    pub const fn with_max_spans(mut self, max_spans: usize) -> Self {
        self.max_spans = max_spans;
        self
    }

    /// Sets the maximum part age before partial flushing.
    #[must_use]
    pub const fn with_max_part_age(mut self, max_part_age: Duration) -> Self {
        self.max_part_age = max_part_age;
        self
    }

    /// Sets the operator capture predicate.
    #[must_use]
    pub fn with_capture_when(mut self, predicate: CapturePredicate) -> Self {
        self.capture_when = Some(predicate);
        self
    }
}

/// Origin and initial attributes for a local root span started by [`Tracer::root`].
#[derive(Debug, Clone, Default)]
pub struct RootOptions {
    parent: Option<SpanContext>,
    link: Option<SpanContext>,
    verified: bool,
    attrs: Vec<Attr>,
}

impl RootOptions {
    /// Empty root options (starts a fresh root trace).
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Continues the caller's trace as a child of `caller`.
    ///
    /// `verified` must only be `true` when the caller was authenticated/signed (e.g. a verified
    /// dispatch delivery or valid platform service token); only then is `caller.is_sampled()`
    /// honoured (contract §7 rule 6). An invalid `caller` starts a fresh trace.
    #[must_use]
    pub fn child_of(mut self, caller: SpanContext, verified: bool) -> Self {
        self.parent = Some(caller);
        self.link = None;
        self.verified = verified;
        self
    }

    /// Starts a fresh trace whose root links back to `producer` (for late outbox deliveries or
    /// scheduled job firings, contract §5).
    #[must_use]
    pub fn linked_to(mut self, producer: SpanContext, verified: bool) -> Self {
        self.link = Some(producer);
        self.parent = None;
        self.verified = verified;
        self
    }

    /// Applies the contract §5 late-delivery rule to an incoming context: if `incoming.trace_state`
    /// carries a `fw=t...` timestamp older than 1 hour relative to `now`, links to it in a fresh
    /// trace; otherwise continues as a child.
    #[must_use]
    pub fn from_incoming(self, incoming: SpanContext, verified: bool, now: Timestamp) -> Self {
        if incoming.is_valid() && is_late_delivery(&incoming.trace_state, now) {
            self.linked_to(incoming, verified)
        } else {
            self.child_of(incoming, verified)
        }
    }

    /// Adds one initial attribute to the root span.
    #[must_use]
    pub fn with_attr(mut self, attr: Attr) -> Self {
        self.attrs.push(attr);
        self
    }

    /// Adds multiple initial attributes to the root span.
    #[must_use]
    pub fn with_attrs(mut self, attrs: impl IntoIterator<Item = Attr>) -> Self {
        self.attrs.extend(attrs);
        self
    }
}

pub(crate) struct TracerInner {
    clock: Arc<dyn Clock>,
    ids: Arc<IdGenerator>,
    sink: Option<SpanSink>,
    decided: Option<DecisionHook>,
    share: u64,
    all: bool,
    slow: SignedDuration,
    max_spans: usize,
    max_part_age: SignedDuration,
    capture_when: RwLock<Option<CapturePredicate>>,
    warned_unclosed: Mutex<HashSet<String>>,
}

impl TracerInner {
    fn now(&self) -> Timestamp {
        self.clock.now()
    }

    fn in_share(&self, trace_id: TraceId) -> bool {
        if self.all {
            return true;
        }
        let b = trace_id.as_bytes();
        let low = u64::from_be_bytes([b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]]);
        (low >> 1) < self.share
    }

    fn deliver(&self, decision: Decision, spans: Vec<CompletedSpan>, left_open: Vec<String>) {
        if !left_open.is_empty() {
            let mut warned = self
                .warned_unclosed
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            for name in left_open {
                if warned.insert(name.clone()) {
                    tracing::warn!(
                        span = %name,
                        "a span was still open when its parent ended; it was ended with it"
                    );
                }
            }
        }
        if decision.spans == 0 && decision.dropped == 0 {
            return;
        }
        if let Some(hook) = &self.decided {
            hook(decision);
        }
        if decision.reason.is_kept()
            && !spans.is_empty()
            && let Some(sink) = &self.sink
        {
            sink(spans);
        }
    }
}

/// Application tracer starting local root spans and applying keep/capture rules.
///
/// There is no global tracer (contract §1). Build one per application and pass it explicitly
/// (cloning shares the underlying state cheaply).
#[derive(Clone)]
pub struct Tracer {
    inner: Arc<TracerInner>,
}

impl fmt::Debug for Tracer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Tracer")
            .field("recording", &self.inner.sink.is_some())
            .field("all", &self.inner.all)
            .field("max_spans", &self.inner.max_spans)
            .finish_non_exhaustive()
    }
}

impl Tracer {
    /// Creates a new [`Tracer`] from validated options.
    ///
    /// # Errors
    ///
    /// Returns [`TraceError`] when `sample_ratio` is outside `0.0..=1.0` (or NaN) or durations
    /// overflow [`SignedDuration`].
    pub fn new(opts: TracerOptions) -> Result<Self, TraceError> {
        if !(opts.sample_ratio >= 0.0 && opts.sample_ratio <= 1.0) {
            return Err(TraceError(
                "sample_ratio must be between 0.0 and 1.0".to_owned(),
            ));
        }
        let max_spans = if opts.max_spans == 0 {
            DEFAULT_MAX_SPANS
        } else {
            opts.max_spans
        };
        let max_part_age_dur = if opts.max_part_age.is_zero() {
            DEFAULT_MAX_PART_AGE
        } else {
            opts.max_part_age
        };
        let slow = SignedDuration::try_from(opts.slow_threshold)
            .map_err(|_| TraceError("slow_threshold is out of range".to_owned()))?;
        let max_part_age = SignedDuration::try_from(max_part_age_dur)
            .map_err(|_| TraceError("max_part_age is out of range".to_owned()))?;

        let all = opts.sample_ratio >= 1.0;
        #[expect(
            clippy::as_conversions,
            clippy::cast_possible_truncation,
            clippy::cast_sign_loss,
            clippy::cast_precision_loss,
            reason = "sample_ratio is validated to 0.0..=1.0 and scaled to 2^63 matching Go's InShare"
        )]
        let share = if all {
            1u64 << 63
        } else {
            (opts.sample_ratio * ((1u64 << 63) as f64)) as u64
        };

        Ok(Self {
            inner: Arc::new(TracerInner {
                clock: opts.clock,
                ids: opts.ids.unwrap_or_else(|| Arc::new(IdGenerator::new())),
                sink: opts.sink,
                decided: opts.decided,
                share,
                all,
                slow,
                max_spans,
                max_part_age,
                capture_when: RwLock::new(opts.capture_when),
                warned_unclosed: Mutex::new(HashSet::new()),
            }),
        })
    }

    /// Creates a non-recording tracer (`tracing.exporter = none`): trace and span IDs are still
    /// generated and propagated, but no spans are recorded.
    #[must_use]
    pub fn noop(clock: Arc<dyn Clock>) -> Self {
        #[expect(
            clippy::expect_used,
            reason = "default TracerOptions are statically valid"
        )]
        Self::new(TracerOptions::new(clock)).expect("default tracer options are valid")
    }

    /// Reports whether this tracer records spans (true when configured with a sink).
    #[must_use]
    pub fn is_recording(&self) -> bool {
        self.inner.sink.is_some()
    }

    /// Reports whether `trace_id` falls inside the deterministic head-sampling share.
    ///
    /// Depends only on `trace_id` and `sample_ratio`, so every service configured with the same
    /// ratio makes the same decision for a given trace (contract §7 rule 3).
    #[must_use]
    pub fn in_share(&self, trace_id: TraceId) -> bool {
        self.inner.in_share(trace_id)
    }

    /// Replaces the operator capture predicate used by [`Tracer::apply_context`].
    pub fn set_capture_when(&self, predicate: CapturePredicate) {
        *self
            .inner
            .capture_when
            .write()
            .unwrap_or_else(PoisonError::into_inner) = Some(predicate);
    }

    /// Connects a [`Flags`] registry for the built-in `tracing-capture` flag and, when `metrics`
    /// is provided, registers the `fw_tracing_capture_clients` and `fw_tracing_capture_all`
    /// callback gauges backed by [`Flags::tracing_capture_stats`] (contract §7).
    ///
    /// # Errors
    ///
    /// Returns [`MetricsError`] if registering either gauge fails.
    pub fn attach_flags(
        &self,
        flags: Flags,
        metrics: Option<&Metrics>,
    ) -> Result<(), MetricsError> {
        let eval_flags = flags.clone();
        self.set_capture_when(Arc::new(move |cx| {
            eval_flags.is_enabled(TRACING_CAPTURE_KEY, cx)
        }));
        if let Some(m) = metrics {
            register_capture_gauges(m, &flags)?;
        }
        Ok(())
    }

    /// Evaluates the configured `tracing-capture` predicate for `cx` and, if enabled, marks
    /// `span`'s local part as [`KeepReason::Capture`].
    pub fn apply_context(&self, span: &Span, cx: &Context) {
        let pred = self
            .inner
            .capture_when
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone();
        if let Some(p) = pred
            && p(cx)
        {
            span.keep(KeepReason::Capture);
        }
    }

    /// Starts a new local root span (an incoming HTTP request, dispatch delivery, job firing, or
    /// background loop run).
    ///
    /// Pair with [`scope`] and [`Span::end`], or prefer [`Tracer::in_root`] /
    /// [`Tracer::in_root_with`].
    #[must_use]
    pub fn root(&self, kind: SpanKind, name: impl Into<String>, opts: RootOptions) -> Span {
        let recording = self.inner.sink.is_some();
        let (trace_id, trace_state, parent_span_id) = match opts.parent {
            Some(ref p) if p.is_valid() => (p.trace_id, p.trace_state.clone(), Some(p.span_id)),
            Some(_) | None => (self.inner.ids.trace_id(), String::new(), None),
        };

        let caller_sampled = opts.parent.as_ref().is_some_and(SpanContext::is_sampled)
            || opts.link.as_ref().is_some_and(SpanContext::is_sampled);
        let initial_mark = if caller_sampled && opts.verified {
            KeepReason::Caller
        } else if self.inner.in_share(trace_id) {
            KeepReason::Share
        } else {
            KeepReason::No
        };

        let span_id = self.inner.ids.span_id();
        if !recording {
            let part = Arc::new(Part {
                tracer: Arc::clone(&self.inner),
                recording: false,
                trace_id,
                trace_state,
                mark: AtomicU8::new(initial_mark as u8),
                stream: AtomicBool::new(false),
                state: Mutex::new(PartState::empty(Timestamp::UNIX_EPOCH)),
            });
            return Span {
                inner: Some(SpanInner {
                    part,
                    span_id,
                    seq: 0,
                    is_root: true,
                }),
            };
        }

        let now = self.inner.now();
        let mut attrs = Vec::new();
        let dropped_attrs = apply_attrs(&mut attrs, opts.attrs);
        let links = match opts.link {
            Some(l) if l.is_valid() => vec![SpanLink {
                trace_id: l.trace_id,
                span_id: l.span_id,
            }],
            Some(_) | None => Vec::new(),
        };

        let data = CompletedSpan {
            trace_id,
            span_id,
            parent_span_id,
            trace_state: trace_state.clone(),
            name: name.into(),
            kind,
            start_time: now,
            end_time: now,
            attrs,
            events: Vec::new(),
            links,
            status: SpanStatus::Unset,
            status_message: None,
            dropped_attrs,
            dropped_events: 0,
        };

        let mut part_state = PartState::empty(now);
        let seq = part_state.next_seq();
        part_state.open.insert(
            seq,
            OpenSpan {
                is_root: true,
                data,
            },
        );

        let part = Arc::new(Part {
            tracer: Arc::clone(&self.inner),
            recording: true,
            trace_id,
            trace_state,
            mark: AtomicU8::new(initial_mark as u8),
            stream: AtomicBool::new(false),
            state: Mutex::new(part_state),
        });

        Span {
            inner: Some(SpanInner {
                part,
                span_id,
                seq,
                is_root: true,
            }),
        }
    }

    /// Starts a root span, binds it as the task-local active span for `fut`, and ends it
    /// automatically when `fut` completes or is cancelled.
    pub async fn in_root<F: Future>(
        &self,
        kind: SpanKind,
        name: impl Into<String>,
        opts: RootOptions,
        fut: F,
    ) -> F::Output {
        let guard = self.root(kind, name, opts).end_guard();
        scope(guard.span().clone(), fut).await
    }

    /// Like [`Tracer::in_root`], passing the root [`Span`] handle to `f`.
    pub async fn in_root_with<F, Fut>(
        &self,
        kind: SpanKind,
        name: impl Into<String>,
        opts: RootOptions,
        f: F,
    ) -> Fut::Output
    where
        F: FnOnce(Span) -> Fut,
        Fut: Future,
    {
        let guard = self.root(kind, name, opts).end_guard();
        let span = guard.span().clone();
        scope(span.clone(), f(span)).await
    }

    /// Starts a child span directly beneath an explicit `parent` [`Span`].
    #[must_use]
    pub fn start_child(
        &self,
        parent: &Span,
        kind: SpanKind,
        name: impl Into<String>,
        attrs: impl IntoIterator<Item = Attr>,
    ) -> Span {
        let Some(parent_inner) = &parent.inner else {
            return Span::noop();
        };
        parent_inner
            .part
            .start_child(parent_inner, kind, name.into(), attrs)
    }
}

/// Registers the `fw_tracing_capture_clients` and `fw_tracing_capture_all` callback gauges on
/// `metrics`, reading live counts from `flags.tracing_capture_stats()` (contract §7).
///
/// # Errors
///
/// Returns [`MetricsError`] if registering either gauge fails.
pub fn register_capture_gauges(metrics: &Metrics, flags: &Flags) -> Result<(), MetricsError> {
    let f_clients = flags.clone();
    metrics.gauge_fn(
        "fw_tracing_capture_clients",
        "Clients the tracing-capture flag is switched on for by a client override.",
        move || {
            let (clients, _) = f_clients.tracing_capture_stats();
            #[expect(
                clippy::as_conversions,
                clippy::cast_precision_loss,
                reason = "client override count fits well within f64 exact integer range"
            )]
            {
                clients as f64
            }
        },
    )?;

    let f_all = flags.clone();
    metrics.gauge_fn(
        "fw_tracing_capture_all",
        "1 when the tracing-capture flag is on for every client, else 0.",
        move || {
            let (_, all) = f_all.tracing_capture_stats();
            if all { 1.0 } else { 0.0 }
        },
    )?;

    Ok(())
}

/// Returns the permission `{application}:admin:tracing:capture` required to honour `X-Trace-Keep: 1`
/// (contract §7 rule 5).
///
/// # Errors
///
/// Returns [`IdTextError`] if `application` produces an invalid permission string.
pub fn capture_permission(application: &str) -> Result<Permission, IdTextError> {
    Permission::new(format!("{application}:admin:tracing:capture"))
}

/// Applies contract §7 rule 5: if `headers` contains `X-Trace-Keep: 1` and `cx` holds
/// `{application}:admin:tracing:capture`, marks `span` with [`KeepReason::Asked`].
pub fn apply_trace_keep(span: &Span, headers: &HeaderMap, cx: &Context, application: Option<&str>) {
    let Some(app) = application else {
        return;
    };
    let asked = headers
        .get(HEADER_TRACE_KEEP)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.trim() == "1");
    if !asked {
        return;
    }
    if let Ok(perm) = capture_permission(app)
        && cx.has_permission(&perm)
    {
        span.keep(KeepReason::Asked);
    }
}

pub(crate) struct OpenSpan {
    is_root: bool,
    data: CompletedSpan,
}

pub(crate) struct PartState {
    next_seq: u64,
    open: HashMap<u64, OpenSpan>,
    parent_of: HashMap<u64, u64>,
    spans: Vec<CompletedSpan>,
    dropped: usize,
    failed: bool,
    closed: bool,
    group_start: Timestamp,
}

impl PartState {
    fn empty(now: Timestamp) -> Self {
        Self {
            next_seq: 0,
            open: HashMap::new(),
            parent_of: HashMap::new(),
            spans: Vec::new(),
            dropped: 0,
            failed: false,
            closed: false,
            group_start: now,
        }
    }

    fn next_seq(&mut self) -> u64 {
        self.next_seq += 1;
        self.next_seq
    }

    fn is_descendant_of(&self, candidate: u64, ancestor: u64) -> bool {
        let mut cur = candidate;
        while let Some(&parent) = self.parent_of.get(&cur) {
            if parent == ancestor {
                return true;
            }
            cur = parent;
        }
        false
    }

    fn finish(&mut self, seq: u64, now: Timestamp, max_spans: usize) {
        let Some(mut open) = self.open.remove(&seq) else {
            return;
        };
        open.data.end_time = now;
        if open.is_root && self.dropped > 0 {
            let _ = apply_attrs(&mut open.data.attrs, [attr_bool(ATTR_TRUNCATED, true)]);
        }
        if !open.is_root && self.spans.len() >= max_spans {
            self.dropped += 1;
            return;
        }
        self.spans.push(open.data);
    }

    fn end_with_descendants(&mut self, seq: u64, now: Timestamp, max_spans: usize) -> Vec<String> {
        let mut descendants: Vec<(u64, String)> = self
            .open
            .iter()
            .filter(|&(&o_seq, _)| o_seq != seq && self.is_descendant_of(o_seq, seq))
            .map(|(&o_seq, o)| (o_seq, o.data.name.clone()))
            .collect();
        descendants.sort_by_key(|(o_seq, _)| *o_seq);

        let mut left_names = Vec::with_capacity(descendants.len());
        for (o_seq, name) in descendants {
            left_names.push(name);
            self.finish(o_seq, now, max_spans);
        }
        self.finish(seq, now, max_spans);
        left_names
    }

    fn take(&mut self, reason: KeepReason) -> (Decision, Vec<CompletedSpan>) {
        let spans = mem::take(&mut self.spans);
        let dropped = self.dropped;
        self.dropped = 0;
        let decision = Decision {
            reason,
            spans: spans.len(),
            dropped,
        };
        (decision, spans)
    }

    fn compute_reason(
        &self,
        root_lasted: SignedDuration,
        root_ended: bool,
        slow: SignedDuration,
        is_stream: bool,
        mark: u8,
    ) -> KeepReason {
        if self.failed {
            KeepReason::Error
        } else if root_ended && !slow.is_zero() && root_lasted >= slow && !is_stream {
            KeepReason::Slow
        } else {
            KeepReason::from_u8(mark)
        }
    }
}

pub(crate) struct Part {
    pub(crate) tracer: Arc<TracerInner>,
    pub(crate) recording: bool,
    pub(crate) trace_id: TraceId,
    pub(crate) trace_state: String,
    pub(crate) mark: AtomicU8,
    pub(crate) stream: AtomicBool,
    pub(crate) state: Mutex<PartState>,
}

impl Part {
    pub(crate) fn raise_mark(&self, reason: KeepReason) {
        let next = reason as u8;
        let mut cur = self.mark.load(Ordering::Relaxed);
        while next > cur {
            match self
                .mark
                .compare_exchange_weak(cur, next, Ordering::Relaxed, Ordering::Relaxed)
            {
                Ok(_) => return,
                Err(actual) => cur = actual,
            }
        }
    }

    pub(crate) fn is_live(&self, seq: u64) -> bool {
        self.state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .open
            .contains_key(&seq)
    }

    pub(crate) fn start_child(
        self: &Arc<Self>,
        parent: &SpanInner,
        kind: SpanKind,
        name: String,
        attrs: impl IntoIterator<Item = Attr>,
    ) -> Span {
        let span_id = self.tracer.ids.span_id();
        if !self.recording {
            return Span {
                inner: Some(SpanInner {
                    part: Arc::clone(self),
                    span_id,
                    seq: 0,
                    is_root: false,
                }),
            };
        }

        let now = self.tracer.now();
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        if state.closed {
            return Span {
                inner: Some(SpanInner {
                    part: Arc::clone(self),
                    span_id,
                    seq: 0,
                    is_root: false,
                }),
            };
        }

        let seq = state.next_seq();
        if parent.seq != 0 {
            state.parent_of.insert(seq, parent.seq);
        }
        let mut attr_vec = Vec::new();
        let dropped_attrs = apply_attrs(&mut attr_vec, attrs);
        let data = CompletedSpan {
            trace_id: self.trace_id,
            span_id,
            parent_span_id: Some(parent.span_id),
            trace_state: self.trace_state.clone(),
            name,
            kind,
            start_time: now,
            end_time: now,
            attrs: attr_vec,
            events: Vec::new(),
            links: Vec::new(),
            status: SpanStatus::Unset,
            status_message: None,
            dropped_attrs,
            dropped_events: 0,
        };
        state.open.insert(
            seq,
            OpenSpan {
                is_root: false,
                data,
            },
        );
        drop(state);

        Span {
            inner: Some(SpanInner {
                part: Arc::clone(self),
                span_id,
                seq,
                is_root: false,
            }),
        }
    }

    pub(crate) fn set_name(&self, seq: u64, name: String) {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(open) = state.open.get_mut(&seq) {
            open.data.name = name;
        }
    }

    pub(crate) fn set_attrs(&self, seq: u64, attrs: impl IntoIterator<Item = Attr>) {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(open) = state.open.get_mut(&seq) {
            let dropped = apply_attrs(&mut open.data.attrs, attrs);
            open.data.dropped_attrs += dropped;
        }
    }

    pub(crate) fn add_event(&self, seq: u64, name: String, attrs: impl IntoIterator<Item = Attr>) {
        let now = self.tracer.now();
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(open) = state.open.get_mut(&seq) {
            if open.data.events.len() >= MAX_EVENTS {
                open.data.dropped_events += 1;
                return;
            }
            let mut list = Vec::new();
            let _ = apply_attrs(&mut list, attrs);
            open.data.events.push(SpanEvent {
                name,
                time: now,
                attrs: list,
            });
        }
    }

    pub(crate) fn set_ok(&self, seq: u64) {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(open) = state.open.get_mut(&seq)
            && open.data.status != SpanStatus::Error
        {
            open.data.status = SpanStatus::Ok;
        }
    }

    pub(crate) fn fail(&self, seq: u64, message: &str, error_type: Option<String>) {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        let Some(open) = state.open.get_mut(&seq) else {
            return;
        };
        open.data.status = SpanStatus::Error;
        open.data.status_message = Some(cut_utf8(message, MAX_ATTR_VALUE_BYTES).to_owned());
        if let Some(ty) = error_type {
            let dropped = apply_attrs(&mut open.data.attrs, [attr_str(ATTR_ERROR_TYPE, ty)]);
            open.data.dropped_attrs += dropped;
        }
        state.failed = true;
    }

    pub(crate) fn end_span(&self, seq: u64, is_root: bool) {
        let now = self.tracer.now();
        let (decision, spans, left_open) = {
            let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            let Some(start_time) = state.open.get(&seq).map(|o| o.data.start_time) else {
                return;
            };
            let lasted = now.duration_since(start_time);
            let left = state.end_with_descendants(seq, now, self.tracer.max_spans);
            let is_stream = self.stream.load(Ordering::Relaxed);
            let mark = self.mark.load(Ordering::Relaxed);

            if is_root {
                state.closed = true;
                let reason = state.compute_reason(lasted, true, self.tracer.slow, is_stream, mark);
                let (d, s) = state.take(reason);
                (d, s, left)
            } else if now.duration_since(state.group_start) >= self.tracer.max_part_age {
                state.group_start = now;
                let reason = state.compute_reason(
                    SignedDuration::ZERO,
                    false,
                    self.tracer.slow,
                    is_stream,
                    mark,
                );
                let (d, s) = state.take(reason);
                (d, s, left)
            } else {
                (
                    Decision {
                        reason: KeepReason::No,
                        spans: 0,
                        dropped: 0,
                    },
                    Vec::new(),
                    left,
                )
            }
        };
        self.tracer.deliver(decision, spans, left_open);
    }
}

#[cfg(test)]
mod tests {
    use seroni_core::{FixedClock, ManualClock};

    use super::*;
    use crate::exporter::MemoryExporter;

    #[test]
    fn tracer_rejects_invalid_sample_ratio() {
        let clock = Arc::new(FixedClock::at(
            Timestamp::from_second(1_700_000_000).unwrap(),
        ));
        assert!(
            Tracer::new(
                TracerOptions::new(Arc::clone(&clock) as Arc<dyn Clock>).with_sample_ratio(-0.1)
            )
            .is_err()
        );
        assert!(
            Tracer::new(
                TracerOptions::new(Arc::clone(&clock) as Arc<dyn Clock>).with_sample_ratio(1.1)
            )
            .is_err()
        );
        assert!(Tracer::new(TracerOptions::new(clock).with_sample_ratio(f64::NAN)).is_err());
    }

    #[test]
    fn max_part_age_flushes_long_running_parts_in_groups() {
        let clock = Arc::new(ManualClock::starting_at(
            Timestamp::from_second(1_796_288_400).unwrap(),
        ));
        let recorder = MemoryExporter::new();
        let tracer = Tracer::new(
            TracerOptions::new(Arc::clone(&clock) as Arc<dyn Clock>)
                .with_sink(recorder.sink())
                .with_sample_ratio(1.0)
                .with_max_part_age(Duration::from_secs(60)),
        )
        .unwrap();

        let root = tracer.root(SpanKind::Internal, "long-job", RootOptions::new());
        let step1 = tracer.start_child(&root, SpanKind::Internal, "step-1", []);
        clock.advance(SignedDuration::from_secs(65));
        step1.set_ok();
        step1.end();

        // Group flushed before root ended!
        assert_eq!(recorder.batches().len(), 1);
        assert_eq!(recorder.spans()[0].name, "step-1");
        assert_eq!(recorder.spans()[0].status, SpanStatus::Ok);

        root.set_name("long-job-done");
        root.end();
        assert_eq!(recorder.batches().len(), 2);
        assert_eq!(recorder.spans()[1].name, "long-job-done");
    }
}
