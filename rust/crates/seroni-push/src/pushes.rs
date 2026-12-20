//! [`Pushes`]: what a service holds to publish push through the Logres push gateway (push contract
//! sections 1, 2, 6.4 and 18).
//!
//! A push is a `PUSH` row of the service's outbox, written in the transaction of the change; the
//! platform's outbox processor hands it to the gateway, which delivers it. [`Pushes`] writes the
//! rows outside a use case ([`Pushes::publish`] and its batch and "alone" forms), mints the tickets
//! a client subscribes with ([`Pushes::ticket`]), and holds what the platform needs to verify them
//! ([`Pushes::gateway_sync`]). Inside a use case a push is a plan step: `Plan::and_push`.

use std::fmt;
use std::sync::Arc;

use jiff::Timestamp;
use serde_json::Value;
use seroni_core::{Clock, Context, Ids};
use seroni_db::{Db, Tx};
use seroni_usecase::{OutboxWriter, Push, PushValidationError, Sink, UseCases};

use crate::tickets::{
    MAX_TICKET_TOPICS, TICKET_AUDIENCE, TICKET_TTL, TicketClaims, TicketCnf, TicketKeys,
};
use crate::topic::{TopicPattern, TopicRule, check_topic};

/// Why a push was not published.
#[derive(Debug, thiserror::Error)]
pub enum PublishError {
    /// The push breaks a rule of the contract (a topic, a type, the data, an id, a client code, or
    /// `push.max-data-bytes`); nothing was written.
    #[error(transparent)]
    Invalid(#[from] PushValidationError),
    /// The row could not be written.
    #[error("push: write the PUSH rows: {0}")]
    Write(String),
}

/// Why a ticket was not minted.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum TicketError {
    /// The request breaks the contract: no topics, more than [`MAX_TICKET_TOPICS`], a pattern that
    /// is not one, or a pattern of another application. No ticket was signed.
    #[error("push: {0}")]
    Refused(String),
    /// The claims could not be signed.
    #[error("push: sign the ticket: {0}")]
    Sign(String),
}

/// Why the checked mint ([`Pushes::ticket_checked`]) minted nothing. No variant names a topic.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum CheckedTicketError {
    /// No topic, more than [`MAX_TICKET_TOPICS`], or a topic that is not a well-formed concrete
    /// topic of this application (a pattern, a placeholder, another application's).
    #[error(
        "push: the request is not 1 to {MAX_TICKET_TOPICS} concrete topics of this application"
    )]
    Invalid,
    /// A topic no declared rule allows this `Context`; the whole request is refused.
    #[error("push: a topic is not allowed for this caller")]
    Forbidden,
    /// The claims could not be signed.
    #[error("push: sign the ticket")]
    Sign,
}

/// What binds a ticket further ([`Pushes::ticket_with`]).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TicketOptions {
    /// Binds the ticket to a DPoP key (`cnf.jkt`): the subscribe request must be authenticated
    /// with a field token bound to it.
    pub proof_key: Option<String>,
    /// The latest the stream may live (`stream-exp`); `None` for the gateway's default.
    pub stream_expiry: Option<Timestamp>,
}

/// A topic rule as the platform's push-sync endpoint takes it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayRule {
    /// The topic pattern.
    pub pattern: String,
    /// The permissions a subscriber needs, in the order declared.
    pub requires: Vec<String>,
    /// Whether anyone may subscribe.
    pub public: bool,
}

/// What the service syncs to the gateway with `POST /api/applications/{app}/push/sync`: the declared
/// rules and the JWKS of the public ticket keys, a declarative full replace.
#[derive(Debug, Clone, PartialEq)]
pub struct GatewaySync {
    /// The declared rules, in declaration order.
    pub rules: Vec<GatewayRule>,
    /// The JWKS (`{"keys":[...]}`) of `push.ticket.key`: public keys only.
    pub keys: Value,
}

struct Inner {
    application: String,
    rules: Vec<TopicRule>,
    keys: TicketKeys,
    max_data_bytes: usize,
    db: Db,
    clock: Arc<dyn Clock>,
    writer: OutboxWriter,
    ignored: Vec<&'static str>,
}

/// The built push module of one service. Cloning shares it.
#[derive(Clone)]
pub struct Pushes(Arc<Inner>);

impl fmt::Debug for Pushes {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Pushes")
            .field("application", &self.0.application)
            .field("rules", &self.0.rules.len())
            .field("max_data_bytes", &self.0.max_data_bytes)
            .finish_non_exhaustive()
    }
}

impl Pushes {
    #[expect(
        clippy::too_many_arguments,
        reason = "the one constructor, called by PushDeclared::build"
    )]
    pub(crate) fn new(
        application: String,
        rules: Vec<TopicRule>,
        keys: TicketKeys,
        max_data_bytes: usize,
        db: Db,
        clock: Arc<dyn Clock>,
        ids: Ids,
        ignored: Vec<&'static str>,
    ) -> Self {
        let writer = OutboxWriter::new(ids, Arc::clone(&clock));
        Self(Arc::new(Inner {
            application,
            rules,
            keys,
            max_data_bytes,
            db,
            clock,
            writer,
            ignored,
        }))
    }

    /// The application code: the first segment of every topic and the `iss` of every ticket.
    #[must_use]
    pub fn application(&self) -> &str {
        &self.0.application
    }

    /// `push.max-data-bytes`: the most bytes of compact JSON one push's data may hold.
    #[must_use]
    pub fn max_data_bytes(&self) -> usize {
        self.0.max_data_bytes
    }

    /// The declared topic rules, in declaration order.
    #[must_use]
    pub fn rules(&self) -> &[TopicRule] {
        &self.0.rules
    }

    /// The host settings that were set and are ignored (`push.max-streams` and the like), in
    /// declaration order; empty when none is. The build logged one warning naming them.
    #[must_use]
    pub fn ignored_settings(&self) -> &[&'static str] {
        &self.0.ignored
    }

    /// The runner with `push.max-data-bytes` applied: a push planned with `Plan::and_push` that
    /// holds more data fails the run as `INTERNAL` / `INVALID_PUSH`. Pushes always write `PUSH`
    /// rows, so there is nothing else to switch.
    #[must_use]
    pub fn configure_runner(&self, runner: &UseCases) -> UseCases {
        runner.with_push_max_data_bytes(self.0.max_data_bytes)
    }

    /// Writes one `PUSH` row in the caller's transaction `tx`, for the client of `cx`: the push is
    /// sent only if `tx` commits. It is not a plan step: inside a use case use `Plan::and_push`.
    ///
    /// # Errors
    ///
    /// [`PublishError::Invalid`] (nothing is written) or [`PublishError::Write`].
    pub async fn publish(&self, tx: &mut Tx, cx: &Context, push: Push) -> Result<(), PublishError> {
        self.publish_batch(tx, cx, &[push]).await
    }

    /// Writes one `PUSH` row per push, in order, in the caller's transaction `tx`. Every push is
    /// validated first; one that is not valid writes none of them.
    ///
    /// # Errors
    ///
    /// [`PublishError::Invalid`] (nothing is written) or [`PublishError::Write`].
    pub async fn publish_batch(
        &self,
        tx: &mut Tx,
        cx: &Context,
        pushes: &[Push],
    ) -> Result<(), PublishError> {
        for push in pushes {
            push.validate(self.0.max_data_bytes)?;
        }
        self.0
            .writer
            .write_pushes(tx, cx, pushes)
            .await
            .map_err(|e| PublishError::Write(e.to_string()))
    }

    /// Writes one `PUSH` row in a transaction of its own, committed at once: for a push that does
    /// not belong to a change (a broadcast, a heartbeat of a long job).
    ///
    /// # Errors
    ///
    /// [`PublishError::Invalid`] (nothing is written) or [`PublishError::Write`].
    pub async fn publish_alone(&self, cx: &Context, push: Push) -> Result<(), PublishError> {
        self.publish_batch_alone(cx, &[push]).await
    }

    /// [`Self::publish_batch`] in a transaction of its own, committed at once.
    ///
    /// # Errors
    ///
    /// [`PublishError::Invalid`] (nothing is written) or [`PublishError::Write`].
    pub async fn publish_batch_alone(
        &self,
        cx: &Context,
        pushes: &[Push],
    ) -> Result<(), PublishError> {
        for push in pushes {
            push.validate(self.0.max_data_bytes)?;
        }
        let mut tx = self
            .0
            .db
            .begin_read_committed()
            .await
            .map_err(|e| PublishError::Write(e.to_string()))?;
        self.publish_batch(&mut tx, cx, pushes).await?;
        tx.commit()
            .await
            .map_err(|e| PublishError::Write(e.to_string()))
    }

    /// Mints a ticket (push contract section 6.4) granting `topics` (patterns as in the rules, each
    /// placeholder matching any one segment, at most [`MAX_TICKET_TOPICS`]) to whoever holds it, for
    /// the client and principal of `cx`, valid for [`TICKET_TTL`]. Mint it in the service's own
    /// endpoint, after its own access check, for an authenticated caller only; the gateway verifies
    /// it with the synced keys and applies the synced rules.
    ///
    /// # Errors
    ///
    /// [`TicketError::Refused`] for no topics, too many, a malformed pattern or a pattern of another
    /// application.
    pub fn ticket(&self, cx: &Context, topics: &[&str]) -> Result<String, TicketError> {
        self.ticket_with(cx, &TicketOptions::default(), topics)
    }

    /// [`Self::ticket`] with a key binding or a stream expiry.
    ///
    /// # Errors
    ///
    /// As [`Self::ticket`].
    pub fn ticket_with(
        &self,
        cx: &Context,
        options: &TicketOptions,
        topics: &[&str],
    ) -> Result<String, TicketError> {
        if topics.is_empty() || topics.len() > MAX_TICKET_TOPICS {
            return Err(TicketError::Refused(format!(
                "a ticket grants 1 to {MAX_TICKET_TOPICS} topic patterns"
            )));
        }
        for t in topics {
            let pattern = TopicPattern::parse(t).map_err(TicketError::Refused)?;
            if pattern.application() != self.0.application {
                return Err(TicketError::Refused(format!(
                    "a ticket grants this application's topics ({}) only: {t}",
                    self.0.application
                )));
            }
        }
        let now = self.0.clock.now().as_second();
        let claims = TicketClaims {
            iss: self.0.application.clone(),
            aud: TICKET_AUDIENCE.to_owned(),
            client: cx.client().as_str().to_owned(),
            topics: topics.iter().map(|t| (*t).to_owned()).collect(),
            sub: cx.principal().map(|p| p.as_str().to_owned()),
            cnf: options
                .proof_key
                .as_ref()
                .map(|jkt| TicketCnf { jkt: jkt.clone() }),
            iat: now,
            exp: now + i64::try_from(TICKET_TTL.as_secs()).unwrap_or(120),
            stream_exp: options.stream_expiry.map(Timestamp::as_second),
        };
        self.0.keys.sign(&claims).map_err(TicketError::Sign)
    }

    /// The checked mint (push contract section 6.4a): a ticket for 1 to [`MAX_TICKET_TOPICS`]
    /// concrete topics of this application, only when every topic is allowed for `cx` by at least
    /// one declared rule ([`TopicRule::allows`], the evaluation the `rules` cases of
    /// `conformance/push/topics.json` fix). One topic no rule allows refuses the whole request and
    /// nothing is minted. This is the one place the check is made: the ticket routes call it. The
    /// plain [`Self::ticket`] stays for an application that does its own check (a pattern, a key
    /// binding, a stream expiry).
    ///
    /// # Errors
    ///
    /// [`CheckedTicketError`]; it names no topic.
    pub fn ticket_checked(
        &self,
        cx: &Context,
        topics: &[String],
    ) -> Result<String, CheckedTicketError> {
        if topics.is_empty() || topics.len() > MAX_TICKET_TOPICS {
            return Err(CheckedTicketError::Invalid);
        }
        let prefix = format!("{}:", self.0.application);
        if topics
            .iter()
            .any(|t| check_topic(t).is_err() || !t.starts_with(&prefix))
        {
            return Err(CheckedTicketError::Invalid);
        }
        let rules = &self.0.rules;
        if !topics
            .iter()
            .all(|t| rules.iter().any(|r| r.allows(Some(cx), t)))
        {
            return Err(CheckedTicketError::Forbidden);
        }
        let refs: Vec<&str> = topics.iter().map(String::as_str).collect();
        self.ticket(cx, &refs).map_err(|e| match e {
            TicketError::Refused(_) => CheckedTicketError::Invalid,
            TicketError::Sign(_) => CheckedTicketError::Sign,
        })
    }

    /// The JWKS (`{"keys":[...]}`) of `push.ticket.key`: public keys only, the signing key first.
    #[must_use]
    pub fn jwks(&self) -> Value {
        self.0.keys.jwks_value()
    }

    /// What the service syncs to the gateway: the declared rules and the JWKS of the ticket keys.
    #[must_use]
    pub fn gateway_sync(&self) -> GatewaySync {
        GatewaySync {
            rules: self
                .0
                .rules
                .iter()
                .map(|r| GatewayRule {
                    pattern: r.pattern().to_owned(),
                    requires: r.requires(),
                    public: r.is_public(),
                })
                .collect(),
            keys: self.jwks(),
        }
    }
}
