//! `Context`: who is acting, for which client, in which application (core contract section 3).
//!
//! A value passed explicitly to use cases and handlers; the framework never stores it in a static,
//! a thread-local or a task-local.

use std::any::Any;
use std::collections::HashSet;
use std::fmt;
use std::panic::{self, AssertUnwindSafe};
use std::str::FromStr;

use futures::FutureExt;
use serde::de::Error as DeError;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use tokio_util::sync::CancellationToken;

/// A text that is not a valid value of one of the context's id types.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{kind} {rule}: '{text}'")]
pub struct IdTextError {
    kind: &'static str,
    rule: &'static str,
    text: String,
}

fn is_client_id(s: &str) -> bool {
    let n = s.chars().count();
    (1..=100).contains(&n)
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn is_application_code(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty()
        && b[0].is_ascii_lowercase()
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

fn not_blank(s: &str) -> bool {
    !s.trim().is_empty()
}

fn is_permission(s: &str) -> bool {
    if s.trim().is_empty() {
        return false;
    }
    s.split(':').all(|seg| !seg.is_empty() && seg.trim() == seg)
}

// Six newtypes over validated text with identical conversions; the macro states the impls once:
// the constructor and the std, serde and (feature `sqlx`) sqlx impls.
macro_rules! text_id {
    ($name:ident, $check:path, $rule:literal) => {
        impl $name {
            /// Validates and wraps a text.
            ///
            /// # Errors
            ///
            #[doc = concat!("When the text ", $rule, ".")]
            pub fn new(text: impl Into<String>) -> Result<Self, IdTextError> {
                let text = text.into();
                if $check(&text) {
                    Ok(Self(text))
                } else {
                    Err(IdTextError {
                        kind: stringify!($name),
                        rule: $rule,
                        text,
                    })
                }
            }

            /// The text.
            #[must_use]
            pub fn as_str(&self) -> &str {
                &self.0
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(&self.0)
            }
        }

        impl fmt::Debug for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(f, "{}({:?})", stringify!($name), self.0)
            }
        }

        impl AsRef<str> for $name {
            fn as_ref(&self) -> &str {
                &self.0
            }
        }

        impl FromStr for $name {
            type Err = IdTextError;
            fn from_str(s: &str) -> Result<Self, Self::Err> {
                Self::new(s)
            }
        }

        impl TryFrom<String> for $name {
            type Error = IdTextError;
            fn try_from(s: String) -> Result<Self, Self::Error> {
                Self::new(s)
            }
        }

        impl TryFrom<&str> for $name {
            type Error = IdTextError;
            fn try_from(s: &str) -> Result<Self, Self::Error> {
                Self::new(s)
            }
        }

        impl Serialize for $name {
            fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
                s.serialize_str(&self.0)
            }
        }

        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
                Self::new(String::deserialize(d)?).map_err(DeError::custom)
            }
        }

        #[cfg(feature = "sqlx")]
        impl sqlx::Type<sqlx::Postgres> for $name {
            fn type_info() -> sqlx::postgres::PgTypeInfo {
                <String as sqlx::Type<sqlx::Postgres>>::type_info()
            }
            fn compatible(ty: &sqlx::postgres::PgTypeInfo) -> bool {
                <String as sqlx::Type<sqlx::Postgres>>::compatible(ty)
            }
        }

        #[cfg(feature = "sqlx")]
        impl sqlx::Encode<'_, sqlx::Postgres> for $name {
            fn encode_by_ref(
                &self,
                buf: &mut sqlx::postgres::PgArgumentBuffer,
            ) -> Result<sqlx::encode::IsNull, sqlx::error::BoxDynError> {
                <&str as sqlx::Encode<'_, sqlx::Postgres>>::encode(self.as_str(), buf)
            }
        }

        #[cfg(feature = "sqlx")]
        impl<'r> sqlx::Decode<'r, sqlx::Postgres> for $name {
            fn decode(
                value: sqlx::postgres::PgValueRef<'r>,
            ) -> Result<Self, sqlx::error::BoxDynError> {
                let text = <&str as sqlx::Decode<'r, sqlx::Postgres>>::decode(value)?;
                Ok(Self::new(text)?)
            }
        }
    };
}

/// Identifies a client (the tenant), `[A-Za-z0-9._-]{1,100}`. Always present in a [`Context`].
///
/// It never contains `:`, so it can be embedded in composite keys (locks, cache) without two
/// clients producing the same key.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ClientId(String);

text_id!(ClientId, is_client_id, "must match [A-Za-z0-9._-]{1,100}");

/// Identifies the user or service account acting. Not blank.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct PrincipalId(String);

text_id!(PrincipalId, not_blank, "must not be blank");

/// The application's code, `[a-z][a-z0-9-]*`.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ApplicationCode(String);

text_id!(
    ApplicationCode,
    is_application_code,
    "must match [a-z][a-z0-9-]*"
);

/// Follows a request into logs, jobs and events. Not blank; generated when absent.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct CorrelationId(String);

text_id!(CorrelationId, not_blank, "must not be blank");

/// The event or message that caused this work. Not blank.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct CausationId(String);

text_id!(CausationId, not_blank, "must not be blank");

/// The job or run this work belongs to. Not blank.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ExecutionId(String);

text_id!(ExecutionId, not_blank, "must not be blank");

impl CorrelationId {
    /// A new random correlation id (a UUID, as the Java framework generates).
    #[must_use]
    pub fn generate() -> Self {
        Self(uuid::Uuid::new_v4().to_string())
    }
}

impl ClientId {
    /// The platform client id (`_platform`), used for platform-scoped work (scheduled jobs,
    /// deliveries without a client, or requests whose principal has no client).
    #[must_use]
    pub fn platform() -> Self {
        Self("_platform".to_owned())
    }

    /// Whether this client id is `_platform`.
    #[must_use]
    pub fn is_platform(&self) -> bool {
        self.0 == "_platform"
    }
}

/// A permission string: `:`-separated non-empty segments without surrounding whitespace, e.g.
/// `orders:sales:order:write`. A held permission may use `*` for a segment.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Permission(String);

text_id!(
    Permission,
    is_permission,
    "must not be blank and must have non-empty, untrimmed-free ':'-separated segments"
);

impl Permission {
    /// Whether this held permission matches `required`: same number of `:`-separated segments, and
    /// each held segment is `*` or equal to the required segment.
    #[must_use]
    pub fn matches(&self, required: &Self) -> bool {
        let mut held = self.0.split(':');
        let mut wanted = required.0.split(':');
        loop {
            match (held.next(), wanted.next()) {
                (Some(h), Some(w)) => {
                    if h != "*" && h != w {
                        return false;
                    }
                }
                (None, None) => return true,
                (Some(_), None) | (None, Some(_)) => return false,
            }
        }
    }
}

/// The tier value of a platform operator (`ANCHOR`).
pub const TIER_ANCHOR: &str = "ANCHOR";

/// What kind of principal is acting (core contract section 3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum PrincipalKind {
    /// A human user.
    User,
    /// A service account (receivers, scheduled jobs, webhooks).
    Service,
    /// A field worker authenticated via the field plane (RFC 9449 DPoP).
    FieldWorker,
}

impl PrincipalKind {
    /// The wire/log string (`USER`, `SERVICE`, `FIELD_WORKER`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::User => "USER",
            Self::Service => "SERVICE",
            Self::FieldWorker => "FIELD_WORKER",
        }
    }
}

impl fmt::Display for PrincipalKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// The operator acting behind a context whose principal is someone else (e.g. a supervisor or
/// platform user impersonating a field worker; sessions contract section 15.5).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Actor {
    /// The actor's id (never blank).
    pub id: String,
    /// `"field_worker"` or `"principal"`.
    pub actor_type: String,
    /// Optional display name.
    pub name: String,
}

/// Who is acting, for which client, in which application.
#[derive(Clone, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub struct Context {
    client: ClientId,
    principal: Option<PrincipalId>,
    principal_kind: Option<PrincipalKind>,
    application: Option<ApplicationCode>,
    correlation: CorrelationId,
    causation: Option<CausationId>,
    execution: Option<ExecutionId>,
    permissions: Vec<Permission>,
    actor: Option<Actor>,
    subject_name: Option<String>,
    tier: Option<String>,
}

impl Context {
    /// A context for a client, with a generated correlation id.
    #[must_use]
    pub fn new(client: ClientId) -> Self {
        Self {
            client,
            principal: None,
            principal_kind: None,
            application: None,
            correlation: CorrelationId::generate(),
            causation: None,
            execution: None,
            permissions: Vec::new(),
            actor: None,
            subject_name: None,
            tier: None,
        }
    }

    /// A service context for work a service does for a client on its own account (principal of
    /// kind [`PrincipalKind::Service`], fresh correlation id, no permissions).
    #[must_use]
    pub fn service(client: ClientId, principal: PrincipalId) -> Self {
        Self::new(client).with_principal_of_kind(principal, PrincipalKind::Service)
    }

    /// Copies for another client while preserving principal, kind, application, correlation,
    /// causation, execution, permissions, actor, subject name and tier (core contract section 3a).
    #[must_use]
    pub fn for_client(&self, client: ClientId) -> Self {
        let mut copy = self.clone();
        copy.client = client;
        copy
    }

    /// Copies with a principal and clears kind, actor, subject name and tier (so metadata from an
    /// earlier principal never leaks onto a new one).
    #[must_use]
    pub fn with_principal(mut self, principal: PrincipalId) -> Self {
        self.principal = Some(principal);
        self.principal_kind = None;
        self.actor = None;
        self.subject_name = None;
        self.tier = None;
        self
    }

    /// Copies with a principal and its kind.
    #[must_use]
    pub fn with_principal_of_kind(mut self, principal: PrincipalId, kind: PrincipalKind) -> Self {
        self = self.with_principal(principal);
        self.principal_kind = Some(kind);
        self
    }

    /// Copies with an acting operator (impersonation). Panics if `actor.id` is blank.
    ///
    /// # Panics
    ///
    /// When `actor.id` is blank.
    #[must_use]
    #[expect(clippy::panic, reason = "blank actor id is a programming error")]
    pub fn with_actor(mut self, actor: Actor) -> Self {
        if actor.id.trim().is_empty() {
            panic!("Context::with_actor called with a blank actor id");
        }
        self.actor = Some(actor);
        self
    }

    /// Copies with the principal's display name (call after setting the principal).
    ///
    /// # Panics
    ///
    /// When `name` is blank.
    #[must_use]
    #[expect(clippy::panic, reason = "blank subject name is a programming error")]
    pub fn with_subject_name(mut self, name: impl Into<String>) -> Self {
        let name = name.into();
        if name.trim().is_empty() {
            panic!("Context::with_subject_name called with a blank name");
        }
        self.subject_name = Some(name);
        self
    }

    /// Copies with the principal's tier (`ANCHOR`, `PARTNER`, `CLIENT`; call after setting the
    /// principal).
    ///
    /// # Panics
    ///
    /// When `tier` is blank.
    #[must_use]
    #[expect(clippy::panic, reason = "blank tier is a programming error")]
    pub fn with_tier(mut self, tier: impl Into<String>) -> Self {
        let tier = tier.into();
        if tier.trim().is_empty() {
            panic!("Context::with_tier called with a blank tier");
        }
        self.tier = Some(tier);
        self
    }

    /// Copies with exactly these permissions (deduplicated, preserving order).
    #[must_use]
    pub fn with_permissions(mut self, permissions: impl IntoIterator<Item = Permission>) -> Self {
        let mut out = Vec::new();
        for p in permissions {
            if !out.contains(&p) {
                out.push(p);
            }
        }
        self.permissions = out;
        self
    }

    /// Copies with an application.
    #[must_use]
    pub fn with_application(mut self, application: ApplicationCode) -> Self {
        self.application = Some(application);
        self
    }

    /// Copies with a correlation id, for example one received from a caller.
    #[must_use]
    pub fn with_correlation(mut self, correlation: CorrelationId) -> Self {
        self.correlation = correlation;
        self
    }

    /// Copies with a causation id.
    #[must_use]
    pub fn with_causation(mut self, causation: CausationId) -> Self {
        self.causation = Some(causation);
        self
    }

    /// Copies with an execution id.
    #[must_use]
    pub fn with_execution(mut self, execution: ExecutionId) -> Self {
        self.execution = Some(execution);
        self
    }

    /// The client.
    #[must_use]
    pub fn client(&self) -> &ClientId {
        &self.client
    }

    /// The principal, when one is acting.
    #[must_use]
    pub fn principal(&self) -> Option<&PrincipalId> {
        self.principal.as_ref()
    }

    /// The principal's kind, when known.
    #[must_use]
    pub fn principal_kind(&self) -> Option<PrincipalKind> {
        self.principal_kind
    }

    /// The acting operator (impersonation), when present.
    #[must_use]
    pub fn actor(&self) -> Option<&Actor> {
        self.actor.as_ref()
    }

    /// The principal's display name, when known.
    #[must_use]
    pub fn subject_name(&self) -> Option<&str> {
        self.subject_name.as_deref()
    }

    /// The principal's tier (`ANCHOR`, `PARTNER`, `CLIENT`), when known.
    #[must_use]
    pub fn tier(&self) -> Option<&str> {
        self.tier.as_deref()
    }

    /// Whether the principal is a platform operator (tier is exactly `ANCHOR`).
    #[must_use]
    pub fn is_platform_operator(&self) -> bool {
        self.tier.as_deref() == Some(TIER_ANCHOR)
    }

    /// The held permissions.
    #[must_use]
    pub fn permissions(&self) -> &[Permission] {
        &self.permissions
    }

    /// Whether some held permission matches `required` (segment-wise, `*` matches any single
    /// segment).
    #[must_use]
    pub fn has_permission(&self, required: &Permission) -> bool {
        self.permissions.iter().any(|held| held.matches(required))
    }

    /// The application, when known.
    #[must_use]
    pub fn application(&self) -> Option<&ApplicationCode> {
        self.application.as_ref()
    }

    /// The correlation id.
    #[must_use]
    pub fn correlation(&self) -> &CorrelationId {
        &self.correlation
    }

    /// The causation id, when known.
    #[must_use]
    pub fn causation(&self) -> Option<&CausationId> {
        self.causation.as_ref()
    }

    /// The execution id, when known.
    #[must_use]
    pub fn execution(&self) -> Option<&ExecutionId> {
        self.execution.as_ref()
    }
}

/// Outcome of running a per-client task in [`each_client`].
#[derive(Debug)]
pub struct ClientResult<R, E> {
    /// The client that ran.
    pub client: ClientId,
    /// `Ok(value)` on success, `Err(failure)` on error or panic.
    pub outcome: Result<R, ClientTaskError<E>>,
}

impl<R, E> ClientResult<R, E> {
    /// Whether the task succeeded.
    #[must_use]
    pub fn is_done(&self) -> bool {
        self.outcome.is_ok()
    }

    /// Whether the task failed or panicked.
    #[must_use]
    pub fn is_failed(&self) -> bool {
        self.outcome.is_err()
    }
}

/// Failure of a single client in [`each_client`].
#[derive(Debug)]
pub enum ClientTaskError<E> {
    /// The task returned an error.
    Error(E),
    /// The task panicked.
    Panicked(String),
}

impl<E: fmt::Display> fmt::Display for ClientTaskError<E> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Error(e) => write!(f, "{e}"),
            Self::Panicked(msg) => write!(f, "client task panicked: {msg}"),
        }
    }
}

/// Runs `task` sequentially for each distinct client in `clients`, passing `base.for_client(c)`
/// (core contract section 3a). Duplicates run once. A failure or panic is logged and recorded for
/// that client without stopping the others. Stops starting further clients once `stop` is
/// cancelled.
pub async fn each_client<R, E, F, Fut>(
    base: &Context,
    clients: impl IntoIterator<Item = ClientId>,
    stop: &CancellationToken,
    mut task: F,
) -> Vec<ClientResult<R, E>>
where
    E: fmt::Display,
    F: FnMut(Context) -> Fut,
    Fut: Future<Output = Result<R, E>>,
{
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for client in clients {
        if stop.is_cancelled() {
            break;
        }
        if !seen.insert(client.clone()) {
            continue;
        }
        let cx = base.for_client(client.clone());
        let outcome = match panic::catch_unwind(AssertUnwindSafe(|| task(cx.clone()))) {
            Ok(fut) => match AssertUnwindSafe(fut).catch_unwind().await {
                Ok(Ok(v)) => Ok(v),
                Ok(Err(e)) => {
                    tracing::error!(
                        client = %cx.client(),
                        correlation_id = %cx.correlation(),
                        error = %e,
                        "work for client failed"
                    );
                    Err(ClientTaskError::Error(e))
                }
                Err(payload) => {
                    let msg = panic_message(&*payload);
                    tracing::error!(
                        client = %cx.client(),
                        correlation_id = %cx.correlation(),
                        panic = %msg,
                        "work for client panicked"
                    );
                    Err(ClientTaskError::Panicked(msg))
                }
            },
            Err(payload) => {
                let msg = panic_message(&*payload);
                tracing::error!(
                    client = %cx.client(),
                    correlation_id = %cx.correlation(),
                    panic = %msg,
                    "work for client panicked"
                );
                Err(ClientTaskError::Panicked(msg))
            }
        };
        out.push(ClientResult { client, outcome });
    }
    out
}

fn panic_message(payload: &(dyn Any + Send)) -> String {
    if let Some(s) = payload.downcast_ref::<&str>() {
        (*s).to_owned()
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else {
        "unknown panic".to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn client_id_pattern() {
        assert!(ClientId::new("acme-01.eu_x").is_ok());
        assert!(ClientId::new("a".repeat(100)).is_ok());
        assert!(ClientId::new("a".repeat(101)).is_err());
        assert!(ClientId::new("").is_err());
        assert!(ClientId::new("a:b").is_err());
        assert!(ClientId::new("é").is_err());
    }

    #[test]
    fn application_code_pattern() {
        assert!(ApplicationCode::new("orders-demo2").is_ok());
        assert!(ApplicationCode::new("Orders").is_err());
        assert!(ApplicationCode::new("2orders").is_err());
        assert!(ApplicationCode::new("").is_err());
    }

    #[test]
    fn blank_ids_are_refused() {
        assert!(PrincipalId::new(" ").is_err());
        assert!(CorrelationId::new("").is_err());
        assert!(CausationId::new("evt").is_ok());
    }

    #[test]
    fn context_carries_every_field() {
        let ctx = Context::new(ClientId::new("acme").unwrap())
            .with_principal(PrincipalId::new("u1").unwrap())
            .with_application(ApplicationCode::new("orders").unwrap())
            .with_causation(CausationId::new("evt").unwrap())
            .with_execution(ExecutionId::new("run").unwrap());
        assert_eq!(ctx.client().as_str(), "acme");
        assert_eq!(ctx.principal().unwrap().as_str(), "u1");
        assert_eq!(ctx.application().unwrap().as_str(), "orders");
        assert!(!ctx.correlation().as_str().is_empty());
        assert_eq!(ctx.causation().unwrap().as_str(), "evt");
        assert_eq!(ctx.execution().unwrap().as_str(), "run");
    }

    #[test]
    fn serde_validates() {
        let ok: ClientId = serde_json::from_str("\"acme\"").unwrap();
        assert_eq!(ok.as_str(), "acme");
        assert!(serde_json::from_str::<ClientId>("\"a:b\"").is_err());
    }
}
