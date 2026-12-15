//! Module declaration, configuration settings, builder, and [`Meters`] service
//! (`docs/contracts/metering.md` section 8).

use std::collections::HashMap;
use std::fmt;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use seroni_core::config::{ConfigEnum, Present, SettingHandle};
use seroni_core::metrics::Counter;
use seroni_core::{
    Boot, Clock, Context, Declarations, Ids, Module, ModuleId, Problem, StartupError,
};
use seroni_usecase::{ModuleStep, OutboxItem, OutboxItemType};
use tokio::time;

#[cfg(feature = "postgres")]
use seroni_core::background::{LoopError, LoopGate, LoopOptions, LoopTick};
#[cfg(feature = "postgres")]
use seroni_db::Db;
#[cfg(feature = "postgres")]
use seroni_locks::{LeaseLength, LockGate, LockName, Locks};
#[cfg(feature = "postgres")]
use sqlx::PgPool;

use crate::check::{
    CacheKey, CheckAnswer, CheckCache, OUTCOME_ALLOWED, OUTCOME_ALLOWED_CACHED, OUTCOME_EXCEEDED,
    OUTCOME_EXCEEDED_CACHED, OUTCOME_UNAVAILABLE, WhenUnavailable, answer_of,
};
use crate::error::{MeteringError, PlatformCheckError};
use crate::meter::{Meter, MeterDefinition, MeterSyncPayload, meter_definitions};
use crate::platform::{CheckQuestion, MeteringPlatform};
use crate::record::{
    MAX_CORRELATION_LENGTH, MAX_QUANTITY, MIN_QUANTITY, RecordOptions, format_usage_payload,
    validate_reference,
};

#[cfg(feature = "postgres")]
use crate::refusals::{self, REFUSALS_LEASE, REFUSALS_LOCK_NAME, REFUSALS_LOOP_NAME};

/// Module identifier and configuration component name (`"metering"`).
pub const MODULE_ID: ModuleId = ModuleId::of("metering");

/// Maximum allowed `metering.check.cache-ttl` (`5m`).
pub const MAX_CACHE_TTL: Duration = Duration::from_secs(5 * 60);

/// Minimum allowed `metering.check.timeout` (`50ms`).
pub const MIN_CHECK_TIMEOUT: Duration = Duration::from_millis(50);

/// Maximum allowed `metering.check.timeout` (`5s`).
pub const MAX_CHECK_TIMEOUT: Duration = Duration::from_secs(5);

/// Minimum non-zero `metering.refusals.interval` (`10s`).
pub const MIN_REFUSALS_INTERVAL: Duration = Duration::from_secs(10);

/// Maximum allowed `metering.refusals.interval` (`1h`).
pub const MAX_REFUSALS_INTERVAL: Duration = Duration::from_secs(60 * 60);

/// Metering delivery driver (`metering.driver`, `docs/contracts/metering.md` section 8).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MeteringDriver {
    /// Default: `USAGE` rows are written atomically to `outbox_messages` via `ModuleStep::item`
    /// and quota checks ask the FlowCatalyst platform.
    Platform,
    /// Local/test only (`APP_ENV` is `local` or `test`): records log one `INFO` line after commit
    /// via `ModuleStep::after_commit` and every quota check is allowed without calling the
    /// platform.
    Log,
}

impl MeteringDriver {
    /// Lowercase configuration name (`"platform"` or `"log"`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Platform => "platform",
            Self::Log => "log",
        }
    }
}

impl fmt::Display for MeteringDriver {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl ConfigEnum for MeteringDriver {
    const VALUES: &'static [Self] = &[Self::Platform, Self::Log];

    fn name(self) -> &'static str {
        self.as_str()
    }
}

/// Configuration settings declared by [`MeteringModule`] under component `metering`.
pub mod settings {
    use std::time::Duration;

    use seroni_core::config::{Key, Present, Setting};

    use super::MeteringDriver;

    /// Metering driver: `platform` (default) or `log` (`local`/`test` only).
    pub const DRIVER: Setting<MeteringDriver, Present> = Setting::new(
        Key::of("metering.driver"),
        "Where usage goes: platform (USAGE rows in outbox_messages and platform quota checks) or log (local and test only: logged after commit and every check allowed).",
    )
    .default(MeteringDriver::Platform);

    /// In-process quota check cache TTL per `(client, meter)` (`0s` to `5m`, default `10s`).
    pub const CHECK_CACHE_TTL: Setting<Duration, Present> = Setting::new(
        Key::of("metering.check.cache-ttl"),
        "How long a quota check's answer is cached per client and meter (0s to 5m; 0s disables caching).",
    )
    .default(Duration::from_secs(10));

    /// Maximum wait for a platform quota check (`50ms` to `5s`, default `500ms`).
    pub const CHECK_TIMEOUT: Setting<Duration, Present> = Setting::new(
        Key::of("metering.check.timeout"),
        "Longest wait for the platform's answer to a quota check (50ms to 5s); a check that takes longer is unavailable.",
    )
    .default(Duration::from_millis(500));

    /// How often the `platform` driver scans `outbox_messages` for refused `USAGE` rows
    /// (`0s` disables, or `10s` to `1h`; default `1m`).
    pub const REFUSALS_INTERVAL: Setting<Duration, Present> = Setting::new(
        Key::of("metering.refusals.interval"),
        "How often the platform driver scans outbox_messages for refused USAGE rows (0s disables, or 10s to 1h).",
    )
    .default(Duration::from_secs(60));
}

/// Declares the application's meters and the `metering.*` settings on [`seroni_core::AppBuilder`].
#[derive(Debug, Clone)]
pub struct MeteringModule {
    meters: Vec<Meter>,
}

impl MeteringModule {
    /// Creates a module declaring `meters`. Every meter recorded or checked at runtime must be
    /// passed here.
    #[must_use]
    pub fn new(meters: impl IntoIterator<Item = Meter>) -> Self {
        Self {
            meters: meters.into_iter().collect(),
        }
    }
}

/// Handle returned by [`seroni_core::AppBuilder::module`] for [`MeteringModule`].
#[derive(Debug, Clone)]
pub struct MeteringDeclared {
    meters: Vec<Meter>,
    driver: SettingHandle<MeteringDriver, Present>,
    cache_ttl: SettingHandle<Duration, Present>,
    timeout: SettingHandle<Duration, Present>,
    refusals_interval: SettingHandle<Duration, Present>,
}

impl MeteringDeclared {
    /// Returns the declared meter definitions in declaration order.
    #[must_use]
    pub fn definitions(&self) -> Vec<MeterDefinition> {
        self.meters.iter().map(Meter::definition).collect()
    }

    /// Returns the platform sync payload (category `METERS`) for the declared meters.
    #[must_use]
    pub fn meter_definitions(&self) -> MeterSyncPayload {
        meter_definitions(&self.meters)
    }
}

impl Module for MeteringModule {
    type Declared = MeteringDeclared;

    fn id(&self) -> ModuleId {
        MODULE_ID
    }

    fn declare(self, d: &mut Declarations<'_>) -> MeteringDeclared {
        d.claim_component("metering");
        MeteringDeclared {
            meters: self.meters,
            driver: d.setting(settings::DRIVER),
            cache_ttl: d.setting(settings::CHECK_CACHE_TTL),
            timeout: d.setting(settings::CHECK_TIMEOUT),
            refusals_interval: d.setting(settings::REFUSALS_INTERVAL),
        }
    }
}

/// Builder for [`Meters`] obtained via [`Meters::builder`].
pub struct MetersBuilder<'a> {
    boot: &'a Boot,
    declared: &'a MeteringDeclared,
    platform: Option<Arc<dyn MeteringPlatform>>,
    #[cfg(feature = "postgres")]
    pool: Option<PgPool>,
    #[cfg(feature = "postgres")]
    locks: Option<&'a Locks>,
    #[cfg(feature = "postgres")]
    lock_gate: Option<Arc<dyn LoopGate>>,
}

impl fmt::Debug for MetersBuilder<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MetersBuilder")
            .field("has_platform", &self.platform.is_some())
            .finish_non_exhaustive()
    }
}

impl<'a> MetersBuilder<'a> {
    /// Sets the platform adapter (required and enabled when `metering.driver=platform`).
    #[must_use]
    pub fn platform(mut self, platform: Arc<dyn MeteringPlatform>) -> Self {
        self.platform = Some(platform);
        self
    }

    /// Sets the PostgreSQL database whose `outbox_messages` table the `metering-refusals` loop
    /// scans (required under `metering.driver=platform` unless `metering.refusals.interval=0s`).
    #[cfg(feature = "postgres")]
    #[must_use]
    pub fn db(mut self, db: &Db) -> Self {
        self.pool = Some(db.pool().clone());
        self
    }

    /// Sets the PostgreSQL connection pool directly for the `metering-refusals` loop.
    #[cfg(feature = "postgres")]
    #[must_use]
    pub fn pool(mut self, pool: PgPool) -> Self {
        self.pool = Some(pool);
        self
    }

    /// Gates the `metering-refusals` loop behind the service lock `seroni-metering-refusals` on the
    /// default lock instance of `locks`.
    #[cfg(feature = "postgres")]
    #[must_use]
    pub fn locks(mut self, locks: &'a Locks) -> Self {
        self.locks = Some(locks);
        self
    }

    /// Gates the `metering-refusals` loop behind an explicit [`LoopGate`].
    #[cfg(feature = "postgres")]
    #[must_use]
    pub fn lock_gate(mut self, gate: Arc<dyn LoopGate>) -> Self {
        self.lock_gate = Some(gate);
        self
    }

    /// Validates all settings, drivers, meters, metrics, and optional lock gates, collecting every
    /// start-up problem into one [`StartupError`].
    ///
    /// # Errors
    ///
    /// Returns [`StartupError`] listing every configuration, meter, driver, or lock problem found.
    pub fn build(self) -> Result<Meters, StartupError> {
        let cfg = self.boot.config();
        let driver = cfg.get(self.declared.driver);
        let cache_ttl = cfg.get(self.declared.cache_ttl);
        let timeout = cfg.get(self.declared.timeout);
        let refusals_interval = cfg.get(self.declared.refusals_interval);

        let mut problems = Vec::new();
        let mut add = |key: &str, msg: String| {
            problems.push(Problem::new(Some(MODULE_ID.as_str()), Some(key), msg));
        };

        if cache_ttl > MAX_CACHE_TTL {
            add(
                self.declared.cache_ttl.key().as_str(),
                "must be from 0s to 5m".to_owned(),
            );
        }
        if timeout < MIN_CHECK_TIMEOUT || timeout > MAX_CHECK_TIMEOUT {
            add(
                self.declared.timeout.key().as_str(),
                "must be from 50ms to 5s".to_owned(),
            );
        }
        if !refusals_interval.is_zero()
            && (refusals_interval < MIN_REFUSALS_INTERVAL
                || refusals_interval > MAX_REFUSALS_INTERVAL)
        {
            add(
                self.declared.refusals_interval.key().as_str(),
                "must be 0s (off) or from 10s to 1h".to_owned(),
            );
        }

        let mut app_code = self.boot.name().as_str().to_owned();
        let driver_key = self.declared.driver.key().as_str();
        match driver {
            MeteringDriver::Log => {
                let env = cfg.environment();
                if env != "local" && env != "test" {
                    add(
                        driver_key,
                        format!(
                            "the log driver is allowed only when APP_ENV is local or test (it is '{env}'); elsewhere usage goes to the platform"
                        ),
                    );
                }
            }
            MeteringDriver::Platform => {
                match self.platform.as_ref() {
                    Some(p) if p.enabled() => {
                        app_code = p.application().to_owned();
                    }
                    _ => {
                        add(
                            driver_key,
                            "the platform driver needs an enabled FlowCatalyst platform (MetersBuilder::platform), or set metering.driver to log (APP_ENV local or test only)".to_owned(),
                        );
                    }
                }
                #[cfg(feature = "postgres")]
                if !refusals_interval.is_zero() && self.pool.is_none() {
                    add(
                        self.declared.refusals_interval.key().as_str(),
                        "the platform driver reads the USAGE rows the platform refused from the outbox: build with .db(db) or .pool(pool), or set metering.refusals.interval to 0s".to_owned(),
                    );
                }
            }
        }

        let mut meters_map = HashMap::with_capacity(self.declared.meters.len());
        let mut ordered_meters = Vec::with_capacity(self.declared.meters.len());
        for meter in &self.declared.meters {
            let key = if meter.code().is_empty() {
                "metering".to_owned()
            } else {
                format!("meter {}", meter.code())
            };
            for msg in meter.problems(Some(&app_code)) {
                add(&key, msg);
            }
            if !meter.code().is_empty() {
                if meters_map.contains_key(meter.code()) {
                    add(&key, format!("two meters have the code '{}'", meter.code()));
                } else {
                    meters_map.insert(meter.code().to_owned(), meter.clone());
                    ordered_meters.push(meter.clone());
                }
            }
        }

        let metrics = self.boot.metrics();
        let recorded = match metrics.counter(
            "fw_usage_recorded_total",
            "USAGE rows written to the outbox, by meter, counted once the use case has committed.",
            &["meter"],
        ) {
            Ok(c) => Some(c),
            Err(e) => {
                add("metering", e.to_string());
                None
            }
        };
        let checks = match metrics.counter(
            "fw_usage_checks_total",
            "Quota checks by meter and outcome: allowed, exceeded, unavailable, allowed_cached, exceeded_cached.",
            &["meter", "outcome"],
        ) {
            Ok(c) => Some(c),
            Err(e) => {
                add("metering", e.to_string());
                None
            }
        };
        let refused = match metrics.counter(
            "fw_usage_refused_total",
            "USAGE rows the platform refused (a bug in the application: the row is kept and not retried), by meter and the platform's code; each row once.",
            &["meter", "code"],
        ) {
            Ok(c) => Some(c),
            Err(e) => {
                add("metering", e.to_string());
                None
            }
        };

        #[cfg(feature = "postgres")]
        let serve_refusals = driver == MeteringDriver::Platform && !refusals_interval.is_zero();

        #[cfg(feature = "postgres")]
        let gate: Option<Arc<dyn LoopGate>> = if serve_refusals {
            if let Some(explicit) = self.lock_gate {
                Some(explicit)
            } else if let Some(locks) = self.locks {
                let lock_name = LockName::of(REFUSALS_LOCK_NAME);
                match LeaseLength::new(REFUSALS_LEASE)
                    .map_err(|e| {
                        StartupError::of(Some(MODULE_ID.as_str()), Some("metering"), e.to_string())
                    })
                    .and_then(|lease| LockGate::service(locks, &lock_name, lease))
                {
                    Ok(g) => Some(Arc::new(g)),
                    Err(e) => {
                        for p in e.problems() {
                            add("metering", format!("locks: {}", p.message()));
                        }
                        None
                    }
                }
            } else {
                None
            }
        } else {
            None
        };

        if !problems.is_empty() {
            return Err(StartupError::new(problems));
        }

        let (Some(recorded), Some(checks), Some(_refused)) = (recorded, checks, refused) else {
            return Err(StartupError::of(
                Some(MODULE_ID.as_str()),
                Some("metering"),
                "failed to register metering metrics",
            ));
        };

        let meters = Meters(Arc::new(MetersInner {
            driver,
            meters: meters_map,
            ordered_meters,
            platform: self.platform,
            ids: self.boot.ids().clone(),
            clock: self.boot.clock(),
            cache_ttl,
            timeout,
            recorded,
            checks,
            #[cfg(feature = "postgres")]
            refused: _refused,
            cache: Mutex::new(CheckCache::new()),
        }));

        #[cfg(feature = "postgres")]
        if serve_refusals && let Some(pool) = self.pool {
            let mut loop_opts =
                LoopOptions::every(refusals_interval).initial_delay(refusals_interval);
            if let Some(g) = gate {
                loop_opts = loop_opts.gated_by(g);
            }
            let runner = meters.clone();
            self.boot.background().spawn_loop(
                REFUSALS_LOOP_NAME,
                loop_opts,
                move |_tick: LoopTick| {
                    let runner = runner.clone();
                    let pool = pool.clone();
                    Box::pin(async move {
                        runner
                            .run_refusals_pass(&pool)
                            .await
                            .map(|_| ())
                            .map_err(|e| Box::new(e) as LoopError)
                    })
                },
            )?;
        }

        if driver == MeteringDriver::Log {
            tracing::info!(
                module = "metering",
                environment = cfg.environment(),
                "metering: the log driver logs each recorded usage after commit and allows every check; in production usage goes to the platform"
            );
        }

        Ok(meters)
    }
}

struct MetersInner {
    driver: MeteringDriver,
    meters: HashMap<String, Meter>,
    ordered_meters: Vec<Meter>,
    platform: Option<Arc<dyn MeteringPlatform>>,
    ids: Ids,
    clock: Arc<dyn Clock>,
    cache_ttl: Duration,
    timeout: Duration,
    recorded: Counter,
    checks: Counter,
    #[cfg(feature = "postgres")]
    refused: Counter,
    cache: Mutex<CheckCache>,
}

/// Built usage metering service: [`Meters::record`] and [`Meters::check`].
///
/// Cheap to clone (`Arc`-backed) and safe for concurrent use across handlers and use cases.
#[derive(Clone)]
pub struct Meters(Arc<MetersInner>);

impl fmt::Debug for Meters {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Meters")
            .field("driver", &self.0.driver)
            .field("meters", &self.0.ordered_meters.len())
            .finish_non_exhaustive()
    }
}

impl Meters {
    /// Starts building [`Meters`] from `boot` and the [`MeteringDeclared`] handle returned by
    /// [`seroni_core::AppBuilder::module`].
    #[must_use]
    pub fn builder<'a>(boot: &'a Boot, declared: &'a MeteringDeclared) -> MetersBuilder<'a> {
        MetersBuilder {
            boot,
            declared,
            platform: None,
            #[cfg(feature = "postgres")]
            pool: None,
            #[cfg(feature = "postgres")]
            locks: None,
            #[cfg(feature = "postgres")]
            lock_gate: None,
        }
    }

    /// Returns the active [`MeteringDriver`].
    #[must_use]
    pub fn driver(&self) -> MeteringDriver {
        self.0.driver
    }

    /// Returns the declared meter definitions in declaration order.
    #[must_use]
    pub fn definitions(&self) -> Vec<MeterDefinition> {
        self.0
            .ordered_meters
            .iter()
            .map(Meter::definition)
            .collect()
    }

    /// Returns the platform sync payload (category `METERS`) for the declared meters.
    #[must_use]
    pub fn meter_definitions(&self) -> MeterSyncPayload {
        meter_definitions(&self.0.ordered_meters)
    }

    fn validate_context_and_meter<'a>(
        &'a self,
        cx: &Context,
        meter: &Meter,
        quantity: i64,
    ) -> Result<&'a Meter, MeteringError> {
        if cx.client().is_platform() {
            return Err(MeteringError::PlatformClient);
        }
        let declared = self
            .0
            .meters
            .get(meter.code())
            .filter(|d| *d == meter)
            .ok_or_else(|| MeteringError::UndeclaredMeter {
                code: meter.code().to_owned(),
            })?;
        if !(MIN_QUANTITY..=MAX_QUANTITY).contains(&quantity) {
            return Err(MeteringError::InvalidQuantity {
                meter: declared.code().to_owned(),
                quantity,
                min: MIN_QUANTITY,
                max: MAX_QUANTITY,
            });
        }
        Ok(declared)
    }

    /// Returns a [`ModuleStep`] that records `quantity` on `meter` for `cx.client()`
    /// (`docs/contracts/metering.md` section 3).
    ///
    /// - Under [`MeteringDriver::Platform`]: writes one `USAGE` row to `outbox_messages` atomically
    ///   in the use case's transaction (via [`ModuleStep::item`]) and increments
    ///   `fw_usage_recorded_total{meter}` after commit (via [`ModuleStep::after_commit`]).
    /// - Under [`MeteringDriver::Log`]: logs one `INFO` line with `meter`, `quantity`, `client`,
    ///   and `id` (never `reference`) and increments `fw_usage_recorded_total{meter}` after commit
    ///   (via [`ModuleStep::after_commit`]).
    ///
    /// # Errors
    ///
    /// Returns [`MeteringError`] if `cx` is the platform client (`_platform`), `meter` was not
    /// declared, `quantity` is outside `1..=1_000_000_000_000`, `opts.reference` is blank or
    /// exceeds 200 characters, or `cx.correlation()` exceeds 100 characters.
    pub fn record(
        &self,
        cx: &Context,
        meter: &Meter,
        quantity: i64,
        opts: RecordOptions,
    ) -> Result<ModuleStep<'_>, MeteringError> {
        let declared = self.validate_context_and_meter(cx, meter, quantity)?;
        validate_reference(opts.reference_str())?;
        let corr = cx.correlation().as_str();
        if corr.len() > MAX_CORRELATION_LENGTH {
            return Err(MeteringError::InvalidCorrelationId {
                len: corr.len(),
                max: MAX_CORRELATION_LENGTH,
            });
        }

        let id = self.0.ids.generate();
        let occurred_at = self.0.clock.now();
        let client_code = cx.client().as_str().to_owned();
        let meter_code = declared.code().to_owned();
        let recorded = self.0.recorded.clone();

        match self.0.driver {
            MeteringDriver::Platform => {
                let payload = format_usage_payload(
                    &id,
                    &meter_code,
                    quantity,
                    occurred_at,
                    &client_code,
                    corr,
                    opts.reference_str(),
                )?;
                let item = OutboxItem::new(OutboxItemType::Usage, id, payload);
                let after = ModuleStep::after_commit(move || {
                    if let Ok(series) = recorded.labels(&[meter_code.as_str()]) {
                        series.inc();
                    }
                });
                Ok(ModuleStep::steps([ModuleStep::item(item), after]))
            }
            MeteringDriver::Log => Ok(ModuleStep::after_commit(move || {
                if let Ok(series) = recorded.labels(&[meter_code.as_str()]) {
                    series.inc();
                }
                tracing::info!(
                    module = "metering",
                    meter = %meter_code,
                    quantity = quantity,
                    client = %client_code,
                    id = %id,
                    "usage recorded (log driver)"
                );
            })),
        }
    }

    /// Asks whether `cx.client()` may consume `quantity` of `meter` right now
    /// (`docs/contracts/metering.md` section 5).
    ///
    /// The check is advisory, cached per `(client, meter)` for `metering.check.cache-ttl` (capped
    /// at the exceeded window's end), and bounded by `metering.check.timeout`. `when_unavailable`
    /// is required on every call with no default.
    ///
    /// Under [`MeteringDriver::Log`], every valid check returns [`CheckAnswer::Allowed`] without
    /// contacting the platform.
    ///
    /// # Errors
    ///
    /// Returns [`MeteringError`] if `cx` is the platform client (`_platform`), `meter` was not
    /// declared, or `quantity` is outside `1..=1_000_000_000_000`.
    pub async fn check(
        &self,
        cx: &Context,
        meter: &Meter,
        quantity: i64,
        when_unavailable: WhenUnavailable,
    ) -> Result<CheckAnswer, MeteringError> {
        let declared = self.validate_context_and_meter(cx, meter, quantity)?;
        let meter_code = declared.code().to_owned();

        if self.0.driver == MeteringDriver::Log {
            self.inc_check(&meter_code, OUTCOME_ALLOWED);
            return Ok(CheckAnswer::Allowed {
                limit: None,
                not_asked: false,
                cached: false,
            });
        }

        let client = cx.client().as_str().to_owned();
        let key = CacheKey {
            client: client.clone(),
            meter: meter_code.clone(),
        };
        let now = self.0.clock.now();

        let cached_answer = {
            let mut cache = self.0.cache.lock().unwrap_or_else(PoisonError::into_inner);
            cache.lookup(&key, quantity, self.0.cache_ttl, now)
        };
        if let Some(answer) = cached_answer {
            self.record_check_outcome(&meter_code, &client, &answer);
            return Ok(answer);
        }

        let Some(platform) = self.0.platform.as_ref() else {
            return Ok(self.handle_unavailable(
                &meter_code,
                &client,
                when_unavailable,
                &PlatformCheckError::Unavailable("no metering platform configured".to_owned()),
            ));
        };

        let question = CheckQuestion {
            meter: meter_code.clone(),
            quantity,
            client_code: client.clone(),
        };
        let timeout = self.0.timeout;
        let reply_res = match time::timeout(timeout, platform.check(&question, timeout)).await {
            Ok(r) => r,
            Err(_) => Err(PlatformCheckError::Unavailable(format!(
                "quota check timed out after {}ms",
                timeout.as_millis()
            ))),
        };

        let reply = match reply_res {
            Ok(r) => r,
            Err(err) => {
                return Ok(self.handle_unavailable(&meter_code, &client, when_unavailable, &err));
            }
        };

        let now = self.0.clock.now();
        {
            let mut cache = self.0.cache.lock().unwrap_or_else(PoisonError::into_inner);
            cache.store(key, quantity, reply.clone(), self.0.cache_ttl, now);
        }
        let answer = answer_of(&meter_code, &reply, now, false);
        self.record_check_outcome(&meter_code, &client, &answer);
        Ok(answer)
    }

    fn handle_unavailable(
        &self,
        meter: &str,
        client: &str,
        when: WhenUnavailable,
        err: &PlatformCheckError,
    ) -> CheckAnswer {
        self.inc_check(meter, OUTCOME_UNAVAILABLE);
        let allowed = when == WhenUnavailable::Allow;
        match err {
            PlatformCheckError::Refused { status, code } => {
                tracing::error!(
                    module = "metering",
                    meter = meter,
                    client = client,
                    allowed = allowed,
                    status = *status,
                    code = %code,
                    "usage check refused by the platform; treated as unavailable"
                );
            }
            PlatformCheckError::Unavailable(reason) => {
                tracing::warn!(
                    module = "metering",
                    meter = meter,
                    client = client,
                    allowed = allowed,
                    reason = %reason,
                    "usage check unavailable: the platform could not be asked"
                );
            }
        }
        match when {
            WhenUnavailable::Allow => CheckAnswer::Allowed {
                limit: None,
                not_asked: true,
                cached: false,
            },
            WhenUnavailable::Refuse => CheckAnswer::Unavailable {
                meter: meter.to_owned(),
            },
        }
    }

    fn record_check_outcome(&self, meter: &str, client: &str, answer: &CheckAnswer) {
        match answer {
            CheckAnswer::Allowed { cached, .. } => {
                let outcome = if *cached {
                    OUTCOME_ALLOWED_CACHED
                } else {
                    OUTCOME_ALLOWED
                };
                self.inc_check(meter, outcome);
            }
            CheckAnswer::QuotaExceeded { window, cached, .. } => {
                let outcome = if *cached {
                    OUTCOME_EXCEEDED_CACHED
                } else {
                    OUTCOME_EXCEEDED
                };
                self.inc_check(meter, outcome);
                tracing::info!(
                    module = "metering",
                    meter = meter,
                    window = %window,
                    client = client,
                    cached = *cached,
                    "usage check: quota exceeded"
                );
            }
            CheckAnswer::Unavailable { .. } => {
                self.inc_check(meter, OUTCOME_UNAVAILABLE);
            }
        }
    }

    fn inc_check(&self, meter: &str, outcome: &str) {
        if let Ok(series) = self.0.checks.labels(&[meter, outcome]) {
            series.inc();
        }
    }

    /// Runs one pass of the `metering-refusals` loop against `pool`: marks up to
    /// [`crate::REFUSALS_PER_PASS`] uncounted refused `USAGE` rows in `outbox_messages` by setting
    /// [`crate::REFUSAL_COUNTED_KEY`] in `headers`, increments
    /// `fw_usage_refused_total{meter,code}`, logs one `ERROR` line per row, and returns the number
    /// of rows counted.
    ///
    /// # Errors
    ///
    /// Returns [`MeteringError::Database`] if the PostgreSQL query fails.
    #[cfg(feature = "postgres")]
    pub async fn run_refusals_pass(&self, pool: &PgPool) -> Result<usize, MeteringError> {
        refusals::run_pass(pool, self.0.clock.now(), &self.0.meters, &self.0.refused).await
    }
}
