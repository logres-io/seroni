//! Module declaration, configuration settings, startup validation, metrics, health checks,
//! background loops, and [`ClientRegistry`] runtime handle
//! (`docs/contracts/tenant-lifecycle.md` §§4, 6, 11, 12, 13).

use std::collections::HashMap;
use std::fmt;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, PoisonError, RwLock};
use std::time::Duration;

use jiff::Timestamp;
use regex::Regex;
use serde::Serialize;
use serde::de::DeserializeOwned;
use seroni_core::background::LoopOptions;
use seroni_core::config::{Present, SettingHandle};
use seroni_core::health::{CheckResult, Criticality};
use seroni_core::metrics::{Counter, Gauge};
use seroni_core::{
    Boot, BoxFuture, ClientId, Clock, Declarations, Ids, MigrationFile, MigrationSet, Module,
    ModuleId, Permission, Problem, StartupError,
};
use seroni_db::{Db, PgTimestamptz};
use seroni_locks::{LeaseLength, LockGate, LockName, Locks};
use seroni_longrun::LongRuns;
use seroni_objectstore::{ObjectStores, check_prefix as check_store_prefix};
use seroni_protect::Protector;
use seroni_usecase::{DispatchJob, OutboxWriter, UseCaseError};

use crate::hooks::{
    ExportStep, HookError, HookOutcome, HookPoint, HookStep, RegisteredHook, erase_export_hook,
    erase_step_hook, hook_name_re, hook_problem,
};
use crate::runs::{export_kind, transition_kind};
use crate::source::PlatformSource;
use crate::state::Client;
use crate::store::count_rows;

/// Module id claiming configuration component `"client-lifecycle"` and contributing `fw_clients`
/// and `fw_client_purges`.
pub const MODULE_ID: ModuleId = ModuleId::of("client-lifecycle");

/// Default base path for client export HTTP routes (`/api`).
pub const DEFAULT_BASE_PATH: &str = "/api";

/// Name of the hourly reconciliation background loop.
pub const RECONCILE_LOOP_NAME: &str = "client-lifecycle-reconcile";
/// Name of the startup fill retry background loop.
pub const FILL_LOOP_NAME: &str = "client-lifecycle-fill";
/// Name of the service lock gating the reconcile loop.
pub const RECONCILE_LOCK_NAME: &str = "client-lifecycle-reconcile";

/// Default `client-lifecycle.reconcile-interval` (1 hour).
pub const DEFAULT_RECONCILE_INTERVAL: Duration = Duration::from_secs(3600);
/// Default `client-lifecycle.cache-ttl` (15 seconds).
pub const DEFAULT_CACHE_TTL: Duration = Duration::from_secs(15);
/// Default `client-lifecycle.unknown-recheck` (1 minute).
pub const DEFAULT_UNKNOWN_RECHECK: Duration = Duration::from_secs(60);
/// Default `client-lifecycle.suspended-defer` (15 minutes).
pub const DEFAULT_SUSPENDED_DEFER: Duration = Duration::from_secs(15 * 60);
/// Default `client-lifecycle.transition-attempts` (5).
pub const DEFAULT_TRANSITION_ATTEMPTS: i32 = 5;
/// Default `client-lifecycle.purge-lead` (72 hours).
pub const DEFAULT_PURGE_LEAD: Duration = Duration::from_secs(72 * 3600);
/// Default `client-lifecycle.min-wait` (30 days / 720 hours; owner ruling 2026-12-03).
pub const DEFAULT_MIN_WAIT: Duration = Duration::from_secs(30 * 24 * 3600);
/// Default `client-lifecycle.backup-retention` (30 days / 720 hours).
pub const DEFAULT_BACKUP_RETENTION: Duration = Duration::from_secs(30 * 24 * 3600);
/// Default `client-lifecycle.export-link-expiry` (5 minutes).
pub const DEFAULT_EXPORT_LINK_EXPIRY: Duration = Duration::from_secs(5 * 60);

const FILL_INTERVAL: Duration = Duration::from_secs(15);
pub(crate) const MAX_CACHE_ENTRIES: usize = 10_000;

/// Runtime errors returned by [`ClientRegistry`] operations.
#[derive(Debug, thiserror::Error)]
pub enum LifecycleError {
    /// Database error.
    #[error("clientlifecycle database error: {0}")]
    Database(String),
    /// Platform API error.
    #[error("clientlifecycle platform error: {0}")]
    Platform(String),
    /// Use-case rejection or conflict.
    #[error(transparent)]
    UseCase(#[from] UseCaseError),
    /// Call requires a platform source, but the registry runs in static-clients mode.
    #[error("clientlifecycle: no platform to ask: the clients are named in code")]
    NoSource,
    /// Internal invariant or serialization error.
    #[error("clientlifecycle internal error: {0}")]
    Internal(String),
}

/// Declared configuration settings for component `"client-lifecycle"` (contract §11).
pub mod settings {
    use std::time::Duration;

    use seroni_core::config::{Key, Present, Setting};

    use super::{
        DEFAULT_BACKUP_RETENTION, DEFAULT_CACHE_TTL, DEFAULT_EXPORT_LINK_EXPIRY, DEFAULT_MIN_WAIT,
        DEFAULT_PURGE_LEAD, DEFAULT_RECONCILE_INTERVAL, DEFAULT_SUSPENDED_DEFER,
        DEFAULT_TRANSITION_ATTEMPTS, DEFAULT_UNKNOWN_RECHECK,
    };

    /// How often the reconcile compares the registry with the platform's listing (`1m..=24h`).
    pub const RECONCILE_INTERVAL: Setting<Duration, Present> = Setting::new(
        Key::of("client-lifecycle.reconcile-interval"),
        "How often the reconcile compares the registry with the platform's listing and repairs what a lost message left (1m to 24h).",
    )
    .default(DEFAULT_RECONCILE_INTERVAL);

    /// How long a replica may use a client's cached state (`1s..=5m`).
    pub const CACHE_TTL: Setting<Duration, Present> = Setting::new(
        Key::of("client-lifecycle.cache-ttl"),
        "How long a replica may use a client's state without reading the table (1s to 5m).",
    )
    .default(DEFAULT_CACHE_TTL);

    /// Shortest interval between two platform queries for one unknown client (`10s..=1h`).
    pub const UNKNOWN_RECHECK: Setting<Duration, Present> = Setting::new(
        Key::of("client-lifecycle.unknown-recheck"),
        "The shortest time between two questions to the platform about one client that has no row (10s to 1h).",
    )
    .default(DEFAULT_UNKNOWN_RECHECK);

    /// Delay answered to a dispatch delivery for a held client (`1m..=24h`).
    pub const SUSPENDED_DEFER: Setting<Duration, Present> = Setting::new(
        Key::of("client-lifecycle.suspended-defer"),
        "The delay answered to a delivery for a client that is held (1m to 24h).",
    )
    .default(DEFAULT_SUSPENDED_DEFER);

    /// How many times reconcile automatically restarts a failed transition before waiting for an
    /// operator (`1..=100`).
    pub const TRANSITION_ATTEMPTS: Setting<i32, Present> = Setting::new(
        Key::of("client-lifecycle.transition-attempts"),
        "How often the reconcile starts a failed transition again before it waits for an operator (1 to 100).",
    )
    .default(DEFAULT_TRANSITION_ATTEMPTS);

    /// How long before `offboard_date` the purge begins (`1h..=30d`).
    pub const PURGE_LEAD: Setting<Duration, Present> = Setting::new(
        Key::of("client-lifecycle.purge-lead"),
        "How long before the platform's date the purge starts (1h to 30 days).",
    )
    .default(DEFAULT_PURGE_LEAD);

    /// Shortest time between announcement and purge without operator confirmation (`0s..=90d`;
    /// `0s` allowed only when `APP_ENV` is `local` or `test`).
    pub const MIN_WAIT: Setting<Duration, Present> = Setting::new(
        Key::of("client-lifecycle.min-wait"),
        "The shortest time between an announcement and a purge without an operator's confirmation (0 to 90 days; 0 only when APP_ENV is local or test).",
    )
    .default(DEFAULT_MIN_WAIT);

    /// Retention of the application's database backups, used to compute `no_copy_after` (`0s..=30d`).
    pub const BACKUP_RETENTION: Setting<Duration, Present> = Setting::new(
        Key::of("client-lifecycle.backup-retention"),
        "The retention of the application's own database backups, used for the proof's date (0 to 720h).",
    )
    .default(DEFAULT_BACKUP_RETENTION);

    /// Lifetime of signed export file download URLs (`1s..=1h`).
    pub const EXPORT_LINK_EXPIRY: Setting<Duration, Present> = Setting::new(
        Key::of("client-lifecycle.export-link-expiry"),
        "How long a signed URL of an export file is valid (1s to 1h).",
    )
    .default(DEFAULT_EXPORT_LINK_EXPIRY);
}

fn literal_path_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "static regex is valid")]
        Regex::new(r"^(/[A-Za-z0-9._~-]+)+$").expect("valid literal path regex")
    })
}

fn app_code_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "static regex is valid")]
        Regex::new(r"^[a-z][a-z0-9-]*$").expect("valid application code regex")
    })
}

/// Returns the migration set creating `fw_clients` and `fw_client_purges` (byte-for-byte
/// identical to Go `go/clientlifecycle/migrations/V0001__create_client_lifecycle.sql`).
#[must_use]
pub fn migration_set() -> MigrationSet {
    MigrationSet::new(
        MODULE_ID,
        [MigrationFile::embedded(
            "V0001__create_client_lifecycle.sql",
            include_bytes!("../migrations/V0001__create_client_lifecycle.sql"),
        )],
    )
}

/// Validates a purge object-store prefix for `client` (contract §9.4 step 7):
/// must be a valid non-empty object-store prefix, must end with `'/'`, and must contain
/// `client` as a whole path segment (`(^|/)<client>/`).
///
/// Returns `None` when valid, or `Some(reason)` describing the violation.
#[must_use]
pub fn check_prefix(prefix: &str, client: &ClientId) -> Option<String> {
    if prefix.is_empty() || check_store_prefix(prefix).is_err() {
        return Some(format!(
            "the prefix '{prefix}' is not a valid prefix of keys"
        ));
    }
    if !prefix.ends_with('/') {
        return Some(format!(
            "the prefix '{prefix}' must end with '/' (clients/c1 is also a prefix of clients/c10/...)"
        ));
    }
    let code = client.as_str();
    let has_whole_segment = prefix.split('/').any(|seg| seg == code);
    if !has_whole_segment {
        return Some(format!(
            "the prefix '{prefix}' must contain the client's code as a whole segment (/{code}/)"
        ));
    }
    None
}

/// Declares the `client-lifecycle` module: claims component `"client-lifecycle"`, registers
/// [`migration_set`], and declares all 9 `client-lifecycle.*` settings.
#[derive(Debug, Clone)]
pub struct ClientLifecycleModule {
    base_path: String,
    export_permission: Option<Permission>,
}

impl Default for ClientLifecycleModule {
    fn default() -> Self {
        Self::new()
    }
}

impl ClientLifecycleModule {
    /// Creates the module with default base path `/api` and no client export permission (only
    /// operators may export).
    #[must_use]
    pub fn new() -> Self {
        Self {
            base_path: DEFAULT_BASE_PATH.to_owned(),
            export_permission: None,
        }
    }

    /// Sets the base path for client export routes (literal segments, no trailing slash).
    #[must_use]
    pub fn base_path(mut self, path: impl Into<String>) -> Self {
        self.base_path = path.into();
        self
    }

    /// Sets the permission whose holders may start and fetch exports for their own client.
    #[must_use]
    pub fn export_permission(mut self, permission: Permission) -> Self {
        self.export_permission = Some(permission);
        self
    }
}

/// Declared handles returned when [`ClientLifecycleModule`] is registered on [`seroni_core::AppBuilder`].
#[derive(Debug, Clone)]
pub struct ClientLifecycleDeclared {
    base_path: String,
    export_permission: Option<Permission>,
    reconcile_interval: SettingHandle<Duration, Present>,
    cache_ttl: SettingHandle<Duration, Present>,
    unknown_recheck: SettingHandle<Duration, Present>,
    suspended_defer: SettingHandle<Duration, Present>,
    transition_attempts: SettingHandle<i32, Present>,
    purge_lead: SettingHandle<Duration, Present>,
    min_wait: SettingHandle<Duration, Present>,
    backup_retention: SettingHandle<Duration, Present>,
    export_link_expiry: SettingHandle<Duration, Present>,
}

impl Module for ClientLifecycleModule {
    type Declared = ClientLifecycleDeclared;

    fn id(&self) -> ModuleId {
        MODULE_ID
    }

    fn declare(self, d: &mut Declarations<'_>) -> ClientLifecycleDeclared {
        d.claim_component(MODULE_ID.as_str());
        d.migrations(migration_set());
        ClientLifecycleDeclared {
            base_path: self.base_path,
            export_permission: self.export_permission,
            reconcile_interval: d.setting(settings::RECONCILE_INTERVAL),
            cache_ttl: d.setting(settings::CACHE_TTL),
            unknown_recheck: d.setting(settings::UNKNOWN_RECHECK),
            suspended_defer: d.setting(settings::SUSPENDED_DEFER),
            transition_attempts: d.setting(settings::TRANSITION_ATTEMPTS),
            purge_lead: d.setting(settings::PURGE_LEAD),
            min_wait: d.setting(settings::MIN_WAIT),
            backup_retention: d.setting(settings::BACKUP_RETENTION),
            export_link_expiry: d.setting(settings::EXPORT_LINK_EXPIRY),
        }
    }
}

impl ClientLifecycleDeclared {
    /// Starts a [`ClientRegistryBuilder`] from this module declaration.
    #[must_use]
    pub fn builder(&self) -> ClientRegistryBuilder<'_> {
        ClientRegistryBuilder::new(self)
    }
}

#[derive(Clone)]
pub(crate) struct PurgePrefix {
    pub(crate) store: String,
    pub(crate) of: Arc<dyn Fn(&ClientId) -> String + Send + Sync>,
}

/// Builder for [`ClientRegistry`], validating all start-up constraints and reporting every
/// problem together as a [`StartupError`].
pub struct ClientRegistryBuilder<'a> {
    declared: &'a ClientLifecycleDeclared,
    db: Option<Db>,
    runs: Option<LongRuns>,
    stores: Option<ObjectStores>,
    export_store: Option<String>,
    prefixes: Vec<PurgePrefix>,
    protector: Option<Protector>,
    locks: Option<Locks>,
    adopt: bool,
    static_clients: Vec<ClientId>,
    is_static: bool,
    platform_enabled: Option<bool>,
}

impl fmt::Debug for ClientRegistryBuilder<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ClientRegistryBuilder")
            .field("has_db", &self.db.is_some())
            .field("has_runs", &self.runs.is_some())
            .field("has_stores", &self.stores.is_some())
            .field("export_store", &self.export_store)
            .field("prefixes", &self.prefixes.len())
            .field("has_protector", &self.protector.is_some())
            .field("has_locks", &self.locks.is_some())
            .field("adopt", &self.adopt)
            .field("is_static", &self.is_static)
            .finish()
    }
}

impl<'a> ClientRegistryBuilder<'a> {
    /// Creates a new builder from [`ClientLifecycleDeclared`].
    #[must_use]
    pub const fn new(declared: &'a ClientLifecycleDeclared) -> Self {
        Self {
            declared,
            db: None,
            runs: None,
            stores: None,
            export_store: None,
            prefixes: Vec::new(),
            protector: None,
            locks: None,
            adopt: false,
            static_clients: Vec::new(),
            is_static: false,
            platform_enabled: None,
        }
    }

    /// Sets the PostgreSQL database holding `fw_clients` and `fw_client_purges`.
    #[must_use]
    pub fn db(mut self, db: Db) -> Self {
        self.db = Some(db);
        self
    }

    /// Sets the [`LongRuns`] module used for transition and export runs.
    #[must_use]
    pub fn long_runs(mut self, runs: LongRuns) -> Self {
        self.runs = Some(runs);
        self
    }

    /// Sets the object stores and designates `store_name` as the export store (required when any
    /// `on_export` hook is registered).
    #[must_use]
    pub fn export_store(mut self, stores: ObjectStores, store_name: impl Into<String>) -> Self {
        self.stores = Some(stores);
        self.export_store = Some(store_name.into());
        self
    }

    /// Supplies [`ObjectStores`] without designating an export store (for `purge_prefix` and
    /// long-run result cleanup).
    #[must_use]
    pub fn object_stores(mut self, stores: ObjectStores) -> Self {
        self.stores = Some(stores);
        self
    }

    /// Registers an object-store key prefix to delete during client purge (contract §9.4 step 7).
    ///
    /// Start-up refuses any prefix that does not contain the client id as a whole segment, does
    /// not end with `'/'`, or whose store cannot list.
    #[must_use]
    pub fn purge_prefix<F>(mut self, store: impl Into<String>, prefix: F) -> Self
    where
        F: Fn(&ClientId) -> String + Send + Sync + 'static,
    {
        self.prefixes.push(PurgePrefix {
            store: store.into(),
            of: Arc::new(prefix),
        });
        self
    }

    /// Supplies [`Protector`] so client purge destroys the client's data key before deleting rows
    /// (contract §9.4 step 4).
    #[must_use]
    pub fn with_protector(mut self, protector: Protector) -> Self {
        self.protector = Some(protector);
        self
    }

    /// Gates the hourly reconcile loop behind service lock `client-lifecycle-reconcile`.
    #[must_use]
    pub fn with_locks(mut self, locks: Locks) -> Self {
        self.locks = Some(locks);
        self
    }

    /// Writes clients found by the first listing `ACTIVE` immediately while onboarding hooks run
    /// behind them (for adopting an application with pre-existing clients; contract §7).
    #[must_use]
    pub const fn adopt_existing(mut self) -> Self {
        self.adopt = true;
        self
    }

    /// Configures static clients in code for a service running without the FlowCatalyst platform
    /// (`logres.enabled=false`; contract §4.5).
    ///
    /// Start-up refuses `static_clients` alongside an enabled FlowCatalyst platform.
    #[must_use]
    pub fn static_clients(mut self, clients: impl IntoIterator<Item = ClientId>) -> Self {
        self.static_clients = clients.into_iter().collect();
        self.is_static = true;
        self
    }

    /// Explicitly informs the builder whether FlowCatalyst platform integration is enabled (in
    /// addition to inspecting `logres.enabled` in `boot.config().statuses()`).
    #[must_use]
    pub const fn platform_enabled(mut self, enabled: bool) -> Self {
        self.platform_enabled = Some(enabled);
        self
    }

    /// Validates all settings, object stores, purge prefixes, static-client rules, metrics,
    /// health checks, and background loops, returning [`ClientRegistry`].
    ///
    /// # Errors
    ///
    /// Returns [`StartupError`] listing every detected start-up problem together.
    #[allow(clippy::too_many_lines)]
    pub async fn build(self, boot: &mut Boot) -> Result<ClientRegistry, StartupError> {
        let mut problems = Vec::new();
        let mut add = |key: &str, msg: String| {
            problems.push(Problem::new(Some(MODULE_ID.as_str()), Some(key), msg));
        };

        if !literal_path_re().is_match(&self.declared.base_path) {
            add(
                MODULE_ID.as_str(),
                format!(
                    "the base path '{}' must be literal segments such as /api",
                    self.declared.base_path
                ),
            );
        }
        if self.db.is_none() {
            add(
                MODULE_ID.as_str(),
                "ClientRegistryBuilder needs the database fw_clients is in".to_owned(),
            );
        }
        if self.runs.is_none() {
            add(
                MODULE_ID.as_str(),
                "the module is built without the long-run module: build seroni-longrun first"
                    .to_owned(),
            );
        }

        let cfg = boot.config();
        let reconcile_interval = cfg.get(self.declared.reconcile_interval);
        if !(Duration::from_secs(60)..=Duration::from_secs(24 * 3600)).contains(&reconcile_interval)
        {
            add(
                "client-lifecycle.reconcile-interval",
                "must be from 1m to 24h".to_owned(),
            );
        }
        let cache_ttl = cfg.get(self.declared.cache_ttl);
        if !(Duration::from_secs(1)..=Duration::from_secs(5 * 60)).contains(&cache_ttl) {
            add(
                "client-lifecycle.cache-ttl",
                "must be from 1s to 5m".to_owned(),
            );
        }
        let unknown_recheck = cfg.get(self.declared.unknown_recheck);
        if !(Duration::from_secs(10)..=Duration::from_secs(3600)).contains(&unknown_recheck) {
            add(
                "client-lifecycle.unknown-recheck",
                "must be from 10s to 1h".to_owned(),
            );
        }
        let suspended_defer = cfg.get(self.declared.suspended_defer);
        if !(Duration::from_secs(60)..=Duration::from_secs(24 * 3600)).contains(&suspended_defer) {
            add(
                "client-lifecycle.suspended-defer",
                "must be from 1m to 24h".to_owned(),
            );
        }
        let transition_attempts = cfg.get(self.declared.transition_attempts);
        if !(1..=100).contains(&transition_attempts) {
            add(
                "client-lifecycle.transition-attempts",
                format!("must be 1 to 100, was {transition_attempts}"),
            );
        }
        let purge_lead = cfg.get(self.declared.purge_lead);
        if !(Duration::from_secs(3600)..=Duration::from_secs(30 * 24 * 3600)).contains(&purge_lead)
        {
            add(
                "client-lifecycle.purge-lead",
                "must be from 1h to 30 days".to_owned(),
            );
        }
        let min_wait = cfg.get(self.declared.min_wait);
        let env = cfg.environment();
        if min_wait > Duration::from_secs(90 * 24 * 3600) {
            add(
                "client-lifecycle.min-wait",
                "must be 0 to 90 days".to_owned(),
            );
        }
        if min_wait.is_zero() && env != "local" && env != "test" {
            add(
                "client-lifecycle.min-wait",
                format!(
                    "may be 0s only when APP_ENV is local or test (it is '{env}'): one mistaken \
                     or stolen account on the platform must not be able to erase a client within \
                     the hour"
                ),
            );
        }
        let backup_retention = cfg.get(self.declared.backup_retention);
        if backup_retention > Duration::from_secs(30 * 24 * 3600) {
            add(
                "client-lifecycle.backup-retention",
                "must be 0 to 720h (30 days)".to_owned(),
            );
        }
        let link_expiry = cfg.get(self.declared.export_link_expiry);
        if !(Duration::from_secs(1)..=Duration::from_secs(3600)).contains(&link_expiry) {
            add(
                "client-lifecycle.export-link-expiry",
                "must be from 1s to 1h".to_owned(),
            );
        }

        let fc_enabled_from_cfg = cfg.statuses().iter().any(|s| {
            (s.key == "logres.enabled" || s.key == "flowcatalyst.enabled")
                && s.value.as_deref() == Some("true")
        });
        let fc_enabled = self.platform_enabled.unwrap_or(fc_enabled_from_cfg);
        if !self.is_static
            && self.protector.is_none()
            && boot.module_declared(seroni_protect::MODULE_ID)
        {
            add(
                "protector",
                "the application declares protected fields and the client lifecycle was built without \
                 the protector (with_protector): a purge would report the client erased and leave its \
                 data key (contract section 9.4, step 4)"
                    .to_owned(),
            );
        }
        if self.is_static && fc_enabled {
            add(
                "static_clients",
                "static_clients cannot be used while FlowCatalyst platform integration is enabled: \
                 there would be two sources of clients"
                    .to_owned(),
            );
        }

        if let Some(ref store_name) = self.export_store {
            match self.stores.as_ref() {
                None => add(
                    MODULE_ID.as_str(),
                    "export_store was given no object stores".to_owned(),
                ),
                Some(stores) if stores.get(store_name).is_none() => add(
                    MODULE_ID.as_str(),
                    format!("the export store '{store_name}' is not configured in ObjectStores"),
                ),
                Some(_) => {}
            }
        }

        #[expect(clippy::expect_used, reason = "probe client ids are valid constants")]
        let probe_c1 = ClientId::new("c1").expect("valid probe client id");
        #[expect(clippy::expect_used, reason = "probe client ids are valid constants")]
        let probe_c2 = ClientId::new("c2").expect("valid probe client id");
        for p in &self.prefixes {
            let key = format!("purge_prefix {}", p.store);
            let Some(ref stores) = self.stores else {
                add(
                    &key,
                    "a purge prefix needs the object stores (object_stores or export_store)"
                        .to_owned(),
                );
                continue;
            };
            let Some(store) = stores.get(&p.store) else {
                add(
                    &key,
                    format!("object store '{}' is not configured", p.store),
                );
                continue;
            };
            if store.as_lister().is_none() {
                add(
                    &key,
                    "the store cannot list its keys, so the purge cannot find what to delete"
                        .to_owned(),
                );
            }
            if let Some(msg) = check_prefix(&(p.of)(&probe_c1), &probe_c1) {
                add(&key, msg);
            } else if let Some(msg) = check_prefix(&(p.of)(&probe_c2), &probe_c2) {
                add(&key, msg);
            }
        }

        let reconcile_gate = if !self.is_static {
            if let Some(ref locks) = self.locks {
                let lease_dur = reconcile_interval
                    .saturating_mul(2)
                    .min(Duration::from_secs(24 * 3600));
                match LeaseLength::new(lease_dur)
                    .map_err(|e| {
                        StartupError::of(Some(MODULE_ID.as_str()), Some("locks"), e.to_string())
                    })
                    .and_then(|lease| {
                        let name = LockName::parse(RECONCILE_LOCK_NAME).map_err(|e| {
                            StartupError::of(Some(MODULE_ID.as_str()), Some("locks"), e.to_string())
                        })?;
                        LockGate::service(locks, &name, lease)
                    }) {
                    Ok(gate) => Some(Arc::new(gate)),
                    Err(e) => {
                        add(MODULE_ID.as_str(), format!("with_locks: {e}"));
                        None
                    }
                }
            } else {
                None
            }
        } else {
            None
        };

        let last_listed = Arc::new(AtomicI64::new(0));
        let metrics = boot.metrics();
        let reconciled = match metrics.counter(
            "fw_client_lifecycle_reconcile_total",
            "Passes of the client-lifecycle reconcile, by outcome.",
            &["outcome"],
        ) {
            Ok(c) => Some(c),
            Err(e) => {
                add(MODULE_ID.as_str(), e.to_string());
                None
            }
        };
        let transitions = match metrics.counter(
            "fw_client_lifecycle_transitions_total",
            "Client state transitions, by the state reached and outcome.",
            &["to", "outcome"],
        ) {
            Ok(c) => Some(c),
            Err(e) => {
                add(MODULE_ID.as_str(), e.to_string());
                None
            }
        };
        let refused = match metrics.counter(
            "fw_client_lifecycle_refused_total",
            "Requests and deliveries refused or held for a client that is not served, by edge and code.",
            &["edge", "code"],
        ) {
            Ok(c) => Some(c),
            Err(e) => {
                add(MODULE_ID.as_str(), e.to_string());
                None
            }
        };
        let differences = match metrics.counter(
            "fw_client_lifecycle_reconcile_differences_total",
            "Differences between the registry and the platform's listing that the reconcile applied.",
            &[],
        ) {
            Ok(c) => Some(c),
            Err(e) => {
                add(MODULE_ID.as_str(), e.to_string());
                None
            }
        };
        let clients_gauge = match metrics.gauge(
            "fw_client_lifecycle_clients",
            "Clients in the registry, by state.",
            &["state"],
        ) {
            Ok(g) => Some(g),
            Err(e) => {
                add(MODULE_ID.as_str(), e.to_string());
                None
            }
        };
        let stuck_gauge = match metrics.gauge(
            "fw_client_lifecycle_stuck",
            "Clients whose transition waits for an operator, by state.",
            &["state"],
        ) {
            Ok(g) => Some(g),
            Err(e) => {
                add(MODULE_ID.as_str(), e.to_string());
                None
            }
        };
        let overdue_gauge = match metrics.gauge(
            "fw_client_lifecycle_purge_overdue",
            "Clients whose purge_at has passed and that are not PURGED.",
            &[],
        ) {
            Ok(g) => Some(g),
            Err(e) => {
                add(MODULE_ID.as_str(), e.to_string());
                None
            }
        };
        let age_clock = boot.clock();
        let age_listed = Arc::clone(&last_listed);
        if let Err(e) = metrics.gauge_fn(
            "fw_client_lifecycle_platform_age",
            "Seconds since the last successful listing of the platform's clients (0 before the first).",
            move || {
                let last = age_listed.load(Ordering::Acquire);
                if last == 0 {
                    return 0.0;
                }
                let now_nanos = i64::try_from(age_clock.now().as_nanosecond()).unwrap_or(i64::MAX);
                let diff = now_nanos.saturating_sub(last).max(0);
                diff as f64 / 1_000_000_000.0
            },
        ) {
            add(MODULE_ID.as_str(), e.to_string());
        }

        if !problems.is_empty() {
            return Err(StartupError::new(problems));
        }

        let (Some(db), Some(runs)) = (self.db, self.runs) else {
            return Err(StartupError::of(
                Some(MODULE_ID.as_str()),
                None,
                "missing db or long_runs",
            ));
        };
        let (
            Some(reconciled),
            Some(transitions),
            Some(refused),
            Some(differences),
            Some(clients_gauge),
            Some(stuck_gauge),
            Some(overdue_gauge),
        ) = (
            reconciled,
            transitions,
            refused,
            differences,
            clients_gauge,
            stuck_gauge,
            overdue_gauge,
        )
        else {
            return Err(StartupError::of(
                Some(MODULE_ID.as_str()),
                None,
                "metrics registration failed",
            ));
        };

        let existing_count = count_rows(db.pool()).await.map_err(|e| {
            StartupError::of(
                Some(MODULE_ID.as_str()),
                Some("db"),
                format!("count the registry: {e}"),
            )
        })?;

        let clock = boot.clock();
        let ids = boot.ids().clone();
        let outbox = OutboxWriter::new(ids.clone(), Arc::clone(&clock));
        let app_name = boot.name().as_str().to_owned();

        let filled = Arc::new(AtomicBool::new(existing_count > 0));

        let registry = ClientRegistry {
            inner: Arc::new(RegistryInner {
                db,
                runs: runs.clone(),
                clock,
                ids,
                outbox,
                stores: self.stores,
                protector: self.protector,
                export_store: self.export_store,
                prefixes: self.prefixes,
                adopt: self.adopt,
                static_clients: self.static_clients,
                is_static: self.is_static,
                base_path: self.declared.base_path.clone(),
                export_perm: self.declared.export_permission.clone(),
                reconcile_interval,
                cache_ttl,
                unknown_recheck,
                suspended_defer,
                transition_attempts,
                purge_lead,
                min_wait,
                backup_retention,
                link_expiry,
                state_rw: RwLock::new(MutableState {
                    source: None,
                    application: app_name,
                    target: None,
                    hooks: HashMap::new(),
                    sealed: false,
                }),
                cache: Mutex::new(HashMap::new()),
                asked: Mutex::new(HashMap::new()),
                filled,
                last_listed,
                savepoint_seq: AtomicU64::new(1),
                reconciled,
                transitions,
                refused,
                differences,
                clients_gauge,
                stuck_gauge,
                overdue_gauge,
            }),
        };

        // Register the module's two long-run kinds on seroni-longrun.
        let reg_tr = registry.clone();
        runs.handle(transition_kind(), move |step| {
            let reg = reg_tr.clone();
            Box::pin(async move { reg.transition_step(step).await })
        })?;
        let reg_exp = registry.clone();
        runs.handle(export_kind(), move |step| {
            let reg = reg_exp.clone();
            Box::pin(async move { reg.export_step(step).await })
        })?;

        // Health checks: critical fill check + informational freshness check (contract §13).
        let reg_h1 = registry.clone();
        boot.health()
            .add(MODULE_ID.as_str(), Criticality::Critical, move || {
                let reg = reg_h1.clone();
                async move {
                    if reg.inner.filled.load(Ordering::Acquire) {
                        CheckResult::Up
                    } else {
                        CheckResult::Down(
                            "the registry of clients has never been filled from the platform"
                                .to_owned(),
                        )
                    }
                }
            })?;

        let reg_h2 = registry.clone();
        boot.health().add(
            format!("{}-freshness", MODULE_ID.as_str()),
            Criticality::Informational,
            move || {
                let reg = reg_h2.clone();
                async move { reg.freshness_check().await }
            },
        )?;

        if registry.is_static() {
            let reg_st = registry.clone();
            boot.on_started("client-lifecycle-static", move || async move {
                reg_st.start_static().await
            });
            return Ok(registry);
        }

        let reg_seal = registry.clone();
        boot.on_started("client-lifecycle-hooks", move || async move {
            reg_seal.seal();
            Ok(())
        });

        if existing_count > 0 {
            tracing::info!(
                clients = existing_count,
                "client lifecycle: starting with the registry as it is; the platform has not been asked yet"
            );
        }

        let reg_fill = registry.clone();
        boot.background().spawn_loop(
            FILL_LOOP_NAME,
            LoopOptions::every(FILL_INTERVAL),
            move |_tick| {
                let reg = reg_fill.clone();
                Box::pin(async move {
                    if reg.inner.filled.load(Ordering::Acquire) {
                        return Ok(());
                    }
                    reg.reconcile()
                        .await
                        .map(|_| ())
                        .map_err(|e| Box::new(e) as _)
                })
            },
        )?;

        let mut rec_opts = LoopOptions::every(reconcile_interval)
            .initial_delay(reconcile_interval.min(Duration::from_secs(60)));
        if let Some(gate) = reconcile_gate {
            rec_opts = rec_opts.gated_by(gate);
        }
        let reg_rec = registry.clone();
        boot.background()
            .spawn_loop(RECONCILE_LOOP_NAME, rec_opts, move |_tick| {
                let reg = reg_rec.clone();
                Box::pin(async move {
                    reg.reconcile()
                        .await
                        .map(|_| ())
                        .map_err(|e| Box::new(e) as _)
                })
            })?;

        Ok(registry)
    }
}

pub(crate) struct CachedRow {
    pub(crate) client: Option<Client>,
    pub(crate) at: Timestamp,
}

struct MutableState {
    source: Option<Arc<dyn PlatformSource>>,
    application: String,
    target: Option<String>,
    hooks: HashMap<HookPoint, Vec<Arc<RegisteredHook>>>,
    sealed: bool,
}

pub(crate) struct RegistryInner {
    pub(crate) db: Db,
    pub(crate) runs: LongRuns,
    pub(crate) clock: Arc<dyn Clock>,
    pub(crate) ids: Ids,
    pub(crate) outbox: OutboxWriter,
    pub(crate) stores: Option<ObjectStores>,
    pub(crate) protector: Option<Protector>,

    pub(crate) export_store: Option<String>,
    pub(crate) prefixes: Vec<PurgePrefix>,
    pub(crate) adopt: bool,
    pub(crate) static_clients: Vec<ClientId>,
    pub(crate) is_static: bool,
    pub(crate) base_path: String,
    pub(crate) export_perm: Option<Permission>,

    pub(crate) reconcile_interval: Duration,
    pub(crate) cache_ttl: Duration,
    pub(crate) unknown_recheck: Duration,
    pub(crate) suspended_defer: Duration,
    pub(crate) transition_attempts: i32,
    pub(crate) purge_lead: Duration,
    pub(crate) min_wait: Duration,
    pub(crate) backup_retention: Duration,
    pub(crate) link_expiry: Duration,

    state_rw: RwLock<MutableState>,
    pub(crate) cache: Mutex<HashMap<ClientId, CachedRow>>,
    pub(crate) asked: Mutex<HashMap<ClientId, Timestamp>>,

    pub(crate) filled: Arc<AtomicBool>,
    pub(crate) last_listed: Arc<AtomicI64>,
    savepoint_seq: AtomicU64,

    reconciled: Counter,
    transitions: Counter,
    refused: Counter,
    differences: Counter,
    clients_gauge: Gauge,
    stuck_gauge: Gauge,
    overdue_gauge: Gauge,
}

impl RegistryInner {
    pub(crate) fn platform(&self) -> Option<(Arc<dyn PlatformSource>, String, String)> {
        let guard = self.state_rw.read().unwrap_or_else(PoisonError::into_inner);
        let source = guard.source.as_ref().map(Arc::clone)?;
        let target = guard.target.clone()?;
        Some((source, guard.application.clone(), target))
    }

    pub(crate) fn application_code(&self) -> String {
        self.state_rw
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .application
            .clone()
    }

    pub(crate) fn hooks_at(&self, point: HookPoint) -> Vec<Arc<RegisteredHook>> {
        let guard = self.state_rw.read().unwrap_or_else(PoisonError::into_inner);
        let mut hs = guard.hooks.get(&point).cloned().unwrap_or_default();
        if point == HookPoint::OnPurge {
            hs.reverse();
        }
        hs
    }

    pub(crate) fn has_hooks(&self, point: HookPoint) -> bool {
        let guard = self.state_rw.read().unwrap_or_else(PoisonError::into_inner);
        guard.hooks.get(&point).is_some_and(|v| !v.is_empty())
    }

    pub(crate) fn next_savepoint(&self) -> u64 {
        self.savepoint_seq.fetch_add(1, Ordering::Relaxed)
    }

    pub(crate) fn inc_reconcile(&self, outcome: &str) {
        if let Ok(s) = self.reconciled.labels(&[outcome]) {
            s.inc();
        }
    }

    pub(crate) fn inc_transition(&self, to: &str, outcome: &str) {
        if let Ok(s) = self.transitions.labels(&[to, outcome]) {
            s.inc();
        }
    }

    pub(crate) fn inc_refused(&self, edge: &str, code: &str) {
        if let Ok(s) = self.refused.labels(&[edge, code]) {
            s.inc();
        }
    }

    pub(crate) fn inc_differences(&self) {
        if let Ok(s) = self.differences.labels(&[]) {
            s.inc();
        }
    }

    pub(crate) fn set_clients_gauge(&self, state: &str, val: f64) {
        if let Ok(s) = self.clients_gauge.labels(&[state]) {
            s.set(val);
        }
    }

    pub(crate) fn set_stuck_gauge(&self, state: &str, val: f64) {
        if let Ok(s) = self.stuck_gauge.labels(&[state]) {
            s.set(val);
        }
    }

    pub(crate) fn set_overdue_gauge(&self, val: f64) {
        if let Ok(s) = self.overdue_gauge.labels(&[]) {
            s.set(val);
        }
    }
}

/// Built client lifecycle runtime handle (cheaply cloneable via `Arc`).
#[derive(Clone)]
pub struct ClientRegistry {
    pub(crate) inner: Arc<RegistryInner>,
}

impl fmt::Debug for ClientRegistry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ClientRegistry")
            .field("is_static", &self.inner.is_static)
            .field("base_path", &self.inner.base_path)
            .field("filled", &self.inner.filled.load(Ordering::Acquire))
            .finish_non_exhaustive()
    }
}

impl ClientRegistry {
    /// Reports whether this registry was built with `static_clients`.
    #[must_use]
    pub fn is_static(&self) -> bool {
        self.inner.is_static
    }

    /// Stops further hook registrations (called automatically on application start).
    pub fn seal(&self) {
        let mut guard = self
            .inner
            .state_rw
            .write()
            .unwrap_or_else(PoisonError::into_inner);
        guard.sealed = true;
    }

    /// Connects this registry to the platform source and its `client-lifecycle` dispatch endpoint.
    ///
    /// Called by [`crate::serve_client_lifecycle`] or [`crate::testing::ClientLifecycleTestPlatform`].
    /// Refused if `static_clients` was configured.
    ///
    /// # Errors
    ///
    /// Returns [`StartupError`] on static-clients conflict, invalid application code, or invalid
    /// dispatch target URL.
    pub fn connect_platform(
        &self,
        source: Arc<dyn PlatformSource>,
        application: &str,
        target: &str,
    ) -> Result<(), StartupError> {
        if self.inner.is_static {
            return Err(StartupError::of(
                Some(MODULE_ID.as_str()),
                Some("connect_platform"),
                "the clients are named in code (static_clients); the platform cannot be a second source",
            ));
        }
        if !app_code_re().is_match(application) {
            return Err(StartupError::of(
                Some(MODULE_ID.as_str()),
                Some("application"),
                format!("application code '{application}' must match [a-z][a-z0-9-]*"),
            ));
        }
        DispatchJob::builder(&format!("{application}:client-lifecycle:check"), target)
            .build()
            .map_err(|e| {
                StartupError::of(
                    Some(MODULE_ID.as_str()),
                    Some("target"),
                    format!("clientlifecycle: {e}"),
                )
            })?;
        let mut guard = self
            .inner
            .state_rw
            .write()
            .unwrap_or_else(PoisonError::into_inner);
        guard.source = Some(source);
        guard.application = application.to_owned();
        guard.target = Some(target.to_owned());
        Ok(())
    }

    fn register_hook(&self, hook: RegisteredHook) -> Result<(), StartupError> {
        let point = hook.point;
        let name = hook.name.clone();
        if !hook_name_re().is_match(&name) {
            return Err(hook_problem(
                point,
                &name,
                "a hook's name must match [a-z][a-z0-9-]{0,62}",
            ));
        }
        let mut guard = self
            .inner
            .state_rw
            .write()
            .unwrap_or_else(PoisonError::into_inner);
        if guard.sealed {
            return Err(hook_problem(
                point,
                &name,
                "hooks are registered in the build function, before the application starts",
            ));
        }
        if point == HookPoint::OnExport && self.inner.export_store.is_none() {
            return Err(hook_problem(
                point,
                &name,
                "an export hook needs the store the export is written to (export_store)",
            ));
        }
        let list = guard.hooks.entry(point).or_default();
        if list.iter().any(|h| h.name == name) {
            return Err(hook_problem(
                point,
                &name,
                "two hooks with one name at one hook point",
            ));
        }
        list.push(Arc::new(hook));
        Ok(())
    }

    /// Registers an `ONBOARDING` hook (runs in registration order before the client becomes `ACTIVE`).
    ///
    /// # Errors
    ///
    /// Returns [`StartupError`] on invalid name, duplicate name at this point, or registration
    /// after start.
    pub fn on_onboard<C, F>(&self, name: impl Into<String>, step: F) -> Result<(), StartupError>
    where
        C: Default + DeserializeOwned + Serialize + Send + Sync + 'static,
        F: for<'tx> Fn(HookStep<'tx, C>) -> BoxFuture<'tx, Result<HookOutcome<C>, HookError>>
            + Send
            + Sync
            + 'static,
    {
        self.register_hook(erase_step_hook(name.into(), HookPoint::OnOnboard, step))
    }

    /// Registers a `SUSPENDED` hook (runs in registration order after suspension is recorded).
    ///
    /// # Errors
    ///
    /// Returns [`StartupError`] on invalid/duplicate name or registration after start.
    pub fn on_suspend<C, F>(&self, name: impl Into<String>, step: F) -> Result<(), StartupError>
    where
        C: Default + DeserializeOwned + Serialize + Send + Sync + 'static,
        F: for<'tx> Fn(HookStep<'tx, C>) -> BoxFuture<'tx, Result<HookOutcome<C>, HookError>>
            + Send
            + Sync
            + 'static,
    {
        self.register_hook(erase_step_hook(name.into(), HookPoint::OnSuspend, step))
    }

    /// Registers a resume hook (runs in registration order after returning to `ACTIVE`).
    ///
    /// # Errors
    ///
    /// Returns [`StartupError`] on invalid/duplicate name or registration after start.
    pub fn on_resume<C, F>(&self, name: impl Into<String>, step: F) -> Result<(), StartupError>
    where
        C: Default + DeserializeOwned + Serialize + Send + Sync + 'static,
        F: for<'tx> Fn(HookStep<'tx, C>) -> BoxFuture<'tx, Result<HookOutcome<C>, HookError>>
            + Send
            + Sync
            + 'static,
    {
        self.register_hook(erase_step_hook(name.into(), HookPoint::OnResume, step))
    }

    /// Registers an export hook (runs in registration order inside `client-export` runs).
    ///
    /// Requires `export_store` to have been configured on the builder.
    ///
    /// # Errors
    ///
    /// Returns [`StartupError`] if `export_store` is absent, name is invalid/duplicate, or
    /// registered after start.
    pub fn on_export<C, F>(&self, name: impl Into<String>, step: F) -> Result<(), StartupError>
    where
        C: Default + DeserializeOwned + Serialize + Send + Sync + 'static,
        F: for<'tx> Fn(ExportStep<'tx, C>) -> BoxFuture<'tx, Result<HookOutcome<C>, HookError>>
            + Send
            + Sync
            + 'static,
    {
        self.register_hook(erase_export_hook(name.into(), step))
    }

    /// Registers a `BeforeErase` hook (runs at the start of purge, BEFORE the data key is destroyed,
    /// in registration order).
    ///
    /// # Errors
    ///
    /// Returns [`StartupError`] on invalid/duplicate name or registration after start.
    pub fn before_erase<C, F>(&self, name: impl Into<String>, step: F) -> Result<(), StartupError>
    where
        C: Default + DeserializeOwned + Serialize + Send + Sync + 'static,
        F: for<'tx> Fn(HookStep<'tx, C>) -> BoxFuture<'tx, Result<HookOutcome<C>, HookError>>
            + Send
            + Sync
            + 'static,
    {
        self.register_hook(erase_step_hook(name.into(), HookPoint::BeforeErase, step))
    }

    /// Registers an `OnPurge` hook (runs AFTER key destruction, in **reverse** registration order).
    ///
    /// A purge hook may attach [`crate::Kept`] retention accounting and [`HookOutcome::remaining`];
    /// an unaccounted remainder (`remaining > kept.count`) fails the purge run with
    /// `PURGE_INCOMPLETE`.
    ///
    /// # Errors
    ///
    /// Returns [`StartupError`] on invalid/duplicate name or registration after start.
    pub fn on_purge<C, F>(&self, name: impl Into<String>, step: F) -> Result<(), StartupError>
    where
        C: Default + DeserializeOwned + Serialize + Send + Sync + 'static,
        F: for<'tx> Fn(HookStep<'tx, C>) -> BoxFuture<'tx, Result<HookOutcome<C>, HookError>>
            + Send
            + Sync
            + 'static,
    {
        self.register_hook(erase_step_hook(name.into(), HookPoint::OnPurge, step))
    }

    async fn freshness_check(&self) -> CheckResult {
        if self.inner.is_static {
            return CheckResult::Up;
        }
        let last = self.inner.last_listed.load(Ordering::Acquire);
        if last != 0 {
            let now_nanos =
                i64::try_from(self.inner.clock.now().as_nanosecond()).unwrap_or(i64::MAX);
            let elapsed_nanos = u128::try_from(now_nanos.saturating_sub(last).max(0)).unwrap_or(0);
            let max_nanos = self.inner.reconcile_interval.as_nanos().saturating_mul(3);
            if elapsed_nanos > max_nanos {
                return CheckResult::Down(
                    "the platform's listing of clients is older than three reconcile intervals"
                        .to_owned(),
                );
            }
        }
        let overdue: Result<i64, _> = sqlx::query_scalar(
            "SELECT count(*) FROM fw_clients \
             WHERE (state = 'OFFBOARDING' AND purge_at <= $1) \
                OR (state = 'PURGING' AND offboard_date <= $1)",
        )
        .bind(PgTimestamptz(self.inner.clock.now()))
        .fetch_one(self.inner.db.pool())
        .await;
        match overdue {
            Err(_) => CheckResult::Down("the registry cannot be read".to_owned()),
            Ok(n) if n > 0 => CheckResult::Down(format!("{n} client purges are overdue")),
            Ok(_) => CheckResult::Up,
        }
    }
}
