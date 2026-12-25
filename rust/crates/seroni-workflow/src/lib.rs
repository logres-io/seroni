//! Explicit state-machine durable workflows (`docs/contracts/workflows.md`).
//!
//! A workflow is declared as an explicit finite state machine ([`WorkflowKind`] + [`WorkflowSpec`])
//! with three state kinds:
//!
//! - [`StateKind::Tx`]: executes inside the engine's PostgreSQL transaction so domain writes
//!   commit atomically with the transition.
//! - [`StateKind::External`]: executes outside any database transaction (for HTTP calls and
//!   external side effects) with configurable retries, `RetryAfter`, `Fatal`, and
//!   `on_permanent_failure` compensation transitions.
//! - [`StateKind::Wait`]: parks the run waiting for one or more typed signals ([`Token`] /
//!   [`TokenRef`]) and/or an optional timeout transition.
//!
//! A wait token belongs to its wait: when the wait ends (a signal taken or its timeout) every
//! token of the wait is released and any other signal stored for those tokens is discarded, so a
//! stale or repeated decision never answers a later wait. A token claimed at start
//! ([`StartOptions::claim`]) is held from the start until its wait ends. A wait declared with
//! [`WaitSpec::keep_tokens`] keeps its tokens, and their stored signals, until the run ends. The
//! run's end releases every token.
//!
//! Graphs are validated at registration (reachability, undeclared targets, stage keys, retry and
//! timeout bounds) and produce deterministic Mermaid `stateDiagram-v2` diagrams matching
//! `conformance/workflows/mermaid.json` byte for byte.

mod ended;
mod engine;
mod kind;
#[cfg(feature = "client-lifecycle")]
mod lifecycle;
mod module;
mod push;
mod repair;
mod steps;
mod store;
pub mod testing;
mod turn;
mod views;

pub use engine::{
    CODE_ALREADY_ACTIVE, CODE_CANCELLED, CODE_DATA_DECODE_FAILED, CODE_INVALID_TRANSITION,
    CODE_LIMIT, CODE_MAX_TRANSITIONS, CODE_PAYLOAD_TOO_LARGE, CODE_STEP_FAILED, CODE_TIMED_OUT,
    CODE_TOKEN_IN_USE, CODE_UNDECLARED_TRANSITION, CODE_UNKNOWN_STATE, CODE_WAIT_NOT_FOUND,
    Cancelled, ENDPOINT_NAME, ID_PREFIX, MODULE_ID, ResumeOptions, Resumed, StartOptions, Started,
    WorkflowConfig, WorkflowDelivery, WorkflowDisposition, WorkflowError, Workflows,
    ended_event_type, job_code_pattern, migration_set, process_code, tables, topic_pattern,
    workflow_definitions,
};
pub use kind::{
    DEFAULT_MAX_TRANSITIONS, DEFAULT_STEP_TIMEOUT, ExternalContext, LastError, MAX_STEP_RETRIES,
    MAX_STEP_TIMEOUT, RunMeta, RunState, SignalContext, Stage, StateError, StateKind, StateName,
    StateOptions, Token, TokenRef, Transition, TxContext, WaitMeta, WaitSpec, WorkflowKind,
    WorkflowSpec,
};
pub use module::{
    REPAIR_LOCK_NAME, REPAIR_LOOP_NAME, WorkflowBuilder, WorkflowDeclared, WorkflowModule, settings,
};
pub use push::{PUSH_TYPE, WorkflowPushes};
pub use views::{
    DefinitionSummary, ListFilter, PayloadView, PendingWait, RunDetail, RunPage, RunView,
    TransitionView, WaitView, WorkflowDefinitions, WorkflowEnded, WorkflowEventTypeDef,
    WorkflowProcessDef,
};
