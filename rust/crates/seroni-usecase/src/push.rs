//! Push messages written inside a use case's transaction (push contract sections 1, 2, and 12).

use jiff::Timestamp;
use serde::Serialize;
use serde_json::Value;
use seroni_core::ClientId;
use seroni_db::{DbError, Tx};

/// Longest topic, in bytes.
pub const MAX_TOPIC_LENGTH: usize = 255;
/// Longest push type, in bytes.
pub const MAX_TYPE_LENGTH: usize = 100;
/// Largest allowed `push.max-data-bytes`.
pub const MAX_DATA_BYTES: usize = 65_536;
/// Default `push.max-data-bytes`.
pub const DEFAULT_MAX_DATA_BYTES: usize = 16_384;
/// Longest outbox message group, in bytes.
pub const MAX_GROUP_LENGTH: usize = 255;

/// Why a push message was refused (codes of `conformance/push/topics.json` and `outbox-push.json`).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("invalid push: {reason}: {message}")]
pub struct PushValidationError {
    /// Machine-readable refusal code (`TOPIC_INVALID`, `TYPE_INVALID`, `TYPE_RESERVED`,
    /// `DATA_INVALID`, `DATA_NOT_OBJECT`, `DATA_TOO_LARGE`, `PUSH_ID_INVALID`, `CLIENT_INVALID`,
    /// `OPTION_UNSUPPORTED`).
    pub reason: &'static str,
    /// Human-readable reason for logs.
    pub message: String,
}

impl PushValidationError {
    fn new(reason: &'static str, message: impl Into<String>) -> Self {
        Self {
            reason,
            message: message.into(),
        }
    }
}

/// Checks a topic: `{application}:{segment}(:{segment})*`, application `[a-z][a-z0-9-]*`,
/// segments `[0-9A-Za-z_.-]+`, at least 2 segments, at most 255 bytes.
///
/// # Errors
///
/// [`PushValidationError`] with reason `TOPIC_INVALID`.
pub fn check_topic(topic: &str) -> Result<(), PushValidationError> {
    if topic.len() > MAX_TOPIC_LENGTH {
        return Err(PushValidationError::new(
            "TOPIC_INVALID",
            format!("a topic is at most {MAX_TOPIC_LENGTH} characters"),
        ));
    }
    let mut segs = topic.split(':');
    let Some(app) = segs.next() else {
        return Err(PushValidationError::new(
            "TOPIC_INVALID",
            format!("invalid topic: '{topic}'"),
        ));
    };
    if !is_application(app) {
        return Err(PushValidationError::new(
            "TOPIC_INVALID",
            format!("a topic is {{application}}:{{segment}}(:{{segment}})*: '{topic}'"),
        ));
    }
    let mut count = 0usize;
    for seg in segs {
        count += 1;
        if !is_segment(seg) {
            return Err(PushValidationError::new(
                "TOPIC_INVALID",
                format!("a topic segment is [0-9A-Za-z_.-]+: '{topic}'"),
            ));
        }
    }
    if count == 0 {
        return Err(PushValidationError::new(
            "TOPIC_INVALID",
            format!("a topic needs at least two segments: '{topic}'"),
        ));
    }
    Ok(())
}

/// Whether `s` matches `[a-z][a-z0-9-]*`.
#[must_use]
pub fn is_application(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty()
        && b[0].is_ascii_lowercase()
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

/// Whether `s` matches `[0-9A-Za-z_.-]+`.
#[must_use]
pub fn is_segment(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'.' | b'-'))
}

/// Checks a push type: `[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*`, at most 100 bytes, not reserved.
///
/// # Errors
///
/// [`PushValidationError`] with reason `TYPE_INVALID` or `TYPE_RESERVED`.
pub fn check_type(typ: &str) -> Result<(), PushValidationError> {
    if typ.len() > MAX_TYPE_LENGTH {
        return Err(PushValidationError::new(
            "TYPE_INVALID",
            format!("a type is at most {MAX_TYPE_LENGTH} characters"),
        ));
    }
    if typ.is_empty() || !typ.split('.').all(is_application) {
        return Err(PushValidationError::new(
            "TYPE_INVALID",
            format!("a type is [a-z][a-z0-9-]*(.[a-z][a-z0-9-]*)*: '{typ}'"),
        ));
    }
    if matches!(typ, "reset" | "auth-expired" | "subscribed") || typ.starts_with("fw.") {
        return Err(PushValidationError::new(
            "TYPE_RESERVED",
            format!("the type '{typ}' is reserved"),
        ));
    }
    Ok(())
}

/// Checks a push id: `[0-9A-Za-z_-]{1,26}`.
///
/// # Errors
///
/// [`PushValidationError`] with reason `PUSH_ID_INVALID`.
pub fn check_id(id: &str) -> Result<(), PushValidationError> {
    let ok = !id.is_empty()
        && id.len() <= 26
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'));
    if !ok {
        return Err(PushValidationError::new(
            "PUSH_ID_INVALID",
            "id must match [0-9A-Za-z_-]{1,26}",
        ));
    }
    Ok(())
}

/// Checks an explicit push client code: 1 to 100 chars, not blank.
///
/// # Errors
///
/// [`PushValidationError`] with reason `CLIENT_INVALID`.
pub fn check_client_code(code: &str) -> Result<(), PushValidationError> {
    if code.len() > 100 || code.trim().is_empty() {
        return Err(PushValidationError::new(
            "CLIENT_INVALID",
            "clientCode must be 1 to 100 characters",
        ));
    }
    Ok(())
}

/// Checks an outbox message group: at most 255 bytes.
///
/// # Errors
///
/// [`PushValidationError`] with reason `TOPIC_INVALID`.
pub fn check_group(group: &str) -> Result<(), PushValidationError> {
    if group.len() > MAX_GROUP_LENGTH {
        return Err(PushValidationError::new(
            "TOPIC_INVALID",
            format!("messageGroup is at most {MAX_GROUP_LENGTH} characters"),
        ));
    }
    Ok(())
}

/// Encodes and validates JSON object data from raw JSON text, returning compact JSON text.
///
/// # Errors
///
/// [`PushValidationError`] with reason `DATA_INVALID`, `DATA_NOT_OBJECT`, or `DATA_TOO_LARGE`.
pub fn check_raw_data(raw_json: &str, limit: usize) -> Result<String, PushValidationError> {
    let val: Value = serde_json::from_str(raw_json)
        .map_err(|_| PushValidationError::new("DATA_INVALID", "the data is not valid JSON"))?;
    if !val.is_object() {
        return Err(PushValidationError::new(
            "DATA_NOT_OBJECT",
            "the data is not a JSON object",
        ));
    }
    let compact = serde_json::to_string(&val)
        .map_err(|e| PushValidationError::new("DATA_INVALID", e.to_string()))?;
    if compact.len() > limit {
        return Err(PushValidationError::new(
            "DATA_TOO_LARGE",
            format!("the data is {} bytes, more than {limit}", compact.len()),
        ));
    }
    Ok(compact)
}

/// Encodes a serializable value as compact JSON object text.
///
/// # Errors
///
/// [`PushValidationError`] with reason `DATA_INVALID`, `DATA_NOT_OBJECT`, or `DATA_TOO_LARGE`.
pub fn encode_data<T: Serialize>(data: &T, limit: usize) -> Result<String, PushValidationError> {
    let val = serde_json::to_value(data)
        .map_err(|e| PushValidationError::new("DATA_INVALID", e.to_string()))?;
    if !val.is_object() {
        return Err(PushValidationError::new(
            "DATA_NOT_OBJECT",
            "the data is not a JSON object",
        ));
    }
    let compact = serde_json::to_string(&val)
        .map_err(|e| PushValidationError::new("DATA_INVALID", e.to_string()))?;
    if compact.len() > limit {
        return Err(PushValidationError::new(
            "DATA_TOO_LARGE",
            format!("the data is {} bytes, more than {limit}", compact.len()),
        ));
    }
    Ok(compact)
}

/// A push message to clients attached to a [`crate::Plan`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Push {
    topic: String,
    event_type: String,
    data: String,
    id: Option<String>,
    client_code: Option<String>,
    message_group: Option<String>,
    ungrouped: bool,
    validation_error: Option<PushValidationError>,
}

impl Push {
    /// Builds a push from a serializable JSON object value. Validation errors are carried and
    /// reported by the runner as `INTERNAL / INVALID_PUSH` (or inspected via [`Self::validate`]).
    #[must_use]
    pub fn new<T: Serialize>(
        topic: impl Into<String>,
        event_type: impl Into<String>,
        data: &T,
    ) -> Self {
        let topic = topic.into();
        let event_type = event_type.into();
        let mut validation_error = check_topic(&topic)
            .err()
            .or_else(|| check_type(&event_type).err());
        let data_text = if validation_error.is_none() {
            match encode_data(data, MAX_DATA_BYTES) {
                Ok(text) => text,
                Err(e) => {
                    validation_error = Some(e);
                    String::new()
                }
            }
        } else {
            String::new()
        };
        Self {
            topic,
            event_type,
            data: data_text,
            id: None,
            client_code: None,
            message_group: None,
            ungrouped: false,
            validation_error,
        }
    }

    /// Builds a push from pre-encoded raw JSON text.
    #[must_use]
    pub fn from_json_text(
        topic: impl Into<String>,
        event_type: impl Into<String>,
        raw_json: &str,
    ) -> Self {
        let topic = topic.into();
        let event_type = event_type.into();
        let mut validation_error = check_topic(&topic)
            .err()
            .or_else(|| check_type(&event_type).err());
        let data_text = if validation_error.is_none() {
            match check_raw_data(raw_json, MAX_DATA_BYTES) {
                Ok(text) => text,
                Err(e) => {
                    validation_error = Some(e);
                    String::new()
                }
            }
        } else {
            String::new()
        };
        Self {
            topic,
            event_type,
            data: data_text,
            id: None,
            client_code: None,
            message_group: None,
            ungrouped: false,
            validation_error,
        }
    }

    /// Explicit push id (platform driver only; `[0-9A-Za-z_-]{1,26}`).
    #[must_use]
    pub fn with_id(mut self, id: impl Into<String>) -> Self {
        let id = id.into();
        if self.validation_error.is_none()
            && let Err(e) = check_id(&id)
        {
            self.validation_error = Some(e);
        }
        self.id = Some(id);
        self
    }

    /// Explicit client code overriding the context's client (platform driver only).
    #[must_use]
    pub fn with_client_code(mut self, code: impl Into<String>) -> Self {
        let code = code.into();
        if self.validation_error.is_none()
            && let Err(e) = check_client_code(&code)
        {
            self.validation_error = Some(e);
        }
        self.client_code = Some(code);
        self
    }

    /// Explicit outbox message group (platform driver; default is the topic).
    #[must_use]
    pub fn with_message_group(mut self, group: impl Into<String>) -> Self {
        let group = group.into();
        if self.validation_error.is_none()
            && let Err(e) = check_group(&group)
        {
            self.validation_error = Some(e);
        }
        self.message_group = Some(group);
        self
    }

    /// Writes the platform outbox row with no message group (concurrent batches).
    #[must_use]
    pub fn ungrouped(mut self) -> Self {
        self.ungrouped = true;
        self
    }

    /// Validates this push against `max_data_bytes` and whether the platform driver is active.
    ///
    /// # Errors
    ///
    /// [`PushValidationError`] on any violated rule.
    pub fn validate(
        &self,
        max_data_bytes: usize,
        platform_driver: bool,
    ) -> Result<(), PushValidationError> {
        if let Some(e) = &self.validation_error {
            return Err(e.clone());
        }
        if self.data.len() > max_data_bytes {
            return Err(PushValidationError::new(
                "DATA_TOO_LARGE",
                format!(
                    "the data is {} bytes, more than {max_data_bytes}",
                    self.data.len()
                ),
            ));
        }
        if !platform_driver && (self.id.is_some() || self.client_code.is_some()) {
            return Err(PushValidationError::new(
                "OPTION_UNSUPPORTED",
                "Push::with_id and Push::with_client_code need push.driver=platform",
            ));
        }
        Ok(())
    }

    /// The topic.
    #[must_use]
    pub fn topic(&self) -> &str {
        &self.topic
    }

    /// The push type.
    #[must_use]
    pub fn event_type(&self) -> &str {
        &self.event_type
    }

    /// Compact JSON object text.
    #[must_use]
    pub fn data_json(&self) -> &str {
        &self.data
    }

    /// Explicit push id, when set.
    #[must_use]
    pub fn id(&self) -> Option<&str> {
        self.id.as_deref()
    }

    /// Explicit client code, when set.
    #[must_use]
    pub fn client_code(&self) -> Option<&str> {
        self.client_code.as_deref()
    }

    /// Effective outbox message group (`None` when ungrouped, else override or topic).
    #[must_use]
    pub fn effective_message_group(&self) -> Option<&str> {
        if self.ungrouped {
            None
        } else {
            Some(self.message_group.as_deref().unwrap_or(&self.topic))
        }
    }

    /// Builds the exact platform outbox payload JSON (key order: `topic`, `type`, `data`,
    /// `clientCode`, `pushId`).
    #[must_use]
    pub fn platform_payload_json(&self, push_id: &str, ctx_client: &ClientId) -> String {
        let client_code = self.client_code.as_deref().or_else(|| {
            if ctx_client.is_platform() {
                None
            } else {
                Some(ctx_client.as_str())
            }
        });
        let mut out = String::with_capacity(self.data.len() + 128);
        out.push_str("{\"topic\":");
        out.push_str(&serde_json::to_string(&self.topic).unwrap_or_default());
        out.push_str(",\"type\":");
        out.push_str(&serde_json::to_string(&self.event_type).unwrap_or_default());
        out.push_str(",\"data\":");
        out.push_str(&self.data);
        if let Some(c) = client_code {
            out.push_str(",\"clientCode\":");
            out.push_str(&serde_json::to_string(c).unwrap_or_default());
        }
        out.push_str(",\"pushId\":");
        out.push_str(&serde_json::to_string(push_id).unwrap_or_default());
        out.push('}');
        out
    }
}

const HOSTED_INSERT_SQL: &str = "WITH woken AS (SELECT pg_notify('fw_push_outbox', '')) \
INSERT INTO fw_push_outbox (topic, type, client, data, created_at) \
SELECT $1, $2, $3, $4, $5 FROM woken";

/// Inserts a validated push row into `fw_push_outbox` and notifies `fw_push_outbox` in the
/// caller's transaction (hosted push drivers). `_platform` is stored as `NULL`.
///
/// # Errors
///
/// When the SQL statement fails.
pub async fn insert_hosted_push(
    tx: &mut Tx,
    topic: &str,
    event_type: &str,
    client: &ClientId,
    data_json: &str,
    at: Timestamp,
) -> Result<(), DbError> {
    let client_col = if client.is_platform() {
        None
    } else {
        Some(client.as_str())
    };
    sqlx::query(HOSTED_INSERT_SQL)
        .bind(topic)
        .bind(event_type)
        .bind(client_col)
        .bind(data_json)
        .bind(seroni_db::PgTimestamptz(at))
        .execute(tx.conn())
        .await?;
    Ok(())
}
