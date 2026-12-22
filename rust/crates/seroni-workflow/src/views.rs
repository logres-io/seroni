//! What the engine reports of runs, waits and definitions to screens, admin pages and the sync.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::kind::{RunState, Stage};

/// Summary of one wait token the run holds: waited on, claimed at start, or kept by an ended wait.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WaitView {
    /// Concrete wait token.
    pub token: String,
    /// State currently parked on this token, if waiting.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state_name: Option<String>,
    /// True while the run waits on this token; false for a token claimed at start and not yet
    /// waited on, or kept by an ended wait.
    pub waiting: bool,
    /// Optional timeout instant.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout_at: Option<String>,
    /// Optional assignee role.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignee_role: Option<String>,
    /// Optional assignee principal.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignee_principal: Option<String>,
    /// Optional human-readable label.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// Creation timestamp (RFC 3339 UTC).
    pub created_at: String,
}

/// Safe summary view of a workflow run (excludes raw input/data/output payloads).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunView {
    /// Run identifier (`wfr_<TSID>`).
    pub id: String,
    /// Client identifier.
    pub client_id: String,
    /// Workflow kind name.
    pub workflow: String,
    /// Definition version.
    pub version: i32,
    /// Lifecycle state.
    pub state: RunState,
    /// Current state machine node.
    pub current_state: String,
    /// Current business stage key, if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stage: Option<String>,
    /// Ordered business milestones.
    pub stages: Vec<Stage>,
    /// Principal that started the run.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_by: Option<String>,
    /// Correlation identifier.
    pub correlation_id: String,
    /// Number of recorded transitions.
    pub transitions: i32,
    /// Current state retry count.
    pub state_attempts: i32,
    /// Scheduled wake instant, if sleeping/retrying/waiting with timeout.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wake_at: Option<String>,
    /// Overall run deadline, if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deadline_at: Option<String>,
    /// Creation timestamp.
    pub created_at: String,
    /// First execution start timestamp.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    /// Last update timestamp.
    pub updated_at: String,
    /// Terminal completion timestamp.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<String>,
    /// Terminal or last error code.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    /// Terminal or last error message.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    /// When a cancel was requested, if one was.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cancel_requested_at: Option<String>,
    /// The reason given with the cancel, if one was: the only place it is kept.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cancel_reason: Option<String>,
    /// Searchable attributes.
    pub attributes: BTreeMap<String, String>,
    /// Active/claimed waits.
    pub active_waits: Vec<WaitView>,
    /// Push topic for live updates, if configured.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub topic: Option<String>,
}

/// One transition row in a run's execution waterfall.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransitionView {
    /// 1-based transition sequence.
    pub seq: i64,
    /// State executed.
    pub state_name: String,
    /// Kind of state executed.
    pub state_kind: String,
    /// Outcome (`GOTO`, `SLEEP`, `RESUMED`, `TIMED_OUT`, `COMPLETED`, `FAILED`, `RETRY`, etc.).
    pub outcome: String,
    /// Next state, if transitioned.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_state: Option<String>,
    /// Signal token that triggered this transition, if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signal_token: Option<String>,
    /// Attempt number.
    pub attempts: i32,
    /// Error code, if failed/retried.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    /// Error message, if failed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    /// Actor principal id, if resumed or acted on manually.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actor_id: Option<String>,
    /// Step start timestamp.
    pub started_at: String,
    /// Step finish timestamp.
    pub finished_at: String,
    /// Duration in milliseconds.
    pub duration_ms: i64,
}

/// Detailed operator view including transition waterfall and run-highlighted Mermaid.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunDetail {
    /// Run summary view.
    pub run: RunView,
    /// Ordered transition history.
    pub transitions: Vec<TransitionView>,
    /// Run-highlighted Mermaid `stateDiagram-v2`.
    pub mermaid: String,
}

/// Raw JSON payloads for a run (gated behind `:admin:workflows:inspect-payload`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PayloadView {
    /// Run identifier.
    pub id: String,
    /// Raw input JSON text.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_json: Option<String>,
    /// Raw persisted data JSON text.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data_json: Option<String>,
    /// Raw output JSON text.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_json: Option<String>,
    /// Raw pinned flags JSON text.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pinned_flags_json: Option<String>,
    /// Error message, if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
}

/// Pending wait surfaced for business inboxes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingWait {
    /// Run identifier.
    pub run_id: String,
    /// Workflow kind name.
    pub workflow: String,
    /// Current state name.
    pub current_state: String,
    /// Concrete wait token.
    pub token: String,
    /// Assignee role, if set.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignee_role: Option<String>,
    /// Assignee principal, if set.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignee_principal: Option<String>,
    /// Human-readable wait label, if set.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// Optional timeout instant.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout_at: Option<String>,
    /// Wait creation timestamp.
    pub created_at: String,
    /// Run searchable attributes.
    pub attributes: BTreeMap<String, String>,
}

/// Registered workflow definition summary with deterministic Mermaid diagram.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DefinitionSummary {
    /// Workflow kind name.
    pub name: String,
    /// Human-readable description.
    pub description: String,
    /// Definition version.
    pub version: i32,
    /// Initial state name.
    pub initial_state: String,
    /// Ordered declared state names.
    pub states: Vec<String>,
    /// Ordered business milestones.
    pub stages: Vec<Stage>,
    /// Whether completed payloads are nulled.
    pub purge_when_finished: bool,
    /// Whether manual operator signals are permitted.
    pub allow_manual_signal: bool,
    /// Deterministic Mermaid `stateDiagram-v2`.
    pub mermaid: String,
}

/// Query filter for listing workflow runs.
#[derive(Debug, Clone, Default)]
pub struct ListFilter {
    /// Filter by workflow kind name.
    pub workflow: Option<String>,
    /// Filter by lifecycle state.
    pub state: Option<RunState>,
    /// Filter by searchable attribute name.
    pub attr_key: Option<String>,
    /// Filter by searchable attribute value.
    pub attr_value: Option<String>,
    /// Return only runs whose `wake_at` is in the past.
    pub overdue_only: bool,
    /// Page size (`1..=100`, default `20`).
    pub limit: i64,
    /// Keyset cursor (`id < after`).
    pub after: Option<String>,
}

/// Keyset-paginated list of workflow runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunPage {
    /// Runs in newest-first order.
    pub items: Vec<RunView>,
    /// Next page cursor, if more rows exist.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

/// Terminal domain event payload emitted atomically on `{application}:workflow:run:ended`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowEnded {
    /// Workflow run id.
    pub id: String,
    /// Workflow kind name.
    pub workflow: String,
    /// Definition version.
    pub version: i32,
    /// Terminal lifecycle state (`COMPLETED`, `FAILED`, `CANCELLED`).
    pub state: String,
    /// The state machine node the run ended in.
    pub current_state: String,
    /// Error code when `FAILED` or `CANCELLED`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    /// Principal that started the run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_by: Option<String>,
    /// Creation timestamp (RFC 3339 UTC).
    pub created_at: String,
    /// Timestamp of the run's first move out of `QUEUED`; left out for a run that never started.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    /// Terminal timestamp (RFC 3339 UTC).
    pub finished_at: String,
}

/// Platform event-type definition contributed for `{application}:workflow:run:ended`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowEventTypeDef {
    /// Qualified event type code.
    pub code: String,
    /// Display name.
    pub name: String,
    /// Description.
    pub description: String,
}

/// Platform Process definition contributed for each workflow's deterministic Mermaid diagram.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowProcessDef {
    /// Process code (`{application}:workflow:{kind}`).
    pub code: String,
    /// Workflow kind name.
    pub name: String,
    /// Optional description.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Mermaid `stateDiagram-v2` source.
    pub body: String,
    /// Always `"mermaid"`.
    pub diagram_type: String,
    /// Tags (includes `"workflow"`).
    pub tags: Vec<String>,
}

/// Sync definitions contributed by `seroni-workflow` (ended event type + process Mermaid diagrams).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowDefinitions {
    /// Event types contributed (`{application}:workflow:run:ended`).
    pub event_types: Vec<WorkflowEventTypeDef>,
    /// Process Mermaid diagrams contributed for every registered workflow.
    pub processes: Vec<WorkflowProcessDef>,
}
