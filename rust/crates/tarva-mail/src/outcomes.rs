//! Platform mail outcome events (`platform:mail:*`), typed parser, and named dispatch endpoint
//! receiver registration (mail contract section 9).

use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// Event type emitted when the provider accepts a delivery.
pub const MAIL_SENT_EVENT: &str = "platform:mail:delivery:sent";

/// Event type emitted when the provider reports a delivery delivered.
pub const MAIL_DELIVERED_EVENT: &str = "platform:mail:delivery:delivered";

/// Event type emitted when a delivery bounces.
pub const MAIL_BOUNCED_EVENT: &str = "platform:mail:delivery:bounced";

/// Event type emitted when a recipient marks a mail as spam.
pub const MAIL_COMPLAINED_EVENT: &str = "platform:mail:delivery:complained";

/// Event type emitted when the platform drops a delivery before sending.
pub const MAIL_DROPPED_EVENT: &str = "platform:mail:delivery:dropped";

/// Event type emitted when a message type is paused (by an operator or surge rule).
pub const MAIL_TYPE_PAUSED_EVENT: &str = "platform:mail:type:paused";

/// Event type emitted when a paused message type is resumed.
pub const MAIL_TYPE_RESUMED_EVENT: &str = "platform:mail:type:resumed";

/// Dispatch pattern matching all platform mail outcome events.
pub const MAIL_OUTCOME_PATTERN: &str = "platform:mail:*";

/// Default named dispatch endpoint for receiving mail outcome events.
pub const MAIL_OUTCOMES_ENDPOINT: &str = "mail-outcomes";

/// All seven mail outcome event types, in contract order.
pub const MAIL_OUTCOME_EVENTS: [&str; 7] = [
    MAIL_SENT_EVENT,
    MAIL_DELIVERED_EVENT,
    MAIL_BOUNCED_EVENT,
    MAIL_COMPLAINED_EVENT,
    MAIL_DROPPED_EVENT,
    MAIL_TYPE_PAUSED_EVENT,
    MAIL_TYPE_RESUMED_EVENT,
];

/// Known reasons why the platform dropped a delivery (mail contract section 7).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MailDropReason {
    /// Same recipient, subject and bodies sent within the type's repeat window.
    Repeat,
    /// Recipient address is on the client's suppression list.
    Suppressed,
    /// Per-recipient delivery cap reached.
    RecipientLimited,
    /// Client, application, subdomain or message-type limit reached.
    Limited,
    /// Delivery redirected/dropped by a non-production sandbox rule.
    Sandboxed,
    /// Message `expiresAt` passed before delivery.
    Expired,
}

impl MailDropReason {
    /// Wire string representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Repeat => "REPEAT",
            Self::Suppressed => "SUPPRESSED",
            Self::RecipientLimited => "RECIPIENT_LIMITED",
            Self::Limited => "LIMITED",
            Self::Sandboxed => "SANDBOXED",
            Self::Expired => "EXPIRED",
        }
    }

    /// Parses a known drop reason string, returning `None` for reasons added by newer platform
    /// versions.
    #[must_use]
    pub fn parse(reason: &str) -> Option<Self> {
        match reason {
            "REPEAT" => Some(Self::Repeat),
            "SUPPRESSED" => Some(Self::Suppressed),
            "RECIPIENT_LIMITED" => Some(Self::RecipientLimited),
            "LIMITED" => Some(Self::Limited),
            "SANDBOXED" => Some(Self::Sandboxed),
            "EXPIRED" => Some(Self::Expired),
            _ => None,
        }
    }
}

impl fmt::Display for MailDropReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Common fields carried by every delivery outcome event (mail contract section 9).
///
/// `recipient` carries the recipient address in clear (ruling 9) so applications can act on
/// bounces directly. It is personal data and must never be logged; [`fmt::Debug`] redacts it.
#[derive(Clone, PartialEq, Eq)]
pub struct MailDeliveryOutcome {
    /// The message id (TSID written to `outbox_messages.id`).
    pub message_id: String,
    /// The message type code.
    pub mail_type: String,
    /// Optional application reference.
    pub reference: Option<String>,
    /// Optional client code (`None` for platform-scoped mail).
    pub client_code: Option<String>,
    /// Recipient e-mail address in clear (personal data: never log it).
    pub recipient: String,
}

impl fmt::Debug for MailDeliveryOutcome {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MailDeliveryOutcome")
            .field("message_id", &self.message_id)
            .field("mail_type", &self.mail_type)
            .field("reference", &self.reference)
            .field("client_code", &self.client_code)
            .field("recipient", &"[redacted]")
            .finish()
    }
}

/// One decoded platform mail outcome event (mail contract section 9).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MailOutcome {
    /// Provider accepted the delivery (`platform:mail:delivery:sent`).
    Sent(MailDeliveryOutcome),
    /// Provider reported the delivery delivered (`platform:mail:delivery:delivered`).
    Delivered(MailDeliveryOutcome),
    /// Delivery bounced (`platform:mail:delivery:bounced`).
    Bounced {
        /// Delivery metadata and recipient.
        delivery: MailDeliveryOutcome,
        /// `true` for a hard bounce (address suppressed for the client).
        permanent: bool,
    },
    /// Recipient marked the mail as spam (`platform:mail:delivery:complained`).
    Complained(MailDeliveryOutcome),
    /// Platform dropped the delivery without sending (`platform:mail:delivery:dropped`).
    Dropped {
        /// Delivery metadata and recipient.
        delivery: MailDeliveryOutcome,
        /// Raw reason text as emitted by the platform (check [`MailDropReason::parse`] for
        /// known reasons).
        reason: String,
    },
    /// Message type was paused (`platform:mail:type:paused`).
    TypePaused {
        /// The paused message type code.
        mail_type: String,
        /// The client it was paused for, or `None` for all clients.
        client_code: Option<String>,
    },
    /// A paused message type was resumed (`platform:mail:type:resumed`).
    TypeResumed {
        /// The resumed message type code.
        mail_type: String,
        /// The client it was resumed for, or `None` for all clients.
        client_code: Option<String>,
    },
}

/// Error decoding a mail outcome event payload.
///
/// Names the event type and field only, never payload contents or recipient addresses.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("mail outcome '{event_type}': {message}")]
pub struct MailOutcomeParseError {
    event_type: String,
    message: String,
}

impl MailOutcomeParseError {
    fn new(event_type: &str, message: impl Into<String>) -> Self {
        Self {
            event_type: event_type.to_owned(),
            message: message.into(),
        }
    }
}

impl MailOutcome {
    /// The platform event type code for this outcome.
    #[must_use]
    pub const fn event_type(&self) -> &'static str {
        match self {
            Self::Sent(_) => MAIL_SENT_EVENT,
            Self::Delivered(_) => MAIL_DELIVERED_EVENT,
            Self::Bounced { .. } => MAIL_BOUNCED_EVENT,
            Self::Complained(_) => MAIL_COMPLAINED_EVENT,
            Self::Dropped { .. } => MAIL_DROPPED_EVENT,
            Self::TypePaused { .. } => MAIL_TYPE_PAUSED_EVENT,
            Self::TypeResumed { .. } => MAIL_TYPE_RESUMED_EVENT,
        }
    }

    /// The delivery details for delivery outcomes, or `None` for type pause/resume outcomes.
    #[must_use]
    pub const fn delivery(&self) -> Option<&MailDeliveryOutcome> {
        match self {
            Self::Sent(d)
            | Self::Delivered(d)
            | Self::Bounced { delivery: d, .. }
            | Self::Complained(d)
            | Self::Dropped { delivery: d, .. } => Some(d),
            Self::TypePaused { .. } | Self::TypeResumed { .. } => None,
        }
    }

    /// For [`Self::Dropped`], returns the parsed [`MailDropReason`] if recognized by this version.
    #[must_use]
    pub fn known_drop_reason(&self) -> Option<MailDropReason> {
        match self {
            Self::Dropped { reason, .. } => MailDropReason::parse(reason),
            Self::Sent(_)
            | Self::Delivered(_)
            | Self::Bounced { .. }
            | Self::Complained(_)
            | Self::TypePaused { .. }
            | Self::TypeResumed { .. } => None,
        }
    }

    /// Parses a mail outcome event's JSON data payload.
    ///
    /// Returns `Ok(None)` when `event_type` is not one of the seven known outcome event types,
    /// so newer platform events are acknowledged without filling the dead-letter queue.
    ///
    /// # Errors
    ///
    /// Returns [`MailOutcomeParseError`] when `event_type` is known but `data` is not an object
    /// or has missing/wrong-typed fields.
    pub fn parse(event_type: &str, data: &Value) -> Result<Option<Self>, MailOutcomeParseError> {
        match event_type {
            MAIL_SENT_EVENT => Ok(Some(Self::Sent(parse_delivery(event_type, data)?))),
            MAIL_DELIVERED_EVENT => Ok(Some(Self::Delivered(parse_delivery(event_type, data)?))),
            MAIL_BOUNCED_EVENT => {
                let delivery = parse_delivery(event_type, data)?;
                let permanent = optional_bool(event_type, data, "permanent")?;
                Ok(Some(Self::Bounced {
                    delivery,
                    permanent,
                }))
            }
            MAIL_COMPLAINED_EVENT => Ok(Some(Self::Complained(parse_delivery(event_type, data)?))),
            MAIL_DROPPED_EVENT => {
                let delivery = parse_delivery(event_type, data)?;
                let reason = required_str(event_type, data, "reason")?;
                Ok(Some(Self::Dropped { delivery, reason }))
            }
            MAIL_TYPE_PAUSED_EVENT => {
                let mail_type = required_str(event_type, data, "type")?;
                let client_code = optional_str(event_type, data, "clientCode")?;
                Ok(Some(Self::TypePaused {
                    mail_type,
                    client_code,
                }))
            }
            MAIL_TYPE_RESUMED_EVENT => {
                let mail_type = required_str(event_type, data, "type")?;
                let client_code = optional_str(event_type, data, "clientCode")?;
                Ok(Some(Self::TypeResumed {
                    mail_type,
                    client_code,
                }))
            }
            _ => Ok(None),
        }
    }

    /// Encodes this outcome as the JSON `data` object carried inside a platform delivery envelope.
    #[must_use]
    pub fn to_data_json(&self) -> Value {
        let mut map = Map::new();
        match self {
            Self::Sent(d) | Self::Delivered(d) | Self::Complained(d) => {
                insert_delivery(&mut map, d);
            }
            Self::Bounced {
                delivery,
                permanent,
            } => {
                insert_delivery(&mut map, delivery);
                map.insert("permanent".to_owned(), Value::Bool(*permanent));
            }
            Self::Dropped { delivery, reason } => {
                insert_delivery(&mut map, delivery);
                map.insert("reason".to_owned(), Value::String(reason.clone()));
            }
            Self::TypePaused {
                mail_type,
                client_code,
            }
            | Self::TypeResumed {
                mail_type,
                client_code,
            } => {
                map.insert("type".to_owned(), Value::String(mail_type.clone()));
                if let Some(cc) = client_code {
                    map.insert("clientCode".to_owned(), Value::String(cc.clone()));
                }
            }
        }
        Value::Object(map)
    }
}

fn insert_delivery(map: &mut Map<String, Value>, d: &MailDeliveryOutcome) {
    map.insert("messageId".to_owned(), Value::String(d.message_id.clone()));
    map.insert("type".to_owned(), Value::String(d.mail_type.clone()));
    if let Some(ref r) = d.reference {
        map.insert("reference".to_owned(), Value::String(r.clone()));
    }
    if let Some(ref c) = d.client_code {
        map.insert("clientCode".to_owned(), Value::String(c.clone()));
    }
    map.insert("recipient".to_owned(), Value::String(d.recipient.clone()));
}

fn parse_delivery(
    event_type: &str,
    data: &Value,
) -> Result<MailDeliveryOutcome, MailOutcomeParseError> {
    if !data.is_object() {
        return Err(MailOutcomeParseError::new(
            event_type,
            "data must be a JSON object",
        ));
    }
    Ok(MailDeliveryOutcome {
        message_id: required_str(event_type, data, "messageId")?,
        mail_type: required_str(event_type, data, "type")?,
        reference: optional_str(event_type, data, "reference")?,
        client_code: optional_str(event_type, data, "clientCode")?,
        recipient: required_str(event_type, data, "recipient")?,
    })
}

fn required_str(
    event_type: &str,
    data: &Value,
    field: &str,
) -> Result<String, MailOutcomeParseError> {
    let Some(obj) = data.as_object() else {
        return Err(MailOutcomeParseError::new(
            event_type,
            "data must be a JSON object",
        ));
    };
    match obj.get(field).and_then(Value::as_str) {
        Some(s) => Ok(s.to_owned()),
        None => Err(MailOutcomeParseError::new(
            event_type,
            format!("missing or non-string '{field}'"),
        )),
    }
}

fn optional_str(
    event_type: &str,
    data: &Value,
    field: &str,
) -> Result<Option<String>, MailOutcomeParseError> {
    let Some(obj) = data.as_object() else {
        return Err(MailOutcomeParseError::new(
            event_type,
            "data must be a JSON object",
        ));
    };
    match obj.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok((!s.is_empty()).then(|| s.clone())),
        Some(_) => Err(MailOutcomeParseError::new(
            event_type,
            format!("'{field}' must be a string"),
        )),
    }
}

fn optional_bool(
    event_type: &str,
    data: &Value,
    field: &str,
) -> Result<bool, MailOutcomeParseError> {
    let Some(obj) = data.as_object() else {
        return Err(MailOutcomeParseError::new(
            event_type,
            "data must be a JSON object",
        ));
    };
    match obj.get(field) {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(b)) => Ok(*b),
        Some(_) => Err(MailOutcomeParseError::new(
            event_type,
            format!("'{field}' must be a boolean"),
        )),
    }
}

/// Subscription definition for receiving platform mail outcome events on a named dispatch
/// endpoint (mail contract section 9).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailOutcomesSubscription {
    /// Subscription code (`mail-outcomes`, or `mail-outcomes-{endpoint}` with `.` replaced by `-`).
    pub code: String,
    /// Human-readable display name.
    pub name: String,
    /// Description.
    pub description: String,
    /// Target path (`{receivers_path}/dispatch/{endpoint}`).
    pub target: String,
    /// Subscribed event types (all seven `platform:mail:*` outcome event types).
    pub event_types: Vec<String>,
}

/// Computes the subscription code for a mail-outcomes named dispatch endpoint:
/// `"mail-outcomes"` for the default endpoint `"mail-outcomes"`, otherwise
/// `"mail-outcomes-{endpoint}"` with `.` replaced by `-` (mail contract section 15).
#[must_use]
pub fn mail_outcomes_subscription_code(endpoint: &str) -> String {
    if endpoint == MAIL_OUTCOMES_ENDPOINT {
        MAIL_OUTCOMES_ENDPOINT.to_owned()
    } else {
        format!("{MAIL_OUTCOMES_ENDPOINT}-{}", endpoint.replace('.', "-"))
    }
}

/// Builds the [`MailOutcomesSubscription`] definition for `endpoint` under `receivers_path`
/// (typically `"/fc"`).
#[must_use]
pub fn mail_outcomes_subscription(
    receivers_path: &str,
    endpoint: &str,
) -> MailOutcomesSubscription {
    let prefix = receivers_path.trim().trim_end_matches('/');
    MailOutcomesSubscription {
        code: mail_outcomes_subscription_code(endpoint),
        name: format!("Mail outcomes ({endpoint})"),
        description: format!(
            "The platform's mail outcome events for this application's mails, delivered to its named dispatch endpoint '{endpoint}'."
        ),
        target: format!("{prefix}/dispatch/{endpoint}"),
        event_types: MAIL_OUTCOME_EVENTS
            .iter()
            .map(|s| (*s).to_owned())
            .collect(),
    }
}
