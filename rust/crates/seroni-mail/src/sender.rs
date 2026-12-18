//! The one-method [`MailSender`] seam of the direct mail drivers (`mail.driver=smtp` and
//! `mail.driver=custom`) and the mail item document it is given (`docs/contracts/mail.md`
//! section 5; `docs/contracts/standalone.md` section 4).
//!
//! A sender is given exactly the document a `MAIL` outbox row carries under `mail.driver=platform`,
//! so a custom sender sees what the platform would have been sent. A direct driver is **not
//! durable**: the sender is called once the use case has committed, and a crash between the
//! commit and the send, or a provider outage, loses the mail. For a mail that must not be lost,
//! write a dispatch job in the use case and call [`crate::Mails::send_alone`] from the job's
//! handler (return its error so the job is delivered again), or use `mail.driver=platform`.

use std::fmt;
use std::future::Future;
use std::pin::Pin;

use serde::Deserialize;

/// The future a [`MailSender`] returns.
pub type SendFuture<'a> = Pin<Box<dyn Future<Output = Result<(), MailSendError>> + Send + 'a>>;

/// Sends one mail. Built in: SMTP (`mail.driver=smtp`). Your own goes to
/// [`crate::MailBuildOptions::sender`] with `mail.driver=custom`.
///
/// The error text is logged when a mail committed by a use case cannot be sent, so it must not
/// carry a recipient address or a credential.
pub trait MailSender: Send + Sync + 'static {
    /// Sends `item` or says why it could not.
    fn send<'a>(&'a self, item: &'a MailItem) -> SendFuture<'a>;
}

/// Why a [`MailSender`] could not send a mail. Never holds a recipient address or a credential.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct MailSendError(String);

impl MailSendError {
    /// A failure described by `message` (no recipient addresses, no credentials).
    #[must_use]
    pub fn new(message: impl Into<String>) -> Self {
        Self(message.into())
    }
}

impl From<String> for MailSendError {
    fn from(message: String) -> Self {
        Self(message)
    }
}

/// One recipient of a [`MailItem`].
#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailItemAddress {
    /// The e-mail address.
    pub address: String,
    /// The display name, when there is one.
    #[serde(default)]
    pub name: Option<String>,
}

impl fmt::Debug for MailItemAddress {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MailItemAddress")
            .field("address", &"[redacted]")
            .field("has_name", &self.name.is_some())
            .finish()
    }
}

/// The mail item document: what one `MAIL` outbox row carries (mail contract section 5), given to
/// a [`MailSender`]. Members absent from the document are `None` or empty.
#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailItem {
    /// The message id (TSID).
    #[serde(default)]
    pub id: String,
    /// The message type code.
    #[serde(default, rename = "type")]
    pub mail_type: String,
    /// The `to` recipients.
    #[serde(default)]
    pub to: Vec<MailItemAddress>,
    /// The `cc` recipients.
    #[serde(default)]
    pub cc: Vec<MailItemAddress>,
    /// The `bcc` recipients (in no header).
    #[serde(default)]
    pub bcc: Vec<MailItemAddress>,
    /// The sender identity code, when the message names one.
    #[serde(default)]
    pub sender: Option<String>,
    /// The `Reply-To` address.
    #[serde(default)]
    pub reply_to: Option<String>,
    /// The subject line.
    #[serde(default)]
    pub subject: String,
    /// The plain-text body.
    #[serde(default)]
    pub text: Option<String>,
    /// The HTML body.
    #[serde(default)]
    pub html: Option<String>,
    /// The application's own reference for correlating outcomes.
    #[serde(default)]
    pub reference: Option<String>,
    /// The correlation id of the run that wrote the message.
    #[serde(default)]
    pub correlation_id: String,
    /// The client code (absent for the platform client).
    #[serde(default)]
    pub client_code: Option<String>,
    /// The idempotency key, when the message has one.
    #[serde(default)]
    pub idempotency_key: Option<String>,
    /// The instant after which the mail must not be sent, as the document writes it.
    #[serde(default)]
    pub expires_at: Option<String>,
}

impl fmt::Debug for MailItem {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MailItem")
            .field("id", &self.id)
            .field("mail_type", &self.mail_type)
            .field(
                "recipients",
                &(self.to.len() + self.cc.len() + self.bcc.len()),
            )
            .field("reference", &self.reference)
            .finish_non_exhaustive()
    }
}
