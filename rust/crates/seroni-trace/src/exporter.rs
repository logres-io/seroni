//! Span exporters (`SpanExporter`, `MemoryExporter`/`Recorder`, `LogExporter`,
//! `OtlpHttpExporter`) and the non-blocking bounded [`ExportQueue`]
//! (`docs/contracts/tracing.md` §8).

use std::collections::BTreeMap;
use std::fmt;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use http::header::{HeaderName, HeaderValue};
use jiff::Timestamp;
use reqwest::Client;
use seroni_core::metrics::{Counter, Metrics, MetricsError, Timer};
use seroni_core::{BoxFuture, Clock};
use thiserror::Error;
use tokio::sync::{Mutex as AsyncMutex, Notify};
use tokio::time;
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::span::{Attr, AttrValue, CompletedSpan, SpanStatus};
use crate::tracer::SpanSink;

/// Default bounded export queue capacity (`tracing.queue-size`, contract §8).
pub const DEFAULT_QUEUE_SIZE: usize = 2048;
/// Default maximum spans per exported batch (contract §8).
pub const DEFAULT_BATCH_SIZE: usize = 512;
/// Default periodic flush interval (`tracing.export-interval`, contract §8).
pub const DEFAULT_EXPORT_INTERVAL: Duration = Duration::from_secs(5);
/// Default per-batch export timeout.
pub const DEFAULT_EXPORT_TIMEOUT: Duration = Duration::from_secs(10);
/// Default initial retry backoff (doubled for the second retry).
pub const DEFAULT_BACKOFF: Duration = Duration::from_millis(500);

/// Number of retries after a failed export attempt (contract §8: retried twice).
pub const SEND_RETRIES: usize = 2;
/// Number of consecutive failed batches after which the `tracing` health check reports down.
pub const FAILING_AFTER: u32 = 3;

/// `fw_tracing_spans_total{result}` label for exported spans.
pub const RESULT_EXPORTED: &str = "exported";
/// `fw_tracing_spans_total{result}` label for spans discarded by the keep rule.
pub const RESULT_NOT_KEPT: &str = "not_kept";
/// `fw_tracing_spans_total{result}` label for spans dropped due to a full or closed queue.
pub const RESULT_DROPPED_QUEUE: &str = "dropped_queue";
/// `fw_tracing_spans_total{result}` label for spans dropped after exhausting export retries.
pub const RESULT_DROPPED_SEND: &str = "dropped_send";
/// `fw_tracing_spans_total{result}` label for spans dropped for exceeding `tracing.max-spans`.
pub const RESULT_DROPPED_PART_LIMIT: &str = "dropped_part_limit";

const OTLP_DEFAULT_PATH: &str = "/v1/traces";
const OTLP_SCOPE_NAME: &str = "github.com/flowcatalyst/framework";

/// Errors produced when configuring or running a [`SpanExporter`].
///
/// Error messages never repeat the configured collector endpoint URL or header secrets.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum ExportError {
    /// Endpoint URL failed validation (scheme, host, userinfo, query, or fragment).
    #[error("trace: {0}")]
    InvalidEndpoint(&'static str),
    /// Could not build the HTTP export request or client.
    #[error("trace: the OTLP request could not be built")]
    BuildRequest,
    /// Network or timeout failure contacting the collector (URL stripped).
    #[error("trace: the collector could not be reached: {0}")]
    Transport(String),
    /// Collector responded with a non-2xx HTTP status code.
    #[error("trace: the collector answered {0}")]
    HttpStatus(u16),
    /// Custom or generic exporter failure.
    #[error("trace: {0}")]
    Other(String),
}

/// Destination for batches of kept [`CompletedSpan`]s (contract §8).
pub trait SpanExporter: Send + Sync + 'static {
    /// Exports one batch of completed spans.
    fn export<'a>(&'a self, spans: &'a [CompletedSpan]) -> BoxFuture<'a, Result<(), ExportError>>;

    /// Flushes and releases resources held by the exporter at application shutdown.
    fn shutdown<'a>(&'a self) -> BoxFuture<'a, Result<(), ExportError>>;
}

/// In-memory [`SpanExporter`] and synchronous test recorder capturing all exported
/// [`CompletedSpan`]s.
#[derive(Clone, Default)]
pub struct MemoryExporter {
    inner: Arc<MemoryInner>,
}

/// Alias for [`MemoryExporter`] for test code.
pub type Recorder = MemoryExporter;

#[derive(Default)]
struct MemoryInner {
    batches: Mutex<Vec<Vec<CompletedSpan>>>,
    shutdown: AtomicBool,
}

impl fmt::Debug for MemoryExporter {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let count = self.spans().len();
        f.debug_struct("MemoryExporter")
            .field("recorded_spans", &count)
            .field("shutdown", &self.is_shutdown())
            .finish()
    }
}

impl MemoryExporter {
    /// Creates an empty in-memory exporter / recorder.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns a flattened clone of all recorded spans in recording order.
    #[must_use]
    pub fn spans(&self) -> Vec<CompletedSpan> {
        let batches = self
            .inner
            .batches
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        batches.iter().flatten().cloned().collect()
    }

    /// Returns all recorded batches in the exact chunks passed to `export` / `sink`.
    #[must_use]
    pub fn batches(&self) -> Vec<Vec<CompletedSpan>> {
        self.inner
            .batches
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    /// Finds the first recorded span with the given name.
    #[must_use]
    pub fn find(&self, name: &str) -> Option<CompletedSpan> {
        let batches = self
            .inner
            .batches
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        batches.iter().flatten().find(|s| s.name == name).cloned()
    }

    /// Clears all recorded spans and batches.
    pub fn clear(&self) {
        self.inner
            .batches
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clear();
    }

    /// Reports whether [`SpanExporter::shutdown`] has been called.
    #[must_use]
    pub fn is_shutdown(&self) -> bool {
        self.inner.shutdown.load(Ordering::Relaxed)
    }

    /// Returns a synchronous [`SpanSink`] that appends kept parts directly to this recorder
    /// (convenient for unit tests without a background [`ExportQueue`]).
    #[must_use]
    pub fn sink(&self) -> SpanSink {
        let recorder = self.clone();
        Arc::new(move |spans| {
            if !spans.is_empty() {
                recorder
                    .inner
                    .batches
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .push(spans);
            }
        })
    }
}

impl SpanExporter for MemoryExporter {
    fn export<'a>(&'a self, spans: &'a [CompletedSpan]) -> BoxFuture<'a, Result<(), ExportError>> {
        let owned = spans.to_vec();
        Box::pin(async move {
            if !owned.is_empty() {
                self.inner
                    .batches
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .push(owned);
            }
            Ok(())
        })
    }

    fn shutdown<'a>(&'a self) -> BoxFuture<'a, Result<(), ExportError>> {
        Box::pin(async move {
            self.inner.shutdown.store(true, Ordering::Relaxed);
            Ok(())
        })
    }
}

/// Exporter that writes each finished span as a `tracing::debug!` line (`tracing.exporter = log`,
/// allowed in `local` and `test` environments only, contract §8).
#[derive(Debug, Clone, Copy, Default)]
pub struct LogExporter;

impl SpanExporter for LogExporter {
    fn export<'a>(&'a self, spans: &'a [CompletedSpan]) -> BoxFuture<'a, Result<(), ExportError>> {
        for s in spans {
            let parent = s.parent_span_id.map_or_else(String::new, |id| id.to_hex());
            let took_ms = s.duration().as_millis();
            tracing::debug!(
                target: "seroni_trace",
                span = %s.name,
                kind = %s.kind.as_str(),
                trace_id = %s.trace_id,
                span_id = %s.span_id,
                parent_span_id = %parent,
                took_ms = took_ms,
                status = ?s.status,
                error = s.status_message.as_deref().unwrap_or(""),
                "span"
            );
        }
        Box::pin(async { Ok(()) })
    }

    fn shutdown<'a>(&'a self) -> BoxFuture<'a, Result<(), ExportError>> {
        Box::pin(async { Ok(()) })
    }
}

/// Callback reporting span counts by result (`exported`, `dropped_queue`, `dropped_send`).
pub type CountedHook = Arc<dyn Fn(&'static str, usize) + Send + Sync>;
/// Callback reporting export batch durations.
pub type TimedHook = Arc<dyn Fn(Duration) + Send + Sync>;

/// Configuration for [`ExportQueue`].
pub struct QueueOptions {
    /// Target span exporter (required).
    pub exporter: Arc<dyn SpanExporter>,
    /// Injected wall clock (used to time export calls).
    pub clock: Arc<dyn Clock>,
    /// Maximum buffered spans (`0` uses [`DEFAULT_QUEUE_SIZE`]).
    pub max_queue: usize,
    /// Maximum spans per exported batch (`0` uses [`DEFAULT_BATCH_SIZE`]).
    pub batch_size: usize,
    /// Periodic flush interval (`Duration::ZERO` uses [`DEFAULT_EXPORT_INTERVAL`]).
    pub export_interval: Duration,
    /// Per-batch export timeout (`Duration::ZERO` uses [`DEFAULT_EXPORT_TIMEOUT`]).
    pub export_timeout: Duration,
    /// Initial retry backoff (`Duration::ZERO` uses [`DEFAULT_BACKOFF`]).
    pub backoff: Duration,
    /// Optional metrics registry to automatically wire `fw_tracing_spans_total`,
    /// `fw_tracing_dropped_spans_total`, and `fw_tracing_export_duration_seconds`.
    pub metrics: Option<Metrics>,
    /// Optional custom count hook.
    pub counted: Option<CountedHook>,
    /// Optional custom timing hook.
    pub timed: Option<TimedHook>,
}

impl fmt::Debug for QueueOptions {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("QueueOptions")
            .field("max_queue", &self.max_queue)
            .field("batch_size", &self.batch_size)
            .field("export_interval", &self.export_interval)
            .field("export_timeout", &self.export_timeout)
            .field("backoff", &self.backoff)
            .finish_non_exhaustive()
    }
}

impl QueueOptions {
    /// Creates default queue options for `exporter` and `clock`.
    #[must_use]
    pub fn new(exporter: Arc<dyn SpanExporter>, clock: Arc<dyn Clock>) -> Self {
        Self {
            exporter,
            clock,
            max_queue: DEFAULT_QUEUE_SIZE,
            batch_size: DEFAULT_BATCH_SIZE,
            export_interval: DEFAULT_EXPORT_INTERVAL,
            export_timeout: DEFAULT_EXPORT_TIMEOUT,
            backoff: DEFAULT_BACKOFF,
            metrics: None,
            counted: None,
            timed: None,
        }
    }

    /// Sets the bounded queue capacity.
    #[must_use]
    pub const fn with_max_queue(mut self, max_queue: usize) -> Self {
        self.max_queue = max_queue;
        self
    }

    /// Sets the maximum batch size.
    #[must_use]
    pub const fn with_batch_size(mut self, batch_size: usize) -> Self {
        self.batch_size = batch_size;
        self
    }

    /// Sets the periodic export interval.
    #[must_use]
    pub const fn with_export_interval(mut self, interval: Duration) -> Self {
        self.export_interval = interval;
        self
    }

    /// Sets the per-batch export timeout.
    #[must_use]
    pub const fn with_export_timeout(mut self, timeout: Duration) -> Self {
        self.export_timeout = timeout;
        self
    }

    /// Sets the initial retry backoff.
    #[must_use]
    pub const fn with_backoff(mut self, backoff: Duration) -> Self {
        self.backoff = backoff;
        self
    }

    /// Attaches a [`Metrics`] registry to track exported/dropped spans and export latency.
    #[must_use]
    pub fn with_metrics(mut self, metrics: Metrics) -> Self {
        self.metrics = Some(metrics);
        self
    }

    /// Attaches a custom counted hook.
    #[must_use]
    pub fn with_counted(mut self, hook: CountedHook) -> Self {
        self.counted = Some(hook);
        self
    }

    /// Attaches a custom timed hook.
    #[must_use]
    pub fn with_timed(mut self, hook: TimedHook) -> Self {
        self.timed = Some(hook);
        self
    }
}

struct QueueMetrics {
    spans_total: Counter,
    dropped_spans_total: Counter,
    export_duration: Timer,
}

impl QueueMetrics {
    fn register(metrics: &Metrics) -> Result<Self, MetricsError> {
        let spans_total = metrics.counter(
            "fw_tracing_spans_total",
            "Spans by what became of them.",
            &["result"],
        )?;
        let dropped_spans_total = metrics.counter(
            "fw_tracing_dropped_spans_total",
            "Spans dropped because the bounded export queue was full or export failed.",
            &[],
        )?;
        let export_duration = metrics.timer(
            "fw_tracing_export_duration_seconds",
            "Time one export of spans took.",
            &[],
        )?;
        Ok(Self {
            spans_total,
            dropped_spans_total,
            export_duration,
        })
    }
}

struct QueueBuffer {
    buf: Vec<CompletedSpan>,
    closed: bool,
}

struct QueueInner {
    exporter: Arc<dyn SpanExporter>,
    clock: Arc<dyn Clock>,
    max_queue: usize,
    batch_size: usize,
    export_interval: Duration,
    export_timeout: Duration,
    backoff: Duration,
    metrics: Option<QueueMetrics>,
    counted: Option<CountedHook>,
    timed: Option<TimedHook>,
    wake: Notify,
    buffer: Mutex<QueueBuffer>,
    sending: AsyncMutex<()>,
    consecutive_failures: AtomicU32,
}

/// Non-blocking bounded export queue sitting between [`crate::Tracer`] and a [`SpanExporter`]
/// (contract §8).
///
/// [`ExportQueue::keep`] never blocks: overflow spans are dropped immediately and recorded in
/// `fw_tracing_dropped_spans_total` and `fw_tracing_spans_total{result="dropped_queue"}`.
#[derive(Clone)]
pub struct ExportQueue {
    inner: Arc<QueueInner>,
}

impl fmt::Debug for ExportQueue {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ExportQueue")
            .field("max_queue", &self.inner.max_queue)
            .field("batch_size", &self.inner.batch_size)
            .field("queued", &self.queued_len())
            .field("failing", &self.is_failing())
            .finish()
    }
}

impl ExportQueue {
    /// Creates a new [`ExportQueue`].
    ///
    /// # Errors
    ///
    /// Returns [`MetricsError`] if registering the queue's metrics on `opts.metrics` fails.
    pub fn new(opts: QueueOptions) -> Result<Self, MetricsError> {
        let metrics = match opts.metrics {
            Some(ref m) => Some(QueueMetrics::register(m)?),
            None => None,
        };
        let max_queue = if opts.max_queue == 0 {
            DEFAULT_QUEUE_SIZE
        } else {
            opts.max_queue
        };
        let batch_size = if opts.batch_size == 0 {
            DEFAULT_BATCH_SIZE
        } else {
            opts.batch_size
        };
        let export_interval = if opts.export_interval.is_zero() {
            DEFAULT_EXPORT_INTERVAL
        } else {
            opts.export_interval
        };
        let export_timeout = if opts.export_timeout.is_zero() {
            DEFAULT_EXPORT_TIMEOUT
        } else {
            opts.export_timeout
        };
        let backoff = if opts.backoff.is_zero() {
            DEFAULT_BACKOFF
        } else {
            opts.backoff
        };

        Ok(Self {
            inner: Arc::new(QueueInner {
                exporter: opts.exporter,
                clock: opts.clock,
                max_queue,
                batch_size,
                export_interval,
                export_timeout,
                backoff,
                metrics,
                counted: opts.counted,
                timed: opts.timed,
                wake: Notify::new(),
                buffer: Mutex::new(QueueBuffer {
                    buf: Vec::new(),
                    closed: false,
                }),
                sending: AsyncMutex::new(()),
                consecutive_failures: AtomicU32::new(0),
            }),
        })
    }

    /// Returns a [`SpanSink`] forwarding kept parts into [`ExportQueue::keep`].
    #[must_use]
    pub fn sink(&self) -> SpanSink {
        let q = self.clone();
        Arc::new(move |spans| q.keep(spans))
    }

    /// Enqueues kept spans without blocking. Spans that do not fit in `max_queue` (or arrive
    /// after [`ExportQueue::close`]) are dropped immediately and counted.
    pub fn keep(&self, mut spans: Vec<CompletedSpan>) {
        if spans.is_empty() {
            return;
        }
        let total = spans.len();
        let (dropped, should_wake) = {
            let mut guard = self
                .inner
                .buffer
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if guard.closed {
                (total, false)
            } else {
                let avail = self.inner.max_queue.saturating_sub(guard.buf.len());
                let fit = total.min(avail);
                if fit > 0 {
                    guard.buf.extend(spans.drain(..fit));
                }
                let wake = guard.buf.len() >= self.inner.batch_size;
                (total - fit, wake)
            }
        };

        if dropped > 0 {
            self.record_count(RESULT_DROPPED_QUEUE, dropped);
        }
        if should_wake {
            self.inner.wake.notify_one();
        }
    }

    /// Returns the number of spans currently waiting in the queue.
    #[must_use]
    pub fn queued_len(&self) -> usize {
        self.inner
            .buffer
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .buf
            .len()
    }

    /// Reports whether the last [`FAILING_AFTER`] (3) batches in a row failed to export
    /// (used by the informational `tracing` health check, contract §8).
    #[must_use]
    pub fn is_failing(&self) -> bool {
        self.inner.consecutive_failures.load(Ordering::Relaxed) >= FAILING_AFTER
    }

    /// Drains all currently queued spans in batches up to `batch_size`.
    pub async fn flush(&self) {
        self.drain().await;
    }

    /// Runs the background export loop until `stop` is cancelled: flushes on every
    /// `export_interval` tick and immediately whenever a full batch accumulates.
    ///
    /// Does not perform the final shutdown drain; call [`ExportQueue::close`] during shutdown.
    pub async fn run(&self, stop: CancellationToken) {
        let mut interval = time::interval(self.inner.export_interval);
        // Consume the immediate first tick so we wait for a full interval or a batch wake.
        interval.tick().await;
        loop {
            tokio::select! {
                () = stop.cancelled() => return,
                _ = interval.tick() => {}
                () = self.inner.wake.notified() => {}
            }
            self.drain().await;
        }
    }

    /// Marks the queue closed (dropping subsequent [`ExportQueue::keep`] calls), flushes all
    /// remaining buffered spans, and shuts down the underlying [`SpanExporter`].
    ///
    /// # Errors
    ///
    /// Returns any error reported by [`SpanExporter::shutdown`].
    pub async fn close(&self) -> Result<(), ExportError> {
        {
            let mut guard = self
                .inner
                .buffer
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            guard.closed = true;
        }
        self.drain().await;
        self.inner.exporter.shutdown().await
    }

    fn take_batch(&self) -> Vec<CompletedSpan> {
        let mut guard = self
            .inner
            .buffer
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let n = guard.buf.len().min(self.inner.batch_size);
        if n == 0 {
            return Vec::new();
        }
        guard.buf.drain(..n).collect()
    }

    async fn drain(&self) {
        let _send_guard = self.inner.sending.lock().await;
        loop {
            let batch = self.take_batch();
            if batch.is_empty() {
                break;
            }
            self.send_batch(&batch).await;
        }
    }

    async fn send_batch(&self, batch: &[CompletedSpan]) {
        let mut last_err = None;
        for attempt in 0..=SEND_RETRIES {
            let start = self.inner.clock.now();
            let res =
                match time::timeout(self.inner.export_timeout, self.inner.exporter.export(batch))
                    .await
                {
                    Ok(r) => r,
                    Err(_) => Err(ExportError::Transport("export timed out".to_owned())),
                };
            let elapsed = self.inner.clock.now().duration_since(start);
            let dur = Duration::try_from(elapsed).unwrap_or(Duration::ZERO);
            self.record_timing(dur);

            match res {
                Ok(()) => {
                    self.inner.consecutive_failures.store(0, Ordering::Relaxed);
                    self.record_count(RESULT_EXPORTED, batch.len());
                    return;
                }
                Err(e) => {
                    last_err = Some(e);
                    if attempt < SEND_RETRIES {
                        let shift = u32::try_from(attempt).unwrap_or(0);
                        let wait = self.inner.backoff.saturating_mul(1u32 << shift);
                        time::sleep(wait).await;
                    }
                }
            }
        }

        self.inner
            .consecutive_failures
            .fetch_add(1, Ordering::Relaxed);
        self.record_count(RESULT_DROPPED_SEND, batch.len());
        if let Some(err) = last_err {
            tracing::warn!(
                spans = batch.len(),
                error = %err,
                "spans could not be exported and were dropped"
            );
        }
    }

    fn record_count(&self, result: &'static str, count: usize) {
        if count == 0 {
            return;
        }
        #[expect(
            clippy::as_conversions,
            clippy::cast_precision_loss,
            reason = "span batch counts fit well within f64 exact integer range"
        )]
        let amount = count as f64;
        if let Some(ref m) = self.inner.metrics {
            if let Ok(series) = m.spans_total.labels(&[result]) {
                series.inc_by(amount);
            }
            if (result == RESULT_DROPPED_QUEUE || result == RESULT_DROPPED_SEND)
                && let Ok(series) = m.dropped_spans_total.labels(&[])
            {
                series.inc_by(amount);
            }
        }
        if let Some(ref hook) = self.inner.counted {
            hook(result, count);
        }
    }

    fn record_timing(&self, dur: Duration) {
        if let Some(ref m) = self.inner.metrics
            && let Ok(series) = m.export_duration.labels(&[])
        {
            series.record(dur);
        }
        if let Some(ref hook) = self.inner.timed {
            hook(dur);
        }
    }
}

/// Configuration for [`OtlpHttpExporter`].
#[derive(Clone)]
pub struct OtlpOptions {
    /// Collector absolute `http` or `https` URL (no userinfo, query, or fragment; `/v1/traces`
    /// is appended when the path is empty or `/`).
    pub endpoint: String,
    /// Optional secret headers (e.g. collector API key) sent on every export request.
    pub headers: BTreeMap<String, String>,
    /// Resource attributes (`service.name`, `service.version`, `deployment.environment.name`,
    /// `service.instance.id`).
    pub resource: Vec<Attr>,
    /// Optional custom `reqwest::Client` (defaults to a client with [`DEFAULT_EXPORT_TIMEOUT`]).
    pub client: Option<Client>,
}

impl fmt::Debug for OtlpOptions {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OtlpOptions")
            .field("endpoint", &"<redacted>")
            .field("header_count", &self.headers.len())
            .field("resource", &self.resource)
            .finish_non_exhaustive()
    }
}

impl OtlpOptions {
    /// Creates options pointing at `endpoint`.
    #[must_use]
    pub fn new(endpoint: impl Into<String>) -> Self {
        Self {
            endpoint: endpoint.into(),
            headers: BTreeMap::new(),
            resource: Vec::new(),
            client: None,
        }
    }

    /// Adds a custom header sent with every OTLP export request.
    #[must_use]
    pub fn with_header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.headers.insert(name.into(), value.into());
        self
    }

    /// Sets all custom headers sent with every OTLP export request.
    #[must_use]
    pub fn with_headers(mut self, headers: BTreeMap<String, String>) -> Self {
        self.headers = headers;
        self
    }

    /// Sets resource attributes attached to every exported batch.
    #[must_use]
    pub fn with_resource(mut self, resource: Vec<Attr>) -> Self {
        self.resource = resource;
        self
    }

    /// Uses a pre-configured `reqwest::Client`.
    #[must_use]
    pub fn with_client(mut self, client: Client) -> Self {
        self.client = Some(client);
        self
    }
}

/// Validates and normalizes an OTLP HTTP endpoint URL (contract §8).
///
/// Errors never repeat the raw endpoint string.
///
/// # Errors
///
/// Returns [`ExportError::InvalidEndpoint`] when the endpoint is not an absolute `http`/`https`
/// URL or carries userinfo, query parameters, or a fragment.
pub fn validate_otlp_endpoint(raw: &str) -> Result<String, ExportError> {
    let mut parsed = Url::parse(raw).map_err(|_| {
        ExportError::InvalidEndpoint("the OTLP endpoint must be an absolute http or https URL")
    })?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err(ExportError::InvalidEndpoint(
            "the OTLP endpoint must be an absolute http or https URL",
        ));
    }
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(ExportError::InvalidEndpoint(
            "the OTLP endpoint must carry no user, query or fragment",
        ));
    }
    if parsed.path().is_empty() || parsed.path() == "/" {
        parsed.set_path(OTLP_DEFAULT_PATH);
    }
    Ok(parsed.to_string())
}

/// OTLP/HTTP JSON (`v1/traces`) [`SpanExporter`] built on `reqwest` (contract §8).
///
/// Its own HTTP requests are never traced.
#[derive(Clone)]
pub struct OtlpHttpExporter {
    url: String,
    headers: Vec<(HeaderName, HeaderValue)>,
    resource: Vec<Attr>,
    client: Client,
}

impl fmt::Debug for OtlpHttpExporter {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OtlpHttpExporter")
            .field("header_count", &self.headers.len())
            .field("resource", &self.resource)
            .finish_non_exhaustive()
    }
}

impl OtlpHttpExporter {
    /// Builds a validated [`OtlpHttpExporter`].
    ///
    /// # Errors
    ///
    /// Returns [`ExportError::InvalidEndpoint`] on an invalid URL, or [`ExportError::BuildRequest`]
    /// if a header or HTTP client cannot be constructed.
    pub fn new(opts: OtlpOptions) -> Result<Self, ExportError> {
        let url = validate_otlp_endpoint(&opts.endpoint)?;
        let mut headers = Vec::with_capacity(opts.headers.len());
        for (k, v) in opts.headers {
            let name =
                HeaderName::from_bytes(k.as_bytes()).map_err(|_| ExportError::BuildRequest)?;
            let val = HeaderValue::from_str(&v).map_err(|_| ExportError::BuildRequest)?;
            headers.push((name, val));
        }
        let client = match opts.client {
            Some(c) => c,
            None => Client::builder()
                .timeout(DEFAULT_EXPORT_TIMEOUT)
                .build()
                .map_err(|_| ExportError::BuildRequest)?,
        };
        Ok(Self {
            url,
            headers,
            resource: opts.resource,
            client,
        })
    }

    /// Returns the normalized collector URL (with `/v1/traces` appended when path was empty).
    #[must_use]
    pub fn endpoint(&self) -> &str {
        &self.url
    }
}

impl SpanExporter for OtlpHttpExporter {
    fn export<'a>(&'a self, spans: &'a [CompletedSpan]) -> BoxFuture<'a, Result<(), ExportError>> {
        if spans.is_empty() {
            return Box::pin(async { Ok(()) });
        }
        let body = encode_otlp(&self.resource, spans);
        let url = self.url.clone();
        let headers = self.headers.clone();
        let client = self.client.clone();
        Box::pin(async move {
            let mut req = client
                .post(&url)
                .header("content-type", "application/json")
                .body(body);
            for (k, v) in headers {
                req = req.header(k, v);
            }
            let resp = req
                .send()
                .await
                .map_err(|e| ExportError::Transport(e.without_url().to_string()))?;
            let status = resp.status();
            // Drain body so connections can be reused, ignoring read errors.
            drop(resp.bytes().await);
            if !status.is_success() {
                return Err(ExportError::HttpStatus(status.as_u16()));
            }
            Ok(())
        })
    }

    fn shutdown<'a>(&'a self) -> BoxFuture<'a, Result<(), ExportError>> {
        Box::pin(async { Ok(()) })
    }
}

/// Encodes `resource` and `spans` as an OTLP/HTTP JSON `ExportTraceServiceRequest` body
/// matching the contract and Go/Java byte layout.
#[must_use]
pub fn encode_otlp(resource: &[Attr], spans: &[CompletedSpan]) -> Vec<u8> {
    let mut out = String::with_capacity(256 + 512 * spans.len());
    out.push_str(r#"{"resourceSpans":[{"resource":{"attributes":"#);
    write_attrs(&mut out, resource);
    out.push_str(r#"},"scopeSpans":[{"scope":{"name":"#);
    write_json_str(&mut out, OTLP_SCOPE_NAME);
    out.push_str(r#"},"spans":["#);
    for (i, span) in spans.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        write_span(&mut out, span);
    }
    out.push_str(r#"]}]}]}"#);
    out.into_bytes()
}

fn write_span(out: &mut String, s: &CompletedSpan) {
    out.push_str(r#"{"traceId":""#);
    out.push_str(&s.trace_id.to_hex());
    out.push_str(r#"","spanId":""#);
    out.push_str(&s.span_id.to_hex());
    out.push('"');
    if let Some(parent) = s.parent_span_id
        && !parent.is_zero()
    {
        out.push_str(r#","parentSpanId":""#);
        out.push_str(&parent.to_hex());
        out.push('"');
    }
    if !s.trace_state.is_empty() {
        out.push_str(r#","traceState":"#);
        write_json_str(out, &s.trace_state);
    }
    out.push_str(r#","name":"#);
    write_json_str(out, &s.name);
    out.push_str(r#","kind":"#);
    out.push_str(&s.kind.otlp_code().to_string());
    out.push_str(r#","startTimeUnixNano":"#);
    write_nanos(out, s.start_time);
    out.push_str(r#","endTimeUnixNano":"#);
    write_nanos(out, s.end_time);
    if !s.attrs.is_empty() {
        out.push_str(r#","attributes":"#);
        write_attrs(out, &s.attrs);
    }
    if s.dropped_attrs > 0 {
        out.push_str(r#","droppedAttributesCount":"#);
        out.push_str(&s.dropped_attrs.to_string());
    }
    if !s.events.is_empty() {
        out.push_str(r#","events":["#);
        for (i, ev) in s.events.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str(r#"{"timeUnixNano":"#);
            write_nanos(out, ev.time);
            out.push_str(r#","name":"#);
            write_json_str(out, &ev.name);
            if !ev.attrs.is_empty() {
                out.push_str(r#","attributes":"#);
                write_attrs(out, &ev.attrs);
            }
            out.push('}');
        }
        out.push(']');
    }
    if s.dropped_events > 0 {
        out.push_str(r#","droppedEventsCount":"#);
        out.push_str(&s.dropped_events.to_string());
    }
    if !s.links.is_empty() {
        out.push_str(r#","links":["#);
        for (i, link) in s.links.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str(r#"{"traceId":""#);
            out.push_str(&link.trace_id.to_hex());
            out.push_str(r#"","spanId":""#);
            out.push_str(&link.span_id.to_hex());
            out.push_str(r#""}"#);
        }
        out.push(']');
    }
    match s.status {
        SpanStatus::Unset => {}
        SpanStatus::Ok => {
            out.push_str(r#","status":{"code":1}"#);
        }
        SpanStatus::Error => {
            out.push_str(r#","status":{"code":2"#);
            if let Some(ref msg) = s.status_message
                && !msg.is_empty()
            {
                out.push_str(r#","message":"#);
                write_json_str(out, msg);
            }
            out.push('}');
        }
    }
    out.push('}');
}

fn write_attrs(out: &mut String, attrs: &[Attr]) {
    out.push('[');
    for (i, attr) in attrs.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(r#"{"key":"#);
        write_json_str(out, &attr.key);
        out.push_str(r#","value":{"#);
        match &attr.value {
            AttrValue::Str(s) => {
                out.push_str(r#""stringValue":"#);
                write_json_str(out, s);
            }
            AttrValue::Int(v) => {
                out.push_str(r#""intValue":""#);
                out.push_str(&v.to_string());
                out.push('"');
            }
            AttrValue::Bool(b) => {
                out.push_str(r#""boolValue":"#);
                out.push_str(if *b { "true" } else { "false" });
            }
            AttrValue::Float(f) => {
                out.push_str(r#""doubleValue":"#);
                if f.is_nan() {
                    out.push_str(r#""NaN""#);
                } else if f.is_infinite() {
                    if f.is_sign_positive() {
                        out.push_str(r#""Infinity""#);
                    } else {
                        out.push_str(r#""-Infinity""#);
                    }
                } else {
                    out.push_str(&f.to_string());
                }
            }
        }
        out.push_str("}}");
    }
    out.push(']');
}

fn write_nanos(out: &mut String, ts: Timestamp) {
    out.push('"');
    out.push_str(&ts.as_nanosecond().to_string());
    out.push('"');
}

fn write_json_str(out: &mut String, s: &str) {
    match serde_json::to_string(s) {
        Ok(encoded) => out.push_str(&encoded),
        Err(_) => out.push_str(r#""""#),
    }
}

#[cfg(test)]
mod tests {
    use jiff::Timestamp;
    use seroni_core::FixedClock;

    use super::*;
    use crate::span::{SpanKind, attr_bool, attr_f64, attr_i64, attr_str};
    use crate::tracer::{RootOptions, Tracer, TracerOptions};
    use crate::wire::parse_traceparent;

    #[test]
    fn otlp_endpoint_validation_matches_contract() {
        for bad in [
            "",
            "collector:4318",
            "grpc://collector:4317",
            "https://user:pw@collector.example",
            "https://collector.example/?key=1",
            "https://collector.example/#frag",
        ] {
            let err = validate_otlp_endpoint(bad).unwrap_err();
            assert!(!err.to_string().contains(bad) || bad.is_empty());
        }

        assert_eq!(
            validate_otlp_endpoint("http://collector:4318").unwrap(),
            "http://collector:4318/v1/traces"
        );
        assert_eq!(
            validate_otlp_endpoint("https://collector.example/").unwrap(),
            "https://collector.example/v1/traces"
        );
        assert_eq!(
            validate_otlp_endpoint("https://collector.example/otlp/v1/traces").unwrap(),
            "https://collector.example/otlp/v1/traces"
        );
    }

    #[test]
    fn otlp_json_encoding_matches_spec() {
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
        let link =
            parse_traceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01").unwrap();
        let root = tracer.root(
            SpanKind::Consumer,
            r#"dispatch orders "placed""#,
            RootOptions::new().linked_to(link, true).with_attrs([
                attr_str("fw.client", "acme"),
                attr_i64("fw.dispatch.attempt", 2),
                attr_bool("fw.data_only", false),
                attr_f64("ratio", 0.5),
            ]),
        );
        let child = tracer.start_child(&root, SpanKind::Client, "db InsertOrder", []);
        child.add_event("retry", [attr_i64("attempt", 1)]);
        child.fail_with_type("deadlock detected", "DbError");
        child.end();
        root.end();

        let spans = recorder.spans();
        assert_eq!(spans.len(), 2);
        let bytes = encode_otlp(&[attr_str("service.name", "orders")], &spans);
        let val: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        let out_spans = val["resourceSpans"][0]["scopeSpans"][0]["spans"]
            .as_array()
            .unwrap();
        assert_eq!(out_spans.len(), 2);
        assert_eq!(out_spans[0]["name"], "db InsertOrder");
        assert_eq!(out_spans[0]["kind"], 3);
        assert_eq!(out_spans[0]["status"]["code"], 2);
        assert_eq!(out_spans[0]["status"]["message"], "deadlock detected");
        assert_eq!(out_spans[0]["events"][0]["name"], "retry");
        assert_eq!(
            out_spans[0]["events"][0]["attributes"][0]["value"]["intValue"],
            "1"
        );
        assert_eq!(out_spans[1]["name"], r#"dispatch orders "placed""#);
        assert_eq!(out_spans[1]["kind"], 5);
        assert_eq!(
            out_spans[1]["links"][0]["traceId"],
            "4bf92f3577b34da6a3ce929d0e0e4736"
        );
    }
}
