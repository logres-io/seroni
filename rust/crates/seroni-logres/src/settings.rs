//! The integration module's settings (config-and-code contract section 3.5): `logres.<rest>`,
//! each also read under the legacy spelling `flowcatalyst.<rest>` (section 8a).
//!
//! [`LogresSettings`] declares every one of them, claims the component `logres` and the legacy
//! component `flowcatalyst` (so a misspelt key under either fails start-up), and returns the
//! handles. The module id stays `flowcatalyst` (it is a key of `fw_schema_history`). The legacy
//! keys are removed only in a major version.
//!
//! The vector `conformance/config/logres-keys.json` lists the same settings; the conformance test
//! `config_logres_keys` compares them.

use std::time::Duration;

use seroni_core::config::{ConfigUri, Key, Optional, Present, Setting, SettingHandle};
use seroni_core::{Declarations, Module, ModuleId, Secret};

#[cfg(feature = "postgres")]
use crate::once::migration_set;

/// The module id of the integration module: `flowcatalyst`, whatever the keys are called.
pub const MODULE_ID: ModuleId = ModuleId::of("flowcatalyst");

/// `logres.enabled` (legacy `flowcatalyst.enabled`, default `true`): whether the platform
/// integration is on.
pub const ENABLED: Setting<bool, Present> = Setting::new(
    Key::of("logres.enabled"),
    "Whether the Logres platform integration is on.",
)
.default(true)
.with_legacy_keys(&[Key::of("flowcatalyst.enabled")]);

/// `logres.base-url` (legacy `flowcatalyst.base-url`): the platform's base URL.
pub const BASE_URL: Setting<ConfigUri, Optional> = Setting::new(
    Key::of("logres.base-url"),
    "Base URL of the Logres platform.",
)
.with_legacy_keys(&[Key::of("flowcatalyst.base-url")]);

/// `logres.application` (legacy `flowcatalyst.application`): this application's code on the
/// platform.
pub const APPLICATION: Setting<String, Optional> = Setting::new(
    Key::of("logres.application"),
    "This application's code on the Logres platform.",
)
.with_legacy_keys(&[Key::of("flowcatalyst.application")]);

/// `logres.client-id` (legacy `flowcatalyst.client-id`): the service account's OAuth client id.
pub const CLIENT_ID: Setting<String, Optional> = Setting::new(
    Key::of("logres.client-id"),
    "OAuth client id of this application's service account on the Logres platform.",
)
.with_legacy_keys(&[Key::of("flowcatalyst.client-id")]);

/// `logres.client-secret` (legacy `flowcatalyst.client-secret`, secret).
pub const CLIENT_SECRET: Setting<Secret, Optional> = Setting::new(
    Key::of("logres.client-secret"),
    "OAuth client secret of this application's service account on the Logres platform.",
)
.with_legacy_keys(&[Key::of("flowcatalyst.client-secret")]);

/// `logres.timeout` (legacy `flowcatalyst.timeout`, default `30s`): per-request timeout to the
/// platform.
pub const TIMEOUT: Setting<Duration, Present> = Setting::new(
    Key::of("logres.timeout"),
    "Timeout of one request to the Logres platform.",
)
.default(Duration::from_secs(30))
.with_range("positive")
.with_legacy_keys(&[Key::of("flowcatalyst.timeout")]);

/// `logres.subscription-target-base-url` (legacy `flowcatalyst.subscription-target-base-url`):
/// the public base URL the platform reaches this service at.
pub const SUBSCRIPTION_TARGET_BASE_URL: Setting<ConfigUri, Optional> = Setting::new(
    Key::of("logres.subscription-target-base-url"),
    "Public base URL the Logres platform reaches this service at; a dispatch job's path target is resolved against it.",
)
.with_legacy_keys(&[Key::of("flowcatalyst.subscription-target-base-url")]);

/// `logres.sync.on-boot` (legacy `flowcatalyst.sync.on-boot`, default `false`): sync definitions
/// to the platform at start-up in the `started` phase. Normally the deploy runs `sync` instead.
pub const SYNC_ON_BOOT: Setting<bool, Present> = Setting::new(
    Key::of("logres.sync.on-boot"),
    "Sync definitions to the platform at start-up. Normally the deploy runs 'sync' instead.",
)
.default(false)
.with_legacy_keys(&[Key::of("flowcatalyst.sync.on-boot")]);

/// `logres.outbox.stale-after` (legacy `flowcatalyst.outbox.stale-after`, default `5m`): how old
/// an unsent outbox message may be before the `outbox` health check fails.
pub const OUTBOX_STALE_AFTER: Setting<Duration, Present> = Setting::new(
    Key::of("logres.outbox.stale-after"),
    "How old an unsent outbox message may get before the outbox health check reports it.",
)
.default(Duration::from_secs(300))
.with_range("positive")
.with_legacy_keys(&[Key::of("flowcatalyst.outbox.stale-after")]);

/// `logres.receivers.enabled` (legacy `flowcatalyst.receivers.enabled`, default `true`).
pub const RECEIVERS_ENABLED: Setting<bool, Present> = Setting::new(
    Key::of("logres.receivers.enabled"),
    "Mount the receivers' routes when logres.enabled is true.",
)
.default(true)
.with_legacy_keys(&[Key::of("flowcatalyst.receivers.enabled")]);

/// `logres.receivers.path` (legacy `flowcatalyst.receivers.path`, default `/fc`).
pub const RECEIVERS_PATH: Setting<String, Present> = Setting::new(
    Key::of("logres.receivers.path"),
    "Route prefix of the receivers.",
)
.default("/fc")
.with_legacy_keys(&[Key::of("flowcatalyst.receivers.path")]);

/// `logres.receivers.signing-secret` (legacy `flowcatalyst.receivers.signing-secret`, secret).
pub const RECEIVERS_SIGNING_SECRET: Setting<Secret, Optional> = Setting::new(
    Key::of("logres.receivers.signing-secret"),
    "HMAC signing secret of the receivers' deliveries.",
)
.with_legacy_keys(&[Key::of("flowcatalyst.receivers.signing-secret")]);

/// `logres.receivers.bearer-token` (legacy `flowcatalyst.receivers.bearer-token`, secret).
pub const RECEIVERS_BEARER_TOKEN: Setting<Secret, Optional> = Setting::new(
    Key::of("logres.receivers.bearer-token"),
    "Optional bearer token of the receivers' deliveries.",
)
.with_legacy_keys(&[Key::of("flowcatalyst.receivers.bearer-token")]);

/// `logres.receivers.dispatch.signing-secret` (legacy `flowcatalyst.receivers.dispatch.signing-secret`,
/// secret).
pub const RECEIVERS_DISPATCH_SIGNING_SECRET: Setting<Secret, Optional> = Setting::new(
    Key::of("logres.receivers.dispatch.signing-secret"),
    "HMAC signing secret of the dispatch receivers, when it differs from logres.receivers.signing-secret.",
)
.with_legacy_keys(&[Key::of("flowcatalyst.receivers.dispatch.signing-secret")]);

/// `logres.receivers.dispatch.bearer-token` (legacy `flowcatalyst.receivers.dispatch.bearer-token`,
/// secret).
pub const RECEIVERS_DISPATCH_BEARER_TOKEN: Setting<Secret, Optional> = Setting::new(
    Key::of("logres.receivers.dispatch.bearer-token"),
    "Bearer token of the dispatch receivers, when it differs from logres.receivers.bearer-token.",
)
.with_legacy_keys(&[Key::of("flowcatalyst.receivers.dispatch.bearer-token")]);

/// `logres.receivers.scheduled-jobs.signing-secret` (legacy
/// `flowcatalyst.receivers.scheduled-jobs.signing-secret`, secret).
pub const RECEIVERS_SCHEDULED_JOBS_SIGNING_SECRET: Setting<Secret, Optional> = Setting::new(
    Key::of("logres.receivers.scheduled-jobs.signing-secret"),
    "HMAC signing secret of the scheduled-job receivers, when it differs from logres.receivers.signing-secret.",
)
.with_legacy_keys(&[Key::of("flowcatalyst.receivers.scheduled-jobs.signing-secret")]);

/// `logres.receivers.scheduled-jobs.bearer-token` (legacy
/// `flowcatalyst.receivers.scheduled-jobs.bearer-token`, secret).
pub const RECEIVERS_SCHEDULED_JOBS_BEARER_TOKEN: Setting<Secret, Optional> = Setting::new(
    Key::of("logres.receivers.scheduled-jobs.bearer-token"),
    "Bearer token of the scheduled-job receivers, when it differs from logres.receivers.bearer-token.",
)
.with_legacy_keys(&[Key::of("flowcatalyst.receivers.scheduled-jobs.bearer-token")]);

/// `logres.receivers.require-signature` (legacy `flowcatalyst.receivers.require-signature`,
/// default `true`).
pub const RECEIVERS_REQUIRE_SIGNATURE: Setting<bool, Present> = Setting::new(
    Key::of("logres.receivers.require-signature"),
    "Refuse a delivery without a valid signature.",
)
.default(true)
.with_legacy_keys(&[Key::of("flowcatalyst.receivers.require-signature")]);

/// `logres.receivers.dispatch-timeout` (legacy `flowcatalyst.receivers.dispatch-timeout`, default
/// `25s`).
pub const RECEIVERS_DISPATCH_TIMEOUT: Setting<Duration, Present> = Setting::new(
    Key::of("logres.receivers.dispatch-timeout"),
    "How long a dispatch handler may run before it is cancelled.",
)
.default(Duration::from_secs(25))
.with_range("positive")
.with_legacy_keys(&[Key::of("flowcatalyst.receivers.dispatch-timeout")]);

/// `logres.receivers.job-timeout` (legacy `flowcatalyst.receivers.job-timeout`, default `10m`).
pub const RECEIVERS_JOB_TIMEOUT: Setting<Duration, Present> = Setting::new(
    Key::of("logres.receivers.job-timeout"),
    "How long a scheduled-job handler may run before it is cancelled, when the job sets no timeout.",
)
.default(Duration::from_secs(600))
.with_range("positive")
.with_legacy_keys(&[Key::of("flowcatalyst.receivers.job-timeout")]);

/// `logres.receivers.job-lock-lease` (legacy `flowcatalyst.receivers.job-lock-lease`, default
/// `10m`).
pub const RECEIVERS_JOB_LOCK_LEASE: Setting<Duration, Present> = Setting::new(
    Key::of("logres.receivers.job-lock-lease"),
    "Lease of the overlap lock of an exclusive scheduled job.",
)
.default(Duration::from_secs(600))
.with_range("1s to 24h")
.with_legacy_keys(&[Key::of("flowcatalyst.receivers.job-lock-lease")]);

/// `logres.receivers.completion-retry-delay` (legacy
/// `flowcatalyst.receivers.completion-retry-delay`, default `1s`).
pub const RECEIVERS_COMPLETION_RETRY_DELAY: Setting<Duration, Present> = Setting::new(
    Key::of("logres.receivers.completion-retry-delay"),
    "First wait before a completion report is retried.",
)
.default(Duration::from_secs(1))
.with_range("0 to 1m")
.with_legacy_keys(&[Key::of("flowcatalyst.receivers.completion-retry-delay")]);

/// `logres.receivers.once-retention` (legacy `flowcatalyst.receivers.once-retention`, default
/// `30d`).
pub const RECEIVERS_ONCE_RETENTION: Setting<Duration, Present> = Setting::new(
    Key::of("logres.receivers.once-retention"),
    "How long a processed dispatch job is remembered for idempotency.",
)
.default(Duration::from_secs(30 * 24 * 3600))
.with_range("positive")
.with_legacy_keys(&[Key::of("flowcatalyst.receivers.once-retention")]);

/// `logres.receivers.once-purge-interval` (legacy `flowcatalyst.receivers.once-purge-interval`,
/// default `1h`).
pub const RECEIVERS_ONCE_PURGE_INTERVAL: Setting<Duration, Present> = Setting::new(
    Key::of("logres.receivers.once-purge-interval"),
    "How often processed dispatch jobs past their retention are purged.",
)
.default(Duration::from_secs(3600))
.with_range("positive")
.with_legacy_keys(&[Key::of("flowcatalyst.receivers.once-purge-interval")]);

/// The integration module: declares every setting above, claims the component `logres` and the
/// legacy component `flowcatalyst`, contributes the migration set of `fw_dispatch_once` (with the
/// feature `postgres`), and returns the handles, from which the platform client and the receivers
/// are built:
///
/// ```ignore
/// let logres = app.module(LogresSettings);
/// // in the build function:
/// let logres = logres.builder().with_locks(locks).with_once_records(db).build(boot)?;
/// logres.receivers().on_dispatch("orders:sales:*", handler)?;
/// logres.mount(&mut router)?;
/// ```
#[derive(Debug, Clone, Copy, Default)]
pub struct LogresSettings;

/// The handles of [`LogresSettings`], one per setting, named as the key without `logres.`.
#[derive(Debug, Clone, Copy)]
#[allow(
    clippy::struct_field_names,
    reason = "one handle per setting, named after its key"
)]
pub struct LogresSettingsDeclared {
    /// `logres.enabled`.
    pub enabled: SettingHandle<bool, Present>,
    /// `logres.base-url`.
    pub base_url: SettingHandle<ConfigUri, Optional>,
    /// `logres.application`.
    pub application: SettingHandle<String, Optional>,
    /// `logres.client-id`.
    pub client_id: SettingHandle<String, Optional>,
    /// `logres.client-secret`.
    pub client_secret: SettingHandle<Secret, Optional>,
    /// `logres.timeout`.
    pub timeout: SettingHandle<Duration, Present>,
    /// `logres.subscription-target-base-url`.
    pub subscription_target_base_url: SettingHandle<ConfigUri, Optional>,
    /// `logres.sync.on-boot`.
    pub sync_on_boot: SettingHandle<bool, Present>,
    /// `logres.outbox.stale-after`.
    pub outbox_stale_after: SettingHandle<Duration, Present>,
    /// `logres.receivers.enabled`.
    pub receivers_enabled: SettingHandle<bool, Present>,
    /// `logres.receivers.path`.
    pub receivers_path: SettingHandle<String, Present>,
    /// `logres.receivers.signing-secret`.
    pub receivers_signing_secret: SettingHandle<Secret, Optional>,
    /// `logres.receivers.bearer-token`.
    pub receivers_bearer_token: SettingHandle<Secret, Optional>,
    /// `logres.receivers.dispatch.signing-secret`.
    pub receivers_dispatch_signing_secret: SettingHandle<Secret, Optional>,
    /// `logres.receivers.dispatch.bearer-token`.
    pub receivers_dispatch_bearer_token: SettingHandle<Secret, Optional>,
    /// `logres.receivers.scheduled-jobs.signing-secret`.
    pub receivers_scheduled_jobs_signing_secret: SettingHandle<Secret, Optional>,
    /// `logres.receivers.scheduled-jobs.bearer-token`.
    pub receivers_scheduled_jobs_bearer_token: SettingHandle<Secret, Optional>,
    /// `logres.receivers.require-signature`.
    pub receivers_require_signature: SettingHandle<bool, Present>,
    /// `logres.receivers.dispatch-timeout`.
    pub receivers_dispatch_timeout: SettingHandle<Duration, Present>,
    /// `logres.receivers.job-timeout`.
    pub receivers_job_timeout: SettingHandle<Duration, Present>,
    /// `logres.receivers.job-lock-lease`.
    pub receivers_job_lock_lease: SettingHandle<Duration, Present>,
    /// `logres.receivers.completion-retry-delay`.
    pub receivers_completion_retry_delay: SettingHandle<Duration, Present>,
    /// `logres.receivers.once-retention`.
    pub receivers_once_retention: SettingHandle<Duration, Present>,
    /// `logres.receivers.once-purge-interval`.
    pub receivers_once_purge_interval: SettingHandle<Duration, Present>,
}

impl Module for LogresSettings {
    type Declared = LogresSettingsDeclared;

    fn id(&self) -> ModuleId {
        MODULE_ID
    }

    fn declare(self, d: &mut Declarations<'_>) -> LogresSettingsDeclared {
        d.claim_component("logres");
        d.claim_legacy_component("flowcatalyst");
        #[cfg(feature = "postgres")]
        d.migrations(migration_set());
        LogresSettingsDeclared {
            enabled: d.setting(ENABLED),
            base_url: d.setting(BASE_URL),
            application: d.setting(APPLICATION),
            client_id: d.setting(CLIENT_ID),
            client_secret: d.setting(CLIENT_SECRET),
            timeout: d.setting(TIMEOUT),
            subscription_target_base_url: d.setting(SUBSCRIPTION_TARGET_BASE_URL),
            sync_on_boot: d.setting(SYNC_ON_BOOT),
            outbox_stale_after: d.setting(OUTBOX_STALE_AFTER),
            receivers_enabled: d.setting(RECEIVERS_ENABLED),
            receivers_path: d.setting(RECEIVERS_PATH),
            receivers_signing_secret: d.setting(RECEIVERS_SIGNING_SECRET),
            receivers_bearer_token: d.setting(RECEIVERS_BEARER_TOKEN),
            receivers_dispatch_signing_secret: d.setting(RECEIVERS_DISPATCH_SIGNING_SECRET),
            receivers_dispatch_bearer_token: d.setting(RECEIVERS_DISPATCH_BEARER_TOKEN),
            receivers_scheduled_jobs_signing_secret: d
                .setting(RECEIVERS_SCHEDULED_JOBS_SIGNING_SECRET),
            receivers_scheduled_jobs_bearer_token: d.setting(RECEIVERS_SCHEDULED_JOBS_BEARER_TOKEN),
            receivers_require_signature: d.setting(RECEIVERS_REQUIRE_SIGNATURE),
            receivers_dispatch_timeout: d.setting(RECEIVERS_DISPATCH_TIMEOUT),
            receivers_job_timeout: d.setting(RECEIVERS_JOB_TIMEOUT),
            receivers_job_lock_lease: d.setting(RECEIVERS_JOB_LOCK_LEASE),
            receivers_completion_retry_delay: d.setting(RECEIVERS_COMPLETION_RETRY_DELAY),
            receivers_once_retention: d.setting(RECEIVERS_ONCE_RETENTION),
            receivers_once_purge_interval: d.setting(RECEIVERS_ONCE_PURGE_INTERVAL),
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)] // as tests (clippy.toml)

    use std::fs;
    use std::path::Path;

    use seroni_core::config::Environment;
    use seroni_core::{AppBuilder, AppName};

    use super::*;

    fn builder(dir: &Path, env: &[(&str, &str)]) -> AppBuilder {
        let mut app = AppBuilder::new(AppName::of("orders"))
            .config_dir(dir)
            .environment(Environment::from_pairs(env.iter().copied()));
        app.module(LogresSettings);
        app
    }

    #[test]
    fn every_setting_is_logres_with_the_flowcatalyst_spelling_as_its_legacy_key() {
        let dir = tempfile::tempdir().unwrap();
        let schemas = builder(dir.path(), &[]).setting_schemas();
        let mine: Vec<_> = schemas
            .iter()
            .filter(|s| s.module == "flowcatalyst")
            .collect();
        assert_eq!(mine.len(), 24);
        for s in mine {
            let rest = s
                .key
                .strip_prefix("logres.")
                .unwrap_or_else(|| panic!("{}", s.key));
            assert_eq!(s.legacy_keys, [format!("flowcatalyst.{rest}")]);
            assert_eq!(
                s.legacy_envs,
                [format!(
                    "FLOWCATALYST_{}",
                    s.env.trim_start_matches("LOGRES_")
                )]
            );
        }
    }

    #[tokio::test]
    async fn the_legacy_spelling_is_read_and_a_misspelt_key_fails_under_either_component() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("application.yaml"),
            "flowcatalyst:\n  receivers:\n    path: /hooks\n",
        )
        .unwrap();
        let mut app = AppBuilder::new(AppName::of("orders"))
            .config_dir(dir.path())
            .environment(Environment::from_pairs([("APP_ENV", "test")]));
        let h = app.module(LogresSettings);
        let c = app.configure().await.unwrap();
        assert_eq!(c.config().get(h.receivers_path), "/hooks");
        assert_eq!(c.config().legacy_key_uses().len(), 1);

        for text in ["logres:\n  nonsense: 1\n", "flowcatalyst:\n  nonsense: 1\n"] {
            fs::write(dir.path().join("application.yaml"), text).unwrap();
            let e = builder(dir.path(), &[("APP_ENV", "test")])
                .configure()
                .await
                .unwrap_err();
            assert_eq!(e.problems().len(), 1, "{e}");
            assert!(e.to_string().contains("nonsense"), "{e}");
        }
    }
}
