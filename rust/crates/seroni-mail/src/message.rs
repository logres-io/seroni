//! Message types, addresses, validated messages and batch-item serialization
//! (mail contract sections 2, 3 and 5).

use std::fmt;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use jiff::{SignedDuration, Timestamp};
use seroni_core::{Context, instant_text};

/// Default repeat window for a [`MailType`] when none is explicitly set (10 minutes;
/// mail contract section 2).
pub const DEFAULT_REPEAT_WINDOW: SignedDuration = SignedDuration::from_mins(10);

/// Maximum allowed repeat window for a [`MailType`] (24 hours; mail contract section 2).
pub const MAX_REPEAT_WINDOW: SignedDuration = SignedDuration::from_hours(24);

/// Maximum total recipients across `to`, `cc` and `bcc` (mail contract section 3).
pub const MAX_RECIPIENTS: usize = 50;

/// Maximum ASCII length of an e-mail address (mail contract section 3).
pub const MAX_ADDRESS_LENGTH: usize = 254;

/// Maximum ASCII length of the local part before `@` (mail contract section 3).
pub const MAX_LOCAL_PART: usize = 64;

/// Maximum Unicode scalar count of a display name (mail contract section 3).
pub const MAX_NAME_LENGTH: usize = 100;

/// Maximum Unicode scalar count of a subject (mail contract section 3).
pub const MAX_SUBJECT_LENGTH: usize = 255;

/// Maximum combined UTF-8 byte length of `text` and `html` bodies (256 KiB; mail contract
/// section 3).
pub const MAX_BODY_BYTES: usize = 256 * 1024;

/// Maximum Unicode scalar count of a reference (mail contract section 3).
pub const MAX_REFERENCE_CHARS: usize = 255;

/// Maximum UTF-8 byte length of an idempotency key (mail contract section 3).
pub const MAX_IDEMPOTENCY_KEY_BYTES: usize = 100;

/// Seconds since Unix epoch of `0001-01-01T00:00:00Z` (Go's zero `time.Time`, refused as
/// `INVALID_EXPIRES_AT` in `conformance/mail/messages.json`).
const ZERO_INSTANT_SECOND: i64 = -62_135_596_800;

/// Lower-case query parameter markers of an S3 presigned URL (AWS SigV4 and SigV2).
const PRESIGN_MARKS: [&[u8]; 3] = [
    b"x-amz-signature=",
    b"x-amz-credential=",
    b"awsaccesskeyid=",
];

/// Why [`MailBuilder::build`] or [`crate::Mails`] refused a message (mail contract section 3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum InvalidMessageReason {
    /// The message type was not declared through [`crate::MailModule`].
    TypeNotDeclared,
    /// No `to` recipient was given.
    NoRecipient,
    /// More than 50 recipients across `to`, `cc` and `bcc`.
    TooManyRecipients,
    /// A recipient or `replyTo` address breaks the contract's address rule.
    InvalidAddress,
    /// A display name is longer than 100 characters or contains a control character.
    InvalidName,
    /// A carriage return or line feed in an address, display name, subject or reference.
    HeaderInjection,
    /// A sender code is empty or does not match `[a-z][a-z0-9-]*`.
    InvalidSender,
    /// The subject is empty, longer than 255 characters or contains a control character.
    InvalidSubject,
    /// Neither a `text` nor an `html` body was given.
    NoBody,
    /// The combined UTF-8 byte length of `text` and `html` exceeds 256 KiB.
    BodyTooLarge,
    /// A body is not valid UTF-8.
    InvalidBody,
    /// A body carries an S3 presigned URL (mail contract section 11).
    SignedUrl,
    /// A reference is empty or longer than 255 characters.
    InvalidReference,
    /// An idempotency key is blank or longer than 100 UTF-8 bytes.
    InvalidIdempotencyKey,
    /// `expiresAt` is missing/null when explicitly set, or the zero instant `0001-01-01T00:00:00Z`.
    InvalidExpiresAt,
}

impl InvalidMessageReason {
    /// The contract's UPPER_SNAKE reason code (matching `conformance/mail/messages.json`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::TypeNotDeclared => "TYPE_NOT_DECLARED",
            Self::NoRecipient => "NO_RECIPIENT",
            Self::TooManyRecipients => "TOO_MANY_RECIPIENTS",
            Self::InvalidAddress => "INVALID_ADDRESS",
            Self::InvalidName => "INVALID_NAME",
            Self::HeaderInjection => "HEADER_INJECTION",
            Self::InvalidSender => "INVALID_SENDER",
            Self::InvalidSubject => "INVALID_SUBJECT",
            Self::NoBody => "NO_BODY",
            Self::BodyTooLarge => "BODY_TOO_LARGE",
            Self::InvalidBody => "INVALID_BODY",
            Self::SignedUrl => "SIGNED_URL",
            Self::InvalidReference => "INVALID_REFERENCE",
            Self::InvalidIdempotencyKey => "INVALID_IDEMPOTENCY_KEY",
            Self::InvalidExpiresAt => "INVALID_EXPIRES_AT",
        }
    }
}

impl fmt::Display for InvalidMessageReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// A message that violates mail contract section 3.
///
/// The error message names the field and rule, never any recipient address, display name,
/// subject or body value.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("mail: {reason}: {message}")]
pub struct InvalidMessageError {
    reason: InvalidMessageReason,
    message: String,
}

impl InvalidMessageError {
    pub(crate) fn new(reason: InvalidMessageReason, message: impl Into<String>) -> Self {
        Self {
            reason,
            message: message.into(),
        }
    }

    /// The machine-readable refusal reason.
    #[must_use]
    pub const fn reason(&self) -> InvalidMessageReason {
        self.reason
    }

    /// The human-readable explanation (names the field, never its value).
    #[must_use]
    pub fn message(&self) -> &str {
        &self.message
    }
}

struct MailTypeInner {
    code: String,
    name: String,
    description: String,
    repeat_window: Option<SignedDuration>,
    declared: AtomicBool,
}

/// A declared message type (`{application}:{subdomain}:{aggregate}:{message}`, mail contract
/// section 2).
///
/// Create once with [`MailType::new`] (optionally calling [`MailType::with_repeat_window`]) and
/// give a clone to [`crate::MailModule`]. Cloning shares identity: declaring the clone declares
/// the type, while a separate [`MailType::new`] with the same code remains undeclared until
/// declared itself.
#[derive(Clone)]
pub struct MailType {
    inner: Arc<MailTypeInner>,
}

impl PartialEq for MailType {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.inner, &other.inner)
    }
}

impl Eq for MailType {}

impl fmt::Debug for MailType {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MailType")
            .field("code", &self.inner.code)
            .field("name", &self.inner.name)
            .field("repeat_window", &self.inner.repeat_window)
            .field("declared", &self.is_declared())
            .finish()
    }
}

impl MailType {
    /// Creates a new message type with the default repeat window ([`DEFAULT_REPEAT_WINDOW`], 10m).
    ///
    /// Pass it to [`crate::MailModule`] before building messages of it; malformed codes, blank
    /// names or out-of-range repeat windows are reported together at start-up when building
    /// [`crate::Mails`].
    #[must_use]
    pub fn new(
        code: impl Into<String>,
        name: impl Into<String>,
        description: impl Into<String>,
    ) -> Self {
        Self {
            inner: Arc::new(MailTypeInner {
                code: code.into(),
                name: name.into(),
                description: description.into(),
                repeat_window: None,
                declared: AtomicBool::new(false),
            }),
        }
    }

    /// Returns a new [`MailType`] with an explicit repeat window (`0` turns repeat protection off;
    /// at most [`MAX_REPEAT_WINDOW`], 24h). Call this before declaring the type.
    #[must_use]
    pub fn with_repeat_window(&self, window: SignedDuration) -> Self {
        Self {
            inner: Arc::new(MailTypeInner {
                code: self.inner.code.clone(),
                name: self.inner.name.clone(),
                description: self.inner.description.clone(),
                repeat_window: Some(window),
                declared: AtomicBool::new(false),
            }),
        }
    }

    /// The message type code (`{application}:{subdomain}:{aggregate}:{message}`).
    #[must_use]
    pub fn code(&self) -> &str {
        &self.inner.code
    }

    /// The display name for operator pages.
    #[must_use]
    pub fn name(&self) -> &str {
        &self.inner.name
    }

    /// The description for operator pages (may be empty).
    #[must_use]
    pub fn description(&self) -> &str {
        &self.inner.description
    }

    /// The explicitly configured repeat window, or `None` when using [`DEFAULT_REPEAT_WINDOW`].
    #[must_use]
    pub fn repeat_window(&self) -> Option<SignedDuration> {
        self.inner.repeat_window
    }

    /// The effective repeat window: the explicit value if set, else [`DEFAULT_REPEAT_WINDOW`].
    #[must_use]
    pub fn effective_repeat_window(&self) -> SignedDuration {
        self.inner.repeat_window.unwrap_or(DEFAULT_REPEAT_WINDOW)
    }

    /// Whether this type has been given to [`crate::MailModule`].
    #[must_use]
    pub fn is_declared(&self) -> bool {
        self.inner.declared.load(Ordering::Acquire)
    }

    pub(crate) fn mark_declared(&self) {
        self.inner.declared.store(true, Ordering::Release);
    }

    #[cfg(feature = "postgres")]
    pub(crate) fn same_identity(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.inner, &other.inner)
    }
}

/// Checks whether `code` matches the four-segment grammar
/// `{application}:{subdomain}:{aggregate}:{message}`, each segment `[a-z][a-z0-9-]*`.
pub(crate) fn is_valid_type_code(code: &str) -> bool {
    let mut count = 0usize;
    for seg in code.split(':') {
        count += 1;
        if !is_lower_segment(seg) {
            return false;
        }
    }
    count == 4
}

/// Checks whether `s` matches `[a-z][a-z0-9-]*`.
pub(crate) fn is_lower_segment(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty()
        && b[0].is_ascii_lowercase()
        && b[1..]
            .iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

/// A recipient address and optional display name (mail contract section 3).
#[derive(Clone, PartialEq, Eq)]
pub struct Address {
    address: String,
    name: Option<String>,
}

impl fmt::Debug for Address {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Address")
            .field("address", &"[redacted]")
            .field("has_name", &self.name.is_some())
            .finish()
    }
}

impl Address {
    /// An address without a display name.
    #[must_use]
    pub fn new(address: impl Into<String>) -> Self {
        Self {
            address: address.into(),
            name: None,
        }
    }

    /// An address with a display name (an empty name is treated as absent).
    #[must_use]
    pub fn named(address: impl Into<String>, name: impl Into<String>) -> Self {
        let name = name.into();
        Self {
            address: address.into(),
            name: (!name.is_empty()).then_some(name),
        }
    }

    /// The e-mail address.
    #[must_use]
    pub fn address(&self) -> &str {
        &self.address
    }

    /// The optional display name.
    #[must_use]
    pub fn name(&self) -> Option<&str> {
        self.name.as_deref()
    }
}

/// A validated outbound mail message (mail contract section 3).
///
/// Built with [`Mail::builder`]. `Debug` redacts recipient addresses, subject and bodies so PII is
/// not accidentally logged.
#[derive(Clone, PartialEq, Eq)]
pub struct Mail {
    mail_type: MailType,
    to: Vec<Address>,
    cc: Vec<Address>,
    bcc: Vec<Address>,
    sender: Option<String>,
    reply_to: Option<String>,
    subject: String,
    text: Option<String>,
    html: Option<String>,
    reference: Option<String>,
    idempotency_key: Option<String>,
    expires_at: Option<Timestamp>,
}

impl fmt::Debug for Mail {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Mail")
            .field("type", &self.mail_type.code())
            .field("recipients", &self.recipient_count())
            .field("sender", &self.sender)
            .field("has_text", &self.text.is_some())
            .field("has_html", &self.html.is_some())
            .field("reference", &self.reference)
            .finish()
    }
}

impl Mail {
    /// Starts building a mail of `mail_type`.
    #[must_use]
    pub fn builder(mail_type: MailType) -> MailBuilder {
        MailBuilder {
            mail_type,
            to: Vec::new(),
            cc: Vec::new(),
            bcc: Vec::new(),
            sender: None,
            reply_to: None,
            subject: None,
            text: None,
            html: None,
            reference: None,
            idempotency_key: None,
            expires_at: ExpiryInput::Unset,
        }
    }

    /// The message type.
    #[must_use]
    pub fn mail_type(&self) -> &MailType {
        &self.mail_type
    }

    /// The `to` recipients.
    #[must_use]
    pub fn to(&self) -> &[Address] {
        &self.to
    }

    /// The `cc` recipients.
    #[must_use]
    pub fn cc(&self) -> &[Address] {
        &self.cc
    }

    /// The `bcc` recipients.
    #[must_use]
    pub fn bcc(&self) -> &[Address] {
        &self.bcc
    }

    /// Total number of recipients across `to`, `cc` and `bcc`.
    #[must_use]
    pub fn recipient_count(&self) -> usize {
        self.to.len() + self.cc.len() + self.bcc.len()
    }

    /// Optional sender identity code.
    #[must_use]
    pub fn sender(&self) -> Option<&str> {
        self.sender.as_deref()
    }

    /// Optional reply-to address.
    #[must_use]
    pub fn reply_to(&self) -> Option<&str> {
        self.reply_to.as_deref()
    }

    /// The subject line.
    #[must_use]
    pub fn subject(&self) -> &str {
        &self.subject
    }

    /// Optional plain-text body.
    #[must_use]
    pub fn text(&self) -> Option<&str> {
        self.text.as_deref()
    }

    /// Optional HTML body.
    #[must_use]
    pub fn html(&self) -> Option<&str> {
        self.html.as_deref()
    }

    /// Optional application reference.
    #[must_use]
    pub fn reference(&self) -> Option<&str> {
        self.reference.as_deref()
    }

    /// Optional idempotency key.
    #[must_use]
    pub fn idempotency_key(&self) -> Option<&str> {
        self.idempotency_key.as_deref()
    }

    /// Optional expiry instant.
    #[must_use]
    pub fn expires_at(&self) -> Option<Timestamp> {
        self.expires_at
    }

    /// Serializes this message as the `MAIL` outbox batch item JSON for `ctx` and `id`
    /// (mail contract section 5), with exact contract field order and Jackson upper-case hex
    /// control-character escaping.
    #[must_use]
    pub fn item_json(&self, ctx: &Context, id: &str) -> String {
        item(ctx, id, self)
    }
}

#[derive(Debug, Clone, Copy)]
enum ExpiryInput {
    Unset,
    Null,
    Set(Timestamp),
}

/// Builder for [`Mail`]; [`MailBuilder::build`] validates every rule of mail contract section 3.
#[derive(Clone)]
pub struct MailBuilder {
    mail_type: MailType,
    to: Vec<Address>,
    cc: Vec<Address>,
    bcc: Vec<Address>,
    sender: Option<String>,
    reply_to: Option<String>,
    subject: Option<String>,
    text: Option<String>,
    html: Option<String>,
    reference: Option<String>,
    idempotency_key: Option<String>,
    expires_at: ExpiryInput,
}

impl fmt::Debug for MailBuilder {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MailBuilder")
            .field("type", &self.mail_type.code())
            .field("to_count", &self.to.len())
            .field("cc_count", &self.cc.len())
            .field("bcc_count", &self.bcc.len())
            .finish_non_exhaustive()
    }
}

impl MailBuilder {
    /// Adds one `to` recipient. A message requires at least one.
    #[must_use]
    pub fn to(mut self, address: Address) -> Self {
        self.to.push(address);
        self
    }

    /// Adds multiple `to` recipients.
    #[must_use]
    pub fn to_all(mut self, addresses: impl IntoIterator<Item = Address>) -> Self {
        self.to.extend(addresses);
        self
    }

    /// Adds one `cc` recipient.
    #[must_use]
    pub fn cc(mut self, address: Address) -> Self {
        self.cc.push(address);
        self
    }

    /// Adds multiple `cc` recipients.
    #[must_use]
    pub fn cc_all(mut self, addresses: impl IntoIterator<Item = Address>) -> Self {
        self.cc.extend(addresses);
        self
    }

    /// Adds one `bcc` recipient.
    #[must_use]
    pub fn bcc(mut self, address: Address) -> Self {
        self.bcc.push(address);
        self
    }

    /// Adds multiple `bcc` recipients.
    #[must_use]
    pub fn bcc_all(mut self, addresses: impl IntoIterator<Item = Address>) -> Self {
        self.bcc.extend(addresses);
        self
    }

    /// Sets the sender identity code (`[a-z][a-z0-9-]*`). Passing an empty string is refused.
    #[must_use]
    pub fn sender(mut self, code: impl Into<String>) -> Self {
        self.sender = Some(code.into());
        self
    }

    /// Sets the `replyTo` address. Passing an empty string is refused.
    #[must_use]
    pub fn reply_to(mut self, address: impl Into<String>) -> Self {
        self.reply_to = Some(address.into());
        self
    }

    /// Sets the subject (1 to 255 characters, no control characters).
    #[must_use]
    pub fn subject(mut self, subject: impl Into<String>) -> Self {
        self.subject = Some(subject.into());
        self
    }

    /// Sets the plain-text body.
    #[must_use]
    pub fn text(mut self, text: impl Into<String>) -> Self {
        self.text = Some(text.into());
        self
    }

    /// Sets the HTML body (rendered by the application).
    #[must_use]
    pub fn html(mut self, html: impl Into<String>) -> Self {
        self.html = Some(html.into());
        self
    }

    /// Sets the reference (1 to 255 characters, no line breaks). Passing an empty string is refused.
    #[must_use]
    pub fn reference(mut self, reference: impl Into<String>) -> Self {
        self.reference = Some(reference.into());
        self
    }

    /// Sets the idempotency key (not blank, at most 100 bytes of UTF-8).
    #[must_use]
    pub fn idempotency_key(mut self, key: impl Into<String>) -> Self {
        self.idempotency_key = Some(key.into());
        self
    }

    /// Sets the expiry instant after which the platform will not send the mail.
    #[must_use]
    pub fn expires_at(mut self, instant: Timestamp) -> Self {
        self.expires_at = ExpiryInput::Set(instant);
        self
    }

    /// Sets `expiresAt` from an `Option<Timestamp>`; passing `None` explicitly is refused with
    /// [`InvalidMessageReason::InvalidExpiresAt`].
    #[must_use]
    pub fn expires_at_opt(mut self, instant: Option<Timestamp>) -> Self {
        self.expires_at = match instant {
            Some(ts) => ExpiryInput::Set(ts),
            None => ExpiryInput::Null,
        };
        self
    }

    /// Validates all fields and builds the [`Mail`].
    ///
    /// # Errors
    ///
    /// Returns [`InvalidMessageError`] with the contract's refusal reason when any rule of mail
    /// contract section 3 is violated.
    pub fn build(self) -> Result<Mail, InvalidMessageError> {
        if !self.mail_type.is_declared() {
            return Err(InvalidMessageError::new(
                InvalidMessageReason::TypeNotDeclared,
                format!(
                    "the message type {:?} was not declared: give it to MailModule",
                    self.mail_type.code()
                ),
            ));
        }

        if self.to.is_empty() {
            return Err(InvalidMessageError::new(
                InvalidMessageReason::NoRecipient,
                "a message needs at least one To recipient",
            ));
        }

        let total = self.to.len() + self.cc.len() + self.bcc.len();
        if total > MAX_RECIPIENTS {
            return Err(InvalidMessageError::new(
                InvalidMessageReason::TooManyRecipients,
                format!("{total} recipients, more than {MAX_RECIPIENTS}"),
            ));
        }

        for (field, list) in [("to", &self.to), ("cc", &self.cc), ("bcc", &self.bcc)] {
            for (i, addr) in list.iter().enumerate() {
                check_recipient(&format!("{field}[{i}]"), addr)?;
            }
        }

        if let Some(ref sender) = self.sender
            && !is_lower_segment(sender)
        {
            return Err(InvalidMessageError::new(
                InvalidMessageReason::InvalidSender,
                "the sender code must match [a-z][a-z0-9-]*",
            ));
        }

        if let Some(ref reply_to) = self.reply_to {
            check_address("replyTo", reply_to)?;
        }

        let subject = self.subject.unwrap_or_default();
        check_subject(&subject)?;

        let text = self.text.filter(|s| !s.is_empty());
        let html = self.html.filter(|s| !s.is_empty());
        check_bodies(text.as_deref(), html.as_deref())?;

        if let Some(ref reference) = self.reference {
            check_reference(reference)?;
        }

        if let Some(ref key) = self.idempotency_key
            && (key.trim().is_empty() || key.len() > MAX_IDEMPOTENCY_KEY_BYTES)
        {
            return Err(InvalidMessageError::new(
                InvalidMessageReason::InvalidIdempotencyKey,
                format!(
                    "the idempotency key must not be blank and is at most {MAX_IDEMPOTENCY_KEY_BYTES} bytes of UTF-8"
                ),
            ));
        }

        let expires_at = match self.expires_at {
            ExpiryInput::Unset => None,
            ExpiryInput::Null => {
                return Err(InvalidMessageError::new(
                    InvalidMessageReason::InvalidExpiresAt,
                    "expiresAt must be an instant, not null",
                ));
            }
            ExpiryInput::Set(ts) => {
                if is_zero_instant(ts) {
                    return Err(InvalidMessageError::new(
                        InvalidMessageReason::InvalidExpiresAt,
                        "expiresAt must be an instant, not the zero time",
                    ));
                }
                Some(ts)
            }
        };

        Ok(Mail {
            mail_type: self.mail_type,
            to: self.to,
            cc: self.cc,
            bcc: self.bcc,
            sender: self.sender,
            reply_to: self.reply_to,
            subject,
            text,
            html,
            reference: self.reference,
            idempotency_key: self.idempotency_key,
            expires_at,
        })
    }
}

fn is_zero_instant(ts: Timestamp) -> bool {
    ts.as_second() == ZERO_INSTANT_SECOND && ts.subsec_nanosecond() == 0
}

fn has_line_break(s: &str) -> bool {
    s.bytes().any(|b| b == b'\r' || b == b'\n')
}

fn has_control(s: &str) -> bool {
    s.chars().any(char::is_control)
}

fn check_recipient(field: &str, addr: &Address) -> Result<(), InvalidMessageError> {
    check_address(field, &addr.address)?;
    if let Some(ref name) = addr.name {
        if has_line_break(name) {
            return Err(InvalidMessageError::new(
                InvalidMessageReason::HeaderInjection,
                format!("a line break in the display name of {field}"),
            ));
        }
        if name.chars().count() > MAX_NAME_LENGTH || has_control(name) {
            return Err(InvalidMessageError::new(
                InvalidMessageReason::InvalidName,
                format!(
                    "the display name of {field} is at most {MAX_NAME_LENGTH} characters of UTF-8 with no control character"
                ),
            ));
        }
    }
    Ok(())
}

/// Validates an e-mail address per mail contract section 3: ASCII, at most 254 characters,
/// exactly one `@`, a local part of 1 to 64 characters, a domain with at least one `.` and no
/// empty labels, no whitespace, no control character, none of `<>()[],;:\"`.
fn check_address(field: &str, a: &str) -> Result<(), InvalidMessageError> {
    if has_line_break(a) {
        return Err(InvalidMessageError::new(
            InvalidMessageReason::HeaderInjection,
            format!("a line break in the address of {field}"),
        ));
    }
    let bad = |why: &str| {
        Err(InvalidMessageError::new(
            InvalidMessageReason::InvalidAddress,
            format!("the address of {field} {why}"),
        ))
    };
    if a.is_empty() {
        return bad("is empty");
    }
    if a.len() > MAX_ADDRESS_LENGTH {
        return bad(&format!("is longer than {MAX_ADDRESS_LENGTH} characters"));
    }
    for c in a.bytes() {
        if c >= 0x80 {
            return bad("is not ASCII");
        }
        if c <= b' ' || c == 0x7f {
            return bad("has white space or a control character");
        }
        if matches!(
            c,
            b'<' | b'>' | b'(' | b')' | b'[' | b']' | b',' | b';' | b':' | b'\\' | b'"'
        ) {
            return bad(r#"has one of <>()[],;:\""#);
        }
    }
    let Some((local, domain)) = a.split_once('@') else {
        return bad("must have exactly one @");
    };
    if domain.contains('@') {
        return bad("must have exactly one @");
    }
    if local.is_empty() || local.len() > MAX_LOCAL_PART {
        return bad(&format!(
            "must have a local part of 1 to {MAX_LOCAL_PART} characters"
        ));
    }
    if !domain.contains('.') {
        return bad("must have a domain with at least one dot");
    }
    for label in domain.split('.') {
        if label.is_empty() {
            return bad("has an empty domain label");
        }
    }
    Ok(())
}

fn check_subject(s: &str) -> Result<(), InvalidMessageError> {
    if has_line_break(s) {
        return Err(InvalidMessageError::new(
            InvalidMessageReason::HeaderInjection,
            "a line break in the subject",
        ));
    }
    if s.is_empty() || s.chars().count() > MAX_SUBJECT_LENGTH || has_control(s) {
        return Err(InvalidMessageError::new(
            InvalidMessageReason::InvalidSubject,
            format!(
                "the subject is 1 to {MAX_SUBJECT_LENGTH} characters of UTF-8 with no control character"
            ),
        ));
    }
    Ok(())
}

fn contains_ascii_ignore_case(haystack: &str, needle_lower: &[u8]) -> bool {
    let h = haystack.as_bytes();
    let n = needle_lower.len();
    if n == 0 {
        return true;
    }
    if h.len() < n {
        return false;
    }
    h.windows(n).any(|w| {
        w.iter()
            .zip(needle_lower)
            .all(|(a, b)| a.to_ascii_lowercase() == *b)
    })
}

fn check_bodies(text: Option<&str>, html: Option<&str>) -> Result<(), InvalidMessageError> {
    let text = text.unwrap_or("");
    let html = html.unwrap_or("");
    if text.is_empty() && html.is_empty() {
        return Err(InvalidMessageError::new(
            InvalidMessageReason::NoBody,
            "a message needs a text or an HTML body",
        ));
    }
    let total = text.len() + html.len();
    if total > MAX_BODY_BYTES {
        return Err(InvalidMessageError::new(
            InvalidMessageReason::BodyTooLarge,
            format!("the bodies are {total} bytes, more than {MAX_BODY_BYTES}"),
        ));
    }
    for body in [text, html] {
        for mark in PRESIGN_MARKS {
            if contains_ascii_ignore_case(body, mark) {
                return Err(InvalidMessageError::new(
                    InvalidMessageReason::SignedUrl,
                    "a body carries a presigned object-store URL: link to a route of the application that redirects to a fresh one",
                ));
            }
        }
    }
    Ok(())
}

fn check_reference(s: &str) -> Result<(), InvalidMessageError> {
    if has_line_break(s) {
        return Err(InvalidMessageError::new(
            InvalidMessageReason::HeaderInjection,
            "a line break in the reference",
        ));
    }
    if s.is_empty() || s.chars().count() > MAX_REFERENCE_CHARS {
        return Err(InvalidMessageError::new(
            InvalidMessageReason::InvalidReference,
            format!("the reference is 1 to {MAX_REFERENCE_CHARS} characters of UTF-8"),
        ));
    }
    Ok(())
}

/// Returns the batch item JSON that a `MAIL` outbox row carries for `mail` with id `id` under
/// `ctx` (mail contract section 5).
///
/// Members are written in exact contract order, omitting absent optional fields:
/// `id`, `type`, `to`, `cc`, `bcc`, `sender`, `replyTo`, `subject`, `text`, `html`, `reference`,
/// `correlationId`, `clientCode` (omitted for `_platform`), `idempotencyKey`, `expiresAt`.
/// Control characters other than `\b`, `\t`, `\n`, `\f`, `\r` are escaped as `\u00XX` with
/// upper-case hex digits, matching Jackson.
#[must_use]
pub fn item(ctx: &Context, id: &str, mail: &Mail) -> String {
    let mut w = JsonObjectWriter::new();
    w.str_field("id", id);
    w.str_field("type", mail.mail_type.code());
    w.addresses_field("to", &mail.to);
    if !mail.cc.is_empty() {
        w.addresses_field("cc", &mail.cc);
    }
    if !mail.bcc.is_empty() {
        w.addresses_field("bcc", &mail.bcc);
    }
    if let Some(ref sender) = mail.sender {
        w.str_field("sender", sender);
    }
    if let Some(ref reply_to) = mail.reply_to {
        w.str_field("replyTo", reply_to);
    }
    w.str_field("subject", &mail.subject);
    if let Some(ref text) = mail.text {
        w.str_field("text", text);
    }
    if let Some(ref html) = mail.html {
        w.str_field("html", html);
    }
    if let Some(ref reference) = mail.reference {
        w.str_field("reference", reference);
    }
    w.str_field("correlationId", ctx.correlation().as_str());
    if !ctx.client().is_platform() {
        w.str_field("clientCode", ctx.client().as_str());
    }
    if let Some(ref key) = mail.idempotency_key {
        w.str_field("idempotencyKey", key);
    }
    if let Some(expires_at) = mail.expires_at {
        w.str_field("expiresAt", &instant_text(expires_at));
    }
    w.finish()
}

struct JsonObjectWriter {
    buf: String,
    first: bool,
}

impl JsonObjectWriter {
    fn new() -> Self {
        let mut buf = String::with_capacity(256);
        buf.push('{');
        Self { buf, first: true }
    }

    fn key(&mut self, k: &str) {
        if self.first {
            self.first = false;
        } else {
            self.buf.push(',');
        }
        push_json_string(&mut self.buf, k);
        self.buf.push(':');
    }

    fn str_field(&mut self, k: &str, v: &str) {
        self.key(k);
        push_json_string(&mut self.buf, v);
    }

    fn addresses_field(&mut self, k: &str, list: &[Address]) {
        self.key(k);
        self.buf.push('[');
        for (i, addr) in list.iter().enumerate() {
            if i > 0 {
                self.buf.push(',');
            }
            self.buf.push('{');
            push_json_string(&mut self.buf, "address");
            self.buf.push(':');
            push_json_string(&mut self.buf, &addr.address);
            if let Some(ref name) = addr.name {
                self.buf.push(',');
                push_json_string(&mut self.buf, "name");
                self.buf.push(':');
                push_json_string(&mut self.buf, name);
            }
            self.buf.push('}');
        }
        self.buf.push(']');
    }

    fn finish(mut self) -> String {
        self.buf.push('}');
        self.buf
    }
}

const UPPER_HEX: [char; 16] = [
    '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'A', 'B', 'C', 'D', 'E', 'F',
];

fn push_json_string(out: &mut String, s: &str) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{0008}' => out.push_str("\\b"),
            '\u{0009}' => out.push_str("\\t"),
            '\u{000A}' => out.push_str("\\n"),
            '\u{000C}' => out.push_str("\\f"),
            '\u{000D}' => out.push_str("\\r"),
            c if (c as u32) < 0x20 => {
                let code = c as usize;
                out.push_str("\\u00");
                out.push(UPPER_HEX[(code >> 4) & 0x0f]);
                out.push(UPPER_HEX[code & 0x0f]);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}
