//! The push module a service declares: its settings and its topic rules (push contract sections 1,
//! 6.3, 10 and 18).
//!
//! A service publishes push through the Logres push gateway and hosts no streams (owner ruling
//! 2026-12-18). The module therefore declares `push.driver` (its only value is `platform`),
//! `push.max-data-bytes` and `push.ticket.key`, claims no migrations, and builds [`Pushes`]. Every
//! other `push.*` setting of the push contract is a host setting: a service that sets one is not
//! refused, the value is ignored, and one warning line names the keys.

use seroni_core::config::{Key, Optional, Present, Setting, SettingHandle};
use seroni_core::{
    Boot, Declarations, Module, ModuleId, Problem, Secret, StartupError, config::Config,
};
use seroni_db::Databases;

use crate::pushes::Pushes;
use crate::tickets::TicketKeys;
use crate::topic::{MAX_DATA_BYTES, TopicRule, is_application};

/// The module id; it claims the configuration component `push`.
pub const MODULE_ID: ModuleId = ModuleId::of("push");

/// The only value of `push.driver` for a service.
pub const DRIVER_PLATFORM: &str = "platform";

/// What a start-up problem on `push.driver` says when it is set to a hosting driver.
pub const HOSTING_REFUSED: &str = "a service does not host push streams (ruling 2026-12-18): remove push.driver or set it to platform; the Logres push gateway delivers";

/// The declared settings of component `push`.
pub mod settings {
    use seroni_core::Secret;
    use seroni_core::config::{Key, Optional, Present, Setting};

    use super::DRIVER_PLATFORM;

    /// The default of [`MAX_DATA_BYTES`] (`16384`), the same value as
    /// [`crate::DEFAULT_MAX_DATA_BYTES`].
    const DEFAULT_MAX_DATA: u32 = 16_384;

    /// Where pushes go: `platform`, the only value, which is also the default.
    pub const DRIVER: Setting<String, Present> = Setting::new(
        Key::of("push.driver"),
        "Where pushes go: platform (the default and the only value): the service writes PUSH rows to its outbox and the Logres push gateway delivers them.",
    )
    .default(DRIVER_PLATFORM);

    /// Largest push data, in bytes of compact JSON (`1..=65536`).
    pub const MAX_DATA_BYTES: Setting<u32, Present> = Setting::new(
        Key::of("push.max-data-bytes"),
        "Largest push data, in bytes of JSON (1 to 65536).",
    )
    .default(DEFAULT_MAX_DATA);

    /// Ticket signing keys, the signing key first, then optionally the previous one.
    pub const TICKET_KEY: Setting<Secret, Present> = Setting::new(
        Key::of("push.ticket.key"),
        "Ticket signing keys: <kid>:<base64url of a 32-byte Ed25519 seed>, comma-separated, the current key first, then the previous one.",
    )
    .required();

    const IGNORED: &str = "Ignored: a service does not host push streams (ruling 2026-12-18); only the Logres push gateway reads it.";

    /// Host setting, ignored.
    pub const RETENTION: Setting<String, Optional> =
        Setting::new(Key::of("push.retention"), IGNORED);
    /// Host setting, ignored.
    pub const REDIS_INSTANCE: Setting<String, Optional> =
        Setting::new(Key::of("push.redis-instance"), IGNORED);
    /// Host setting, ignored.
    pub const MAX_TOPICS: Setting<String, Optional> =
        Setting::new(Key::of("push.max-topics"), IGNORED);
    /// Host setting, ignored.
    pub const RELAY_BATCH: Setting<String, Optional> =
        Setting::new(Key::of("push.relay.batch"), IGNORED);
    /// Host setting, ignored.
    pub const RELAY_INTERVAL: Setting<String, Optional> =
        Setting::new(Key::of("push.relay.interval"), IGNORED);
    /// Host setting, ignored.
    pub const RELAY_LEASE: Setting<String, Optional> =
        Setting::new(Key::of("push.relay.lease"), IGNORED);
    /// Host setting, ignored.
    pub const STREAM_BUFFER: Setting<String, Optional> =
        Setting::new(Key::of("push.stream.buffer"), IGNORED);
    /// Host setting, ignored.
    pub const STREAM_MAX_LIFETIME: Setting<String, Optional> =
        Setting::new(Key::of("push.stream.max-lifetime"), IGNORED);
    /// Host setting, ignored.
    pub const RECENT: Setting<String, Optional> = Setting::new(Key::of("push.recent"), IGNORED);
    /// Host setting, ignored.
    pub const MAX_STREAMS: Setting<String, Optional> =
        Setting::new(Key::of("push.max-streams"), IGNORED);
    /// Host setting, ignored.
    pub const MAX_STREAMS_PER_PRINCIPAL: Setting<String, Optional> =
        Setting::new(Key::of("push.max-streams-per-principal"), IGNORED);
    /// Host setting, ignored (a secret: its value is never read).
    pub const STREAM_SECRET: Setting<Secret, Optional> =
        Setting::new(Key::of("push.stream.secret"), IGNORED);
}

/// The push module: the application code and the topic rules the service declares. Register it
/// with [`seroni_core::AppBuilder::module`]; the returned [`PushDeclared`] builds [`Pushes`].
#[derive(Debug, Clone)]
pub struct PushModule {
    application: String,
    rules: Vec<TopicRule>,
    problems: Vec<String>,
}

impl PushModule {
    /// A module for the application with this code (the first segment of every topic and the
    /// `iss` of every ticket).
    #[must_use]
    pub fn new(application: impl Into<String>) -> Self {
        Self {
            application: application.into(),
            rules: Vec::new(),
            problems: Vec::new(),
        }
    }

    /// Declares a protected topic rule (push contract section 6.3): who may subscribe to the topics
    /// of `pattern`. A pattern with neither `{principal}` nor `requires` is a start-up problem,
    /// reported by [`PushDeclared::build`]; so is a first segment other than the application code.
    ///
    /// ```text
    /// PushModule::new("fulfil")
    ///     .topic("fulfil:order:{id}", &["fulfil:order:view"]) // any order of the stream's client
    ///     .topic("fulfil:user:{principal}", &[])               // only your own
    /// ```
    #[must_use]
    pub fn topic(self, pattern: &str, requires: &[&str]) -> Self {
        let rule = TopicRule::new(pattern, requires);
        self.add(rule)
    }

    /// Declares a deliberately public topic rule: anyone may subscribe, with or without
    /// credentials.
    #[must_use]
    pub fn public_topic(self, pattern: &str) -> Self {
        let rule = TopicRule::public(pattern);
        self.add(rule)
    }

    /// Declares a rule built elsewhere.
    #[must_use]
    pub fn rule(self, rule: TopicRule) -> Self {
        self.add(Ok(rule))
    }

    fn add(mut self, rule: Result<TopicRule, String>) -> Self {
        match rule {
            Ok(r) if r.application() != self.application => self.problems.push(format!(
                "push rule {}: the first segment must be the application code '{}'",
                r.pattern(),
                self.application
            )),
            Ok(r) if self.rules.iter().any(|x| x.pattern() == r.pattern()) => self
                .problems
                .push(format!("push rule {} is declared twice", r.pattern())),
            Ok(r) => self.rules.push(r),
            Err(e) => self.problems.push(e),
        }
        self
    }
}

/// The declared handles of the push module (what [`seroni_core::AppBuilder::module`] returns).
#[derive(Debug, Clone)]
pub struct PushDeclared {
    application: String,
    rules: Vec<TopicRule>,
    problems: Vec<String>,
    driver: SettingHandle<String, Present>,
    max_data: SettingHandle<u32, Present>,
    ticket_key: SettingHandle<Secret, Present>,
    ignored: Ignored,
}

#[derive(Debug, Clone)]
struct Ignored {
    plain: [(&'static str, SettingHandle<String, Optional>); 11],
    stream_secret: SettingHandle<Secret, Optional>,
}

impl Module for PushModule {
    type Declared = PushDeclared;

    fn id(&self) -> ModuleId {
        MODULE_ID
    }

    fn declare(self, d: &mut Declarations<'_>) -> PushDeclared {
        d.claim_component("push");
        let mut ignored = |s: Setting<String, Optional>| (s.key().as_str(), d.setting(s));
        let plain = [
            ignored(settings::RETENTION),
            ignored(settings::REDIS_INSTANCE),
            ignored(settings::MAX_TOPICS),
            ignored(settings::RELAY_BATCH),
            ignored(settings::RELAY_INTERVAL),
            ignored(settings::RELAY_LEASE),
            ignored(settings::STREAM_BUFFER),
            ignored(settings::STREAM_MAX_LIFETIME),
            ignored(settings::RECENT),
            ignored(settings::MAX_STREAMS),
            ignored(settings::MAX_STREAMS_PER_PRINCIPAL),
        ];
        PushDeclared {
            application: self.application,
            rules: self.rules,
            problems: self.problems,
            driver: d.setting(settings::DRIVER),
            max_data: d.setting(settings::MAX_DATA_BYTES),
            ticket_key: d.setting(settings::TICKET_KEY),
            ignored: Ignored {
                plain,
                stream_secret: d.setting(settings::STREAM_SECRET),
            },
        }
    }
}

impl PushDeclared {
    /// The application code.
    #[must_use]
    pub fn application(&self) -> &str {
        &self.application
    }

    /// Builds [`Pushes`] on the default database instance, reporting every start-up problem
    /// together: a rule that breaks the contract, `push.driver` set to a hosting driver,
    /// `push.max-data-bytes` out of range, a `push.ticket.key` that is not one or two Ed25519
    /// keys, no default database instance. Host settings that are set are ignored with one
    /// warning line naming them ([`Pushes::ignored_settings`]).
    ///
    /// # Errors
    ///
    /// [`StartupError`] listing the problems.
    pub fn build(&self, boot: &Boot, databases: &Databases) -> Result<Pushes, StartupError> {
        let cfg = boot.config();
        let mut problems: Vec<Problem> = Vec::new();
        let mut add = |key: Option<&str>, msg: String| {
            problems.push(Problem::new(Some(MODULE_ID.as_str()), key, msg));
        };

        if !is_application(&self.application) {
            add(
                None,
                format!(
                    "the application code '{}' must match [a-z][a-z0-9-]*",
                    self.application
                ),
            );
        }
        for p in &self.problems {
            add(None, p.clone());
        }

        let driver = cfg.get(self.driver);
        match driver.trim().to_ascii_lowercase().as_str() {
            DRIVER_PLATFORM => {}
            "postgres" | "redis" | "memory" => {
                add(Some("push.driver"), HOSTING_REFUSED.to_owned());
            }
            other => add(
                Some("push.driver"),
                format!("'{other}' is not a push driver; the only value is {DRIVER_PLATFORM}"),
            ),
        }

        let max_data = cfg.get(self.max_data) as usize;
        if !(1..=MAX_DATA_BYTES).contains(&max_data) {
            add(
                Some("push.max-data-bytes"),
                format!("must be from 1 to {MAX_DATA_BYTES}, was {max_data}"),
            );
        }

        let keys = match TicketKeys::parse(cfg.get(self.ticket_key).reveal()) {
            Ok(k) => Some(k),
            Err(e) => {
                add(Some("push.ticket.key"), e);
                None
            }
        };

        let db = match databases.require_default("the push module") {
            Ok(db) => Some(db.clone()),
            Err(e) => {
                problems.extend(e.problems().iter().cloned());
                None
            }
        };

        let (Some(keys), Some(db)) = (keys, db) else {
            return Err(StartupError::new(problems));
        };
        if !problems.is_empty() {
            return Err(StartupError::new(problems));
        }

        let ignored = self.ignored_set(cfg);
        if !ignored.is_empty() {
            tracing::warn!(
                keys = ignored.join(", "),
                "push: a service does not host push streams (ruling 2026-12-18), so these settings are ignored: {}",
                ignored.join(", ")
            );
        }

        Ok(Pushes::new(
            self.application.clone(),
            self.rules.clone(),
            keys,
            max_data,
            db,
            boot.clock(),
            boot.ids().clone(),
            ignored,
        ))
    }

    fn ignored_set(&self, cfg: &Config) -> Vec<&'static str> {
        let mut out: Vec<&'static str> = self
            .ignored
            .plain
            .iter()
            .filter(|(_, h)| cfg.find(*h).is_some())
            .map(|(k, _)| *k)
            .collect();
        if cfg.find(self.ignored.stream_secret).is_some() {
            out.push(Key::of("push.stream.secret").as_str());
        }
        out
    }
}
