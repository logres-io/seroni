//! Lifecycle hooks, retention accounting (`Kept`), export file writers, and hook outcomes
//! (`docs/contracts/tenant-lifecycle.md` §§6, 9.2, 9.4).

use std::error::Error;
use std::fmt;
use std::io::Cursor;
use std::mem;
use std::sync::{Arc, Mutex, OnceLock, PoisonError};

use jiff::Timestamp;
use regex::Regex;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use seroni_core::{BoxFuture, ClientId, Context, Problem, StartupError};
use seroni_db::Tx;
use seroni_objectstore::{ObjectStore, ObjectStoreError, WriteStreamOptions, write_stream};
use seroni_openapi_derive::ApiSchema;
use seroni_usecase::ErrorCode;
use sha2::{Digest, Sha256};

use crate::module::MODULE_ID;
use crate::state::Client;

/// Lifecycle hook point (contract §6).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum HookPoint {
    /// Runs in `ONBOARDING` in registration order; client is not `ACTIVE` until all finish.
    OnOnboard,
    /// Runs after `SUSPENDED` is written, in registration order.
    OnSuspend,
    /// Runs after returning to `ACTIVE`, in registration order.
    OnResume,
    /// Runs in a `client-export` run, in registration order.
    OnExport,
    /// Runs at the start of a purge while the data key still opens sealed fields, in registration order.
    BeforeErase,
    /// Runs in a purge after key destruction, in **reverse** registration order.
    OnPurge,
}

impl HookPoint {
    /// Wire/proof string representation matching Go (`on-onboard`, `on-purge`, etc.).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::OnOnboard => "on-onboard",
            Self::OnSuspend => "on-suspend",
            Self::OnResume => "on-resume",
            Self::OnExport => "on-export",
            Self::BeforeErase => "before-erase",
            Self::OnPurge => "on-purge",
        }
    }
}

impl fmt::Display for HookPoint {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

pub(crate) fn hook_name_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "constant regex")]
        Regex::new(r"^[a-z][a-z0-9-]{0,62}$").expect("valid hook name regex")
    })
}

pub(crate) fn export_file_name_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "constant regex")]
        Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$").expect("valid export filename regex")
    })
}

/// Rows legally retained by a purge hook (contract §9.4).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Kept {
    /// Number of rows retained (`>= 0`).
    pub count: i64,
    /// Short label naming the legal basis (e.g. `"invoices-7y"`).
    pub basis: String,
    /// Retention expiry instant.
    #[serde(with = "seroni_core::instant_serde")]
    pub until: Timestamp,
}

impl Kept {
    /// Creates a retention accounting record for a purge hook.
    #[must_use]
    pub fn new(count: i64, basis: impl Into<String>, until: Timestamp) -> Self {
        Self {
            count,
            basis: basis.into(),
            until,
        }
    }
}

/// Summary of what one hook (or built-in purge unit) did, recorded on the run result and purge proof.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[serde(rename_all = "camelCase")]
pub struct HookCount {
    /// Hook or unit name.
    pub name: String,
    /// Hook point or unit category (`on-purge`, `key`, `framework`, `objects`, ...).
    pub point: String,
    /// Count reported by the hook (for purge hooks, rows deleted).
    pub count: i64,
    /// Rows legally kept (purge hooks only).
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub kept: i64,
    /// Legal basis label for kept rows.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub basis: String,
    /// Retention expiry for kept rows.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "seroni_core::instant_serde::option"
    )]
    pub until: Option<Timestamp>,
    /// Remaining rows observed after deletion.
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub remaining: i64,
}

#[expect(
    clippy::trivially_copy_pass_by_ref,
    reason = "serde skip_serializing_if requires &T"
)]
const fn is_zero_i64(v: &i64) -> bool {
    *v == 0
}

/// Decision returned by a lifecycle hook step.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HookOutcome<C> {
    /// More work remains; persist `next` as the hook's checkpoint and continue.
    Continue(C),
    /// Hook finished its work.
    Done {
        /// Rows processed (for purge hooks, rows deleted).
        count: i64,
        /// Optional retention accounting (valid on `on_purge` hooks only).
        kept: Option<Kept>,
        /// Remaining rows counted after deletion (valid on `on_purge` hooks only).
        remaining: i64,
    },
    /// Terminal business failure (never retried).
    Fail {
        /// Machine-readable error code recorded on `fw_clients.failure_code`.
        code: ErrorCode,
        /// Caller/operator-safe message recorded on the long run (no customer data).
        message: String,
    },
}

impl<C> HookOutcome<C> {
    /// Continues with `next` as the checkpoint for the hook's next step.
    #[must_use]
    pub const fn cont(next: C) -> Self {
        Self::Continue(next)
    }

    /// Completes the hook with `count` items processed/deleted.
    #[must_use]
    pub const fn done(count: i64) -> Self {
        Self::Done {
            count,
            kept: None,
            remaining: 0,
        }
    }

    /// Fails the transition permanently with `code` and `message`.
    #[must_use]
    pub fn fail(code: ErrorCode, message: impl Into<String>) -> Self {
        Self::Fail {
            code,
            message: message.into(),
        }
    }

    /// Attaches retention accounting (`Kept`) to a purge hook's `Done` outcome.
    #[must_use]
    pub fn with_kept(mut self, kept: Kept) -> Self {
        if let Self::Done { kept: slot, .. } = &mut self {
            *slot = Some(kept);
        }
        self
    }

    /// Convenience for [`Self::with_kept`].
    #[must_use]
    pub fn kept(self, count: i64, basis: impl Into<String>, until: Timestamp) -> Self {
        self.with_kept(Kept::new(count, basis, until))
    }

    /// Records how many rows of the client remain after deletion (purge hooks only).
    ///
    /// A remainder exceeding `kept.count` fails the purge run with `PURGE_INCOMPLETE`.
    #[must_use]
    pub const fn remaining(mut self, count: i64) -> Self {
        if let Self::Done { remaining, .. } = &mut self {
            *remaining = count;
        }
        self
    }
}

/// Execution context passed to a lifecycle hook step (contract §6).
///
/// Writes performed through `tx` commit atomically with the checkpoint. Delete and read strictly
/// by `cx.client()`, never by anything stored in `checkpoint`.
pub struct HookStep<'tx, C> {
    /// Client's registry row read in the step's transaction.
    pub client: Client,
    /// Service context scoped to the client concerned.
    pub cx: Context,
    /// Open PostgreSQL transaction for this step's work.
    pub tx: &'tx mut Tx,
    /// Checkpoint persisted by the previous step (`C::default()` on the first step).
    pub checkpoint: C,
    /// `true` on this hook's first step in this run.
    pub first: bool,
    /// Long-run id (or `"static"` for in-process static client onboarding).
    pub run_id: String,
    /// 1-based step number within the run.
    pub number: i32,
}

impl<C> fmt::Debug for HookStep<'_, C> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HookStep")
            .field("client", &self.client.code)
            .field("first", &self.first)
            .field("run_id", &self.run_id)
            .field("number", &self.number)
            .finish_non_exhaustive()
    }
}

/// One file written by an export hook, recorded in `manifest.json` (contract §9.2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[serde(rename_all = "camelCase")]
pub struct ExportFile {
    /// Name of the export hook that wrote this file.
    pub hook: String,
    /// File name within the hook's export directory.
    pub name: String,
    /// Object store key (`clients/{client}/exports/{run}/{hook}/{name}`).
    pub key: String,
    /// Media type, if provided.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub content_type: String,
    /// Byte length.
    pub bytes: i64,
    /// Lowercase hex SHA-256 digest of the file's bytes.
    pub sha256: String,
}

/// Export `manifest.json` written at the end of a `client-export` run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    /// Client code.
    pub client: String,
    /// Export long-run id.
    pub run: String,
    /// When the manifest was created.
    #[serde(with = "seroni_core::instant_serde")]
    pub created_at: Timestamp,
    /// Exported files.
    pub files: Vec<ExportFile>,
}

/// File writer handed to an `on_export` hook step.
#[derive(Clone)]
pub struct ExportFiles {
    store: Arc<dyn ObjectStore>,
    client: ClientId,
    run_id: String,
    hook: String,
    written: Arc<Mutex<Vec<ExportFile>>>,
}

impl fmt::Debug for ExportFiles {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ExportFiles")
            .field("client", &self.client)
            .field("run_id", &self.run_id)
            .field("hook", &self.hook)
            .finish_non_exhaustive()
    }
}

impl ExportFiles {
    pub(crate) fn new(
        store: Arc<dyn ObjectStore>,
        client: ClientId,
        run_id: String,
        hook: String,
    ) -> Self {
        Self {
            store,
            client,
            run_id,
            hook,
            written: Arc::new(Mutex::new(Vec::new())),
        }
    }

    /// Writes one export file under `clients/{client}/exports/{run}/{hook}/{name}`, recording its
    /// size and SHA-256 digest for `manifest.json`.
    ///
    /// Repeating a step overwrites the same key idempotently.
    ///
    /// # Errors
    ///
    /// Returns an error if `name` is invalid (or `"manifest.json"`), or if writing to the object
    /// store fails.
    pub async fn write(
        &self,
        name: &str,
        content_type: &str,
        content: &[u8],
    ) -> Result<ExportFile, ObjectStoreError> {
        if !export_file_name_re().is_match(name) || name == "manifest.json" {
            return Err(ObjectStoreError::Argument(
                "clientlifecycle: an export file's name must match \
                 [A-Za-z0-9][A-Za-z0-9._-]{0,99} and not be manifest.json"
                    .to_owned(),
            ));
        }
        let key = format!(
            "clients/{}/exports/{}/{}/{name}",
            self.client, self.run_id, self.hook
        );
        let digest = hex::encode(Sha256::digest(content));
        let bytes = i64::try_from(content.len()).unwrap_or(i64::MAX);

        let stream_opts = WriteStreamOptions::new()
            .with_content_type(content_type)
            .with_size(u64::try_from(content.len()).unwrap_or(u64::MAX));
        let cursor = Cursor::new(content.to_vec());
        match write_stream(self.store.as_ref(), &key, Box::pin(cursor), stream_opts).await {
            Ok(()) => {}
            Err(ObjectStoreError::Unsupported(_)) => {
                self.store.put_object(&key, content, content_type).await?;
            }
            Err(err) => return Err(err),
        }

        let file = ExportFile {
            hook: self.hook.clone(),
            name: name.to_owned(),
            key: key.clone(),
            content_type: content_type.to_owned(),
            bytes,
            sha256: digest,
        };
        let mut guard = self.written.lock().unwrap_or_else(PoisonError::into_inner);
        guard.retain(|e| e.key != key);
        guard.push(file.clone());
        Ok(file)
    }

    pub(crate) fn take_written(&self) -> Vec<ExportFile> {
        let mut guard = self.written.lock().unwrap_or_else(PoisonError::into_inner);
        mem::take(&mut *guard)
    }
}

/// Execution context passed to an `on_export` hook step.
pub struct ExportStep<'tx, C> {
    /// Core hook step fields (`client`, `cx`, `tx`, `checkpoint`, `first`, `run_id`, `number`).
    pub step: HookStep<'tx, C>,
    /// Export file writer for this hook and run.
    pub files: ExportFiles,
}

impl<C> fmt::Debug for ExportStep<'_, C> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ExportStep")
            .field("step", &self.step)
            .field("files", &self.files)
            .finish()
    }
}

impl<C> ExportStep<'_, C> {
    /// Convenience forwarding to [`ExportFiles::write`].
    ///
    /// # Errors
    ///
    /// Returns [`ObjectStoreError`] on invalid name or object store failure.
    pub async fn write(
        &self,
        name: &str,
        content_type: &str,
        content: &[u8],
    ) -> Result<ExportFile, ObjectStoreError> {
        self.files.write(name, content_type, content).await
    }
}

/// Error returned by a hook step for a transient failure that should roll back and be retried.
pub type HookError = Box<dyn Error + Send + Sync>;

pub(crate) enum HookCallError {
    Fatal { code: &'static str, message: String },
    Transient(String),
}

pub(crate) enum ErasedHookOutcome {
    Continue(String),
    Done(HookCount),
    Fail { code: String, message: String },
}

pub(crate) struct HookInput<'tx> {
    pub(crate) client: Client,
    pub(crate) cx: Context,
    pub(crate) tx: &'tx mut Tx,
    pub(crate) checkpoint: Option<String>,
    pub(crate) run_id: String,
    pub(crate) number: i32,
    pub(crate) files: Option<ExportFiles>,
}

type ErasedHookFn = Box<
    dyn for<'tx> Fn(HookInput<'tx>) -> BoxFuture<'tx, Result<ErasedHookOutcome, HookCallError>>
        + Send
        + Sync,
>;

pub(crate) struct RegisteredHook {
    pub(crate) name: String,
    pub(crate) point: HookPoint,
    run: ErasedHookFn,
}

impl RegisteredHook {
    pub(crate) async fn call<'tx>(
        &self,
        input: HookInput<'tx>,
    ) -> Result<ErasedHookOutcome, HookCallError> {
        let out = (self.run)(input).await?;
        if let ErasedHookOutcome::Done(mut count) = out {
            if (count.kept != 0 || count.remaining != 0 || !count.basis.is_empty())
                && self.point != HookPoint::OnPurge
            {
                return Err(HookCallError::Fatal {
                    code: "OUTCOME_INVALID",
                    message: "only a purge hook may say what it kept or what is left".to_owned(),
                });
            }
            count.name.clone_from(&self.name);
            count.point = self.point.as_str().to_owned();
            return Ok(ErasedHookOutcome::Done(count));
        }
        Ok(out)
    }
}

pub(crate) fn erase_step_hook<C, F>(name: String, point: HookPoint, func: F) -> RegisteredHook
where
    C: Default + DeserializeOwned + Serialize + Send + Sync + 'static,
    F: for<'tx> Fn(HookStep<'tx, C>) -> BoxFuture<'tx, Result<HookOutcome<C>, HookError>>
        + Send
        + Sync
        + 'static,
{
    let func = Arc::new(func);
    RegisteredHook {
        name,
        point,
        run: Box::new(move |input: HookInput<'_>| {
            let func = Arc::clone(&func);
            Box::pin(async move {
                let first = input.checkpoint.is_none();
                let checkpoint: C = match input.checkpoint {
                    Some(raw) => serde_json::from_str(&raw).map_err(|e| HookCallError::Fatal {
                        code: "CHECKPOINT_INVALID",
                        message: e.to_string(),
                    })?,
                    None => C::default(),
                };
                let step = HookStep {
                    client: input.client,
                    cx: input.cx,
                    tx: input.tx,
                    checkpoint,
                    first,
                    run_id: input.run_id,
                    number: input.number,
                };
                let outcome = func(step)
                    .await
                    .map_err(|e| HookCallError::Transient(e.to_string()))?;
                encode_outcome(outcome)
            })
        }),
    }
}

pub(crate) fn erase_export_hook<C, F>(name: String, func: F) -> RegisteredHook
where
    C: Default + DeserializeOwned + Serialize + Send + Sync + 'static,
    F: for<'tx> Fn(ExportStep<'tx, C>) -> BoxFuture<'tx, Result<HookOutcome<C>, HookError>>
        + Send
        + Sync
        + 'static,
{
    let func = Arc::new(func);
    RegisteredHook {
        name,
        point: HookPoint::OnExport,
        run: Box::new(move |input: HookInput<'_>| {
            let func = Arc::clone(&func);
            Box::pin(async move {
                let Some(files) = input.files else {
                    return Err(HookCallError::Fatal {
                        code: "OUTCOME_INVALID",
                        message: "export hook invoked without export file writer".to_owned(),
                    });
                };
                let first = input.checkpoint.is_none();
                let checkpoint: C = match input.checkpoint {
                    Some(raw) => serde_json::from_str(&raw).map_err(|e| HookCallError::Fatal {
                        code: "CHECKPOINT_INVALID",
                        message: e.to_string(),
                    })?,
                    None => C::default(),
                };
                let step = ExportStep {
                    step: HookStep {
                        client: input.client,
                        cx: input.cx,
                        tx: input.tx,
                        checkpoint,
                        first,
                        run_id: input.run_id,
                        number: input.number,
                    },
                    files,
                };
                let outcome = func(step)
                    .await
                    .map_err(|e| HookCallError::Transient(e.to_string()))?;
                encode_outcome(outcome)
            })
        }),
    }
}

fn encode_outcome<C: Serialize>(
    outcome: HookOutcome<C>,
) -> Result<ErasedHookOutcome, HookCallError> {
    match outcome {
        HookOutcome::Continue(next) => {
            let json = serde_json::to_string(&next).map_err(|e| HookCallError::Fatal {
                code: "CHECKPOINT_INVALID",
                message: e.to_string(),
            })?;
            Ok(ErasedHookOutcome::Continue(json))
        }
        HookOutcome::Done {
            count,
            kept,
            remaining,
        } => {
            if count < 0 || remaining < 0 {
                return Err(HookCallError::Fatal {
                    code: "OUTCOME_INVALID",
                    message: "a count cannot be negative".to_owned(),
                });
            }
            let (kept_count, basis, until) = match kept {
                Some(k) => {
                    if k.count < 0 {
                        return Err(HookCallError::Fatal {
                            code: "OUTCOME_INVALID",
                            message: "a count cannot be negative".to_owned(),
                        });
                    }
                    if k.count > 0 && k.basis.trim().is_empty() {
                        return Err(HookCallError::Fatal {
                            code: "OUTCOME_INVALID",
                            message: "kept rows need a basis and a date".to_owned(),
                        });
                    }
                    (k.count, k.basis, Some(k.until))
                }
                None => (0, String::new(), None),
            };
            Ok(ErasedHookOutcome::Done(HookCount {
                name: String::new(),
                point: String::new(),
                count,
                kept: kept_count,
                basis,
                until,
                remaining,
            }))
        }
        HookOutcome::Fail { code, message } => Ok(ErasedHookOutcome::Fail {
            code: code.as_str().to_owned(),
            message,
        }),
    }
}

pub(crate) fn hook_problem(point: HookPoint, name: &str, msg: impl Into<String>) -> StartupError {
    let key = format!("{point} {name}");
    StartupError::new(vec![Problem::new(
        Some(MODULE_ID.as_str()),
        Some(key.as_str()),
        msg.into(),
    )])
}
