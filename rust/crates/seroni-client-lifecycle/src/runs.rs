//! Long-run orchestration for lifecycle transitions (`client-lifecycle`) and client exports
//! (`client-export`), purge units, and module dispatch jobs
//! (`docs/contracts/tenant-lifecycle.md` §§6, 9.2, 9.4).

use std::io::Error as IoError;
use std::mem::take;
use std::sync::Arc;
use std::time::Duration;

use jiff::Timestamp;
use serde::{Deserialize, Serialize};
use seroni_core::{ClientId, Context};
use seroni_db::Tx;
use seroni_longrun::{Kind, Progress, StepContext, StepError, StepOutcome, object_prefix};
use seroni_objectstore::{
    ListOptions, ObjectStore, ObjectStoreError, ObjectStores, list as store_list,
};
use seroni_usecase::{DispatchJob, ErrorCode};
use sqlx::Row;

use crate::hooks::{
    ErasedHookOutcome, ExportFile, ExportFiles, HookCallError, HookCount, HookInput, HookPoint,
    Manifest, RegisteredHook,
};
use crate::module::{ClientRegistry, PurgePrefix, check_prefix};
use crate::state::{
    Client, TRANSITION_ONBOARD, TRANSITION_PURGE, TRANSITION_RESUME, TRANSITION_SUSPEND,
};
use crate::store::{read_row, update_row};
use crate::usecases::FinishCommand;

/// Long-run kind name for lifecycle transitions (`client-lifecycle`).
pub const TRANSITION_KIND_NAME: &str = "client-lifecycle";
/// Long-run kind name for client exports (`client-export`).
pub const EXPORT_KIND_NAME: &str = "client-export";

/// How long after a key is destroyed the platform's backups may still hold it (30 days;
/// data protection ruling 5).
pub const KEY_ERASURE_WAIT: Duration = Duration::from_secs(30 * 24 * 3600);

/// Batch size for row and object-store deletions per purge step.
const BATCH_SIZE: i64 = 1_000;
const BATCH_SIZE_USIZE: usize = 1_000;

/// Module dispatch job kind: purge durable timer.
pub const JOB_PURGE: &str = "purge";
/// Module dispatch job kind: clean up export objects of a cancelled offboarding.
pub const JOB_CLEANUP: &str = "cleanup";
/// Module dispatch job kind: report a completed purge to the platform.
pub const JOB_REPORT: &str = "report";

/// Payload of a dispatch job sent to the module's own `client-lifecycle` endpoint.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LifecycleJob {
    /// Job kind (`purge`, `cleanup`, or `report`).
    pub kind: String,
    /// Platform offboarding id (`cof_...`), when applicable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offboarding_id: Option<String>,
    /// Proof id (`cpg_...`) for `report` jobs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proof_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TransitionParams {
    pub(crate) transition: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) offboarding_id: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TransitionCheckpoint {
    /// The keys of the units done, so that a new version with other hooks, whose list has other
    /// indexes, can take over in the middle.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) done: Vec<String>,
    /// How many they are, for a replica of a version that kept an index only.
    #[serde(default)]
    pub(crate) unit: usize,
    /// The key of the unit that `inner`, `counted` and `after` belong to.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub(crate) at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) inner: Option<String>,
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub(crate) counted: i64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub(crate) after: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) hooks: Vec<HookCount>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "seroni_core::instant_serde::option"
    )]
    pub(crate) key_destroyed_at: Option<Timestamp>,
}

impl TransitionCheckpoint {
    /// Finds the unit to work on: the first whose key is not among those done. What the checkpoint
    /// holds of a unit that is not this one is dropped: that one begins again.
    fn take_up(&mut self, keys: &[String]) -> Option<usize> {
        if self.done.is_empty() {
            // written by a version that kept an index: the counts name the units done
            self.done = self
                .hooks
                .iter()
                .map(|h| unit_key(&h.point, &h.name))
                .collect();
        }
        let index = keys.iter().position(|k| !self.done.contains(k))?;
        if self.at != keys[index] {
            if !self.at.is_empty() {
                self.inner = None;
                self.counted = 0;
                self.after.clear();
            }
            self.at.clone_from(&keys[index]);
        }
        Some(index)
    }

    /// The unit under way is done.
    fn finished(&mut self, count: HookCount) {
        self.hooks.push(count);
        self.done.push(take(&mut self.at));
        self.unit = self.done.len();
        self.inner = None;
        self.counted = 0;
        self.after.clear();
    }
}

fn unit_key(point: &str, name: &str) -> String {
    format!("{point} {name}")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TransitionResult {
    pub(crate) hooks: Vec<HookCount>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExportParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) offboarding_id: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExportCheckpoint {
    /// The names of the hooks done, how many they are, and the one that `inner` belongs to.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) done: Vec<String>,
    #[serde(default)]
    pub(crate) hook: usize,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub(crate) at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) inner: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) files: Vec<ExportFile>,
}

impl ExportCheckpoint {
    /// Finds the hook to call: the first that is not done.
    fn take_up(&mut self, names: &[String]) -> Option<usize> {
        if self.done.is_empty() {
            // written by a version that kept an index
            self.done = names.iter().take(self.hook).cloned().collect();
        }
        let index = names.iter().position(|n| !self.done.contains(n))?;
        if self.at != names[index] {
            if !self.at.is_empty() {
                self.inner = None;
            }
            self.at.clone_from(&names[index]);
        }
        Some(index)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExportResult {
    pub(crate) manifest: String,
    pub(crate) files: usize,
    pub(crate) bytes: i64,
}

#[expect(
    clippy::trivially_copy_pass_by_ref,
    reason = "serde skip_serializing_if requires &T"
)]
const fn is_zero_i64(v: &i64) -> bool {
    *v == 0
}

pub(crate) fn transition_kind() -> Kind<TransitionParams, TransitionCheckpoint, TransitionResult> {
    Kind::new(TRANSITION_KIND_NAME)
        .max_active(2)
        .time_limit(Duration::from_secs(24 * 3600))
}

pub(crate) fn export_kind() -> Kind<ExportParams, ExportCheckpoint, ExportResult> {
    Kind::new(EXPORT_KIND_NAME)
        .max_active(3)
        .time_limit(Duration::from_secs(24 * 3600))
}

#[derive(Clone, Copy)]
struct FrameworkTable {
    name: &'static str,
    delete_sql: &'static str,
}

const FRAMEWORK_TABLES: &[FrameworkTable] = &[
    FrameworkTable {
        name: "fw_long_runs",
        delete_sql: "DELETE FROM fw_long_runs WHERE id IN \
            (SELECT id FROM fw_long_runs WHERE client_id = $1 AND id <> $2 LIMIT 1000)",
    },
    FrameworkTable {
        name: "fw_client_settings",
        delete_sql: "DELETE FROM fw_client_settings WHERE client_id = $1 AND $2 <> ''",
    },
    FrameworkTable {
        name: "fw_feature_flag_overrides",
        delete_sql: "DELETE FROM fw_feature_flag_overrides WHERE ctid IN \
            (SELECT ctid FROM fw_feature_flag_overrides WHERE client_id = $1 AND $2 <> '' LIMIT 1000)",
    },
    FrameworkTable {
        name: "fw_document_links",
        delete_sql: "DELETE FROM fw_document_links WHERE id IN \
            (SELECT id FROM fw_document_links WHERE client_id = $1 AND $2 <> '' LIMIT 1000)",
    },
    FrameworkTable {
        name: "fw_idempotency_keys",
        delete_sql: "DELETE FROM fw_idempotency_keys WHERE ctid IN \
            (SELECT ctid FROM fw_idempotency_keys WHERE client_id = $1 AND $2 <> '' LIMIT 1000)",
    },
];

/// Returns the framework tables whose per-client rows are deleted by a purge (contract §9.4 step 6).
#[must_use]
pub fn framework_tables() -> Vec<&'static str> {
    FRAMEWORK_TABLES.iter().map(|t| t.name).collect()
}

pub(crate) fn export_prefix(client: &ClientId) -> String {
    format!("clients/{client}/exports/")
}

pub(crate) fn manifest_key(client: &ClientId, run_id: &str) -> String {
    format!("clients/{client}/exports/{run_id}/manifest.json")
}

enum WorkUnit {
    Hook(Arc<RegisteredHook>),
    DestroyKey,
    RunObjects,
    RunPrefix(String),
    Table(FrameworkTable),
    Prefix(PurgePrefix),
}

impl WorkUnit {
    /// Names the unit in a checkpoint: the point and name of its count, and for a prefix also the
    /// prefix, because a store can have several.
    fn key(&self, client: &ClientId) -> String {
        match self {
            Self::Hook(h) => unit_key(h.point.as_str(), &h.name),
            Self::DestroyKey => unit_key("key", "data-key"),
            Self::RunObjects => unit_key("framework", "fw_long_runs:objects"),
            Self::RunPrefix(store) => unit_key("objects", &format!("long-runs:{store}")),
            Self::Table(t) => unit_key("framework", t.name),
            Self::Prefix(p) => unit_key(
                "objects",
                &format!("objects:{} {}", p.store, (p.of)(client)),
            ),
        }
    }
}

fn error_code_or_hook_failed(code: &str) -> ErrorCode {
    if !code.is_empty()
        && code
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
        && code.as_bytes()[0].is_ascii_uppercase()
    {
        ErrorCode::parse(code).unwrap_or_else(|_| ErrorCode::of("HOOK_FAILED"))
    } else {
        ErrorCode::of("HOOK_FAILED")
    }
}

fn step_err(msg: impl Into<String>) -> StepError {
    Box::new(IoError::other(msg.into()))
}

impl ClientRegistry {
    fn result_stores(&self) -> Option<ObjectStores> {
        if let Some(s) = self.inner.runs.object_stores() {
            return Some(s.clone());
        }
        self.inner.stores.clone()
    }

    fn units_of(&self, transition: &str) -> Vec<WorkUnit> {
        let mut out = Vec::new();
        match transition {
            TRANSITION_ONBOARD => {
                for h in self.inner.hooks_at(HookPoint::OnOnboard) {
                    out.push(WorkUnit::Hook(h));
                }
            }
            TRANSITION_SUSPEND => {
                for h in self.inner.hooks_at(HookPoint::OnSuspend) {
                    out.push(WorkUnit::Hook(h));
                }
            }
            TRANSITION_RESUME => {
                for h in self.inner.hooks_at(HookPoint::OnResume) {
                    out.push(WorkUnit::Hook(h));
                }
            }
            TRANSITION_PURGE => {
                for h in self.inner.hooks_at(HookPoint::BeforeErase) {
                    out.push(WorkUnit::Hook(h));
                }
                if self.inner.protector.is_some() {
                    out.push(WorkUnit::DestroyKey);
                }
                for h in self.inner.hooks_at(HookPoint::OnPurge) {
                    out.push(WorkUnit::Hook(h));
                }
                out.push(WorkUnit::RunObjects);
                if let Some(stores) = self.result_stores() {
                    for name in stores.names() {
                        out.push(WorkUnit::RunPrefix(name.to_owned()));
                    }
                }
                for &t in FRAMEWORK_TABLES {
                    out.push(WorkUnit::Table(t));
                }
                for p in &self.inner.prefixes {
                    out.push(WorkUnit::Prefix(p.clone()));
                }
                if let Some(ref store) = self.inner.export_store {
                    out.push(WorkUnit::Prefix(PurgePrefix {
                        store: store.clone(),
                        of: Arc::new(export_prefix),
                    }));
                }
            }
            _ => {}
        }
        out
    }

    pub(crate) async fn transition_step(
        &self,
        step: StepContext<'_, TransitionParams, TransitionCheckpoint>,
    ) -> Result<StepOutcome<TransitionCheckpoint, TransitionResult>, StepError> {
        let loaded = read_row(step.tx.conn(), step.cx.client())
            .await
            .map_err(step_err)?;
        let Some((row, version)) = loaded else {
            return Ok(StepOutcome::done(TransitionResult { hooks: Vec::new() }));
        };
        if row.run_id.as_deref() != Some(step.run_id.as_str()) {
            return Ok(StepOutcome::done(TransitionResult { hooks: Vec::new() }));
        }

        let mut cp = step.checkpoint;
        let units = self.units_of(&step.params.transition);
        let keys: Vec<String> = units.iter().map(|u| u.key(step.cx.client())).collect();
        let next = cp.take_up(&keys);
        let total = i64::try_from(units.len()).unwrap_or(i64::MAX);
        let progress =
            |done: usize| Progress::new(i64::try_from(done).unwrap_or(i64::MAX).min(total), total);

        let Some(next) = next else {
            return self
                .finish_run(
                    &step.cx,
                    &step.run_id,
                    &step.params.transition,
                    row,
                    version,
                    cp,
                    step.tx,
                )
                .await;
        };

        let advance = |mut cp: TransitionCheckpoint, count: HookCount| {
            cp.finished(count);
            let p = progress(cp.done.len());
            StepOutcome::cont(cp, p)
        };

        match &units[next] {
            WorkUnit::Hook(hook) => {
                let res = hook
                    .call(HookInput {
                        client: row,
                        cx: step.cx.clone(),
                        tx: step.tx,
                        checkpoint: cp.inner.clone(),
                        run_id: step.run_id.clone(),
                        number: step.number + 1,
                        files: None,
                    })
                    .await;
                match res {
                    Err(HookCallError::Fatal { code, .. }) => Ok(StepOutcome::fail(
                        error_code_or_hook_failed(code),
                        "The client's transition could not be completed.",
                    )),
                    Err(HookCallError::Transient(msg)) => Err(step_err(msg)),
                    Ok(ErasedHookOutcome::Continue(next_inner)) => {
                        cp.inner = Some(next_inner);
                        let p = progress(cp.done.len());
                        Ok(StepOutcome::cont(cp, p))
                    }
                    Ok(ErasedHookOutcome::Fail { code, message }) => {
                        Ok(StepOutcome::fail(error_code_or_hook_failed(&code), message))
                    }
                    Ok(ErasedHookOutcome::Done(count)) => {
                        if count.remaining > count.kept {
                            return Ok(StepOutcome::fail(
                                ErrorCode::of("PURGE_INCOMPLETE"),
                                "A purge hook left rows it did not account for as kept.",
                            ));
                        }
                        Ok(advance(cp, count))
                    }
                }
            }
            WorkUnit::DestroyKey => {
                let Some(ref protector) = self.inner.protector else {
                    return Ok(advance(
                        cp,
                        HookCount {
                            name: "data-key".to_owned(),
                            point: "key".to_owned(),
                            count: 0,
                            kept: 0,
                            basis: String::new(),
                            until: None,
                            remaining: 0,
                        },
                    ));
                };
                let erasure = protector
                    .destroy(&step.cx, None)
                    .await
                    .map_err(|e| step_err(e.to_string()))?;
                cp.key_destroyed_at = erasure.at.or_else(|| Some(self.inner.clock.now()));
                Ok(advance(
                    cp,
                    HookCount {
                        name: "data-key".to_owned(),
                        point: "key".to_owned(),
                        count: 1,
                        kept: 0,
                        basis: String::new(),
                        until: None,
                        remaining: 0,
                    },
                ))
            }
            WorkUnit::RunObjects => {
                let (n, done) = self
                    .delete_run_objects(&step.cx, step.tx, &step.run_id)
                    .await
                    .map_err(step_err)?;
                cp.counted += n;
                if done {
                    let count = cp.counted;
                    Ok(advance(
                        cp,
                        HookCount {
                            name: "fw_long_runs:objects".to_owned(),
                            point: "framework".to_owned(),
                            count,
                            kept: 0,
                            basis: String::new(),
                            until: None,
                            remaining: 0,
                        },
                    ))
                } else {
                    let p = progress(cp.done.len());
                    Ok(StepOutcome::cont(cp, p))
                }
            }
            WorkUnit::RunPrefix(store_name) => {
                match self
                    .delete_run_prefix_page(store_name, step.cx.client(), &cp.after)
                    .await
                {
                    Ok((n, next_after)) => {
                        cp.counted += n;
                        if next_after.is_empty() {
                            let count = cp.counted;
                            Ok(advance(
                                cp,
                                HookCount {
                                    name: format!("long-runs:{store_name}"),
                                    point: "objects".to_owned(),
                                    count,
                                    kept: 0,
                                    basis: String::new(),
                                    until: None,
                                    remaining: 0,
                                },
                            ))
                        } else {
                            cp.after = next_after;
                            let p = progress(cp.done.len());
                            Ok(StepOutcome::cont(cp, p))
                        }
                    }
                    Err(PrefixDeleteError::Fatal { code, message }) => {
                        Ok(StepOutcome::fail(error_code_or_hook_failed(code), message))
                    }
                    Err(PrefixDeleteError::Transient(msg)) => Err(step_err(msg)),
                }
            }
            WorkUnit::Table(tbl) => {
                let exists: bool = sqlx::query_scalar("SELECT to_regclass($1) IS NOT NULL")
                    .bind(tbl.name)
                    .fetch_one(step.tx.conn())
                    .await
                    .map_err(|e| step_err(e.to_string()))?;
                if !exists {
                    return Ok(advance(
                        cp,
                        HookCount {
                            name: tbl.name.to_owned(),
                            point: "framework".to_owned(),
                            count: 0,
                            kept: 0,
                            basis: String::new(),
                            until: None,
                            remaining: 0,
                        },
                    ));
                }
                let res = sqlx::query(tbl.delete_sql)
                    .bind(step.cx.client().as_str())
                    .bind(&step.run_id)
                    .execute(step.tx.conn())
                    .await
                    .map_err(|e| step_err(e.to_string()))?;
                let affected = i64::try_from(res.rows_affected()).unwrap_or(i64::MAX);
                cp.counted += affected;
                if affected < BATCH_SIZE {
                    let count = cp.counted;
                    Ok(advance(
                        cp,
                        HookCount {
                            name: tbl.name.to_owned(),
                            point: "framework".to_owned(),
                            count,
                            kept: 0,
                            basis: String::new(),
                            until: None,
                            remaining: 0,
                        },
                    ))
                } else {
                    let p = progress(cp.done.len());
                    Ok(StepOutcome::cont(cp, p))
                }
            }
            WorkUnit::Prefix(prefix) => {
                match self
                    .delete_prefix_page(prefix, step.cx.client(), &cp.after)
                    .await
                {
                    Ok((n, next_after)) => {
                        cp.counted += n;
                        if next_after.is_empty() {
                            let count = cp.counted;
                            Ok(advance(
                                cp,
                                HookCount {
                                    name: format!("objects:{}", prefix.store),
                                    point: "objects".to_owned(),
                                    count,
                                    kept: 0,
                                    basis: String::new(),
                                    until: None,
                                    remaining: 0,
                                },
                            ))
                        } else {
                            cp.after = next_after;
                            let p = progress(cp.done.len());
                            Ok(StepOutcome::cont(cp, p))
                        }
                    }
                    Err(PrefixDeleteError::Fatal { code, message }) => {
                        Ok(StepOutcome::fail(error_code_or_hook_failed(code), message))
                    }
                    Err(PrefixDeleteError::Transient(msg)) => Err(step_err(msg)),
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn finish_run(
        &self,
        cx: &Context,
        run_id: &str,
        transition: &str,
        mut row: Client,
        version: i64,
        cp: TransitionCheckpoint,
        tx: &mut Tx,
    ) -> Result<StepOutcome<TransitionCheckpoint, TransitionResult>, StepError> {
        let committed = self
            .uc_finish(
                cx,
                FinishCommand {
                    client: cx.client().clone(),
                    run_id: Some(run_id.to_owned()),
                    transition: transition.to_owned(),
                    is_static: false,
                    key_destroyed_at: cp.key_destroyed_at,
                    hooks: cp.hooks.clone(),
                },
                Some(tx),
            )
            .await
            .map_err(|e| step_err(e.to_string()))?;

        if let Some(ev) = committed.event() {
            self.changed(cx.client(), ev.from, ev.state, "run");
        } else {
            let now = self.inner.clock.now();
            row.run_id = None;
            row.updated_at = now;
            if row.failures > 0 {
                row.failure_code = None;
                row.failure_at = None;
                row.failures = 0;
            }
            if transition == TRANSITION_ONBOARD && row.onboarded_at.is_none() {
                row.onboarded_at = Some(now);
            }
            let ok = update_row(tx.conn(), &row, version)
                .await
                .map_err(|e| step_err(e.to_string()))?;
            if !ok {
                return Err(step_err(
                    "clientlifecycle: the client's row changed while its run ended; the step is repeated",
                ));
            }
        }

        self.forget(cx.client());
        Ok(StepOutcome::done(TransitionResult { hooks: cp.hooks }))
    }

    async fn delete_run_objects(
        &self,
        cx: &Context,
        tx: &mut Tx,
        current_run: &str,
    ) -> Result<(i64, bool), String> {
        let exists: bool = sqlx::query_scalar("SELECT to_regclass('fw_long_runs') IS NOT NULL")
            .fetch_one(tx.conn())
            .await
            .map_err(|e| format!("check fw_long_runs: {e}"))?;
        if !exists {
            return Ok((0, true));
        }

        let rows = sqlx::query(
            "SELECT id, result_store, result_key FROM fw_long_runs \
             WHERE client_id = $1 AND id <> $2 AND result_key IS NOT NULL ORDER BY id LIMIT 100",
        )
        .bind(cx.client().as_str())
        .bind(current_run)
        .fetch_all(tx.conn())
        .await
        .map_err(|e| format!("read long-run result objects: {e}"))?;

        let count = rows.len();
        let mut ids = Vec::with_capacity(count);
        let stores = self.result_stores();
        for row in &rows {
            let id: String = row.try_get("id").map_err(|e| e.to_string())?;
            let store_name: String = row
                .try_get::<Option<String>, _>("result_store")
                .map_err(|e| e.to_string())?
                .unwrap_or_default();
            let key: String = row.try_get("result_key").map_err(|e| e.to_string())?;

            let Some(ref stores) = stores else {
                return Err(
                    "clientlifecycle: a long run of the client has a result object, and neither \
                     module was given the object stores"
                        .to_owned(),
                );
            };
            let Some(store) = stores.get(&store_name) else {
                return Err(format!(
                    "clientlifecycle: object store '{store_name}' for long-run result is not configured"
                ));
            };
            store.delete(&key).await.map_err(|e| e.to_string())?;
            ids.push(id);
        }

        if !ids.is_empty() {
            sqlx::query("DELETE FROM fw_long_runs WHERE client_id = $1 AND id = ANY($2)")
                .bind(cx.client().as_str())
                .bind(&ids)
                .execute(tx.conn())
                .await
                .map_err(|e| format!("delete long-run result records: {e}"))?;
        }
        Ok((i64::try_from(ids.len()).unwrap_or(i64::MAX), count < 100))
    }

    async fn delete_run_prefix_page(
        &self,
        store_name: &str,
        client: &ClientId,
        after: &str,
    ) -> Result<(i64, String), PrefixDeleteError> {
        let stores = self
            .result_stores()
            .ok_or_else(|| PrefixDeleteError::Transient("no object stores".to_owned()))?;
        let store = stores.get(store_name).ok_or_else(|| {
            PrefixDeleteError::Transient(format!("object store '{store_name}' not found"))
        })?;
        let prefix = object_prefix(client);
        if let Some(msg) = check_prefix(&prefix, client) {
            return Err(PrefixDeleteError::Fatal {
                code: "PURGE_PREFIX_INVALID",
                message: msg,
            });
        }
        match delete_page(store.as_ref(), &prefix, after).await {
            Ok(res) => Ok(res),
            Err(ObjectStoreError::Unsupported(_)) => Ok((0, String::new())),
            Err(err) => Err(PrefixDeleteError::Transient(err.to_string())),
        }
    }

    pub(crate) async fn delete_prefix_page(
        &self,
        prefix_cfg: &PurgePrefix,
        client: &ClientId,
        after: &str,
    ) -> Result<(i64, String), PrefixDeleteError> {
        let stores = self.inner.stores.as_ref().ok_or_else(|| {
            PrefixDeleteError::Transient("clientlifecycle: no object stores".to_owned())
        })?;
        let store = stores.get(&prefix_cfg.store).ok_or_else(|| {
            PrefixDeleteError::Transient(format!(
                "clientlifecycle: object store '{}' not found",
                prefix_cfg.store
            ))
        })?;
        let prefix = (prefix_cfg.of)(client);
        if let Some(msg) = check_prefix(&prefix, client) {
            return Err(PrefixDeleteError::Fatal {
                code: "PURGE_PREFIX_INVALID",
                message: msg,
            });
        }
        delete_page(store.as_ref(), &prefix, after)
            .await
            .map_err(|e| PrefixDeleteError::Transient(e.to_string()))
    }

    pub(crate) async fn export_step(
        &self,
        step: StepContext<'_, ExportParams, ExportCheckpoint>,
    ) -> Result<StepOutcome<ExportCheckpoint, ExportResult>, StepError> {
        let store_name = self
            .inner
            .export_store
            .as_deref()
            .ok_or_else(|| step_err("clientlifecycle: no export store configured"))?;
        let store = self
            .inner
            .stores
            .as_ref()
            .and_then(|s| s.get(store_name))
            .cloned()
            .ok_or_else(|| {
                step_err(format!(
                    "clientlifecycle: export store '{store_name}' not found"
                ))
            })?;

        let loaded = read_row(step.tx.conn(), step.cx.client())
            .await
            .map_err(step_err)?;
        let Some((row, _)) = loaded else {
            return Ok(StepOutcome::fail(
                ErrorCode::of("CLIENT_NOT_FOUND"),
                "The client is not in the registry.",
            ));
        };

        if step.params.offboarding_id.is_some() && row.offboarding_id != step.params.offboarding_id
        {
            return abandon_export(store.as_ref(), step.cx.client(), &step.run_id).await;
        }

        let mut cp = step.checkpoint;
        let hooks = self.inner.hooks_at(HookPoint::OnExport);
        let names: Vec<String> = hooks.iter().map(|h| h.name.clone()).collect();
        let next = cp.take_up(&names);
        let progress = Progress::new(
            i64::try_from(cp.done.len().min(hooks.len())).unwrap_or(i64::MAX),
            i64::try_from(hooks.len()).unwrap_or(i64::MAX),
        );

        if let Some(next) = next {
            let hook = &hooks[next];
            let files = ExportFiles::new(
                Arc::clone(&store),
                step.cx.client().clone(),
                step.run_id.clone(),
                hook.name.clone(),
            );
            let res = hook
                .call(HookInput {
                    client: row,
                    cx: step.cx.clone(),
                    tx: step.tx,
                    checkpoint: cp.inner.clone(),
                    run_id: step.run_id.clone(),
                    number: step.number + 1,
                    files: Some(files.clone()),
                })
                .await;
            let written = files.take_written();
            match res {
                Err(HookCallError::Fatal { code, .. }) => {
                    return Ok(StepOutcome::fail(
                        error_code_or_hook_failed(code),
                        "The export could not be completed.",
                    ));
                }
                Err(HookCallError::Transient(msg)) => return Err(step_err(msg)),
                Ok(ErasedHookOutcome::Fail { code, message }) => {
                    return Ok(StepOutcome::fail(error_code_or_hook_failed(&code), message));
                }
                Ok(ErasedHookOutcome::Continue(next_inner)) => {
                    merge_files(&mut cp.files, written);
                    cp.inner = Some(next_inner);
                    return Ok(StepOutcome::cont(cp, progress));
                }
                Ok(ErasedHookOutcome::Done(_)) => {
                    merge_files(&mut cp.files, written);
                    cp.done.push(take(&mut cp.at));
                    cp.hook = cp.done.len();
                    cp.inner = None;
                    return Ok(StepOutcome::cont(cp, progress));
                }
            }
        }

        let manifest = Manifest {
            client: step.cx.client().as_str().to_owned(),
            run: step.run_id.clone(),
            created_at: self.inner.clock.now(),
            files: cp.files.clone(),
        };
        let bytes = serde_json::to_vec(&manifest).map_err(|e| step_err(e.to_string()))?;
        let key = manifest_key(step.cx.client(), &step.run_id);
        store
            .put_object(&key, &bytes, "application/json")
            .await
            .map_err(|e| step_err(e.to_string()))?;

        if let Some(ref offboarding_id) = step.params.offboarding_id {
            let committed = self
                .uc_record_export_joined(
                    &step.cx,
                    step.cx.client(),
                    offboarding_id,
                    &step.run_id,
                    step.tx,
                )
                .await
                .map_err(|e| step_err(e.to_string()))?;
            if committed.changed() {
                self.forget(step.cx.client());
            } else {
                let now = read_row(step.tx.conn(), step.cx.client())
                    .await
                    .map_err(step_err)?;
                if now.and_then(|(c, _)| c.offboarding_id).as_ref() != Some(offboarding_id) {
                    return abandon_export(store.as_ref(), step.cx.client(), &step.run_id).await;
                }
            }
        }

        let total_bytes: i64 = cp.files.iter().map(|f| f.bytes).sum();
        Ok(StepOutcome::done(ExportResult {
            manifest: key,
            files: cp.files.len(),
            bytes: total_bytes,
        }))
    }

    pub(crate) fn module_job(
        &self,
        kind: &str,
        payload: &LifecycleJob,
        idempotency_key: Option<&str>,
        scheduled_for: Option<Timestamp>,
        external_id: Option<&str>,
    ) -> Result<DispatchJob, String> {
        let Some((_, app, target)) = self.inner.platform() else {
            return Err(
                "clientlifecycle: nothing delivers the module's jobs: call serve_client_lifecycle \
                 during build"
                    .to_owned(),
            );
        };
        let mut builder = DispatchJob::builder(&format!("{app}:client-lifecycle:{kind}"), &target)
            .json_payload(payload);
        if let Some(key) = idempotency_key {
            builder = builder.idempotency_key(key);
        }
        if let Some(at) = scheduled_for {
            builder = builder.scheduled_for(at);
        }
        if let Some(ext) = external_id {
            builder = builder.external_id(ext);
        }
        builder.build().map_err(|e| e.to_string())
    }

    pub(crate) fn purge_timer(&self, c: &Client, suffix: &str) -> Result<DispatchJob, String> {
        let off_id = c
            .offboarding_id
            .as_deref()
            .ok_or_else(|| "missing offboarding_id for purge timer".to_owned())?;
        let purge_at = c
            .purge_at
            .ok_or_else(|| "missing purge_at for purge timer".to_owned())?;
        let key = format!("client-lifecycle:purge:{off_id}{suffix}");
        self.module_job(
            JOB_PURGE,
            &LifecycleJob {
                kind: JOB_PURGE.to_owned(),
                offboarding_id: Some(off_id.to_owned()),
                proof_id: None,
            },
            Some(&key),
            Some(purge_at),
            Some(off_id),
        )
    }

    pub(crate) fn cleanup_job(&self) -> Result<Option<DispatchJob>, String> {
        if self.inner.export_store.is_none() {
            return Ok(None);
        }
        let job = self.module_job(
            JOB_CLEANUP,
            &LifecycleJob {
                kind: JOB_CLEANUP.to_owned(),
                offboarding_id: None,
                proof_id: None,
            },
            None,
            None,
            None,
        )?;
        Ok(Some(job))
    }

    pub(crate) fn report_job(&self, c: &Client, proof_id: &str) -> Result<DispatchJob, String> {
        let key = format!("client-lifecycle:report:{proof_id}");
        self.module_job(
            JOB_REPORT,
            &LifecycleJob {
                kind: JOB_REPORT.to_owned(),
                offboarding_id: c.offboarding_id.clone(),
                proof_id: Some(proof_id.to_owned()),
            },
            Some(&key),
            None,
            None,
        )
    }
}

pub(crate) enum PrefixDeleteError {
    Fatal { code: &'static str, message: String },
    Transient(String),
}

/// Ends the export of an offboarding that was cancelled meanwhile. The clean-up of the cancellation
/// may have run already, so what this run wrote is deleted here.
async fn abandon_export(
    store: &dyn ObjectStore,
    client: &ClientId,
    run_id: &str,
) -> Result<StepOutcome<ExportCheckpoint, ExportResult>, StepError> {
    let prefix = format!("{}{run_id}/", export_prefix(client));
    let mut after = String::new();
    loop {
        (_, after) = delete_page(store, &prefix, &after)
            .await
            .map_err(|e| step_err(e.to_string()))?;
        if after.is_empty() {
            return Ok(StepOutcome::fail(
                ErrorCode::of("OFFBOARDING_CANCELLED"),
                "The offboarding that this export was for was cancelled.",
            ));
        }
    }
}

async fn delete_page(
    store: &dyn ObjectStore,
    prefix: &str,
    after: &str,
) -> Result<(i64, String), ObjectStoreError> {
    let page = store_list(
        store,
        ListOptions::new()
            .with_prefix(prefix)
            .with_after(after)
            .with_limit(BATCH_SIZE_USIZE),
    )
    .await?;
    for entry in &page.entries {
        store.delete(&entry.key).await?;
    }
    Ok((
        i64::try_from(page.entries.len()).unwrap_or(i64::MAX),
        page.next.unwrap_or_default(),
    ))
}

fn merge_files(into: &mut Vec<ExportFile>, more: Vec<ExportFile>) {
    for file in more {
        into.retain(|existing| existing.key != file.key);
        into.push(file);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn keys(names: &[&str]) -> Vec<String> {
        names.iter().map(|n| unit_key("on-purge", n)).collect()
    }

    fn count(name: &str) -> HookCount {
        HookCount {
            name: name.to_owned(),
            point: "on-purge".to_owned(),
            count: 1,
            kept: 0,
            basis: String::new(),
            until: None,
            remaining: 0,
        }
    }

    // A run that a new version takes over in the middle goes on by name: other hooks before the one
    // under way, or fewer, leave none out and repeat none.
    #[test]
    fn a_transition_takes_up_by_name() {
        let mut cp = TransitionCheckpoint::default();
        assert_eq!(cp.take_up(&keys(&["a", "b", "c"])), Some(0));
        cp.finished(count("a"));
        assert_eq!(cp.take_up(&keys(&["a", "b", "c"])), Some(1));
        cp.inner = Some("7".to_owned());
        cp.counted = 5;
        "x".clone_into(&mut cp.after);

        let mut same = cp.clone();
        assert_eq!(same.take_up(&keys(&["a", "b", "c"])), Some(1));
        assert_eq!(
            (same.inner.as_deref(), same.counted, same.after.as_str()),
            (Some("7"), 5, "x")
        );
        let mut fewer = cp.clone();
        assert_eq!(fewer.take_up(&keys(&["b", "c"])), Some(0));
        assert_eq!(fewer.inner.as_deref(), Some("7"));
        let mut more = cp.clone();
        assert_eq!(more.take_up(&keys(&["new", "a", "b", "c"])), Some(0));
        assert_eq!(
            (more.inner.as_deref(), more.counted, more.after.as_str()),
            (None, 0, "")
        );
        cp.finished(count("b"));
        assert_eq!((cp.unit, cp.inner.as_deref()), (2, None));
        assert_eq!(cp.take_up(&keys(&["b", "a"])), None);

        // of a version that kept an index only
        let old = TransitionCheckpoint {
            unit: 1,
            inner: Some("3".to_owned()),
            hooks: vec![count("a")],
            ..Default::default()
        };
        let mut again = old.clone();
        assert_eq!(again.take_up(&keys(&["a", "b"])), Some(1));
        assert_eq!(again.inner.as_deref(), Some("3"));
        assert_eq!(old.clone().take_up(&keys(&["new", "a"])), Some(0));
    }

    #[test]
    fn an_export_takes_up_by_name() {
        let names = |n: &[&str]| n.iter().map(|x| (*x).to_owned()).collect::<Vec<_>>();
        let cp = ExportCheckpoint {
            done: names(&["a"]),
            hook: 1,
            at: "b".to_owned(),
            inner: Some("7".to_owned()),
            files: Vec::new(),
        };
        let mut same = cp.clone();
        assert_eq!(same.take_up(&names(&["a", "b"])), Some(1));
        assert_eq!(same.inner.as_deref(), Some("7"));
        let mut more = cp;
        assert_eq!(more.take_up(&names(&["new", "a", "b"])), Some(0));
        assert_eq!(more.inner, None);
        let mut old = ExportCheckpoint {
            hook: 1,
            inner: Some("3".to_owned()),
            ..Default::default()
        };
        assert_eq!(old.take_up(&names(&["a", "b"])), Some(1));
        assert_eq!(old.inner.as_deref(), Some("3"));
        let mut past = ExportCheckpoint {
            hook: 3,
            ..Default::default()
        };
        assert_eq!(past.take_up(&names(&["a"])), None);
    }
}
