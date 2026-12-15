//! Real-time SSE push hub, Ed25519 push tickets, declarative topic rules, replay, and
//! Memory / PostgreSQL (A1) / Redis Streams (A2) log drivers.

pub mod hub;
pub mod log;
pub mod tickets;
pub mod topic;
pub mod wire;

pub use hub::{PushHub, SubscribeRequest, SubscribeResponse, WatchOptions, on_open};
#[cfg(feature = "redis")]
pub use log::RedisPushLog;
#[cfg(feature = "postgres")]
pub use log::{
    APPEND_SQL, CHANNEL_END, CHANNEL_LOG, CHANNEL_OUTBOX, LATEST_SQL, LOG_TABLE, NEWEST_SQL,
    PRUNE_SQL, PUSH_MODULE_ID, PostgresPushLog, READ_AFTER_SQL, TAKE_IDS_SQL, TAKE_OUTBOX_SQL,
    TRIMMED_SQL, log_partitions, log_table, migration_set,
};
pub use log::{
    LogNotification, MemoryPushLog, OutboxRow, PushEntry, PushLog, PushLogError, ReplayOutcome,
    StreamHolder, replay_for,
};
pub use tickets::{
    CheckedTicket, Credentials, GrantDecision, Granter, MAX_TICKET_TOPICS, MAX_TICKET_TTL,
    MalformedTicket, TICKET_AUDIENCE, TICKET_TTL, TicketCheck, TicketClaims, TicketCnf, TicketKey,
    TicketKeys, TopicDenial, check_ticket,
};
pub use topic::{
    DEFAULT_MAX_DATA_BYTES, MAX_TOPIC_LENGTH, MAX_TYPE_LENGTH, PushValidationError, TopicPattern,
    TopicRule, encode_push_data, is_application, is_placeholder, is_segment, validate_topic,
    validate_type,
};
pub use wire::{
    HEARTBEAT_BYTES, STREAM_START_BYTES, format_auth_expired_event, format_push_event,
    format_reset_event, format_subscribed_event,
};
