//! Starting a long-running operation inside a use case (`docs/contracts/long-running-operations.md` §5).

use std::collections::BTreeMap;
use std::fmt;
use std::sync::Arc;

use jiff::{SignedDuration, Timestamp};
use serde::{Deserialize, Serialize};
use seroni_core::Context;
use seroni_db::PgTimestamptz;
use seroni_usecase::{DispatchJob, ErrorCode, ModuleStep, Sink, UseCaseError};

use crate::kind::{CODE_LIMIT, CODE_PARAMS_TOO_LARGE, Kind, KindSpec, encode_canonical_json};
use crate::module::{LongRuns, RunsInner};
use crate::record::{AUDIT_ENTITY_TYPE, COUNT_ACTIVE, ID_PREFIX_STR, INSERT_RUN, LOCK_KIND};

/// Why [`LongRuns::start`] refused to prepare a run before opening a transaction.
#[derive(Debug, thiserror::Error)]
pub enum StartError {
    /// The kind has no registered step function in this process (`LongRuns::handle`).
    #[error(
        "longrun: the kind '{0}' has no step function in this application (call LongRuns::handle during build)"
    )]
    UnknownKind(String),
    /// Neither a platform receiver (`serve_long_runs` / `deliver_to`) nor local delivery
    /// (`with_local_delivery`) is configured.
    #[error(
        "longrun: nothing delivers the runs' dispatch jobs: call serve_long_runs (or deliver_to) during build, or with_local_delivery when APP_ENV is local or test"
    )]
    NoDeliverer,
    /// Parameters could not be serialized to JSON.
    #[error("longrun: the parameters of a '{kind}' run cannot be written as JSON: {cause}")]
    SerializeParams {
        /// Kind name.
        kind: String,
        /// Serialization error description.
        cause: String,
    },
    /// Caller-visible validation or business-rule error (such as `LONG_RUN_PARAMS_TOO_LARGE`).
    #[error(transparent)]
    UseCase(#[from] UseCaseError),
}

impl From<StartError> for UseCaseError {
    fn from(err: StartError) -> Self {
        match err {
            StartError::UseCase(u) => u,
            StartError::UnknownKind(k) => {
                tracing::error!(kind = %k, "longrun: attempted to start unregistered kind");
                Self::internal(ErrorCode::of("LONG_RUN_UNREGISTERED_KIND"))
            }
            StartError::NoDeliverer => {
                tracing::error!("longrun: attempted to start run with no deliverer configured");
                Self::internal(ErrorCode::of("LONG_RUN_NO_DELIVERER"))
            }
            StartError::SerializeParams { kind, cause } => {
                tracing::error!(kind = %kind, error = %cause, "longrun: parameter serialization failed");
                Self::internal(ErrorCode::of("LONG_RUN_PARAMS_SERIALIZE"))
            }
        }
    }
}

/// Prepared start of a long-running operation returned by [`LongRuns::start`].
///
/// Nothing is written until the [`ModuleStep`] returned by [`Self::step`] is added to a use
/// case's [`seroni_usecase::Plan`] and committed.
#[derive(Clone)]
pub struct Started {
    id: String,
    inner: Arc<RunsInner>,
    spec: KindSpec,
    params_json: String,
    cx: Context,
}

impl fmt::Debug for Started {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Started")
            .field("id", &self.id)
            .field("kind", &self.spec.name)
            .finish_non_exhaustive()
    }
}

impl Started {
    /// Returns the id the run will have (`run_<TSID>`).
    #[must_use]
    pub fn id(&self) -> &str {
        &self.id
    }

    /// Returns the [`ModuleStep`] that enforces the client's concurrent limit (`LONG_RUN_LIMIT`),
    /// inserts the `fw_long_runs` row as `QUEUED`, and writes the step-1 work job and deadline
    /// durable timer into `outbox_messages` inside the use case's transaction.
    #[must_use]
    pub fn step(&self) -> ModuleStep<'static> {
        let id = self.id.clone();
        let inner = Arc::clone(&self.inner);
        let spec = self.spec.clone();
        let params_json = self.params_json.clone();
        let cx = self.cx.clone();

        // The audit row of a use case with no aggregate step names the run (write-path contract
        // section 7, "The audit subject").
        ModuleStep::statement_naming(&self.cx, AUDIT_ENTITY_TYPE, self.id.clone(), move |tx| {
            let id = id.clone();
            let inner = Arc::clone(&inner);
            let spec = spec.clone();
            let params_json = params_json.clone();
            let cx = cx.clone();
            Box::pin(async move {
                let client = cx.client().as_str();
                sqlx::query(LOCK_KIND)
                    .bind(client)
                    .bind(&spec.name)
                    .execute(tx.conn())
                    .await
                    .map_err(UseCaseError::failure)?;

                let active: i64 = sqlx::query_scalar(COUNT_ACTIVE)
                    .bind(client)
                    .bind(&spec.name)
                    .fetch_one(tx.conn())
                    .await
                    .map_err(UseCaseError::failure)?;

                if active >= i64::from(spec.max_active) {
                    return Err(UseCaseError::business_rule(
                        ErrorCode::of(CODE_LIMIT),
                        "Too many of these are already in progress. Wait for one to finish, or cancel one.",
                    )
                    .with_details(BTreeMap::from([
                        ("kind".to_owned(), spec.name.clone()),
                        ("limit".to_owned(), spec.max_active.to_string()),
                    ])));
                }

                let now = inner.clock.now();
                let limit_dur = SignedDuration::try_from(spec.time_limit).unwrap_or_default();
                let deadline = now.checked_add(limit_dur).unwrap_or(now);
                let principal = cx.principal().map(|p| p.as_str());

                sqlx::query(INSERT_RUN)
                    .bind(&id)
                    .bind(client)
                    .bind(&spec.name)
                    .bind(principal)
                    .bind(cx.correlation().as_str())
                    .bind(PgTimestamptz(now))
                    .bind(PgTimestamptz(deadline))
                    .bind(&params_json)
                    .execute(tx.conn())
                    .await
                    .map_err(UseCaseError::failure)?;

                let work_job = inner
                    .work_job(&spec.name, &id, 1, None)
                    .map_err(|e| UseCaseError::failure(JobBuildErr(e)))?;
                let deadline_job = inner
                    .deadline_job(&spec.name, &id, deadline)
                    .map_err(|e| UseCaseError::failure(JobBuildErr(e)))?;

                inner
                    .outbox
                    .write_dispatch_jobs(tx, &cx, &[work_job, deadline_job])
                    .await
                    .map_err(|e| UseCaseError::failure(JobBuildErr(e.to_string())))?;

                Ok(())
            })
        })
    }
}

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
struct JobBuildErr(String);

/// Payload of a run's dispatch job (contract §5.1).
///
/// Work jobs carry `{"run":"run_...","seq":n}`; deadline timers carry
/// `{"run":"run_...","deadline":true}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Delivery {
    /// Run id (`run_<TSID>`).
    pub run: String,
    /// Sequence number of the work job in charge (`0` when absent on deadline timers).
    #[serde(default, skip_serializing_if = "is_zero_i32")]
    pub seq: i32,
    /// Marks the durable timer that ends an unfinished run at its deadline.
    #[serde(default, skip_serializing_if = "is_false")]
    pub deadline: bool,
}

#[expect(
    clippy::trivially_copy_pass_by_ref,
    reason = "serde skip_serializing_if requires &T"
)]
const fn is_zero_i32(v: &i32) -> bool {
    *v == 0
}

#[expect(
    clippy::trivially_copy_pass_by_ref,
    reason = "serde skip_serializing_if requires &T"
)]
const fn is_false(v: &bool) -> bool {
    !*v
}

impl LongRuns {
    /// Prepares a run of `kind` with `params` for `cx`'s client and principal (contract §5).
    ///
    /// Writes nothing itself; attach [`Started::step`] to a use case [`seroni_usecase::Plan`] so the
    /// record and its dispatch jobs commit atomically with the business change.
    ///
    /// # Errors
    ///
    /// Returns [`StartError`] when `kind` has no registered handler, no deliverer is configured,
    /// `params` cannot be serialized, or serialized `params` exceed `longrun.max-checkpoint-bytes`.
    pub fn start<P, C, R>(
        &self,
        cx: &Context,
        kind: &Kind<P, C, R>,
        params: &P,
    ) -> Result<Started, StartError>
    where
        P: Serialize,
    {
        let Some(registered) = self.inner.get_kind(kind.name()) else {
            return Err(StartError::UnknownKind(kind.name().to_owned()));
        };
        if self.inner.endpoint().is_none() {
            return Err(StartError::NoDeliverer);
        }
        let params_json =
            encode_canonical_json(params).map_err(|cause| StartError::SerializeParams {
                kind: kind.name().to_owned(),
                cause,
            })?;
        if params_json.len() > self.inner.limits.max_checkpoint {
            return Err(StartError::UseCase(UseCaseError::validation(
                ErrorCode::of(CODE_PARAMS_TOO_LARGE),
                "The request is too large to be run in the background.",
            )));
        }
        let id = format!("{ID_PREFIX_STR}_{}", self.inner.ids.generate());
        Ok(Started {
            id,
            inner: Arc::clone(&self.inner),
            spec: registered.spec.clone(),
            params_json,
            cx: cx.clone(),
        })
    }
}

impl RunsInner {
    pub(crate) fn work_job(
        &self,
        kind: &str,
        run_id: &str,
        seq: i32,
        scheduled_for: Option<Timestamp>,
    ) -> Result<DispatchJob, String> {
        let (app, target) = self
            .endpoint()
            .ok_or_else(|| "longrun: no dispatch target configured".to_owned())?;
        let mut builder = DispatchJob::builder(&format!("{app}:long-run:{kind}"), &target)
            .json_payload(&Delivery {
                run: run_id.to_owned(),
                seq,
                deadline: false,
            })
            .message_group(run_id)
            .idempotency_key(&format!("{run_id}:{seq}"))
            .external_id(run_id);
        if let Some(at) = scheduled_for {
            builder = builder.scheduled_for(at);
        }
        if let Some(ref pool) = self.pool {
            builder = builder.dispatch_pool_id(pool);
        }
        builder.build().map_err(|e| e.to_string())
    }

    pub(crate) fn deadline_job(
        &self,
        kind: &str,
        run_id: &str,
        deadline: Timestamp,
    ) -> Result<DispatchJob, String> {
        let (app, target) = self
            .endpoint()
            .ok_or_else(|| "longrun: no dispatch target configured".to_owned())?;
        let mut builder = DispatchJob::builder(&format!("{app}:long-run:{kind}"), &target)
            .json_payload(&Delivery {
                run: run_id.to_owned(),
                seq: 0,
                deadline: true,
            })
            .idempotency_key(&format!("{run_id}:deadline"))
            .external_id(run_id)
            .scheduled_for(deadline);
        if let Some(ref pool) = self.pool {
            builder = builder.dispatch_pool_id(pool);
        }
        builder.build().map_err(|e| e.to_string())
    }
}
