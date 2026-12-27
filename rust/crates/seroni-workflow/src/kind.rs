//! Explicit state-machine workflow DSL, graph validation, and deterministic Mermaid `stateDiagram-v2`.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::marker::PhantomData;
use std::sync::{Arc, OnceLock};

use jiff::{SignedDuration, Timestamp};
use regex::Regex;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use seroni_core::{BoxFuture, Context};
use seroni_db::Tx;
use seroni_usecase::ErasedEvent;

/// Maximum retry attempts allowed on a single state.
pub const MAX_STEP_RETRIES: u32 = 20;
/// Default external/tx step timeout (30 seconds).
pub const DEFAULT_STEP_TIMEOUT: SignedDuration = SignedDuration::from_secs(30);
/// Maximum allowed per-state step timeout (10 minutes).
pub const MAX_STEP_TIMEOUT: SignedDuration = SignedDuration::from_secs(10 * 60);
/// The default cap on the committed transitions of one run.
pub const DEFAULT_MAX_TRANSITIONS: i32 = 256;

fn name_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "static regex is valid")]
        Regex::new(r"^[a-z][a-z0-9-]{0,62}$").expect("valid state/workflow name regex")
    })
}

/// Validated kebab-case state name (`[a-z][a-z0-9-]{0,62}`).
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct StateName(String);

impl StateName {
    /// Parses and validates a state name.
    ///
    /// # Errors
    ///
    /// Returns an error string when `value` does not match `[a-z][a-z0-9-]{0,62}`.
    pub fn parse(value: impl Into<String>) -> Result<Self, String> {
        let s = value.into();
        if !name_re().is_match(&s) {
            return Err(format!(
                "workflow state name must match [a-z][a-z0-9-]{{0,62}}: {s}"
            ));
        }
        Ok(Self(s))
    }

    /// Returns the state name as a string slice.
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl Display for StateName {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        f.write_str(&self.0)
    }
}

/// Execution kind of a state in a workflow state machine.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum StateKind {
    /// Runs inside the workflow engine's PostgreSQL transaction.
    Tx,
    /// Runs outside any database transaction for external side effects / HTTP calls.
    External,
    /// Parks waiting for one or more typed signals and/or an optional timeout.
    Wait,
}

impl StateKind {
    /// Returns the database/wire uppercase string.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Tx => "TX",
            Self::External => "EXTERNAL",
            Self::Wait => "WAIT",
        }
    }
}

/// Lifecycle state of a workflow run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum RunState {
    /// Newly created and waiting for its first wake delivery.
    Queued,
    /// Currently executing a state.
    Running,
    /// Sleeping until `wake_at`.
    Sleeping,
    /// Parked in a `Wait` state awaiting a signal or timeout.
    Waiting,
    /// Waiting to retry a failed state at `wake_at`.
    Retrying,
    /// Reached a terminal success state.
    Completed,
    /// Reached a terminal failure state.
    Failed,
    /// Cancelled before completion.
    Cancelled,
}

impl RunState {
    /// Returns the database/wire uppercase string.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "QUEUED",
            Self::Running => "RUNNING",
            Self::Sleeping => "SLEEPING",
            Self::Waiting => "WAITING",
            Self::Retrying => "RETRYING",
            Self::Completed => "COMPLETED",
            Self::Failed => "FAILED",
            Self::Cancelled => "CANCELLED",
        }
    }

    /// Parses a run state from its uppercase wire/DB form.
    #[must_use]
    pub fn parse_str(s: &str) -> Option<Self> {
        match s {
            "QUEUED" => Some(Self::Queued),
            "RUNNING" => Some(Self::Running),
            "SLEEPING" => Some(Self::Sleeping),
            "WAITING" => Some(Self::Waiting),
            "RETRYING" => Some(Self::Retrying),
            "COMPLETED" => Some(Self::Completed),
            "FAILED" => Some(Self::Failed),
            "CANCELLED" => Some(Self::Cancelled),
            _ => None,
        }
    }

    /// Returns `true` when the run has reached a terminal state.
    #[must_use]
    pub const fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Failed | Self::Cancelled)
    }

    /// Returns `true` while the run is still active.
    #[must_use]
    pub const fn is_active(self) -> bool {
        !self.is_terminal()
    }
}

/// Coarse business milestone shown in end-user workflow progress UIs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Stage {
    /// Stable stage key referenced by [`StateOptions::stage`].
    pub key: String,
    /// Human-readable label.
    pub label: String,
}

impl Stage {
    /// Creates a new business stage.
    #[must_use]
    pub fn new(key: impl Into<String>, label: impl Into<String>) -> Self {
        Self {
            key: key.into(),
            label: label.into(),
        }
    }
}

/// Typed wait-token namespace (`Token::<Decision>::new("manager-decision")`).
#[derive(Debug)]
pub struct Token<T> {
    prefix: String,
    _marker: PhantomData<fn() -> T>,
}

impl<T> Clone for Token<T> {
    fn clone(&self) -> Self {
        Self {
            prefix: self.prefix.clone(),
            _marker: PhantomData,
        }
    }
}

impl<T> Token<T> {
    /// Declares a typed wait-token namespace.
    #[must_use]
    pub fn new(prefix: impl Into<String>) -> Self {
        Self {
            prefix: prefix.into(),
            _marker: PhantomData,
        }
    }

    /// Binds this token namespace to a concrete key (for example a run id).
    #[must_use]
    pub fn for_key(&self, key: &str) -> TokenRef<T> {
        TokenRef {
            raw: format!("{}:{key}", self.prefix),
            _marker: PhantomData,
        }
    }
}

/// Concrete typed wait token bound to a specific run or entity key.
#[derive(Debug)]
pub struct TokenRef<T> {
    raw: String,
    _marker: PhantomData<fn() -> T>,
}

impl<T> Clone for TokenRef<T> {
    fn clone(&self) -> Self {
        Self {
            raw: self.raw.clone(),
            _marker: PhantomData,
        }
    }
}

impl<T> TokenRef<T> {
    /// Creates a token reference directly from its raw token string.
    #[must_use]
    pub fn raw_token(raw: impl Into<String>) -> Self {
        Self {
            raw: raw.into(),
            _marker: PhantomData,
        }
    }

    /// Returns the raw token string stored in `fw_workflow_waits`.
    #[must_use]
    pub fn raw(&self) -> &str {
        &self.raw
    }
}

/// Immutable descriptor for a workflow kind.
#[derive(Debug)]
pub struct WorkflowKind<I, D, O> {
    pub(crate) name: String,
    pub(crate) initial_state: String,
    pub(crate) version: i32,
    pub(crate) description: String,
    pub(crate) stages: Vec<Stage>,
    pub(crate) max_active: i32,
    pub(crate) time_limit: Option<SignedDuration>,
    pub(crate) max_transitions: i32,
    pub(crate) purge_when_finished: bool,
    pub(crate) allow_operator_signal: bool,
    _marker: PhantomData<fn(I) -> (D, O)>,
}

impl<I, D, O> Clone for WorkflowKind<I, D, O> {
    fn clone(&self) -> Self {
        Self {
            name: self.name.clone(),
            initial_state: self.initial_state.clone(),
            version: self.version,
            description: self.description.clone(),
            stages: self.stages.clone(),
            max_active: self.max_active,
            time_limit: self.time_limit,
            max_transitions: self.max_transitions,
            purge_when_finished: self.purge_when_finished,
            allow_operator_signal: self.allow_operator_signal,
            _marker: PhantomData,
        }
    }
}

impl<I, D, O> WorkflowKind<I, D, O> {
    /// Creates a new workflow kind starting at `initial_state`.
    #[must_use]
    pub fn new(name: impl Into<String>, initial_state: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            initial_state: initial_state.into(),
            version: 1,
            description: String::new(),
            stages: Vec::new(),
            max_active: 1000,
            time_limit: None,
            max_transitions: DEFAULT_MAX_TRANSITIONS,
            purge_when_finished: false,
            allow_operator_signal: false,
            _marker: PhantomData,
        }
    }

    /// Sets the workflow definition version (default `1`).
    #[must_use]
    pub const fn version(mut self, version: i32) -> Self {
        self.version = version;
        self
    }

    /// Sets the human-readable description synced to the platform catalog.
    #[must_use]
    pub fn description(mut self, description: impl Into<String>) -> Self {
        self.description = description.into();
        self
    }

    /// Declares the ordered coarse business milestones.
    #[must_use]
    pub fn stages(mut self, stages: Vec<Stage>) -> Self {
        self.stages = stages;
        self
    }

    /// Sets the maximum active concurrent runs per client (`0` = unlimited, default `1000`).
    #[must_use]
    pub const fn max_active(mut self, max_active: i32) -> Self {
        self.max_active = max_active;
        self
    }

    /// Sets the default overall run deadline.
    #[must_use]
    pub const fn time_limit(mut self, limit: SignedDuration) -> Self {
        self.time_limit = Some(limit);
        self
    }

    /// Caps the committed transitions of one run (default 256, `1..=10_000`): a run that has
    /// reached the cap ends `FAILED` with `MAX_TRANSITIONS_EXCEEDED`, a guard against loops.
    #[must_use]
    pub const fn max_transitions(mut self, limit: i32) -> Self {
        self.max_transitions = limit;
        self
    }

    /// Wipes the run's input, data, output and pinned flags, the payloads of its signals and the
    /// details of its transitions in the transaction that ends it, however it ends, and stamps
    /// `purged_at`.
    #[must_use]
    pub const fn purge_when_finished(mut self, yes: bool) -> Self {
        self.purge_when_finished = yes;
        self
    }

    /// Allows operators with `:admin:workflows:signal` to manually inject signals.
    #[must_use]
    pub const fn allow_operator_signal(mut self, yes: bool) -> Self {
        self.allow_operator_signal = yes;
        self
    }

    /// Returns the workflow kind name.
    #[must_use]
    pub fn name(&self) -> &str {
        &self.name
    }
}

/// Failure returned by a workflow state or signal handler.
#[derive(Debug, thiserror::Error)]
pub enum StateError {
    /// Retry the current state after an explicit delay (counts toward `retries`).
    #[error("{message}")]
    RetryAfter {
        /// Delay before the next attempt.
        delay: SignedDuration,
        /// Failure description.
        message: String,
    },
    /// Non-retryable failure that skips remaining attempts and triggers compensation or `FAILED`.
    #[error("{code}: {message}")]
    Fatal {
        /// Machine-readable error code.
        code: String,
        /// Human-readable error message.
        message: String,
    },
    /// Retryable transient failure using the state's configured backoff schedule.
    #[error("{0}")]
    Transient(String),
}

impl StateError {
    /// Creates a `RetryAfter` error.
    #[must_use]
    pub fn retry_after(delay: SignedDuration, message: impl Into<String>) -> Self {
        Self::RetryAfter {
            delay,
            message: message.into(),
        }
    }

    /// Creates a permanent `Fatal` error.
    #[must_use]
    pub fn fatal(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self::Fatal {
            code: code.into(),
            message: message.into(),
        }
    }

    /// Creates a retryable transient error.
    #[must_use]
    pub fn transient(message: impl Into<String>) -> Self {
        Self::Transient(message.into())
    }
}

/// Permanent failure metadata passed to an `on_permanent_failure` compensation state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LastError {
    /// State where the permanent failure occurred.
    pub state: String,
    /// Machine-readable error code.
    pub code: String,
    /// Error message.
    pub message: String,
}

/// Read-only metadata exposed to workflow state and signal handlers.
#[derive(Debug, Clone)]
pub struct RunMeta {
    /// Workflow run identifier (`wfr_<TSID>`).
    pub id: String,
    /// Workflow kind name.
    pub workflow: String,
    /// Workflow definition version.
    pub version: i32,
    /// Current state name.
    pub state: String,
    /// Principal that started the run (empty if none).
    pub started_by: String,
    /// Transitions recorded so far.
    pub transitions: i32,
    /// Injected clock timestamp for this step.
    pub now: Timestamp,
    /// Run creation timestamp.
    pub created_at: Timestamp,
    /// Feature flags pinned at workflow start.
    pub pinned_flags: BTreeMap<String, Value>,
    /// Permanent error that triggered compensation, if any.
    pub last_error: Option<LastError>,
    /// Current searchable attributes.
    pub attributes: BTreeMap<String, String>,
}

impl RunMeta {
    /// Returns a pinned boolean flag or `default`.
    #[must_use]
    pub fn pinned_bool(&self, key: &str, default: bool) -> bool {
        self.pinned_flags
            .get(key)
            .and_then(Value::as_bool)
            .unwrap_or(default)
    }

    /// Returns a pinned enum string flag or `default`.
    #[must_use]
    pub fn pinned_enum<'a>(&'a self, key: &str, default: &'a str) -> &'a str {
        self.pinned_flags
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or(default)
    }
}

/// Handler context for a transactional state (`StateKind::Tx`).
pub struct TxContext<'a, D> {
    /// Current state data.
    pub data: D,
    /// Run metadata.
    pub meta: RunMeta,
    /// Application security/client context.
    pub context: Context,
    /// Open PostgreSQL transaction.
    pub tx: &'a mut Tx,
}

/// Handler context for an external state (`StateKind::External`), intentionally carrying no `Tx`.
#[derive(Debug, Clone)]
pub struct ExternalContext<D> {
    /// Current state data.
    pub data: D,
    /// Run metadata.
    pub meta: RunMeta,
    /// Application security/client context.
    pub context: Context,
    /// 1-based attempt number for this state execution.
    pub attempt: i32,
}

impl<D> ExternalContext<D> {
    /// Returns a deterministic idempotency key: `{run_id}:{state}:{transitions}`, with the count
    /// as it was at the first attempt of this entry into the state. Each failed attempt adds a
    /// `RETRY` row and raises the count, so the attempts before this one are taken off and every
    /// attempt of one entry gets the same key; a later entry into the same state gets another.
    #[must_use]
    pub fn idempotency_key(&self) -> String {
        format!(
            "{}:{}:{}",
            self.meta.id,
            self.meta.state,
            self.meta.transitions - (self.attempt - 1)
        )
    }
}

/// Handler context for a wait-state signal branch (running inside a PostgreSQL transaction).
pub struct SignalContext<'a, D> {
    /// Current state data.
    pub data: D,
    /// Run metadata.
    pub meta: RunMeta,
    /// Application security/client context.
    pub context: Context,
    /// Open PostgreSQL transaction.
    pub tx: &'a mut Tx,
    /// Concrete wait token that received the signal.
    pub token: String,
    /// Principal that submitted the signal (empty for webhooks).
    pub resumed_by: String,
}

/// Transition returned by a workflow state or signal handler.
pub struct Transition<D> {
    pub(crate) kind: TransitionKind<D>,
    pub(crate) attrs: BTreeMap<String, String>,
    pub(crate) events: Vec<Box<dyn ErasedEvent>>,
}

pub(crate) enum TransitionKind<D> {
    Goto {
        next: String,
        data: D,
    },
    Sleep {
        delay: SignedDuration,
        next: String,
        data: D,
    },
    SleepUntil {
        wake_at: Timestamp,
        next: String,
        data: D,
    },
    Complete {
        output: Value,
        data: Option<D>,
    },
    Fail {
        code: String,
        message: String,
        data: Option<D>,
    },
}

impl<D> Transition<D> {
    /// Transitions immediately to `next` with updated `data`.
    #[must_use]
    pub fn go_to(next: impl Into<String>, data: D) -> Self {
        Self {
            kind: TransitionKind::Goto {
                next: next.into(),
                data,
            },
            attrs: BTreeMap::new(),
            events: Vec::new(),
        }
    }

    /// Sleeps for `delay` and then enters `next`.
    #[must_use]
    pub fn sleep(delay: SignedDuration, next: impl Into<String>, data: D) -> Self {
        Self {
            kind: TransitionKind::Sleep {
                delay,
                next: next.into(),
                data,
            },
            attrs: BTreeMap::new(),
            events: Vec::new(),
        }
    }

    /// Sleeps until `wake_at` and then enters `next`.
    #[must_use]
    pub fn sleep_until(wake_at: Timestamp, next: impl Into<String>, data: D) -> Self {
        Self {
            kind: TransitionKind::SleepUntil {
                wake_at,
                next: next.into(),
                data,
            },
            attrs: BTreeMap::new(),
            events: Vec::new(),
        }
    }

    /// Terminates the workflow as `COMPLETED`.
    ///
    /// # Errors
    ///
    /// Returns [`StateError::Fatal`] if `output` cannot be serialized to JSON.
    pub fn complete<O: Serialize>(output: &O, data: Option<D>) -> Result<Self, StateError> {
        let val = serde_json::to_value(output)
            .map_err(|e| StateError::fatal("OUTPUT_SERIALIZE", e.to_string()))?;
        Ok(Self {
            kind: TransitionKind::Complete { output: val, data },
            attrs: BTreeMap::new(),
            events: Vec::new(),
        })
    }

    /// Terminates the workflow as `FAILED`.
    #[must_use]
    pub fn fail(code: impl Into<String>, message: impl Into<String>, data: Option<D>) -> Self {
        Self {
            kind: TransitionKind::Fail {
                code: code.into(),
                message: message.into(),
                data,
            },
            attrs: BTreeMap::new(),
            events: Vec::new(),
        }
    }

    /// Attaches a searchable attribute persisted atomically with this transition.
    #[must_use]
    pub fn with_attr(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.attrs.insert(key.into(), value.into());
        self
    }

    /// Emits a domain event atomically with this transition.
    #[must_use]
    pub fn with_event(mut self, event: impl ErasedEvent + 'static) -> Self {
        self.events.push(Box::new(event));
        self
    }
}

/// Optional business-inbox metadata attached to a wait signal branch.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WaitMeta {
    /// Role expected to act on this wait.
    pub assignee_role: Option<String>,
    /// Principal expected to act on this wait.
    pub assignee_principal: Option<String>,
    /// Human-readable description shown in UIs and inboxes.
    pub label: Option<String>,
}

impl WaitMeta {
    /// Creates metadata with only a label.
    #[must_use]
    pub fn label_only(label: impl Into<String>) -> Self {
        Self {
            assignee_role: None,
            assignee_principal: None,
            label: Some(label.into()),
        }
    }

    /// Creates metadata targeting a role.
    #[must_use]
    pub fn for_role(role: impl Into<String>, label: impl Into<String>) -> Self {
        Self {
            assignee_role: Some(role.into()),
            assignee_principal: None,
            label: Some(label.into()),
        }
    }
}

pub(crate) type ErasedSignalHandler = Arc<
    dyn for<'a> Fn(
            Value,
            RunMeta,
            Context,
            &'a mut Tx,
            String,
            String,
            Value,
        ) -> BoxFuture<'a, Result<ErasedTransition, StateError>>
        + Send
        + Sync,
>;

pub(crate) struct ErasedWaitBranch {
    pub(crate) token: String,
    pub(crate) meta: WaitMeta,
    pub(crate) handler: ErasedSignalHandler,
}

type TimeoutUpdater = Arc<dyn Fn(Value) -> Result<Value, StateError> + Send + Sync>;

pub(crate) struct ErasedWaitSpec {
    pub(crate) branches: Vec<ErasedWaitBranch>,
    pub(crate) timeout_after: Option<SignedDuration>,
    pub(crate) timeout_at: Option<Timestamp>,
    pub(crate) timeout_target: Option<String>,
    pub(crate) timeout_updater: Option<TimeoutUpdater>,
    pub(crate) keep_tokens: bool,
}

/// Wait specification returned by a `wait_state`.
///
/// By default a wait's tokens belong to the wait: when the wait ends (a signal taken or its
/// timeout) every token of the wait is released and every other signal already stored for those
/// tokens is discarded, so a stale or repeated decision can never answer a later wait. A later
/// resume for a released token finds no owner. Call [`WaitSpec::keep_tokens`] for a wait whose
/// question comes back.
pub struct WaitSpec<D> {
    branches: Vec<ErasedWaitBranch>,
    timeout_after: Option<SignedDuration>,
    timeout_at: Option<Timestamp>,
    timeout_target: Option<String>,
    timeout_updater: Option<TimeoutUpdater>,
    keep_tokens: bool,
    _marker: PhantomData<D>,
}

impl<D> Default for WaitSpec<D>
where
    D: Serialize + DeserializeOwned + Send + Sync + 'static,
{
    fn default() -> Self {
        Self::new()
    }
}

impl<D> WaitSpec<D>
where
    D: Serialize + DeserializeOwned + Send + Sync + 'static,
{
    /// Creates an empty wait specification.
    #[must_use]
    pub fn new() -> Self {
        Self {
            branches: Vec::new(),
            timeout_after: None,
            timeout_at: None,
            timeout_target: None,
            timeout_updater: None,
            keep_tokens: false,
            _marker: PhantomData,
        }
    }

    /// Registers a typed signal branch.
    #[must_use]
    pub fn on_signal<T, F>(mut self, token: TokenRef<T>, meta: WaitMeta, handler: F) -> Self
    where
        T: DeserializeOwned + Send + 'static,
        F: for<'a> Fn(
                SignalContext<'a, D>,
                Option<T>,
            ) -> BoxFuture<'a, Result<Transition<D>, StateError>>
            + Send
            + Sync
            + 'static,
    {
        let h = Arc::new(handler);
        let erased: ErasedSignalHandler = Arc::new(
            move |data_val, meta, context, tx, tok, resumed_by, payload_val| {
                let h = Arc::clone(&h);
                Box::pin(async move {
                    let data: D = serde_json::from_value(data_val)
                        .map_err(|e| StateError::fatal("DATA_DECODE", e.to_string()))?;
                    let payload: Option<T> = if payload_val.is_null() {
                        None
                    } else {
                        Some(
                            serde_json::from_value(payload_val)
                                .map_err(|e| StateError::fatal("SIGNAL_DECODE", e.to_string()))?,
                        )
                    };
                    let sc = SignalContext {
                        data,
                        meta,
                        context,
                        tx,
                        token: tok,
                        resumed_by,
                    };
                    let tr = h(sc, payload).await?;
                    erase_transition(tr)
                })
            },
        );
        self.branches.push(ErasedWaitBranch {
            token: token.raw,
            meta,
            handler: erased,
        });
        self
    }

    /// Transitions to `target` if no signal arrives within `delay`.
    #[must_use]
    pub fn with_timeout<U>(
        mut self,
        delay: SignedDuration,
        target: impl Into<String>,
        updater: U,
    ) -> Self
    where
        U: Fn(D) -> D + Send + Sync + 'static,
    {
        self.timeout_after = Some(delay);
        self.timeout_at = None;
        self.timeout_target = Some(target.into());
        self.timeout_updater = Some(Arc::new(move |val| {
            let d: D = serde_json::from_value(val)
                .map_err(|e| StateError::fatal("DATA_DECODE", e.to_string()))?;
            let next = updater(d);
            serde_json::to_value(&next).map_err(|e| StateError::fatal("DATA_ENCODE", e.to_string()))
        }));
        self
    }

    /// Transitions to `target` if no signal arrives before `deadline`.
    #[must_use]
    pub fn with_timeout_at<U>(
        mut self,
        deadline: Timestamp,
        target: impl Into<String>,
        updater: U,
    ) -> Self
    where
        U: Fn(D) -> D + Send + Sync + 'static,
    {
        self.timeout_at = Some(deadline);
        self.timeout_after = None;
        self.timeout_target = Some(target.into());
        self.timeout_updater = Some(Arc::new(move |val| {
            let d: D = serde_json::from_value(val)
                .map_err(|e| StateError::fatal("DATA_DECODE", e.to_string()))?;
            let next = updater(d);
            serde_json::to_value(&next).map_err(|e| StateError::fatal("DATA_ENCODE", e.to_string()))
        }));
        self
    }

    /// Keeps this wait's tokens with the run after the wait ends, until the run ends.
    ///
    /// Use it for a loop where the same question comes back, such as an approval that escalates
    /// and returns to the same wait: a signal sent between visits is stored (accepted under
    /// [`ResumeOptions::require_active`](crate::ResumeOptions::require_active)) and taken the next
    /// time the run waits on that token, and signals stored but not taken stay for that next visit.
    ///
    /// Without it (the default) the tokens are released when the wait ends and any other stored
    /// signal for them is discarded: a decision answers one question, so a duplicate "approve"
    /// from one round must never approve the next. On a wait with several signals the option
    /// applies to all of its tokens.
    #[must_use]
    pub const fn keep_tokens(mut self) -> Self {
        self.keep_tokens = true;
        self
    }

    pub(crate) fn into_erased(self) -> ErasedWaitSpec {
        ErasedWaitSpec {
            branches: self.branches,
            timeout_after: self.timeout_after,
            timeout_at: self.timeout_at,
            timeout_target: self.timeout_target,
            timeout_updater: self.timeout_updater,
            keep_tokens: self.keep_tokens,
        }
    }
}

/// Per-state configuration options.
#[derive(Debug, Clone)]
pub struct StateOptions {
    pub(crate) label: String,
    pub(crate) stage: String,
    pub(crate) transitions: Vec<String>,
    pub(crate) timeout_target: Option<String>,
    pub(crate) error_target: Option<String>,
    pub(crate) max_attempts: u32,
    pub(crate) backoff: Vec<SignedDuration>,
    pub(crate) step_timeout: SignedDuration,
    pub(crate) terminal: bool,
}

impl Default for StateOptions {
    fn default() -> Self {
        Self::new()
    }
}

impl StateOptions {
    /// Creates default state options (`max_attempts = 1`, `step_timeout = 30s`).
    #[must_use]
    pub fn new() -> Self {
        Self {
            label: String::new(),
            stage: String::new(),
            transitions: Vec::new(),
            timeout_target: None,
            error_target: None,
            max_attempts: 1,
            backoff: vec![
                SignedDuration::from_secs(5),
                SignedDuration::from_secs(30),
                SignedDuration::from_secs(120),
            ],
            step_timeout: DEFAULT_STEP_TIMEOUT,
            terminal: false,
        }
    }

    /// Sets the human-readable state label rendered in Mermaid diagrams.
    #[must_use]
    pub fn label(mut self, label: impl Into<String>) -> Self {
        self.label = label.into();
        self
    }

    /// Assigns this state to a declared business stage key.
    #[must_use]
    pub fn stage(mut self, stage: impl Into<String>) -> Self {
        self.stage = stage.into();
        self
    }

    /// Declares allowed outgoing transition targets.
    #[must_use]
    pub fn transitions_to(mut self, targets: impl IntoIterator<Item = impl Into<String>>) -> Self {
        self.transitions.extend(targets.into_iter().map(Into::into));
        self
    }

    /// Declares the timeout transition target for a `Wait` state.
    #[must_use]
    pub fn timeout_target(mut self, target: impl Into<String>) -> Self {
        self.timeout_target = Some(target.into());
        self
    }

    /// Declares a compensation state reached when retries are exhausted or a `Fatal` error occurs.
    #[must_use]
    pub fn on_permanent_failure(mut self, target: impl Into<String>) -> Self {
        self.error_target = Some(target.into());
        self
    }

    /// Sets maximum attempts for this state (`1..=20`).
    #[must_use]
    pub const fn retries(mut self, max_attempts: u32) -> Self {
        self.max_attempts = max_attempts;
        self
    }

    /// Sets retry backoff delays.
    #[must_use]
    pub fn backoff(mut self, delays: Vec<SignedDuration>) -> Self {
        self.backoff = delays;
        self
    }

    /// Sets per-state execution timeout.
    #[must_use]
    pub const fn step_timeout(mut self, timeout: SignedDuration) -> Self {
        self.step_timeout = timeout;
        self
    }

    /// Marks this state as allowed to terminate the workflow (`COMPLETED`).
    #[must_use]
    pub const fn terminal(mut self) -> Self {
        self.terminal = true;
        self
    }

    pub(crate) fn backoff_for(&self, attempt: i32) -> SignedDuration {
        if self.backoff.is_empty() {
            return SignedDuration::from_secs(10);
        }
        let idx = usize::try_from(attempt.saturating_sub(1)).unwrap_or(0);
        self.backoff
            .get(idx)
            .or_else(|| self.backoff.last())
            .copied()
            .unwrap_or_else(|| SignedDuration::from_secs(10))
    }
}

pub(crate) enum ErasedTransitionKind {
    Goto {
        next: String,
        data: Value,
    },
    Sleep {
        delay: SignedDuration,
        next: String,
        data: Value,
    },
    SleepUntil {
        wake_at: Timestamp,
        next: String,
        data: Value,
    },
    Complete {
        output: Value,
        data: Option<Value>,
    },
    Fail {
        code: String,
        message: String,
        data: Option<Value>,
    },
}

pub(crate) struct ErasedTransition {
    pub(crate) kind: ErasedTransitionKind,
    pub(crate) attrs: BTreeMap<String, String>,
    pub(crate) events: Vec<Box<dyn ErasedEvent>>,
}

fn erase_transition<D: Serialize>(tr: Transition<D>) -> Result<ErasedTransition, StateError> {
    let kind = match tr.kind {
        TransitionKind::Goto { next, data } => ErasedTransitionKind::Goto {
            next,
            data: serde_json::to_value(&data)
                .map_err(|e| StateError::fatal("DATA_ENCODE", e.to_string()))?,
        },
        TransitionKind::Sleep { delay, next, data } => ErasedTransitionKind::Sleep {
            delay,
            next,
            data: serde_json::to_value(&data)
                .map_err(|e| StateError::fatal("DATA_ENCODE", e.to_string()))?,
        },
        TransitionKind::SleepUntil {
            wake_at,
            next,
            data,
        } => ErasedTransitionKind::SleepUntil {
            wake_at,
            next,
            data: serde_json::to_value(&data)
                .map_err(|e| StateError::fatal("DATA_ENCODE", e.to_string()))?,
        },
        TransitionKind::Complete { output, data } => ErasedTransitionKind::Complete {
            output,
            data: match data {
                Some(d) => Some(
                    serde_json::to_value(&d)
                        .map_err(|e| StateError::fatal("DATA_ENCODE", e.to_string()))?,
                ),
                None => None,
            },
        },
        TransitionKind::Fail {
            code,
            message,
            data,
        } => ErasedTransitionKind::Fail {
            code,
            message,
            data: match data {
                Some(d) => Some(
                    serde_json::to_value(&d)
                        .map_err(|e| StateError::fatal("DATA_ENCODE", e.to_string()))?,
                ),
                None => None,
            },
        },
    };
    Ok(ErasedTransition {
        kind,
        attrs: tr.attrs,
        events: tr.events,
    })
}

pub(crate) type ErasedTxHandler = Arc<
    dyn for<'a> Fn(
            Value,
            RunMeta,
            Context,
            &'a mut Tx,
        ) -> BoxFuture<'a, Result<ErasedTransition, StateError>>
        + Send
        + Sync,
>;

pub(crate) type ErasedExternalHandler = Arc<
    dyn Fn(Value, RunMeta, Context, i32) -> BoxFuture<'static, Result<ErasedTransition, StateError>>
        + Send
        + Sync,
>;

pub(crate) type ErasedWaitBuilder =
    Arc<dyn Fn(&RunMeta, Value) -> Result<ErasedWaitSpec, StateError> + Send + Sync>;

pub(crate) struct StateDef {
    pub(crate) name: String,
    pub(crate) kind: StateKind,
    pub(crate) options: StateOptions,
    pub(crate) tx_handler: Option<ErasedTxHandler>,
    pub(crate) external_handler: Option<ErasedExternalHandler>,
    pub(crate) wait_builder: Option<ErasedWaitBuilder>,
}

impl StateDef {
    pub(crate) fn allows_target(&self, target: &str, is_timeout: bool, is_error: bool) -> bool {
        if is_timeout && self.options.timeout_target.as_deref() == Some(target) {
            return true;
        }
        if is_error && self.options.error_target.as_deref() == Some(target) {
            return true;
        }
        self.options.transitions.iter().any(|t| t == target)
    }
}

pub(crate) struct WorkflowDef {
    pub(crate) name: String,
    pub(crate) initial_state: String,
    pub(crate) version: i32,
    pub(crate) description: String,
    pub(crate) stages: Vec<Stage>,
    pub(crate) max_active: i32,
    pub(crate) time_limit: Option<SignedDuration>,
    pub(crate) max_transitions: i32,
    pub(crate) purge_when_finished: bool,
    pub(crate) allow_operator_signal: bool,
    pub(crate) init_data: Arc<dyn Fn(Value) -> Result<Value, String> + Send + Sync>,
    pub(crate) states: HashMap<String, StateDef>,
    pub(crate) state_order: Vec<String>,
    pub(crate) build_problems: Vec<String>,
}

impl WorkflowDef {
    pub(crate) fn validate(&self) -> Vec<String> {
        let mut probs = self.build_problems.clone();
        if !name_re().is_match(&self.name) {
            probs.push(format!(
                "workflow name must match [a-z][a-z0-9-]{{0,62}}: {}",
                self.name
            ));
        }
        if self.version < 1 {
            probs.push(format!("workflow \"{}\": version must be >= 1", self.name));
        }
        if !(1..=10_000).contains(&self.max_transitions) {
            probs.push(format!(
                "workflow \"{}\": max transitions must be 1..=10000",
                self.name
            ));
        }
        if self.states.is_empty() {
            probs.push(format!(
                "workflow \"{}\": at least one state is required",
                self.name
            ));
            return probs;
        }
        if !self.states.contains_key(&self.initial_state) {
            probs.push(format!(
                "workflow \"{}\": initial state \"{}\" is not defined",
                self.name, self.initial_state
            ));
        }

        let mut stage_keys = HashSet::new();
        for st in &self.stages {
            if !stage_keys.insert(st.key.as_str()) {
                probs.push(format!(
                    "workflow \"{}\": duplicate stage key \"{}\"",
                    self.name, st.key
                ));
            }
        }

        for name in &self.state_order {
            let Some(sd) = self.states.get(name) else {
                continue;
            };
            if !name_re().is_match(name) {
                probs.push(format!(
                    "workflow \"{}\" state \"{name}\": must match [a-z][a-z0-9-]{{0,62}}",
                    self.name
                ));
            }
            if sd.options.max_attempts < 1 || sd.options.max_attempts > MAX_STEP_RETRIES {
                probs.push(format!(
                    "workflow \"{}\" state \"{name}\": retries must be 1..={MAX_STEP_RETRIES}",
                    self.name
                ));
            }
            if sd.options.step_timeout <= SignedDuration::ZERO
                || sd.options.step_timeout > MAX_STEP_TIMEOUT
            {
                probs.push(format!(
                    "workflow \"{}\" state \"{name}\": step_timeout must be >0 and <= {MAX_STEP_TIMEOUT}",
                    self.name
                ));
            }
            if !sd.options.stage.is_empty()
                && !stage_keys.is_empty()
                && !stage_keys.contains(sd.options.stage.as_str())
            {
                probs.push(format!(
                    "workflow \"{}\" state \"{name}\": stage \"{}\" is not declared in stages",
                    self.name, sd.options.stage
                ));
            }
            let has_outgoing = !sd.options.transitions.is_empty()
                || sd.options.timeout_target.is_some()
                || sd.options.error_target.is_some();
            if !has_outgoing && !sd.options.terminal {
                probs.push(format!(
                    "workflow \"{}\" state \"{name}\": must declare transitions_to or terminal",
                    self.name
                ));
            }
            for target in &sd.options.transitions {
                if !self.states.contains_key(target) {
                    probs.push(format!(
                        "workflow \"{}\" state \"{name}\": transition target \"{target}\" is not defined",
                        self.name
                    ));
                }
            }
            if let Some(target) = &sd.options.timeout_target
                && !self.states.contains_key(target)
            {
                probs.push(format!(
                    "workflow \"{}\" state \"{name}\": timeout target \"{target}\" is not defined",
                    self.name
                ));
            }
            if let Some(target) = &sd.options.error_target
                && !self.states.contains_key(target)
            {
                probs.push(format!(
                    "workflow \"{}\" state \"{name}\": error target \"{target}\" is not defined",
                    self.name
                ));
            }
        }

        if self.states.contains_key(&self.initial_state) {
            let mut visited = HashSet::new();
            let mut queue = VecDeque::new();
            visited.insert(self.initial_state.clone());
            queue.push_back(self.initial_state.clone());
            while let Some(cur) = queue.pop_front() {
                let Some(sd) = self.states.get(&cur) else {
                    continue;
                };
                let mut edges = sd.options.transitions.clone();
                if let Some(t) = &sd.options.timeout_target {
                    edges.push(t.clone());
                }
                if let Some(e) = &sd.options.error_target {
                    edges.push(e.clone());
                }
                for next in edges {
                    if self.states.contains_key(&next) && visited.insert(next.clone()) {
                        queue.push_back(next);
                    }
                }
            }
            for name in &self.state_order {
                if !visited.contains(name) {
                    probs.push(format!(
                        "workflow \"{}\" state \"{name}\": unreachable from initial state \"{}\"",
                        self.name, self.initial_state
                    ));
                }
            }
        }
        probs
    }

    pub(crate) fn mermaid(&self) -> String {
        let mut out = String::from("stateDiagram-v2\n");
        if !self.initial_state.is_empty() {
            out.push_str("    [*] --> ");
            out.push_str(&mermaid_id(&self.initial_state));
            out.push('\n');
        }
        for name in &self.state_order {
            let Some(sd) = self.states.get(name) else {
                continue;
            };
            let label = if sd.options.label.is_empty() {
                name
            } else {
                &sd.options.label
            };
            out.push_str("    state \"");
            out.push_str(&label.replace('"', "'"));
            out.push_str("\" as ");
            out.push_str(&mermaid_id(name));
            out.push('\n');
        }
        for name in &self.state_order {
            let Some(sd) = self.states.get(name) else {
                continue;
            };
            if sd.options.terminal && sd.options.transitions.is_empty() {
                out.push_str("    ");
                out.push_str(&mermaid_id(name));
                out.push_str(" --> [*]\n");
            } else {
                for target in &sd.options.transitions {
                    out.push_str("    ");
                    out.push_str(&mermaid_id(name));
                    out.push_str(" --> ");
                    out.push_str(&mermaid_id(target));
                    out.push('\n');
                }
                if sd.options.terminal {
                    out.push_str("    ");
                    out.push_str(&mermaid_id(name));
                    out.push_str(" --> [*]\n");
                }
            }
            if let Some(t) = &sd.options.timeout_target {
                out.push_str("    ");
                out.push_str(&mermaid_id(name));
                out.push_str(" --> ");
                out.push_str(&mermaid_id(t));
                out.push_str(" : timeout\n");
            }
            if let Some(e) = &sd.options.error_target {
                out.push_str("    ");
                out.push_str(&mermaid_id(name));
                out.push_str(" --> ");
                out.push_str(&mermaid_id(e));
                out.push_str(" : on error\n");
            }
        }
        out
    }

    pub(crate) fn mermaid_for_run(
        &self,
        run_state: RunState,
        current_state: &str,
        visited_states: &[String],
    ) -> String {
        let mut out = self.mermaid();
        let visited: HashSet<&str> = visited_states
            .iter()
            .map(String::as_str)
            .filter(|s| !s.is_empty() && *s != current_state)
            .collect();
        if !visited.is_empty() || !current_state.is_empty() {
            out.push_str("    classDef visited fill:#e6f4ea,stroke:#1e8e3e,color:#137333\n");
            out.push_str(
                "    classDef current fill:#e8f0fe,stroke:#1a73e8,stroke-width:2px,color:#174ea6\n",
            );
            out.push_str(
                "    classDef failed fill:#fce8e6,stroke:#d93025,stroke-width:2px,color:#a50e0e\n",
            );
            for sn in &self.state_order {
                if visited.contains(sn.as_str()) {
                    out.push_str("    class ");
                    out.push_str(&mermaid_id(sn));
                    out.push_str(" visited\n");
                }
            }
            if !current_state.is_empty() {
                let cls = match run_state {
                    RunState::Failed => "failed",
                    RunState::Completed => "visited",
                    RunState::Queued
                    | RunState::Running
                    | RunState::Sleeping
                    | RunState::Waiting
                    | RunState::Retrying
                    | RunState::Cancelled => "current",
                };
                out.push_str("    class ");
                out.push_str(&mermaid_id(current_state));
                out.push(' ');
                out.push_str(cls);
                out.push('\n');
            }
        }
        out
    }
}

/// What a state is called inside a diagram; its label is what a reader sees. A name does not do:
/// Mermaid reads a hyphen as the start of an arrow, and note, class or default as words of its own.
fn mermaid_id(name: &str) -> String {
    format!("s_{}", name.replace('-', "_"))
}

/// Fluent builder for an explicit state-machine workflow definition.
pub struct WorkflowSpec<I, D, O> {
    def: WorkflowDef,
    _marker: PhantomData<fn(I) -> (D, O)>,
}

impl<I, D, O> WorkflowSpec<I, D, O>
where
    I: DeserializeOwned + Send + Sync + 'static,
    D: Serialize + DeserializeOwned + Send + Sync + 'static,
    O: Serialize + Send + Sync + 'static,
{
    /// Starts defining states for `kind`, initialized from `init_data`.
    #[must_use]
    pub fn define<F>(kind: WorkflowKind<I, D, O>, init_data: F) -> Self
    where
        F: Fn(I) -> D + Send + Sync + 'static,
    {
        let init = Arc::new(move |val: Value| {
            let input: I = serde_json::from_value(val).map_err(|e| e.to_string())?;
            let data = init_data(input);
            serde_json::to_value(&data).map_err(|e| e.to_string())
        });
        Self {
            def: WorkflowDef {
                name: kind.name,
                initial_state: kind.initial_state,
                version: kind.version,
                description: kind.description,
                stages: kind.stages,
                max_active: kind.max_active,
                time_limit: kind.time_limit,
                max_transitions: kind.max_transitions,
                purge_when_finished: kind.purge_when_finished,
                allow_operator_signal: kind.allow_operator_signal,
                init_data: init,
                states: HashMap::new(),
                state_order: Vec::new(),
                build_problems: Vec::new(),
            },
            _marker: PhantomData,
        }
    }

    /// Declares a transactional state (`StateKind::Tx`).
    #[must_use]
    pub fn tx_state<F>(mut self, name: impl Into<String>, options: StateOptions, handler: F) -> Self
    where
        F: for<'a> Fn(TxContext<'a, D>) -> BoxFuture<'a, Result<Transition<D>, StateError>>
            + Send
            + Sync
            + 'static,
    {
        let name = name.into();
        if self.def.states.contains_key(&name) {
            self.def.build_problems.push(format!(
                "workflow \"{}\": duplicate state \"{name}\"",
                self.def.name
            ));
            return self;
        }
        let h = Arc::new(handler);
        let erased: ErasedTxHandler = Arc::new(move |val, meta, context, tx| {
            let h = Arc::clone(&h);
            Box::pin(async move {
                let data: D = serde_json::from_value(val)
                    .map_err(|e| StateError::fatal("DATA_DECODE", e.to_string()))?;
                let tr = h(TxContext {
                    data,
                    meta,
                    context,
                    tx,
                })
                .await?;
                erase_transition(tr)
            })
        });
        self.def.state_order.push(name.clone());
        self.def.states.insert(
            name.clone(),
            StateDef {
                name,
                kind: StateKind::Tx,
                options,
                tx_handler: Some(erased),
                external_handler: None,
                wait_builder: None,
            },
        );
        self
    }

    /// Declares an external side-effect state (`StateKind::External`, runs outside any DB tx).
    #[must_use]
    pub fn external_state<F>(
        mut self,
        name: impl Into<String>,
        options: StateOptions,
        handler: F,
    ) -> Self
    where
        F: Fn(ExternalContext<D>) -> BoxFuture<'static, Result<Transition<D>, StateError>>
            + Send
            + Sync
            + 'static,
    {
        let name = name.into();
        if self.def.states.contains_key(&name) {
            self.def.build_problems.push(format!(
                "workflow \"{}\": duplicate state \"{name}\"",
                self.def.name
            ));
            return self;
        }
        let h = Arc::new(handler);
        let erased: ErasedExternalHandler = Arc::new(move |val, meta, context, attempt| {
            let h = Arc::clone(&h);
            Box::pin(async move {
                let data: D = serde_json::from_value(val)
                    .map_err(|e| StateError::fatal("DATA_DECODE", e.to_string()))?;
                let tr = h(ExternalContext {
                    data,
                    meta,
                    context,
                    attempt,
                })
                .await?;
                erase_transition(tr)
            })
        });
        self.def.state_order.push(name.clone());
        self.def.states.insert(
            name.clone(),
            StateDef {
                name,
                kind: StateKind::External,
                options,
                tx_handler: None,
                external_handler: Some(erased),
                wait_builder: None,
            },
        );
        self
    }

    /// Declares a wait state (`StateKind::Wait`).
    #[must_use]
    pub fn wait_state<F>(
        mut self,
        name: impl Into<String>,
        options: StateOptions,
        wait_builder: F,
    ) -> Self
    where
        F: Fn(&RunMeta, D) -> WaitSpec<D> + Send + Sync + 'static,
    {
        let name = name.into();
        if self.def.states.contains_key(&name) {
            self.def.build_problems.push(format!(
                "workflow \"{}\": duplicate state \"{name}\"",
                self.def.name
            ));
            return self;
        }
        let wb: ErasedWaitBuilder = Arc::new(move |meta, val| {
            let data: D = serde_json::from_value(val)
                .map_err(|e| StateError::fatal("DATA_DECODE", e.to_string()))?;
            Ok(wait_builder(meta, data).into_erased())
        });
        self.def.state_order.push(name.clone());
        self.def.states.insert(
            name.clone(),
            StateDef {
                name,
                kind: StateKind::Wait,
                options,
                tx_handler: None,
                external_handler: None,
                wait_builder: Some(wb),
            },
        );
        self
    }

    /// Validates the state-machine graph and returns all structural problems.
    #[must_use]
    pub fn validate(&self) -> Vec<String> {
        self.def.validate()
    }

    /// Generates the deterministic Mermaid `stateDiagram-v2` matching
    /// `conformance/workflows/mermaid.json` byte for byte.
    #[must_use]
    pub fn mermaid(&self) -> String {
        self.def.mermaid()
    }

    pub(crate) fn into_def(self) -> WorkflowDef {
        self.def
    }
}
