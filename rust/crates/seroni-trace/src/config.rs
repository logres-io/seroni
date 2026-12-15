//! Configuration settings, [`TracingModule`], validation, and [`Boot`] integration
//! (`docs/contracts/tracing.md` §7–§8).

use std::collections::BTreeMap;
use std::fmt;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use seroni_core::config::{Config, ConfigEnum, Key, Optional, Present, Setting, SettingHandle};
use seroni_core::health::{CheckResult, Criticality};
use seroni_core::{Boot, Declarations, Module, ModuleId, Problem, Secret, StartupError};
use seroni_flags::Flags;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::exporter::{
    DEFAULT_EXPORT_INTERVAL, DEFAULT_QUEUE_SIZE, ExportQueue, LogExporter, OtlpHttpExporter,
    OtlpOptions, QueueOptions, RESULT_DROPPED_PART_LIMIT, RESULT_NOT_KEPT, SpanExporter,
    validate_otlp_endpoint,
};
use crate::ids::IdGenerator;
use crate::span::attr_str;
use crate::tracer::{
    DEFAULT_MAX_PART_AGE, DEFAULT_MAX_SPANS, DEFAULT_SAMPLE_RATIO, DEFAULT_SLOW_THRESHOLD, Tracer,
    TracerOptions,
};

/// Module identifier of the tracing module.
pub const MODULE_ID: ModuleId = ModuleId::of("tracing");

const MAX_QUEUE_LIMIT: i32 = 1_000_000;
const MAX_SPANS_LIMIT: i32 = 100_000;
const ONE_DAY: Duration = Duration::from_secs(86_400);

/// Configured trace exporter kind (`tracing.exporter`, contract §8).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum TraceExporterKind {
    /// No spans are recorded; trace/span IDs are still generated, propagated, and logged.
    #[default]
    None,
    /// Export spans as OTLP/HTTP JSON (`v1/traces`).
    Otlp,
    /// Log each finished span at `DEBUG` (allowed in `local` and `test` environments only).
    Log,
}

impl ConfigEnum for TraceExporterKind {
    const VALUES: &'static [Self] = &[Self::None, Self::Otlp, Self::Log];

    fn name(self) -> &'static str {
        match self {
            Self::None => "NONE",
            Self::Otlp => "OTLP",
            Self::Log => "LOG",
        }
    }
}

/// Declared configuration settings for `seroni-trace` (`docs/contracts/tracing.md` §7–§8).
pub mod settings {
    use super::{
        DEFAULT_EXPORT_INTERVAL, DEFAULT_MAX_PART_AGE, DEFAULT_MAX_SPANS, DEFAULT_SLOW_THRESHOLD,
        Duration, Key, Optional, Present, Secret, Setting, TraceExporterKind,
    };

    /// Master enable switch (`tracing.enabled`). When true with an endpoint set and
    /// `tracing.exporter` left at default `none`, enables the OTLP exporter.
    pub const ENABLED: Setting<bool, Present> = Setting::new(
        Key::of("tracing.enabled"),
        "Whether tracing export is enabled when an OTLP endpoint is configured.",
    )
    .default(false);

    /// Target exporter (`none`, `otlp`, or `log` in `local`/`test`).
    pub const EXPORTER: Setting<TraceExporterKind, Present> = Setting::new(
        Key::of("tracing.exporter"),
        "Where kept spans go: none (nothing is recorded), otlp, or log (local and test only).",
    )
    .default(TraceExporterKind::None);

    /// OTLP/HTTP collector endpoint URL (`tracing.otlp.endpoint`).
    pub const OTLP_ENDPOINT: Setting<String, Optional> = Setting::new(
        Key::of("tracing.otlp.endpoint"),
        "The collector's absolute http or https URL; /v1/traces is used when it has no path.",
    );

    /// Alternate OTLP/HTTP collector endpoint key (`tracing.endpoint`).
    pub const ENDPOINT: Setting<String, Optional> = Setting::new(
        Key::of("tracing.endpoint"),
        "Collector http or https URL alias used when tracing.otlp.endpoint is unset.",
    );

    /// Comma-separated `Name=value` secret headers sent with every OTLP export.
    pub const OTLP_HEADERS: Setting<Secret, Optional> = Setting::new(
        Key::of("tracing.otlp.headers"),
        "Headers sent with every OTLP export, as Name=value pairs separated by commas.",
    );

    /// Share of traces kept deterministically by trace ID (`0` to `1`, default `0.1`).
    pub const SAMPLE_RATIO: Setting<String, Optional> = Setting::new(
        Key::of("tracing.sample-ratio"),
        "Share of traces kept whatever happens in them, a number from 0 to 1 (default 0.1).",
    );

    /// Alias for `tracing.sample-ratio` (`tracing.sample-rate`).
    pub const SAMPLE_RATE: Setting<String, Optional> = Setting::new(
        Key::of("tracing.sample-rate"),
        "Alias for tracing.sample-ratio, a number from 0 to 1 (default 0.1).",
    );

    /// Override for the OTLP `service.name` resource attribute (defaults to the application name).
    pub const SERVICE_NAME: Setting<String, Optional> = Setting::new(
        Key::of("tracing.service-name"),
        "Service name reported in OTLP resource attributes (defaults to the application name).",
    );

    /// Root duration at or above which a non-stream part is kept (`0` disables; default `2s`).
    pub const SLOW_THRESHOLD: Setting<Duration, Present> = Setting::new(
        Key::of("tracing.slow-threshold"),
        "A request, delivery or run that lasted at least this long is kept; 0 turns the rule off.",
    )
    .default(DEFAULT_SLOW_THRESHOLD);

    /// Bounded export queue capacity (`1` to `1000000`, default `2048`).
    pub const QUEUE_SIZE: Setting<i32, Optional> = Setting::new(
        Key::of("tracing.queue-size"),
        "Most kept spans waiting to be exported (1 to 1000000); more are dropped and counted.",
    );

    /// Alias for `tracing.queue-size` (`tracing.max-queue`).
    pub const MAX_QUEUE: Setting<i32, Optional> = Setting::new(
        Key::of("tracing.max-queue"),
        "Alias for tracing.queue-size (1 to 1000000, default 2048).",
    );

    /// Periodic export batch flush interval (default `5s`).
    pub const EXPORT_INTERVAL: Setting<Duration, Present> = Setting::new(
        Key::of("tracing.export-interval"),
        "How often queued spans are exported when a batch has not yet filled.",
    )
    .default(DEFAULT_EXPORT_INTERVAL);

    /// Maximum spans recorded in a single local part (`1` to `100000`, default `512`).
    #[expect(
        clippy::as_conversions,
        clippy::cast_possible_truncation,
        clippy::cast_possible_wrap,
        reason = "DEFAULT_MAX_SPANS is 512, well within i32"
    )]
    pub const MAX_SPANS: Setting<i32, Present> = Setting::new(
        Key::of("tracing.max-spans"),
        "Most spans recorded for one request, delivery or run; later ones are dropped and counted.",
    )
    .default(DEFAULT_MAX_SPANS as i32);

    /// Maximum time a local part is buffered before deciding on its spans (`1s` to `24h`, default `10m`).
    pub const MAX_PART_AGE: Setting<Duration, Present> = Setting::new(
        Key::of("tracing.max-part-age"),
        "How long the spans of one run are held before they are decided on what they hold.",
    )
    .default(DEFAULT_MAX_PART_AGE);

    /// Whether each database statement creates a span (metrics remain enabled either way).
    pub const DATABASE: Setting<bool, Present> = Setting::new(
        Key::of("tracing.database"),
        "Whether each database statement is a span. Statements are timed as metrics either way.",
    )
    .default(true);
}

/// Typed handles returned by [`TracingModule`] during [`seroni_core::AppBuilder::module`].
#[derive(Debug, Clone, Copy)]
pub struct TracingHandles {
    enabled: SettingHandle<bool, Present>,
    exporter: SettingHandle<TraceExporterKind, Present>,
    otlp_endpoint: SettingHandle<String, Optional>,
    endpoint: SettingHandle<String, Optional>,
    otlp_headers: SettingHandle<Secret, Optional>,
    sample_ratio: SettingHandle<String, Optional>,
    sample_rate: SettingHandle<String, Optional>,
    service_name: SettingHandle<String, Optional>,
    slow_threshold: SettingHandle<Duration, Present>,
    queue_size: SettingHandle<i32, Optional>,
    max_queue: SettingHandle<i32, Optional>,
    export_interval: SettingHandle<Duration, Present>,
    max_spans: SettingHandle<i32, Present>,
    max_part_age: SettingHandle<Duration, Present>,
    database: SettingHandle<bool, Present>,
}

/// Framework module declaring `tracing.*` settings and claiming the `tracing` component.
#[derive(Debug, Clone, Copy, Default)]
pub struct TracingModule;

impl Module for TracingModule {
    type Declared = TracingHandles;

    fn id(&self) -> ModuleId {
        MODULE_ID
    }

    fn declare(self, d: &mut Declarations<'_>) -> Self::Declared {
        d.claim_component("tracing");
        TracingHandles {
            enabled: d.setting(settings::ENABLED),
            exporter: d.setting(settings::EXPORTER),
            otlp_endpoint: d.setting(settings::OTLP_ENDPOINT),
            endpoint: d.setting(settings::ENDPOINT),
            otlp_headers: d.setting(settings::OTLP_HEADERS),
            sample_ratio: d.setting(settings::SAMPLE_RATIO),
            sample_rate: d.setting(settings::SAMPLE_RATE),
            service_name: d.setting(settings::SERVICE_NAME),
            slow_threshold: d.setting(settings::SLOW_THRESHOLD),
            queue_size: d.setting(settings::QUEUE_SIZE),
            max_queue: d.setting(settings::MAX_QUEUE),
            export_interval: d.setting(settings::EXPORT_INTERVAL),
            max_spans: d.setting(settings::MAX_SPANS),
            max_part_age: d.setting(settings::MAX_PART_AGE),
            database: d.setting(settings::DATABASE),
        }
    }
}

/// Validated tracing configuration resolved from [`Config`] and [`TracingHandles`].
#[derive(Clone)]
pub struct TracingConfig {
    /// Resolved exporter kind.
    pub exporter: TraceExporterKind,
    /// Validated OTLP collector endpoint URL (present when `exporter == TraceExporterKind::Otlp`).
    pub otlp_endpoint: Option<String>,
    /// Parsed OTLP export headers (secret).
    pub otlp_headers: BTreeMap<String, String>,
    /// Deterministic head-sampling share (`0.0..=1.0`).
    pub sample_ratio: f64,
    /// Service name sent as `service.name`.
    pub service_name: String,
    /// Slow threshold (`Duration::ZERO` disables slow-part keeping).
    pub slow_threshold: Duration,
    /// Bounded export queue capacity.
    pub queue_size: usize,
    /// Periodic batch export interval.
    pub export_interval: Duration,
    /// Maximum spans buffered per local part.
    pub max_spans: usize,
    /// Maximum age before an open local part flushes a group.
    pub max_part_age: Duration,
    /// Whether database statements produce spans.
    pub database: bool,
}

impl fmt::Debug for TracingConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TracingConfig")
            .field("exporter", &self.exporter)
            .field("has_endpoint", &self.otlp_endpoint.is_some())
            .field("header_count", &self.otlp_headers.len())
            .field("sample_ratio", &self.sample_ratio)
            .field("service_name", &self.service_name)
            .field("slow_threshold", &self.slow_threshold)
            .field("queue_size", &self.queue_size)
            .field("export_interval", &self.export_interval)
            .field("max_spans", &self.max_spans)
            .field("max_part_age", &self.max_part_age)
            .field("database", &self.database)
            .finish()
    }
}

impl TracingConfig {
    /// Resolves and validates tracing configuration from `handles` and `config`.
    ///
    /// # Errors
    ///
    /// Returns [`StartupError`] collecting every configuration problem at once.
    pub fn resolve(
        handles: &TracingHandles,
        config: &Config,
        default_service_name: &str,
        has_custom_exporter: bool,
    ) -> Result<Self, StartupError> {
        let mut problems = Vec::new();
        let env = config.environment();

        let enabled = config.get(handles.enabled);
        let raw_exporter = config.get(handles.exporter);
        let raw_endpoint = config
            .find(handles.otlp_endpoint)
            .or_else(|| config.find(handles.endpoint))
            .filter(|s| !s.trim().is_empty());

        let exporter = match raw_exporter {
            TraceExporterKind::None if enabled && raw_endpoint.is_some() => TraceExporterKind::Otlp,
            TraceExporterKind::None => TraceExporterKind::None,
            TraceExporterKind::Otlp => TraceExporterKind::Otlp,
            TraceExporterKind::Log => TraceExporterKind::Log,
        };

        let sample_ratio = match config
            .find(handles.sample_ratio)
            .or_else(|| config.find(handles.sample_rate))
        {
            None => DEFAULT_SAMPLE_RATIO,
            Some(ref raw) => match parse_sample_ratio(raw) {
                Some(v) => v,
                None => {
                    problems.push(Problem::new(
                        Some(MODULE_ID.as_str()),
                        Some("tracing.sample-ratio"),
                        format!("must be a number from 0 to 1, was {raw}"),
                    ));
                    DEFAULT_SAMPLE_RATIO
                }
            },
        };

        let slow_threshold = config.get(handles.slow_threshold);
        if slow_threshold > ONE_DAY {
            problems.push(Problem::new(
                Some(MODULE_ID.as_str()),
                Some("tracing.slow-threshold"),
                "must be between 0s and 24h",
            ));
        }

        let raw_queue = config
            .find(handles.queue_size)
            .or_else(|| config.find(handles.max_queue));
        let queue_size = match raw_queue {
            None => DEFAULT_QUEUE_SIZE,
            Some(v) => match usize::try_from(v)
                .ok()
                .filter(|_| (1..=MAX_QUEUE_LIMIT).contains(&v))
            {
                Some(n) => n,
                None => {
                    problems.push(Problem::new(
                        Some(MODULE_ID.as_str()),
                        Some("tracing.queue-size"),
                        format!("must be between 1 and {MAX_QUEUE_LIMIT}"),
                    ));
                    DEFAULT_QUEUE_SIZE
                }
            },
        };

        let raw_max_spans = config.get(handles.max_spans);
        let max_spans = match usize::try_from(raw_max_spans)
            .ok()
            .filter(|_| (1..=MAX_SPANS_LIMIT).contains(&raw_max_spans))
        {
            Some(n) => n,
            None => {
                problems.push(Problem::new(
                    Some(MODULE_ID.as_str()),
                    Some("tracing.max-spans"),
                    format!("must be between 1 and {MAX_SPANS_LIMIT}"),
                ));
                DEFAULT_MAX_SPANS
            }
        };

        let max_part_age = config.get(handles.max_part_age);
        if max_part_age < Duration::from_secs(1) || max_part_age > ONE_DAY {
            problems.push(Problem::new(
                Some(MODULE_ID.as_str()),
                Some("tracing.max-part-age"),
                "must be between 1s and 24h",
            ));
        }

        let export_interval = config.get(handles.export_interval);
        if export_interval.is_zero() || export_interval > ONE_DAY {
            problems.push(Problem::new(
                Some(MODULE_ID.as_str()),
                Some("tracing.export-interval"),
                "must be greater than 0s and at most 24h",
            ));
        }

        let service_name = config
            .find(handles.service_name)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| default_service_name.to_owned());

        let mut otlp_endpoint = None;
        let mut otlp_headers = BTreeMap::new();

        if !has_custom_exporter {
            match exporter {
                TraceExporterKind::None => {}
                TraceExporterKind::Log => {
                    if !is_local_or_test(env) {
                        problems.push(Problem::new(
                            Some(MODULE_ID.as_str()),
                            Some("tracing.exporter"),
                            format!(
                                "log is allowed only when APP_ENV is local or test, and it is {env}"
                            ),
                        ));
                    }
                }
                TraceExporterKind::Otlp => {
                    match raw_endpoint {
                        None => {
                            problems.push(Problem::new(
                                Some(MODULE_ID.as_str()),
                                Some("tracing.otlp.endpoint"),
                                "is required by tracing.exporter otlp",
                            ));
                        }
                        Some(ref ep) => match validate_otlp_endpoint(ep) {
                            Ok(normalized) => otlp_endpoint = Some(normalized),
                            Err(err) => {
                                problems.push(Problem::new(
                                    Some(MODULE_ID.as_str()),
                                    Some("tracing.otlp.endpoint"),
                                    err.to_string(),
                                ));
                            }
                        },
                    }
                    if let Some(secret) = config.find(handles.otlp_headers) {
                        match parse_otlp_headers(secret.reveal()) {
                            Ok(h) => otlp_headers = h,
                            Err(msg) => {
                                problems.push(Problem::new(
                                    Some(MODULE_ID.as_str()),
                                    Some("tracing.otlp.headers"),
                                    msg,
                                ));
                            }
                        }
                    }
                }
            }
        }

        if !problems.is_empty() {
            return Err(StartupError::new(problems));
        }

        Ok(Self {
            exporter,
            otlp_endpoint,
            otlp_headers,
            sample_ratio,
            service_name,
            slow_threshold,
            queue_size,
            export_interval,
            max_spans,
            max_part_age,
            database: config.get(handles.database),
        })
    }
}

/// Parses a `tracing.sample-ratio` / `tracing.sample-rate` text value in `0.0..=1.0`.
#[must_use]
pub fn parse_sample_ratio(raw: &str) -> Option<f64> {
    let f: f64 = raw.trim().parse().ok()?;
    if (0.0..=1.0).contains(&f) {
        Some(f)
    } else {
        None
    }
}

/// Parses comma-separated `Name=value` header pairs (`tracing.otlp.headers`).
///
/// Errors never echo any header value.
///
/// # Errors
///
/// Returns a safe diagnostic message if any pair lacks `=` or has an empty/whitespace/colon name.
pub fn parse_otlp_headers(raw: &str) -> Result<BTreeMap<String, String>, String> {
    let mut out = BTreeMap::new();
    for pair in raw.split(',') {
        if pair.trim().is_empty() {
            continue;
        }
        let Some((raw_name, raw_val)) = pair.split_once('=') else {
            return Err("must be Name=value pairs separated by commas".to_owned());
        };
        let name = raw_name.trim();
        if name.is_empty() || name.contains([' ', '\t', ':']) {
            return Err("must be Name=value pairs separated by commas".to_owned());
        }
        out.insert(name.to_owned(), raw_val.trim().to_owned());
    }
    Ok(out)
}

fn is_local_or_test(env: &str) -> bool {
    env == "local" || env == "test"
}

/// Optional build-time hooks when wiring tracing into [`Boot`].
#[derive(Default)]
pub struct BuildOptions {
    /// Custom exporter replacing the configured `tracing.exporter` (for tests or custom SDKs).
    pub exporter: Option<Arc<dyn SpanExporter>>,
    /// Optional [`Flags`] registry to wire `tracing-capture` and capture gauges.
    pub flags: Option<Flags>,
    /// Optional application version reported as `service.version`.
    pub service_version: Option<String>,
    /// Optional deterministic ID generator (for tests).
    pub ids: Option<Arc<IdGenerator>>,
}

impl fmt::Debug for BuildOptions {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BuildOptions")
            .field("has_custom_exporter", &self.exporter.is_some())
            .field("has_flags", &self.flags.is_some())
            .field("service_version", &self.service_version)
            .finish_non_exhaustive()
    }
}

/// Built tracing subsystem attached to an application's [`Boot`] lifecycle.
#[derive(Clone, Debug)]
pub struct TracingRuntime {
    tracer: Tracer,
    queue: Option<ExportQueue>,
    config: TracingConfig,
}

impl TracingRuntime {
    /// Returns the application [`Tracer`].
    #[must_use]
    pub fn tracer(&self) -> &Tracer {
        &self.tracer
    }

    /// Returns the [`ExportQueue`] when an exporter is active (`None` for `tracing.exporter=none`).
    #[must_use]
    pub fn queue(&self) -> Option<&ExportQueue> {
        self.queue.as_ref()
    }

    /// Returns the resolved [`TracingConfig`].
    #[must_use]
    pub fn config(&self) -> &TracingConfig {
        &self.config
    }

    /// Reports whether database statement spans are enabled (`tracing.database`).
    #[must_use]
    pub fn database_tracing(&self) -> bool {
        self.config.database
    }
}

/// Builds the [`TracingRuntime`], registering metrics, the informational `tracing` health check,
/// optional `tracing-capture` flag integration, and start/shutdown hooks on `boot`
/// (`docs/contracts/tracing.md` §7–§8).
///
/// # Errors
///
/// Returns [`StartupError`] on invalid configuration, exporter construction, metric registration,
/// or health-check registration failures.
pub fn build_tracing(
    boot: &mut Boot,
    handles: &TracingHandles,
    opts: BuildOptions,
) -> Result<TracingRuntime, StartupError> {
    let config = TracingConfig::resolve(
        handles,
        boot.config(),
        boot.name().as_str(),
        opts.exporter.is_some(),
    )?;

    let exporter: Option<Arc<dyn SpanExporter>> = match opts.exporter {
        Some(custom) => Some(custom),
        None => match config.exporter {
            TraceExporterKind::None => None,
            TraceExporterKind::Log => Some(Arc::new(LogExporter)),
            TraceExporterKind::Otlp => {
                let mut resource = vec![
                    attr_str("service.name", config.service_name.clone()),
                    attr_str(
                        "deployment.environment.name",
                        boot.config().environment().to_owned(),
                    ),
                    attr_str("service.instance.id", boot.ids().generate()),
                ];
                if let Some(ver) = opts.service_version.filter(|v| !v.is_empty()) {
                    resource.push(attr_str("service.version", ver));
                }
                let endpoint = config.otlp_endpoint.clone().unwrap_or_default();
                let otlp = OtlpHttpExporter::new(
                    OtlpOptions::new(endpoint)
                        .with_headers(config.otlp_headers.clone())
                        .with_resource(resource),
                )
                .map_err(|e| {
                    StartupError::of(
                        Some(MODULE_ID.as_str()),
                        Some("tracing.otlp.endpoint"),
                        e.to_string(),
                    )
                })?;
                Some(Arc::new(otlp))
            }
        },
    };

    let mut tracer_opts = TracerOptions::new(boot.clock())
        .with_sample_ratio(config.sample_ratio)
        .with_slow_threshold(config.slow_threshold)
        .with_max_spans(config.max_spans)
        .with_max_part_age(config.max_part_age);
    if let Some(ids) = opts.ids {
        tracer_opts = tracer_opts.with_ids(ids);
    }

    let queue = if let Some(exp) = exporter {
        let metrics = boot.metrics().clone();
        let spans_counter = metrics
            .counter(
                "fw_tracing_spans_total",
                "Spans by what became of them.",
                &["result"],
            )
            .map_err(|e| StartupError::of(Some(MODULE_ID.as_str()), None, e.to_string()))?;
        let parts_counter = metrics
            .counter(
                "fw_tracing_parts_total",
                "Requests, deliveries and runs by why their spans were kept.",
                &["kept"],
            )
            .map_err(|e| StartupError::of(Some(MODULE_ID.as_str()), None, e.to_string()))?;

        let q = ExportQueue::new(
            QueueOptions::new(exp, boot.clock())
                .with_max_queue(config.queue_size)
                .with_export_interval(config.export_interval)
                .with_metrics(metrics),
        )
        .map_err(|e| StartupError::of(Some(MODULE_ID.as_str()), None, e.to_string()))?;

        tracer_opts = tracer_opts
            .with_sink(q.sink())
            .with_decided(Arc::new(move |d| {
                if let Ok(series) = parts_counter.labels(&[d.reason.as_str()]) {
                    series.inc();
                }
                if !d.reason.is_kept()
                    && d.spans > 0
                    && let Ok(series) = spans_counter.labels(&[RESULT_NOT_KEPT])
                {
                    #[expect(
                        clippy::as_conversions,
                        clippy::cast_precision_loss,
                        reason = "span count fits within f64 exact integer range"
                    )]
                    series.inc_by(d.spans as f64);
                }
                if d.dropped > 0
                    && let Ok(series) = spans_counter.labels(&[RESULT_DROPPED_PART_LIMIT])
                {
                    #[expect(
                        clippy::as_conversions,
                        clippy::cast_precision_loss,
                        reason = "dropped span count fits within f64 exact integer range"
                    )]
                    series.inc_by(d.dropped as f64);
                }
            }));

        let health_q = q.clone();
        boot.health()
            .add("tracing", Criticality::Informational, move || {
                let failing = health_q.is_failing();
                async move {
                    if failing {
                        CheckResult::Down("the last three exports of spans failed".to_owned())
                    } else {
                        CheckResult::Up
                    }
                }
            })?;

        let run_stop = CancellationToken::new();
        let task_slot: Arc<Mutex<Option<JoinHandle<()>>>> = Arc::new(Mutex::new(None));

        let start_q = q.clone();
        let start_stop = run_stop.clone();
        let start_slot = Arc::clone(&task_slot);
        boot.on_started("tracing", move || async move {
            let handle = tokio::spawn(async move {
                start_q.run(start_stop).await;
            });
            *start_slot.lock().unwrap_or_else(PoisonError::into_inner) = Some(handle);
            Ok(())
        });

        let stop_q = q.clone();
        boot.on_shutdown("tracing", move || async move {
            run_stop.cancel();
            let handle = task_slot
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .take();
            if let Some(h) = handle
                && let Err(err) = h.await
            {
                tracing::warn!(error = %err, "tracing export task failed to join");
            }
            if let Err(err) = stop_q.close().await {
                tracing::warn!(error = %err, "tracing exporter shutdown failed");
            }
        });

        Some(q)
    } else {
        None
    };

    let tracer = Tracer::new(tracer_opts)
        .map_err(|e| StartupError::of(Some(MODULE_ID.as_str()), None, e.to_string()))?;

    if let Some(flags) = opts.flags {
        tracer
            .attach_flags(flags, Some(boot.metrics()))
            .map_err(|e| StartupError::of(Some(MODULE_ID.as_str()), None, e.to_string()))?;
    }

    Ok(TracingRuntime {
        tracer,
        queue,
        config,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_otlp_headers_handles_valid_and_invalid_input() {
        let parsed = parse_otlp_headers("Authorization=Bearer tok, X-Key = abc , ").unwrap();
        assert_eq!(
            parsed.get("Authorization").map(String::as_str),
            Some("Bearer tok")
        );
        assert_eq!(parsed.get("X-Key").map(String::as_str), Some("abc"));

        for bad in [
            "noequals",
            "=secret_tok_99",
            "bad name=secret_tok_99",
            "bad:name=secret_tok_99",
        ] {
            let err = parse_otlp_headers(bad).unwrap_err();
            assert!(!err.contains("secret_tok_99"));
        }
    }

    #[test]
    fn parse_sample_ratio_checks_bounds() {
        assert_eq!(parse_sample_ratio("0"), Some(0.0));
        assert_eq!(parse_sample_ratio("0.1"), Some(0.1));
        assert_eq!(parse_sample_ratio("1"), Some(1.0));
        assert!(parse_sample_ratio("-0.01").is_none());
        assert!(parse_sample_ratio("1.01").is_none());
        assert!(parse_sample_ratio("NaN").is_none());
        assert!(parse_sample_ratio("abc").is_none());
    }
}
