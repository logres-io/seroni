//! Mail module declaration, `mail.driver` configuration, platform sync payload and [`Mails`]
//! service (mail contract sections 2, 4, 6 and 10).

use std::collections::HashSet;
use std::fmt;
use std::sync::Arc;

use jiff::SignedDuration;
use serde::{Deserialize, Serialize};
#[cfg(feature = "postgres")]
use seroni_core::Context;
use seroni_core::config::{ConfigEnum, Optional, Present, SettingHandle};
use seroni_core::metrics::Counter;
use seroni_core::{
    ApplicationCode, Boot, Declarations, Ids, Module, ModuleId, Problem, Secret, StartupError,
};
#[cfg(feature = "postgres")]
use seroni_db::{Db, Tx};
#[cfg(feature = "postgres")]
use seroni_usecase::{ModuleStep, OutboxItem, OutboxItemType, OutboxWorker, OutboxWriter};
#[cfg(feature = "postgres")]
use tracing::field;

#[cfg(feature = "postgres")]
use crate::message::{Address, InvalidMessageReason, Mail};
use crate::message::{InvalidMessageError, MAX_REPEAT_WINDOW, MailType, is_valid_type_code};
use crate::smtp::{SmtpConfig, SmtpTlsMode, contains_crlf, deliver_outbox_json};

/// The mail module's id and claimed configuration component (`"mail"`).
pub const MAIL_MODULE_ID: ModuleId = ModuleId::of("mail");

/// The configured value of `mail.driver` (mail contract section 6; standalone contract section 4).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MailDriver {
    /// Writes a `MAIL` row to `outbox_messages`; the platform delivers it.
    Platform,
    /// Writes a `MAIL` row to `outbox_messages`; the standalone outbox worker delivers it over SMTP.
    Smtp,
    /// Writes no outbox row and logs each message at INFO after commit (addresses, subject,
    /// plain-text body, and HTML byte length only). Refused outside `APP_ENV` `local` or `test`.
    Log,
}

impl MailDriver {
    /// Lower-case driver name (`"platform"`, `"smtp"`, or `"log"`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Platform => "platform",
            Self::Smtp => "smtp",
            Self::Log => "log",
        }
    }
}

impl fmt::Display for MailDriver {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl ConfigEnum for MailDriver {
    const VALUES: &'static [Self] = &[Self::Platform, Self::Smtp, Self::Log];

    fn name(self) -> &'static str {
        match self {
            Self::Platform => "PLATFORM",
            Self::Smtp => "SMTP",
            Self::Log => "LOG",
        }
    }
}

/// Settings declared by [`MailModule`].
pub mod settings {
    use seroni_core::Secret;
    use seroni_core::config::{Key, Optional, Present, Setting};

    use super::MailDriver;
    use crate::smtp::SmtpTlsMode;

    /// `mail.driver` (optional): defaults to `log` when `APP_ENV` is `local` or `test`,
    /// otherwise `platform`.
    pub const DRIVER: Setting<MailDriver, Optional> = Setting::new(
        Key::of("mail.driver"),
        "How mail is sent: platform (a MAIL row of the outbox, sent by the platform), smtp (a MAIL row of the outbox delivered directly over SMTP), or log (nothing is sent, each message is logged; only when APP_ENV is local or test). Default: log when APP_ENV is local or test, otherwise platform.",
    );

    /// `mail.smtp.host` (required when `mail.driver=smtp`).
    pub const SMTP_HOST: Setting<String, Optional> = Setting::new(
        Key::of("mail.smtp.host"),
        "SMTP server host name (required when mail.driver=smtp).",
    );

    /// `mail.smtp.port` (default `587`).
    pub const SMTP_PORT: Setting<u16, Present> = Setting::new(
        Key::of("mail.smtp.port"),
        "SMTP server TCP port (default 587).",
    )
    .default(587);

    /// `mail.smtp.from` (required when `mail.driver=smtp`).
    pub const SMTP_FROM: Setting<String, Optional> = Setting::new(
        Key::of("mail.smtp.from"),
        "Envelope and header From address used for SMTP delivery (required when mail.driver=smtp).",
    );

    /// `mail.smtp.username` (optional AUTH PLAIN username).
    pub const SMTP_USERNAME: Setting<String, Optional> = Setting::new(
        Key::of("mail.smtp.username"),
        "Optional SMTP AUTH PLAIN username.",
    );

    /// `mail.smtp.password` (optional secret AUTH PLAIN password).
    pub const SMTP_PASSWORD: Setting<Secret, Optional> = Setting::new(
        Key::of("mail.smtp.password"),
        "Optional SMTP AUTH PLAIN password.",
    );

    /// `mail.smtp.tls` (`starttls`, `tls`, or `none`; default `starttls`).
    pub const SMTP_TLS: Setting<SmtpTlsMode, Present> = Setting::new(
        Key::of("mail.smtp.tls"),
        "SMTP TLS mode: starttls (default), tls (implicit TLS), or none (plaintext, allowed only in local or test).",
    )
    .default(SmtpTlsMode::StartTls);
}

/// One message type entry in the platform mail-type sync payload
/// (`POST /api/applications/{app}/mail-types/sync`, mail contract section 15).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailTypeDefinition {
    /// `{application}:{subdomain}:{aggregate}:{message}`.
    pub code: String,
    /// Operator-facing name.
    pub name: String,
    /// Operator-facing description (omitted from JSON when absent/empty).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Default repeat window in whole seconds (`0` for off).
    pub repeat_window_seconds: i64,
}

/// Body sent to `POST /api/applications/{app}/mail-types/sync` (never with `removeUnlisted`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailTypeSyncRequest {
    /// Declared message types in declaration order.
    pub mail_types: Vec<MailTypeDefinition>,
}

/// Returns the platform definition-sync path for `app`'s mail types.
#[must_use]
pub fn mail_type_sync_path(app: &ApplicationCode) -> String {
    format!("/api/applications/{}/mail-types/sync", app.as_str())
}

/// Reports any declared message type whose first segment does not match `app`
/// (mail contract section 2).
#[must_use]
pub fn check_mail_types_for_application(types: &[MailType], app: &ApplicationCode) -> Vec<Problem> {
    let mut problems = Vec::new();
    for t in types {
        let first = t.code().split(':').next().unwrap_or("");
        if first != app.as_str() {
            problems.push(Problem::new(
                Some("flowcatalyst"),
                Some(t.code()),
                format!(
                    "mail type code must start with the application '{}'",
                    app.as_str()
                ),
            ));
        }
    }
    problems
}

fn build_definitions(types: &[MailType]) -> MailTypeSyncRequest {
    let mail_types = types
        .iter()
        .map(|t| {
            let desc = t.description();
            MailTypeDefinition {
                code: t.code().to_owned(),
                name: t.name().to_owned(),
                description: (!desc.is_empty()).then(|| desc.to_owned()),
                repeat_window_seconds: t.effective_repeat_window().as_secs(),
            }
        })
        .collect();
    MailTypeSyncRequest { mail_types }
}

/// Declares the `mail` module: claims component `"mail"`, declares `mail.driver`, and marks all
/// given [`MailType`]s as declared (mail contract sections 2 and 6).
#[derive(Debug, Clone, Default)]
pub struct MailModule {
    types: Vec<MailType>,
}

impl MailModule {
    /// Creates the mail module with the given message types.
    #[must_use]
    pub fn new(types: impl IntoIterator<Item = MailType>) -> Self {
        Self {
            types: types.into_iter().collect(),
        }
    }

    /// Creates an empty mail module (add types with [`Self::with_type`]).
    #[must_use]
    pub fn empty() -> Self {
        Self::default()
    }

    /// Adds a message type to this module declaration.
    #[must_use]
    pub fn with_type(mut self, mail_type: MailType) -> Self {
        self.types.push(mail_type);
        self
    }
}

/// Handle returned by [`seroni_core::AppBuilder::module`] for [`MailModule`].
#[derive(Debug, Clone)]
pub struct MailDeclared {
    driver: SettingHandle<MailDriver, Optional>,
    smtp_host: SettingHandle<String, Optional>,
    smtp_port: SettingHandle<u16, Present>,
    smtp_from: SettingHandle<String, Optional>,
    smtp_username: SettingHandle<String, Optional>,
    smtp_password: SettingHandle<Secret, Optional>,
    smtp_tls: SettingHandle<SmtpTlsMode, Present>,
    types: Vec<MailType>,
}

impl Module for MailModule {
    type Declared = MailDeclared;

    fn id(&self) -> ModuleId {
        MAIL_MODULE_ID
    }

    fn declare(self, d: &mut Declarations<'_>) -> MailDeclared {
        d.claim_component("mail");
        for t in &self.types {
            t.mark_declared();
        }
        MailDeclared {
            driver: d.setting(settings::DRIVER),
            smtp_host: d.setting(settings::SMTP_HOST),
            smtp_port: d.setting(settings::SMTP_PORT),
            smtp_from: d.setting(settings::SMTP_FROM),
            smtp_username: d.setting(settings::SMTP_USERNAME),
            smtp_password: d.setting(settings::SMTP_PASSWORD),
            smtp_tls: d.setting(settings::SMTP_TLS),
            types: self.types,
        }
    }
}

/// Options for [`MailDeclared::build`].
#[derive(Debug, Clone, Default)]
pub struct MailBuildOptions {
    application: Option<ApplicationCode>,
}

impl MailBuildOptions {
    /// Overrides the application code that every declared [`MailType`]'s first segment must match
    /// (defaults to `boot.name()`).
    #[must_use]
    pub fn application(mut self, code: ApplicationCode) -> Self {
        self.application = Some(code);
        self
    }
}

impl MailDeclared {
    /// The declared message types in declaration order.
    #[must_use]
    pub fn types(&self) -> &[MailType] {
        &self.types
    }

    /// Builds the platform definition-sync request payload (`POST /api/applications/{app}/mail-types/sync`).
    #[must_use]
    pub fn mail_type_definitions(&self) -> MailTypeSyncRequest {
        build_definitions(&self.types)
    }

    /// Builds the [`Mails`] service (mail contract sections 2 and 6).
    ///
    /// With `mail.driver=platform`, both `seroni_usecase::OutboxModule` (registered on `AppBuilder`)
    /// and `db` (`Some(&db)`) are required. With `mail.driver=log`, `db` is unused and `APP_ENV`
    /// must be `local` or `test`.
    ///
    /// # Errors
    ///
    /// Reports every start-up problem at once as a [`StartupError`]: malformed or foreign type
    /// codes, duplicate codes, blank names, repeat windows outside `0..=24h`, `mail.driver=log`
    /// outside `local`/`test`, or `mail.driver=platform` without the outbox and database.
    #[cfg(feature = "postgres")]
    pub fn build(
        &self,
        boot: &Boot,
        db: Option<&Db>,
        opts: MailBuildOptions,
    ) -> Result<Mails, StartupError> {
        let (driver, smtp, counter) = self.validate_and_resolve(boot, db.is_some(), &opts)?;
        let outbox = OutboxWriter::new(boot.ids().clone(), boot.clock());
        Ok(Mails {
            driver,
            smtp,
            ids: boot.ids().clone(),
            counter,
            types: Arc::from(self.types.clone()),
            outbox,
            db: db.cloned(),
        })
    }

    /// Builds the [`Mails`] service without PostgreSQL support (only `mail.driver=log` is
    /// available without the `postgres` feature).
    ///
    /// # Errors
    ///
    /// Reports every start-up problem at once as a [`StartupError`].
    #[cfg(not(feature = "postgres"))]
    pub fn build(&self, boot: &Boot, opts: MailBuildOptions) -> Result<Mails, StartupError> {
        let (driver, smtp, _counter) = self.validate_and_resolve(boot, false, &opts)?;
        Ok(Mails {
            driver,
            smtp,
            ids: boot.ids().clone(),
            types: Arc::from(self.types.clone()),
        })
    }

    fn validate_and_resolve(
        &self,
        boot: &Boot,
        has_db: bool,
        opts: &MailBuildOptions,
    ) -> Result<(MailDriver, Option<SmtpConfig>, Counter), StartupError> {
        let app_code = opts
            .application
            .as_ref()
            .map_or_else(|| boot.name().as_str(), ApplicationCode::as_str);

        let mut problems = Vec::new();
        let mut seen = HashSet::new();
        for t in &self.types {
            if let Some(msg) = type_problem(t, app_code) {
                let key = format!("type {}", t.code());
                problems.push(Problem::new(
                    Some(MAIL_MODULE_ID.as_str()),
                    Some(key.trim()),
                    msg,
                ));
                continue;
            }
            if !seen.insert(t.code().to_owned()) {
                let key = format!("type {}", t.code());
                problems.push(Problem::new(
                    Some(MAIL_MODULE_ID.as_str()),
                    Some(&key),
                    format!("two message types have the code '{}'", t.code()),
                ));
            }
        }

        let env = boot.config().environment();
        let is_local = env == "local" || env == "test";
        let driver = boot.config().find(self.driver).unwrap_or(if is_local {
            MailDriver::Log
        } else {
            MailDriver::Platform
        });

        let mut smtp_cfg = None;
        match driver {
            MailDriver::Log if !is_local => {
                problems.push(Problem::new(
                    Some(MAIL_MODULE_ID.as_str()),
                    Some("mail.driver"),
                    format!(
                        "log is allowed only when APP_ENV is local or test (it is '{env}'): a deployed service must not print mail to its log and send nothing"
                    ),
                ));
            }
            MailDriver::Platform => {
                let has_outbox = boot
                    .migration_sets()
                    .iter()
                    .any(|s| s.module().as_str() == "outbox");
                if !has_outbox || !has_db {
                    problems.push(Problem::new(
                        Some(MAIL_MODULE_ID.as_str()),
                        Some("mail.driver"),
                        "platform writes MAIL rows to the outbox: MailDeclared::build needs OutboxModule and the default database instance (with the postgres feature)",
                    ));
                }
            }
            MailDriver::Smtp => {
                let has_outbox = boot
                    .migration_sets()
                    .iter()
                    .any(|s| s.module().as_str() == "outbox");
                if !has_outbox || !has_db {
                    problems.push(Problem::new(
                        Some(MAIL_MODULE_ID.as_str()),
                        Some("mail.driver"),
                        "smtp writes MAIL rows to the outbox: MailDeclared::build needs OutboxModule and the default database instance (with the postgres feature)",
                    ));
                }
                let host = boot
                    .config()
                    .find(self.smtp_host)
                    .map(|s| s.trim().to_owned())
                    .unwrap_or_default();
                if host.is_empty() || contains_crlf(&host) {
                    problems.push(Problem::new(
                        Some(MAIL_MODULE_ID.as_str()),
                        Some("mail.smtp.host"),
                        "required when mail.driver is smtp",
                    ));
                }
                let port = boot.config().get(self.smtp_port);
                if port == 0 {
                    problems.push(Problem::new(
                        Some(MAIL_MODULE_ID.as_str()),
                        Some("mail.smtp.port"),
                        "must be between 1 and 65535",
                    ));
                }
                let from = boot
                    .config()
                    .find(self.smtp_from)
                    .map(|s| s.trim().to_owned())
                    .unwrap_or_default();
                if from.is_empty()
                    || !from.contains('@')
                    || from.chars().any(char::is_whitespace)
                    || contains_crlf(&from)
                {
                    problems.push(Problem::new(
                        Some(MAIL_MODULE_ID.as_str()),
                        Some("mail.smtp.from"),
                        "must be a valid email address when mail.driver is smtp",
                    ));
                }
                let tls = boot.config().get(self.smtp_tls);
                if tls == SmtpTlsMode::None && !is_local {
                    problems.push(Problem::new(
                        Some(MAIL_MODULE_ID.as_str()),
                        Some("mail.smtp.tls"),
                        format!(
                            "none (plaintext SMTP) is allowed only when APP_ENV is local or test (it is '{env}')"
                        ),
                    ));
                }
                let username = boot
                    .config()
                    .find(self.smtp_username)
                    .filter(|u| !u.is_empty());
                let password = boot.config().find(self.smtp_password);
                smtp_cfg = Some(SmtpConfig {
                    host,
                    port,
                    from,
                    username,
                    password,
                    tls,
                });
            }
            MailDriver::Log => {}
        }

        let counter = match boot.metrics().counter(
            "fw_mail_messages_total",
            "Mails written, by message type (the log driver counts too).",
            &["type"],
        ) {
            Ok(c) => Some(c),
            Err(e) => {
                problems.push(Problem::new(
                    Some(MAIL_MODULE_ID.as_str()),
                    None,
                    e.to_string(),
                ));
                None
            }
        };

        if !problems.is_empty() {
            return Err(StartupError::new(problems));
        }
        let Some(counter) = counter else {
            return Err(StartupError::of(
                Some(MAIL_MODULE_ID.as_str()),
                None,
                "failed to register fw_mail_messages_total metric",
            ));
        };

        if driver == MailDriver::Log {
            tracing::info!("mail: mail.driver is log: no mail is sent, each message is logged");
        }

        Ok((driver, smtp_cfg, counter))
    }
}

fn type_problem(t: &MailType, app_code: &str) -> Option<String> {
    if !is_valid_type_code(t.code()) {
        return Some(
            "the code must be {application}:{subdomain}:{aggregate}:{message}, four segments matching [a-z][a-z0-9-]*".to_owned(),
        );
    }
    let first = t.code().split(':').next().unwrap_or("");
    if first != app_code {
        return Some(format!(
            "the code must start with the application's code '{app_code}'"
        ));
    }
    if t.name().trim().is_empty() {
        return Some("the name is blank".to_owned());
    }
    let w = t.effective_repeat_window();
    if w < SignedDuration::ZERO || w > MAX_REPEAT_WINDOW {
        return Some("the repeat window must be 0 (off) to 24h".to_owned());
    }
    None
}

/// Errors returned by [`Mails`] operations.
#[derive(Debug, thiserror::Error)]
pub enum MailError {
    /// The message failed validation or its type was not declared on this application.
    #[error(transparent)]
    InvalidMessage(#[from] InvalidMessageError),
    /// Outbox or database failure (never contains recipient PII).
    #[error("mail: outbox write failed: {0}")]
    Outbox(String),
}

/// Built mail service: produces use-case plan steps ([`Mails::mail`]) and sends notifications
/// outside use cases ([`Mails::send`], [`Mails::send_alone`]).
#[derive(Clone)]
pub struct Mails {
    driver: MailDriver,
    smtp: Option<SmtpConfig>,
    ids: Ids,
    #[cfg(feature = "postgres")]
    counter: Counter,
    types: Arc<[MailType]>,
    #[cfg(feature = "postgres")]
    outbox: OutboxWriter,
    #[cfg(feature = "postgres")]
    db: Option<Db>,
}

impl fmt::Debug for Mails {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Mails")
            .field("driver", &self.driver)
            .field("types", &self.types.len())
            .finish_non_exhaustive()
    }
}

impl Mails {
    /// The active mail driver.
    #[must_use]
    pub const fn driver(&self) -> MailDriver {
        self.driver
    }

    /// The declared message types in declaration order.
    #[must_use]
    pub fn types(&self) -> &[MailType] {
        &self.types
    }

    /// Builds the platform definition-sync payload (`POST /api/applications/{app}/mail-types/sync`).
    #[must_use]
    pub fn mail_type_definitions(&self) -> MailTypeSyncRequest {
        build_definitions(&self.types)
    }

    /// Generates a new TSID for a message.
    #[must_use]
    pub fn generate_id(&self) -> String {
        self.ids.generate()
    }

    /// Delivers one serialized `MAIL` outbox JSON payload over SMTP (`mail.driver=smtp`).
    ///
    /// # Errors
    ///
    /// Returns an error if `mail.driver` is not `smtp`, the payload is malformed, or SMTP delivery
    /// fails. Errors never contain recipient addresses or SMTP credentials.
    pub async fn deliver_outbox_item(&self, payload_json: &str) -> Result<(), String> {
        let Some(cfg) = &self.smtp else {
            return Err("mail: deliver_outbox_item requires mail.driver=smtp".to_owned());
        };
        deliver_outbox_json(cfg, payload_json).await
    }

    /// Wires standalone SMTP delivery onto `worker` (`docs/contracts/standalone.md` §4).
    ///
    /// - With [`MailDriver::Smtp`]: registers [`Self::deliver_outbox_item`] via `worker.on_mail`.
    /// - With [`MailDriver::Log`]: no-op.
    /// - With [`MailDriver::Platform`]: returns [`StartupError`] so standalone delivery is never
    ///   wired alongside platform mail delivery.
    ///
    /// # Errors
    ///
    /// Returns [`StartupError`] when `mail.driver` is `platform` or `worker` already has a mail
    /// handler registered.
    #[cfg(feature = "postgres")]
    pub fn serve_with_outbox(&self, worker: &OutboxWorker) -> Result<(), StartupError> {
        match self.driver {
            MailDriver::Log => Ok(()),
            MailDriver::Platform => Err(StartupError::of(
                Some(MAIL_MODULE_ID.as_str()),
                Some("serve_with_outbox"),
                "mail.driver is platform; serve_with_outbox is for standalone SMTP delivery (mail.driver=smtp)",
            )),
            MailDriver::Smtp => {
                let mails = self.clone();
                worker
                    .on_mail(Arc::new(move |payload| {
                        let mails = mails.clone();
                        Box::pin(async move { mails.deliver_outbox_item(&payload).await })
                    }))
                    .map_err(|msg| {
                        StartupError::of(
                            Some(MAIL_MODULE_ID.as_str()),
                            Some("serve_with_outbox"),
                            msg,
                        )
                    })
            }
        }
    }

    #[cfg(feature = "postgres")]
    fn check_declared(&self, mail: &Mail) -> Result<(), MailError> {
        let found = self.types.iter().any(|t| t.same_identity(mail.mail_type()));
        if !found {
            return Err(MailError::InvalidMessage(InvalidMessageError::new(
                InvalidMessageReason::TypeNotDeclared,
                format!(
                    "the message type {:?} was not declared on this application: give it to MailModule",
                    mail.mail_type().code()
                ),
            )));
        }
        Ok(())
    }

    /// Returns a [`ModuleStep`] that sends `mail` atomically with a use case's plan
    /// (mail contract section 4).
    ///
    /// - With [`MailDriver::Platform`]: writes a `MAIL` row to `outbox_messages` in plan order
    ///   inside the attempt's transaction (`ModuleStep::item`), then counts
    ///   (`fw_mail_messages_total{type}`) and logs metadata (id, type, client, recipient count —
    ///   never addresses, subject or bodies) once the transaction commits
    ///   (`ModuleStep::after_commit`).
    /// - With [`MailDriver::Log`]: writes no row; after commit, increments the counter and logs
    ///   the message at INFO (with HTML byte length only, never HTML content).
    ///
    /// Call this inside `UseCase::execute`: a retried attempt gets a fresh TSID for its own row.
    /// Correlate delivery outcomes by [`Mail::reference`].
    ///
    /// # Errors
    ///
    /// Returns [`MailError::InvalidMessage`] with [`InvalidMessageReason::TypeNotDeclared`] when
    /// `mail`'s type was not declared on this `Mails` instance.
    #[cfg(feature = "postgres")]
    pub fn mail(&self, cx: &Context, mail: Mail) -> Result<ModuleStep<'_>, MailError> {
        self.check_declared(&mail)?;
        let id = self.ids.generate();
        let report_data = ReportData::new(self.driver, cx, id.clone(), &mail);
        let counter = self.counter.clone();
        let after_commit = ModuleStep::after_commit(move || {
            report_data.record_and_log(&counter);
        });
        match self.driver {
            MailDriver::Log => Ok(after_commit),
            MailDriver::Platform | MailDriver::Smtp => {
                let payload = mail.item_json(cx, &id);
                let item = OutboxItem::new(OutboxItemType::Mail, id, payload);
                Ok(ModuleStep::steps([ModuleStep::item(item), after_commit]))
            }
        }
    }

    /// Sends `mail` inside a caller-owned transaction (mail contract section 4), for a receiver
    /// that only notifies. A use case should use [`Self::mail`] instead.
    ///
    /// With [`MailDriver::Platform`], writes the `MAIL` row via [`OutboxWriter::write_item`].
    /// Counts and logs when written (since this method cannot observe the caller's commit).
    ///
    /// # Errors
    ///
    /// Returns [`MailError::InvalidMessage`] if the type was not declared on this `Mails`
    /// instance, or [`MailError::Outbox`] on database failure.
    #[cfg(feature = "postgres")]
    pub async fn send(&self, tx: &mut Tx, cx: &Context, mail: Mail) -> Result<(), MailError> {
        self.check_declared(&mail)?;
        let id = self.ids.generate();
        let report_data = ReportData::new(self.driver, cx, id.clone(), &mail);
        if matches!(self.driver, MailDriver::Platform | MailDriver::Smtp) {
            let payload = mail.item_json(cx, &id);
            let item = OutboxItem::new(OutboxItemType::Mail, id, payload);
            self.outbox
                .write_item(tx, cx, &item)
                .await
                .map_err(|e| MailError::Outbox(e.to_string()))?;
        }
        report_data.record_and_log(&self.counter);
        Ok(())
    }

    /// Sends `mail` in its own `READ COMMITTED` transaction on the default database instance
    /// (with [`MailDriver::Log`], opens no transaction and writes nothing). Counts and logs once
    /// committed.
    ///
    /// # Errors
    ///
    /// Returns [`MailError::InvalidMessage`] if the type was not declared on this `Mails`
    /// instance, or [`MailError::Outbox`] on database failure.
    #[cfg(feature = "postgres")]
    pub async fn send_alone(&self, cx: &Context, mail: Mail) -> Result<(), MailError> {
        self.check_declared(&mail)?;
        let id = self.ids.generate();
        let report_data = ReportData::new(self.driver, cx, id.clone(), &mail);
        if matches!(self.driver, MailDriver::Platform | MailDriver::Smtp) {
            let Some(ref db) = self.db else {
                return Err(MailError::Outbox(
                    "outbox mail driver has no database configured".to_owned(),
                ));
            };
            let payload = mail.item_json(cx, &id);
            let item = OutboxItem::new(OutboxItemType::Mail, id, payload);
            let mut tx = db
                .begin_read_committed()
                .await
                .map_err(|e| MailError::Outbox(e.to_string()))?;
            self.outbox
                .write_item(&mut tx, cx, &item)
                .await
                .map_err(|e| MailError::Outbox(e.to_string()))?;
            tx.commit()
                .await
                .map_err(|e| MailError::Outbox(e.to_string()))?;
        }
        report_data.record_and_log(&self.counter);
        Ok(())
    }
}

/// Captures only what the active driver is permitted to log after commit.
#[cfg(feature = "postgres")]
enum ReportData {
    /// Platform driver: never holds addresses, subject, or bodies.
    Platform {
        mail_id: String,
        mail_type: String,
        client: String,
        recipients: usize,
    },
    /// Log driver (local/test only): holds addresses, subject, plain-text body, and HTML byte
    /// length (never HTML content).
    Log {
        mail_id: String,
        mail_type: String,
        client: String,
        to: String,
        cc: Option<String>,
        bcc: Option<String>,
        subject: String,
        text: String,
        html_bytes: usize,
    },
}

#[cfg(feature = "postgres")]
impl ReportData {
    fn new(driver: MailDriver, cx: &Context, mail_id: String, mail: &Mail) -> Self {
        let mail_type = mail.mail_type().code().to_owned();
        let client = cx.client().as_str().to_owned();
        match driver {
            MailDriver::Platform | MailDriver::Smtp => Self::Platform {
                mail_id,
                mail_type,
                client,
                recipients: mail.recipient_count(),
            },
            MailDriver::Log => Self::Log {
                mail_id,
                mail_type,
                client,
                to: address_list(mail.to()),
                cc: (!mail.cc().is_empty()).then(|| address_list(mail.cc())),
                bcc: (!mail.bcc().is_empty()).then(|| address_list(mail.bcc())),
                subject: mail.subject().to_owned(),
                text: mail.text().unwrap_or("").to_owned(),
                html_bytes: mail.html().map_or(0, str::len),
            },
        }
    }

    fn record_and_log(self, counter: &Counter) {
        match self {
            Self::Platform {
                mail_id,
                mail_type,
                client,
                recipients,
            } => {
                if let Ok(series) = counter.labels(&[&mail_type]) {
                    series.inc();
                }
                tracing::info!(
                    mail_id = %mail_id,
                    mail_type = %mail_type,
                    client = %client,
                    recipients = recipients,
                    "mail written to the outbox"
                );
            }
            Self::Log {
                mail_id,
                mail_type,
                client,
                to,
                cc,
                bcc,
                subject,
                text,
                html_bytes,
            } => {
                if let Ok(series) = counter.labels(&[&mail_type]) {
                    series.inc();
                }
                tracing::info!(
                    mail_id = %mail_id,
                    mail_type = %mail_type,
                    client = %client,
                    to = %to,
                    cc = cc.as_deref().map(field::display),
                    bcc = bcc.as_deref().map(field::display),
                    subject = %subject,
                    text = %text,
                    html_bytes = html_bytes,
                    "mail not sent (mail.driver=log)"
                );
            }
        }
    }
}

#[cfg(feature = "postgres")]
fn address_list(list: &[Address]) -> String {
    let mut out = String::new();
    for (i, addr) in list.iter().enumerate() {
        if i > 0 {
            out.push_str(", ");
        }
        out.push_str(addr.address());
    }
    out
}
