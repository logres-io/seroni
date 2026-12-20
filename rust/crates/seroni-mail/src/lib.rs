//! Outbound transactional mail (`docs/contracts/mail.md`, `docs/contracts/standalone.md` §4).
//!
//! Applications declare [`MailType`]s in code via [`MailModule`], build validated [`Mail`]
//! messages with [`Mail::builder`], and attach them to use-case plans via [`Mails::mail`] (or
//! send notifications outside use cases via [`Mails::send`] / [`Mails::send_alone`]).
//!
//! - In `platform` mode, `Mails` writes a `MAIL` row to `outbox_messages` for the FlowCatalyst
//!   platform to deliver.
//! - In `smtp` mode and `custom` mode, `Mails` writes no row and sends directly through a
//!   [`MailSender`] (SMTP is the built-in one; `custom` takes yours from
//!   [`MailBuildOptions::sender`]). A use case's mail is sent once the run has committed. **This
//!   is not durable**: a crash between the commit and the send, or a provider outage, loses the
//!   mail. For a mail that must not be lost, write a dispatch job in the use case and call
//!   [`Mails::send_alone`] from the job's handler, or use `platform`.
//! - In `log` mode (allowed only in `APP_ENV=local|test`), it logs each message after commit.
//!
//! Platform delivery outcomes (`platform:mail:*`) are decoded into [`MailOutcome`] and can be
//! wired onto a named dispatch endpoint via `seroni_logres::on_mail_outcomes`.

mod message;
mod mime;
mod module;
mod outcomes;
mod sender;
mod smtp;
pub mod testing;

pub use message::{
    Address, DEFAULT_REPEAT_WINDOW, InvalidMessageError, InvalidMessageReason, MAX_ADDRESS_LENGTH,
    MAX_BODY_BYTES, MAX_IDEMPOTENCY_KEY_BYTES, MAX_LOCAL_PART, MAX_NAME_LENGTH, MAX_RECIPIENTS,
    MAX_REFERENCE_CHARS, MAX_REPEAT_WINDOW, MAX_SUBJECT_LENGTH, Mail, MailBuilder, MailType, item,
};
pub use module::{
    MAIL_MODULE_ID, MailBuildOptions, MailDeclared, MailDriver, MailError, MailModule,
    MailTypeDefinition, MailTypeSyncRequest, Mails, check_mail_types_for_application,
    mail_type_sync_path, settings,
};
pub use outcomes::{
    MAIL_BOUNCED_EVENT, MAIL_COMPLAINED_EVENT, MAIL_DELIVERED_EVENT, MAIL_DROPPED_EVENT,
    MAIL_OUTCOME_EVENTS, MAIL_OUTCOME_PATTERN, MAIL_OUTCOMES_ENDPOINT, MAIL_SENT_EVENT,
    MAIL_TYPE_PAUSED_EVENT, MAIL_TYPE_RESUMED_EVENT, MailDeliveryOutcome, MailDropReason,
    MailOutcome, MailOutcomeParseError, MailOutcomesSubscription, mail_outcomes_subscription,
    mail_outcomes_subscription_code,
};
pub use sender::{MailItem, MailItemAddress, MailSendError, MailSender, SendFuture};
pub use smtp::SmtpTlsMode;
