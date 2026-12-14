//! Exact SSE wire frame serialization (push contract sections 6.2 & 7, `conformance/push/wire.json`).

use serde_json::json;

/// Initial frame sent on every push SSE stream (`retry: 3000\n\n`).
pub const STREAM_START_BYTES: &[u8] = b"retry: 3000\n\n";

/// Idle heartbeat frame (`: ping\n\n`).
pub const HEARTBEAT_BYTES: &[u8] = b": ping\n\n";

/// Formats one push event frame:
/// `id: <id>\nevent: <type>\ndata: {"topic":"...","data":<compact_data>}\n\n`.
#[must_use]
pub fn format_push_event(id: u64, event_type: &str, topic: &str, compact_data: &str) -> String {
    let topic_json = serde_json::to_string(topic).unwrap_or_else(|_| "\"\"".to_owned());
    format!(
        "id: {id}\nevent: {event_type}\ndata: {{\"topic\":{topic_json},\"data\":{compact_data}}}\n\n"
    )
}

/// Formats the initial `subscribed` frame (no `id:` line).
#[must_use]
pub fn format_subscribed_event(granted: &[String], latest: u64) -> String {
    let payload = json!({
        "granted": granted,
        "latest": latest,
    });
    let data = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_owned());
    format!("event: subscribed\ndata: {data}\n\n")
}

/// Formats a `reset` frame (`retention` or `unknown-id`) with `id: <latest>`.
#[must_use]
pub fn format_reset_event(reason: &str, latest: u64) -> String {
    let payload = json!({
        "reason": reason,
        "latest": latest,
    });
    let data = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_owned());
    format!("id: {latest}\nevent: reset\ndata: {data}\n\n")
}

/// Formats an `auth-expired` frame (no `id:` line).
#[must_use]
pub fn format_auth_expired_event() -> String {
    "event: auth-expired\ndata: {}\n\n".to_owned()
}
