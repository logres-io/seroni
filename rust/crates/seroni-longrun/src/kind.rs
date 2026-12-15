//! Typed operation kinds, step context, progress, result objects, and step outcomes
//! (`docs/contracts/long-running-operations.md` §§4, 6, 7, 10, 11).

use std::collections::BTreeMap;
use std::error::Error;
use std::fmt;
use std::marker::PhantomData;
use std::sync::OnceLock;
use std::time::Duration;

use regex::Regex;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};
use seroni_core::{BoxFuture, ClientId, Context, PrincipalId};
use seroni_db::Tx;
use seroni_objectstore::{check_content_type, check_key};
use seroni_usecase::ErrorCode;

use crate::record::Record;

/// Default maximum number of `QUEUED` or `RUNNING` runs of one kind per client (contract §4).
pub const DEFAULT_MAX_ACTIVE: i32 = 2;

/// Minimum allowed `max_active` limit per kind.
pub const MIN_MAX_ACTIVE: i32 = 1;

/// Maximum allowed `max_active` limit per kind.
pub const MAX_MAX_ACTIVE: i32 = 1_000;

/// Default time limit for a run before it fails with `TIMED_OUT` (1 hour, contract §4).
pub const DEFAULT_TIME_LIMIT: Duration = Duration::from_secs(3600);

/// Shortest allowed time limit for a kind (1 minute).
pub const MIN_TIME_LIMIT: Duration = Duration::from_secs(60);

/// Longest allowed time limit for a kind (24 hours).
pub const MAX_TIME_LIMIT: Duration = Duration::from_secs(24 * 3600);

/// Default consecutive failed attempts allowed for a single step before failing the run.
pub const DEFAULT_STEP_ATTEMPTS: i32 = 5;

/// Minimum allowed `step_attempts` per kind.
pub const MIN_STEP_ATTEMPTS: i32 = 1;

/// Maximum allowed `step_attempts` per kind.
pub const MAX_STEP_ATTEMPTS: i32 = 20;

/// Maximum JSON byte length of `progress_detail` (contract §10).
pub const MAX_PROGRESS_DETAIL_BYTES: usize = 4_096;

// Framework failure codes (contract §§5, 7).

/// `BUSINESS_RULE` code when a client already has `max_active` runs queued or running.
pub const CODE_LIMIT: &str = "LONG_RUN_LIMIT";
/// `VALIDATION` code when start parameters exceed `longrun.max-checkpoint-bytes`.
pub const CODE_PARAMS_TOO_LARGE: &str = "LONG_RUN_PARAMS_TOO_LARGE";
/// A step failed the kind's `step_attempts` times in a row.
pub const CODE_STEP_FAILED: &str = "STEP_FAILED";
/// The run did not finish before its deadline.
pub const CODE_TIMED_OUT: &str = "TIMED_OUT";
/// Stored parameters no longer decode into `P`.
pub const CODE_PARAMS_INVALID: &str = "PARAMS_INVALID";
/// Stored or returned checkpoint does not decode/encode.
pub const CODE_CHECKPOINT_INVALID: &str = "CHECKPOINT_INVALID";
/// Returned checkpoint exceeds `longrun.max-checkpoint-bytes`.
pub const CODE_CHECKPOINT_TOO_LARGE: &str = "CHECKPOINT_TOO_LARGE";
/// Returned result exceeds `longrun.max-result-bytes`.
pub const CODE_RESULT_TOO_LARGE: &str = "RESULT_TOO_LARGE";
/// Returned progress has negative counts, non-object detail, or detail > 4,096 bytes.
pub const CODE_PROGRESS_INVALID: &str = "PROGRESS_INVALID";
/// Returned result cannot be encoded or result object violates contract §11.
pub const CODE_RESULT_INVALID: &str = "RESULT_INVALID";
/// Run exceeded the kind's optional `max_steps` cap.
pub const CODE_MAX_STEPS_EXCEEDED: &str = "MAX_STEPS_EXCEEDED";

pub(crate) fn kind_name_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "static regex is valid")]
        Regex::new(r"^[a-z][a-z0-9-]{0,62}$").expect("valid kind name regex")
    })
}

pub(crate) fn file_name_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "static regex is valid")]
        Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$").expect("valid result filename regex")
    })
}

/// Type-erased kind specification and limits.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct KindSpec {
    pub(crate) name: String,
    pub(crate) max_active: i32,
    pub(crate) time_limit: Duration,
    pub(crate) attempts: i32,
    pub(crate) max_steps: Option<i32>,
    pub(crate) idempotent: bool,
}

impl KindSpec {
    pub(crate) fn problems(&self) -> Vec<String> {
        let mut out = Vec::new();
        if !kind_name_re().is_match(&self.name) {
            out.push(format!(
                "the kind's name '{}' must match [a-z][a-z0-9-]{{0,62}}",
                self.name
            ));
        }
        if !(MIN_MAX_ACTIVE..=MAX_MAX_ACTIVE).contains(&self.max_active) {
            out.push(format!(
                "max_active must be {MIN_MAX_ACTIVE} to {MAX_MAX_ACTIVE}, was {}",
                self.max_active
            ));
        }
        if !(MIN_TIME_LIMIT..=MAX_TIME_LIMIT).contains(&self.time_limit) {
            out.push(format!(
                "time_limit must be 1m to 24h, was {}s",
                self.time_limit.as_secs()
            ));
        }
        if !(MIN_STEP_ATTEMPTS..=MAX_STEP_ATTEMPTS).contains(&self.attempts) {
            out.push(format!(
                "step_attempts must be {MIN_STEP_ATTEMPTS} to {MAX_STEP_ATTEMPTS}, was {}",
                self.attempts
            ));
        }
        if let Some(ms) = self.max_steps
            && ms < 1
        {
            out.push(format!("max_steps must be at least 1, was {ms}"));
        }
        out
    }
}

/// Declaration of one kind of long-running work (contract §4):
/// - `P`: immutable parameters stored at start.
/// - `C`: checkpoint persisted after each `Continue` step (`C::default()` before step 0).
/// - `R`: small JSON result returned on `Done`.
///
/// Constructing a [`Kind`] never fails; invalid names or limits are reported when the kind is
/// registered via [`crate::LongRuns::handle`].
pub struct Kind<P, C, R> {
    pub(crate) spec: KindSpec,
    _types: PhantomData<fn(P, C) -> R>,
}

impl<P, C, R> Clone for Kind<P, C, R> {
    fn clone(&self) -> Self {
        Self {
            spec: self.spec.clone(),
            _types: PhantomData,
        }
    }
}

impl<P, C, R> fmt::Debug for Kind<P, C, R> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Kind")
            .field("name", &self.spec.name)
            .field("max_active", &self.spec.max_active)
            .field("time_limit", &self.spec.time_limit)
            .field("attempts", &self.spec.attempts)
            .field("max_steps", &self.spec.max_steps)
            .field("idempotent", &self.spec.idempotent)
            .finish()
    }
}

impl<P, C, R> Kind<P, C, R> {
    /// Declares a kind with default limits (`max_active = 2`, `time_limit = 1h`,
    /// `step_attempts = 5`).
    #[must_use]
    pub fn new(name: impl Into<String>) -> Self {
        Self {
            spec: KindSpec {
                name: name.into(),
                max_active: DEFAULT_MAX_ACTIVE,
                time_limit: DEFAULT_TIME_LIMIT,
                attempts: DEFAULT_STEP_ATTEMPTS,
                max_steps: None,
                idempotent: false,
            },
            _types: PhantomData,
        }
    }

    /// Sets how many `QUEUED` or `RUNNING` runs of this kind one client may have at once
    /// (`1..=1000`, default [`DEFAULT_MAX_ACTIVE`]).
    #[must_use]
    pub const fn max_active(mut self, n: i32) -> Self {
        self.spec.max_active = n;
        self
    }

    /// Alias for [`Self::max_active`]: maximum concurrent active runs per client.
    #[must_use]
    pub const fn max_concurrent(self, n: i32) -> Self {
        self.max_active(n)
    }

    /// Sets how long after creation an unfinished run is failed with `TIMED_OUT`
    /// (`1m..=24h`, default [`DEFAULT_TIME_LIMIT`]).
    #[must_use]
    pub const fn time_limit(mut self, duration: Duration) -> Self {
        self.spec.time_limit = duration;
        self
    }

    /// Alias for [`Self::time_limit`]: overall run timeout.
    #[must_use]
    pub const fn timeout(self, duration: Duration) -> Self {
        self.time_limit(duration)
    }

    /// Sets how many consecutive failed attempts one step may make before the run fails with
    /// `STEP_FAILED` (`1..=20`, default [`DEFAULT_STEP_ATTEMPTS`]).
    #[must_use]
    pub const fn step_attempts(mut self, n: i32) -> Self {
        self.spec.attempts = n;
        self
    }

    /// Sets an optional upper bound on committed steps (`>= 1`). When exceeded, the run fails
    /// with [`CODE_MAX_STEPS_EXCEEDED`].
    #[must_use]
    pub const fn max_steps(mut self, n: i32) -> Self {
        self.spec.max_steps = Some(n);
        self
    }

    /// Marks whether steps of this kind are declared idempotent.
    #[must_use]
    pub const fn idempotent(mut self, yes: bool) -> Self {
        self.spec.idempotent = yes;
        self
    }

    /// Returns the kind's name.
    #[must_use]
    pub fn name(&self) -> &str {
        &self.spec.name
    }

    /// Returns the configured maximum active runs per client.
    #[must_use]
    pub const fn get_max_active(&self) -> i32 {
        self.spec.max_active
    }

    /// Returns the configured time limit.
    #[must_use]
    pub const fn get_time_limit(&self) -> Duration {
        self.spec.time_limit
    }

    /// Returns the configured per-step attempt limit.
    #[must_use]
    pub const fn get_step_attempts(&self) -> i32 {
        self.spec.attempts
    }

    /// Returns the optional maximum step cap.
    #[must_use]
    pub const fn get_max_steps(&self) -> Option<i32> {
        self.spec.max_steps
    }

    /// Returns whether this kind is marked idempotent.
    #[must_use]
    pub const fn is_idempotent(&self) -> bool {
        self.spec.idempotent
    }
}

/// Progress reported by a continuing step (contract §10).
///
/// `total == 0` means the total is unknown. Optional `label` and/or JSON object `detail`
/// (at most [`MAX_PROGRESS_DETAIL_BYTES`] bytes) are stored in `progress_detail` and returned
/// by the read route; pushes carry only the numeric counts (`done`, `total`, `steps`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Progress {
    /// Count of work items completed so far (`>= 0`).
    pub done: i64,
    /// Total expected count (`>= 0`; `0` means unknown).
    pub total: i64,
    /// Optional human-readable progress label (encoded as `{"label": ...}` in `progress_detail`
    /// when `detail` is `None`).
    pub label: Option<String>,
    /// Optional application-defined JSON object detail (must be a JSON object <= 4,096 bytes).
    pub detail: Option<Value>,
}

impl Progress {
    /// Creates progress with numeric counts (`done`, `total`).
    #[must_use]
    pub const fn new(done: i64, total: i64) -> Self {
        Self {
            done,
            total,
            label: None,
            detail: None,
        }
    }

    /// Attaches a human-readable progress label.
    #[must_use]
    pub fn with_label(mut self, label: impl Into<String>) -> Self {
        self.label = Some(label.into());
        self
    }

    /// Attaches an application-defined JSON object detail.
    #[must_use]
    pub fn with_detail(mut self, detail: Value) -> Self {
        self.detail = Some(detail);
        self
    }
}

/// Large result stored in an object store (contract §11).
///
/// The step writes the object before returning `StepOutcome::Done`; the record stores this
/// reference, and the read view exposes only `contentType`, `fileName`, `bytes`, and `href`
/// (never `store` or `key`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResultObject {
    /// Object store instance name.
    pub store: String,
    /// Object key within `store` (see [`object_key`]).
    pub key: String,
    /// Optional download filename matching `[A-Za-z0-9][A-Za-z0-9._-]{0,99}`.
    pub filename: Option<String>,
    /// Optional media type (`None` uses the store's default).
    pub content_type: Option<String>,
    /// Object size in bytes (`>= 0`).
    pub bytes: i64,
}

impl ResultObject {
    /// Creates a result object reference.
    #[must_use]
    pub fn new(store: impl Into<String>, key: impl Into<String>, bytes: i64) -> Self {
        Self {
            store: store.into(),
            key: key.into(),
            filename: None,
            content_type: None,
            bytes,
        }
    }

    /// Sets the download filename.
    #[must_use]
    pub fn with_filename(mut self, filename: impl Into<String>) -> Self {
        self.filename = Some(filename.into());
        self
    }

    /// Sets the media content type.
    #[must_use]
    pub fn with_content_type(mut self, content_type: impl Into<String>) -> Self {
        self.content_type = Some(content_type.into());
        self
    }

    pub(crate) fn check(&self) -> Result<(), String> {
        if self.store.is_empty() {
            return Err("a result object needs the name of its store".to_owned());
        }
        check_key(&self.key).map_err(|e| e.to_string())?;
        if let Some(ct) = self.content_type.as_deref()
            && !ct.is_empty()
        {
            check_content_type(ct).map_err(|e| e.to_string())?;
        }
        if let Some(name) = self.filename.as_deref()
            && !name.is_empty()
            && !file_name_re().is_match(name)
        {
            return Err(
                "a result object's file name must match [A-Za-z0-9][A-Za-z0-9._-]{0,99}".to_owned(),
            );
        }
        if self.bytes < 0 {
            return Err("a result object's size cannot be negative".to_owned());
        }
        Ok(())
    }
}

/// Proposed object-store key for a run's result object: `long-runs/{client}/{run_id}/{filename}`
/// (contract §11).
///
/// Repeating a step writes the same key, keeping retries idempotent, and the client segment lets
/// client-lifecycle purge delete all results for a client using [`object_prefix`].
#[must_use]
pub fn object_key(client: &ClientId, run_id: &str, filename: &str) -> String {
    format!("{}{run_id}/{filename}", object_prefix(client))
}

/// Object-store key prefix covering every result object of `client`: `long-runs/{client}/`.
///
/// Always ends with `/` so `long-runs/c1/` never matches `long-runs/c10/...`.
#[must_use]
pub fn object_prefix(client: &ClientId) -> String {
    format!("long-runs/{client}/")
}

/// Execution context handed to a kind's step function for one bounded step (contract §6.2).
///
/// Database writes performed through `tx` commit atomically with the checkpoint (or roll back
/// together on error). Never commit or roll back `tx` inside the step function.
pub struct StepContext<'tx, P, C> {
    /// Run id (`run_<TSID>`).
    pub run_id: String,
    /// Number of steps already committed (`0` on the first step).
    pub number: i32,
    /// 1-based attempt number for this step (`1` on the first try, `2+` on retries).
    pub attempt: i32,
    /// Principal that started the run, as a fact (the step executes as the service principal).
    pub started_by: Option<PrincipalId>,
    /// Delivery context (the service principal acting for the run's client).
    pub cx: Context,
    /// Immutable parameters stored when the run started.
    pub params: P,
    /// Checkpoint from the previous committed step (`C::default()` for step 0).
    pub checkpoint: C,
    /// Whether cancellation has been requested on the run record.
    pub cancel_requested: bool,
    /// Open PostgreSQL transaction for this step's transactional work.
    pub tx: &'tx mut Tx,
}

impl<P, C> fmt::Debug for StepContext<'_, P, C> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StepContext")
            .field("run_id", &self.run_id)
            .field("number", &self.number)
            .field("attempt", &self.attempt)
            .field("started_by", &self.started_by)
            .field("cancel_requested", &self.cancel_requested)
            .finish_non_exhaustive()
    }
}

/// Decision returned by a step function (contract §6.2).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StepOutcome<C, R> {
    /// More work remains: persist `checkpoint` and `progress`, then continue (or hand over).
    Continue {
        /// Checkpoint passed to the next step.
        checkpoint: C,
        /// Latest progress snapshot.
        progress: Progress,
        /// Optional delay before the next step runs (hands over with `scheduledFor`).
        delay: Option<Duration>,
    },
    /// The run succeeded: commit `result` and optional `result_object`, transition to `SUCCEEDED`.
    Done {
        /// Small JSON result persisted on the run record.
        result: R,
        /// Optional large object-store result reference.
        result_object: Option<ResultObject>,
    },
    /// Terminal business failure (never retried): commit step transaction and transition to
    /// `FAILED` with `code` and caller-safe `message`.
    Fail {
        /// Application failure code (`UPPER_SNAKE`).
        code: ErrorCode,
        /// Caller-safe failure message.
        message: String,
    },
}

impl<C, R> StepOutcome<C, R> {
    /// Continues with `checkpoint` and `progress` immediately.
    #[must_use]
    pub const fn cont(checkpoint: C, progress: Progress) -> Self {
        Self::Continue {
            checkpoint,
            progress,
            delay: None,
        }
    }

    /// Continues with `checkpoint` and `progress` after waiting `delay`.
    #[must_use]
    pub const fn cont_after(checkpoint: C, progress: Progress, delay: Duration) -> Self {
        Self::Continue {
            checkpoint,
            progress,
            delay: Some(delay),
        }
    }

    /// Ends the run as `SUCCEEDED` with a small JSON `result`.
    #[must_use]
    pub const fn done(result: R) -> Self {
        Self::Done {
            result,
            result_object: None,
        }
    }

    /// Ends the run as `SUCCEEDED` with both a small JSON `result` and a large `result_object`.
    #[must_use]
    pub const fn done_with_object(result: R, result_object: ResultObject) -> Self {
        Self::Done {
            result,
            result_object: Some(result_object),
        }
    }

    /// Ends the run permanently as `FAILED` without retrying.
    #[must_use]
    pub fn fail(code: ErrorCode, message: impl Into<String>) -> Self {
        Self::Fail {
            code,
            message: message.into(),
        }
    }
}

/// Error returned by a step function for a transient failure that should roll back the step's
/// transaction and be retried with backoff.
pub type StepError = Box<dyn Error + Send + Sync>;

#[derive(Debug, Clone, Copy)]
pub(crate) struct SizeLimits {
    pub(crate) max_checkpoint: usize,
    pub(crate) max_result: usize,
}

/// A non-retryable programming or schema-mismatch error that fails the run immediately with a
/// framework error code.
#[derive(Debug)]
pub(crate) struct FatalStepError {
    pub(crate) code: &'static str,
    pub(crate) message: String,
}

impl fmt::Display for FatalStepError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl Error for FatalStepError {}

pub(crate) enum StepRunError {
    Fatal(FatalStepError),
    Transient(String),
}

pub(crate) enum EncodedOutcome {
    Continue {
        checkpoint: String,
        done: i64,
        total: i64,
        detail: Option<String>,
        delay: Option<Duration>,
    },
    Done {
        result: String,
        result_object: Option<ResultObject>,
    },
    Fail {
        code: String,
        message: String,
    },
}

type ErasedStepFn = Box<
    dyn for<'a> Fn(
            Context,
            &'a Record,
            &'a mut Tx,
        ) -> BoxFuture<'a, Result<EncodedOutcome, StepRunError>>
        + Send
        + Sync,
>;

pub(crate) struct RegisteredKind {
    pub(crate) spec: KindSpec,
    pub(crate) run: ErasedStepFn,
}

pub(crate) fn erase_kind<P, C, R, F>(
    kind: Kind<P, C, R>,
    step: F,
    limits: SizeLimits,
) -> RegisteredKind
where
    P: DeserializeOwned + Serialize + Send + Sync + 'static,
    C: Default + DeserializeOwned + Serialize + Send + Sync + 'static,
    R: Serialize + Send + Sync + 'static,
    F: for<'tx> Fn(StepContext<'tx, P, C>) -> BoxFuture<'tx, Result<StepOutcome<C, R>, StepError>>
        + Send
        + Sync
        + 'static,
{
    let max_steps = kind.spec.max_steps;
    RegisteredKind {
        spec: kind.spec,
        run: Box::new(move |cx, rec, tx| {
            let params_res: Result<P, _> = serde_json::from_str(&rec.params);
            let params = match params_res {
                Ok(p) => p,
                Err(e) => {
                    let err = StepRunError::Fatal(FatalStepError {
                        code: CODE_PARAMS_INVALID,
                        message: e.to_string(),
                    });
                    return Box::pin(async move { Err(err) });
                }
            };
            let checkpoint: C = match rec.checkpoint.as_deref() {
                Some(raw) => match serde_json::from_str(raw) {
                    Ok(c) => c,
                    Err(e) => {
                        let err = StepRunError::Fatal(FatalStepError {
                            code: CODE_CHECKPOINT_INVALID,
                            message: e.to_string(),
                        });
                        return Box::pin(async move { Err(err) });
                    }
                },
                None => C::default(),
            };
            let started_by = rec
                .principal
                .as_deref()
                .filter(|s| !s.is_empty())
                .and_then(|s| PrincipalId::new(s).ok());
            let step_ctx = StepContext {
                run_id: rec.id.clone(),
                number: rec.steps,
                attempt: rec.step_failures + 1,
                started_by,
                cx,
                params,
                checkpoint,
                cancel_requested: rec.cancel_at.is_some(),
                tx,
            };
            let next_steps = rec.steps + 1;
            let fut = step(step_ctx);
            Box::pin(async move {
                let outcome = fut
                    .await
                    .map_err(|e| StepRunError::Transient(e.to_string()))?;
                encode_outcome(outcome, limits, max_steps, next_steps)
            })
        }),
    }
}

fn encode_outcome<C: Serialize, R: Serialize>(
    outcome: StepOutcome<C, R>,
    limits: SizeLimits,
    max_steps: Option<i32>,
    next_steps: i32,
) -> Result<EncodedOutcome, StepRunError> {
    match outcome {
        StepOutcome::Continue {
            checkpoint,
            progress,
            delay,
        } => {
            if let Some(cap) = max_steps
                && next_steps >= cap
            {
                return Err(StepRunError::Fatal(FatalStepError {
                    code: CODE_MAX_STEPS_EXCEEDED,
                    message: format!("run reached max_steps limit ({cap})"),
                }));
            }
            let text = encode_canonical_json(&checkpoint).map_err(|e| {
                StepRunError::Fatal(FatalStepError {
                    code: CODE_CHECKPOINT_INVALID,
                    message: e,
                })
            })?;
            if text.len() > limits.max_checkpoint {
                return Err(StepRunError::Fatal(FatalStepError {
                    code: CODE_CHECKPOINT_TOO_LARGE,
                    message: format!(
                        "the checkpoint is {} bytes, more than {} (longrun.max-checkpoint-bytes)",
                        text.len(),
                        limits.max_checkpoint
                    ),
                }));
            }
            if progress.done < 0 || progress.total < 0 {
                return Err(StepRunError::Fatal(FatalStepError {
                    code: CODE_PROGRESS_INVALID,
                    message: "a progress count cannot be negative".to_owned(),
                }));
            }
            let detail = encode_progress_detail(progress.detail, progress.label).map_err(|e| {
                StepRunError::Fatal(FatalStepError {
                    code: CODE_PROGRESS_INVALID,
                    message: e,
                })
            })?;
            Ok(EncodedOutcome::Continue {
                checkpoint: text,
                done: progress.done,
                total: progress.total,
                detail,
                delay,
            })
        }
        StepOutcome::Done {
            result,
            result_object,
        } => {
            let text = encode_canonical_json(&result).map_err(|e| {
                StepRunError::Fatal(FatalStepError {
                    code: CODE_RESULT_INVALID,
                    message: e,
                })
            })?;
            if text.len() > limits.max_result {
                return Err(StepRunError::Fatal(FatalStepError {
                    code: CODE_RESULT_TOO_LARGE,
                    message: format!(
                        "the result is {} bytes, more than {} (longrun.max-result-bytes)",
                        text.len(),
                        limits.max_result
                    ),
                }));
            }
            if let Some(ref obj) = result_object {
                obj.check().map_err(|e| {
                    StepRunError::Fatal(FatalStepError {
                        code: CODE_RESULT_INVALID,
                        message: e,
                    })
                })?;
            }
            Ok(EncodedOutcome::Done {
                result: text,
                result_object,
            })
        }
        StepOutcome::Fail { code, message } => Ok(EncodedOutcome::Fail {
            code: code.as_str().to_owned(),
            message,
        }),
    }
}

fn encode_progress_detail(
    detail: Option<Value>,
    label: Option<String>,
) -> Result<Option<String>, String> {
    let val = match (detail, label) {
        (None, None) => return Ok(None),
        (None, Some(lbl)) => {
            let mut m = Map::new();
            m.insert("label".to_owned(), Value::String(lbl));
            Value::Object(m)
        }
        (Some(mut v), Some(lbl)) => {
            let Some(obj) = v.as_object_mut() else {
                return Err("the progress detail must be a JSON object".to_owned());
            };
            obj.entry("label".to_owned())
                .or_insert_with(|| Value::String(lbl));
            v
        }
        (Some(v), None) => {
            if !v.is_object() {
                return Err("the progress detail must be a JSON object".to_owned());
            }
            v
        }
    };
    let text = encode_canonical_value(&val)?;
    if text.len() > MAX_PROGRESS_DETAIL_BYTES {
        return Err(format!(
            "the progress detail is {} bytes, more than {MAX_PROGRESS_DETAIL_BYTES}",
            text.len()
        ));
    }
    Ok(Some(text))
}

/// Encodes a serializable value to deterministic, key-sorted JSON.
pub(crate) fn encode_canonical_json<T: Serialize>(value: &T) -> Result<String, String> {
    let v = serde_json::to_value(value).map_err(|e| e.to_string())?;
    encode_canonical_value(&v)
}

fn encode_canonical_value(v: &Value) -> Result<String, String> {
    let sorted = sort_json(v);
    serde_json::to_string(&sorted).map_err(|e| e.to_string())
}

fn sort_json(v: &Value) -> Value {
    match v {
        Value::Object(map) => {
            let sorted: BTreeMap<&String, Value> =
                map.iter().map(|(k, val)| (k, sort_json(val))).collect();
            let mut out = Map::with_capacity(sorted.len());
            for (k, val) in sorted {
                out.insert(k.clone(), val);
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(sort_json).collect()),
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => v.clone(),
    }
}
