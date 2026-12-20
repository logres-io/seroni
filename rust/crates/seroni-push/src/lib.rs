//! The push module of a service: it publishes push through the Logres push gateway and hosts no
//! streams (push contract section 18, owner ruling 2026-12-18).
//!
//! A push is a `PUSH` row of the service's outbox, written in the transaction of the change; the
//! gateway delivers it. This crate declares the settings (`push.driver`, `push.max-data-bytes`,
//! `push.ticket.key`) and the topic rules ([`PushModule`]), builds [`Pushes`] (publishing outside a
//! use case, ticket minting, the JWKS, the value the platform sync takes), and holds the Ed25519
//! ticket keys. Inside a use case a push is a plan step (`Plan::and_push`); the topic, type, data,
//! id and client checks live once, in `seroni_usecase::push`.

pub mod module;
pub mod pushes;
pub mod route;
pub mod tickets;
pub mod topic;

pub use module::{DRIVER_PLATFORM, HOSTING_REFUSED, MODULE_ID, PushDeclared, PushModule, settings};
pub use pushes::{
    CheckedTicketError, GatewayRule, GatewaySync, PublishError, Pushes, TicketError, TicketOptions,
};
pub use route::{DEFAULT_API_PREFIX, TicketRoute};
pub use tickets::{
    MAX_TICKET_TOPICS, TICKET_AUDIENCE, TICKET_TTL, TicketClaims, TicketCnf, TicketKey, TicketKeys,
};
pub use topic::{
    DEFAULT_MAX_DATA_BYTES, MAX_DATA_BYTES, MAX_TOPIC_LENGTH, MAX_TYPE_LENGTH, TopicPattern,
    TopicRule, check_topic, check_type, is_application, is_placeholder, is_segment,
};
