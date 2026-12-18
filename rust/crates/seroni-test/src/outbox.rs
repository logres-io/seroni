//! Reads back the `PUSH` rows a test wrote to `outbox_messages` (push contract section 18: with no
//! platform running a push waits in the outbox, as events and dispatch jobs do, so a test asserts on
//! the rows).

use serde_json::Value;
use sqlx::{PgExecutor, Row};

/// One `PUSH` row of `outbox_messages`, in the order it was written.
#[derive(Debug, Clone, PartialEq)]
pub struct OutboxPush {
    /// The row id: the push's own id, or the id generated for it.
    pub id: String,
    /// The outbox message group: the topic by default, `None` for an ungrouped push.
    pub message_group: Option<String>,
    /// The `client_id` column: the identifier of the Context's client (`platform` for none).
    pub client_id: String,
    /// The decoded payload: `topic`, `type`, `data`, `clientCode` (absent for a platform-scoped
    /// push) and `pushId`.
    pub payload: Value,
}

impl OutboxPush {
    /// The payload's `topic`.
    #[must_use]
    pub fn topic(&self) -> &str {
        self.payload["topic"].as_str().unwrap_or_default()
    }

    /// The payload's `type`.
    #[must_use]
    pub fn event_type(&self) -> &str {
        self.payload["type"].as_str().unwrap_or_default()
    }

    /// The payload's `data` object.
    #[must_use]
    pub fn data(&self) -> &Value {
        &self.payload["data"]
    }

    /// The payload's `clientCode`, absent for a platform-scoped push.
    #[must_use]
    pub fn client_code(&self) -> Option<&str> {
        self.payload["clientCode"].as_str()
    }

    /// The payload's `pushId`, equal to the row id.
    #[must_use]
    pub fn push_id(&self) -> &str {
        self.payload["pushId"].as_str().unwrap_or_default()
    }
}

/// The `PUSH` rows of `outbox_messages`, in the order they were written. Pass a pool, or the
/// connection of a transaction to see its uncommitted rows.
///
/// # Errors
///
/// When the query fails, or a row's payload is not JSON.
pub async fn outbox_pushes<'e, E: PgExecutor<'e>>(
    executor: E,
) -> Result<Vec<OutboxPush>, sqlx::Error> {
    let rows = sqlx::query(
        "SELECT id, message_group, client_id, payload FROM outbox_messages \
         WHERE type = 'PUSH' ORDER BY ctid",
    )
    .fetch_all(executor)
    .await?;
    rows.iter()
        .map(|r| {
            let payload: String = r.try_get("payload")?;
            Ok(OutboxPush {
                id: r.try_get("id")?,
                message_group: r.try_get("message_group")?,
                client_id: r.try_get("client_id")?,
                payload: serde_json::from_str(&payload)
                    .map_err(|e| sqlx::Error::Decode(e.into()))?,
            })
        })
        .collect()
}
