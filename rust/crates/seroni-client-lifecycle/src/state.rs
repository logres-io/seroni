//! Client lifecycle state machine, registry row, pure transition decision engine, and events
//! (`docs/contracts/tenant-lifecycle.md` §§4.1, 5, 10).

use std::fmt;
use std::str::FromStr;

use jiff::Timestamp;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use seroni_core::{ClientId, Context, Ids};
use seroni_db::{PgTimestamptz, Tx, number_placeholders};
use seroni_openapi_derive::ApiSchema;
use seroni_trace::{current, outbox_headers};
use seroni_usecase::{INSERT_SQL, PLATFORM_CLIENT};

use crate::source::{PLATFORM_ACTIVE, PLATFORM_GONE, PlatformState};

/// Where a client is in this application (`docs/contracts/tenant-lifecycle.md` §5).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ApiSchema)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ClientState {
    /// The platform says serve it; onboarding hooks have not finished yet.
    Onboarding,
    /// Served.
    Active,
    /// The platform says hold it; the data is untouched.
    Suspended,
    /// The platform announced offboarding with a date; export and wait run.
    Offboarding,
    /// The purge has started and cannot be taken back.
    Purging,
    /// The purge is complete and proved.
    Purged,
}

/// Alias for [`ClientState`].
pub type State = ClientState;

/// Error returned when parsing an unknown [`ClientState`] string.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("unknown client lifecycle state '{0}'")]
pub struct ParseStateError(pub String);

impl ClientState {
    /// All six states in lifecycle order.
    pub const ALL: [Self; 6] = [
        Self::Onboarding,
        Self::Active,
        Self::Suspended,
        Self::Offboarding,
        Self::Purging,
        Self::Purged,
    ];

    /// Canonical wire/database string (`ONBOARDING`, `ACTIVE`, ...).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Onboarding => "ONBOARDING",
            Self::Active => "ACTIVE",
            Self::Suspended => "SUSPENDED",
            Self::Offboarding => "OFFBOARDING",
            Self::Purging => "PURGING",
            Self::Purged => "PURGED",
        }
    }
}

impl fmt::Display for ClientState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for ClientState {
    type Err = ParseStateError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "ONBOARDING" => Ok(Self::Onboarding),
            "ACTIVE" => Ok(Self::Active),
            "SUSPENDED" => Ok(Self::Suspended),
            "OFFBOARDING" => Ok(Self::Offboarding),
            "PURGING" => Ok(Self::Purging),
            "PURGED" => Ok(Self::Purged),
            other => Err(ParseStateError(other.to_owned())),
        }
    }
}

/// Transition name for onboarding hooks.
pub const TRANSITION_ONBOARD: &str = "onboard";
/// Transition name for suspension hooks.
pub const TRANSITION_SUSPEND: &str = "suspend";
/// Transition name for resume hooks.
pub const TRANSITION_RESUME: &str = "resume";
/// Transition name for purge hooks.
pub const TRANSITION_PURGE: &str = "purge";

/// Recorded when the platform no longer knows a client without an announced offboarding.
pub const FAILURE_GONE_WITHOUT_OFFBOARDING: &str = "GONE_WITHOUT_OFFBOARDING";
/// Recorded/logged when the platform gives a known client code to another platform id before purge.
pub const FAILURE_IDENTIFIER_REUSED: &str = "IDENTIFIER_REUSED";
/// Recorded when an offboarding date would start purging earlier than `client-lifecycle.min-wait`.
pub const FAILURE_DATE_TOO_NEAR: &str = "DATE_TOO_NEAR";
/// Recorded when `purge_at` is reached and the offboarding export has not succeeded.
pub const FAILURE_EXPORT_NOT_DONE: &str = "EXPORT_NOT_DONE";
/// Recorded when the platform refuses the offboarding claim.
pub const FAILURE_CLAIM_REFUSED: &str = "CLAIM_REFUSED";

/// Last segments of every lifecycle event type (`{application}:lifecycle:client:{what}`).
pub const EVENT_NAMES: &[&str] = &[
    "onboarding-started",
    "onboarded",
    "suspended",
    "resumed",
    "offboarding-started",
    "offboarding-cancelled",
    "export-started",
    "exported",
    "purge-date-confirmed",
    "purge-forced",
    "purge-started",
    "purged",
    "transition-failed",
    "transition-started",
];

/// Formats a lifecycle event type code: `{application}:lifecycle:client:{what}`.
#[must_use]
pub fn event_type(application: &str, what: &str) -> String {
    format!("{application}:lifecycle:client:{what}")
}

/// A client's row in `fw_clients` (`docs/contracts/tenant-lifecycle.md` §4.1).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Client {
    /// Client code (platform identifier).
    pub code: ClientId,
    /// Platform id (`clt_...`, empty for static clients named in code).
    pub platform_id: String,
    /// Current lifecycle state.
    pub state: ClientState,
    /// Whether the platform last said this application is enabled for the client.
    pub platform_entitled: bool,
    /// What the platform last said: `ACTIVE`, `SUSPENDED`, `INACTIVE`, or `GONE`.
    pub platform_status: String,
    /// Revision of the last applied platform answer.
    pub platform_revision: i64,
    /// When a platform answer was last applied or confirmed.
    pub platform_checked_at: Timestamp,
    /// When the row was first inserted.
    pub first_seen_at: Timestamp,
    /// When onboarding hooks finished.
    pub onboarded_at: Option<Timestamp>,
    /// Last suspension instant.
    pub suspended_at: Option<Timestamp>,
    /// Last resume instant.
    pub resumed_at: Option<Timestamp>,
    /// Open offboarding id (`cof_...`).
    pub offboarding_id: Option<String>,
    /// When the platform announced the offboarding.
    pub offboarding_announced_at: Option<Timestamp>,
    /// Platform offboarding deadline date.
    pub offboard_date: Option<Timestamp>,
    /// When the purge starts.
    pub purge_at: Option<Timestamp>,
    /// Operator principal who confirmed a near date.
    pub date_confirmed_by: Option<String>,
    /// When the offboarding export succeeded.
    pub exported_at: Option<Timestamp>,
    /// Run id of the offboarding export.
    pub export_run_id: Option<String>,
    /// Latest export run id of any kind (`GET {base}/client-export`).
    pub latest_export_run_id: Option<String>,
    /// Operator principal who forced a purge without an export.
    pub purge_forced_by: Option<String>,
    /// When `PURGING` started.
    pub purge_started_at: Option<Timestamp>,
    /// When the client's data key was destroyed.
    pub key_destroyed_at: Option<Timestamp>,
    /// When `PURGED` completed.
    pub purged_at: Option<Timestamp>,
    /// Long-run id of the transition currently under way.
    pub run_id: Option<String>,
    /// Transition name of `run_id` (`onboard`, `suspend`, `resume`, `purge`).
    pub run_transition: Option<String>,
    /// Transition waiting for `run_id` to end.
    pub pending_transition: Option<String>,
    /// Failure code of the last failure (never a message).
    pub failure_code: Option<String>,
    /// When the last failure was recorded.
    pub failure_at: Option<Timestamp>,
    /// Number of consecutive transition failures.
    pub failures: i32,
    /// Row creation timestamp.
    pub created_at: Timestamp,
    /// Row last update timestamp.
    pub updated_at: Timestamp,
}

/// Whether the platform's answer says more than the row does. The same revision does so only for a
/// client recorded as gone: the platform knows it again, and raises no revision for that.
pub(crate) fn is_newer(revision: i64, known: i64, platform_status: &str) -> bool {
    revision > known || (revision == known && platform_status == PLATFORM_GONE)
}

impl Client {
    /// The platform knows the client: it is no longer one that went without an offboarding.
    pub(crate) fn forget_gone(&mut self) {
        if self.failure_code.as_deref() == Some(FAILURE_GONE_WITHOUT_OFFBOARDING) {
            self.failure_code = None;
            self.failure_at = None;
        }
    }

    /// Reports whether what the platform last said is "serve".
    #[must_use]
    pub fn serves(&self) -> bool {
        self.platform_entitled && self.platform_status == PLATFORM_ACTIVE
    }

    /// Projects the row fields inspected by the pure transition decision function [`decide`].
    #[must_use]
    pub fn facts(&self) -> RowFacts {
        RowFacts {
            state: self.state,
            platform_id: self.platform_id.clone(),
            revision: self.platform_revision,
            platform_status: self.platform_status.clone(),
            onboarded: self.onboarded_at.is_some(),
            purged_at: self.purged_at,
            offboarding_id: self.offboarding_id.clone(),
        }
    }
}

/// Subset of a `fw_clients` row read by the pure transition table [`decide`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RowFacts {
    /// Current state.
    pub state: ClientState,
    /// Platform id (`clt_...`).
    pub platform_id: String,
    /// Last applied platform revision.
    pub revision: i64,
    /// Last recorded platform status (`ACTIVE`, `SUSPENDED`, `INACTIVE`, `GONE`).
    pub platform_status: String,
    /// Whether onboarding hooks have finished (`onboarded_at IS NOT NULL`).
    pub onboarded: bool,
    /// When the client was purged, if ever.
    pub purged_at: Option<Timestamp>,
    /// Currently open offboarding id, if any.
    pub offboarding_id: Option<String>,
}

/// Pure outcome of applying one platform answer to a registry row (fixed by
/// `conformance/client-lifecycle/transitions.json`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TransitionDecision {
    /// Whether the row's state changes or a new row is created (`to` is `Some`).
    pub change: bool,
    /// New state written when `change` is `true`.
    pub to: Option<ClientState>,
    /// Last segment of `{application}:lifecycle:client:{event}` to emit.
    pub event: Option<&'static str>,
    /// Transition run to start (`onboard`, `suspend`, `resume`), if any.
    pub start: Option<&'static str>,
    /// Whether the offboarding export starts.
    pub export: bool,
    /// Whether the purge durable timer is scheduled.
    pub timer: bool,
    /// Whether an ended offboarding's export objects should be cleaned up.
    pub cleanup: bool,
    /// Whether a purged client becomes a fresh client row.
    pub fresh: bool,
    /// Failure code to record on the row (or refuse with).
    pub failure: Option<&'static str>,
    /// Whether the answer is refused (`IDENTIFIER_REUSED`) and the row left untouched.
    pub refused: bool,
    /// Whether the answer is not newer than the row (nothing to do at all).
    pub stale: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Verdict {
    Hold,
    Serve,
    Offboard,
}

fn verdict_of(answer: &PlatformState, found: bool) -> Verdict {
    if !found {
        Verdict::Hold
    } else if answer.offboarding.is_some() {
        Verdict::Offboard
    } else if answer.enabled && answer.status == PLATFORM_ACTIVE {
        Verdict::Serve
    } else {
        Verdict::Hold
    }
}

fn is_entitled_after(entitled_at: Option<Timestamp>, purged_at: Option<Timestamp>) -> bool {
    match (entitled_at, purged_at) {
        (Some(entitled), Some(purged)) => entitled > purged,
        (Some(_), None) => true,
        (None, _) => false,
    }
}

/// Evaluates the client lifecycle transition table (`docs/contracts/tenant-lifecycle.md` §5),
/// verified against all vectors in `conformance/client-lifecycle/transitions.json`.
#[must_use]
pub fn decide(
    row: Option<&RowFacts>,
    answer: &PlatformState,
    found: bool,
    adopt: bool,
) -> TransitionDecision {
    let verdict = verdict_of(answer, found);

    let Some(row) = row else {
        return match verdict {
            Verdict::Serve => TransitionDecision {
                change: true,
                to: Some(if adopt {
                    ClientState::Active
                } else {
                    ClientState::Onboarding
                }),
                event: Some("onboarding-started"),
                start: Some(TRANSITION_ONBOARD),
                ..TransitionDecision::default()
            },
            Verdict::Offboard => TransitionDecision {
                change: true,
                to: Some(ClientState::Offboarding),
                event: Some("offboarding-started"),
                export: true,
                timer: true,
                ..TransitionDecision::default()
            },
            Verdict::Hold => TransitionDecision {
                stale: true,
                ..TransitionDecision::default()
            },
        };
    };

    if found && row.platform_id != answer.platform_id {
        if row.state == ClientState::Purged
            && verdict == Verdict::Serve
            && is_entitled_after(answer.entitled_at, row.purged_at)
        {
            return TransitionDecision {
                change: true,
                to: Some(ClientState::Onboarding),
                event: Some("onboarding-started"),
                start: Some(TRANSITION_ONBOARD),
                fresh: true,
                ..TransitionDecision::default()
            };
        }
        return TransitionDecision {
            refused: true,
            failure: Some(FAILURE_IDENTIFIER_REUSED),
            ..TransitionDecision::default()
        };
    }

    if found && !is_newer(answer.revision, row.revision, &row.platform_status) {
        return TransitionDecision {
            stale: true,
            ..TransitionDecision::default()
        };
    }

    if !found && row.platform_status == PLATFORM_GONE {
        return TransitionDecision {
            stale: true,
            ..TransitionDecision::default()
        };
    }

    let enter_offboarding = TransitionDecision {
        change: true,
        to: Some(ClientState::Offboarding),
        event: Some("offboarding-started"),
        export: true,
        timer: true,
        ..TransitionDecision::default()
    };

    match row.state {
        ClientState::Onboarding => {
            if verdict == Verdict::Offboard {
                return enter_offboarding;
            }
        }
        ClientState::Active => match verdict {
            Verdict::Offboard => return enter_offboarding,
            Verdict::Hold => {
                return TransitionDecision {
                    change: true,
                    to: Some(ClientState::Suspended),
                    event: Some("suspended"),
                    start: Some(TRANSITION_SUSPEND),
                    failure: (!found).then_some(FAILURE_GONE_WITHOUT_OFFBOARDING),
                    ..TransitionDecision::default()
                };
            }
            Verdict::Serve => {}
        },
        ClientState::Suspended => match verdict {
            Verdict::Offboard => return enter_offboarding,
            Verdict::Serve => {
                return TransitionDecision {
                    change: true,
                    to: Some(ClientState::Active),
                    event: Some("resumed"),
                    start: Some(TRANSITION_RESUME),
                    ..TransitionDecision::default()
                };
            }
            Verdict::Hold => {}
        },
        ClientState::Offboarding => {
            if !found {
                // Platform refuses deleting a client while an offboarding is open; claim decides.
            } else if verdict == Verdict::Offboard {
                let new_id = answer.offboarding.as_ref().map(|o| o.id.as_str());
                if new_id != row.offboarding_id.as_deref() {
                    let mut d = enter_offboarding;
                    d.cleanup = true;
                    return d;
                }
            } else {
                let to = if !row.onboarded {
                    ClientState::Onboarding
                } else if verdict == Verdict::Serve {
                    ClientState::Active
                } else {
                    ClientState::Suspended
                };
                return TransitionDecision {
                    change: true,
                    to: Some(to),
                    event: Some("offboarding-cancelled"),
                    start: (to == ClientState::Onboarding).then_some(TRANSITION_ONBOARD),
                    cleanup: true,
                    ..TransitionDecision::default()
                };
            }
        }
        ClientState::Purged => {
            if verdict == Verdict::Serve && is_entitled_after(answer.entitled_at, row.purged_at) {
                return TransitionDecision {
                    change: true,
                    to: Some(ClientState::Onboarding),
                    event: Some("onboarding-started"),
                    start: Some(TRANSITION_ONBOARD),
                    fresh: true,
                    ..TransitionDecision::default()
                };
            }
        }
        ClientState::Purging => {}
    }

    let failure = (!found
        && !matches!(
            row.state,
            ClientState::Purged | ClientState::Purging | ClientState::Offboarding
        ))
    .then_some(FAILURE_GONE_WITHOUT_OFFBOARDING);

    TransitionDecision {
        failure,
        ..TransitionDecision::default()
    }
}

/// Payload of a lifecycle event `{application}:lifecycle:client:{what}` (contract §10).
///
/// Carries codes, ids, states, and instants only — never names, reasons, or row counts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LifecycleEvent {
    /// Event type segment (not serialized in JSON data; carried on the envelope).
    #[serde(skip)]
    pub kind: String,
    /// Client code.
    pub client: String,
    /// Platform id (`clt_...`), omitted for static clients.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub platform_id: Option<String>,
    /// State after the transition.
    pub state: ClientState,
    /// State before the transition, omitted for a newly created row.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<ClientState>,
    /// Open offboarding id, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offboarding_id: Option<String>,
    /// Offboarding deadline date, if any.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "seroni_core::instant_serde::option"
    )]
    pub offboard_date: Option<Timestamp>,
    /// Scheduled purge instant, if any.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "seroni_core::instant_serde::option"
    )]
    pub purge_at: Option<Timestamp>,
    /// Transition name (`onboard`, `suspend`, `resume`, `purge`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transition: Option<String>,
    /// Long-run id of the transition, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    /// Export long-run id, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub export_run_id: Option<String>,
    /// Purge proof id (`cpg_...`), if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proof_id: Option<String>,
    /// Failure code, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_code: Option<String>,
    /// When the change occurred.
    #[serde(with = "seroni_core::instant_serde")]
    pub at: Timestamp,
}

impl LifecycleEvent {
    /// Constructs a [`LifecycleEvent`] snapshot from `client`.
    #[must_use]
    pub fn from_client(
        what: &str,
        client: &Client,
        from: Option<ClientState>,
        now: Timestamp,
    ) -> Self {
        Self {
            kind: what.to_owned(),
            client: client.code.as_str().to_owned(),
            platform_id: (!client.platform_id.is_empty()).then(|| client.platform_id.clone()),
            state: client.state,
            from,
            offboarding_id: client.offboarding_id.clone(),
            offboard_date: client.offboard_date,
            purge_at: client.purge_at,
            transition: client.run_transition.clone(),
            run_id: client.run_id.clone(),
            export_run_id: client.latest_export_run_id.clone(),
            proof_id: None,
            failure_code: None,
            at: now,
        }
    }
}

#[derive(Serialize)]
struct ContextEntry<'a> {
    key: &'a str,
    value: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EventOutboxPayload<'a> {
    spec_version: &'a str,
    #[serde(rename = "type")]
    event_type: &'a str,
    source: &'a str,
    subject: &'a str,
    data: String,
    correlation_id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    causation_id: Option<&'a str>,
    deduplication_id: &'a str,
    message_group: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    client_code: Option<&'a str>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    context_data: Vec<ContextEntry<'a>>,
}

/// Writes one `{application}:lifecycle:client:{what}` `EVENT` row to `outbox_messages` inside `tx`.
pub(crate) async fn emit_event(
    tx: &mut Tx,
    ids: &Ids,
    application: &str,
    cx: &Context,
    event: &LifecycleEvent,
    now: Timestamp,
) -> Result<(), String> {
    let et = event_type(application, &event.kind);
    let source = format!("{application}:lifecycle");
    let subject = format!("lifecycle.client.{}", event.client);
    let message_group = format!("lifecycle:client:{}", event.client);
    let event_id = ids.generate();

    let data = serde_json::to_string(event)
        .map_err(|e| format!("clientlifecycle: encode event data: {e}"))?;

    let mut context_data = Vec::new();
    if let Some(p) = cx.principal() {
        context_data.push(ContextEntry {
            key: "principalId",
            value: p.as_str(),
        });
    }
    if let Some(e) = cx.execution() {
        context_data.push(ContextEntry {
            key: "executionId",
            value: e.as_str(),
        });
    }

    let client = cx.client().as_str();
    let client_code = (client != PLATFORM_CLIENT).then_some(client);

    let payload = serde_json::to_string(&EventOutboxPayload {
        spec_version: "1.0",
        event_type: &et,
        source: &source,
        subject: &subject,
        data,
        correlation_id: cx.correlation().as_str(),
        causation_id: cx.causation().map(|c| c.as_str()),
        deduplication_id: &event_id,
        message_group: &message_group,
        client_code,
        context_data,
    })
    .map_err(|e| format!("clientlifecycle: encode event outbox payload: {e}"))?;

    let size = i32::try_from(payload.len())
        .map_err(|e| format!("clientlifecycle: event payload size overflow: {e}"))?;
    let headers: Option<Value> = current().map(|sc| outbox_headers(&sc));
    let insert_sql = number_placeholders(INSERT_SQL);
    let ts = PgTimestamptz(now);

    sqlx::query(&insert_sql)
        .bind(&event_id)
        .bind("EVENT")
        .bind(Some(message_group.as_str()))
        .bind(&payload)
        .bind(0_i16)
        .bind(ts)
        .bind(ts)
        .bind(client)
        .bind(size)
        .bind(headers.as_ref())
        .execute(tx.conn())
        .await
        .map_err(|e| format!("clientlifecycle: insert lifecycle event: {e}"))?;

    Ok(())
}
