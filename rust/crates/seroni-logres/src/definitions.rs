//! Application definitions (event types, roles, subscriptions, scheduled jobs) and target URL resolution.

use std::collections::BTreeSet;
use std::net::{Ipv4Addr, Ipv6Addr};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use seroni_admin::{AdminSection, operators_only_conflicts};
use url::Url;

/// Declared scheduled job for FlowCatalyst platform definition sync.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledJobDef {
    /// Unique job code (`[a-z0-9][a-z0-9._-]*`).
    pub code: String,
    /// Human-readable display name.
    pub name: String,
    /// Cron expression.
    pub cron_expression: String,
    /// Optional target URL (absolute `http(s)://...` or path `/...`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_url: Option<String>,
    /// Whether overlapping executions are permitted.
    #[serde(default)]
    pub concurrent: bool,
    /// Whether the platform tracks completion callbacks. Defaults to `false`, as in the Go and
    /// Java frameworks; opt in with [`ScheduledJobDef::tracking`].
    #[serde(default)]
    pub tracks_completion: bool,
    /// Further cron expressions (six fields, seconds first); the job fires on each.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub additional_crons: Vec<String>,
    /// Optional description.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
    /// IANA time zone the crons are evaluated in; empty is the platform's default (UTC).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub timezone: String,
    /// JSON value sent with every firing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<Value>,
    /// Per-firing timeout in seconds; 0 is the platform's default.
    #[serde(default)]
    pub timeout_seconds: u32,
    /// Delivery attempts per firing; 0 is the platform's default.
    #[serde(default)]
    pub delivery_max_attempts: u32,
}

impl ScheduledJobDef {
    /// Creates a new scheduled job definition.
    #[must_use]
    pub fn new(
        code: impl Into<String>,
        name: impl Into<String>,
        cron_expression: impl Into<String>,
    ) -> Self {
        Self {
            code: code.into(),
            name: name.into(),
            cron_expression: cron_expression.into(),
            target_url: None,
            concurrent: false,
            tracks_completion: false,
            additional_crons: Vec::new(),
            description: String::new(),
            timezone: String::new(),
            payload: None,
            timeout_seconds: 0,
            delivery_max_attempts: 0,
        }
    }

    /// Adds a further cron expression.
    #[must_use]
    pub fn with_cron(mut self, cron_expression: impl Into<String>) -> Self {
        self.additional_crons.push(cron_expression.into());
        self
    }

    /// Sets the description.
    #[must_use]
    pub fn with_description(mut self, description: impl Into<String>) -> Self {
        self.description = description.into();
        self
    }

    /// Evaluates the crons in an IANA time zone.
    #[must_use]
    pub fn in_zone(mut self, timezone: impl Into<String>) -> Self {
        self.timezone = timezone.into();
        self
    }

    /// Sends `payload` with every firing.
    #[must_use]
    pub fn with_payload(mut self, payload: Value) -> Self {
        self.payload = Some(payload);
        self
    }

    /// Lets a new firing start while the previous one runs.
    #[must_use]
    pub const fn allowing_concurrent(mut self, concurrent: bool) -> Self {
        self.concurrent = concurrent;
        self
    }

    /// Sets whether the platform waits for the completion report.
    #[must_use]
    pub const fn tracking(mut self, tracks_completion: bool) -> Self {
        self.tracks_completion = tracks_completion;
        self
    }

    /// Sets the per-firing timeout in seconds (0 is the platform's default).
    #[must_use]
    pub const fn with_timeout_seconds(mut self, seconds: u32) -> Self {
        self.timeout_seconds = seconds;
        self
    }

    /// Sets the delivery attempts per firing (0 is the platform's default).
    #[must_use]
    pub const fn with_delivery_attempts(mut self, attempts: u32) -> Self {
        self.delivery_max_attempts = attempts;
        self
    }

    /// Every cron expression of the job, the first one first.
    #[must_use]
    pub fn crons(&self) -> Vec<String> {
        let mut out = Vec::with_capacity(1 + self.additional_crons.len());
        out.push(self.cron_expression.clone());
        out.extend(self.additional_crons.iter().cloned());
        out
    }

    /// Sets an explicit target URL or same-service path.
    #[must_use]
    pub fn with_target_url(mut self, target: impl Into<String>) -> Self {
        self.target_url = Some(target.into());
        self
    }
}

/// Declared platform role for definition sync.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleDef {
    /// The role's name: as the platform holds it and a sign-in carries it (`"{app}:{role}"`), or
    /// without the application's prefix (`"{role}"`). The sync sends the name without the prefix;
    /// the platform adds it.
    pub name: String,
    /// Display name.
    pub display_name: String,
    /// Optional description.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Whether client administrators may assign this role.
    pub client_managed: bool,
    /// Permissions granted by this role.
    pub permissions: Vec<String>,
}

impl RoleDef {
    /// Starts a role that grants `permissions`, not client-managed.
    #[must_use]
    pub fn new<I, S>(name: impl Into<String>, permissions: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        Self {
            name: name.into(),
            display_name: String::new(),
            description: None,
            client_managed: false,
            permissions: permissions.into_iter().map(Into::into).collect(),
        }
    }

    /// Sets the display name.
    #[must_use]
    pub fn with_display_name(mut self, display_name: impl Into<String>) -> Self {
        self.display_name = display_name.into();
        self
    }

    /// Sets the description.
    #[must_use]
    pub fn with_description(mut self, description: impl Into<String>) -> Self {
        self.description = Some(description.into());
        self
    }

    /// Marks the role client-managed: a client's own administrators may assign it. The sync
    /// sends `clientManaged: true`; a role not marked is sent without the flag, which the
    /// platform stores as false.
    #[must_use]
    pub const fn with_client_managed(mut self) -> Self {
        self.client_managed = true;
        self
    }
}

/// An event type the application publishes: `{application}:{domain}:{aggregate}:{action}`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EventTypeDef {
    /// The four-segment code.
    pub code: String,
    /// Display name.
    pub name: String,
    /// Description; empty is not sent.
    pub description: String,
}

/// A job type the application sends, declared in its definitions so the module lists it
/// (write-path contract section 7b). It is not synced to the platform.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JobTypeDef {
    /// The job type's code.
    pub code: String,
    /// The Rust type of its payload, as [`std::any::type_name`] prints it.
    pub payload_type: String,
    /// The module that declared it (set by [`crate::Definitions::catalog`]; empty before).
    pub module: String,
}

/// A permission of the application. Permissions reach the platform only inside the roles that
/// grant them; one no role grants is a warning at sync.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PermissionDef {
    /// The four-segment code.
    pub code: String,
    /// Description.
    pub description: String,
}

/// A connection of the application, so a subscription's connection code resolves.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnectionDef {
    /// Code (`[a-z][a-z0-9_-]*`).
    pub code: String,
    /// Display name.
    pub name: String,
    /// Description; empty is not sent.
    pub description: String,
}

/// A dispatch pool.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DispatchPoolDef {
    /// Code (`[a-z][a-z0-9_-]*`).
    pub code: String,
    /// Display name.
    pub name: String,
    /// Description; empty is not sent.
    pub description: String,
    /// Messages per minute; 0 is no rate limit.
    pub rate_limit: u32,
    /// Deliveries at once; 0 is the platform's default.
    pub concurrency: u32,
}

impl DispatchPoolDef {
    /// Starts a pool with no rate limit and the platform's default concurrency.
    #[must_use]
    pub fn new(code: impl Into<String>, name: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            name: name.into(),
            description: String::new(),
            rate_limit: 0,
            concurrency: 0,
        }
    }

    /// Sets the description.
    #[must_use]
    pub fn with_description(mut self, description: impl Into<String>) -> Self {
        self.description = description.into();
        self
    }

    /// Caps the pool at `per_minute` messages per minute.
    #[must_use]
    pub const fn with_rate_limit(mut self, per_minute: u32) -> Self {
        self.rate_limit = per_minute;
        self
    }

    /// Sets how many deliveries run at once.
    #[must_use]
    pub const fn with_concurrency(mut self, concurrency: u32) -> Self {
        self.concurrency = concurrency;
        self
    }
}

/// How a subscription delivers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeliveryMode {
    /// Delivers each message at once.
    Immediate,
    /// Holds a message group's later messages while one fails.
    BlockOnError,
}

impl DeliveryMode {
    /// The mode as the platform spells it.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Immediate => "IMMEDIATE",
            Self::BlockOnError => "BLOCK_ON_ERROR",
        }
    }
}

/// A subscription: delivers event types to a target, an absolute `http(s)` URL or a path that
/// resolves against `flowcatalyst.subscription-target-base-url` (for one of the service's own
/// dispatch endpoints, the value of [`crate::Receivers::dispatch_target`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SubscriptionDef {
    /// Code (`[a-z][a-z0-9_-]*`).
    pub code: String,
    /// Display name.
    pub name: String,
    /// Description; empty is not sent.
    pub description: String,
    /// Absolute `http(s)` URL, or a path starting with `/`.
    pub target: String,
    /// The event type codes delivered; at least one.
    pub event_types: Vec<String>,
    /// Code of the delivering connection; empty is the platform's default.
    pub connection_code: String,
    /// Whether `connection_code` names a shared (application-less) connection.
    pub shared_connection: bool,
    /// Code of the dispatch pool; empty is the platform's default.
    pub dispatch_pool_code: String,
    /// Delivery mode; `None` is the platform's default.
    pub mode: Option<DeliveryMode>,
    /// Retries; 0 is the platform's default.
    pub max_retries: u32,
    /// Per-delivery timeout in seconds; 0 is the platform's default.
    pub timeout_seconds: u32,
    /// Whether only the event's data is delivered, without the envelope.
    pub data_only: bool,
}

impl SubscriptionDef {
    /// Starts a subscription to `event_types`.
    #[must_use]
    pub fn new<I, S>(
        code: impl Into<String>,
        name: impl Into<String>,
        target: impl Into<String>,
        event_types: I,
    ) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        Self {
            code: code.into(),
            name: name.into(),
            description: String::new(),
            target: target.into(),
            event_types: event_types.into_iter().map(Into::into).collect(),
            connection_code: String::new(),
            shared_connection: false,
            dispatch_pool_code: String::new(),
            mode: None,
            max_retries: 0,
            timeout_seconds: 0,
            data_only: false,
        }
    }

    /// Sets the description.
    #[must_use]
    pub fn with_description(mut self, description: impl Into<String>) -> Self {
        self.description = description.into();
        self
    }

    /// Delivers through one of this application's connections.
    #[must_use]
    pub fn via_connection(mut self, code: impl Into<String>) -> Self {
        self.connection_code = code.into();
        self.shared_connection = false;
        self
    }

    /// Delivers through a shared (application-less) connection.
    #[must_use]
    pub fn via_shared_connection(mut self, code: impl Into<String>) -> Self {
        self.connection_code = code.into();
        self.shared_connection = true;
        self
    }

    /// Dispatches in a pool.
    #[must_use]
    pub fn in_pool(mut self, code: impl Into<String>) -> Self {
        self.dispatch_pool_code = code.into();
        self
    }

    /// Sets the delivery mode.
    #[must_use]
    pub const fn with_mode(mut self, mode: DeliveryMode) -> Self {
        self.mode = Some(mode);
        self
    }

    /// Sets the retries (0 is the platform's default).
    #[must_use]
    pub const fn with_max_retries(mut self, retries: u32) -> Self {
        self.max_retries = retries;
        self
    }

    /// Sets the per-delivery timeout in seconds (0 is the platform's default).
    #[must_use]
    pub const fn with_timeout_seconds(mut self, seconds: u32) -> Self {
        self.timeout_seconds = seconds;
        self
    }

    /// Delivers only the event's data, without the envelope.
    #[must_use]
    pub const fn data_only(mut self) -> Self {
        self.data_only = true;
        self
    }
}

/// A documented process: `{application}:{subdomain}:{process}`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessDef {
    /// The three-segment code.
    pub code: String,
    /// Display name.
    pub name: String,
    /// Description; empty is not sent.
    pub description: String,
    /// The diagram source, stored as written.
    pub body: String,
    /// The diagram language; empty is the platform's default (`mermaid`).
    pub diagram_type: String,
    /// Tags.
    pub tags: Vec<String>,
}

/// A documentation page: a kebab-case slug and its Markdown content.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocDef {
    /// Kebab-case slug, unique in the application.
    pub slug: String,
    /// Markdown content.
    pub content: String,
    /// Title; empty lets the platform take the content's first heading.
    pub title: String,
}

/// A message type for mail-type definition sync (`POST /api/applications/{app}/mail-types/sync`,
/// mail contract sections 2 and 15).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailTypeDef {
    /// Four-segment code `{application}:{subdomain}:{aggregate}:{message}`.
    pub code: String,
    /// Operator-facing display name.
    pub name: String,
    /// Optional description; empty is omitted from the sync body.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
    /// Default repeat suppression window in whole seconds (`0` for off, up to `86400` / 24 h).
    #[serde(default)]
    pub repeat_window_seconds: i64,
}

impl MailTypeDef {
    /// Starts a mail type definition with an empty description and repeat suppression off (`0`).
    #[must_use]
    pub fn new(code: impl Into<String>, name: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            name: name.into(),
            description: String::new(),
            repeat_window_seconds: 0,
        }
    }

    /// Sets the operator-facing description.
    #[must_use]
    pub fn with_description(mut self, description: impl Into<String>) -> Self {
        self.description = description.into();
        self
    }

    /// Sets the default repeat suppression window in whole seconds (`0` to `86400`).
    #[must_use]
    pub const fn with_repeat_window_seconds(mut self, seconds: i64) -> Self {
        self.repeat_window_seconds = seconds;
        self
    }
}

/// A declarative push topic rule synced to the platform's push gateway
/// (`POST /api/applications/{app}/push/sync`, push contract amendment 17.17).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushRuleDef {
    /// Topic pattern `{application}:{segment|{placeholder}}...`.
    pub pattern: String,
    /// Permissions required to subscribe; empty is omitted from JSON.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub requires: Vec<String>,
    /// Whether unauthenticated subscribers are permitted; `false` is omitted from JSON.
    #[serde(default)]
    pub public: bool,
}

impl PushRuleDef {
    /// Creates a protected topic rule requiring `{principal}` in `pattern` and/or the listed
    /// `requires` permissions.
    #[must_use]
    pub fn new<I, S>(pattern: impl Into<String>, requires: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        Self {
            pattern: pattern.into(),
            requires: requires.into_iter().map(Into::into).collect(),
            public: false,
        }
    }

    /// Creates a deliberately public topic rule (permits unauthenticated subscribers).
    #[must_use]
    pub fn public(pattern: impl Into<String>) -> Self {
        Self {
            pattern: pattern.into(),
            requires: Vec::new(),
            public: true,
        }
    }
}

/// Push gateway sync payload: declarative topic rules and the public JWKS of ticket signing keys
/// (`POST /api/applications/{app}/push/sync`, push contract amendment 17.17).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushSyncDef {
    /// Topic subscription rules in declaration order.
    pub rules: Vec<PushRuleDef>,
    /// Public JWKS JSON object (`{"keys": [...]}`) for verifying push tickets; must never contain
    /// private key material (`"d"`).
    pub keys: Value,
}

impl PushSyncDef {
    /// Creates a push gateway sync definition from `rules` and the public JWKS `keys`.
    #[must_use]
    pub fn new(rules: impl IntoIterator<Item = PushRuleDef>, keys: Value) -> Self {
        Self {
            rules: rules.into_iter().collect(),
            keys,
        }
    }

    /// Appends a topic rule.
    #[must_use]
    pub fn with_rule(mut self, rule: PushRuleDef) -> Self {
        self.rules.push(rule);
        self
    }
}

/// Value type of a feature flag (`BOOL` or closed `ENUM`, flags contract section 2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum FlagValueType {
    /// Boolean flag.
    Bool,
    /// Closed string enum flag.
    Enum,
}

impl FlagValueType {
    /// The value type as the platform spells it (`"BOOL"` or `"ENUM"`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Bool => "BOOL",
            Self::Enum => "ENUM",
        }
    }
}

/// Expected lifetime of a feature flag (flags contract section 2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum FlagLifecycle {
    /// Short-lived release toggle.
    Release,
    /// Time-boxed experiment.
    Experiment,
    /// Permanent operational kill switch.
    KillSwitch,
    /// Permanent capability flag.
    Permanent,
}

impl FlagLifecycle {
    /// The lifecycle as the platform spells it.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Release => "RELEASE",
            Self::Experiment => "EXPERIMENT",
            Self::KillSwitch => "KILL_SWITCH",
            Self::Permanent => "PERMANENT",
        }
    }
}

/// Who may mutate per-client overrides of a feature flag (flags contract section 2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum FlagGovernance {
    /// Restricted to platform operators (default).
    #[default]
    OperatorsOnly,
    /// Client administrators may toggle unlocked overrides for their own client.
    ClientManaged,
}

impl FlagGovernance {
    /// The governance policy as the platform spells it.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::OperatorsOnly => "OPERATORS_ONLY",
            Self::ClientManaged => "CLIENT_MANAGED",
        }
    }
}

/// A code-declared feature flag for platform sync (`POST /api/applications/{app}/flags/sync`,
/// flags contract sections 2 and 5).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FlagDef {
    /// Flag key (`^[a-z][a-z0-9._-]{0,99}$`).
    pub key: String,
    /// `BOOL` or closed `ENUM`.
    pub value_type: FlagValueType,
    /// Allowed variants for an `ENUM` flag (empty for `BOOL`).
    pub allowed_values: Vec<String>,
    /// Code-declared default value (`Value::Bool` for `BOOL`, `Value::String` for `ENUM`).
    pub default_value: Value,
    /// Human-readable description (at most 500 characters; empty is omitted from JSON).
    pub description: String,
    /// Optional lifecycle (`RELEASE`, `EXPERIMENT`, `KILL_SWITCH`, `PERMANENT`).
    pub lifecycle: Option<FlagLifecycle>,
    /// Optional governance policy (`OPERATORS_ONLY`, `CLIENT_MANAGED`).
    pub governance: Option<FlagGovernance>,
    /// Whether the flag is exposed to client UIs (`false` is omitted from JSON).
    pub expose_to_client: bool,
    /// Optional `YYYY-MM-DD` review date; empty/`None` is omitted from JSON.
    pub review_after: Option<String>,
}

impl FlagDef {
    /// Starts a `BOOL` feature flag definition.
    #[must_use]
    pub fn bool_flag(key: impl Into<String>, default_value: bool) -> Self {
        Self {
            key: key.into(),
            value_type: FlagValueType::Bool,
            allowed_values: Vec::new(),
            default_value: Value::Bool(default_value),
            description: String::new(),
            lifecycle: Some(FlagLifecycle::Release),
            governance: Some(FlagGovernance::OperatorsOnly),
            expose_to_client: false,
            review_after: None,
        }
    }

    /// Starts a closed `ENUM` feature flag definition.
    #[must_use]
    pub fn enum_flag<I, S>(
        key: impl Into<String>,
        allowed_values: I,
        default_value: impl Into<String>,
    ) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        Self {
            key: key.into(),
            value_type: FlagValueType::Enum,
            allowed_values: allowed_values.into_iter().map(Into::into).collect(),
            default_value: Value::String(default_value.into()),
            description: String::new(),
            lifecycle: Some(FlagLifecycle::Release),
            governance: Some(FlagGovernance::OperatorsOnly),
            expose_to_client: false,
            review_after: None,
        }
    }

    /// Sets the description.
    #[must_use]
    pub fn with_description(mut self, description: impl Into<String>) -> Self {
        self.description = description.into();
        self
    }

    /// Sets the lifecycle.
    #[must_use]
    pub const fn with_lifecycle(mut self, lifecycle: FlagLifecycle) -> Self {
        self.lifecycle = Some(lifecycle);
        self
    }

    /// Sets the governance policy.
    #[must_use]
    pub const fn with_governance(mut self, governance: FlagGovernance) -> Self {
        self.governance = Some(governance);
        self
    }

    /// Sets whether the flag is exposed to client-facing UIs.
    #[must_use]
    pub const fn expose_to_client(mut self, expose: bool) -> Self {
        self.expose_to_client = expose;
        self
    }

    /// Sets the optional review date (`YYYY-MM-DD`).
    #[must_use]
    pub fn with_review_after(mut self, date: impl Into<String>) -> Self {
        self.review_after = Some(date.into());
        self
    }
}

/// A declared usage meter for platform sync (`POST /api/applications/{app}/meters/sync`,
/// metering contract section 2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeterDef {
    /// Four-segment code `{application}:{subdomain}:{aggregate}:{meter}`.
    pub code: String,
    /// Human-readable display name (1 to 100 characters).
    pub name: String,
    /// Human-readable description (at most 1000 characters; always serialized, even when empty).
    pub description: String,
    /// Unit label (`[a-z][a-z0-9-]{0,31}`, e.g. `"count"`, `"bytes"`, `"pages"`).
    pub unit: String,
}

impl MeterDef {
    /// Creates a meter definition.
    #[must_use]
    pub fn new(
        code: impl Into<String>,
        unit: impl Into<String>,
        name: impl Into<String>,
        description: impl Into<String>,
    ) -> Self {
        Self {
            code: code.into(),
            name: name.into(),
            description: description.into(),
            unit: unit.into(),
        }
    }
}

/// A protected resource (typically the application's MCP endpoint) for platform sync
/// (`POST /api/applications/{app}/resources/sync`, MCP contract section 4.4).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResourceDef {
    /// Resource URI (canonicalized according to RFC 8707 during [`crate::Definitions::catalog`]).
    pub uri: String,
    /// Human-readable display name shown when approving an agent (e.g. `"{app} tools"`).
    pub name: String,
}

impl ResourceDef {
    /// Creates a protected resource definition.
    #[must_use]
    pub fn new(uri: impl Into<String>, name: impl Into<String>) -> Self {
        Self {
            uri: uri.into(),
            name: name.into(),
        }
    }

    /// Creates the standard MCP endpoint resource definition with display name `"{application} tools"`.
    #[must_use]
    pub fn mcp_endpoint(uri: impl Into<String>, application: &str) -> Self {
        Self {
            uri: uri.into(),
            name: format!("{application} tools"),
        }
    }
}

/// Maximum length of a canonical RFC 8707 resource URI accepted by the platform.
pub const MAX_RESOURCE_URI_LENGTH: usize = 500;

const RESOURCE_PATH_EXTRA: &[u8] = b"-._~!$&'()*+,;=:@/";

/// Canonicalizes an RFC 8707 protected resource URI (MCP contract section 4.4).
///
/// Lower-cases scheme and host, drops default ports (`:443` for `https`, `:80` for `http`) and a
/// path of exactly `"/"`, and preserves any other path verbatim. Accepts `https` (or `http` on
/// loopback hosts `localhost`, `127.0.0.0/8`, `[::1]`) with printable ASCII only, no userinfo,
/// query or fragment, valid percent-escapes, and canonical length at most
/// [`MAX_RESOURCE_URI_LENGTH`].
///
/// # Errors
///
/// Returns a human-readable reason why `raw` is not a valid protected resource URI.
pub fn canonical_resource_uri(raw: &str) -> Result<String, String> {
    if raw.is_empty() {
        return Err("is empty".to_owned());
    }
    if raw.len() > 2 * MAX_RESOURCE_URI_LENGTH {
        return Err("is too long".to_owned());
    }
    for b in raw.bytes() {
        if b <= 0x20 || b >= 0x7f || b == b'\\' {
            return Err(
                "contains a space, a control character, a backslash or a character outside ASCII"
                    .to_owned(),
            );
        }
    }
    if raw.contains('#') {
        return Err("has a fragment".to_owned());
    }
    if raw.contains('?') {
        return Err("has a query".to_owned());
    }
    let Some((raw_scheme, rest)) = raw.split_once("://") else {
        return Err("is not an absolute URI with a host".to_owned());
    };
    if raw_scheme.is_empty() || !raw_scheme.bytes().all(|b| b.is_ascii_alphabetic()) {
        return Err("is not an absolute URI with a host".to_owned());
    }
    let scheme = raw_scheme.to_ascii_lowercase();
    let (authority, path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, ""),
    };
    if authority.contains('@') {
        return Err("has user information".to_owned());
    }
    let (raw_host, raw_port, ipv6) = split_resource_authority(authority)?;
    check_resource_path(path)?;

    let host = raw_host.to_ascii_lowercase();
    match scheme.as_str() {
        "https" => {}
        "http" => {
            if !is_loopback_host(&host, ipv6) {
                return Err(
                    "must use https (http only on localhost, 127.0.0.1 or [::1])".to_owned(),
                );
            }
        }
        _ => return Err("must use https".to_owned()),
    }

    let port = if (scheme == "https" && raw_port == "443") || (scheme == "http" && raw_port == "80")
    {
        ""
    } else {
        raw_port
    };

    let mut out = String::with_capacity(raw.len());
    out.push_str(&scheme);
    out.push_str("://");
    if ipv6 {
        out.push('[');
        out.push_str(&host);
        out.push(']');
    } else {
        out.push_str(&host);
    }
    if !port.is_empty() {
        out.push(':');
        out.push_str(port);
    }
    if path != "/" {
        out.push_str(path);
    }
    if out.len() > MAX_RESOURCE_URI_LENGTH {
        return Err(format!(
            "is longer than {MAX_RESOURCE_URI_LENGTH} characters"
        ));
    }
    Ok(out)
}

fn split_resource_authority(authority: &str) -> Result<(&str, &str, bool), String> {
    const NO_HOST: &str = "has no usable host";
    if let Some(rest) = authority.strip_prefix('[') {
        let Some(end) = rest.find(']') else {
            return Err(NO_HOST.to_owned());
        };
        let host = &rest[..end];
        let after = &rest[end + 1..];
        if !host.contains(':')
            || !host
                .bytes()
                .all(|b| b.is_ascii_hexdigit() || b == b':' || b == b'.')
            || host.parse::<Ipv6Addr>().is_err()
        {
            return Err(NO_HOST.to_owned());
        }
        let port = if after.is_empty() {
            ""
        } else if let Some(p) = after.strip_prefix(':') {
            if !p.bytes().all(|b| b.is_ascii_digit()) {
                return Err("has a malformed port".to_owned());
            }
            p
        } else {
            return Err("has a malformed port".to_owned());
        };
        return Ok((host, port, true));
    }

    let (host, port, has_port) = match authority.split_once(':') {
        Some((h, p)) => (h, p, true),
        None => (authority, "", false),
    };
    if host.is_empty()
        || !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.' || b == b'_')
    {
        return Err(NO_HOST.to_owned());
    }
    if has_port && !port.bytes().all(|b| b.is_ascii_digit()) {
        return Err("has a malformed port".to_owned());
    }
    Ok((host, port, false))
}

fn check_resource_path(path: &str) -> Result<(), String> {
    let bytes = path.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_alphanumeric() || RESOURCE_PATH_EXTRA.contains(&b) {
            i += 1;
        } else if b == b'%' {
            if i + 2 < bytes.len()
                && bytes[i + 1].is_ascii_hexdigit()
                && bytes[i + 2].is_ascii_hexdigit()
            {
                i += 3;
            } else {
                return Err("has a malformed percent-escape".to_owned());
            }
        } else {
            return Err("has a character in its path that must be percent-encoded".to_owned());
        }
    }
    Ok(())
}

fn is_loopback_host(host: &str, ipv6: bool) -> bool {
    if ipv6 {
        return host.parse::<Ipv6Addr>().is_ok_and(|ip| {
            ip.is_loopback() || ip.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback())
        });
    }
    if host == "localhost" {
        return true;
    }
    host.parse::<Ipv4Addr>().is_ok_and(|ip| ip.is_loopback())
}

/// Configuration inputs controlling scheduled-job target URL resolution (contract section 4c).
#[derive(Debug, Clone)]
pub struct JobTargetConfig {
    /// `flowcatalyst.subscription-target-base-url` (optional).
    pub subscription_target_base_url: Option<String>,
    /// `flowcatalyst.receivers.path` (default `"/fc"`).
    pub receivers_path: String,
    /// `flowcatalyst.receivers.enabled` (default `true`).
    pub receivers_enabled: bool,
    /// Whether at least one scheduled-job handler is registered on this service.
    pub has_scheduled_job_handler: bool,
}

impl Default for JobTargetConfig {
    fn default() -> Self {
        Self {
            subscription_target_base_url: None,
            receivers_path: "/fc".to_owned(),
            receivers_enabled: true,
            has_scheduled_job_handler: false,
        }
    }
}

/// Resolves the `targetUrl` for every declared scheduled job or returns startup validation problems
/// (flowcatalyst contract section 4c, `conformance/flowcatalyst/job-targets.json`).
///
/// # Errors
///
/// Returns startup validation problem messages when any target URL is invalid or uses a relative
/// path without `flowcatalyst.subscription-target-base-url`.
pub fn resolve_job_targets(
    jobs: &[ScheduledJobDef],
    cfg: &JobTargetConfig,
) -> Result<Vec<Option<String>>, Vec<String>> {
    let base = cfg
        .subscription_target_base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.trim_end_matches('/'));
    let recv_path = cfg.receivers_path.trim().trim_end_matches('/');

    let mut problems = Vec::new();
    let mut resolved = Vec::with_capacity(jobs.len());

    for job in jobs {
        let raw = job
            .target_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        match raw {
            None => {
                if let Some(b) = base
                    && cfg.receivers_enabled
                    && cfg.has_scheduled_job_handler
                {
                    resolved.push(Some(format!("{b}{recv_path}/scheduled-jobs")));
                } else {
                    resolved.push(None);
                }
            }
            Some(target) if target.starts_with('/') => {
                if let Some(b) = base {
                    resolved.push(Some(format!("{b}{target}")));
                } else {
                    problems.push(format!(
                        "scheduled job '{}': targetUrl '{target}' is a path; set flowcatalyst.subscription-target-base-url",
                        job.code
                    ));
                }
            }
            Some(target) => {
                let valid_http = Url::parse(target)
                    .is_ok_and(|u| (u.scheme() == "http" || u.scheme() == "https") && u.has_host());
                if valid_http {
                    resolved.push(Some(target.to_owned()));
                } else {
                    problems.push(format!(
                        "scheduled job '{}': targetUrl must be an absolute http(s) URL or a path starting with '/' (was '{target}')",
                        job.code
                    ));
                }
            }
        }
    }

    if problems.is_empty() {
        Ok(resolved)
    } else {
        Err(problems)
    }
}

/// Checks that no `client_managed` role grants any operators-only admin permission
/// (admin contract section 3a).
#[must_use]
pub fn check_client_managed_role_conflicts(
    roles: &[RoleDef],
    sections: &[AdminSection],
) -> Vec<String> {
    let mut problems = Vec::new();
    let mut seen = BTreeSet::new();
    for role in roles {
        if !role.client_managed {
            continue;
        }
        let conflicts = operators_only_conflicts(sections, &role.permissions);
        for perm in conflicts {
            let key = (role.name.clone(), perm.as_str().to_owned());
            if seen.insert(key) {
                problems.push(format!(
                    "client-managed role '{}' must not grant operators-only permission '{}'",
                    role.name,
                    perm.as_str()
                ));
            }
        }
    }
    problems
}

#[cfg(test)]
mod tests {
    use super::ScheduledJobDef;

    #[test]
    fn a_scheduled_job_does_not_track_completion_unless_asked() {
        let job = ScheduledJobDef::new("nightly", "Nightly", "0 0 2 * * *");
        assert!(!job.tracks_completion);
        assert!(job.tracking(true).tracks_completion);
    }
}
