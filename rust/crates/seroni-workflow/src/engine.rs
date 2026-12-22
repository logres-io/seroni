//! The engine's handle, [`Workflows`], and what it is configured, started and signalled with
//! (`docs/contracts/workflows.md`). A turn of a run is in `turn`, the rows in `store`.

use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::sync::{Arc, PoisonError, RwLock};
use std::time::Duration;

use jiff::{SignedDuration, Timestamp};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use seroni_core::metrics::Counter;
use seroni_core::{Clock, Context, Ids, MigrationFile, MigrationSet, ModuleId};
use seroni_db::{Db, PgTimestamptz, Tx};
use seroni_partitions::{Interval, ManagedTable, PartitionKey};
use seroni_usecase::{DispatchJob, ModuleStep, OutboxWriter};
use sqlx::{Postgres, QueryBuilder, Row};

use crate::kind::{TokenRef, WorkflowDef, WorkflowKind, WorkflowSpec};
use crate::push::{Change, WorkflowPushes, write_push};
use crate::steps::{deliver_signal_in_tx, insert_run_in_tx, mark_cancel_in_tx};
use crate::store::{
    RunRow, load_attributes, load_run, load_run_any_client, load_transitions, load_waits,
};
use crate::turn::{TurnResult, take_turn};
use crate::views::{
    DefinitionSummary, PendingWait, RunDetail, RunView, WorkflowDefinitions, WorkflowEventTypeDef,
    WorkflowProcessDef,
};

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
/// Error code when a wait's function, or the function of its timeout's data, fails or panics.
pub const CODE_DATA_DECODE_FAILED: &str = "DATA_DECODE_FAILED";
/// Error code of a run that reached its maximum number of transitions.
pub const CODE_MAX_TRANSITIONS: &str = "MAX_TRANSITIONS_EXCEEDED";

const TABLE_RUNS: &str = "fw_workflow_runs";
const TABLE_TRANSITIONS: &str = "fw_workflow_transitions";
const TABLE_RESUMES: &str = "fw_workflow_resumes";
const TABLE_ATTRIBUTES: &str = "fw_workflow_attributes";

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
    /// A repair pass could not advance these runs.
    #[error("workflow repair error: {0}")]
    Repair(String),
    /// Writing a progress push failed.
    #[error("workflow push error: {0}")]
    Push(String),
}

/// Runtime tuning configuration for [`Workflows`].
#[derive(Debug, Clone)]
pub struct WorkflowConfig {
    /// How long a single delivery advances states before handing over (default 10s).
    pub delivery_budget: SignedDuration,
    /// Maximum single dispatch-job scheduling horizon for sleeps and deadlines (default 7d).
    pub max_sleep_hop: SignedDuration,
    /// Maximum JSON payload size in bytes (default 64 KiB).
    pub max_payload_bytes: usize,
    /// Optional platform dispatch pool id.
    pub dispatch_pool_id: Option<String>,
    /// Optional portable dispatch pool code (mutually exclusive with `dispatch_pool_id`).
    pub dispatch_pool_code: Option<String>,
    /// Grace window past `wake_at`/`deadline_at` before repair acts (default 2m).
    pub repair_grace: SignedDuration,
    /// Shortest interval between two progress pushes of one run on a transition that does not
    /// change its state (`workflow.progress-interval`: default 1s, `0s..=1m`).
    pub progress_interval: SignedDuration,
}

impl Default for WorkflowConfig {
    fn default() -> Self {
        Self {
            delivery_budget: SignedDuration::from_secs(10),
            max_sleep_hop: SignedDuration::from_hours(7 * 24),
            max_payload_bytes: 64 * 1024,
            dispatch_pool_id: None,
            dispatch_pool_code: None,
            repair_grace: SignedDuration::from_mins(2),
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

#[derive(Debug, Clone)]
pub(crate) struct DeliveryTarget {
    pub(crate) application: String,
    target_url: String,
}

pub(crate) struct WorkflowsInner {
    pub(crate) db: Db,
    pub(crate) clock: Arc<dyn Clock>,
    pub(crate) ids: Ids,
    pub(crate) outbox: OutboxWriter,
    pub(crate) config: WorkflowConfig,
    /// `fw_workflow_repaired_total{workflow}`, when the module built the engine.
    repaired: Option<Counter>,
    defs: RwLock<HashMap<String, Arc<WorkflowDef>>>,
    def_order: RwLock<Vec<String>>,
    target: RwLock<Option<DeliveryTarget>>,
    pushes: RwLock<Option<WorkflowPushes>>,
}

impl fmt::Debug for Workflows {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Workflows")
            .field("config", &self.inner.config)
            .finish_non_exhaustive()
    }
}

/// Explicit state-machine durable workflow engine.
#[derive(Clone)]
pub struct Workflows {
    pub(crate) inner: Arc<WorkflowsInner>,
}

impl Workflows {
    /// Builds a new [`Workflows`] engine backed by `db` and `clock`. An engine built this way has no
    /// repair loop: a service builds it with [`WorkflowModule`](crate::WorkflowModule), which reads
    /// the `workflow.*` settings and schedules [`Workflows::repair`].
    #[must_use]
    pub fn new(db: Db, clock: Arc<dyn Clock>, config: WorkflowConfig) -> Self {
        Self::build(db, clock, config, None)
    }

    pub(crate) fn build(
        db: Db,
        clock: Arc<dyn Clock>,
        config: WorkflowConfig,
        repaired: Option<Counter>,
    ) -> Self {
        let ids = Ids::new(Arc::clone(&clock));
        let outbox = OutboxWriter::new(ids.clone(), Arc::clone(&clock));
        Self {
            inner: Arc::new(WorkflowsInner {
                db,
                clock,
                ids,
                outbox,
                config,
                repaired,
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
        self.advance(cx, delivery).await.map(|(answer, _)| answer)
    }

    /// [`Workflows::deliver`], telling also whether the delivery changed the run.
    pub(crate) async fn advance(
        &self,
        cx: &Context,
        delivery: &WorkflowDelivery,
    ) -> Result<(WorkflowDisposition, bool), WorkflowError> {
        let began = self.inner.clock.now();
        let mut seq = delivery.seq;
        let mut deadline = delivery.deadline;
        let mut changed = false;
        loop {
            match take_turn(&self.inner, cx, &delivery.run, deadline, seq, began).await? {
                TurnResult::Retry(delay) => {
                    return Ok((WorkflowDisposition::Retry(delay), changed));
                }
                TurnResult::Unchanged => return Ok((WorkflowDisposition::Ack, changed)),
                TurnResult::Done => return Ok((WorkflowDisposition::Ack, true)),
                TurnResult::Continue { next_seq } => {
                    seq = next_seq;
                    deadline = false;
                    changed = true;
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

    fn get_def(&self, name: &str) -> Result<Arc<WorkflowDef>, WorkflowError> {
        self.inner
            .find_def(name)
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
    pub(crate) fn find_def(&self, name: &str) -> Option<Arc<WorkflowDef>> {
        self.defs
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .get(name)
            .cloned()
    }

    pub(crate) fn count_repaired(&self, workflow: &str) {
        if let Some(Ok(counter)) = self.repaired.as_ref().map(|c| c.labels(&[workflow])) {
            counter.inc();
        }
    }

    /// Writes the `workflow.changed` push of a transition in `tx` (nothing without a handle);
    /// `always` false makes it subject to `progress_interval`.
    pub(crate) async fn push_changed(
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

    pub(crate) fn require_target(&self) -> Result<DeliveryTarget, WorkflowError> {
        let guard = self.target.read().unwrap_or_else(PoisonError::into_inner);
        guard.clone().ok_or(WorkflowError::NoDeliveryTarget)
    }

    pub(crate) fn hop_time(&self, now: Timestamp, target_time: Timestamp) -> Timestamp {
        let horizon = now
            .checked_add(self.config.max_sleep_hop)
            .unwrap_or(target_time);
        if target_time > horizon {
            horizon
        } else {
            target_time
        }
    }

    pub(crate) fn wake_job(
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

    pub(crate) fn deadline_job(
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
