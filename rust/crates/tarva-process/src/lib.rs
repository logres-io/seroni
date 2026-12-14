//! Event-driven Process Managers, Scenarios, and stateless `Decision` SDK
//! (`docs/contracts/process-managers.md`).
//!
//! Mirrors Go's `go/process` and Java 25's `ProcessManagerSpec`:
//! - Explicit finite state machine validated at build time (reachability, terminal outcomes, starters)
//! - Deterministic Mermaid v12-safe `stateDiagram-v2` generation
//! - Canonical `graph` JSON & `describe` export for FlowCatalyst functions and services
//! - Strongly-typed stateless `DecisionRequest` / `DecisionResponse` handling

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use thiserror::Error;

/// Special `from` token matching newly-started instances.
pub const FROM_START: &str = "*";
/// Special `from` token matching any non-terminal state.
pub const FROM_ANY_ACTIVE: &str = "ANY_ACTIVE";

/// Errors returned while validating or executing a Process Manager.
#[derive(Debug, Error)]
pub enum ProcessError {
    /// Graph definition violated one or more structural invariants.
    #[error("invalid process manager spec: {0}")]
    InvalidSpec(String),
    /// Failed to serialize or deserialize JSON payloads.
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    /// User handler returned an execution error.
    #[error("handler error: {0}")]
    Handler(String),
}

/// Terminal outcome of a Process Manager end state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum TerminalOutcome {
    /// Process completed normally.
    Completed,
    /// Process was cancelled.
    Cancelled,
    /// Process terminated in a failure state.
    Failed,
}

/// Policy when an incoming event matches no active Process Instance.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum WhenMissing {
    /// Start a new instance pinned to the active version.
    StartIfMissing,
    /// Defer delivery with backoff until a starting event creates the instance.
    DeferIfMissing,
    /// Acknowledge and ignore the event.
    IgnoreIfMissing,
}

/// Wire outcome of a [`DecisionResponse`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum DecisionOutcome {
    /// Transition to `next_state` and commit outputs.
    Transition,
    /// Acknowledge event with no state change.
    NoOp,
    /// Ask coordinator to redeliver later.
    Defer,
    /// Mark instance failed with a non-retryable business error.
    Fail,
}

/// Stateless decision request sent by the FlowCatalyst platform coordinator.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionRequest {
    /// Wire protocol version (`1`).
    pub protocol_version: u32,
    /// Process Manager code (`app:subdomain:name`).
    pub process_code: String,
    /// Pinned Process Manager version.
    pub process_version: u32,
    /// Optional Scenario code.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scenario_code: Option<String>,
    /// Current instance snapshot.
    pub instance: DecisionInstanceRef,
    /// Incoming event or timeout trigger.
    pub trigger: DecisionTriggerRef,
}

/// Snapshot of a Process Instance passed to a stateless handler.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionInstanceRef {
    /// Instance ID (`pmi_...`).
    pub id: String,
    /// Owning client ID (`clt_...`).
    pub client_id: String,
    /// Optional client code.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_code: Option<String>,
    /// Whether this trigger is initializing a new instance.
    pub is_new: bool,
    /// Current state name.
    pub state: String,
    /// Monotonic state version.
    pub version: u32,
    /// End-to-end correlation ID.
    pub correlation_id: String,
    /// Active correlated business keys.
    #[serde(default)]
    pub keys: BTreeMap<String, String>,
    /// Active join-barrier flags.
    #[serde(default)]
    pub flags: Vec<String>,
    /// Stored state JSON data.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

/// Trigger metadata passed in a [`DecisionRequest`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionTriggerRef {
    /// Trigger kind (`EVENT` or `TIMEOUT`).
    pub kind: String,
    /// Triggering event ID.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event_id: Option<String>,
    /// Triggering 4-segment event type.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event_type: Option<String>,
    /// Timeout label when `kind == "TIMEOUT"`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_label: Option<String>,
    /// Trigger event payload JSON.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

/// Strongly-typed instance view supplied to Rust event handlers.
#[derive(Debug, Clone)]
pub struct TypedInstance<S> {
    /// Raw wire instance reference.
    pub raw: DecisionInstanceRef,
    /// Deserialized state data (or `None` when absent/null).
    pub data: Option<S>,
}

impl<S> TypedInstance<S> {
    /// Returns the value of an active correlated key if present.
    #[must_use]
    pub fn key(&self, name: &str) -> Option<&str> {
        self.raw.keys.get(name).map(String::as_str)
    }
}

/// One outgoing `DispatchJob` requested by a handler decision.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionJobOutput {
    /// Declared dispatch job code.
    pub code: String,
    /// Optional ordering message group.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_group: Option<String>,
    /// Optional idempotency suffix.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_key_suffix: Option<String>,
    /// Optional scheduled execution RFC 3339 timestamp.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scheduled_for: Option<String>,
    /// JSON payload for the job.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<Value>,
}

/// One outgoing domain event requested by a handler decision.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionEventOutput {
    /// 4-segment event type code.
    pub event_type: String,
    /// Optional event subject.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    /// JSON event payload.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

/// Optional timeout override on a [`DecisionResponse`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionTimeout {
    /// Go duration string (e.g. `"4h"`, `"30m"`).
    pub after: String,
    /// Optional human-readable label.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

/// Wire decision returned to the FlowCatalyst coordinator.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionResponse {
    /// Decision outcome.
    pub outcome: DecisionOutcome,
    /// Target state name when `outcome == Transition`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_state: Option<String>,
    /// Updated state JSON data.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
    /// Dynamic correlation keys to bind atomically.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub bind_keys: BTreeMap<String, String>,
    /// Join-barrier flags to set.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub set_flags: Vec<String>,
    /// Searchable business attributes.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub attributes: BTreeMap<String, String>,
    /// Dispatch jobs to emit atomically.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dispatch_jobs: Vec<DecisionJobOutput>,
    /// Domain events to emit atomically.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub events: Vec<DecisionEventOutput>,
    /// Optional timeout override.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout: Option<DecisionTimeout>,
    /// Defer delay in seconds when `outcome == Defer`.
    #[serde(default, skip_serializing_if = "is_zero_u32")]
    pub delay_seconds: u32,
    /// Optional defer reason.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// Error code when `outcome == Fail`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    /// Error message when `outcome == Fail`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

fn is_zero_u32(v: &u32) -> bool {
    *v == 0
}

/// Fluent typed decision builder returned by Rust Process Manager handlers.
#[derive(Debug)]
pub struct Decision<S> {
    resp: DecisionResponse,
    data: Option<S>,
}

impl<S: Serialize> Decision<S> {
    /// Transitions to `next_state` with updated state data `data`.
    #[must_use]
    pub fn go_to(next_state: impl Into<String>, data: Option<S>) -> Self {
        Self {
            resp: DecisionResponse {
                outcome: DecisionOutcome::Transition,
                next_state: Some(next_state.into()),
                data: None,
                bind_keys: BTreeMap::new(),
                set_flags: Vec::new(),
                attributes: BTreeMap::new(),
                dispatch_jobs: Vec::new(),
                events: Vec::new(),
                timeout: None,
                delay_seconds: 0,
                reason: None,
                error_code: None,
                message: None,
            },
            data,
        }
    }

    /// Acknowledges the event with no state transition.
    #[must_use]
    pub fn no_op() -> Self {
        Self {
            resp: DecisionResponse {
                outcome: DecisionOutcome::NoOp,
                next_state: None,
                data: None,
                bind_keys: BTreeMap::new(),
                set_flags: Vec::new(),
                attributes: BTreeMap::new(),
                dispatch_jobs: Vec::new(),
                events: Vec::new(),
                timeout: None,
                delay_seconds: 0,
                reason: None,
                error_code: None,
                message: None,
            },
            data: None,
        }
    }

    /// Asks the coordinator to redeliver after `delay`.
    #[must_use]
    pub fn defer(delay: Duration, reason: impl Into<String>) -> Self {
        let secs = u32::try_from(delay.as_secs().max(1)).unwrap_or(u32::MAX);
        Self {
            resp: DecisionResponse {
                outcome: DecisionOutcome::Defer,
                next_state: None,
                data: None,
                bind_keys: BTreeMap::new(),
                set_flags: Vec::new(),
                attributes: BTreeMap::new(),
                dispatch_jobs: Vec::new(),
                events: Vec::new(),
                timeout: None,
                delay_seconds: secs,
                reason: Some(reason.into()),
                error_code: None,
                message: None,
            },
            data: None,
        }
    }

    /// Terminates the instance as `FAILED`.
    #[must_use]
    pub fn fail(error_code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            resp: DecisionResponse {
                outcome: DecisionOutcome::Fail,
                next_state: None,
                data: None,
                bind_keys: BTreeMap::new(),
                set_flags: Vec::new(),
                attributes: BTreeMap::new(),
                dispatch_jobs: Vec::new(),
                events: Vec::new(),
                timeout: None,
                delay_seconds: 0,
                reason: None,
                error_code: Some(error_code.into()),
                message: Some(message.into()),
            },
            data: None,
        }
    }

    /// Binds an additional correlation key to this instance.
    #[must_use]
    pub fn bind_key(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.resp.bind_keys.insert(key.into(), value.into());
        self
    }

    /// Sets a join-barrier flag.
    #[must_use]
    pub fn set_flag(mut self, flag: impl Into<String>) -> Self {
        self.resp.set_flags.push(flag.into());
        self
    }

    /// Sets a searchable business attribute.
    #[must_use]
    pub fn attribute(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.resp.attributes.insert(name.into(), value.into());
        self
    }

    /// Emits a `DispatchJob` atomically with this transition.
    ///
    /// # Errors
    /// Returns [`ProcessError::Json`] if `payload` fails to serialize.
    pub fn dispatch<P: Serialize>(
        mut self,
        code: impl Into<String>,
        payload: &P,
        message_group: Option<String>,
    ) -> Result<Self, ProcessError> {
        self.resp.dispatch_jobs.push(DecisionJobOutput {
            code: code.into(),
            message_group,
            idempotency_key_suffix: None,
            scheduled_for: None,
            payload: Some(serde_json::to_value(payload)?),
        });
        Ok(self)
    }

    /// Overrides the state timeout.
    #[must_use]
    pub fn timeout(mut self, after: Duration, label: Option<String>) -> Self {
        self.resp.timeout = Some(DecisionTimeout {
            after: format_go_duration(after),
            label,
        });
        self
    }

    /// Converts this decision into the wire [`DecisionResponse`].
    ///
    /// # Errors
    /// Returns [`ProcessError::Json`] if state serialization fails.
    pub fn into_response(mut self) -> Result<DecisionResponse, ProcessError> {
        if let Some(d) = self.data.take() {
            self.resp.data = Some(serde_json::to_value(d)?);
        }
        Ok(self.resp)
    }
}

/// Business-facing milestone stage.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Stage {
    /// Stable stage key.
    pub key: String,
    /// Human-readable label.
    pub label: String,
}

/// Durable timeout attached to a non-terminal state.
#[derive(Debug, Clone)]
pub struct StateTimeout {
    /// Duration after entering the state before firing.
    pub after: Duration,
    /// Target state on timeout.
    pub to: String,
    /// Optional human-readable label.
    pub label: Option<String>,
}

/// One state in the Process Manager graph.
#[derive(Debug, Clone)]
pub struct StateDef {
    /// State name.
    pub name: String,
    /// Optional milestone stage key.
    pub stage: Option<String>,
    /// Whether this state ends the instance.
    pub terminal: bool,
    /// Terminal outcome if `terminal == true`.
    pub outcome: Option<TerminalOutcome>,
    /// Optional durable timeout if non-terminal.
    pub timeout: Option<StateTimeout>,
}

/// JSONPath correlation key extractor (`$.orderId`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CorrelationDef {
    /// Correlation key name.
    pub key: String,
    /// Dotted JSONPath starting with `$.`.
    pub path: String,
}

/// Join barrier firing once all `require_all` flags are set in `state`.
#[derive(Debug, Clone)]
pub struct BarrierDef {
    /// Active state hosting the barrier.
    pub state: String,
    /// Required flags.
    pub require_all: Vec<String>,
    /// Target state when satisfied.
    pub to: String,
    /// Optional label for diagrams.
    pub label: Option<String>,
}

/// Declared outgoing `DispatchJob` target.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DispatchTarget {
    /// Dispatch job code.
    pub code: String,
    /// Optional connection code.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection: Option<String>,
    /// Optional dispatch pool code.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pool: Option<String>,
}

/// Trigger registration options.
#[derive(Debug, Clone)]
pub struct TriggerConfig {
    /// Source states (`FROM_START`, `FROM_ANY_ACTIVE`, or state names).
    pub from: Vec<String>,
    /// Missing-instance policy.
    pub when_missing: WhenMissing,
    /// Optional max wait when `when_missing == DeferIfMissing`.
    pub defer_max_wait: Option<Duration>,
    /// Correlation extractors.
    pub correlate: Vec<CorrelationDef>,
    /// Allowed target states.
    pub allowed_next_states: Vec<String>,
    /// Declared emitted dispatch job codes.
    pub emits_dispatch_codes: Vec<String>,
}

type BoxedHandler<S> =
    Box<dyn Fn(TypedInstance<S>, Option<Value>) -> Result<Decision<S>, ProcessError> + Send + Sync>;

struct TriggerEntry<S> {
    event_type: String,
    from: Vec<String>,
    when_missing: WhenMissing,
    defer_max_wait: Option<Duration>,
    correlate: Vec<CorrelationDef>,
    allowed_next_states: Vec<String>,
    emits_dispatch_codes: Vec<String>,
    handler: BoxedHandler<S>,
}

/// Validated, immutable Process Manager specification for state type `S`.
pub struct ProcessSpec<S> {
    code: String,
    name: String,
    description: Option<String>,
    scenario_code: Option<String>,
    availability: String,
    client_codes: Vec<String>,
    initial_state: String,
    stages: Vec<Stage>,
    states: BTreeMap<String, StateDef>,
    triggers: Vec<TriggerEntry<S>>,
    barriers: Vec<BarrierDef>,
    dispatch_targets: Vec<DispatchTarget>,
    mermaid: String,
}

impl<S> ProcessSpec<S>
where
    S: Serialize + for<'de> Deserialize<'de> + 'static,
{
    /// Starts building a new Process Manager specification.
    #[must_use]
    pub fn builder(code: impl Into<String>) -> ProcessBuilder<S> {
        ProcessBuilder {
            code: code.into(),
            name: String::new(),
            description: None,
            scenario_code: None,
            availability: "GLOBAL".to_owned(),
            client_codes: Vec::new(),
            initial_state: String::new(),
            stages: Vec::new(),
            states: BTreeMap::new(),
            triggers: Vec::new(),
            barriers: Vec::new(),
            dispatch_targets: Vec::new(),
        }
    }

    /// Returns the Process Manager's 3-segment code.
    #[must_use]
    pub fn code(&self) -> &str {
        &self.code
    }

    /// Returns the human-readable name.
    #[must_use]
    pub fn name(&self) -> &str {
        &self.name
    }

    /// Returns the optional Scenario code.
    #[must_use]
    pub fn scenario_code(&self) -> Option<&str> {
        self.scenario_code.as_deref()
    }

    /// Returns the deterministic Mermaid v12-safe `stateDiagram-v2`.
    #[must_use]
    pub fn mermaid(&self) -> &str {
        &self.mermaid
    }

    /// Exports the canonical Process Graph JSON value matching the platform contract.
    #[must_use]
    pub fn to_graph_value(&self) -> Value {
        let mut states_map = Map::new();
        for (name, sd) in &self.states {
            let mut sm = Map::new();
            if let Some(st) = &sd.stage {
                sm.insert("stage".to_owned(), Value::String(st.clone()));
            }
            if sd.terminal {
                sm.insert("terminal".to_owned(), Value::Bool(true));
                if let Some(out) = sd.outcome {
                    let s = match out {
                        TerminalOutcome::Completed => "COMPLETED",
                        TerminalOutcome::Cancelled => "CANCELLED",
                        TerminalOutcome::Failed => "FAILED",
                    };
                    sm.insert("outcome".to_owned(), Value::String(s.to_owned()));
                }
            }
            if let Some(to) = &sd.timeout {
                let mut tm = Map::new();
                tm.insert(
                    "after".to_owned(),
                    Value::String(format_go_duration(to.after)),
                );
                tm.insert("to".to_owned(), Value::String(to.to.clone()));
                if let Some(lbl) = &to.label {
                    tm.insert("label".to_owned(), Value::String(lbl.clone()));
                }
                sm.insert("timeout".to_owned(), Value::Object(tm));
            }
            states_map.insert(name.clone(), Value::Object(sm));
        }

        let triggers_val: Vec<Value> = self
            .triggers
            .iter()
            .map(|tr| {
                let mut tm = Map::new();
                tm.insert("eventType".to_owned(), Value::String(tr.event_type.clone()));
                tm.insert("from".to_owned(), json!(tr.from));
                tm.insert("whenMissing".to_owned(), json!(tr.when_missing));
                if let Some(mw) = tr.defer_max_wait {
                    tm.insert(
                        "deferMaxWait".to_owned(),
                        Value::String(format_go_duration(mw)),
                    );
                }
                tm.insert("correlate".to_owned(), json!(tr.correlate));
                tm.insert("mode".to_owned(), Value::String("REMOTE_HTTP".to_owned()));
                tm.insert(
                    "allowedNextStates".to_owned(),
                    json!(tr.allowed_next_states),
                );
                if !tr.emits_dispatch_codes.is_empty() {
                    tm.insert(
                        "emitsDispatchCodes".to_owned(),
                        json!(tr.emits_dispatch_codes),
                    );
                }
                Value::Object(tm)
            })
            .collect();

        let mut g = Map::new();
        g.insert("schemaVersion".to_owned(), json!(1));
        g.insert("code".to_owned(), Value::String(self.code.clone()));
        g.insert("name".to_owned(), Value::String(self.name.clone()));
        if let Some(desc) = &self.description {
            g.insert("description".to_owned(), Value::String(desc.clone()));
        }
        if let Some(sc) = &self.scenario_code {
            g.insert("scenarioCode".to_owned(), Value::String(sc.clone()));
        }
        g.insert(
            "availability".to_owned(),
            Value::String(self.availability.clone()),
        );
        if !self.client_codes.is_empty() {
            g.insert("clientCodes".to_owned(), json!(self.client_codes));
        }
        g.insert(
            "initialState".to_owned(),
            Value::String(self.initial_state.clone()),
        );
        if !self.stages.is_empty() {
            g.insert("stages".to_owned(), json!(self.stages));
        }
        g.insert("states".to_owned(), Value::Object(states_map));
        g.insert("triggers".to_owned(), Value::Array(triggers_val));
        if !self.barriers.is_empty() {
            let b_val: Vec<Value> = self
                .barriers
                .iter()
                .map(|b| {
                    let mut bm = Map::new();
                    bm.insert("state".to_owned(), Value::String(b.state.clone()));
                    bm.insert("requireAll".to_owned(), json!(b.require_all));
                    bm.insert("to".to_owned(), Value::String(b.to.clone()));
                    if let Some(lbl) = &b.label {
                        bm.insert("label".to_owned(), Value::String(lbl.clone()));
                    }
                    Value::Object(bm)
                })
                .collect();
            g.insert("barriers".to_owned(), Value::Array(b_val));
        }
        if !self.dispatch_targets.is_empty() {
            g.insert("dispatchTargets".to_owned(), json!(self.dispatch_targets));
        }
        Value::Object(g)
    }

    /// Exports one `processManagers[]` entry for a FlowCatalyst function `describe` document.
    #[must_use]
    pub fn to_describe_entry(&self, endpoint_path: &str) -> Value {
        json!({
            "endpointPath": endpoint_path,
            "graph": self.to_graph_value(),
            "mermaid": self.mermaid,
        })
    }

    /// Evaluates one parsed [`DecisionRequest`] against the matching typed handler.
    ///
    /// # Errors
    /// Returns [`ProcessError`] if state/event deserialization or the handler fails.
    pub fn handle_decision(&self, req: DecisionRequest) -> Result<DecisionResponse, ProcessError> {
        let Some(event_type) = req.trigger.event_type.as_deref() else {
            return Decision::<S>::no_op().into_response();
        };
        let mut matched: Option<&TriggerEntry<S>> = None;
        let mut any_fallback: Option<&TriggerEntry<S>> = None;
        for tr in &self.triggers {
            if tr.event_type != event_type {
                continue;
            }
            if req.instance.is_new && tr.from.iter().any(|f| f == FROM_START) {
                matched = Some(tr);
                break;
            }
            if tr.from.iter().any(|f| f == &req.instance.state) {
                matched = Some(tr);
                break;
            }
            if tr.from.iter().any(|f| f == FROM_ANY_ACTIVE) && any_fallback.is_none() {
                any_fallback = Some(tr);
            }
        }
        let Some(tr) = matched.or(any_fallback) else {
            return Decision::<S>::no_op().into_response();
        };
        let state_data: Option<S> = match req.instance.data.as_ref() {
            Some(v) if !v.is_null() => Some(serde_json::from_value(v.clone())?),
            _ => None,
        };
        let typed = TypedInstance {
            raw: req.instance,
            data: state_data,
        };
        let decision = (tr.handler)(typed, req.trigger.data)?;
        decision.into_response()
    }

    /// Decodes a raw JSON [`DecisionRequest`], evaluates it, and encodes the [`DecisionResponse`].
    ///
    /// # Errors
    /// Returns [`ProcessError`] if JSON decoding, handler execution, or encoding fails.
    pub fn handle_decision_json(&self, body: &str) -> Result<String, ProcessError> {
        let req: DecisionRequest = serde_json::from_str(body)?;
        let resp = self.handle_decision(req)?;
        Ok(serde_json::to_string(&resp)?)
    }
}

/// Fluent builder for [`ProcessSpec`].
pub struct ProcessBuilder<S> {
    code: String,
    name: String,
    description: Option<String>,
    scenario_code: Option<String>,
    availability: String,
    client_codes: Vec<String>,
    initial_state: String,
    stages: Vec<Stage>,
    states: BTreeMap<String, StateDef>,
    triggers: Vec<TriggerEntry<S>>,
    barriers: Vec<BarrierDef>,
    dispatch_targets: Vec<DispatchTarget>,
}

impl<S> ProcessBuilder<S>
where
    S: Serialize + for<'de> Deserialize<'de> + 'static,
{
    /// Sets the display name.
    #[must_use]
    pub fn name(mut self, name: impl Into<String>) -> Self {
        self.name = name.into();
        self
    }

    /// Sets the optional description.
    #[must_use]
    pub fn description(mut self, desc: impl Into<String>) -> Self {
        self.description = Some(desc.into());
        self
    }

    /// Associates this Process Manager with a Scenario code.
    #[must_use]
    pub fn scenario(mut self, scenario_code: impl Into<String>) -> Self {
        self.scenario_code = Some(scenario_code.into());
        self
    }

    /// Restricts availability to specific client codes (`CLIENT_SCOPED`).
    #[must_use]
    pub fn client_scoped(mut self, codes: impl IntoIterator<Item = impl Into<String>>) -> Self {
        self.availability = "CLIENT_SCOPED".to_owned();
        self.client_codes.extend(codes.into_iter().map(Into::into));
        self
    }

    /// Sets the initial state name.
    #[must_use]
    pub fn initial_state(mut self, state: impl Into<String>) -> Self {
        self.initial_state = state.into();
        self
    }

    /// Adds a business-facing milestone stage.
    #[must_use]
    pub fn stage(mut self, key: impl Into<String>, label: impl Into<String>) -> Self {
        self.stages.push(Stage {
            key: key.into(),
            label: label.into(),
        });
        self
    }

    /// Declares a non-terminal state.
    #[must_use]
    pub fn state(
        mut self,
        name: impl Into<String>,
        stage: Option<String>,
        timeout: Option<StateTimeout>,
    ) -> Self {
        let n = name.into();
        self.states.insert(
            n.clone(),
            StateDef {
                name: n,
                stage,
                terminal: false,
                outcome: None,
                timeout,
            },
        );
        self
    }

    /// Declares a terminal state with its [`TerminalOutcome`].
    #[must_use]
    pub fn terminal(mut self, name: impl Into<String>, outcome: TerminalOutcome) -> Self {
        let n = name.into();
        self.states.insert(
            n.clone(),
            StateDef {
                name: n,
                stage: None,
                terminal: true,
                outcome: Some(outcome),
                timeout: None,
            },
        );
        self
    }

    /// Declares a join barrier.
    #[must_use]
    pub fn barrier(
        mut self,
        state: impl Into<String>,
        require_all: Vec<String>,
        to: impl Into<String>,
        label: Option<String>,
    ) -> Self {
        self.barriers.push(BarrierDef {
            state: state.into(),
            require_all,
            to: to.into(),
            label,
        });
        self
    }

    /// Declares an authorized outgoing `DispatchJob` target.
    #[must_use]
    pub fn dispatch_target(mut self, code: impl Into<String>, connection: Option<String>) -> Self {
        self.dispatch_targets.push(DispatchTarget {
            code: code.into(),
            connection,
            pool: None,
        });
        self
    }

    /// Registers a strongly-typed event trigger handler.
    #[must_use]
    pub fn on_event<E, F>(
        mut self,
        event_type: impl Into<String>,
        mut cfg: TriggerConfig,
        handler: F,
    ) -> Self
    where
        E: for<'de> Deserialize<'de> + 'static,
        F: Fn(TypedInstance<S>, E) -> Result<Decision<S>, ProcessError> + Send + Sync + 'static,
    {
        if cfg.when_missing == WhenMissing::StartIfMissing
            && !cfg.from.iter().any(|f| f == FROM_START)
        {
            cfg.from.push(FROM_START.to_owned());
        }
        self.triggers.push(TriggerEntry {
            event_type: event_type.into(),
            from: cfg.from,
            when_missing: cfg.when_missing,
            defer_max_wait: cfg.defer_max_wait,
            correlate: cfg.correlate,
            allowed_next_states: cfg.allowed_next_states,
            emits_dispatch_codes: cfg.emits_dispatch_codes,
            handler: Box::new(move |inst, raw| {
                let ev: E = match raw {
                    Some(v) if !v.is_null() => serde_json::from_value(v)?,
                    _ => serde_json::from_str("{}")?,
                };
                handler(inst, ev)
            }),
        });
        self
    }

    /// Validates all graph invariants, generates deterministic Mermaid, and returns [`ProcessSpec`].
    ///
    /// # Errors
    /// Returns [`ProcessError::InvalidSpec`] if validation fails.
    pub fn build(self) -> Result<ProcessSpec<S>, ProcessError> {
        let mut errs = Vec::new();
        if self.code.split(':').count() != 3 {
            errs.push("code must have 3 colon-separated segments".to_owned());
        }
        if self.name.trim().is_empty() {
            errs.push("name is required".to_owned());
        }
        match self.states.get(&self.initial_state) {
            None => errs.push(format!(
                "initial_state '{}' not declared",
                self.initial_state
            )),
            Some(sd) if sd.terminal => errs.push(format!(
                "initial_state '{}' cannot be terminal",
                self.initial_state
            )),
            Some(_) => {}
        }
        let mut has_terminal = false;
        let mut adj: HashMap<String, Vec<String>> = HashMap::new();
        for (name, sd) in &self.states {
            if sd.terminal {
                has_terminal = true;
            } else if let Some(to) = &sd.timeout {
                if !self.states.contains_key(&to.to) {
                    errs.push(format!("timeout target '{}' not found", to.to));
                } else {
                    adj.entry(name.clone()).or_default().push(to.to.clone());
                }
            }
        }
        if !has_terminal {
            errs.push("at least one terminal state is required".to_owned());
        }
        let mut has_starter = false;
        for tr in &self.triggers {
            if tr.when_missing == WhenMissing::StartIfMissing {
                has_starter = true;
            }
            if tr.correlate.is_empty() {
                errs.push(format!(
                    "trigger '{}' requires correlation extractors",
                    tr.event_type
                ));
            }
            let mut from_exp = Vec::new();
            for f in &tr.from {
                if f == FROM_START {
                    from_exp.push(self.initial_state.clone());
                } else if f == FROM_ANY_ACTIVE {
                    for (n, sd) in &self.states {
                        if !sd.terminal {
                            from_exp.push(n.clone());
                        }
                    }
                } else if !self.states.contains_key(f) {
                    errs.push(format!("unknown from state '{f}'"));
                } else {
                    from_exp.push(f.clone());
                }
            }
            for ns in &tr.allowed_next_states {
                if !self.states.contains_key(ns) {
                    errs.push(format!("unknown next state '{ns}'"));
                } else {
                    for fs in &from_exp {
                        adj.entry(fs.clone()).or_default().push(ns.clone());
                    }
                }
            }
        }
        if !has_starter {
            errs.push("at least one trigger must use StartIfMissing".to_owned());
        }
        for bar in &self.barriers {
            if !self.states.contains_key(&bar.state) || !self.states.contains_key(&bar.to) {
                errs.push("barrier references unknown state".to_owned());
            } else {
                adj.entry(bar.state.clone())
                    .or_default()
                    .push(bar.to.clone());
            }
        }
        if errs.is_empty() {
            let mut visited = HashSet::new();
            let mut q = VecDeque::new();
            visited.insert(self.initial_state.clone());
            q.push_back(self.initial_state.clone());
            while let Some(cur) = q.pop_front() {
                if let Some(nexts) = adj.get(&cur) {
                    for nxt in nexts {
                        if visited.insert(nxt.clone()) {
                            q.push_back(nxt.clone());
                        }
                    }
                }
            }
            let unreach: Vec<&str> = self
                .states
                .keys()
                .filter(|k| !visited.contains(*k))
                .map(String::as_str)
                .collect();
            if !unreach.is_empty() {
                errs.push(format!("unreachable states: {}", unreach.join(", ")));
            }
        }
        if !errs.is_empty() {
            return Err(ProcessError::InvalidSpec(errs.join("; ")));
        }

        let mermaid = generate_mermaid(
            &self.initial_state,
            &self.states,
            &self.triggers,
            &self.barriers,
        );
        Ok(ProcessSpec {
            code: self.code,
            name: self.name,
            description: self.description,
            scenario_code: self.scenario_code,
            availability: self.availability,
            client_codes: self.client_codes,
            initial_state: self.initial_state,
            stages: self.stages,
            states: self.states,
            triggers: self.triggers,
            barriers: self.barriers,
            dispatch_targets: self.dispatch_targets,
            mermaid,
        })
    }
}

fn generate_mermaid<S>(
    initial_state: &str,
    states: &BTreeMap<String, StateDef>,
    triggers: &[TriggerEntry<S>],
    barriers: &[BarrierDef],
) -> String {
    let mut out = String::from("stateDiagram-v2\n");
    let mut start_edges = BTreeSet::new();
    for tr in triggers {
        if tr.when_missing != WhenMissing::StartIfMissing {
            continue;
        }
        let lbl = format_trigger_label(tr);
        for to in &tr.allowed_next_states {
            start_edges.insert(format!("    [*] --> {} : {}\n", mermaid_id(to), lbl));
        }
    }
    if start_edges.is_empty() {
        start_edges.insert(format!("    [*] --> {}\n", mermaid_id(initial_state)));
    }
    for line in start_edges {
        out.push_str(&line);
    }

    let mut edges = BTreeSet::new();
    for tr in triggers {
        let lbl = format_trigger_label(tr);
        for f in &tr.from {
            if f == FROM_START || f == FROM_ANY_ACTIVE {
                continue;
            }
            for to in &tr.allowed_next_states {
                edges.insert(format!(
                    "    {} --> {} : {}\n",
                    mermaid_id(f),
                    mermaid_id(to),
                    lbl
                ));
            }
        }
    }
    for bar in barriers {
        let lbl = bar.label.clone().unwrap_or_else(|| {
            let mut fl = bar.require_all.clone();
            fl.sort();
            format!("all({})", fl.join(", "))
        });
        edges.insert(format!(
            "    {} --> {} : {}\n",
            mermaid_id(&bar.state),
            mermaid_id(&bar.to),
            sanitize_label(&lbl)
        ));
    }
    for (name, sd) in states {
        if let Some(to) = &sd.timeout {
            let lbl = to
                .label
                .clone()
                .unwrap_or_else(|| format!("timeout {}", format_go_duration(to.after)));
            edges.insert(format!(
                "    {} --> {} : {}\n",
                mermaid_id(name),
                mermaid_id(&to.to),
                sanitize_label(&lbl)
            ));
        }
    }
    for line in edges {
        out.push_str(&line);
    }

    for (name, sd) in states {
        if sd.terminal {
            out.push_str(&format!("    {} --> [*]\n", mermaid_id(name)));
        }
    }
    out
}

fn format_trigger_label<S>(tr: &TriggerEntry<S>) -> String {
    let mut lbl = tr.event_type.replace(':', "∶");
    if !tr.emits_dispatch_codes.is_empty() {
        let mut jobs: Vec<String> = tr
            .emits_dispatch_codes
            .iter()
            .map(|c| c.replace(':', "∶"))
            .collect();
        jobs.sort();
        lbl.push_str(" / dispatch ");
        lbl.push_str(&jobs.join(", "));
    }
    sanitize_label(&lbl)
}

fn mermaid_id(s: &str) -> String {
    s.replace('-', "_")
}

fn sanitize_label(s: &str) -> String {
    s.replace("-->", " to ")
        .replace("->", " to ")
        .replace(':', "∶")
        .replace('\n', " ")
        .trim()
        .to_owned()
}

fn format_go_duration(d: Duration) -> String {
    let secs = d.as_secs();
    if secs == 0 {
        return "1s".to_owned();
    }
    if secs.is_multiple_of(3600) {
        return format!("{}h", secs / 3600);
    }
    if secs.is_multiple_of(60) {
        return format!("{}m", secs / 60);
    }
    format!("{secs}s")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug, Clone, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct OrderState {
        order_id: String,
        total_cents: i64,
    }

    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct OrderReleased {
        order_id: String,
        total_cents: i64,
    }

    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct OrderPicked {
        order_id: String,
    }

    #[test]
    fn builds_mermaid_describe_and_handles_decisions() {
        let spec = ProcessSpec::<OrderState>::builder("acme-int:fulfil:acme-qa")
            .name("Acme QA Fulfilment")
            .scenario("fulfil:orders:fulfilment-lifecycle")
            .client_scoped(["acme"])
            .initial_state("awaiting_pick")
            .state(
                "awaiting_pick",
                Some("picking".to_owned()),
                Some(StateTimeout {
                    after: Duration::from_secs(4 * 3600),
                    to: "escalated".to_owned(),
                    label: Some("pick SLA 4h".to_owned()),
                }),
            )
            .state("qa_hold", Some("qa".to_owned()), None)
            .state("escalated", None, None)
            .terminal("completed", TerminalOutcome::Completed)
            .dispatch_target("warehouse:pick-order", Some("warehouse-app".to_owned()))
            .dispatch_target("acme-int:request-qa", Some("acme-qa".to_owned()))
            .on_event(
                "fulfil:orders:order:released",
                TriggerConfig {
                    from: vec![FROM_START.to_owned()],
                    when_missing: WhenMissing::StartIfMissing,
                    defer_max_wait: None,
                    correlate: vec![CorrelationDef {
                        key: "order_id".to_owned(),
                        path: "$.orderId".to_owned(),
                    }],
                    allowed_next_states: vec!["awaiting_pick".to_owned()],
                    emits_dispatch_codes: vec!["warehouse:pick-order".to_owned()],
                },
                |_inst, ev: OrderReleased| {
                    let msg_group = ev.order_id.clone();
                    let payload = json!({"orderId": ev.order_id});
                    Decision::go_to(
                        "awaiting_pick",
                        Some(OrderState {
                            order_id: ev.order_id,
                            total_cents: ev.total_cents,
                        }),
                    )
                    .dispatch(
                        "warehouse:pick-order",
                        &payload,
                        Some(msg_group),
                    )
                },
            )
            .on_event(
                "warehouse:picking:order:picked",
                TriggerConfig {
                    from: vec!["awaiting_pick".to_owned(), "escalated".to_owned()],
                    when_missing: WhenMissing::DeferIfMissing,
                    defer_max_wait: Some(Duration::from_secs(600)),
                    correlate: vec![CorrelationDef {
                        key: "order_id".to_owned(),
                        path: "$.orderId".to_owned(),
                    }],
                    allowed_next_states: vec!["qa_hold".to_owned(), "completed".to_owned()],
                    emits_dispatch_codes: vec!["acme-int:request-qa".to_owned()],
                },
                |inst, ev: OrderPicked| {
                    let st = inst.data;
                    let high_value = st.as_ref().is_some_and(|s| s.total_cents >= 100_000);
                    if high_value {
                        let ticket = format!("QA-{}", ev.order_id);
                        let payload = json!({"ticketId": ticket});
                        Decision::go_to("qa_hold", st)
                            .bind_key("qa_ticket_id", ticket)
                            .dispatch("acme-int:request-qa", &payload, Some(ev.order_id))
                    } else {
                        Ok(Decision::go_to("completed", st))
                    }
                },
            )
            .build()
            .unwrap();

        assert!(spec.mermaid().starts_with("stateDiagram-v2\n"));
        for line in spec.mermaid().lines() {
            if let Some((_, lbl)) = line.split_once(" : ") {
                assert!(!lbl.contains("->"), "unsafe arrow in Mermaid label: {lbl}");
            }
        }

        let desc = spec.to_describe_entry("/pm/acme-qa");
        assert_eq!(desc["endpointPath"], "/pm/acme-qa");
        assert_eq!(
            desc["graph"]["scenarioCode"],
            "fulfil:orders:fulfilment-lifecycle"
        );

        let resp_json = spec
            .handle_decision_json(
                r#"{
                    "protocolVersion": 1,
                    "processCode": "acme-int:fulfil:acme-qa",
                    "processVersion": 1,
                    "instance": {
                        "id": "pmi_1",
                        "clientId": "clt_acme",
                        "isNew": false,
                        "state": "awaiting_pick",
                        "version": 2,
                        "correlationId": "cor_1",
                        "keys": {"order_id": "ORD-7"},
                        "flags": [],
                        "data": {"orderId": "ORD-7", "totalCents": 250000}
                    },
                    "trigger": {
                        "kind": "EVENT",
                        "eventId": "evn_2",
                        "eventType": "warehouse:picking:order:picked",
                        "data": {"orderId": "ORD-7"}
                    }
                }"#,
            )
            .unwrap();
        let resp: DecisionResponse = serde_json::from_str(&resp_json).unwrap();
        assert_eq!(resp.outcome, DecisionOutcome::Transition);
        assert_eq!(resp.next_state.as_deref(), Some("qa_hold"));
        assert_eq!(
            resp.bind_keys.get("qa_ticket_id").map(String::as_str),
            Some("QA-ORD-7")
        );
        assert_eq!(resp.dispatch_jobs.len(), 1);
        assert_eq!(resp.dispatch_jobs[0].code, "acme-int:request-qa");
    }

    #[test]
    fn rejects_unreachable_states() {
        let err = ProcessSpec::<OrderState>::builder("app:sub:bad")
            .name("Bad")
            .initial_state("start")
            .state("start", None, None)
            .state("orphan", None, None)
            .terminal("done", TerminalOutcome::Completed)
            .on_event(
                "app:sub:agg:started",
                TriggerConfig {
                    from: vec![FROM_START.to_owned()],
                    when_missing: WhenMissing::StartIfMissing,
                    defer_max_wait: None,
                    correlate: vec![CorrelationDef {
                        key: "id".to_owned(),
                        path: "$.orderId".to_owned(),
                    }],
                    allowed_next_states: vec!["done".to_owned()],
                    emits_dispatch_codes: vec![],
                },
                |_inst, _ev: OrderPicked| Ok(Decision::go_to("done", None)),
            )
            .build()
            .err()
            .unwrap();
        assert!(err.to_string().contains("unreachable states: orphan"));
    }
}
