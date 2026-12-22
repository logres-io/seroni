//! Builds the platform client and the receivers from the settings of [`LogresSettings`]
//! (flowcatalyst contract sections 2, 4 and 4a), with the start-up checks they need.
//!
//! [`LogresSettings`]: crate::settings::LogresSettings

use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use seroni_core::config::{Config, Optional, Present, SettingHandle};
use seroni_core::{ApplicationCode, Boot, Problem, Secret, StartupError};
use seroni_http::Router;
use seroni_locks::Locks;

use crate::client::{PlatformClient, PlatformConfig};
use crate::definitions::JobTargetConfig;
use crate::gate::SignatureGate;
use crate::health;
use crate::receivers::{ReceiverConfig, Receivers};
use crate::settings::{LogresSettingsDeclared, MODULE_ID};

const MAX_LOCK_LEASE: Duration = Duration::from_secs(24 * 3600);
const MAX_COMPLETION_DELAY: Duration = Duration::from_secs(60);

fn problem(key: &str, message: impl Into<String>) -> Problem {
    Problem::new(Some(MODULE_ID.as_str()), Some(key), message)
}

/// A setting that is given and not blank.
fn text(config: &Config, setting: SettingHandle<String, Optional>) -> Option<String> {
    config.find(setting).filter(|s| !s.trim().is_empty())
}

fn secret(config: &Config, setting: SettingHandle<Secret, Optional>) -> Option<Secret> {
    config
        .find(setting)
        .filter(|s| !s.reveal().trim().is_empty())
}

/// `/hooks` or `/internal/fc`: literal segments, no trailing slash.
fn is_literal_path(path: &str) -> bool {
    path.strip_prefix('/').is_some_and(|rest| {
        rest.split('/').all(|segment| {
            !segment.is_empty()
                && segment
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._~-".contains(&b))
        })
    })
}

impl LogresSettingsDeclared {
    /// Starts building the platform client and the receivers from the module's settings.
    #[must_use]
    pub const fn builder(&self) -> LogresBuilder<'_> {
        LogresBuilder {
            settings: self,
            locks: None,
            #[cfg(feature = "postgres")]
            once_records: None,
            #[cfg(feature = "postgres")]
            outbox: None,
        }
    }

    /// The settings whose value is outside its range, whether the platform is on or off.
    fn out_of_range(&self, config: &Config) -> Vec<Problem> {
        let mut problems = Vec::new();
        let mut check = |ok: bool, key: &str, message: &str| {
            if !ok {
                problems.push(problem(key, message));
            }
        };
        let positive: [(&str, SettingHandle<Duration, Present>); 6] = [
            ("logres.timeout", self.timeout),
            ("logres.outbox.stale-after", self.outbox_stale_after),
            (
                "logres.receivers.dispatch-timeout",
                self.receivers_dispatch_timeout,
            ),
            ("logres.receivers.job-timeout", self.receivers_job_timeout),
            (
                "logres.receivers.once-retention",
                self.receivers_once_retention,
            ),
            (
                "logres.receivers.once-purge-interval",
                self.receivers_once_purge_interval,
            ),
        ];
        for (key, setting) in positive {
            check(!config.get(setting).is_zero(), key, "must be positive");
        }
        let lease = config.get(self.receivers_job_lock_lease);
        check(
            (Duration::from_secs(1)..=MAX_LOCK_LEASE).contains(&lease),
            "logres.receivers.job-lock-lease",
            "must be from 1s to 24h",
        );
        check(
            config.get(self.receivers_completion_retry_delay) <= MAX_COMPLETION_DELAY,
            "logres.receivers.completion-retry-delay",
            "must be from 0s to 1m",
        );
        check(
            is_literal_path(&config.get(self.receivers_path)),
            "logres.receivers.path",
            "must be a path of literal segments starting with '/' and without a trailing '/'",
        );
        problems
    }
}

/// Builds [`Logres`] (from [`LogresSettingsDeclared::builder`]).
pub struct LogresBuilder<'a> {
    settings: &'a LogresSettingsDeclared,
    locks: Option<Locks>,
    #[cfg(feature = "postgres")]
    once_records: Option<seroni_db::Db>,
    #[cfg(feature = "postgres")]
    outbox: Option<seroni_db::Db>,
}

impl fmt::Debug for LogresBuilder<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LogresBuilder")
            .field("has_locks", &self.locks.is_some())
            .finish_non_exhaustive()
    }
}

impl LogresBuilder<'_> {
    /// The lock stores; the default one holds the overlap lock of the exclusive scheduled jobs.
    /// Required when such a job has a handler, unless it is registered always-concurrent.
    #[must_use]
    pub fn with_locks(mut self, locks: Locks) -> Self {
        self.locks = Some(locks);
        self
    }

    /// The database of `fw_dispatch_once`, the records of [`Delivery::once`]: those older than
    /// `logres.receivers.once-retention` are purged every `logres.receivers.once-purge-interval`,
    /// by one replica at a time when there are locks.
    ///
    /// [`Delivery::once`]: crate::Delivery::once
    #[cfg(feature = "postgres")]
    #[must_use]
    pub fn with_once_records(mut self, db: seroni_db::Db) -> Self {
        self.once_records = Some(db);
        self
    }

    /// The database of `outbox_messages`. While the platform is on, the informational health check
    /// `outbox` is down when a row has waited there longer than `logres.outbox.stale-after`: the
    /// platform's outbox processor does not run against this database, or cannot keep up.
    #[cfg(feature = "postgres")]
    #[must_use]
    pub fn with_outbox(mut self, db: seroni_db::Db) -> Self {
        self.outbox = Some(db);
        self
    }

    /// Checks the settings and builds the client and the receivers; at shutdown the running
    /// scheduled jobs are cancelled and waited for. Register the handlers on
    /// [`Logres::receivers`], then call [`Logres::mount`].
    ///
    /// While the platform is on, the informational health check `flowcatalyst` says whether the
    /// platform gives this service its token.
    ///
    /// # Errors
    ///
    /// Every start-up problem found, together: a value outside its range, and while
    /// `logres.enabled` is true, a missing `logres.base-url`, `logres.application`,
    /// `logres.client-id` or `logres.client-secret`.
    pub fn build(self, boot: &mut Boot) -> Result<Logres, StartupError> {
        let settings = *self.settings;
        let config = boot.config();
        let mut problems = settings.out_of_range(config);
        let enabled = config.get(settings.enabled);
        let base_url = config.find(settings.base_url);
        let client_id = text(config, settings.client_id);
        let client_secret = secret(config, settings.client_secret);
        let application = text(config, settings.application);

        if enabled {
            for (key, given) in [
                ("logres.base-url", base_url.is_some()),
                ("logres.application", application.is_some()),
                ("logres.client-id", client_id.is_some()),
                ("logres.client-secret", client_secret.is_some()),
            ] {
                if !given {
                    problems.push(problem(key, "required while logres.enabled is true"));
                }
            }
        }
        if base_url.as_ref().is_some_and(|u| !is_http_url(u.as_str())) {
            problems.push(problem(
                "logres.base-url",
                "must be an absolute http or https URL",
            ));
        }
        // with the platform off nothing needs its code of the application: its name stands in
        let name = boot.name();
        let application =
            ApplicationCode::try_from(application.as_deref().unwrap_or(name.as_str()))
                .map_err(|e| problems.push(problem("logres.application", e.to_string())))
                .ok();
        let (Some(application), true) = (application, problems.is_empty()) else {
            return Err(StartupError::new(problems));
        };

        let client = PlatformClient::new(
            PlatformConfig {
                enabled,
                base_url: base_url.map_or_else(String::new, |u| u.as_str().to_owned()),
                application: application.clone(),
                client_id: client_id.unwrap_or_default(),
                client_secret,
                static_token: None,
                static_service_principal: None,
                timeout: config.get(settings.timeout),
            },
            boot.clock(),
        )
        .map(Arc::new)
        .map_err(|e| StartupError::new(vec![problem("logres", e.to_string())]))?;

        let require_signature = config.get(settings.receivers_require_signature);
        let shared_secret = secret(config, settings.receivers_signing_secret);
        let shared_bearer = secret(config, settings.receivers_bearer_token);
        let dispatch_secret = secret(config, settings.receivers_dispatch_signing_secret)
            .or_else(|| shared_secret.clone());
        let jobs_secret =
            secret(config, settings.receivers_scheduled_jobs_signing_secret).or(shared_secret);
        let has_dispatch_secret = dispatch_secret.is_some();
        let has_jobs_secret = jobs_secret.is_some();
        let dispatch_gate = SignatureGate::new(
            dispatch_secret,
            secret(config, settings.receivers_dispatch_bearer_token)
                .or_else(|| shared_bearer.clone()),
            require_signature,
            boot.clock(),
        );
        let jobs_gate = SignatureGate::new(
            jobs_secret,
            secret(config, settings.receivers_scheduled_jobs_bearer_token).or(shared_bearer),
            require_signature,
            boot.clock(),
        );
        let receivers = Receivers::new(ReceiverConfig {
            prefix: config.get(settings.receivers_path),
            subscription_target_base_url: config
                .find(settings.subscription_target_base_url)
                .map(|u| u.as_str().to_owned()),
            application,
            gate: dispatch_gate,
            principal: Receivers::principal_from_client(Arc::clone(&client)),
            dispatch_timeout: config.get(settings.receivers_dispatch_timeout),
            job_default_timeout: config.get(settings.receivers_job_timeout),
            job_lock_lease: config.get(settings.receivers_job_lock_lease),
            completion_retry_delay: config.get(settings.receivers_completion_retry_delay),
            lock: self.locks.as_ref().and_then(Locks::default_lock).cloned(),
            completion_reporter: Some(Receivers::reporter_from_client(Arc::clone(&client))),
        })
        .with_scheduled_jobs_gate(jobs_gate);
        let logres = Logres {
            client,
            receivers: Arc::new(receivers),
            receivers_enabled: enabled && config.get(settings.receivers_enabled),
            require_signature,
            has_dispatch_secret,
            has_jobs_secret,
        };

        #[cfg(feature = "postgres")]
        if let Some(db) = self.once_records {
            purge::schedule(boot, &settings, db, self.locks.as_ref())?;
        }
        if enabled {
            health::add_platform_check(boot, &logres)?;
            #[cfg(feature = "postgres")]
            if let Some(db) = self.outbox {
                let stale_after = boot.config().get(settings.outbox_stale_after);
                health::add_outbox_check(boot, db, stale_after)?;
            }
        }
        let (receivers, drain) = (Arc::clone(&logres.receivers), boot.drain());
        boot.on_shutdown(MODULE_ID.as_str(), move || async move {
            receivers.stop(drain).await;
        });
        Ok(logres)
    }
}

fn is_http_url(url: &str) -> bool {
    url::Url::parse(url).is_ok_and(|u| matches!(u.scheme(), "http" | "https") && u.has_host())
}

#[cfg(feature = "postgres")]
mod purge {
    use std::sync::Arc;
    use std::time::Duration;

    use jiff::SignedDuration;
    use seroni_core::background::LoopOptions;
    use seroni_core::{Boot, StartupError};
    use seroni_db::Db;
    use seroni_locks::{LeaseLength, LockGate, LockName, Locks};

    use super::problem;
    use crate::once::purge_once_before;
    use crate::settings::LogresSettingsDeclared;

    const LOOP_NAME: &str = "flowcatalyst-once-purge";
    const LOCK_NAME: LockName = LockName::of("fw-dispatch-once-purge");
    const LEASE: Duration = Duration::from_secs(5 * 60);

    pub(super) fn schedule(
        boot: &Boot,
        settings: &LogresSettingsDeclared,
        db: Db,
        locks: Option<&Locks>,
    ) -> Result<(), StartupError> {
        let failed =
            |e: String| StartupError::new(vec![problem("logres.receivers.once-purge-interval", e)]);
        let mut options =
            LoopOptions::every(boot.config().get(settings.receivers_once_purge_interval));
        if let Some(locks) = locks.filter(|l| l.default_lock().is_some()) {
            let lease = LeaseLength::new(LEASE).map_err(|e| failed(e.to_string()))?;
            let gate =
                LockGate::service(locks, &LOCK_NAME, lease).map_err(|e| failed(e.to_string()))?;
            options = options.gated_by(Arc::new(gate));
        }
        let retention =
            SignedDuration::try_from(boot.config().get(settings.receivers_once_retention))
                .unwrap_or(SignedDuration::MAX);
        let clock = boot.clock();
        boot.background()
            .spawn_loop(LOOP_NAME, options, move |_tick| {
                let (db, clock) = (db.clone(), Arc::clone(&clock));
                Box::pin(async move {
                    // a retention that reaches back before all time keeps every record
                    let Ok(before) = clock.now().checked_sub(retention) else {
                        return Ok(());
                    };
                    let rows = purge_once_before(&db, before).await.map_err(Box::new)?;
                    if rows > 0 {
                        tracing::info!(rows, "purged old records of dispatch jobs done once");
                    }
                    Ok(())
                })
            })
    }
}

/// The platform client and the receivers, built from the settings `logres.*`.
#[derive(Clone)]
pub struct Logres {
    client: Arc<PlatformClient>,
    receivers: Arc<Receivers>,
    receivers_enabled: bool,
    require_signature: bool,
    has_dispatch_secret: bool,
    has_jobs_secret: bool,
}

impl fmt::Debug for Logres {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Logres")
            .field("application", self.application())
            .field("enabled", &self.client.enabled())
            .field("receivers_enabled", &self.receivers_enabled)
            .finish_non_exhaustive()
    }
}

impl Logres {
    /// The platform client.
    #[must_use]
    pub const fn client(&self) -> &Arc<PlatformClient> {
        &self.client
    }

    /// The receivers, to register handlers on.
    #[must_use]
    pub const fn receivers(&self) -> &Arc<Receivers> {
        &self.receivers
    }

    /// This application's code on the platform.
    #[must_use]
    pub fn application(&self) -> &ApplicationCode {
        self.client.application()
    }

    /// What the catalog resolves the targets of the definitions against. Ask for it after the
    /// scheduled jobs' handlers are registered.
    #[must_use]
    pub fn job_targets(&self) -> JobTargetConfig {
        let receivers = self.receivers.config();
        JobTargetConfig {
            subscription_target_base_url: receivers.subscription_target_base_url.clone(),
            receivers_path: receivers.prefix.clone(),
            receivers_enabled: self.receivers_enabled,
            has_scheduled_job_handler: self.receivers.registered().has_jobs,
        }
    }

    /// Mounts the receivers that have handlers, once every handler is registered. With
    /// `logres.enabled` or `logres.receivers.enabled` false nothing is mounted; for the latter
    /// a warning says which handlers can never be called.
    ///
    /// # Errors
    ///
    /// A receiver with handlers and no signing secret while `logres.receivers.require-signature`
    /// is true, and a scheduled job that may need its overlap lock without
    /// [`LogresBuilder::with_locks`].
    pub fn mount(&self, router: &mut Router) -> Result<(), StartupError> {
        if !self.client.enabled() {
            return Ok(());
        }
        let registered = self.receivers.registered();
        if !self.receivers_enabled {
            if !registered.handlers.is_empty() {
                tracing::warn!(
                    handlers = registered.handlers.join(", "),
                    "logres.receivers.enabled is false: these handlers can never be called"
                );
            }
            return Ok(());
        }
        let mut problems = Vec::new();
        for (has_handlers, has_secret, key) in [
            (
                registered.has_dispatch,
                self.has_dispatch_secret,
                "logres.receivers.dispatch.signing-secret",
            ),
            (
                registered.has_jobs,
                self.has_jobs_secret,
                "logres.receivers.scheduled-jobs.signing-secret",
            ),
        ] {
            if self.require_signature && has_handlers && !has_secret {
                problems.push(problem(
                    key,
                    "required, here or as logres.receivers.signing-secret, by the registered \
                     handlers while logres.receivers.require-signature is true",
                ));
            }
        }
        if self.receivers.config().lock.is_none() && !registered.exclusive_jobs.is_empty() {
            problems.push(problem(
                "logres.receivers",
                format!(
                    "the scheduled jobs {} may need their overlap lock: give the builder the \
                     locks (with_locks), or register them always-concurrent",
                    registered.exclusive_jobs.join(", ")
                ),
            ));
        }
        if !problems.is_empty() {
            return Err(StartupError::new(problems));
        }
        if !self.require_signature && !registered.handlers.is_empty() {
            tracing::warn!(
                "logres.receivers.require-signature is false: anyone who can reach the receivers \
                 can run their handlers"
            );
        }
        self.receivers.mount(router);
        Ok(())
    }
}
