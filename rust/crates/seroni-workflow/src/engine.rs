//! Durable workflow runtime, PostgreSQL persistence, atomic use-case steps, FlowCatalyst receiver,
//! repair loop, and read models (`docs/contracts/workflows.md`).

use std::collections::{BTreeMap, HashMap};
use std::error::Error as StdError;
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::sync::{Arc, PoisonError, RwLock};
use std::time::Duration;

use jiff::{SignedDuration, Timestamp};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use seroni_core::{
    Clock, Context, CorrelationId, Ids, MigrationFile, MigrationSet, ModuleId, PrincipalId,
};
use seroni_db::{Db, PgTimestamptz, Tx, number_placeholders};
use seroni_partitions::{Interval, ManagedTable, PartitionKey};
use seroni_usecase::{
    DispatchJob, ErasedEvent, ErrorCode, INSERT_SQL, ModuleStep, OutboxWriter, PLATFORM_CLIENT,
    Sink, UseCaseError,
};
use sqlx::postgres::PgRow;
use sqlx::{Postgres, QueryBuilder, Row};

use crate::kind::{
    ErasedTransition, ErasedTransitionKind, ErasedWaitSpec, LastError, RunMeta, RunState, Stage,
    StateDef, StateError, StateKind, TokenRef, WorkflowDef, WorkflowKind, WorkflowSpec,
};
use crate::push::{Change, WorkflowPushes, write_push};

/// Module identifier claiming component `"workflow"` and contributing `fw_workflow_*` tables.
pub const MODULE_ID: ModuleId = ModuleId::of("workflow");
/// Named dispatch endpoint dedicated to durable workflows (`POST .../dispatch/workflows`).
pub const ENDPOINT_NAME: &str = "workflows";
/// TSID prefix for workflow runs (`wfr_<TSID>`).
pub const ID_PREFIX: &str = "wfr";

/// Error code when an active run already holds a unique key.
pub const CODE_ALREADY_ACTIVE: &str = "WORKFLOW_ALREADY_ACTIVE";
/// Error code when a client reaches a workflow kind's `max_active` limit.
pub const CODE_LIMIT: &str = "WORKFLOW_LIMIT";
/// Error code when another active run already owns a pre-claimed wait token.
pub const CODE_TOKEN_IN_USE: &str = "WORKFLOW_TOKEN_IN_USE";
/// Error code when `ResumeOptions::require_active` finds no active wait token.
pub const CODE_WAIT_NOT_FOUND: &str = "WORKFLOW_WAIT_NOT_FOUND";
/// Error code when serialized input/data/output/signal exceeds `max_payload_bytes`.
pub const CODE_PAYLOAD_TOO_LARGE: &str = "WORKFLOW_PAYLOAD_TOO_LARGE";
/// Default error code when a state exhausts retries.
pub const CODE_STEP_FAILED: &str = "STEP_FAILED";
/// Error code when a run exceeds its overall deadline.
pub const CODE_TIMED_OUT: &str = "TIMED_OUT";
/// Error code when a state completes without being declared terminal.
pub const CODE_INVALID_TRANSITION: &str = "INVALID_TRANSITION";
/// Error code when a state goes to a target it did not declare: a goto, a sleep, or a wait's
/// timeout target.
pub const CODE_UNDECLARED_TRANSITION: &str = "UNDECLARED_TRANSITION";
/// Error code when a workflow kind or state is missing at runtime.
pub const CODE_UNKNOWN_STATE: &str = "UNKNOWN_STATE";
/// Error code when a run is cancelled.
pub const CODE_CANCELLED: &str = "CANCELLED";
/// Error code of a run that reached its maximum number of transitions.
pub const CODE_MAX_TRANSITIONS: &str = "MAX_TRANSITIONS_EXCEEDED";

const TABLE_RUNS: &str = "fw_workflow_runs";
const TABLE_TRANSITIONS: &str = "fw_workflow_transitions";
const TABLE_RESUMES: &str = "fw_workflow_resumes";
const TABLE_ATTRIBUTES: &str = "fw_workflow_attributes";

const LOCK_RETRY_DELAY: Duration = Duration::from_secs(2);
/// How long a delivery for a workflow this process has no definition for is put off.
const UNKNOWN_KIND_DELAY: Duration = Duration::from_secs(30);

/// Returns the migration set creating all six `fw_workflow_*` tables (byte-for-byte identical to
/// Go `go/workflow/migrations/V0001__create_workflows.sql` and Java).
#[must_use]
pub fn migration_set() -> MigrationSet {
    MigrationSet::new(
        MODULE_ID,
        [MigrationFile::embedded(
            "V0001__create_workflows.sql",
            include_bytes!("../migrations/V0001__create_workflows.sql"),
        )],
    )
}

/// Returns the four weekly TSID-partitioned [`ManagedTable`] declarations for `PartitionManager`.
#[must_use]
pub fn tables(retention: SignedDuration) -> Vec<ManagedTable> {
    let make = |name: &str, key: PartitionKey| {
        let base = ManagedTable::new(name, Interval::Week, key).lookahead(4);
        if retention.is_positive()
            && let Ok(dur) = Duration::try_from(retention)
        {
            return base.retention(dur);
        }
        base
    };
    vec![
        make(TABLE_RUNS, PartitionKey::by_id(ID_PREFIX)),
        make(
            TABLE_TRANSITIONS,
            PartitionKey::by_id_column("run_id", ID_PREFIX),
        ),
        make(
            TABLE_RESUMES,
            PartitionKey::by_id_column("run_id", ID_PREFIX),
        ),
        make(
            TABLE_ATTRIBUTES,
            PartitionKey::by_id_column("run_id", ID_PREFIX),
        ),
    ]
}

/// Returns `{application}:workflow:*`.
#[must_use]
pub fn job_code_pattern(application: &str) -> String {
    format!("{application}:workflow:*")
}

/// Returns `{application}:workflow:run:ended`.
#[must_use]
pub fn ended_event_type(application: &str) -> String {
    format!("{application}:workflow:run:ended")
}

/// Returns `{application}:workflow:{run}`.
#[must_use]
pub fn topic_pattern(application: &str) -> String {
    format!("{application}:workflow:{{run}}")
}

/// Returns `{application}:workflow:{workflow_kind}`.
#[must_use]
pub fn process_code(application: &str, workflow_kind: &str) -> String {
    format!("{application}:workflow:{workflow_kind}")
}

/// Errors returned by workflow registration, delivery, or persistence operations.
#[derive(Debug, thiserror::Error)]
pub enum WorkflowError {
    /// Workflow definition failed graph validation or was registered twice.
    #[error("workflow definition invalid: {0}")]
    InvalidDefinition(String),
    /// Workflow kind was not registered on [`Workflows`].
    #[error("workflow '{0}' is not registered")]
    UnknownWorkflow(String),
    /// Delivery target URL/application has not been configured via `deliver_to` or `serve_workflows`.
    #[error("workflow delivery target not configured")]
    NoDeliveryTarget,
    /// Serialization or payload size error.
    #[error("workflow payload error: {0}")]
    Payload(String),
    /// Conflict or state precondition failure (for example retrying a non-FAILED run).
    #[error("workflow conflict: {0}")]
    Conflict(String),
    /// Database error.
    #[error("workflow database error: {0}")]
    Database(#[from] sqlx::Error),
    /// Dispatch job construction error.
    #[error("workflow dispatch job error: {0}")]
    DispatchJob(String),
    /// Writing a progress push failed.
    #[error("workflow push error: {0}")]
    Push(String),
}

#[derive(Debug)]
struct StringErr(String);

impl Display for StringErr {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        f.write_str(&self.0)
    }
}

impl StdError for StringErr {}

/// Runtime tuning configuration for [`Workflows`].
#[derive(Debug, Clone)]
pub struct WorkflowConfig {
    /// How long a single delivery advances states before handing over (default 15s).
    pub delivery_budget: SignedDuration,
    /// Maximum single dispatch-job scheduling horizon for sleeps and deadlines (default 7d).
    pub max_sleep_hop: SignedDuration,
    /// Maximum JSON payload size in bytes (default 64 KiB).
    pub max_payload_bytes: usize,
    /// Optional platform dispatch pool id.
    pub dispatch_pool_id: Option<String>,
    /// Optional portable dispatch pool code (mutually exclusive with `dispatch_pool_id`).
    pub dispatch_pool_code: Option<String>,
    /// Grace window past `wake_at`/`deadline_at` before repair acts (default 10m).
    pub repair_grace: SignedDuration,
    /// Shortest interval between two progress pushes of one run on a transition that does not
    /// change its state (`workflow.progress-interval`: default 1s, `0s..=1m`).
    pub progress_interval: SignedDuration,
}

impl Default for WorkflowConfig {
    fn default() -> Self {
        Self {
            delivery_budget: SignedDuration::from_secs(15),
            max_sleep_hop: SignedDuration::from_hours(7 * 24),
            max_payload_bytes: 64 * 1024,
            dispatch_pool_id: None,
            dispatch_pool_code: None,
            repair_grace: SignedDuration::from_mins(10),
            progress_interval: SignedDuration::from_secs(1),
        }
    }
}

/// Wire payload of a workflow dispatch job delivered to `/fc/dispatch/workflows`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowDelivery {
    /// Workflow run id (`wfr_<TSID>`).
    #[serde(rename = "run", alias = "runId")]
    pub run: String,
    /// Monotonic `dispatch_seq` of a wake job (left out for a deadline job).
    #[serde(default, skip_serializing_if = "is_zero")]
    pub seq: i64,
    /// True for the job that fires at the run's overall deadline.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub deadline: bool,
}

fn is_zero(n: &i64) -> bool {
    *n == 0
}

/// Result returned by [`Workflows::deliver`] telling the receiver to ack or defer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkflowDisposition {
    /// Acknowledge the dispatch job.
    Ack,
    /// Defer the dispatch job because another worker holds the run lock.
    Retry(Duration),
}

/// Options for starting a workflow run.
#[derive(Debug, Clone, Default)]
pub struct StartOptions {
    pub(crate) unique_key: Option<String>,
    pub(crate) unique_skip_if_active: bool,
    pub(crate) claims: Vec<String>,
    pub(crate) attrs: BTreeMap<String, String>,
    pub(crate) pinned_flags: BTreeMap<String, Value>,
    pub(crate) run_timeout: Option<SignedDuration>,
}

impl StartOptions {
    /// Creates default start options.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Enforces at most one active run per client with `key` (`WORKFLOW_ALREADY_ACTIVE`).
    #[must_use]
    pub fn unique(mut self, key: impl Into<String>) -> Self {
        self.unique_key = Some(key.into());
        self.unique_skip_if_active = false;
        self
    }

    /// Skips inserting a duplicate run if an active run already holds `key`.
    #[must_use]
    pub fn unique_skip_if_active(mut self, key: impl Into<String>) -> Self {
        self.unique_key = Some(key.into());
        self.unique_skip_if_active = true;
        self
    }

    /// Pre-claims a wait token at start so early signals are stored and taken when the run enters
    /// the wait. The run holds the token from the start until that wait ends; then it is released
    /// like any other token of the wait (unless the wait [keeps its tokens](crate::WaitSpec::keep_tokens)).
    #[must_use]
    pub fn claim<T>(mut self, token: &TokenRef<T>) -> Self {
        self.claims.push(token.raw().to_owned());
        self
    }

    /// Attaches a searchable attribute to the run.
    #[must_use]
    pub fn attr(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.attrs.insert(key.into(), value.into());
        self
    }

    /// Pins a resolved boolean feature flag onto the run at start.
    #[must_use]
    pub fn pin_bool_flag(mut self, key: impl Into<String>, value: bool) -> Self {
        self.pinned_flags.insert(key.into(), Value::Bool(value));
        self
    }

    /// Pins a resolved enum string feature flag onto the run at start.
    #[must_use]
    pub fn pin_enum_flag(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.pinned_flags
            .insert(key.into(), Value::String(value.into()));
        self
    }

    /// Overrides the workflow kind's default overall deadline.
    #[must_use]
    pub const fn run_timeout(mut self, timeout: SignedDuration) -> Self {
        self.run_timeout = Some(timeout);
        self
    }
}

/// Options for resuming a workflow run on a wait token.
#[derive(Debug, Clone, Default)]
pub struct ResumeOptions {
    pub(crate) require_active: bool,
}

impl ResumeOptions {
    /// Creates default resume options (no-op when no active run owns the token).
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Refuses the resume with `NOT_FOUND / WORKFLOW_WAIT_NOT_FOUND` if no active run owns the token.
    #[must_use]
    pub const fn require_active(mut self) -> Self {
        self.require_active = true;
        self
    }
}

/// Prepared atomic start step returned by [`Workflows::start`].
pub struct Started {
    id: String,
    step: ModuleStep<'static>,
}

impl Started {
    /// Returns the generated run id (`wfr_<TSID>`).
    #[must_use]
    pub fn id(&self) -> &str {
        &self.id
    }

    /// Consumes this wrapper and returns the [`ModuleStep`] for `Plan::and_step`.
    #[must_use]
    pub fn into_step(self) -> ModuleStep<'static> {
        self.step
    }
}

/// Prepared atomic cancel step returned by [`Workflows::cancel`].
pub struct Cancelled {
    id: String,
    step: ModuleStep<'static>,
}

impl Cancelled {
    /// Returns the run the cancel is for.
    #[must_use]
    pub fn id(&self) -> &str {
        &self.id
    }

    /// Consumes this wrapper and returns the [`ModuleStep`] for `Plan::and_step`.
    #[must_use]
    pub fn into_step(self) -> ModuleStep<'static> {
        self.step
    }
}

/// Prepared atomic resume step returned by [`Workflows::resume`].
pub struct Resumed {
    token: String,
    step: ModuleStep<'static>,
}

impl Resumed {
    /// Returns the targeted wait token.
    #[must_use]
    pub fn token(&self) -> &str {
        &self.token
    }

    /// Consumes this wrapper and returns the [`ModuleStep`] for `Plan::and_step`.
    #[must_use]
    pub fn into_step(self) -> ModuleStep<'static> {
        self.step
    }
}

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

#[derive(Debug, Clone)]
struct DeliveryTarget {
    application: String,
    target_url: String,
}

struct WorkflowsInner {
    db: Db,
    clock: Arc<dyn Clock>,
    ids: Ids,
    outbox: OutboxWriter,
    config: WorkflowConfig,
    defs: RwLock<HashMap<String, Arc<WorkflowDef>>>,
    def_order: RwLock<Vec<String>>,
    target: RwLock<Option<DeliveryTarget>>,
    pushes: RwLock<Option<WorkflowPushes>>,
}

/// Explicit state-machine durable workflow engine.
#[derive(Clone)]
pub struct Workflows {
    inner: Arc<WorkflowsInner>,
}

impl Workflows {
    /// Builds a new [`Workflows`] engine backed by `db` and `clock`.
    #[must_use]
    pub fn new(db: Db, clock: Arc<dyn Clock>, config: WorkflowConfig) -> Self {
        let ids = Ids::new(Arc::clone(&clock));
        let outbox = OutboxWriter::new(ids.clone(), Arc::clone(&clock));
        Self {
            inner: Arc::new(WorkflowsInner {
                db,
                clock,
                ids,
                outbox,
                config,
                defs: RwLock::new(HashMap::new()),
                def_order: RwLock::new(Vec::new()),
                target: RwLock::new(None),
                pushes: RwLock::new(None),
            }),
        }
    }

    /// Publishes a throttled `workflow.changed` push (topic `{application}:workflow:{run_id}`)
    /// each time a run advances or ends, written in the transaction of the transition. Without
    /// it the engine writes no push.
    #[must_use]
    pub fn with_pushes(self, pushes: WorkflowPushes) -> Self {
        *self
            .inner
            .pushes
            .write()
            .unwrap_or_else(PoisonError::into_inner) = Some(pushes);
        self
    }

    pub(crate) fn db(&self) -> &Db {
        &self.inner.db
    }

    /// Configures the application code and target URL where wake/deadline jobs are delivered. In
    /// production the deliveries come from the platform through the integration module's
    /// receivers (`seroni_logres::serve_workflows`); a test drives them with
    /// [`crate::testing::WorkflowTestPlatform`].
    ///
    /// # Errors
    ///
    /// Returns [`WorkflowError::DispatchJob`] when `application` or `target_url` is blank.
    pub fn deliver_to(&self, application: &str, target_url: &str) -> Result<(), WorkflowError> {
        if application.trim().is_empty() || target_url.trim().is_empty() {
            return Err(WorkflowError::DispatchJob(
                "application and target_url must be non-blank".to_owned(),
            ));
        }
        let mut guard = self
            .inner
            .target
            .write()
            .unwrap_or_else(PoisonError::into_inner);
        *guard = Some(DeliveryTarget {
            application: application.to_owned(),
            target_url: target_url.to_owned(),
        });
        Ok(())
    }

    /// Registers and validates a workflow state-machine definition.
    ///
    /// # Errors
    ///
    /// Returns [`WorkflowError::InvalidDefinition`] when graph validation fails or a workflow with
    /// the same name is already registered.
    pub fn register<I, D, O>(&self, spec: WorkflowSpec<I, D, O>) -> Result<(), WorkflowError>
    where
        I: DeserializeOwned + Send + Sync + 'static,
        D: Serialize + DeserializeOwned + Send + Sync + 'static,
        O: Serialize + Send + Sync + 'static,
    {
        let def = spec.into_def();
        let probs = def.validate();
        if !probs.is_empty() {
            return Err(WorkflowError::InvalidDefinition(probs.join("; ")));
        }
        let name = def.name.clone();
        let mut defs = self
            .inner
            .defs
            .write()
            .unwrap_or_else(PoisonError::into_inner);
        if defs.contains_key(&name) {
            return Err(WorkflowError::InvalidDefinition(format!(
                "workflow \"{name}\" is already registered"
            )));
        }
        defs.insert(name.clone(), Arc::new(def));
        drop(defs);
        let mut order = self
            .inner
            .def_order
            .write()
            .unwrap_or_else(PoisonError::into_inner);
        order.push(name);
        Ok(())
    }

    /// Returns summaries (including deterministic Mermaid diagrams) for all registered workflows.
    #[must_use]
    pub fn definitions(&self) -> Vec<DefinitionSummary> {
        let order = self
            .inner
            .def_order
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone();
        let defs = self
            .inner
            .defs
            .read()
            .unwrap_or_else(PoisonError::into_inner);
        let mut out = Vec::with_capacity(order.len());
        for name in order {
            if let Some(d) = defs.get(&name) {
                out.push(DefinitionSummary {
                    name: d.name.clone(),
                    description: d.description.clone(),
                    version: d.version,
                    initial_state: d.initial_state.clone(),
                    states: d.state_order.clone(),
                    stages: d.stages.clone(),
                    purge_when_finished: d.purge_when_finished,
                    allow_manual_signal: d.allow_operator_signal,
                    mermaid: d.mermaid(),
                });
            }
        }
        out
    }

    /// Returns the deterministic Mermaid `stateDiagram-v2` for `workflow_name`, if registered.
    #[must_use]
    pub fn mermaid(&self, workflow_name: &str) -> Option<String> {
        let defs = self
            .inner
            .defs
            .read()
            .unwrap_or_else(PoisonError::into_inner);
        defs.get(workflow_name).map(|d| d.mermaid())
    }

    /// Prepares an atomic [`ModuleStep`] to start a workflow run inside a use case's transaction.
    ///
    /// # Errors
    ///
    /// Returns [`WorkflowError`] if `kind` is not registered or input/state JSON exceeds limits.
    pub fn start<I, D, O>(
        &self,
        cx: &Context,
        kind: &WorkflowKind<I, D, O>,
        input: &I,
        options: StartOptions,
    ) -> Result<Started, WorkflowError>
    where
        I: Serialize,
    {
        let def = self.get_def(&kind.name)?;
        let input_val =
            serde_json::to_value(input).map_err(|e| WorkflowError::Payload(e.to_string()))?;
        let input_json = self.encode_checked(&input_val, "workflow input")?;
        let data_val = (def.init_data)(input_val).map_err(WorkflowError::Payload)?;
        let data_json = self.encode_checked(&data_val, "workflow initial state")?;
        let flags_json = if options.pinned_flags.is_empty() {
            None
        } else {
            Some(
                serde_json::to_string(&options.pinned_flags)
                    .map_err(|e| WorkflowError::Payload(e.to_string()))?,
            )
        };
        let run_id = format!("{ID_PREFIX}_{}", self.inner.ids.generate());
        let id_ret = run_id.clone();
        let inner = Arc::clone(&self.inner);
        let cx_owned = cx.clone();

        let step = ModuleStep::statement(cx, move |tx| {
            let inner = Arc::clone(&inner);
            let def = Arc::clone(&def);
            let run_id = run_id.clone();
            let input_json = input_json.clone();
            let data_json = data_json.clone();
            let flags_json = flags_json.clone();
            let options = options.clone();
            let cx_owned = cx_owned.clone();
            Box::pin(async move {
                insert_run_in_tx(
                    &inner,
                    tx,
                    &cx_owned,
                    &def,
                    &run_id,
                    &input_json,
                    &data_json,
                    flags_json.as_deref(),
                    &options,
                )
                .await
            })
        });
        Ok(Started { id: id_ret, step })
    }

    /// Prepares an atomic [`ModuleStep`] to signal a token a run holds (waiting, claimed at start,
    /// or kept) inside a use case. A released token has no owner: the resume is a no-op, or
    /// `NOT_FOUND` under [`ResumeOptions::require_active`].
    ///
    /// # Errors
    ///
    /// Returns [`WorkflowError::Payload`] if `payload` cannot be serialized or exceeds size limits.
    pub fn resume<T: Serialize>(
        &self,
        cx: &Context,
        token: &TokenRef<T>,
        payload: Option<&T>,
        options: ResumeOptions,
    ) -> Result<Resumed, WorkflowError> {
        let payload_json = match payload {
            Some(p) => {
                let val =
                    serde_json::to_value(p).map_err(|e| WorkflowError::Payload(e.to_string()))?;
                self.encode_checked(&val, "signal payload")?
            }
            None => "null".to_owned(),
        };
        let tok_raw = token.raw().to_owned();
        let tok_ret = tok_raw.clone();
        let inner = Arc::clone(&self.inner);
        let cx_owned = cx.clone();

        let step = ModuleStep::statement(cx, move |tx| {
            let inner = Arc::clone(&inner);
            let tok_raw = tok_raw.clone();
            let payload_json = payload_json.clone();
            let cx_owned = cx_owned.clone();
            Box::pin(async move {
                deliver_signal_in_tx(
                    &inner,
                    tx,
                    &cx_owned,
                    &tok_raw,
                    &payload_json,
                    options.require_active,
                )
                .await
            })
        });
        Ok(Resumed {
            token: tok_ret,
            step,
        })
    }

    /// Directly delivers a signal in its own transaction (useful for webhooks).
    ///
    /// # Errors
    ///
    /// Returns [`WorkflowError`] on database or payload error.
    pub async fn resume_direct<T: Serialize>(
        &self,
        cx: &Context,
        token: &TokenRef<T>,
        payload: Option<&T>,
        options: ResumeOptions,
    ) -> Result<(), WorkflowError> {
        let payload_json = match payload {
            Some(p) => {
                let val =
                    serde_json::to_value(p).map_err(|e| WorkflowError::Payload(e.to_string()))?;
                self.encode_checked(&val, "signal payload")?
            }
            None => "null".to_owned(),
        };
        let mut tx = self.inner.db.begin_read_committed().await?;
        deliver_signal_in_tx(
            &self.inner,
            &mut tx,
            cx,
            token.raw(),
            &payload_json,
            options.require_active,
        )
        .await
        .map_err(|e| WorkflowError::Conflict(e.to_string()))?;
        tx.commit().await?;
        Ok(())
    }

    /// Prepares an atomic [`ModuleStep`] marking `run_id` cancelled, with `reason` kept in
    /// `cancel_reason`, and writing an immediate wake job so a sleeping or waiting run ends
    /// `CANCELLED` at once. Nothing happens to a run that has already ended.
    ///
    /// # Errors
    ///
    /// Returns [`WorkflowError::Conflict`] if `run_id` is blank.
    pub fn cancel(
        &self,
        cx: &Context,
        run_id: &str,
        reason: &str,
    ) -> Result<Cancelled, WorkflowError> {
        if run_id.trim().is_empty() {
            return Err(WorkflowError::Conflict(
                "cancel requires a run id".to_owned(),
            ));
        }
        let run = run_id.to_owned();
        let reason = reason.trim().to_owned();
        let inner = Arc::clone(&self.inner);
        let cx_owned = cx.clone();
        let run_for_step = run.clone();
        let step = ModuleStep::statement(cx, move |tx| {
            let inner = Arc::clone(&inner);
            let cx = cx_owned.clone();
            let run = run_for_step.clone();
            let reason = reason.clone();
            Box::pin(async move { mark_cancel_in_tx(&inner, tx, &cx, &run, &reason).await })
        });
        Ok(Cancelled { id: run, step })
    }

    /// Processes one workflow dispatch delivery, advancing states within `delivery_budget`.
    ///
    /// # Errors
    ///
    /// Returns [`WorkflowError`] on database or dispatch failure.
    pub async fn deliver(
        &self,
        cx: &Context,
        delivery: &WorkflowDelivery,
    ) -> Result<WorkflowDisposition, WorkflowError> {
        let began = self.inner.clock.now();
        let mut seq = delivery.seq;
        let mut deadline = delivery.deadline;
        loop {
            match self
                .execute_one_turn(cx, &delivery.run, deadline, seq, began)
                .await?
            {
                TurnResult::Retry(delay) => return Ok(WorkflowDisposition::Retry(delay)),
                TurnResult::Done => return Ok(WorkflowDisposition::Ack),
                TurnResult::Continue { next_seq } => {
                    seq = next_seq;
                    deadline = false;
                }
            }
        }
    }

    /// Reads a safe summary view of `run_id` scoped to `cx.client()`.
    ///
    /// # Errors
    ///
    /// Returns [`WorkflowError::Database`] on SQL failure.
    pub async fn view(&self, cx: &Context, run_id: &str) -> Result<Option<RunView>, WorkflowError> {
        let mut conn = self.inner.db.pool().acquire().await?;
        let Some(rec) = load_run(&mut conn, run_id, cx.client().as_str()).await? else {
            return Ok(None);
        };
        Ok(Some(self.to_run_view(&mut conn, &rec).await?))
    }

    /// Reads full operator detail (summary + transitions + run-highlighted Mermaid).
    ///
    /// # Errors
    ///
    /// Returns [`WorkflowError::Database`] on SQL failure.
    pub async fn detail(
        &self,
        cx: &Context,
        run_id: &str,
        any_client: bool,
    ) -> Result<Option<RunDetail>, WorkflowError> {
        let mut conn = self.inner.db.pool().acquire().await?;
        let rec = if any_client {
            load_run_any_client(&mut conn, run_id).await?
        } else {
            load_run(&mut conn, run_id, cx.client().as_str()).await?
        };
        let Some(rec) = rec else {
            return Ok(None);
        };
        let view = self.to_run_view(&mut conn, &rec).await?;
        let transitions = load_transitions(&mut conn, &rec.id, &rec.client_id).await?;
        let visited: Vec<String> = transitions.iter().map(|t| t.state_name.clone()).collect();
        let mermaid = {
            let defs = self
                .inner
                .defs
                .read()
                .unwrap_or_else(PoisonError::into_inner);
            defs.get(&rec.workflow)
                .map(|d| d.mermaid_for_run(view.state, &view.current_state, &visited))
                .unwrap_or_default()
        };
        Ok(Some(RunDetail {
            run: view,
            transitions,
            mermaid,
        }))
    }

    /// Lists pending waits for business inboxes, filtered by optional role and/or principal.
    ///
    /// # Errors
    ///
    /// Returns [`WorkflowError::Database`] on SQL failure.
    pub async fn pending_waits(
        &self,
        cx: &Context,
        role: Option<&str>,
        principal: Option<&str>,
        limit: i64,
    ) -> Result<Vec<PendingWait>, WorkflowError> {
        let cap = if limit <= 0 { 50 } else { limit.min(200) };
        let mut qb: QueryBuilder<'_, Postgres> = QueryBuilder::new(
            "SELECT w.run_id, r.workflow, r.current_state, w.token, w.assignee_role, \
             w.assignee_principal, w.label, w.timeout_at, w.created_at \
             FROM fw_workflow_waits w JOIN fw_workflow_runs r \
             ON r.id = w.run_id AND r.client_id = w.client_id \
             WHERE w.client_id = ",
        );
        qb.push_bind(cx.client().as_str());
        qb.push(" AND w.waiting = true AND r.state = 'WAITING'");
        if let Some(r) = role.filter(|s| !s.is_empty()) {
            qb.push(" AND w.assignee_role = ");
            qb.push_bind(r);
        }
        if let Some(p) = principal.filter(|s| !s.is_empty()) {
            qb.push(" AND w.assignee_principal = ");
            qb.push_bind(p);
        }
        qb.push(" ORDER BY w.created_at ASC LIMIT ");
        qb.push_bind(cap);

        let mut conn = self.inner.db.pool().acquire().await?;
        let rows = qb.build().fetch_all(&mut *conn).await?;
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            let run_id: String = row.try_get(0)?;
            let attrs = load_attributes(&mut conn, &run_id, cx.client().as_str()).await?;
            let timeout_at: Option<PgTimestamptz> = row.try_get(7)?;
            let created_at: PgTimestamptz = row.try_get(8)?;
            out.push(PendingWait {
                run_id,
                workflow: row.try_get(1)?,
                current_state: row.try_get(2)?,
                token: row.try_get(3)?,
                assignee_role: row.try_get(4)?,
                assignee_principal: row.try_get(5)?,
                label: row.try_get(6)?,
                timeout_at: timeout_at.map(|t| seroni_core::instant_text(t.0)),
                created_at: seroni_core::instant_text(created_at.0),
                attributes: attrs,
            });
        }
        Ok(out)
    }

    /// Runs one overdue repair pass.
    ///
    /// # Errors
    ///
    /// Returns [`WorkflowError`] on database or delivery failure.
    pub async fn repair(&self) -> Result<usize, WorkflowError> {
        let now = self.inner.clock.now();
        let cutoff = now
            .checked_sub(self.inner.config.repair_grace)
            .unwrap_or(now);
        let rows = sqlx::query(
            "SELECT id, client_id, workflow, correlation_id, dispatch_seq, deadline_at \
             FROM fw_workflow_runs \
             WHERE (state IN ('SLEEPING','WAITING','RETRYING') AND wake_at IS NOT NULL AND wake_at < $1) \
                OR (state = 'QUEUED' AND created_at < $1) \
                OR (state IN ('QUEUED','RUNNING','SLEEPING','WAITING','RETRYING') AND deadline_at IS NOT NULL AND deadline_at < $1) \
             ORDER BY id ASC LIMIT 100",
        )
        .bind(PgTimestamptz(cutoff))
        .fetch_all(self.inner.db.pool())
        .await?;

        let mut count = 0usize;
        for row in rows {
            let id: String = row.try_get(0)?;
            let client_id: String = row.try_get(1)?;
            let corr: String = row.try_get(3)?;
            let seq: i32 = row.try_get(4)?;
            let deadline: Option<PgTimestamptz> = row.try_get(5)?;

            let Ok(client) = seroni_core::ClientId::new(&client_id) else {
                continue;
            };
            let Ok(principal) = PrincipalId::new("svc_workflow_repair") else {
                continue;
            };
            let mut cx = Context::service(client, principal);
            if let Ok(cid) = CorrelationId::new(&corr) {
                cx = cx.with_correlation(cid);
            }
            let is_deadline = deadline.is_some_and(|d| now >= d.0);
            let del = WorkflowDelivery {
                run: id,
                seq: if is_deadline { 0 } else { i64::from(seq) },
                deadline: is_deadline,
            };
            let _ = self.deliver(&cx, &del).await?;
            count += 1;
        }
        Ok(count)
    }

    fn get_def(&self, name: &str) -> Result<Arc<WorkflowDef>, WorkflowError> {
        let defs = self
            .inner
            .defs
            .read()
            .unwrap_or_else(PoisonError::into_inner);
        defs.get(name)
            .cloned()
            .ok_or_else(|| WorkflowError::UnknownWorkflow(name.to_owned()))
    }

    fn encode_checked(&self, val: &Value, label: &str) -> Result<String, WorkflowError> {
        let s = serde_json::to_string(val).map_err(|e| WorkflowError::Payload(e.to_string()))?;
        if s.len() > self.inner.config.max_payload_bytes {
            return Err(WorkflowError::Payload(format!(
                "{CODE_PAYLOAD_TOO_LARGE}: {label} exceeds max payload bytes"
            )));
        }
        Ok(s)
    }

    /// The push of a run's first move out of `QUEUED`: always written.
    async fn push_started(
        &self,
        tx: &mut Tx,
        cx: &Context,
        rec: &RunRow,
        now: Timestamp,
    ) -> Result<(), WorkflowError> {
        if rec.state != RunState::Queued {
            return Ok(());
        }
        let change = Change {
            run_id: &rec.id,
            client_id: &rec.client_id,
            workflow: &rec.workflow,
            state: RunState::Running,
            current_state: &rec.current_state,
            stage: &rec.stage,
            transitions: rec.transitions,
        };
        self.inner.push_changed(tx, cx, &change, now, true).await
    }

    async fn execute_one_turn(
        &self,
        cx: &Context,
        run_id: &str,
        deadline_job: bool,
        expected_seq: i64,
        began: Timestamp,
    ) -> Result<TurnResult, WorkflowError> {
        let mut tx = self.inner.db.begin_read_committed().await?;

        let locked: bool = sqlx::query_scalar("SELECT pg_try_advisory_xact_lock(hashtext($1))")
            .bind(format!("fw_wf:{run_id}"))
            .fetch_one(tx.conn())
            .await?;
        if !locked {
            return Ok(TurnResult::Retry(LOCK_RETRY_DELAY));
        }

        let Some(rec) = load_run_for_update(tx.conn(), run_id, cx.client().as_str()).await? else {
            tx.commit().await?;
            return Ok(TurnResult::Done);
        };
        if rec.state.is_terminal() {
            tx.commit().await?;
            return Ok(TurnResult::Done);
        }

        let now = self.inner.clock.now();
        let run_cx = context_for_run(cx, &rec.client_id, &rec.correlation_id);

        // The delivery of the overall deadline.
        if deadline_job {
            if let Some(dl) = rec.deadline_at {
                if now < dl {
                    let hop = self.inner.hop_time(now, dl);
                    let job = self.inner.deadline_job(&rec.workflow, &rec.id, hop)?;
                    self.inner
                        .outbox
                        .write_dispatch_jobs(&mut tx, &run_cx, &[job])
                        .await
                        .map_err(|e| WorkflowError::DispatchJob(e.to_string()))?;
                } else {
                    end_with_system_row(
                        &self.inner,
                        &mut tx,
                        &run_cx,
                        &rec,
                        SystemEnding::Deadline,
                        now,
                    )
                    .await?;
                }
            }
            tx.commit().await?;
            return Ok(TurnResult::Done);
        }

        // A delivery older than the run's `dispatch_seq` is stale; one newer is a mistake.
        if expected_seq > 0 && expected_seq != rec.dispatch_seq {
            tx.commit().await?;
            return Ok(TurnResult::Done);
        }

        // A cancel mark is acted on before another state runs.
        if rec.cancel_requested_at.is_some() {
            end_with_system_row(
                &self.inner,
                &mut tx,
                &run_cx,
                &rec,
                SystemEnding::Cancelled,
                now,
            )
            .await?;
            tx.commit().await?;
            return Ok(TurnResult::Done);
        }
        if rec.deadline_at.is_some_and(|dl| now >= dl) {
            end_with_system_row(
                &self.inner,
                &mut tx,
                &run_cx,
                &rec,
                SystemEnding::Deadline,
                now,
            )
            .await?;
            tx.commit().await?;
            return Ok(TurnResult::Done);
        }

        let Ok(def) = self.get_def(&rec.workflow) else {
            // This process may simply not have the definition (yet): put the delivery off.
            tx.commit().await?;
            return Ok(TurnResult::Retry(UNKNOWN_KIND_DELAY));
        };

        // A run's first delivery only starts it: `QUEUED` becomes `RUNNING` (and `started_at` is
        // set) and commits with its push, then the first state runs on the next turn.
        if rec.state == RunState::Queued {
            mark_running(tx.conn(), &rec, now).await?;
            self.push_started(&mut tx, &run_cx, &rec, now).await?;
            tx.commit().await?;
            return Ok(TurnResult::Continue {
                next_seq: rec.dispatch_seq,
            });
        }

        if matches!(rec.state, RunState::Sleeping | RunState::Retrying)
            && let Some(wake_at) = rec.wake_at
            && now < wake_at
        {
            let next_seq = rec.dispatch_seq + 1;
            update_dispatch_seq(tx.conn(), &rec.id, &rec.client_id, next_seq, now).await?;
            let hop = self.inner.hop_time(now, wake_at);
            let job = self
                .inner
                .wake_job(&rec.workflow, &rec.id, next_seq, Some(hop))?;
            self.inner
                .outbox
                .write_dispatch_jobs(&mut tx, &run_cx, &[job])
                .await
                .map_err(|e| WorkflowError::DispatchJob(e.to_string()))?;
            tx.commit().await?;
            return Ok(TurnResult::Done);
        }

        if rec.transitions >= def.max_transitions {
            end_with_system_row(
                &self.inner,
                &mut tx,
                &run_cx,
                &rec,
                SystemEnding::MaxTransitions,
                now,
            )
            .await?;
            tx.commit().await?;
            return Ok(TurnResult::Done);
        }

        let Some(sd) = def.states.get(&rec.current_state) else {
            finish_run_in_tx(
                &self.inner,
                &mut tx,
                &run_cx,
                &rec,
                Ending::engine_failure(
                    &rec,
                    CODE_UNKNOWN_STATE,
                    &format!("State \"{}\" is not defined.", rec.current_state),
                ),
                now,
            )
            .await?;
            tx.commit().await?;
            return Ok(TurnResult::Done);
        };

        let data_val: Value = rec
            .data_json
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_else(|| Value::Object(serde_json::Map::new()));
        let attrs = load_attributes(tx.conn(), &rec.id, &rec.client_id).await?;
        let meta = build_meta(&rec, now, attrs);

        match sd.kind {
            StateKind::Tx => {
                let started_at = self.inner.clock.now();
                mark_running(tx.conn(), &rec, now).await?;
                let res = if let Some(h) = &sd.tx_handler {
                    h(data_val, meta, run_cx.clone(), &mut tx).await
                } else {
                    Err(StateError::fatal(CODE_UNKNOWN_STATE, "missing tx handler"))
                };
                let finished_at = self.inner.clock.now();
                let turn = match res {
                    Ok(tr) => {
                        apply_transition_in_tx(
                            &self.inner,
                            &mut tx,
                            &run_cx,
                            &rec,
                            &def,
                            sd,
                            tr,
                            Applied::new(started_at, finished_at, began),
                        )
                        .await?
                    }
                    Err(e) => {
                        handle_failure_in_tx(
                            &self.inner,
                            &mut tx,
                            &run_cx,
                            &rec,
                            &def,
                            sd,
                            &e,
                            started_at,
                            finished_at,
                        )
                        .await?
                    }
                };
                tx.commit().await?;
                Ok(turn)
            }
            StateKind::Wait => {
                let turn = handle_wait_in_tx(
                    &self.inner,
                    &mut tx,
                    &run_cx,
                    &rec,
                    &def,
                    sd,
                    data_val,
                    meta,
                    now,
                    began,
                )
                .await?;
                tx.commit().await?;
                Ok(turn)
            }
            StateKind::External => {
                mark_running(tx.conn(), &rec, now).await?;
                let attempt = rec.state_attempts + 1;
                let started_at = self.inner.clock.now();
                let ext_handler = sd.external_handler.clone();
                tx.commit().await?;

                // Execute EXTERNAL handler outside any PostgreSQL transaction!
                let res = if let Some(h) = ext_handler {
                    h(data_val, meta, run_cx.clone(), attempt).await
                } else {
                    Err(StateError::fatal(
                        CODE_UNKNOWN_STATE,
                        "missing external handler",
                    ))
                };
                let finished_at = self.inner.clock.now();

                let mut tx2 = self.inner.db.begin_read_committed().await?;
                let locked2: bool =
                    sqlx::query_scalar("SELECT pg_try_advisory_xact_lock(hashtext($1))")
                        .bind(format!("fw_wf:{run_id}"))
                        .fetch_one(tx2.conn())
                        .await?;
                if !locked2 {
                    return Ok(TurnResult::Retry(LOCK_RETRY_DELAY));
                }
                let Some(fresh) = load_run_for_update(tx2.conn(), run_id, &rec.client_id).await?
                else {
                    tx2.commit().await?;
                    return Ok(TurnResult::Done);
                };
                if fresh.state.is_terminal() {
                    tx2.commit().await?;
                    return Ok(TurnResult::Done);
                }
                let Some(sd2) = def.states.get(&fresh.current_state) else {
                    tx2.commit().await?;
                    return Ok(TurnResult::Done);
                };
                let turn = match res {
                    Ok(tr) => {
                        apply_transition_in_tx(
                            &self.inner,
                            &mut tx2,
                            &run_cx,
                            &fresh,
                            &def,
                            sd2,
                            tr,
                            Applied::new(started_at, finished_at, began),
                        )
                        .await?
                    }
                    Err(e) => {
                        handle_failure_in_tx(
                            &self.inner,
                            &mut tx2,
                            &run_cx,
                            &fresh,
                            &def,
                            sd2,
                            &e,
                            started_at,
                            finished_at,
                        )
                        .await?
                    }
                };
                tx2.commit().await?;
                Ok(turn)
            }
        }
    }

    async fn to_run_view(
        &self,
        conn: &mut sqlx::PgConnection,
        rec: &RunRow,
    ) -> Result<RunView, WorkflowError> {
        let attrs = load_attributes(conn, &rec.id, &rec.client_id).await?;
        let waits = load_waits(conn, &rec.id, &rec.client_id).await?;
        let stages = {
            let defs = self
                .inner
                .defs
                .read()
                .unwrap_or_else(PoisonError::into_inner);
            defs.get(&rec.workflow)
                .map(|d| d.stages.clone())
                .unwrap_or_default()
        };
        Ok(RunView {
            id: rec.id.clone(),
            client_id: rec.client_id.clone(),
            workflow: rec.workflow.clone(),
            version: rec.version,
            state: rec.state,
            current_state: rec.current_state.clone(),
            stage: (!rec.stage.is_empty()).then(|| rec.stage.clone()),
            stages,
            started_by: rec.started_by.clone(),
            correlation_id: rec.correlation_id.clone(),
            transitions: rec.transitions,
            state_attempts: rec.state_attempts,
            wake_at: rec.wake_at.map(seroni_core::instant_text),
            deadline_at: rec.deadline_at.map(seroni_core::instant_text),
            created_at: seroni_core::instant_text(rec.created_at),
            started_at: rec.started_at.map(seroni_core::instant_text),
            updated_at: seroni_core::instant_text(rec.updated_at),
            finished_at: rec.finished_at.map(seroni_core::instant_text),
            error_code: rec.error_code.clone(),
            error_message: rec.error_message.clone(),
            cancel_requested_at: rec.cancel_requested_at.map(seroni_core::instant_text),
            cancel_reason: rec.cancel_reason.clone(),
            attributes: attrs,
            active_waits: waits,
            topic: None,
        })
    }
}

impl WorkflowsInner {
    /// Writes the `workflow.changed` push of a transition in `tx` (nothing without a handle);
    /// `always` false makes it subject to `progress_interval`.
    async fn push_changed(
        &self,
        tx: &mut Tx,
        cx: &Context,
        change: &Change<'_>,
        now: Timestamp,
        always: bool,
    ) -> Result<(), WorkflowError> {
        let pushes = self
            .pushes
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone();
        write_push(
            pushes.as_ref(),
            self.config.progress_interval,
            tx,
            cx,
            change,
            now,
            always,
        )
        .await
    }

    fn require_target(&self) -> Result<DeliveryTarget, WorkflowError> {
        let guard = self.target.read().unwrap_or_else(PoisonError::into_inner);
        guard.clone().ok_or(WorkflowError::NoDeliveryTarget)
    }

    fn hop_time(&self, now: Timestamp, target_time: Timestamp) -> Timestamp {
        let horizon = now
            .checked_add(self.config.max_sleep_hop)
            .unwrap_or(target_time);
        if target_time > horizon {
            horizon
        } else {
            target_time
        }
    }

    fn wake_job(
        &self,
        workflow: &str,
        run_id: &str,
        seq: i64,
        scheduled_for: Option<Timestamp>,
    ) -> Result<DispatchJob, WorkflowError> {
        let dt = self.require_target()?;
        let code = format!("{}:workflow:{workflow}", dt.application);
        let payload = WorkflowDelivery {
            run: run_id.to_owned(),
            seq,
            deadline: false,
        };
        // Intentionally NO message_group: flowcatalyst-go group_hold blocks a group on any future job.
        let mut b = DispatchJob::builder(&code, &dt.target_url)
            .external_id(run_id)
            .json_payload(&payload)
            .idempotency_key(&format!("{run_id}:w:{seq}"));
        if let Some(at) = scheduled_for {
            b = b.scheduled_for(at);
        }
        if let Some(pool_code) = &self.config.dispatch_pool_code {
            b = b.dispatch_pool_code(pool_code);
        } else if let Some(pool_id) = &self.config.dispatch_pool_id {
            b = b.dispatch_pool_id(pool_id);
        }
        b.build()
            .map_err(|e| WorkflowError::DispatchJob(e.to_string()))
    }

    fn deadline_job(
        &self,
        workflow: &str,
        run_id: &str,
        scheduled_for: Timestamp,
    ) -> Result<DispatchJob, WorkflowError> {
        let dt = self.require_target()?;
        let code = format!("{}:workflow:{workflow}", dt.application);
        let payload = WorkflowDelivery {
            run: run_id.to_owned(),
            seq: 0,
            deadline: true,
        };
        let mut b = DispatchJob::builder(&code, &dt.target_url)
            .external_id(run_id)
            .json_payload(&payload)
            .scheduled_for(scheduled_for)
            .idempotency_key(&format!("{run_id}:dl:{}", scheduled_for.as_second()));
        if let Some(pool_code) = &self.config.dispatch_pool_code {
            b = b.dispatch_pool_code(pool_code);
        } else if let Some(pool_id) = &self.config.dispatch_pool_id {
            b = b.dispatch_pool_id(pool_id);
        }
        b.build()
            .map_err(|e| WorkflowError::DispatchJob(e.to_string()))
    }
}

/// Returns the platform definitions (ended event type + process Mermaid diagrams) for `workflows`.
#[must_use]
pub fn workflow_definitions(application: &str, workflows: &Workflows) -> WorkflowDefinitions {
    let defs = workflows.definitions();
    let processes = defs
        .into_iter()
        .map(|d| WorkflowProcessDef {
            code: process_code(application, &d.name),
            name: d.name,
            description: (!d.description.is_empty()).then_some(d.description),
            body: d.mermaid,
            diagram_type: "mermaid".to_owned(),
            tags: vec!["workflow".to_owned()],
        })
        .collect();
    WorkflowDefinitions {
        event_types: vec![WorkflowEventTypeDef {
            code: ended_event_type(application),
            name: "Workflow run ended".to_owned(),
            description:
                "A durable workflow reached a terminal state (COMPLETED, FAILED, or CANCELLED)."
                    .to_owned(),
        }],
        processes,
    }
}

// ---- Internal SQL & state transition helpers ---------------------------------------------------

enum TurnResult {
    /// The delivery is answered "again in this long".
    Retry(Duration),
    /// The delivery is acknowledged.
    Done,
    /// The run goes on in this delivery, at this `dispatch_seq`.
    Continue { next_seq: i64 },
}

struct RunRow {
    id: String,
    client_id: String,
    workflow: String,
    version: i32,
    state: RunState,
    current_state: String,
    stage: String,
    started_by: Option<String>,
    correlation_id: String,
    dispatch_seq: i64,
    transitions: i32,
    state_attempts: i32,
    wake_at: Option<Timestamp>,
    deadline_at: Option<Timestamp>,
    purge_when_finished: bool,
    created_at: Timestamp,
    started_at: Option<Timestamp>,
    updated_at: Timestamp,
    finished_at: Option<Timestamp>,
    data_json: Option<String>,
    pinned_flags_json: Option<String>,
    error_code: Option<String>,
    error_message: Option<String>,
    cancel_requested_at: Option<Timestamp>,
    cancel_requested_by: Option<String>,
    cancel_reason: Option<String>,
    error_step: Option<String>,
}

#[allow(clippy::too_many_arguments)]
async fn insert_run_in_tx(
    inner: &WorkflowsInner,
    tx: &mut Tx,
    cx: &Context,
    def: &WorkflowDef,
    run_id: &str,
    input_json: &str,
    data_json: &str,
    flags_json: Option<&str>,
    options: &StartOptions,
) -> Result<(), UseCaseError> {
    let now = inner.clock.now();
    let client = cx.client().as_str();

    if let Some(uk) = &options.unique_key {
        let res = sqlx::query(
            "INSERT INTO fw_workflow_unique_keys (client_id, workflow, unique_key, run_id, created_at) \
             VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING",
        )
        .bind(client)
        .bind(&def.name)
        .bind(uk)
        .bind(run_id)
        .bind(PgTimestamptz(now))
        .execute(tx.conn())
        .await
        .map_err(UseCaseError::failure)?;
        if res.rows_affected() == 0 {
            if options.unique_skip_if_active {
                return Ok(());
            }
            return Err(UseCaseError::business_rule(
                ErrorCode::of(CODE_ALREADY_ACTIVE),
                "An active workflow run already exists for this unique key.",
            ));
        }
    }

    if def.max_active > 0 {
        let active: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM fw_workflow_runs WHERE client_id = $1 AND workflow = $2 \
             AND state IN ('QUEUED','RUNNING','SLEEPING','WAITING','RETRYING')",
        )
        .bind(client)
        .bind(&def.name)
        .fetch_one(tx.conn())
        .await
        .map_err(UseCaseError::failure)?;
        if active >= i64::from(def.max_active) {
            return Err(UseCaseError::business_rule(
                ErrorCode::of(CODE_LIMIT),
                "Maximum active workflow runs reached for this workflow.",
            ));
        }
    }

    let deadline = options
        .run_timeout
        .or(def.time_limit)
        .and_then(|d| now.checked_add(d).ok());
    let stage = def
        .states
        .get(&def.initial_state)
        .map(|s| s.options.stage.as_str())
        .unwrap_or("");
    let principal = cx.principal().map(PrincipalId::as_str);

    sqlx::query(
        "INSERT INTO fw_workflow_runs (\
            id, client_id, workflow, version, state, current_state, stage, started_by, \
            correlation_id, dispatch_seq, created_at, updated_at, deadline_at, \
            purge_when_finished, input, data, pinned_flags\
        ) VALUES ($1, $2, $3, $4, 'QUEUED', $5, NULLIF($6, ''), $7, $8, 1, $9, $9, $10, $11, $12::jsonb, $13::jsonb, $14::jsonb)",
    )
    .bind(run_id)
    .bind(client)
    .bind(&def.name)
    .bind(def.version)
    .bind(&def.initial_state)
    .bind(stage)
    .bind(principal)
    .bind(cx.correlation().as_str())
    .bind(PgTimestamptz(now))
    .bind(deadline.map(PgTimestamptz))
    .bind(def.purge_when_finished)
    .bind(input_json)
    .bind(data_json)
    .bind(flags_json)
    .execute(tx.conn())
    .await
    .map_err(UseCaseError::failure)?;

    for tok in &options.claims {
        let res = sqlx::query(
            "INSERT INTO fw_workflow_waits (client_id, token, run_id, waiting, created_at) \
             VALUES ($1, $2, $3, false, $4) ON CONFLICT DO NOTHING",
        )
        .bind(client)
        .bind(tok)
        .bind(run_id)
        .bind(PgTimestamptz(now))
        .execute(tx.conn())
        .await
        .map_err(UseCaseError::failure)?;
        if res.rows_affected() == 0 {
            return Err(UseCaseError::business_rule(
                ErrorCode::of(CODE_TOKEN_IN_USE),
                "Another active workflow already owns this wait token.",
            ));
        }
    }

    for (k, v) in &options.attrs {
        upsert_attribute(tx.conn(), run_id, k, client, v, now)
            .await
            .map_err(UseCaseError::failure)?;
    }

    let mut jobs = Vec::with_capacity(2);
    jobs.push(
        inner
            .wake_job(&def.name, run_id, 1, None)
            .map_err(|e| UseCaseError::failure(StringErr(e.to_string())))?,
    );
    if let Some(dl) = deadline {
        jobs.push(
            inner
                .deadline_job(&def.name, run_id, inner.hop_time(now, dl))
                .map_err(|e| UseCaseError::failure(StringErr(e.to_string())))?,
        );
    }
    inner
        .outbox
        .write_dispatch_jobs(tx, cx, &jobs)
        .await
        .map_err(|e| UseCaseError::failure(StringErr(e.to_string())))?;
    Ok(())
}

async fn deliver_signal_in_tx(
    inner: &WorkflowsInner,
    tx: &mut Tx,
    cx: &Context,
    raw_token: &str,
    payload_json: &str,
    require_active: bool,
) -> Result<(), UseCaseError> {
    let now = inner.clock.now();
    let client = cx.client().as_str();
    let row = sqlx::query(
        "SELECT run_id, waiting FROM fw_workflow_waits WHERE client_id = $1 AND token = $2",
    )
    .bind(client)
    .bind(raw_token)
    .fetch_optional(tx.conn())
    .await
    .map_err(UseCaseError::failure)?;

    let Some(row) = row else {
        if require_active {
            return Err(UseCaseError::not_found(
                ErrorCode::of(CODE_WAIT_NOT_FOUND),
                "No active workflow run is waiting on this token.",
            ));
        }
        return Ok(());
    };
    let run_id: String = row.try_get(0).map_err(UseCaseError::failure)?;
    let waiting: bool = row.try_get(1).map_err(UseCaseError::failure)?;

    sqlx::query(
        "INSERT INTO fw_workflow_resumes (run_id, token, seq, client_id, payload, resumed_by, created_at) \
         VALUES ($1, $2, (SELECT COALESCE(MAX(seq), 0) + 1 FROM fw_workflow_resumes WHERE run_id = $1 AND token = $2), \
         $3, $4::jsonb, $5, $6)",
    )
    .bind(&run_id)
    .bind(raw_token)
    .bind(client)
    .bind(payload_json)
    .bind(cx.principal().map(PrincipalId::as_str))
    .bind(PgTimestamptz(now))
    .execute(tx.conn())
    .await
    .map_err(UseCaseError::failure)?;

    if !waiting {
        return Ok(());
    }
    let Some(rec) = load_run(tx.conn(), &run_id, client)
        .await
        .map_err(UseCaseError::failure)?
    else {
        return Ok(());
    };
    if rec.state.is_terminal() {
        return Ok(());
    }
    let next_seq = rec.dispatch_seq + 1;
    update_dispatch_seq(tx.conn(), &run_id, client, next_seq, now)
        .await
        .map_err(UseCaseError::failure)?;
    let job = inner
        .wake_job(&rec.workflow, &run_id, next_seq, None)
        .map_err(|e| UseCaseError::failure(StringErr(e.to_string())))?;
    inner
        .outbox
        .write_dispatch_jobs(tx, cx, &[job])
        .await
        .map_err(|e| UseCaseError::failure(StringErr(e.to_string())))?;
    Ok(())
}

async fn mark_cancel_in_tx(
    inner: &WorkflowsInner,
    tx: &mut Tx,
    cx: &Context,
    run_id: &str,
    reason: &str,
) -> Result<(), UseCaseError> {
    let now = inner.clock.now();
    let actor = cx.principal().map(PrincipalId::as_str);
    let row = sqlx::query(
        "UPDATE fw_workflow_runs SET \
         cancel_requested_at = COALESCE(cancel_requested_at, $3), \
         cancel_requested_by = COALESCE(cancel_requested_by, $4), \
         cancel_reason = COALESCE(NULLIF($5, ''), cancel_reason), \
         dispatch_seq = dispatch_seq + 1, updated_at = $3 \
         WHERE id = $1 AND client_id = $2 AND state NOT IN ('COMPLETED', 'FAILED', 'CANCELLED') \
         RETURNING workflow, dispatch_seq",
    )
    .bind(run_id)
    .bind(cx.client().as_str())
    .bind(PgTimestamptz(now))
    .bind(actor)
    .bind(reason)
    .fetch_optional(tx.conn())
    .await
    .map_err(UseCaseError::failure)?;
    let Some(row) = row else {
        return Ok(());
    };
    let workflow: String = row.try_get(0).map_err(UseCaseError::failure)?;
    let seq: i32 = row.try_get(1).map_err(UseCaseError::failure)?;
    let job = inner
        .wake_job(&workflow, run_id, i64::from(seq), None)
        .map_err(|e| UseCaseError::failure(StringErr(e.to_string())))?;
    inner
        .outbox
        .write_dispatch_jobs(tx, cx, &[job])
        .await
        .map_err(|e| UseCaseError::failure(StringErr(e.to_string())))?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn handle_wait_in_tx(
    inner: &WorkflowsInner,
    tx: &mut Tx,
    run_cx: &Context,
    rec: &RunRow,
    def: &WorkflowDef,
    sd: &StateDef,
    data_val: Value,
    meta: RunMeta,
    now: Timestamp,
    began: Timestamp,
) -> Result<TurnResult, WorkflowError> {
    let wait_spec = match &sd.wait_builder {
        Some(wb) => match wb(&meta, data_val.clone()) {
            Ok(ws) => ws,
            Err(e) => {
                return handle_failure_in_tx(inner, tx, run_cx, rec, def, sd, &e, now, now).await;
            }
        },
        None => {
            return handle_failure_in_tx(
                inner,
                tx,
                run_cx,
                rec,
                def,
                sd,
                &StateError::fatal(CODE_UNKNOWN_STATE, "missing wait builder"),
                now,
                now,
            )
            .await;
        }
    };

    // A wait's timeout target is known only when its handler has run. One the state did not
    // declare would fail the run only when the timer fires, which can be days later: fail it
    // now, when the wait is entered, before any wait row or timer exists.
    if let Some(target) = &wait_spec.timeout_target
        && !sd.allows_target(target, true, false)
    {
        finish_run_in_tx(
            inner,
            tx,
            run_cx,
            rec,
            Ending::engine_failure(
                rec,
                CODE_UNDECLARED_TRANSITION,
                &format!(
                    "Wait state \"{}\" names the undeclared timeout target \"{target}\".",
                    sd.name
                ),
            ),
            now,
        )
        .await?;
        return Ok(TurnResult::Done);
    }

    for branch in &wait_spec.branches {
        if let Some((payload_val, resumed_by)) =
            claim_buffered_resume(tx.conn(), &rec.id, &rec.client_id, &branch.token, now).await?
        {
            end_wait(tx.conn(), &rec.id, &rec.client_id, &wait_spec, now).await?;
            let started_at = inner.clock.now();
            let res = (branch.handler)(
                data_val,
                meta,
                run_cx.clone(),
                tx,
                branch.token.clone(),
                resumed_by.clone().unwrap_or_default(),
                payload_val,
            )
            .await;
            let finished_at = inner.clock.now();
            return match res {
                Ok(tr) => {
                    apply_transition_in_tx(
                        inner,
                        tx,
                        run_cx,
                        rec,
                        def,
                        sd,
                        tr,
                        Applied::new(started_at, finished_at, began)
                            .signal(&branch.token, resumed_by.as_deref()),
                    )
                    .await
                }
                Err(e) => {
                    handle_failure_in_tx(
                        inner,
                        tx,
                        run_cx,
                        rec,
                        def,
                        sd,
                        &e,
                        started_at,
                        finished_at,
                    )
                    .await
                }
            };
        }
    }

    if rec.state == RunState::Waiting
        && let Some(wake_at) = rec.wake_at
        && now >= wake_at
        && let Some(target_state) = &wait_spec.timeout_target
    {
        end_wait(tx.conn(), &rec.id, &rec.client_id, &wait_spec, now).await?;
        let updated = if let Some(upd) = &wait_spec.timeout_updater {
            upd(data_val).map_err(|e| WorkflowError::Payload(e.to_string()))?
        } else {
            data_val
        };
        let tr = ErasedTransition {
            kind: ErasedTransitionKind::Goto {
                next: target_state.clone(),
                data: updated,
            },
            attrs: BTreeMap::new(),
            events: Vec::new(),
        };
        return apply_transition_in_tx(
            inner,
            tx,
            run_cx,
            rec,
            def,
            sd,
            tr,
            Applied::new(now, now, began).timeout(),
        )
        .await;
    }

    if rec.state == RunState::Waiting
        && let Some(wake_at) = rec.wake_at
        && now < wake_at
    {
        let next_seq = rec.dispatch_seq + 1;
        update_dispatch_seq(tx.conn(), &rec.id, &rec.client_id, next_seq, now).await?;
        let job = inner.wake_job(
            &rec.workflow,
            &rec.id,
            next_seq,
            Some(inner.hop_time(now, wake_at)),
        )?;
        inner
            .outbox
            .write_dispatch_jobs(tx, run_cx, &[job])
            .await
            .map_err(|e| WorkflowError::DispatchJob(e.to_string()))?;
        return Ok(TurnResult::Done);
    }

    let timeout_at = if wait_spec.timeout_target.is_some() {
        wait_spec.timeout_at.or_else(|| {
            wait_spec
                .timeout_after
                .and_then(|d| now.checked_add(d).ok())
        })
    } else {
        None
    };
    for branch in &wait_spec.branches {
        sqlx::query(
            "INSERT INTO fw_workflow_waits (\
                client_id, token, run_id, state_name, waiting, timeout_at, assignee_role, \
                assignee_principal, label, created_at\
            ) VALUES ($1, $2, $3, $4, true, $5, $6, $7, $8, $9) \
            ON CONFLICT (client_id, token) DO UPDATE SET \
                state_name = EXCLUDED.state_name, waiting = true, timeout_at = EXCLUDED.timeout_at, \
                assignee_role = EXCLUDED.assignee_role, assignee_principal = EXCLUDED.assignee_principal, \
                label = EXCLUDED.label WHERE fw_workflow_waits.run_id = EXCLUDED.run_id",
        )
        .bind(&rec.client_id)
        .bind(&branch.token)
        .bind(&rec.id)
        .bind(&sd.name)
        .bind(timeout_at.map(PgTimestamptz))
        .bind(branch.meta.assignee_role.as_deref())
        .bind(branch.meta.assignee_principal.as_deref())
        .bind(branch.meta.label.as_deref())
        .bind(PgTimestamptz(now))
        .execute(tx.conn())
        .await?;
    }
    let next_seq = rec.dispatch_seq + i64::from(timeout_at.is_some());
    let next_seq_i32 = i32::try_from(next_seq).unwrap_or(i32::MAX);
    // Entering the wait is a transition of the run, recorded as one.
    let next_trans = rec.transitions + 1;
    insert_transition(
        tx.conn(),
        &rec.id,
        i64::from(next_trans),
        &rec.client_id,
        &sd.name,
        sd.kind.as_str(),
        "WAIT",
        None,
        wait_spec.branches.first().map(|b| b.token.as_str()),
        1,
        None,
        None,
        None,
        now,
        now,
    )
    .await?;
    sqlx::query(
        "UPDATE fw_workflow_runs SET state = 'WAITING', wake_at = $1, dispatch_seq = $2, \
         transitions = $6, started_at = COALESCE(started_at, $3), updated_at = $3 \
         WHERE id = $4 AND client_id = $5",
    )
    .bind(timeout_at.map(PgTimestamptz))
    .bind(next_seq_i32)
    .bind(PgTimestamptz(now))
    .bind(&rec.id)
    .bind(&rec.client_id)
    .bind(next_trans)
    .execute(tx.conn())
    .await?;

    if let Some(at) = timeout_at {
        let job = inner.wake_job(
            &rec.workflow,
            &rec.id,
            next_seq,
            Some(inner.hop_time(now, at)),
        )?;
        inner
            .outbox
            .write_dispatch_jobs(tx, run_cx, &[job])
            .await
            .map_err(|e| WorkflowError::DispatchJob(e.to_string()))?;
    }
    inner
        .push_changed(
            tx,
            run_cx,
            &Change {
                run_id: &rec.id,
                client_id: &rec.client_id,
                workflow: &rec.workflow,
                state: RunState::Waiting,
                current_state: &rec.current_state,
                stage: &rec.stage,
                transitions: next_trans,
            },
            now,
            true,
        )
        .await?;
    Ok(TurnResult::Done)
}

#[allow(clippy::too_many_arguments)]
async fn apply_transition_in_tx(
    inner: &WorkflowsInner,
    tx: &mut Tx,
    run_cx: &Context,
    rec: &RunRow,
    def: &WorkflowDef,
    sd: &StateDef,
    tr: ErasedTransition,
    applied: Applied<'_>,
) -> Result<TurnResult, WorkflowError> {
    let Applied {
        started_at,
        finished_at,
        began,
        timed_out,
        signal_token,
        resumed_by,
    } = applied;
    for (k, v) in &tr.attrs {
        upsert_attribute(tx.conn(), &rec.id, k, &rec.client_id, v, finished_at).await?;
    }
    if !tr.events.is_empty() {
        let refs: Vec<&dyn ErasedEvent> = tr.events.iter().map(AsRef::as_ref).collect();
        inner
            .outbox
            .write_events(tx, run_cx, &refs)
            .await
            .map_err(|e| WorkflowError::DispatchJob(e.to_string()))?;
    }

    match tr.kind {
        ErasedTransitionKind::Goto { next, data } => {
            if !sd.allows_target(&next, timed_out, false) {
                finish_run_in_tx(
                    inner,
                    tx,
                    run_cx,
                    rec,
                    Ending::engine_failure(
                        rec,
                        CODE_UNDECLARED_TRANSITION,
                        &format!("Undeclared transition to \"{next}\"."),
                    ),
                    finished_at,
                )
                .await?;
                return Ok(TurnResult::Done);
            }
            let next_data =
                serde_json::to_string(&data).map_err(|e| WorkflowError::Payload(e.to_string()))?;
            // Within its budget a delivery goes on to the next state itself; past it, the next
            // state is handed to a new delivery (a new `dispatch_seq` and wake job).
            let hand_over = inner.config.delivery_budget <= SignedDuration::ZERO
                || finished_at.duration_since(began) >= inner.config.delivery_budget;
            let next_seq = if hand_over {
                rec.dispatch_seq + 1
            } else {
                rec.dispatch_seq
            };
            let next_trans = rec.transitions + 1;
            let next_stage = def
                .states
                .get(&next)
                .filter(|s| !s.options.stage.is_empty())
                .map_or(rec.stage.as_str(), |s| s.options.stage.as_str());
            let outcome = if timed_out {
                "TIMED_OUT"
            } else if signal_token.is_some() {
                "RESUMED"
            } else {
                "GOTO"
            };
            insert_transition(
                tx.conn(),
                &rec.id,
                i64::from(next_trans),
                &rec.client_id,
                &sd.name,
                sd.kind.as_str(),
                outcome,
                Some(&next),
                signal_token,
                rec.state_attempts + 1,
                None,
                None,
                resumed_by,
                started_at,
                finished_at,
            )
            .await?;
            update_run_transition(
                tx.conn(),
                &rec.id,
                &rec.client_id,
                RunState::Running,
                &next,
                next_stage,
                &next_data,
                next_seq,
                next_trans,
                0,
                None,
                finished_at,
            )
            .await?;
            if hand_over {
                let job = inner.wake_job(&rec.workflow, &rec.id, next_seq, None)?;
                inner
                    .outbox
                    .write_dispatch_jobs(tx, run_cx, &[job])
                    .await
                    .map_err(|e| WorkflowError::DispatchJob(e.to_string()))?;
            }
            inner
                .push_changed(
                    tx,
                    run_cx,
                    &Change {
                        run_id: &rec.id,
                        client_id: &rec.client_id,
                        workflow: &rec.workflow,
                        state: RunState::Running,
                        current_state: &next,
                        stage: next_stage,
                        transitions: next_trans,
                    },
                    finished_at,
                    false,
                )
                .await?;
            if hand_over {
                Ok(TurnResult::Done)
            } else {
                Ok(TurnResult::Continue { next_seq })
            }
        }
        ErasedTransitionKind::Sleep { delay, next, data } => {
            let wake_at = finished_at.checked_add(delay).unwrap_or(finished_at);
            apply_sleep_in_tx(
                inner, tx, run_cx, rec, def, sd, &next, &data, wake_at, applied,
            )
            .await
        }
        ErasedTransitionKind::SleepUntil {
            wake_at,
            next,
            data,
        } => {
            apply_sleep_in_tx(
                inner, tx, run_cx, rec, def, sd, &next, &data, wake_at, applied,
            )
            .await
        }
        ErasedTransitionKind::Complete { output, data } => {
            if !sd.options.terminal {
                finish_run_in_tx(
                    inner,
                    tx,
                    run_cx,
                    rec,
                    Ending::engine_failure(
                        rec,
                        CODE_INVALID_TRANSITION,
                        &format!(
                            "State \"{}\" completed without declaring terminal().",
                            sd.name
                        ),
                    ),
                    finished_at,
                )
                .await?;
                return Ok(TurnResult::Done);
            }
            let out_json = serde_json::to_string(&output)
                .map_err(|e| WorkflowError::Payload(e.to_string()))?;
            let final_data = match data {
                Some(d) => Some(
                    serde_json::to_string(&d).map_err(|e| WorkflowError::Payload(e.to_string()))?,
                ),
                None => rec.data_json.clone(),
            };
            let next_trans = rec.transitions + 1;
            insert_transition(
                tx.conn(),
                &rec.id,
                i64::from(next_trans),
                &rec.client_id,
                &sd.name,
                sd.kind.as_str(),
                "COMPLETED",
                None,
                signal_token,
                rec.state_attempts + 1,
                None,
                None,
                resumed_by,
                started_at,
                finished_at,
            )
            .await?;
            finish_run_in_tx(
                inner,
                tx,
                run_cx,
                rec,
                Ending {
                    state: RunState::Completed,
                    transitions: next_trans,
                    state_attempts: rec.state_attempts,
                    output: Some(&out_json),
                    data: final_data.as_deref(),
                    error_code: None,
                    error_message: None,
                    error_step: None,
                },
                finished_at,
            )
            .await?;
            Ok(TurnResult::Done)
        }
        ErasedTransitionKind::Fail {
            code,
            message,
            data,
        } => {
            let final_data = match data {
                Some(d) => Some(
                    serde_json::to_string(&d).map_err(|e| WorkflowError::Payload(e.to_string()))?,
                ),
                None => rec.data_json.clone(),
            };
            let next_trans = rec.transitions + 1;
            insert_transition(
                tx.conn(),
                &rec.id,
                i64::from(next_trans),
                &rec.client_id,
                &sd.name,
                sd.kind.as_str(),
                "FAILED",
                None,
                signal_token,
                rec.state_attempts + 1,
                Some(&code),
                Some(&message),
                resumed_by,
                started_at,
                finished_at,
            )
            .await?;
            finish_run_in_tx(
                inner,
                tx,
                run_cx,
                rec,
                Ending {
                    state: RunState::Failed,
                    transitions: next_trans,
                    state_attempts: rec.state_attempts,
                    output: None,
                    data: final_data.as_deref(),
                    error_code: Some(&code),
                    error_message: Some(&message),
                    error_step: Some(&rec.current_state),
                },
                finished_at,
            )
            .await?;
            Ok(TurnResult::Done)
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn apply_sleep_in_tx(
    inner: &WorkflowsInner,
    tx: &mut Tx,
    run_cx: &Context,
    rec: &RunRow,
    def: &WorkflowDef,
    sd: &StateDef,
    next: &str,
    data: &Value,
    wake_at: Timestamp,
    applied: Applied<'_>,
) -> Result<TurnResult, WorkflowError> {
    let Applied {
        started_at,
        finished_at,
        signal_token,
        resumed_by,
        ..
    } = applied;
    if !sd.allows_target(next, false, false) {
        finish_run_in_tx(
            inner,
            tx,
            run_cx,
            rec,
            Ending::engine_failure(
                rec,
                CODE_UNDECLARED_TRANSITION,
                &format!("Undeclared sleep target \"{next}\"."),
            ),
            finished_at,
        )
        .await?;
        return Ok(TurnResult::Done);
    }
    let next_data =
        serde_json::to_string(data).map_err(|e| WorkflowError::Payload(e.to_string()))?;
    let next_seq = rec.dispatch_seq + 1;
    let next_trans = rec.transitions + 1;
    let next_stage = def
        .states
        .get(next)
        .filter(|s| !s.options.stage.is_empty())
        .map_or(rec.stage.as_str(), |s| s.options.stage.as_str());
    insert_transition(
        tx.conn(),
        &rec.id,
        i64::from(next_trans),
        &rec.client_id,
        &sd.name,
        sd.kind.as_str(),
        "SLEEP",
        Some(next),
        signal_token,
        rec.state_attempts + 1,
        None,
        None,
        resumed_by,
        started_at,
        finished_at,
    )
    .await?;
    update_run_transition(
        tx.conn(),
        &rec.id,
        &rec.client_id,
        RunState::Sleeping,
        next,
        next_stage,
        &next_data,
        next_seq,
        next_trans,
        0,
        Some(wake_at),
        finished_at,
    )
    .await?;
    let job = inner.wake_job(
        &rec.workflow,
        &rec.id,
        next_seq,
        Some(inner.hop_time(finished_at, wake_at)),
    )?;
    inner
        .outbox
        .write_dispatch_jobs(tx, run_cx, &[job])
        .await
        .map_err(|e| WorkflowError::DispatchJob(e.to_string()))?;
    inner
        .push_changed(
            tx,
            run_cx,
            &Change {
                run_id: &rec.id,
                client_id: &rec.client_id,
                workflow: &rec.workflow,
                state: RunState::Sleeping,
                current_state: next,
                stage: next_stage,
                transitions: next_trans,
            },
            finished_at,
            true,
        )
        .await?;
    Ok(TurnResult::Done)
}

#[allow(clippy::too_many_arguments)]
async fn handle_failure_in_tx(
    inner: &WorkflowsInner,
    tx: &mut Tx,
    run_cx: &Context,
    rec: &RunRow,
    def: &WorkflowDef,
    sd: &StateDef,
    err: &StateError,
    started_at: Timestamp,
    finished_at: Timestamp,
) -> Result<TurnResult, WorkflowError> {
    // The text of an error is the state's own and may carry customer data: the record keeps
    // only the code and fixed texts.
    let (is_fatal, retry_after, err_code) = match err {
        StateError::Fatal { code, .. } => (true, None, code.as_str()),
        StateError::RetryAfter { delay, .. } => (false, Some(*delay), CODE_STEP_FAILED),
        StateError::Transient(_) => (false, None, CODE_STEP_FAILED),
    };
    let attempts = rec.state_attempts + 1;
    let max_attempts = i32::try_from(sd.options.max_attempts).unwrap_or(1);

    if !is_fatal && attempts < max_attempts {
        let delay = retry_after.unwrap_or_else(|| sd.options.backoff_for(attempts));
        let wake_at = finished_at.checked_add(delay).unwrap_or(finished_at);
        let next_seq = rec.dispatch_seq + 1;
        let next_trans = rec.transitions + 1;
        insert_transition(
            tx.conn(),
            &rec.id,
            i64::from(next_trans),
            &rec.client_id,
            &sd.name,
            sd.kind.as_str(),
            "RETRY",
            None,
            None,
            attempts,
            Some(err_code),
            None,
            None,
            started_at,
            finished_at,
        )
        .await?;
        let next_seq_i32 = i32::try_from(next_seq).unwrap_or(i32::MAX);
        sqlx::query(
            "UPDATE fw_workflow_runs SET state = 'RETRYING', state_attempts = $1, transitions = $2, \
             wake_at = $3, dispatch_seq = $4, updated_at = $5 WHERE id = $6 AND client_id = $7",
        )
        .bind(attempts)
        .bind(next_trans)
        .bind(PgTimestamptz(wake_at))
        .bind(next_seq_i32)
        .bind(PgTimestamptz(finished_at))
        .bind(&rec.id)
        .bind(&rec.client_id)
        .execute(tx.conn())
        .await?;
        let job = inner.wake_job(
            &rec.workflow,
            &rec.id,
            next_seq,
            Some(inner.hop_time(finished_at, wake_at)),
        )?;
        inner
            .outbox
            .write_dispatch_jobs(tx, run_cx, &[job])
            .await
            .map_err(|e| WorkflowError::DispatchJob(e.to_string()))?;
        inner
            .push_changed(
                tx,
                run_cx,
                &Change {
                    run_id: &rec.id,
                    client_id: &rec.client_id,
                    workflow: &rec.workflow,
                    state: RunState::Retrying,
                    current_state: &rec.current_state,
                    stage: &rec.stage,
                    transitions: next_trans,
                },
                finished_at,
                true,
            )
            .await?;
        return Ok(TurnResult::Done);
    }

    if let Some(error_target) = &sd.options.error_target {
        let next_seq = rec.dispatch_seq + 1;
        let next_trans = rec.transitions + 1;
        let next_stage = def
            .states
            .get(error_target)
            .filter(|s| !s.options.stage.is_empty())
            .map_or(rec.stage.as_str(), |s| s.options.stage.as_str());
        insert_transition(
            tx.conn(),
            &rec.id,
            i64::from(next_trans),
            &rec.client_id,
            &sd.name,
            sd.kind.as_str(),
            "FAILED",
            Some(error_target),
            None,
            attempts,
            Some(err_code),
            Some(MESSAGE_COMPENSATION),
            None,
            started_at,
            finished_at,
        )
        .await?;
        let next_seq_i32 = i32::try_from(next_seq).unwrap_or(i32::MAX);
        sqlx::query(
            "UPDATE fw_workflow_runs SET state = 'RUNNING', current_state = $1, stage = NULLIF($2, ''), \
             state_attempts = 0, transitions = $3, wake_at = NULL, dispatch_seq = $4, \
             error_code = $5, error_message = $6, error_step = $10, updated_at = $7 \
             WHERE id = $8 AND client_id = $9",
        )
        .bind(error_target)
        .bind(next_stage)
        .bind(next_trans)
        .bind(next_seq_i32)
        .bind(err_code)
        .bind(MESSAGE_PERMANENT)
        .bind(PgTimestamptz(finished_at))
        .bind(&rec.id)
        .bind(&rec.client_id)
        .bind(&sd.name)
        .execute(tx.conn())
        .await?;
        let job = inner.wake_job(&rec.workflow, &rec.id, next_seq, None)?;
        inner
            .outbox
            .write_dispatch_jobs(tx, run_cx, &[job])
            .await
            .map_err(|e| WorkflowError::DispatchJob(e.to_string()))?;
        inner
            .push_changed(
                tx,
                run_cx,
                &Change {
                    run_id: &rec.id,
                    client_id: &rec.client_id,
                    workflow: &rec.workflow,
                    state: RunState::Running,
                    current_state: error_target,
                    stage: next_stage,
                    transitions: next_trans,
                },
                finished_at,
                true,
            )
            .await?;
        return Ok(TurnResult::Done);
    }

    let message = if is_fatal {
        MESSAGE_PERMANENT
    } else {
        MESSAGE_EXHAUSTED
    };
    let next_trans = rec.transitions + 1;
    insert_transition(
        tx.conn(),
        &rec.id,
        i64::from(next_trans),
        &rec.client_id,
        &sd.name,
        sd.kind.as_str(),
        "FAILED",
        None,
        None,
        attempts,
        Some(err_code),
        Some(message),
        None,
        started_at,
        finished_at,
    )
    .await?;
    finish_run_in_tx(
        inner,
        tx,
        run_cx,
        rec,
        Ending {
            state: RunState::Failed,
            transitions: next_trans,
            state_attempts: attempts,
            output: None,
            data: rec.data_json.as_deref(),
            error_code: Some(err_code),
            error_message: Some(message),
            error_step: Some(&sd.name),
        },
        finished_at,
    )
    .await?;
    Ok(TurnResult::Done)
}

/// Timing and cause of one executed state, handed to the code that records its outcome.
#[derive(Clone, Copy)]
struct Applied<'a> {
    started_at: Timestamp,
    finished_at: Timestamp,
    /// When the delivery began: the budget of a delivery runs from here.
    began: Timestamp,
    /// The move is the timeout of a wait (its ledger outcome is `TIMED_OUT`).
    timed_out: bool,
    /// The signal that woke a wait, and who sent it.
    signal_token: Option<&'a str>,
    resumed_by: Option<&'a str>,
}

impl<'a> Applied<'a> {
    const fn new(started_at: Timestamp, finished_at: Timestamp, began: Timestamp) -> Self {
        Self {
            started_at,
            finished_at,
            began,
            timed_out: false,
            signal_token: None,
            resumed_by: None,
        }
    }

    const fn timeout(mut self) -> Self {
        self.timed_out = true;
        self
    }

    const fn signal(mut self, token: &'a str, resumed_by: Option<&'a str>) -> Self {
        self.signal_token = Some(token);
        self.resumed_by = resumed_by;
        self
    }
}

/// How a run ends: what its row is left with.
struct Ending<'a> {
    state: RunState,
    /// The count of ledger rows after the ending.
    transitions: i32,
    state_attempts: i32,
    output: Option<&'a str>,
    data: Option<&'a str>,
    error_code: Option<&'a str>,
    error_message: Option<&'a str>,
    /// The state whose own execution failed, if one did.
    error_step: Option<&'a str>,
}

impl<'a> Ending<'a> {
    /// The engine fails the run: no ledger row, the current state is the failing step.
    fn engine_failure(rec: &'a RunRow, code: &'a str, message: &'a str) -> Self {
        Self {
            state: RunState::Failed,
            transitions: rec.transitions,
            state_attempts: rec.state_attempts,
            output: None,
            data: rec.data_json.as_deref(),
            error_code: Some(code),
            error_message: Some(message),
            error_step: Some(&rec.current_state),
        }
    }
}

/// The endings the engine decides itself and records with a `SYSTEM` ledger row.
#[derive(Clone, Copy)]
enum SystemEnding {
    Cancelled,
    Deadline,
    MaxTransitions,
}

const MESSAGE_DEADLINE: &str = "Workflow exceeded its overall deadline.";
const MESSAGE_MAX_TRANSITIONS: &str = "Workflow exceeded its maximum number of transitions.";
const MESSAGE_EXHAUSTED: &str = "State failed after exhausting retries.";
const MESSAGE_PERMANENT: &str = "State failed permanently.";
const MESSAGE_COMPENSATION: &str = "State failed permanently; entering compensation state.";

/// Ends `rec` for a reason of the engine: a counted `SYSTEM` ledger row (seq = count + 1, the
/// run's current state, outcome `CANCELLED` or `FAILED`, no error step) and the ending, in `tx`.
/// A cancel's reason stays in `cancel_reason`; the row and the run carry no message for it.
async fn end_with_system_row(
    inner: &WorkflowsInner,
    tx: &mut Tx,
    run_cx: &Context,
    rec: &RunRow,
    why: SystemEnding,
    now: Timestamp,
) -> Result<(), WorkflowError> {
    let (outcome, state, code, message, actor) = match why {
        SystemEnding::Cancelled => (
            "CANCELLED",
            RunState::Cancelled,
            None,
            None,
            rec.cancel_requested_by.as_deref(),
        ),
        SystemEnding::Deadline => (
            "FAILED",
            RunState::Failed,
            Some(CODE_TIMED_OUT),
            Some(MESSAGE_DEADLINE),
            None,
        ),
        SystemEnding::MaxTransitions => (
            "FAILED",
            RunState::Failed,
            Some(CODE_MAX_TRANSITIONS),
            Some(MESSAGE_MAX_TRANSITIONS),
            None,
        ),
    };
    let next_trans = rec.transitions + 1;
    insert_transition(
        tx.conn(),
        &rec.id,
        i64::from(next_trans),
        &rec.client_id,
        &rec.current_state,
        "SYSTEM",
        outcome,
        None,
        None,
        1,
        code,
        message,
        actor,
        now,
        now,
    )
    .await?;
    finish_run_in_tx(
        inner,
        tx,
        run_cx,
        rec,
        Ending {
            state,
            transitions: next_trans,
            state_attempts: rec.state_attempts,
            output: None,
            data: rec.data_json.as_deref(),
            error_code: code,
            error_message: message,
            error_step: None,
        },
        now,
    )
    .await
}

async fn finish_run_in_tx(
    inner: &WorkflowsInner,
    tx: &mut Tx,
    run_cx: &Context,
    rec: &RunRow,
    ending: Ending<'_>,
    now: Timestamp,
) -> Result<(), WorkflowError> {
    let terminal_state = ending.state;
    let transitions = ending.transitions;
    let error_code = ending.error_code;
    sqlx::query("DELETE FROM fw_workflow_waits WHERE run_id = $1 AND client_id = $2")
        .bind(&rec.id)
        .bind(&rec.client_id)
        .execute(tx.conn())
        .await?;
    sqlx::query("DELETE FROM fw_workflow_unique_keys WHERE run_id = $1 AND client_id = $2")
        .bind(&rec.id)
        .bind(&rec.client_id)
        .execute(tx.conn())
        .await?;
    let purge = rec.purge_when_finished && terminal_state == RunState::Completed;
    sqlx::query(
        "UPDATE fw_workflow_runs SET state = $1, output = $2::jsonb, data = $3::jsonb, \
         input = CASE WHEN $4 THEN NULL ELSE input END, \
         pinned_flags = CASE WHEN $4 THEN NULL ELSE pinned_flags END, \
         wake_at = NULL, error_code = $5, error_message = $6, error_step = $11, \
         state_attempts = $12, \
         started_at = COALESCE(started_at, $7), finished_at = $7, updated_at = $7, \
         transitions = $10 WHERE id = $8 AND client_id = $9",
    )
    .bind(terminal_state.as_str())
    .bind(if purge { None } else { ending.output })
    .bind(if purge { None } else { ending.data })
    .bind(purge)
    .bind(error_code)
    .bind(ending.error_message)
    .bind(PgTimestamptz(now))
    .bind(&rec.id)
    .bind(&rec.client_id)
    .bind(transitions)
    .bind(ending.error_step)
    .bind(ending.state_attempts)
    .execute(tx.conn())
    .await?;

    if let Ok(dt) = inner.require_target() {
        emit_ended_event(
            tx,
            &inner.ids,
            &dt.application,
            run_cx,
            rec,
            terminal_state,
            error_code,
            now,
        )
        .await?;
    }
    inner
        .push_changed(
            tx,
            run_cx,
            &Change {
                run_id: &rec.id,
                client_id: &rec.client_id,
                workflow: &rec.workflow,
                state: terminal_state,
                current_state: &rec.current_state,
                stage: &rec.stage,
                transitions,
            },
            now,
            true,
        )
        .await?;
    Ok(())
}

#[derive(Serialize)]
struct EndedContextEntry<'a> {
    key: &'a str,
    value: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EndedEventOutboxPayload<'a> {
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
    context_data: Vec<EndedContextEntry<'a>>,
}

#[allow(clippy::too_many_arguments)]
async fn emit_ended_event(
    tx: &mut Tx,
    ids: &Ids,
    application: &str,
    run_cx: &Context,
    rec: &RunRow,
    terminal_state: RunState,
    error_code: Option<&str>,
    now: Timestamp,
) -> Result<(), WorkflowError> {
    let event_type = format!("{application}:workflow:run:ended");
    let source = format!("{application}:workflow");
    let subject = format!("workflow.run.{}", rec.id);
    let message_group = format!("workflow:run:{}", rec.id);
    let event_id = ids.generate();

    let data = serde_json::to_string(&WorkflowEnded {
        id: rec.id.clone(),
        workflow: rec.workflow.clone(),
        version: rec.version,
        state: terminal_state.as_str().to_owned(),
        current_state: rec.current_state.clone(),
        error_code: error_code.map(str::to_owned),
        started_by: rec.started_by.clone(),
        created_at: seroni_core::instant_text(rec.created_at),
        started_at: rec.started_at.map(seroni_core::instant_text),
        finished_at: seroni_core::instant_text(now),
    })
    .map_err(|e| WorkflowError::Payload(format!("encode WorkflowEnded: {e}")))?;

    let mut context_data = Vec::new();
    if let Some(p) = run_cx.principal() {
        context_data.push(EndedContextEntry {
            key: "principalId",
            value: p.as_str(),
        });
    }
    if let Some(e) = run_cx.execution() {
        context_data.push(EndedContextEntry {
            key: "executionId",
            value: e.as_str(),
        });
    }

    let client = run_cx.client().as_str();
    let client_code = (client != PLATFORM_CLIENT).then_some(client);

    let payload = serde_json::to_string(&EndedEventOutboxPayload {
        spec_version: "1.0",
        event_type: &event_type,
        source: &source,
        subject: &subject,
        data,
        correlation_id: run_cx.correlation().as_str(),
        causation_id: run_cx.causation().map(seroni_core::CausationId::as_str),
        deduplication_id: &event_id,
        message_group: &message_group,
        client_code,
        context_data,
    })
    .map_err(|e| WorkflowError::Payload(format!("encode WorkflowEnded outbox payload: {e}")))?;

    let size = i32::try_from(payload.len())
        .map_err(|e| WorkflowError::Payload(format!("WorkflowEnded size overflow: {e}")))?;
    let headers: Option<Value> =
        seroni_trace::current().map(|sc| seroni_trace::outbox_headers(&sc));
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
        .await?;
    Ok(())
}

async fn load_run_for_update(
    conn: &mut sqlx::PgConnection,
    run_id: &str,
    client_id: &str,
) -> Result<Option<RunRow>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT id, client_id, workflow, version, state, current_state, COALESCE(stage,''), \
         started_by, correlation_id, dispatch_seq, transitions, state_attempts, wake_at, \
         deadline_at, purge_when_finished, created_at, started_at, updated_at, finished_at, \
         data::text, pinned_flags::text, error_code, error_message, \
         cancel_requested_at, cancel_requested_by, cancel_reason, error_step \
         FROM fw_workflow_runs WHERE id = $1 AND client_id = $2 FOR UPDATE",
    )
    .bind(run_id)
    .bind(client_id)
    .fetch_optional(conn)
    .await?;
    row.map(scan_run_row).transpose()
}

async fn load_run(
    conn: &mut sqlx::PgConnection,
    run_id: &str,
    client_id: &str,
) -> Result<Option<RunRow>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT id, client_id, workflow, version, state, current_state, COALESCE(stage,''), \
         started_by, correlation_id, dispatch_seq, transitions, state_attempts, wake_at, \
         deadline_at, purge_when_finished, created_at, started_at, updated_at, finished_at, \
         data::text, pinned_flags::text, error_code, error_message, \
         cancel_requested_at, cancel_requested_by, cancel_reason, error_step \
         FROM fw_workflow_runs WHERE id = $1 AND client_id = $2",
    )
    .bind(run_id)
    .bind(client_id)
    .fetch_optional(conn)
    .await?;
    row.map(scan_run_row).transpose()
}

async fn load_run_any_client(
    conn: &mut sqlx::PgConnection,
    run_id: &str,
) -> Result<Option<RunRow>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT id, client_id, workflow, version, state, current_state, COALESCE(stage,''), \
         started_by, correlation_id, dispatch_seq, transitions, state_attempts, wake_at, \
         deadline_at, purge_when_finished, created_at, started_at, updated_at, finished_at, \
         data::text, pinned_flags::text, error_code, error_message, \
         cancel_requested_at, cancel_requested_by, cancel_reason, error_step \
         FROM fw_workflow_runs WHERE id = $1",
    )
    .bind(run_id)
    .fetch_optional(conn)
    .await?;
    row.map(scan_run_row).transpose()
}

fn scan_run_row(row: PgRow) -> Result<RunRow, sqlx::Error> {
    let state_str: String = row.try_get(4)?;
    let state = RunState::parse_str(&state_str).unwrap_or(RunState::Failed);
    let wake_at: Option<PgTimestamptz> = row.try_get(12)?;
    let deadline_at: Option<PgTimestamptz> = row.try_get(13)?;
    let created_at: PgTimestamptz = row.try_get(15)?;
    let started_at: Option<PgTimestamptz> = row.try_get(16)?;
    let updated_at: PgTimestamptz = row.try_get(17)?;
    let finished_at: Option<PgTimestamptz> = row.try_get(18)?;
    let cancel_requested_at: Option<PgTimestamptz> = row.try_get(23)?;
    Ok(RunRow {
        id: row.try_get(0)?,
        client_id: row.try_get(1)?,
        workflow: row.try_get(2)?,
        version: row.try_get(3)?,
        state,
        current_state: row.try_get(5)?,
        stage: row.try_get(6)?,
        started_by: row.try_get(7)?,
        correlation_id: row.try_get(8)?,
        dispatch_seq: i64::from(row.try_get::<i32, _>(9)?),
        transitions: row.try_get(10)?,
        state_attempts: row.try_get(11)?,
        wake_at: wake_at.map(|t| t.0),
        deadline_at: deadline_at.map(|t| t.0),
        purge_when_finished: row.try_get(14)?,
        created_at: created_at.0,
        started_at: started_at.map(|t| t.0),
        updated_at: updated_at.0,
        finished_at: finished_at.map(|t| t.0),
        data_json: row.try_get(19)?,
        pinned_flags_json: row.try_get(20)?,
        error_code: row.try_get(21)?,
        error_message: row.try_get(22)?,
        cancel_requested_at: cancel_requested_at.map(|t| t.0),
        cancel_requested_by: row.try_get(24)?,
        cancel_reason: row.try_get(25)?,
        error_step: row.try_get(26)?,
    })
}

async fn load_attributes(
    conn: &mut sqlx::PgConnection,
    run_id: &str,
    client_id: &str,
) -> Result<BTreeMap<String, String>, sqlx::Error> {
    let rows = sqlx::query(
        "SELECT name, value FROM fw_workflow_attributes WHERE run_id = $1 AND client_id = $2 ORDER BY name ASC",
    )
    .bind(run_id)
    .bind(client_id)
    .fetch_all(conn)
    .await?;
    let mut out = BTreeMap::new();
    for r in rows {
        out.insert(r.try_get(0)?, r.try_get(1)?);
    }
    Ok(out)
}

async fn load_waits(
    conn: &mut sqlx::PgConnection,
    run_id: &str,
    client_id: &str,
) -> Result<Vec<WaitView>, sqlx::Error> {
    let rows = sqlx::query(
        "SELECT token, state_name, waiting, timeout_at, assignee_role, assignee_principal, label, created_at \
         FROM fw_workflow_waits WHERE run_id = $1 AND client_id = $2 ORDER BY created_at ASC",
    )
    .bind(run_id)
    .bind(client_id)
    .fetch_all(conn)
    .await?;
    let mut out = Vec::with_capacity(rows.len());
    for r in rows {
        let timeout_at: Option<PgTimestamptz> = r.try_get(3)?;
        let created_at: PgTimestamptz = r.try_get(7)?;
        out.push(WaitView {
            token: r.try_get(0)?,
            state_name: r.try_get(1)?,
            waiting: r.try_get(2)?,
            timeout_at: timeout_at.map(|t| seroni_core::instant_text(t.0)),
            assignee_role: r.try_get(4)?,
            assignee_principal: r.try_get(5)?,
            label: r.try_get(6)?,
            created_at: seroni_core::instant_text(created_at.0),
        });
    }
    Ok(out)
}

async fn load_transitions(
    conn: &mut sqlx::PgConnection,
    run_id: &str,
    client_id: &str,
) -> Result<Vec<TransitionView>, sqlx::Error> {
    let rows = sqlx::query(
        "SELECT seq, state_name, state_kind, outcome, next_state, signal_token, attempts, \
         error_code, error_message, actor_id, started_at, finished_at, duration_ms \
         FROM fw_workflow_transitions WHERE run_id = $1 AND client_id = $2 ORDER BY seq ASC",
    )
    .bind(run_id)
    .bind(client_id)
    .fetch_all(conn)
    .await?;
    let mut out = Vec::with_capacity(rows.len());
    for r in rows {
        let started_at: PgTimestamptz = r.try_get(10)?;
        let finished_at: PgTimestamptz = r.try_get(11)?;
        out.push(TransitionView {
            seq: i64::from(r.try_get::<i32, _>(0)?),
            state_name: r.try_get(1)?,
            state_kind: r.try_get(2)?,
            outcome: r.try_get(3)?,
            next_state: r.try_get(4)?,
            signal_token: r.try_get(5)?,
            attempts: r.try_get(6)?,
            error_code: r.try_get(7)?,
            error_message: r.try_get(8)?,
            actor_id: r.try_get(9)?,
            started_at: seroni_core::instant_text(started_at.0),
            finished_at: seroni_core::instant_text(finished_at.0),
            duration_ms: r.try_get(12)?,
        });
    }
    Ok(out)
}

async fn claim_buffered_resume(
    conn: &mut sqlx::PgConnection,
    run_id: &str,
    client_id: &str,
    token: &str,
    now: Timestamp,
) -> Result<Option<(Value, Option<String>)>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT seq, payload::text, resumed_by FROM fw_workflow_resumes \
         WHERE run_id = $1 AND client_id = $2 AND token = $3 AND consumed_at IS NULL \
         ORDER BY seq ASC LIMIT 1 FOR UPDATE",
    )
    .bind(run_id)
    .bind(client_id)
    .bind(token)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let seq: i64 = row.try_get(0)?;
    let payload_text: Option<String> = row.try_get(1)?;
    let resumed_by: Option<String> = row.try_get(2)?;
    sqlx::query(
        "UPDATE fw_workflow_resumes SET consumed_at = $1 WHERE run_id = $2 AND token = $3 AND seq = $4",
    )
    .bind(PgTimestamptz(now))
    .bind(run_id)
    .bind(token)
    .bind(seq)
    .execute(&mut *conn)
    .await?;
    let val = payload_text
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or(Value::Null);
    Ok(Some((val, resumed_by)))
}

/// Ends the run's current wait: by default releases every token of the wait and discards every
/// other signal stored for those tokens on this run; for a wait that keeps its tokens, leaves them
/// with the run (`waiting = false`) and keeps their stored signals for the next visit.
async fn end_wait(
    conn: &mut sqlx::PgConnection,
    run_id: &str,
    client_id: &str,
    wait_spec: &ErasedWaitSpec,
    now: Timestamp,
) -> Result<(), sqlx::Error> {
    let tokens: Vec<String> = wait_spec.branches.iter().map(|b| b.token.clone()).collect();
    if wait_spec.keep_tokens {
        sqlx::query(
            "UPDATE fw_workflow_waits SET waiting = false, timeout_at = NULL, \
             assignee_role = NULL, assignee_principal = NULL, label = NULL \
             WHERE run_id = $1 AND client_id = $2 AND (waiting = true OR token = ANY($3))",
        )
        .bind(run_id)
        .bind(client_id)
        .bind(&tokens)
        .execute(conn)
        .await?;
        return Ok(());
    }
    let released: Vec<String> = sqlx::query_scalar(
        "DELETE FROM fw_workflow_waits \
         WHERE run_id = $1 AND client_id = $2 AND (waiting = true OR token = ANY($3)) \
         RETURNING token",
    )
    .bind(run_id)
    .bind(client_id)
    .bind(&tokens)
    .fetch_all(&mut *conn)
    .await?;
    let mut discard = tokens;
    discard.extend(released);
    sqlx::query(
        "UPDATE fw_workflow_resumes SET consumed_at = $1 \
         WHERE run_id = $2 AND client_id = $3 AND token = ANY($4) AND consumed_at IS NULL",
    )
    .bind(PgTimestamptz(now))
    .bind(run_id)
    .bind(client_id)
    .bind(&discard)
    .execute(conn)
    .await?;
    Ok(())
}

async fn upsert_attribute(
    conn: &mut sqlx::PgConnection,
    run_id: &str,
    name: &str,
    client_id: &str,
    value: &str,
    now: Timestamp,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO fw_workflow_attributes (run_id, name, client_id, value, updated_at) \
         VALUES ($1, $2, $3, $4, $5) \
         ON CONFLICT (run_id, name) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at",
    )
    .bind(run_id)
    .bind(name)
    .bind(client_id)
    .bind(value)
    .bind(PgTimestamptz(now))
    .execute(conn)
    .await?;
    Ok(())
}

async fn mark_running(
    conn: &mut sqlx::PgConnection,
    rec: &RunRow,
    now: Timestamp,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE fw_workflow_runs SET state = 'RUNNING', wake_at = NULL, \
         started_at = COALESCE(started_at, $1), updated_at = $1 WHERE id = $2 AND client_id = $3",
    )
    .bind(PgTimestamptz(now))
    .bind(&rec.id)
    .bind(&rec.client_id)
    .execute(conn)
    .await?;
    Ok(())
}

async fn update_dispatch_seq(
    conn: &mut sqlx::PgConnection,
    run_id: &str,
    client_id: &str,
    seq: i64,
    now: Timestamp,
) -> Result<(), sqlx::Error> {
    let seq_i32 = i32::try_from(seq).unwrap_or(i32::MAX);
    sqlx::query(
        "UPDATE fw_workflow_runs SET dispatch_seq = $1, updated_at = $2 WHERE id = $3 AND client_id = $4",
    )
    .bind(seq_i32)
    .bind(PgTimestamptz(now))
    .bind(run_id)
    .bind(client_id)
    .execute(conn)
    .await?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn update_run_transition(
    conn: &mut sqlx::PgConnection,
    run_id: &str,
    client_id: &str,
    state: RunState,
    current_state: &str,
    stage: &str,
    data_json: &str,
    dispatch_seq: i64,
    transitions: i32,
    state_attempts: i32,
    wake_at: Option<Timestamp>,
    now: Timestamp,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE fw_workflow_runs SET state = $1, current_state = $2, stage = NULLIF($3, ''), \
         data = $4::jsonb, dispatch_seq = $5, transitions = $6, state_attempts = $7, \
         wake_at = $8, error_code = NULL, error_message = NULL, \
         started_at = COALESCE(started_at, $9), updated_at = $9 \
         WHERE id = $10 AND client_id = $11",
    )
    .bind(state.as_str())
    .bind(current_state)
    .bind(stage)
    .bind(data_json)
    .bind(i32::try_from(dispatch_seq).unwrap_or(i32::MAX))
    .bind(transitions)
    .bind(state_attempts)
    .bind(wake_at.map(PgTimestamptz))
    .bind(PgTimestamptz(now))
    .bind(run_id)
    .bind(client_id)
    .execute(conn)
    .await?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn insert_transition(
    conn: &mut sqlx::PgConnection,
    run_id: &str,
    seq: i64,
    client_id: &str,
    state_name: &str,
    state_kind: &str,
    outcome: &str,
    next_state: Option<&str>,
    signal_token: Option<&str>,
    attempts: i32,
    error_code: Option<&str>,
    error_message: Option<&str>,
    actor_id: Option<&str>,
    started_at: Timestamp,
    finished_at: Timestamp,
) -> Result<(), sqlx::Error> {
    let dur_ms = finished_at.duration_since(started_at).as_millis().max(0);
    let dur_i64 = i64::try_from(dur_ms).unwrap_or(i64::MAX);
    sqlx::query(
        "INSERT INTO fw_workflow_transitions (\
            run_id, seq, client_id, state_name, state_kind, outcome, next_state, \
            signal_token, attempts, error_code, error_message, actor_id, started_at, \
            finished_at, duration_ms\
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)",
    )
    .bind(run_id)
    .bind(i32::try_from(seq).unwrap_or(i32::MAX))
    .bind(client_id)
    .bind(state_name)
    .bind(state_kind)
    .bind(outcome)
    .bind(next_state)
    .bind(signal_token)
    .bind(attempts)
    .bind(error_code)
    .bind(error_message)
    .bind(actor_id)
    .bind(PgTimestamptz(started_at))
    .bind(PgTimestamptz(finished_at))
    .bind(dur_i64)
    .execute(conn)
    .await?;
    Ok(())
}

fn build_meta(rec: &RunRow, now: Timestamp, attrs: BTreeMap<String, String>) -> RunMeta {
    let pinned_flags = rec
        .pinned_flags_json
        .as_deref()
        .and_then(|s| serde_json::from_str::<BTreeMap<String, Value>>(s).ok())
        .unwrap_or_default();
    let last_error = rec
        .error_code
        .as_deref()
        .filter(|c| !c.is_empty())
        .zip(rec.error_step.as_deref())
        .map(|(code, step)| LastError {
            state: step.to_owned(),
            code: code.to_owned(),
            message: rec.error_message.clone().unwrap_or_default(),
        });
    RunMeta {
        id: rec.id.clone(),
        workflow: rec.workflow.clone(),
        version: rec.version,
        state: rec.current_state.clone(),
        started_by: rec.started_by.clone().unwrap_or_default(),
        transitions: rec.transitions,
        now,
        created_at: rec.created_at,
        pinned_flags,
        last_error,
        attributes: attrs,
    }
}

fn context_for_run(base: &Context, client_id: &str, correlation_id: &str) -> Context {
    let client = seroni_core::ClientId::new(client_id).unwrap_or_else(|_| base.client().clone());
    let mut cx = Context::new(client);
    if let Ok(corr) = CorrelationId::new(correlation_id) {
        cx = cx.with_correlation(corr);
    }
    if let Some(p) = base.principal() {
        // Keep the principal's kind: a state that runs a use case only a service may run (a
        // payout recorded by the workflow itself) must still be seen as the service.
        cx = match base.principal_kind() {
            Some(kind) => cx.with_principal_of_kind(p.clone(), kind),
            None => cx.with_principal(p.clone()),
        };
    }
    if let Some(e) = base.execution() {
        cx = cx.with_execution(e.clone());
    }
    cx
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]
    use super::*;
    use seroni_core::{ClientId, PrincipalId, PrincipalKind};

    // A state's context keeps the principal's kind, so a use case only the service may run
    // (the workflow recording a payout) sees the service.
    #[test]
    fn a_states_context_keeps_the_principals_kind() {
        let base = Context::service(
            ClientId::new("acme").unwrap(),
            PrincipalId::new("svc_expenses").unwrap(),
        );
        let cx = context_for_run(&base, "acme", "");
        assert_eq!(cx.principal_kind(), Some(PrincipalKind::Service));
        assert_eq!(
            cx.principal().map(ToString::to_string).as_deref(),
            Some("svc_expenses")
        );
    }
}
