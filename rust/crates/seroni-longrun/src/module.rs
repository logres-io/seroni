//! Module declaration, configuration settings, partition registration, start-up validation,
//! metrics, and runtime handle (`docs/contracts/long-running-operations.md` §§13, 15, 17).

use std::collections::HashMap;
use std::fmt;
use std::sync::{Arc, OnceLock, PoisonError, RwLock};
use std::time::Duration;

use jiff::SignedDuration;
use regex::Regex;
use serde::Serialize;
use serde::de::DeserializeOwned;
use seroni_core::background::LoopOptions;
use seroni_core::config::{Optional, Present, SettingHandle};
use seroni_core::metrics::{Counter, Timer};
use seroni_core::{
    Boot, BoxFuture, Clock, Declarations, Ids, MigrationFile, MigrationSet, Module, ModuleId,
    Permission, Problem, StartupError,
};
use seroni_db::Db;
use seroni_locks::{LeaseLength, LockGate, Locks};
use seroni_objectstore::ObjectStores;
use seroni_partitions::{Interval, ManagedTable, PartitionKey, PartitionManager};
use seroni_push::PushHub;
use seroni_usecase::{DispatchJob, OutboxDispatchResult, OutboxWorker, OutboxWriter};

use crate::kind::{
    Kind, RegisteredKind, SizeLimits, StepContext, StepError, StepOutcome, erase_kind,
};
use crate::local::{LOCAL_LOOP_NAME, LOCAL_POLL_INTERVAL, LOCAL_TARGET, LocalDriver};
use crate::push::LongRunPushes;
use crate::receiver::ENDPOINT_NAME;
use crate::record::{ID_PREFIX_STR, TABLE_NAME};
use crate::repair::{REPAIR_FIRST_DELAY, REPAIR_LEASE, REPAIR_LOCK_NAME, REPAIR_LOOP_NAME};
use crate::start::Delivery;

/// Module id claiming configuration component `"longrun"` and contributing `fw_long_runs`.
pub const MODULE_ID: ModuleId = ModuleId::of("longrun");

/// Default base path for long-run HTTP routes (`/api`).
pub const DEFAULT_BASE_PATH: &str = "/api";

/// Expiry of a signed result download URL (`with_signed_results`): 1 minute (contract §11).
pub const RESULT_LINK_EXPIRY: Duration = Duration::from_secs(60);

/// Default `longrun.delivery-budget` (10 seconds).
pub const DEFAULT_DELIVERY_BUDGET: Duration = Duration::from_secs(10);
/// Maximum `longrun.delivery-budget` (10 minutes).
pub const MAX_DELIVERY_BUDGET: Duration = Duration::from_secs(10 * 60);

/// Default `longrun.retry-backoff` (5 seconds).
pub const DEFAULT_RETRY_BACKOFF: Duration = Duration::from_secs(5);
/// Maximum `longrun.retry-backoff` (5 minutes).
pub const MAX_RETRY_BACKOFF: Duration = Duration::from_secs(5 * 60);

/// Default `longrun.progress-interval` (1 second).
pub const DEFAULT_PROGRESS_INTERVAL: Duration = Duration::from_secs(1);
/// Maximum `longrun.progress-interval` (1 minute).
pub const MAX_PROGRESS_INTERVAL: Duration = Duration::from_secs(60);

/// Default `longrun.max-checkpoint-bytes` (64 KiB).
pub const DEFAULT_MAX_CHECKPOINT_BYTES: u64 = 65_536;
/// Default `longrun.max-result-bytes` (64 KiB).
pub const DEFAULT_MAX_RESULT_BYTES: u64 = 65_536;
/// Minimum allowed byte limit for checkpoint/params/result (1 KiB).
pub const MIN_STORED_BYTES: u64 = 1_024;
/// Maximum allowed byte limit for checkpoint/params/result (1 MiB).
pub const MAX_STORED_BYTES: u64 = 1_048_576;

/// Default `longrun.repair-interval` (1 hour).
pub const DEFAULT_REPAIR_INTERVAL: Duration = Duration::from_secs(3600);
/// Default `longrun.repair-grace` (10 minutes).
pub const DEFAULT_REPAIR_GRACE: Duration = Duration::from_secs(10 * 60);
/// Minimum non-zero repair interval / grace (1 minute).
pub const MIN_REPAIR_DURATION: Duration = Duration::from_secs(60);
/// Maximum repair interval / grace (24 hours).
pub const MAX_REPAIR_DURATION: Duration = Duration::from_secs(24 * 3600);

/// Runtime errors returned by [`LongRuns`] worker, read, repair, and local delivery methods.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum LongRunError {
    /// Database query or transaction failed.
    #[error("longrun database error: {0}")]
    Database(String),
    /// Internal invariant or serialization error.
    #[error("longrun internal error: {0}")]
    Internal(String),
}

/// Declared configuration settings for component `"longrun"` (contract §13).
pub mod settings {
    use std::time::Duration;

    use seroni_core::config::{Key, Optional, Present, Setting};

    use super::{
        DEFAULT_DELIVERY_BUDGET, DEFAULT_MAX_CHECKPOINT_BYTES, DEFAULT_MAX_RESULT_BYTES,
        DEFAULT_PROGRESS_INTERVAL, DEFAULT_REPAIR_GRACE, DEFAULT_REPAIR_INTERVAL,
        DEFAULT_RETRY_BACKOFF,
    };

    /// How long a delivery keeps running steps before handing over to a follow-up job (`0s..=10m`).
    pub const DELIVERY_BUDGET: Setting<Duration, Present> = Setting::new(
        Key::of("longrun.delivery-budget"),
        "How long a delivery goes on taking steps of a run before it hands over to a follow-up dispatch job.",
    )
    .default(DEFAULT_DELIVERY_BUDGET);

    /// Base wait before retrying a failed step (`0s..=5m`, doubled per consecutive failure).
    pub const RETRY_BACKOFF: Setting<Duration, Present> = Setting::new(
        Key::of("longrun.retry-backoff"),
        "The wait before a failed step is tried again; doubled for each failure in a row, at most 5 minutes.",
    )
    .default(DEFAULT_RETRY_BACKOFF);

    /// Shortest interval between two progress pushes for one run (`0s..=1m`).
    pub const PROGRESS_INTERVAL: Setting<Duration, Present> = Setting::new(
        Key::of("longrun.progress-interval"),
        "The shortest time between two progress pushes of one run.",
    )
    .default(DEFAULT_PROGRESS_INTERVAL);

    /// Largest checkpoint and largest parameters payload in bytes of JSON (`1024..=1048576`).
    pub const MAX_CHECKPOINT_BYTES: Setting<u64, Present> = Setting::new(
        Key::of("longrun.max-checkpoint-bytes"),
        "The largest checkpoint, and the largest parameters, of a run, in bytes of JSON.",
    )
    .default(DEFAULT_MAX_CHECKPOINT_BYTES);

    /// Largest small result stored on a run record in bytes of JSON (`1024..=1048576`).
    pub const MAX_RESULT_BYTES: Setting<u64, Present> = Setting::new(
        Key::of("longrun.max-result-bytes"),
        "The largest result stored on a run's record, in bytes of JSON.",
    )
    .default(DEFAULT_MAX_RESULT_BYTES);

    /// Optional FlowCatalyst dispatch pool id (`[0-9A-Za-z_-]{1,17}`).
    pub const DISPATCH_POOL_ID: Setting<String, Optional> = Setting::new(
        Key::of("longrun.dispatch-pool-id"),
        "The platform's id of the dispatch pool the runs' jobs use.",
    );

    /// How often the repair loop looks for overdue runs (`0s` disables, or `1m..=24h`).
    pub const REPAIR_INTERVAL: Setting<Duration, Present> = Setting::new(
        Key::of("longrun.repair-interval"),
        "How often the repair loop looks for runs that nothing ended at their deadline (1m to 24h); 0s turns the loop off.",
    )
    .default(DEFAULT_REPAIR_INTERVAL);

    /// Grace period past `deadline_at` before the repair loop ends a run (`1m..=24h`).
    pub const REPAIR_GRACE: Setting<Duration, Present> = Setting::new(
        Key::of("longrun.repair-grace"),
        "How long past its deadline a run must be before the repair loop ends it, so that a deadline timer that is only late is not taken for a lost one.",
    )
    .default(DEFAULT_REPAIR_GRACE);
}

fn literal_path_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "static regex is valid")]
        Regex::new(r"^(/[A-Za-z0-9._~-]+)+$").expect("valid literal path regex")
    })
}

fn pool_id_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "static regex is valid")]
        Regex::new(r"^[0-9A-Za-z_-]{1,17}$").expect("valid dispatch pool id regex")
    })
}

/// Returns the migration set creating the range-partitioned `fw_long_runs` table (byte-for-byte
/// identical to Go `go/longrun/migrations/V0001__create_long_runs.sql`).
#[must_use]
pub fn migration_set() -> MigrationSet {
    MigrationSet::new(
        MODULE_ID,
        [MigrationFile::embedded(
            "V0001__create_long_runs.sql",
            include_bytes!("../migrations/V0001__create_long_runs.sql"),
        )],
    )
}

/// Returns the partition declaration of `fw_long_runs` for [`PartitionManager`]: partitioned on
/// `id` (`run_<TSID>`) by week, 4 weeks created ahead, with the application-chosen `retention`
/// (contract §17).
///
/// A non-positive `retention` keeps partitions forever (`retention = None`); otherwise the
/// retention duration is enforced (must be at least one week when validated by
/// `PartitionManager`). Register this table with [`PartitionManager::new`]; building [`LongRuns`]
/// refuses to start unless `fw_long_runs` is registered.
#[must_use]
pub fn table(retention: SignedDuration) -> ManagedTable {
    let base = ManagedTable::new(
        TABLE_NAME,
        Interval::Week,
        PartitionKey::by_id(ID_PREFIX_STR),
    )
    .lookahead(4);
    if retention.is_positive()
        && let Ok(dur) = Duration::try_from(retention)
    {
        return base.retention(dur);
    }
    base
}

/// Declares the `longrun` module: claims component `"longrun"`, registers [`migration_set`], and
/// declares all `longrun.*` settings.
#[derive(Debug, Clone)]
pub struct LongRunModule {
    base_path: String,
    read_all: Option<Permission>,
    cancel_all: Option<Permission>,
}

impl Default for LongRunModule {
    fn default() -> Self {
        Self::new()
    }
}

impl LongRunModule {
    /// Creates the module with default base path `/api` and no `read_all`/`cancel_all`
    /// permissions (only the starter may read/cancel).
    #[must_use]
    pub fn new() -> Self {
        Self {
            base_path: DEFAULT_BASE_PATH.to_owned(),
            read_all: None,
            cancel_all: None,
        }
    }

    /// Sets the base path for HTTP routes (literal segments, no trailing slash, default `/api`).
    #[must_use]
    pub fn base_path(mut self, path: impl Into<String>) -> Self {
        self.base_path = path.into();
        self
    }

    /// Sets the permission whose holders may read and list every run of their client.
    #[must_use]
    pub fn read_all(mut self, permission: Permission) -> Self {
        self.read_all = Some(permission);
        self
    }

    /// Sets the permission whose holders may cancel every readable run of their client.
    #[must_use]
    pub fn cancel_all(mut self, permission: Permission) -> Self {
        self.cancel_all = Some(permission);
        self
    }
}

/// Declared handles returned when [`LongRunModule`] is registered on [`seroni_core::AppBuilder`].
#[derive(Debug, Clone)]
pub struct LongRunDeclared {
    base_path: String,
    read_all: Option<Permission>,
    cancel_all: Option<Permission>,
    budget: SettingHandle<Duration, Present>,
    backoff: SettingHandle<Duration, Present>,
    push_interval: SettingHandle<Duration, Present>,
    max_checkpoint: SettingHandle<u64, Present>,
    max_result: SettingHandle<u64, Present>,
    pool: SettingHandle<String, Optional>,
    repair_interval: SettingHandle<Duration, Present>,
    repair_grace: SettingHandle<Duration, Present>,
}

impl Module for LongRunModule {
    type Declared = LongRunDeclared;

    fn id(&self) -> ModuleId {
        MODULE_ID
    }

    fn declare(self, d: &mut Declarations<'_>) -> LongRunDeclared {
        d.claim_component(MODULE_ID.as_str());
        d.migrations(migration_set());
        LongRunDeclared {
            base_path: self.base_path,
            read_all: self.read_all,
            cancel_all: self.cancel_all,
            budget: d.setting(settings::DELIVERY_BUDGET),
            backoff: d.setting(settings::RETRY_BACKOFF),
            push_interval: d.setting(settings::PROGRESS_INTERVAL),
            max_checkpoint: d.setting(settings::MAX_CHECKPOINT_BYTES),
            max_result: d.setting(settings::MAX_RESULT_BYTES),
            pool: d.setting(settings::DISPATCH_POOL_ID),
            repair_interval: d.setting(settings::REPAIR_INTERVAL),
            repair_grace: d.setting(settings::REPAIR_GRACE),
        }
    }
}

impl LongRunDeclared {
    /// Starts a [`LongRunBuilder`] from this module declaration.
    #[must_use]
    pub fn builder(&self) -> LongRunBuilder<'_> {
        LongRunBuilder::new(self)
    }
}

/// Builder for [`LongRuns`], validating all start-up constraints and reporting every problem
/// together as a [`StartupError`].
pub struct LongRunBuilder<'a> {
    declared: &'a LongRunDeclared,
    db: Option<Db>,
    partitions: Option<&'a PartitionManager>,
    pushes: Option<LongRunPushes>,
    stores: Option<ObjectStores>,
    sign_results: bool,
    locks: Option<Locks>,
    local_delivery: bool,
}

impl fmt::Debug for LongRunBuilder<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LongRunBuilder")
            .field("has_db", &self.db.is_some())
            .field("has_partitions", &self.partitions.is_some())
            .field("has_pushes", &self.pushes.is_some())
            .field("has_stores", &self.stores.is_some())
            .field("sign_results", &self.sign_results)
            .field("has_locks", &self.locks.is_some())
            .field("local_delivery", &self.local_delivery)
            .finish()
    }
}

impl<'a> LongRunBuilder<'a> {
    /// Creates a new builder from [`LongRunDeclared`].
    #[must_use]
    pub const fn new(declared: &'a LongRunDeclared) -> Self {
        Self {
            declared,
            db: None,
            partitions: None,
            pushes: None,
            stores: None,
            sign_results: false,
            locks: None,
            local_delivery: false,
        }
    }

    /// Sets the PostgreSQL database holding `fw_long_runs` and `outbox_messages`.
    #[must_use]
    pub fn db(mut self, db: Db) -> Self {
        self.db = Some(db);
        self
    }

    /// Sets the [`PartitionManager`]; [`Self::build`] refuses to start unless `fw_long_runs` is
    /// registered with it.
    #[must_use]
    pub const fn partitions(mut self, partitions: &'a PartitionManager) -> Self {
        self.partitions = Some(partitions);
        self
    }

    /// Enables `long-run.changed` push notifications using `pushes` (contract §10).
    #[must_use]
    pub fn with_pushes(mut self, pushes: LongRunPushes) -> Self {
        self.pushes = Some(pushes);
        self
    }

    /// Convenience for [`Self::with_pushes`] using an in-process [`PushHub`].
    #[must_use]
    pub fn with_push_hub(mut self, application: impl Into<String>, hub: Arc<PushHub>) -> Self {
        self.pushes = Some(LongRunPushes::hub(application, hub));
        self
    }

    /// Supplies [`ObjectStores`] so `GET {base}/long-runs/{id}/result` is served and
    /// `resultObject.href` is populated.
    #[must_use]
    pub fn with_object_stores(mut self, stores: ObjectStores) -> Self {
        self.stores = Some(stores);
        self
    }

    /// Makes `GET {base}/long-runs/{id}/result` redirect `303 See Other` to a fresh 1-minute
    /// signed read URL (contract §11). Requires [`Self::with_object_stores`].
    #[must_use]
    pub const fn with_signed_results(mut self) -> Self {
        self.sign_results = true;
        self
    }

    /// Gates the repair loop behind service lock `fw-long-runs-repair` on `locks`.
    #[must_use]
    pub fn with_locks(mut self, locks: Locks) -> Self {
        self.locks = Some(locks);
        self
    }

    /// Enables in-process local job delivery (contract §6a).
    ///
    /// Allowed ONLY when `APP_ENV` is `local` or `test`, and refused beside the platform
    /// receiver (`serve_long_runs` / `deliver_to`).
    #[must_use]
    pub const fn with_local_delivery(mut self) -> Self {
        self.local_delivery = true;
        self
    }

    /// Validates all settings, partition registration, environment restrictions, metrics, and
    /// background loops, returning [`LongRuns`].
    ///
    /// # Errors
    ///
    /// Returns [`StartupError`] listing every detected start-up problem together.
    pub fn build(self, boot: &Boot) -> Result<LongRuns, StartupError> {
        let mut problems = Vec::new();
        let mut add = |key: &str, msg: String| {
            problems.push(Problem::new(Some(MODULE_ID.as_str()), Some(key), msg));
        };

        if !literal_path_re().is_match(&self.declared.base_path) {
            add(
                "longrun",
                format!(
                    "the base path '{}' must be literal segments such as /api",
                    self.declared.base_path
                ),
            );
        }

        if self.db.is_none() {
            add(
                "longrun",
                "LongRunBuilder needs the database fw_long_runs is in".to_owned(),
            );
        }

        let registered_table = self
            .partitions
            .is_some_and(|p| p.tables().iter().any(|t| t.table == TABLE_NAME));
        if !registered_table {
            add(
                TABLE_NAME,
                format!(
                    "the table {TABLE_NAME} is not registered with the partition manager: \
                     register seroni_longrun::table(retention) with PartitionManager before building seroni-longrun"
                ),
            );
        }

        if self.sign_results && self.stores.is_none() {
            add(
                "longrun",
                "with_signed_results requires with_object_stores".to_owned(),
            );
        }

        let cfg = boot.config();
        let budget = cfg.get(self.declared.budget);
        if budget > MAX_DELIVERY_BUDGET {
            add(
                "longrun.delivery-budget",
                "must be between 0s and 10m".to_owned(),
            );
        }
        let backoff = cfg.get(self.declared.backoff);
        if backoff > MAX_RETRY_BACKOFF {
            add(
                "longrun.retry-backoff",
                "must be between 0s and 5m".to_owned(),
            );
        }
        let push_interval = cfg.get(self.declared.push_interval);
        if push_interval > MAX_PROGRESS_INTERVAL {
            add(
                "longrun.progress-interval",
                "must be between 0s and 1m".to_owned(),
            );
        }
        let max_checkpoint_u64 = cfg.get(self.declared.max_checkpoint);
        if !(MIN_STORED_BYTES..=MAX_STORED_BYTES).contains(&max_checkpoint_u64) {
            add(
                "longrun.max-checkpoint-bytes",
                format!(
                    "must be {MIN_STORED_BYTES} to {MAX_STORED_BYTES}, was {max_checkpoint_u64}"
                ),
            );
        }
        let max_result_u64 = cfg.get(self.declared.max_result);
        if !(MIN_STORED_BYTES..=MAX_STORED_BYTES).contains(&max_result_u64) {
            add(
                "longrun.max-result-bytes",
                format!("must be {MIN_STORED_BYTES} to {MAX_STORED_BYTES}, was {max_result_u64}"),
            );
        }
        let pool = cfg.find(self.declared.pool).filter(|s| !s.is_empty());
        if let Some(ref p) = pool
            && !pool_id_re().is_match(p)
        {
            add(
                "longrun.dispatch-pool-id",
                "must match [0-9A-Za-z_-]{1,17}".to_owned(),
            );
        }
        let repair_interval = cfg.get(self.declared.repair_interval);
        if !repair_interval.is_zero()
            && !(MIN_REPAIR_DURATION..=MAX_REPAIR_DURATION).contains(&repair_interval)
        {
            add(
                "longrun.repair-interval",
                "must be 0s (off) or from 1m to 24h".to_owned(),
            );
        }
        let repair_grace = cfg.get(self.declared.repair_grace);
        if !(MIN_REPAIR_DURATION..=MAX_REPAIR_DURATION).contains(&repair_grace) {
            add("longrun.repair-grace", "must be from 1m to 24h".to_owned());
        }

        let env = cfg.environment();
        if self.local_delivery && env != "local" && env != "test" {
            add(
                "longrun",
                format!(
                    "with_local_delivery delivers the runs' dispatch jobs in this process and is \
                     allowed only when APP_ENV is local or test (it is '{env}'); in every other \
                     environment the platform delivers them (serve_long_runs)"
                ),
            );
        }

        let repair_gate = if !repair_interval.is_zero() {
            if let Some(ref locks) = self.locks {
                match LeaseLength::new(REPAIR_LEASE)
                    .map_err(|e| StartupError::of(Some("longrun"), Some("locks"), e.to_string()))
                    .and_then(|lease| LockGate::service(locks, &REPAIR_LOCK_NAME, lease))
                {
                    Ok(gate) => Some(Arc::new(gate)),
                    Err(e) => {
                        add("longrun", format!("with_locks: {e}"));
                        None
                    }
                }
            } else {
                None
            }
        } else {
            None
        };

        let metrics = boot.metrics();
        let started = match metrics.counter(
            "fw_longrun_started_total",
            "Long runs a delivery has reached.",
            &["kind"],
        ) {
            Ok(c) => Some(c),
            Err(e) => {
                add("longrun", e.to_string());
                None
            }
        };
        let finished = match metrics.counter(
            "fw_longrun_finished_total",
            "Long runs that ended, by state.",
            &["kind", "state"],
        ) {
            Ok(c) => Some(c),
            Err(e) => {
                add("longrun", e.to_string());
                None
            }
        };
        let stepped = match metrics.counter(
            "fw_longrun_steps_total",
            "Steps of long runs, by outcome.",
            &["kind", "outcome"],
        ) {
            Ok(c) => Some(c),
            Err(e) => {
                add("longrun", e.to_string());
                None
            }
        };
        let step_time = match metrics.timer(
            "fw_longrun_step_duration_seconds",
            "How long a step of a long run took.",
            &["kind"],
        ) {
            Ok(t) => Some(t),
            Err(e) => {
                add("longrun", e.to_string());
                None
            }
        };
        let repaired = match metrics.counter(
            "fw_longrun_repaired_total",
            "Long runs the repair loop ended because nothing had ended them at their deadline. \
             Above zero means dispatch jobs of the runs were lost.",
            &["kind"],
        ) {
            Ok(c) => Some(c),
            Err(e) => {
                add("longrun", e.to_string());
                None
            }
        };

        if !problems.is_empty() {
            return Err(StartupError::new(problems));
        }

        let Some(db) = self.db else {
            return Err(StartupError::of(
                Some(MODULE_ID.as_str()),
                Some("longrun"),
                "missing database",
            ));
        };
        let (Some(started), Some(finished), Some(stepped), Some(step_time), Some(repaired)) =
            (started, finished, stepped, step_time, repaired)
        else {
            return Err(StartupError::of(
                Some(MODULE_ID.as_str()),
                Some("longrun"),
                "metrics registration failed",
            ));
        };

        let app_name = boot.name().as_str().to_owned();
        let clock = boot.clock();
        let ids = boot.ids().clone();
        let outbox = OutboxWriter::new(ids.clone(), Arc::clone(&clock));

        let (endpoint, local_driver) = if self.local_delivery {
            (
                EndpointState {
                    application: app_name.clone(),
                    target: Some(LOCAL_TARGET.to_owned()),
                },
                Some(LocalDriver::new(&app_name)),
            )
        } else {
            (
                EndpointState {
                    application: app_name,
                    target: None,
                },
                None,
            )
        };

        let max_checkpoint = usize::try_from(max_checkpoint_u64).unwrap_or(65_536);
        let max_result = usize::try_from(max_result_u64).unwrap_or(65_536);

        let runs = LongRuns {
            inner: Arc::new(RunsInner {
                db,
                clock,
                ids,
                outbox,
                pushes: self.pushes,
                stores: self.stores,
                sign_results: self.sign_results,
                local: self.local_delivery,
                local_driver,
                base_path: self.declared.base_path.clone(),
                read_all: self.declared.read_all.clone(),
                cancel_all: self.declared.cancel_all.clone(),
                budget,
                backoff,
                push_interval,
                limits: SizeLimits {
                    max_checkpoint,
                    max_result,
                },
                pool,
                repair_grace,
                kinds: RwLock::new(HashMap::new()),
                endpoint: RwLock::new(endpoint),
                started,
                finished,
                stepped,
                step_time,
                repaired,
            }),
        };

        if !repair_interval.is_zero() {
            let mut loop_opts = LoopOptions::every(repair_interval)
                .initial_delay(repair_interval.min(REPAIR_FIRST_DELAY));
            if let Some(gate) = repair_gate {
                loop_opts = loop_opts.gated_by(gate);
            }
            let r = runs.clone();
            boot.background()
                .spawn_loop(REPAIR_LOOP_NAME, loop_opts, move |_tick| {
                    let r = r.clone();
                    Box::pin(
                        async move { r.repair().await.map(|_| ()).map_err(|e| Box::new(e) as _) },
                    )
                })?;
        }

        if self.local_delivery {
            tracing::info!(
                environment = env,
                "long runs are delivered in this process by the local driver \
                 (with_local_delivery): one job at a time, picked up at the next poll; \
                 in production the platform delivers them"
            );
            let r = runs.clone();
            boot.background().spawn_loop(
                LOCAL_LOOP_NAME,
                LoopOptions::every(LOCAL_POLL_INTERVAL),
                move |_tick| {
                    let r = r.clone();
                    Box::pin(async move {
                        r.poll_local()
                            .await
                            .map(|_| ())
                            .map_err(|e| Box::new(e) as _)
                    })
                },
            )?;
        }

        Ok(runs)
    }
}

struct EndpointState {
    application: String,
    target: Option<String>,
}

pub(crate) struct RunsInner {
    pub(crate) db: Db,
    pub(crate) clock: Arc<dyn Clock>,
    pub(crate) ids: Ids,
    pub(crate) outbox: OutboxWriter,
    pub(crate) pushes: Option<LongRunPushes>,
    pub(crate) stores: Option<ObjectStores>,
    pub(crate) sign_results: bool,
    pub(crate) local: bool,
    pub(crate) local_driver: Option<LocalDriver>,

    pub(crate) base_path: String,
    pub(crate) read_all: Option<Permission>,
    pub(crate) cancel_all: Option<Permission>,
    pub(crate) budget: Duration,
    pub(crate) backoff: Duration,
    pub(crate) push_interval: Duration,
    pub(crate) limits: SizeLimits,
    pub(crate) pool: Option<String>,
    pub(crate) repair_grace: Duration,

    kinds: RwLock<HashMap<String, Arc<RegisteredKind>>>,
    endpoint: RwLock<EndpointState>,

    started: Counter,
    finished: Counter,
    stepped: Counter,
    step_time: Timer,
    repaired: Counter,
}

impl RunsInner {
    pub(crate) fn get_kind(&self, name: &str) -> Option<Arc<RegisteredKind>> {
        self.kinds
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .get(name)
            .cloned()
    }

    pub(crate) fn endpoint(&self) -> Option<(String, String)> {
        let guard = self.endpoint.read().unwrap_or_else(PoisonError::into_inner);
        guard
            .target
            .as_ref()
            .map(|t| (guard.application.clone(), t.clone()))
    }

    pub(crate) fn application_code(&self) -> String {
        self.endpoint
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .application
            .clone()
    }

    pub(crate) fn inc_started(&self, kind: &str) {
        if let Ok(s) = self.started.labels(&[kind]) {
            s.inc();
        }
    }

    pub(crate) fn inc_finished(&self, kind: &str, state: &str) {
        if let Ok(s) = self.finished.labels(&[kind, state]) {
            s.inc();
        }
    }

    pub(crate) fn inc_stepped(&self, kind: &str, outcome: &str) {
        if let Ok(s) = self.stepped.labels(&[kind, outcome]) {
            s.inc();
        }
    }

    pub(crate) fn record_step_duration(&self, kind: &str, dur: Duration) {
        if let Ok(s) = self.step_time.labels(&[kind]) {
            s.record(dur);
        }
    }

    pub(crate) fn inc_repaired(&self, kind: &str) {
        if let Ok(s) = self.repaired.labels(&[kind]) {
            s.inc();
        }
    }
}

/// Built runtime handle for long-running operations. Cheaply cloneable (`Arc`).
#[derive(Clone)]
pub struct LongRuns {
    pub(crate) inner: Arc<RunsInner>,
}

impl fmt::Debug for LongRuns {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LongRuns")
            .field("base_path", &self.inner.base_path)
            .field("local", &self.inner.local)
            .field("sign_results", &self.inner.sign_results)
            .finish_non_exhaustive()
    }
}

impl LongRuns {
    /// Registers the step function for `kind` during start-up.
    ///
    /// Validates `kind`'s name and limits and rejects duplicate registration of the same kind
    /// name.
    ///
    /// # Errors
    ///
    /// Returns [`StartupError`] on invalid kind name/limits or duplicate registration.
    pub fn handle<P, C, R, F>(&self, kind: Kind<P, C, R>, step: F) -> Result<(), StartupError>
    where
        P: DeserializeOwned + Serialize + Send + Sync + 'static,
        C: Default + DeserializeOwned + Serialize + Send + Sync + 'static,
        R: Serialize + Send + Sync + 'static,
        F: for<'tx> Fn(
                StepContext<'tx, P, C>,
            ) -> BoxFuture<'tx, Result<StepOutcome<C, R>, StepError>>
            + Send
            + Sync
            + 'static,
    {
        let key = format!("kind {}", kind.name());
        let ps = kind.spec.problems();
        if !ps.is_empty() {
            return Err(StartupError::new(
                ps.into_iter()
                    .map(|m| Problem::new(Some(MODULE_ID.as_str()), Some(key.as_str()), m))
                    .collect(),
            ));
        }

        let name = kind.name().to_owned();
        let erased = Arc::new(erase_kind(kind, step, self.inner.limits));
        let mut kinds = self
            .inner
            .kinds
            .write()
            .unwrap_or_else(PoisonError::into_inner);
        if kinds.contains_key(&name) {
            return Err(StartupError::new(vec![Problem::new(
                Some(MODULE_ID.as_str()),
                Some(key.as_str()),
                format!("the kind '{name}' is handled twice"),
            )]));
        }
        kinds.insert(name, erased);
        Ok(())
    }

    /// Configures the platform application code and named dispatch endpoint URL where the
    /// platform delivers this module's jobs (called by `seroni_logres::serve_long_runs` or the
    /// standalone outbox worker).
    ///
    /// Refused if the module was built with `with_local_delivery()`.
    ///
    /// # Errors
    ///
    /// Returns [`StartupError`] when local delivery is enabled or `application`/`target_url`
    /// fails dispatch-job validation.
    pub fn deliver_to(&self, application: &str, target_url: &str) -> Result<(), StartupError> {
        if self.inner.local {
            return Err(StartupError::new(vec![Problem::new(
                Some(MODULE_ID.as_str()),
                Some("deliver_to"),
                "the module was built with with_local_delivery and delivers the runs' dispatch \
                 jobs in this process; the platform cannot deliver them too",
            )]));
        }
        DispatchJob::builder(&format!("{application}:long-run:check"), target_url)
            .build()
            .map_err(|e| {
                StartupError::new(vec![Problem::new(
                    Some(MODULE_ID.as_str()),
                    Some("deliver_to"),
                    format!("longrun: {e}"),
                )])
            })?;
        let mut ep = self
            .inner
            .endpoint
            .write()
            .unwrap_or_else(PoisonError::into_inner);
        ep.application = application.to_owned();
        ep.target = Some(target_url.to_owned());
        Ok(())
    }

    /// Reports whether this module delivers its own dispatch jobs locally (`with_local_delivery`).
    #[must_use]
    pub fn delivers_locally(&self) -> bool {
        self.inner.local
    }

    /// Wires standalone PostgreSQL outbox delivery onto `worker` (`docs/contracts/standalone.md`
    /// §2.4) so long-running operations run in production without the FlowCatalyst platform.
    ///
    /// # Errors
    ///
    /// Returns [`StartupError`] when local delivery is enabled, `application` is invalid, or
    /// `worker` already has a handler registered for the `long-runs` endpoint.
    pub fn serve_with_outbox(
        &self,
        worker: &OutboxWorker,
        application: &str,
    ) -> Result<(), StartupError> {
        if self.inner.local {
            return Err(StartupError::new(vec![Problem::new(
                Some(MODULE_ID.as_str()),
                Some("serve_with_outbox"),
                "the long-run module was built with with_local_delivery; it cannot be used \
                 together with OutboxWorker",
            )]));
        }
        let target = worker.dispatch_target(ENDPOINT_NAME);
        self.deliver_to(application, &target)?;
        let runs = self.clone();
        worker
            .on_dispatch(
                ENDPOINT_NAME,
                Arc::new(move |cx, delivery| {
                    let runs = runs.clone();
                    Box::pin(async move {
                        let parsed: Delivery = serde_json::from_str(&delivery.payload)
                            .map_err(|e| format!("invalid long-run delivery payload: {e}"))?;
                        let disposition =
                            runs.deliver(&cx, parsed).await.map_err(|e| e.to_string())?;
                        Ok(match disposition.retry_in {
                            Some(delay) => OutboxDispatchResult::Defer {
                                delay,
                                reason: "long-run deferred".to_owned(),
                            },
                            None => OutboxDispatchResult::Ack,
                        })
                    })
                }),
            )
            .map_err(|msg| {
                StartupError::new(vec![Problem::new(
                    Some(MODULE_ID.as_str()),
                    Some("serve_with_outbox"),
                    msg,
                )])
            })?;
        Ok(())
    }

    /// Returns the base path of the HTTP routes (e.g. `"/api"`).
    #[must_use]
    pub fn base_path(&self) -> &str {
        &self.inner.base_path
    }

    /// Returns the read-route path for run `id`: `{base}/long-runs/{id}`.
    #[must_use]
    pub fn path(&self, id: &str) -> String {
        format!("{}/long-runs/{id}", self.inner.base_path)
    }

    /// Returns the configured [`ObjectStores`], if any (used by `seroni-client-lifecycle` purge).
    #[must_use]
    pub fn object_stores(&self) -> Option<&ObjectStores> {
        self.inner.stores.as_ref()
    }
}
