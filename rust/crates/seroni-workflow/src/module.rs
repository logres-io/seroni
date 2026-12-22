//! The `workflow` module: its settings, its migration set, its start-up checks and its repair
//! loop (contract sections 7 and 10).

use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use jiff::SignedDuration;
use seroni_core::background::LoopOptions;
use seroni_core::config::{Optional, Present, SettingHandle};
use seroni_core::{Boot, Declarations, Module, ModuleId, Problem, StartupError};
use seroni_db::Db;
use seroni_locks::{LeaseLength, LockGate, LockName, Locks};
use seroni_partitions::PartitionManager;

use crate::engine::{MODULE_ID, WorkflowConfig, Workflows, migration_set, tables};
use crate::push::WorkflowPushes;

/// Background loop name (health check `background:workflows-repair`).
pub const REPAIR_LOOP_NAME: &str = "workflows-repair";
/// Service lock that keeps the repair loop to one replica when locks are given.
pub const REPAIR_LOCK_NAME: LockName = LockName::of("fw-workflows-repair");

const REPAIR_LEASE: Duration = Duration::from_secs(5 * 60);
/// The longest wait before the first repair pass after start-up.
const REPAIR_FIRST_DELAY: Duration = Duration::from_secs(60);

const MINUTE: Duration = Duration::from_secs(60);
const HOUR: Duration = Duration::from_secs(3600);
const DAY: Duration = Duration::from_secs(24 * 3600);

/// The settings of the component `workflow`.
pub mod settings {
    use std::time::Duration;

    use seroni_core::config::{Key, Optional, Present, Setting};

    use super::{DAY, MINUTE};

    /// How long one delivery goes on advancing a run (`0s..=10m`, default 10s).
    pub const DELIVERY_BUDGET: Setting<Duration, Present> = Setting::new(
        Key::of("workflow.delivery-budget"),
        "How long one dispatch delivery goes on advancing a run before it hands over to a follow-up job.",
    )
    .default(Duration::from_secs(10));

    /// Longest delay of one wake-up job (`1h..=30d`, default 7d).
    pub const MAX_SLEEP_HOP: Setting<Duration, Present> = Setting::new(
        Key::of("workflow.max-sleep-hop"),
        "The longest delay of one scheduled wake-up job; a longer sleep goes in hops.",
    )
    .default(Duration::from_secs(7 * DAY.as_secs()));

    /// Largest input, data or signal payload in bytes of JSON (`1024..=1048576`, default 65536).
    pub const MAX_PAYLOAD_BYTES: Setting<u64, Present> = Setting::new(
        Key::of("workflow.max-payload-bytes"),
        "The largest input, state data or signal payload of a run, in bytes of JSON.",
    )
    .default(65_536);

    /// Shortest time between two progress pushes of a run (`0s..=1m`, default 1s).
    pub const PROGRESS_INTERVAL: Setting<Duration, Present> = Setting::new(
        Key::of("workflow.progress-interval"),
        "The shortest time between two progress pushes of one run on transitions that do not change its state.",
    )
    .default(Duration::from_secs(1));

    /// The platform's id of the dispatch pool of workflow jobs (`[0-9A-Za-z_-]{1,17}`).
    pub const DISPATCH_POOL_ID: Setting<String, Optional> = Setting::new(
        Key::of("workflow.dispatch-pool-id"),
        "The platform's id of the dispatch pool workflow jobs use.",
    );

    /// The code of the dispatch pool of workflow jobs (`[0-9A-Za-z_-]{1,100}`), instead of its id.
    pub const DISPATCH_POOL_CODE: Setting<String, Optional> = Setting::new(
        Key::of("workflow.dispatch-pool-code"),
        "The code of the dispatch pool workflow jobs use; not together with workflow.dispatch-pool-id.",
    );

    /// How often the repair loop runs (`0s` turns it off, or `30s..=24h`, default 5m).
    pub const REPAIR_INTERVAL: Setting<Duration, Present> = Setting::new(
        Key::of("workflow.repair-interval"),
        "How often the repair loop looks for runs whose wake-up job was lost (30s to 24h); 0s turns the loop off.",
    )
    .default(Duration::from_secs(5 * MINUTE.as_secs()));

    /// How late a run must be before the repair loop acts (`10s..=24h`, default 2m).
    pub const REPAIR_GRACE: Setting<Duration, Present> = Setting::new(
        Key::of("workflow.repair-grace"),
        "How late a run must be before the repair loop advances it, so that a job that is only late is not taken for a lost one.",
    )
    .default(Duration::from_secs(2 * MINUTE.as_secs()));
}

/// Declares the `workflow` module: the component `workflow`, [`migration_set`] and [`settings`].
///
/// ```ignore
/// let workflow = app.module(WorkflowModule);
/// // in the build function:
/// let workflows = workflow.builder().db(db).partitions(&partitions).with_locks(locks).build(boot)?;
/// workflows.register(spec)?;
/// ```
#[derive(Debug, Clone, Copy, Default)]
pub struct WorkflowModule;

/// What [`WorkflowModule`] declared.
#[derive(Debug, Clone)]
pub struct WorkflowDeclared {
    budget: SettingHandle<Duration, Present>,
    max_sleep_hop: SettingHandle<Duration, Present>,
    max_payload: SettingHandle<u64, Present>,
    progress_interval: SettingHandle<Duration, Present>,
    pool_id: SettingHandle<String, Optional>,
    pool_code: SettingHandle<String, Optional>,
    repair_interval: SettingHandle<Duration, Present>,
    repair_grace: SettingHandle<Duration, Present>,
}

impl Module for WorkflowModule {
    type Declared = WorkflowDeclared;

    fn id(&self) -> ModuleId {
        MODULE_ID
    }

    fn declare(self, d: &mut Declarations<'_>) -> WorkflowDeclared {
        d.claim_component(MODULE_ID.as_str());
        d.migrations(migration_set());
        WorkflowDeclared {
            budget: d.setting(settings::DELIVERY_BUDGET),
            max_sleep_hop: d.setting(settings::MAX_SLEEP_HOP),
            max_payload: d.setting(settings::MAX_PAYLOAD_BYTES),
            progress_interval: d.setting(settings::PROGRESS_INTERVAL),
            pool_id: d.setting(settings::DISPATCH_POOL_ID),
            pool_code: d.setting(settings::DISPATCH_POOL_CODE),
            repair_interval: d.setting(settings::REPAIR_INTERVAL),
            repair_grace: d.setting(settings::REPAIR_GRACE),
        }
    }
}

impl WorkflowDeclared {
    /// Starts building the engine from the module's settings.
    #[must_use]
    pub const fn builder(&self) -> WorkflowBuilder<'_> {
        WorkflowBuilder {
            declared: self,
            db: None,
            partitions: None,
            pushes: None,
            locks: None,
        }
    }
}

/// Builds [`Workflows`] from the module's settings and schedules its repair loop.
pub struct WorkflowBuilder<'a> {
    declared: &'a WorkflowDeclared,
    db: Option<Db>,
    partitions: Option<&'a PartitionManager>,
    pushes: Option<WorkflowPushes>,
    locks: Option<Locks>,
}

impl fmt::Debug for WorkflowBuilder<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WorkflowBuilder")
            .field("has_db", &self.db.is_some())
            .field("has_partitions", &self.partitions.is_some())
            .field("has_pushes", &self.pushes.is_some())
            .field("has_locks", &self.locks.is_some())
            .finish_non_exhaustive()
    }
}

impl<'a> WorkflowBuilder<'a> {
    /// The database of the `fw_workflow_*` tables and `outbox_messages` (required).
    #[must_use]
    pub fn db(mut self, db: Db) -> Self {
        self.db = Some(db);
        self
    }

    /// The partition manager [`tables`] was registered with (required).
    #[must_use]
    pub const fn partitions(mut self, partitions: &'a PartitionManager) -> Self {
        self.partitions = Some(partitions);
        self
    }

    /// Publishes the runs' progress: see [`Workflows::with_pushes`].
    #[must_use]
    pub fn with_pushes(mut self, pushes: WorkflowPushes) -> Self {
        self.pushes = Some(pushes);
        self
    }

    /// Keeps the repair loop to one replica at a time, behind [`REPAIR_LOCK_NAME`]. Without locks
    /// every replica runs it, which is safe (a run's turns are serialised) but reads more.
    #[must_use]
    pub fn with_locks(mut self, locks: Locks) -> Self {
        self.locks = Some(locks);
        self
    }

    /// Checks the settings and the tables, builds the engine and schedules the repair loop.
    ///
    /// # Errors
    ///
    /// Every start-up problem found, together.
    pub fn build(self, boot: &Boot) -> Result<Workflows, StartupError> {
        let mut problems = Vec::new();
        let mut add = |key: &str, message: String| {
            problems.push(Problem::new(Some(MODULE_ID.as_str()), Some(key), message));
        };
        let cfg = boot.config();
        let d = self.declared;

        if self.db.is_none() {
            add("workflow", "the builder needs the database".to_owned());
        }
        for table in tables(SignedDuration::ZERO) {
            if !self
                .partitions
                .is_some_and(|p| p.tables().iter().any(|t| t.table == table.table))
            {
                add(
                    "workflow",
                    format!(
                        "table {} is not registered with the partition manager: register \
                         seroni_workflow::tables(retention) and give the manager to the builder",
                        table.table
                    ),
                );
            }
        }

        let mut between = |key: &str, value: Duration, min: Duration, max: Duration, text: &str| {
            if value < min || value > max {
                add(key, format!("must be {text}"));
            }
            SignedDuration::try_from(value).unwrap_or(SignedDuration::MAX)
        };
        let delivery_budget = between(
            "workflow.delivery-budget",
            cfg.get(d.budget),
            Duration::ZERO,
            10 * MINUTE,
            "from 0s to 10m",
        );
        let max_sleep_hop = between(
            "workflow.max-sleep-hop",
            cfg.get(d.max_sleep_hop),
            HOUR,
            30 * DAY,
            "from 1h to 30d",
        );
        let progress_interval = between(
            "workflow.progress-interval",
            cfg.get(d.progress_interval),
            Duration::ZERO,
            MINUTE,
            "from 0s to 1m",
        );
        let repair_grace = between(
            "workflow.repair-grace",
            cfg.get(d.repair_grace),
            Duration::from_secs(10),
            DAY,
            "from 10s to 24h",
        );
        let repair_interval = cfg.get(d.repair_interval);
        if !repair_interval.is_zero() {
            between(
                "workflow.repair-interval",
                repair_interval,
                Duration::from_secs(30),
                DAY,
                "0s (off) or from 30s to 24h",
            );
        }
        let max_payload = cfg.get(d.max_payload);
        if !(1024..=1 << 20).contains(&max_payload) {
            add(
                "workflow.max-payload-bytes",
                "must be 1024 to 1048576".to_owned(),
            );
        }
        let pool_id = cfg.find(d.pool_id).filter(|s| !s.is_empty());
        let pool_code = cfg.find(d.pool_code).filter(|s| !s.is_empty());
        for (key, value, max) in [
            ("workflow.dispatch-pool-id", &pool_id, 17),
            ("workflow.dispatch-pool-code", &pool_code, 100),
        ] {
            if value.as_ref().is_some_and(|v| !is_pool_name(v, max)) {
                add(key, format!("must match [0-9A-Za-z_-]{{1,{max}}}"));
            }
        }
        if pool_id.is_some() && pool_code.is_some() {
            add(
                "workflow.dispatch-pool-code",
                "cannot be set together with workflow.dispatch-pool-id".to_owned(),
            );
        }

        let mut repair_loop = LoopOptions::every(repair_interval)
            .initial_delay(repair_interval.min(REPAIR_FIRST_DELAY));
        if let Some(locks) = &self.locks {
            match LeaseLength::new(REPAIR_LEASE)
                .map_err(|e| e.to_string())
                .and_then(|lease| {
                    LockGate::service(locks, &REPAIR_LOCK_NAME, lease).map_err(|e| e.to_string())
                }) {
                Ok(gate) => repair_loop = repair_loop.gated_by(Arc::new(gate)),
                Err(e) => add("workflow", format!("with_locks: {e}")),
            }
        }
        let repaired = boot
            .metrics()
            .counter(
                "fw_workflow_repaired_total",
                "Stranded workflow runs the repair loop advanced.",
                &["workflow"],
            )
            .map_err(|e| add("workflow", e.to_string()))
            .ok();

        let (Some(db), true) = (self.db, problems.is_empty()) else {
            return Err(StartupError::new(problems));
        };
        let config = WorkflowConfig {
            delivery_budget,
            max_sleep_hop,
            max_payload_bytes: usize::try_from(max_payload).unwrap_or(usize::MAX),
            dispatch_pool_id: pool_id,
            dispatch_pool_code: pool_code,
            repair_grace,
            progress_interval,
        };
        let mut workflows = Workflows::build(db, boot.clock(), config, repaired);
        if let Some(pushes) = self.pushes {
            workflows = workflows.with_pushes(pushes);
        }
        if !repair_interval.is_zero() {
            let engine = workflows.clone();
            boot.background()
                .spawn_loop(REPAIR_LOOP_NAME, repair_loop, move |_tick| {
                    let engine = engine.clone();
                    Box::pin(async move {
                        engine
                            .repair()
                            .await
                            .map(|_| ())
                            .map_err(|e| Box::new(e) as _)
                    })
                })?;
        }
        Ok(workflows)
    }
}

fn is_pool_name(value: &str, max: usize) -> bool {
    value.len() <= max
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
