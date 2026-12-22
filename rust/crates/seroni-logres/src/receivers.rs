//! Signed webhook receivers for FlowCatalyst dispatch jobs and scheduled jobs (contract sections 4, 4a, 4b).

use std::any::type_name;
use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::Duration;

use axum::body::Body;
use bytes::Bytes;
use http::{HeaderMap, HeaderName, HeaderValue, Method, Response, StatusCode, header};
use jiff::Timestamp;
use regex::Regex;
use serde::de::DeserializeOwned;
use serde::de::{Error as DeError, MapAccess, Visitor};
use serde::{Deserialize, Deserializer};
use serde_json::{Map, Value};
use seroni_core::{
    ApplicationCode, BoxFuture, CausationId, ClientId, Context, CorrelationId, ExecutionId,
    PrincipalId, PrincipalKind, ServiceError,
};
use seroni_http::{HttpError, Request, RouteOptions, Router, TestClient, TestResponse};
use seroni_locks::{LeaseLength, Lock, LockKey, LockName, MaxWait, WithLock};
use tokio::task::JoinError;
use tokio::time::{sleep, timeout};
use tokio_util::sync::CancellationToken;
use tokio_util::task::{AbortOnDropHandle, TaskTracker};

use seroni_usecase::JobType;

use crate::catalog::Catalog;
use crate::client::PlatformClient;
use crate::gate::{SIGNATURE_HEADER, SignatureGate, TIMESTAMP_HEADER, hmac_hex};

/// Logs a failure of one firing at ERROR, with what names it.
macro_rules! firing_error {
    ($firing:expr, $($line:tt)+) => {
        tracing::error!(
            job_code = %$firing.job_code,
            instance_id = %$firing.instance_id,
            correlation_id = %$firing.correlation_id,
            $($line)+
        )
    };
}

const JOB_ID_HEADER: &str = "x-dispatch-job-id";
const EVENT_TYPE_HEADER: &str = "x-event-type";
const CLIENT_HEADER: &str = "x-logres-client";
const LEGACY_CLIENT_HEADER: &str = "x-flowcatalyst-client";
const OUTCOME_HEADER: &str = "FlowCatalyst-Outcome";
const LOCK_PREFIX: &str = "scheduled-job:";
const MAX_REASON_CHARS: usize = 500;
const MAX_RESULT_CHARS: usize = 10_000;
const MAX_DEFER_SECS: u64 = u32::MAX as u64;
const COMPLETION_RETRIES: usize = 3;

fn job_id_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "constant regex")]
        Regex::new(r"^[A-Za-z0-9._:-]{1,128}$").expect("valid regex")
    })
}

fn event_type_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "constant regex")]
        Regex::new(r"^[A-Za-z0-9._:-]{1,255}$").expect("valid regex")
    })
}

fn client_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "constant regex")]
        Regex::new(r"^([A-Za-z0-9._-]{1,100}):([A-Za-z0-9._-]{1,100})$").expect("valid regex")
    })
}

fn correlation_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "constant regex")]
        Regex::new(r"^[\x21-\x7E]{1,200}$").expect("valid regex")
    })
}

fn endpoint_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "constant regex")]
        Regex::new(r"^[a-z0-9][a-z0-9._-]{0,63}$").expect("valid regex")
    })
}

fn job_code_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "constant regex")]
        Regex::new(r"^[a-z0-9][a-z0-9._-]{0,127}$").expect("valid regex")
    })
}

/// Client parsed from `X-FlowCatalyst-Client: {id}:{code}`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeliveryClient {
    /// Platform client id (`clt_...`).
    pub id: String,
    /// Validated client identifier code.
    pub code: ClientId,
}

/// Metadata extracted from a dispatch delivery.
#[derive(Debug, Clone)]
pub struct DeliveryMeta {
    /// Dispatch job id (`X-Dispatch-Job-Id`).
    pub job_id: String,
    /// Event type (`X-Event-Type`).
    pub event_type: String,
    /// Optional delivery client.
    pub client: Option<DeliveryClient>,
    /// 1-based attempt number (`0` for data-only).
    pub attempt: u32,
    /// Optional event source.
    pub source: String,
    /// Optional event subject.
    pub subject: String,
    /// Optional message group.
    pub message_group: String,
    /// Correlation id (from envelope when well-formed, else generated).
    pub correlation_id: CorrelationId,
    /// Whether the body was raw data rather than a platform envelope.
    pub data_only: bool,
    /// Raw request body bytes.
    pub raw: Vec<u8>,
    /// The envelope's `contextData`, in its order: the context data of the event the job was made
    /// from, or the metadata given to a job made directly. Keys may repeat. Empty when the envelope
    /// has none, for a data-only body, and from a platform that does not send it.
    pub context_data: Vec<ContextEntry>,
}

impl DeliveryMeta {
    /// The value of the first entry of the context data with `key`, or `None` when no entry has it
    /// (as for a data-only delivery, or one from a platform that sends no context data).
    #[must_use]
    pub fn context_value(&self, key: &str) -> Option<&str> {
        self.context_data
            .iter()
            .find(|e| e.key == key)
            .map(|e| e.value.as_str())
    }
}

/// One key and value of a delivery's context data.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContextEntry {
    /// The key.
    pub key: String,
    /// The value.
    pub value: String,
}

/// Dispatch delivery passed to handlers.
#[derive(Debug, Clone)]
pub struct Delivery {
    /// Delivery metadata.
    pub meta: DeliveryMeta,
    /// Parsed `data` field (or parsed raw body for data-only), if present.
    pub data: Option<Value>,
}

/// Outcome returned by a dispatch handler.
#[derive(Debug, Clone)]
pub enum DispatchResult {
    /// Delivery processed (`200 {"ack":true}`).
    Ack,
    /// Ask the platform to retry after `delay` (`200 {"ack":false,"delaySeconds":N}`).
    Defer(Duration),
    /// Permanently reject delivery (`422 REJECTED` + `FlowCatalyst-Outcome: reject`).
    Reject(String),
}

/// Async dispatch handler function.
pub type DispatchHandler = Arc<
    dyn Fn(Context, Delivery) -> BoxFuture<'static, Result<DispatchResult, String>> + Send + Sync,
>;

/// A delivery of a declared job type: the metadata and the data decoded into the job type's payload
/// type (`None` when the delivery carried no data).
#[derive(Debug, Clone)]
pub struct JobDelivery<T> {
    /// Delivery metadata.
    pub meta: DeliveryMeta,
    /// The delivery's data as the job type's payload.
    pub data: Option<T>,
}

/// Async handler of a declared job type ([`Receivers::on_job`]).
pub type JobTypeHandler<T> = Arc<
    dyn Fn(Context, JobDelivery<T>) -> BoxFuture<'static, Result<DispatchResult, String>>
        + Send
        + Sync,
>;

/// One job type of the application, as [`Receivers::job_types`] lists it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JobTypeEntry {
    /// The job type's code.
    pub code: String,
    /// The Rust type of its payload, as [`std::any::type_name`] prints it.
    pub payload_type: String,
    /// The module that declared it with [`crate::ModuleDefinitions::job_type`]; empty when it is
    /// only received.
    pub module: String,
    /// The dispatch endpoints that receive it, sorted, `""` for the default endpoint; empty for a
    /// job type the application only sends.
    pub endpoints: Vec<String>,
}

/// What the receivers know of one job type code.
struct KnownJobType {
    payload: String,
    module: String,
    endpoints: Vec<String>,
}

impl KnownJobType {
    fn origin(&self) -> String {
        if self.module.is_empty() {
            let list: Vec<String> = self
                .endpoints
                .iter()
                .map(|e| {
                    if e.is_empty() {
                        "the default endpoint".to_owned()
                    } else {
                        format!("endpoint '{e}'")
                    }
                })
                .collect();
            format!("received on {}", list.join(", "))
        } else {
            format!("declared by module '{}'", self.module)
        }
    }
}

/// Event type of a field-worker suspension, as the platform writes it.
pub const FIELD_WORKER_SUSPENDED_EVENT: &str = "platform:iam:field-worker:suspended";
/// Event type of a field-device revocation, as the platform writes it.
pub const FIELD_DEVICE_REVOKED_EVENT: &str = "platform:iam:field-device:revoked";
/// Event type of a field-session revocation, as the platform writes it.
pub const FIELD_SESSION_REVOKED_EVENT: &str = "platform:iam:field-session:revoked";

/// A field revocation the platform announced. The events are for application state (cached work
/// assignments, open gate sessions), not for token validity: access tokens expire on their own.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FieldRevocation {
    /// The worker was suspended and every session of the worker revoked.
    WorkerSuspended {
        /// The suspended worker.
        worker_id: String,
        /// The worker's client, when the platform sent it.
        client_id: Option<String>,
    },
    /// The device was revoked for good.
    DeviceRevoked {
        /// The revoked device.
        device_id: String,
        /// The device's client, when the platform sent it.
        client_id: Option<String>,
    },
    /// Sessions were revoked. `session_id` is the login family (the token's `sid`) and is set only
    /// when one family was revoked (a refresh-token reuse); an administrator revoking all sessions
    /// of a worker or a device gives `worker_id` or `device_id` and no `session_id`.
    SessionRevoked {
        /// The revoked login family, when exactly one was revoked.
        session_id: Option<String>,
        /// The worker whose sessions were revoked, when the platform sent it.
        worker_id: Option<String>,
        /// The device whose sessions were revoked, when the platform sent it.
        device_id: Option<String>,
        /// The client, when the platform sent it.
        client_id: Option<String>,
        /// The platform's reason (`REUSE`, `ADMIN`, ...), when sent.
        reason: Option<String>,
    },
}

impl FieldRevocation {
    /// Builds the revocation of `event_type` from its data, or `None` when the data lacks the
    /// identifier the event is about (`workerId`; `deviceId`; at least one of `familyId`,
    /// `workerId` and `deviceId`).
    fn from_event(event_type: &str, data: &Value) -> Option<Self> {
        let field = |k: &str| {
            data.get(k)
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
                .map(str::to_owned)
        };
        match event_type {
            FIELD_WORKER_SUSPENDED_EVENT => Some(Self::WorkerSuspended {
                worker_id: field("workerId")?,
                client_id: field("clientId"),
            }),
            FIELD_DEVICE_REVOKED_EVENT => Some(Self::DeviceRevoked {
                device_id: field("deviceId")?,
                client_id: field("clientId"),
            }),
            FIELD_SESSION_REVOKED_EVENT => {
                let (session_id, worker_id, device_id) =
                    (field("familyId"), field("workerId"), field("deviceId"));
                if session_id.is_none() && worker_id.is_none() && device_id.is_none() {
                    return None;
                }
                Some(Self::SessionRevoked {
                    session_id,
                    worker_id,
                    device_id,
                    client_id: field("clientId"),
                    reason: field("reason"),
                })
            }
            _ => None,
        }
    }
}

/// Async handler of a [`FieldRevocation`]; an `Err` is transient and the platform delivers again.
pub type FieldRevocationHandler =
    Arc<dyn Fn(Context, FieldRevocation) -> BoxFuture<'static, Result<(), String>> + Send + Sync>;

/// Scheduled-job firing passed to handlers.
#[derive(Debug, Clone)]
pub struct Firing {
    /// Job definition id.
    pub job_id: String,
    /// Job code.
    pub job_code: String,
    /// Firing instance id.
    pub instance_id: String,
    /// Scheduled firing time if present.
    pub scheduled_for: Option<Timestamp>,
    /// Actual firing time.
    pub fired_at: Timestamp,
    /// Trigger kind (`CRON` or `MANUAL`).
    pub trigger: String,
    /// Correlation id.
    pub correlation_id: CorrelationId,
    /// Optional JSON payload.
    pub payload: Option<Value>,
    /// Whether the platform expects a completion callback.
    pub tracks_completion: bool,
    /// Optional per-firing timeout override.
    pub timeout: Option<Duration>,
    /// Whether concurrent runs are permitted.
    pub concurrent: bool,
    /// Overlap lock fencing token (present for exclusive runs).
    pub fencing_token: Option<i64>,
}

/// Outcome returned by a scheduled-job handler.
#[derive(Debug, Clone)]
pub enum JobResult {
    /// Succeeded with optional JSON summary payload.
    Success(Option<Value>),
    /// Failed with caller-safe message.
    Failure(String),
}

/// Registration options for a scheduled-job handler.
#[derive(Debug, Clone, Copy, Default)]
pub struct JobOptions {
    /// When `true`, refuses any firing that requests exclusive (`concurrent=false`) execution.
    pub always_concurrent: bool,
}

/// Async scheduled-job handler function.
pub type JobHandler = Arc<
    dyn Fn(Context, Firing, CancellationToken) -> BoxFuture<'static, Result<JobResult, String>>
        + Send
        + Sync,
>;

/// Provider resolving the application's service principal id (or returning an error -> 503).
pub type ServicePrincipalProvider =
    Arc<dyn Fn() -> BoxFuture<'static, Result<PrincipalId, String>> + Send + Sync>;

/// Callback reporting scheduled-job completion (`(instance_id, status, result_json)`).
pub type CompletionReporter = Arc<
    dyn Fn(String, String, Option<String>) -> BoxFuture<'static, Result<(), String>> + Send + Sync,
>;

#[derive(Default)]
struct DispatchTable {
    exact: HashMap<String, DispatchHandler>,
    family: HashMap<String, DispatchHandler>,
}

impl DispatchTable {
    fn patterns(&self) -> impl Iterator<Item = String> {
        let families = self.family.keys().map(|prefix| match prefix.as_str() {
            "" => "*".to_owned(),
            prefix => format!("{prefix}:*"),
        });
        self.exact.keys().cloned().chain(families)
    }

    fn register(&mut self, pattern: &str, handler: DispatchHandler) -> Result<(), String> {
        let is_family = pattern == "*" || pattern.ends_with(":*");
        let key = if pattern == "*" {
            ""
        } else if let Some(prefix) = pattern.strip_suffix(":*") {
            prefix
        } else {
            pattern
        };
        if pattern != "*" {
            for seg in key.split(':') {
                if seg.is_empty()
                    || seg == "*"
                    || !seg
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
                {
                    return Err(format!("invalid dispatch pattern '{pattern}'"));
                }
            }
        }
        if is_family {
            if self.family.contains_key(key) {
                return Err(format!("duplicate dispatch pattern '{pattern}'"));
            }
            self.family.insert(key.to_owned(), handler);
        } else {
            if self.exact.contains_key(key) {
                return Err(format!("duplicate dispatch pattern '{pattern}'"));
            }
            self.exact.insert(key.to_owned(), handler);
        }
        Ok(())
    }

    fn match_handler(&self, event_type: &str) -> Option<DispatchHandler> {
        if let Some(h) = self.exact.get(event_type) {
            return Some(Arc::clone(h));
        }
        let mut cur = event_type;
        while let Some((prefix, _)) = cur.rsplit_once(':') {
            if let Some(h) = self.family.get(prefix) {
                return Some(Arc::clone(h));
            }
            cur = prefix;
        }
        self.family.get("").cloned()
    }

    fn is_empty(&self) -> bool {
        self.exact.is_empty() && self.family.is_empty()
    }
}

struct RegisteredJob {
    opts: JobOptions,
    handler: JobHandler,
}

/// Configuration for mounting FlowCatalyst receivers.
#[derive(Clone)]
pub struct ReceiverConfig {
    /// Route prefix (`"/fc"` by default).
    pub prefix: String,
    /// `logres.subscription-target-base-url` (optional): the public base URL the platform
    /// reaches this service at, used by [`Receivers::dispatch_target`].
    pub subscription_target_base_url: Option<String>,
    /// Owning application code.
    pub application: ApplicationCode,
    /// Signature + optional bearer gate.
    pub gate: SignatureGate,
    /// Service principal provider.
    pub principal: ServicePrincipalProvider,
    /// Dispatch handler timeout (default 25s).
    pub dispatch_timeout: Duration,
    /// Scheduled-job timeout when the envelope gives none. The application sets it; the setting
    /// `logres.receivers.job-timeout` (`settings::RECEIVERS_JOB_TIMEOUT`) defaults to 10m.
    pub job_default_timeout: Duration,
    /// Overlap lock lease for exclusive scheduled jobs. The application sets it; the setting
    /// `logres.receivers.job-lock-lease` (`settings::RECEIVERS_JOB_LOCK_LEASE`) defaults to 10m.
    pub job_lock_lease: Duration,
    /// Initial completion retry delay. The application sets it; the setting
    /// `logres.receivers.completion-retry-delay` (`settings::RECEIVERS_COMPLETION_RETRY_DELAY`)
    /// defaults to 1s.
    pub completion_retry_delay: Duration,
    /// Optional overlap lock instance for exclusive scheduled jobs.
    pub lock: Option<Lock>,
    /// Completion reporter (defaults to platform client callback).
    pub completion_reporter: Option<CompletionReporter>,
}

/// Validates a named dispatch endpoint name against `[a-z0-9][a-z0-9._-]{0,63}`.
fn validate_endpoint(endpoint: &str) -> Result<(), String> {
    if !endpoint_re().is_match(endpoint) {
        return Err(format!(
            "dispatch endpoint '{}' is malformed: use [a-z0-9][a-z0-9._-]{{0,63}}",
            clean_utf16(endpoint, 200)
        ));
    }
    Ok(())
}

/// Resolves the absolute URL of a dispatch endpoint of this service:
/// `{subscription_target_base_url}{receivers_path}/dispatch/{endpoint}` for a named endpoint
/// (with trailing slashes trimmed from the base and prefix), or `.../dispatch` for the default
/// endpoint when `endpoint` is empty (flowcatalyst contract section 4, named dispatch endpoints).
///
/// Works whether or not the FlowCatalyst module or receivers are enabled, and does not check
/// whether a handler is registered on `endpoint` (owner ruling 2026-12-03).
///
/// # Errors
///
/// Returns an error when `endpoint` is non-empty and does not match `[a-z0-9][a-z0-9._-]{0,63}`,
/// or when `subscription_target_base_url` is absent or blank.
pub fn resolve_dispatch_target(
    subscription_target_base_url: Option<&str>,
    receivers_path: &str,
    endpoint: &str,
) -> Result<String, String> {
    if !endpoint.is_empty() {
        validate_endpoint(endpoint)?;
    }
    let base = subscription_target_base_url
        .map(str::trim)
        .map(|s| s.trim_end_matches('/'))
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "logres.subscription-target-base-url is not set: a dispatch job's target must be an absolute URL, so set it to the address the platform reaches this service at".to_owned()
        })?;
    let prefix = receivers_path.trim().trim_end_matches('/');
    let mut target = format!("{base}{prefix}/dispatch");
    if !endpoint.is_empty() {
        target.push('/');
        target.push_str(endpoint);
    }
    Ok(target)
}

/// One dispatch job as the platform delivers it to a receiver endpoint, for tests (Java
/// `ReceiverTesting.Delivery`, Go `fakeplatform.Job`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TestDelivery {
    /// `X-Dispatch-Job-Id`.
    pub job_id: String,
    /// `X-Event-Type` (the job's code or event type).
    pub event_type: String,
    /// `X-FlowCatalyst-Client` (`{id}:{code}`), or `None` for a platform-scoped delivery.
    pub client_header: Option<String>,
    /// The JSON envelope, or the raw payload for a data-only job.
    pub body: String,
}

impl TestDelivery {
    /// Builds a delivery from a `DISPATCH_JOB` outbox row's payload JSON (batch item). The item's
    /// `metadata` is sent as the envelope's `contextData`, as the platform sends a job's metadata.
    ///
    /// Resolves `clientCode` to `clt_{code}:{code}` just like Java `ReceiverTesting.Delivery.ofJob`
    /// and Go `fakeplatform.JobFromOutbox`; platform-scoped jobs (no `clientCode`) carry no
    /// `X-FlowCatalyst-Client` header.
    ///
    /// # Errors
    ///
    /// Returns an error when `batch_item_json` is not a JSON object with string `id` and `code`.
    pub fn of_job(batch_item_json: &str) -> Result<Self, String> {
        let item: Value =
            serde_json::from_str(batch_item_json).map_err(|e| format!("not JSON: {e}"))?;
        let obj = item
            .as_object()
            .ok_or_else(|| "not a JSON object".to_owned())?;
        let id = obj
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "no id".to_owned())?
            .to_owned();
        let code = obj
            .get("code")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "no code".to_owned())?
            .to_owned();
        let client_code = obj
            .get("clientCode")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let client_id = obj
            .get("clientId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| client_code.as_ref().map(|c| format!("clt_{c}")));
        let client_header = match (&client_id, &client_code) {
            (Some(cid), Some(cc)) => Some(format!("{cid}:{cc}")),
            (Some(_) | None, None) | (None, Some(_)) => None,
        };
        let payload = obj.get("payload").and_then(Value::as_str).unwrap_or("{}");
        if obj
            .get("dataOnly")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            return Ok(Self {
                job_id: id,
                event_type: code,
                client_header,
                body: payload.to_owned(),
            });
        }
        let mut env: BTreeMap<&'static str, Value> = BTreeMap::new();
        env.insert("id", Value::String(id.clone()));
        env.insert("type", Value::String(code.clone()));
        env.insert("attemptNumber", Value::from(1_u32));
        for (src, dst) in [
            ("payloadContentType", "dataContentType"),
            ("source", "source"),
            ("subject", "subject"),
            ("correlationId", "correlationId"),
            ("messageGroup", "messageGroup"),
        ] {
            if let Some(v) = obj
                .get(src)
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                env.insert(dst, Value::String(v.to_owned()));
            }
        }
        if let Some(cid) = client_id {
            env.insert("clientId", Value::String(cid));
        }
        if let Some(cc) = client_code {
            env.insert("clientCode", Value::String(cc));
        }
        if let Some(cd) = context_member(obj.get("metadata")) {
            env.insert("contextData", cd);
        }
        let data_val = serde_json::from_str::<Value>(payload)
            .unwrap_or_else(|_| Value::String(payload.to_owned()));
        env.insert("data", data_val);
        let body = serde_json::to_string(&env).map_err(|e| format!("marshal envelope: {e}"))?;
        Ok(Self {
            job_id: id,
            event_type: code,
            client_header,
            body,
        })
    }

    /// Builds a delivery from an `EVENT` outbox row's payload JSON, under `job_id`. The event's
    /// `contextData` is sent as the envelope's, as the platform copies it onto the job.
    ///
    /// # Errors
    ///
    /// Returns an error when `event_row_json` is not a JSON object with a string `type`, or when
    /// `job_id` is empty.
    pub fn of_event(event_row_json: &str, job_id: &str) -> Result<Self, String> {
        if job_id.is_empty() {
            return Err("no jobId".to_owned());
        }
        let item: Value =
            serde_json::from_str(event_row_json).map_err(|e| format!("not JSON: {e}"))?;
        let obj = item
            .as_object()
            .ok_or_else(|| "not a JSON object".to_owned())?;
        let event_type = obj
            .get("type")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "no type".to_owned())?
            .to_owned();
        let client_code = obj
            .get("clientCode")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && *s != ClientId::platform().as_str())
            .map(ToOwned::to_owned);
        let client_id = client_code.as_ref().map(|c| format!("clt_{c}"));
        let client_header = match (&client_id, &client_code) {
            (Some(cid), Some(cc)) => Some(format!("{cid}:{cc}")),
            (Some(_) | None, None) | (None, Some(_)) => None,
        };
        let mut env: BTreeMap<&'static str, Value> = BTreeMap::new();
        env.insert("id", Value::String(job_id.to_owned()));
        env.insert("type", Value::String(event_type.clone()));
        env.insert("attemptNumber", Value::from(1_u32));
        env.insert(
            "dataContentType",
            Value::String("application/json".to_owned()),
        );
        for key in ["source", "subject", "correlationId", "messageGroup"] {
            if let Some(v) = obj
                .get(key)
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                env.insert(key, Value::String(v.to_owned()));
            }
        }
        if let Some(cid) = client_id {
            env.insert("clientId", Value::String(cid));
        }
        if let Some(cc) = client_code {
            env.insert("clientCode", Value::String(cc));
        }
        if let Some(cd) = context_member(obj.get("contextData")) {
            env.insert("contextData", cd);
        }
        let data_raw = obj.get("data").and_then(Value::as_str).unwrap_or("{}");
        let data_val = serde_json::from_str::<Value>(data_raw)
            .unwrap_or_else(|_| Value::String(data_raw.to_owned()));
        env.insert("data", data_val);
        let body = serde_json::to_string(&env).map_err(|e| format!("marshal envelope: {e}"))?;
        Ok(Self {
            job_id: job_id.to_owned(),
            event_type,
            client_header,
            body,
        })
    }

    /// This delivery with the job's context data replaced, as the platform sends it in the
    /// envelope's `contextData` (Java `ReceiverTesting.Delivery.withContextData`, Go
    /// `fakeplatform.Job.ContextData`): for a job made from an event of another application that
    /// carries context data, say. No entries removes the member.
    ///
    /// # Errors
    ///
    /// Returns an error for a data-only delivery, whose body is the payload alone and carries no
    /// context data.
    pub fn with_context_data(mut self, entries: &[ContextEntry]) -> Result<Self, String> {
        let mut env = match serde_json::from_str::<Value>(&self.body) {
            Ok(Value::Object(m))
                if m.get("id").and_then(Value::as_str) == Some(self.job_id.as_str())
                    && m.get("type").and_then(Value::as_str) == Some(self.event_type.as_str()) =>
            {
                m
            }
            Ok(_) | Err(_) => return Err("a data-only delivery carries no context data".to_owned()),
        };
        env.remove("contextData");
        if !entries.is_empty() {
            env.insert(
                "contextData".to_owned(),
                Value::Array(
                    entries
                        .iter()
                        .map(|e| serde_json::json!({"key": e.key, "value": e.value}))
                        .collect(),
                ),
            );
        }
        self.body = serde_json::to_string(&env).map_err(|e| format!("marshal envelope: {e}"))?;
        Ok(self)
    }

    /// Builds a signed `POST` [`Request`] targeting `path`.
    ///
    /// # Errors
    ///
    /// Returns an error if any header value is invalid HTTP header bytes.
    pub fn signed_request(
        &self,
        path: &str,
        secret: &str,
        now: Timestamp,
    ) -> Result<Request, String> {
        let ts = now.as_second().to_string();
        let sig = hmac_hex(secret, &ts, self.body.as_bytes());
        let mut req = Request::new(Method::POST, path);
        let mut insert_hdr = |name: &str, value: &str| -> Result<(), String> {
            let hn = HeaderName::from_bytes(name.as_bytes())
                .map_err(|e| format!("invalid header name '{name}': {e}"))?;
            let hv = HeaderValue::from_str(value)
                .map_err(|e| format!("invalid header value for '{name}': {e}"))?;
            req.headers.insert(hn, hv);
            Ok(())
        };
        insert_hdr("content-type", "application/json")?;
        insert_hdr(JOB_ID_HEADER, &self.job_id)?;
        insert_hdr(EVENT_TYPE_HEADER, &self.event_type)?;
        if let Some(client_hdr) = &self.client_header {
            insert_hdr(CLIENT_HEADER, client_hdr)?;
        }
        insert_hdr(TIMESTAMP_HEADER, &ts)?;
        insert_hdr(SIGNATURE_HEADER, &sig)?;
        req.body = Bytes::from(self.body.clone().into_bytes());
        Ok(req)
    }
}

/// Signs and delivers `delivery` to the default dispatch endpoint (`POST /fc/dispatch`).
///
/// # Errors
///
/// Returns an error if the request cannot be signed.
pub async fn deliver(
    client: &TestClient,
    secret: &str,
    now: Timestamp,
    delivery: &TestDelivery,
) -> Result<TestResponse, String> {
    deliver_to(client, secret, now, "", delivery).await
}

/// Signs and delivers `delivery` to a named dispatch endpoint (`POST /fc/dispatch/{endpoint}`),
/// or the default endpoint (`POST /fc/dispatch`) when `endpoint` is empty.
///
/// # Errors
///
/// Returns an error when `endpoint` is non-empty and malformed, or if the request cannot be signed.
pub async fn deliver_to(
    client: &TestClient,
    secret: &str,
    now: Timestamp,
    endpoint: &str,
    delivery: &TestDelivery,
) -> Result<TestResponse, String> {
    deliver_to_path(client, "/fc", endpoint, secret, now, delivery).await
}

/// Signs and delivers `delivery` to `{prefix}/dispatch/{endpoint}` (or `{prefix}/dispatch` when
/// `endpoint` is empty).
///
/// # Errors
///
/// Returns an error when `endpoint` is non-empty and malformed, or if the request cannot be signed.
pub async fn deliver_to_path(
    client: &TestClient,
    prefix: &str,
    endpoint: &str,
    secret: &str,
    now: Timestamp,
    delivery: &TestDelivery,
) -> Result<TestResponse, String> {
    let base_prefix = prefix.trim().trim_end_matches('/');
    let mut path = format!("{base_prefix}/dispatch");
    if !endpoint.is_empty() {
        validate_endpoint(endpoint)?;
        path.push('/');
        path.push_str(endpoint);
    }
    let req = delivery.signed_request(&path, secret, now)?;
    Ok(client.send(req).await)
}

/// What [`Receivers::registered`] found, for the start-up checks.
#[derive(Debug, Default)]
pub(crate) struct Registered {
    /// Names every handler, for a message.
    pub(crate) handlers: Vec<String>,
    pub(crate) has_dispatch: bool,
    pub(crate) has_jobs: bool,
    /// The codes of the jobs whose firings may ask for the overlap lock.
    pub(crate) exclusive_jobs: Vec<String>,
}

/// Registry and runtime for FlowCatalyst dispatch and scheduled-job receivers.
pub struct Receivers {
    cfg: ReceiverConfig,
    /// The scheduled jobs' own gate, when it is not the dispatch deliveries'.
    jobs_gate: Option<SignatureGate>,
    ready: Arc<AtomicBool>,
    /// False once `stop` was called. A firing is counted in `running` under this lock, so `stop`
    /// waits for every firing that was accepted.
    accepting: Mutex<bool>,
    running: TaskTracker,
    cancel: CancellationToken,
    dispatch: Mutex<DispatchTable>,
    named: Mutex<HashMap<String, DispatchTable>>,
    jobs: Mutex<HashMap<String, RegisteredJob>>,
    job_types: Mutex<HashMap<String, KnownJobType>>,
}

impl Receivers {
    /// Creates a new [`Receivers`] registry (ready by default).
    #[must_use]
    pub fn new(cfg: ReceiverConfig) -> Self {
        Self {
            cfg,
            jobs_gate: None,
            ready: Arc::new(AtomicBool::new(true)),
            accepting: Mutex::new(true),
            running: TaskTracker::new(),
            cancel: CancellationToken::new(),
            dispatch: Mutex::new(DispatchTable::default()),
            named: Mutex::new(HashMap::new()),
            jobs: Mutex::new(HashMap::new()),
            job_types: Mutex::new(HashMap::new()),
        }
    }

    /// Checks scheduled-job firings with `gate` instead of [`ReceiverConfig::gate`]: they are signed
    /// by the application's service account, a dispatch job by its subscription's or connection's,
    /// which may be another one.
    #[must_use]
    pub fn with_scheduled_jobs_gate(mut self, gate: SignatureGate) -> Self {
        self.jobs_gate = Some(gate);
        self
    }

    pub(crate) const fn config(&self) -> &ReceiverConfig {
        &self.cfg
    }

    /// What has a handler now.
    pub(crate) fn registered(&self) -> Registered {
        let mut found = Registered::default();
        let default = self.dispatch.lock().unwrap_or_else(PoisonError::into_inner);
        found.handlers.extend(default.patterns());
        let named = self.named.lock().unwrap_or_else(PoisonError::into_inner);
        for (endpoint, table) in named.iter() {
            found
                .handlers
                .extend(table.patterns().map(|p| format!("{endpoint}/{p}")));
        }
        found.has_dispatch = !found.handlers.is_empty();
        let jobs = self.jobs.lock().unwrap_or_else(PoisonError::into_inner);
        found.has_jobs = !jobs.is_empty();
        for (code, job) in jobs.iter() {
            found.handlers.push(format!("scheduled job {code}"));
            if !job.opts.always_concurrent {
                found.exclusive_jobs.push(code.clone());
            }
        }
        found.handlers.sort();
        found.exclusive_jobs.sort();
        found
    }

    /// Creates a [`ServicePrincipalProvider`] backed by [`PlatformClient`].
    #[must_use]
    pub fn principal_from_client(client: Arc<PlatformClient>) -> ServicePrincipalProvider {
        Arc::new(move || {
            let client = Arc::clone(&client);
            Box::pin(async move { client.service_principal().await.map_err(|e| e.to_string()) })
        })
    }

    /// Creates a [`CompletionReporter`] backed by [`PlatformClient`].
    #[must_use]
    pub fn reporter_from_client(client: Arc<PlatformClient>) -> CompletionReporter {
        Arc::new(move |instance_id, status, result| {
            let client = Arc::clone(&client);
            Box::pin(async move {
                client
                    .complete_job_instance(&instance_id, &status, result.as_deref())
                    .await
                    .map_err(|e| e.to_string())
            })
        })
    }

    /// Sets receiver readiness (`false` answers 503 UNAVAILABLE).
    pub fn set_ready(&self, ready: bool) {
        self.ready.store(ready, Ordering::Release);
    }

    /// Returns the absolute URL of a dispatch endpoint of this service:
    /// `{logres.subscription-target-base-url}{logres.receivers.path}/dispatch/{endpoint}`
    /// for a named endpoint, or `.../dispatch` for the default endpoint when `endpoint` is empty
    /// (flowcatalyst contract section 4, named dispatch endpoints).
    ///
    /// Ask for it once during application wiring and pass the URL as a value to the use case
    /// building a `DispatchJob` or durable timer. Does not check whether a handler
    /// is registered on `endpoint` (owner ruling 2026-12-03).
    ///
    /// # Errors
    ///
    /// Returns an error when `endpoint` is non-empty and malformed, or when
    /// `subscription_target_base_url` is not set.
    pub fn dispatch_target(&self, endpoint: &str) -> Result<String, String> {
        resolve_dispatch_target(
            self.cfg.subscription_target_base_url.as_deref(),
            &self.cfg.prefix,
            endpoint,
        )
    }

    /// Registers a dispatch handler on the default endpoint (`POST {prefix}/dispatch`).
    ///
    /// # Errors
    ///
    /// Returns an error on malformed or duplicate pattern.
    pub fn on_dispatch(&self, pattern: &str, handler: DispatchHandler) -> Result<(), String> {
        let mut tbl = self
            .dispatch
            .lock()
            .map_err(|_| "dispatch lock poisoned".to_owned())?;
        tbl.register(pattern, handler)
    }

    /// Registers a dispatch handler on a named endpoint (`POST {prefix}/dispatch/{endpoint}`).
    ///
    /// # Errors
    ///
    /// Returns an error on malformed endpoint name or duplicate pattern.
    pub fn on_dispatch_named(
        &self,
        endpoint: &str,
        pattern: &str,
        handler: DispatchHandler,
    ) -> Result<(), String> {
        validate_endpoint(endpoint)?;
        let mut named = self
            .named
            .lock()
            .map_err(|_| "named dispatch lock poisoned".to_owned())?;
        named
            .entry(endpoint.to_owned())
            .or_default()
            .register(pattern, handler)
    }

    /// Registers the handler of a declared job type on the default endpoint
    /// (`POST {prefix}/dispatch`): exactly the job type's code, never a pattern, with its payload
    /// type, so the sender's [`JobType::job`] and this handler cannot disagree on either
    /// (write-path contract section 7b). Data that does not decode into `T` answers `Reject`,
    /// "the data of {code} does not decode into {type}". It is listed by [`Receivers::job_types`]
    /// and need not be declared in the definitions as well.
    ///
    /// # Errors
    ///
    /// A second handler for the code on this endpoint, or a code that has another payload type in
    /// the application: declared in the definitions or received elsewhere (one code has one payload
    /// type).
    pub fn on_job<T>(&self, job_type: &JobType<T>, handler: JobTypeHandler<T>) -> Result<(), String>
    where
        T: DeserializeOwned + Send + 'static,
    {
        self.register_job("", job_type, handler)
    }

    /// [`Receivers::on_job`] on the named endpoint `POST {prefix}/dispatch/{endpoint}`. A durable
    /// timer or a process manager's job is received on a named endpoint of its own.
    ///
    /// # Errors
    ///
    /// As [`Receivers::on_job`], and a malformed endpoint name.
    pub fn on_job_named<T>(
        &self,
        endpoint: &str,
        job_type: &JobType<T>,
        handler: JobTypeHandler<T>,
    ) -> Result<(), String>
    where
        T: DeserializeOwned + Send + 'static,
    {
        validate_endpoint(endpoint)?;
        self.register_job(endpoint, job_type, handler)
    }

    fn register_job<T>(
        &self,
        endpoint: &str,
        job_type: &JobType<T>,
        handler: JobTypeHandler<T>,
    ) -> Result<(), String>
    where
        T: DeserializeOwned + Send + 'static,
    {
        let code = job_type.code();
        let payload = job_type.payload_type();
        // job_types is locked first, then a dispatch table, wherever both are held
        let mut known = self
            .job_types
            .lock()
            .map_err(|_| "job type lock poisoned".to_owned())?;
        if let Some(k) = known.get(code)
            && k.payload != payload
        {
            return Err(format!(
                "job type '{code}' is {} with payload {} and cannot be received with payload {payload}: one code has one payload type",
                k.origin(),
                k.payload
            ));
        }
        let wrapped: DispatchHandler = Arc::new(move |ctx: Context, delivery: Delivery| {
            let handler = Arc::clone(&handler);
            Box::pin(async move {
                let data = match delivery.data {
                    None => None,
                    Some(v) => match serde_json::from_value::<T>(v) {
                        Ok(t) => Some(t),
                        Err(_) => {
                            return Ok(DispatchResult::Reject(format!(
                                "the data of {} does not decode into {}",
                                delivery.meta.event_type,
                                type_name::<T>()
                            )));
                        }
                    },
                };
                handler(
                    ctx,
                    JobDelivery {
                        meta: delivery.meta,
                        data,
                    },
                )
                .await
            })
        });
        if endpoint.is_empty() {
            self.on_dispatch(code, wrapped)?;
        } else {
            self.on_dispatch_named(endpoint, code, wrapped)?;
        }
        let entry = known
            .entry(code.to_owned())
            .or_insert_with(|| KnownJobType {
                payload: payload.to_owned(),
                module: String::new(),
                endpoints: Vec::new(),
            });
        entry.endpoints.push(endpoint.to_owned());
        Ok(())
    }

    /// Records the job types a validated [`Catalog`] declares as sent, so that a registration of
    /// the same code with another payload type fails ([`Receivers::on_job`]). Call it once, after
    /// [`crate::Definitions::catalog`] and before registering handlers.
    ///
    /// # Errors
    ///
    /// When the receivers already know a declared code.
    pub fn declare_job_types(&self, catalog: &Catalog) -> Result<(), String> {
        let mut known = self
            .job_types
            .lock()
            .map_err(|_| "job type lock poisoned".to_owned())?;
        for d in catalog.job_types() {
            if let Some(k) = known.get(&d.code) {
                return Err(format!(
                    "job type '{}' declared by module '{}' is already {}",
                    d.code,
                    d.module,
                    k.origin()
                ));
            }
        }
        for d in catalog.job_types() {
            known.insert(
                d.code.clone(),
                KnownJobType {
                    payload: d.payload_type.clone(),
                    module: d.module.clone(),
                    endpoints: Vec::new(),
                },
            );
        }
        Ok(())
    }

    /// The application's declared job types (write-path contract section 7b), sorted by code: those
    /// its definitions declare ([`Receivers::declare_job_types`]) and those its receivers take
    /// ([`Receivers::on_job`]), one entry per code with the declaring module and the receiving
    /// endpoints. Nothing is found by scanning: a job type is listed only when it was given here.
    #[must_use]
    pub fn job_types(&self) -> Vec<JobTypeEntry> {
        let Ok(known) = self.job_types.lock() else {
            return Vec::new();
        };
        let mut out: Vec<JobTypeEntry> = known
            .iter()
            .map(|(code, k)| {
                let mut endpoints = k.endpoints.clone();
                endpoints.sort();
                JobTypeEntry {
                    code: code.clone(),
                    payload_type: k.payload.clone(),
                    module: k.module.clone(),
                    endpoints,
                }
            })
            .collect();
        out.sort_by(|a, b| a.code.cmp(&b.code));
        out
    }

    /// Registers a scheduled-job handler (`POST {prefix}/scheduled-jobs`).
    ///
    /// # Errors
    ///
    /// Returns an error on malformed or duplicate job code.
    pub fn on_scheduled_job(
        &self,
        code: &str,
        opts: JobOptions,
        handler: JobHandler,
    ) -> Result<(), String> {
        if !job_code_re().is_match(code) {
            return Err(format!("invalid scheduled job code '{code}'"));
        }
        let mut jobs = self
            .jobs
            .lock()
            .map_err(|_| "jobs lock poisoned".to_owned())?;
        if jobs.contains_key(code) {
            return Err(format!("duplicate scheduled job handler '{code}'"));
        }
        jobs.insert(code.to_owned(), RegisteredJob { opts, handler });
        Ok(())
    }

    /// Registers a handler for the platform's three field revocation events
    /// ([`FIELD_WORKER_SUSPENDED_EVENT`], [`FIELD_DEVICE_REVOKED_EVENT`],
    /// [`FIELD_SESSION_REVOKED_EVENT`]; `docs/contracts/sessions-and-login.md` section 15.7).
    ///
    /// The handler gets a [`FieldRevocation`] built from the event data. `Ok(())` acknowledges; an
    /// `Err` is a transient failure and the platform delivers again. An event whose data lacks the
    /// identifier it is about is rejected, since it can never succeed. The application must also
    /// declare a subscription to the three event types.
    ///
    /// # Errors
    ///
    /// Returns an error if any of the three event types already has a handler.
    pub fn on_field_revocation(&self, handler: FieldRevocationHandler) -> Result<(), String> {
        for event_type in [
            FIELD_WORKER_SUSPENDED_EVENT,
            FIELD_DEVICE_REVOKED_EVENT,
            FIELD_SESSION_REVOKED_EVENT,
        ] {
            let handler = Arc::clone(&handler);
            self.on_dispatch(
                event_type,
                Arc::new(move |ctx, delivery| {
                    let handler = Arc::clone(&handler);
                    Box::pin(async move {
                        let Some(event) = delivery
                            .data
                            .as_ref()
                            .and_then(|d| FieldRevocation::from_event(event_type, d))
                        else {
                            return Ok(DispatchResult::Reject(format!(
                                "the data of {event_type} does not say which worker, device or session it is about"
                            )));
                        };
                        handler(ctx, event).await?;
                        Ok(DispatchResult::Ack)
                    })
                }),
            )?;
        }
        Ok(())
    }

    /// Stops accepting scheduled jobs, cancels the running ones (each is reported failed,
    /// "interrupted: the application is stopping"), and waits up to `drain` until their handlers
    /// have ended.
    pub async fn stop(&self, drain: Duration) {
        *self
            .accepting
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = false;
        self.cancel.cancel();
        self.running.close();
        if timeout(drain, self.running.wait()).await.is_err() {
            tracing::warn!(
                jobs = self.running.len(),
                "scheduled jobs still running after drain timeout"
            );
        }
    }

    /// Mounts all registered dispatch and scheduled-job endpoints on `router`.
    pub fn mount(self: &Arc<Self>, router: &mut Router) {
        let prefix = self.cfg.prefix.trim_end_matches('/');
        let opts = RouteOptions {
            registrant: "flowcatalyst".to_owned(),
            ..RouteOptions::default()
        };

        let has_default = self.dispatch.lock().is_ok_and(|g| !g.is_empty());
        if has_default {
            let r = Arc::clone(self);
            router.route(
                Method::POST,
                &format!("{prefix}/dispatch"),
                Arc::new(move |req| {
                    let r = Arc::clone(&r);
                    Box::pin(async move { r.handle_dispatch("", &req).await })
                }),
                opts.clone(),
            );
        }

        let named_names: Vec<String> = self
            .named
            .lock()
            .map(|g| g.keys().cloned().collect())
            .unwrap_or_default();
        for name in named_names {
            let r = Arc::clone(self);
            let ep = name.clone();
            router.route(
                Method::POST,
                &format!("{prefix}/dispatch/{name}"),
                Arc::new(move |req| {
                    let r = Arc::clone(&r);
                    let ep = ep.clone();
                    Box::pin(async move { r.handle_dispatch(&ep, &req).await })
                }),
                opts.clone(),
            );
        }

        let has_jobs = self.jobs.lock().is_ok_and(|g| !g.is_empty());
        if has_jobs {
            let r = Arc::clone(self);
            router.route(
                Method::POST,
                &format!("{prefix}/scheduled-jobs"),
                Arc::new(move |req| {
                    let r = Arc::clone(&r);
                    Box::pin(async move { r.handle_scheduled_job(&req).await })
                }),
                opts,
            );
        }
    }

    /// Handles a dispatch webhook request on `endpoint` (`""` for default).
    ///
    /// # Errors
    ///
    /// Returns [`HttpError`] for auth, validation, mismatch, rejection, or transient failure.
    pub async fn handle_dispatch(
        &self,
        endpoint: &str,
        req: &Request,
    ) -> Result<Response<Body>, HttpError> {
        if !self.ready.load(Ordering::Acquire) {
            return Err(HttpError::new(
                503,
                "UNAVAILABLE",
                "the receivers are not ready",
            ));
        }
        if let Err(failure) = self.cfg.gate.verify(&req.headers, &req.body) {
            return Err(HttpError::new(
                401,
                "UNAUTHENTICATED",
                "the delivery could not be authenticated",
            )
            .with_details(vec![("reason".to_owned(), failure.as_str().to_owned())]));
        }
        let Some(job_id) = single_header(&req.headers, JOB_ID_HEADER, job_id_re()) else {
            return Err(HttpError::validation(
                "the X-Dispatch-Job-Id and X-Event-Type headers are required and must be well formed",
            ));
        };
        let Some(event_type) = single_header(&req.headers, EVENT_TYPE_HEADER, event_type_re())
        else {
            return Err(HttpError::validation(
                "the X-Dispatch-Job-Id and X-Event-Type headers are required and must be well formed",
            ));
        };
        let client = parse_client_header(&req.headers)?;
        let (meta, data, envelope_client) =
            parse_delivery(&job_id, &event_type, client.clone(), &req.body)?;

        if let (Some(env_code), Some(hdr_client)) = (envelope_client.as_deref(), client.as_ref())
            && !env_code.is_empty()
            && env_code != hdr_client.code.as_str()
        {
            return Err(HttpError::new(
                400,
                "CLIENT_MISMATCH",
                "the X-FlowCatalyst-Client header and the envelope's clientCode name different clients",
            ));
        }

        let Some(handler) = self.lookup_dispatch(endpoint, &event_type) else {
            tracing::warn!(job_id = %job_id, event_type = %event_type, "no handler for a dispatch delivery; rejected it");
            return Err(reject_error(&format!("no handler for {event_type}")));
        };

        let principal = (self.cfg.principal)().await.map_err(|_| {
            HttpError::new(
                503,
                "UNAVAILABLE",
                "the application's service principal is not available",
            )
        })?;
        let client_id = client
            .as_ref()
            .map_or_else(ClientId::platform, |c| c.code.clone());
        let ctx = build_delivery_context(
            client_id,
            principal,
            self.cfg.application.clone(),
            meta.correlation_id.clone(),
            &job_id,
        )
        .map_err(|_| HttpError::new(503, "UNAVAILABLE", "the handler failed"))?;

        let correlation_id = meta.correlation_id.clone();
        // the cause goes to the log with what names the delivery; the caller gets a fixed message
        let failed = |cause: &str, answer: &str| {
            tracing::error!(
                job_id = %job_id, event_type = %event_type, correlation_id = %correlation_id,
                error = cause,
                "a dispatch handler failed; answered 503, the platform redelivers"
            );
            let mut e = HttpError::new(503, "UNAVAILABLE", answer);
            e.mark_reported();
            e
        };
        let delivery = Delivery { meta, data };
        // a task of its own, so that a panic is caught and a handler that blocks its thread does not
        // hold the time limit up; it is aborted when it is dropped
        let task =
            AbortOnDropHandle::new(tokio::spawn(async move { handler(ctx, delivery).await }));

        match timeout(self.cfg.dispatch_timeout, task).await {
            Err(_) => Err(failed(
                &format!(
                    "no result after {}; cancelled it",
                    format_human_duration(self.cfg.dispatch_timeout)
                ),
                "the handler did not finish in time",
            )),
            Ok(Err(e)) => Err(failed(&join_failure(e), "the handler failed")),
            Ok(Ok(Err(e))) => Err(failed(&e, "the handler failed")),
            Ok(Ok(Ok(DispatchResult::Ack))) => Ok(json_response(StatusCode::OK, r#"{"ack":true}"#)),
            Ok(Ok(Ok(DispatchResult::Defer(delay)))) => {
                let secs = ceil_defer_seconds(delay).ok_or_else(|| {
                    failed(
                        "it deferred for longer than can be told",
                        "the handler failed",
                    )
                })?;
                Ok(json_response(
                    StatusCode::OK,
                    &format!(r#"{{"ack":false,"delaySeconds":{secs}}}"#),
                ))
            }
            Ok(Ok(Ok(DispatchResult::Reject(reason)))) => {
                if is_java_blank(&reason) {
                    return Err(failed("it rejected without a reason", "the handler failed"));
                }
                Err(reject_error(&reason))
            }
        }
    }

    fn lookup_dispatch(&self, endpoint: &str, event_type: &str) -> Option<DispatchHandler> {
        if endpoint.is_empty() {
            self.dispatch
                .lock()
                .ok()
                .and_then(|g| g.match_handler(event_type))
        } else {
            self.named
                .lock()
                .ok()
                .and_then(|g| g.get(endpoint).and_then(|t| t.match_handler(event_type)))
        }
    }

    /// Handles `POST {prefix}/scheduled-jobs`.
    ///
    /// # Errors
    ///
    /// Returns [`HttpError`] for auth, validation, unknown job code (404), or unavailable (503).
    pub async fn handle_scheduled_job(
        self: &Arc<Self>,
        req: &Request,
    ) -> Result<Response<Body>, HttpError> {
        if !self.ready.load(Ordering::Acquire) {
            return Err(HttpError::new(
                503,
                "UNAVAILABLE",
                "the receivers are not ready",
            ));
        }
        if let Err(failure) = self
            .jobs_gate
            .as_ref()
            .unwrap_or(&self.cfg.gate)
            .verify(&req.headers, &req.body)
        {
            return Err(HttpError::new(
                401,
                "UNAUTHENTICATED",
                "the delivery could not be authenticated",
            )
            .with_details(vec![("reason".to_owned(), failure.as_str().to_owned())]));
        }
        let firing = parse_firing(&req.body)?;
        let job = self
            .jobs
            .lock()
            .ok()
            .and_then(|g| {
                g.get(&firing.job_code).map(|r| RegisteredJob {
                    opts: r.opts,
                    handler: Arc::clone(&r.handler),
                })
            })
            .ok_or_else(|| {
                HttpError::not_found(format!("no handler for scheduled job {}", firing.job_code))
            })?;

        let principal = (self.cfg.principal)().await.map_err(|_| {
            HttpError::new(
                503,
                "UNAVAILABLE",
                "the application's service principal is not available",
            )
        })?;
        {
            let accepting = self
                .accepting
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if !*accepting {
                return Err(HttpError::new(
                    503,
                    "UNAVAILABLE",
                    "the application is stopping",
                ));
            }
            let this = Arc::clone(self);
            self.running
                .spawn(async move { this.run_firing(firing, job, principal).await });
        }

        Ok(json_response(StatusCode::ACCEPTED, r#"{"ok":true}"#))
    }

    async fn run_firing(&self, firing: Firing, job: RegisteredJob, principal: PrincipalId) {
        let ctx = match build_delivery_context(
            ClientId::platform(),
            principal,
            self.cfg.application.clone(),
            firing.correlation_id.clone(),
            &firing.instance_id,
        ) {
            Ok(ctx) => ctx,
            Err(e) => {
                firing_error!(firing, error = %e, "a scheduled job was not run: its context cannot be made");
                return;
            }
        };
        if let Some(outcome) = self.run_as_asked(ctx, &firing, job).await {
            self.report_completion(&firing, outcome).await;
        }
    }

    /// Runs the firing with the exclusion it asks for: how it ended, or `None` when that is
    /// reported already.
    async fn run_as_asked(
        &self,
        ctx: Context,
        firing: &Firing,
        job: RegisteredJob,
    ) -> Option<JobOutcome> {
        if firing.concurrent {
            return self
                .invoke_job(ctx, firing.clone(), job.handler, &AtomicBool::new(false))
                .await;
        }
        if job.opts.always_concurrent {
            firing_error!(
                firing,
                "a scheduled job was not run: it is registered always-concurrent but the platform \
                 asked for an exclusive run"
            );
            return Some(JobOutcome::Raw(
                "FAILURE",
                Some(r#"{"skipped":true,"reason":"not-registered-for-exclusive-run"}"#.to_owned()),
            ));
        }
        let Some(lock) = &self.cfg.lock else {
            firing_error!(
                firing,
                "a scheduled job was not run: the receivers have no lock for an exclusive run"
            );
            return Some(JobOutcome::Failure(
                "no lock instance is configured for the overlap lock".to_owned(),
            ));
        };

        // Set once the timeout or the shutdown is reported, which is before the handler ends.
        let reported = AtomicBool::new(false);
        let held = match (
            LockName::parse(&format!("{LOCK_PREFIX}{}", firing.job_code)),
            LeaseLength::new(self.cfg.job_lock_lease),
        ) {
            (Ok(name), Ok(lease)) => lock
                .with_lock(
                    &LockKey::service(&name),
                    lease,
                    MaxWait::ZERO,
                    async |lease| {
                        let firing = Firing {
                            fencing_token: Some(lease.fencing_token()),
                            ..firing.clone()
                        };
                        self.invoke_job(ctx, firing, job.handler, &reported).await
                    },
                )
                .await
                .map_err(|e| e.to_string()),
            (Err(e), _) | (_, Err(e)) => Err(e.to_string()),
        };
        match held {
            Ok(WithLock::Completed(outcome)) => outcome,
            Ok(WithLock::NotAcquired) => {
                tracing::info!(
                    job_code = %firing.job_code, instance_id = %firing.instance_id,
                    "a scheduled job was skipped: another run holds its lock"
                );
                Some(JobOutcome::Raw(
                    "FAILURE",
                    Some(r#"{"skipped":true,"reason":"lock-held"}"#.to_owned()),
                ))
            }
            Ok(WithLock::Lost(_)) => {
                firing_error!(
                    firing,
                    "a scheduled job lost its overlap lock while it ran; its handler was cancelled"
                );
                (!reported.load(Ordering::Acquire)).then(|| {
                    JobOutcome::Failure("the overlap lock was lost while the job ran".to_owned())
                })
            }
            Err(e) => {
                firing_error!(firing, error = %e, "a scheduled job was not run: its overlap lock could not be taken");
                Some(JobOutcome::Failure(
                    "the overlap lock could not be taken; the job did not run".to_owned(),
                ))
            }
        }
    }

    /// Runs the handler until it has ended, whatever is reported before that: when its time is up
    /// or the application stops, its token is cancelled and the outcome reported at once, and
    /// `None` is returned when it has really ended. Dropping this future (the lock was lost)
    /// cancels the token and aborts the handler.
    async fn invoke_job(
        &self,
        ctx: Context,
        firing: Firing,
        handler: JobHandler,
        reported: &AtomicBool,
    ) -> Option<JobOutcome> {
        let limit = firing.timeout.unwrap_or(self.cfg.job_default_timeout);
        let cancel = CancellationToken::new();
        let _cancelled_on_drop = cancel.clone().drop_guard();
        let (f, token) = (firing.clone(), cancel.clone());
        let mut task =
            AbortOnDropHandle::new(tokio::spawn(async move { handler(ctx, f, token).await }));
        let ended_early = tokio::select! {
            result = &mut task => return Some(settle(&firing, result)),
            () = sleep(limit) => {
                let limit = format_human_duration(limit);
                firing_error!(firing, timeout = %limit, "a scheduled job did not finish in time; cancelled it");
                format!("timed out after {limit}")
            }
            () = self.cancel.cancelled() => "interrupted: the application is stopping".to_owned(),
        };
        cancel.cancel();
        self.report_completion(&firing, JobOutcome::Failure(ended_early))
            .await;
        reported.store(true, Ordering::Release);
        settle(&firing, task.await);
        None
    }

    async fn report_completion(&self, firing: &Firing, outcome: JobOutcome) {
        if !firing.tracks_completion {
            return;
        }
        let Some(reporter) = &self.cfg.completion_reporter else {
            return;
        };
        let (status, payload) = match outcome {
            JobOutcome::Success(None) => ("SUCCESS", None),
            JobOutcome::Success(Some(val)) => {
                let text = serde_json::to_string(&val)
                    .unwrap_or_else(|_| r#"{"unserialisable":true}"#.to_owned());
                ("SUCCESS", Some(sanitise_json_result(&text)))
            }
            JobOutcome::Failure(msg) => {
                let encoded =
                    serde_json::to_string(&msg).unwrap_or_else(|_| "\"error\"".to_owned());
                let raw = format!(r#"{{"error":{encoded}}}"#);
                ("FAILURE", Some(sanitise_json_result(&raw)))
            }
            JobOutcome::Raw(st, body) => (st, body),
        };

        let mut delay = self
            .cfg
            .completion_retry_delay
            .max(Duration::from_millis(1));
        let mut attempt = 0;
        while let Err(e) = reporter(
            firing.instance_id.clone(),
            status.to_owned(),
            payload.clone(),
        )
        .await
        {
            if attempt == COMPLETION_RETRIES {
                firing_error!(firing, status, error = %e, "how a scheduled job ended could not be reported to the platform");
                return;
            }
            attempt += 1;
            sleep(delay).await;
            delay *= 2;
        }
    }
}

/// How a handler's task ended, as it is reported; a failure of the handler itself is logged.
fn settle(firing: &Firing, result: Result<Result<JobResult, String>, JoinError>) -> JobOutcome {
    let error = match result {
        Ok(Ok(JobResult::Success(value))) => return JobOutcome::Success(value),
        Ok(Ok(JobResult::Failure(message))) => return JobOutcome::Failure(message),
        Ok(Err(e)) => {
            firing_error!(firing, error = %e, "a scheduled job failed");
            e
        }
        Err(e) => {
            firing_error!(firing, error = %join_failure(e), "a scheduled job's handler panicked");
            "the handler panicked".to_owned()
        }
    };
    JobOutcome::Failure(error)
}

/// What a handler's panic said, for the log.
fn join_failure(e: JoinError) -> String {
    match e.try_into_panic() {
        Ok(panic) => {
            let text = panic
                .downcast_ref::<&str>()
                .copied()
                .or_else(|| panic.downcast_ref::<String>().map(String::as_str))
                .unwrap_or("a panic without a text");
            format!("the handler panicked: {text}")
        }
        Err(e) => e.to_string(),
    }
}

enum JobOutcome {
    Success(Option<Value>),
    Failure(String),
    Raw(&'static str, Option<String>),
}

fn single_header(headers: &HeaderMap, name: &str, re: &Regex) -> Option<String> {
    let mut vals = headers.get_all(name).iter();
    let first = vals.next()?;
    if vals.next().is_some() {
        return None;
    }
    let s = first.to_str().ok()?;
    if re.is_match(s) {
        Some(s.to_owned())
    } else {
        None
    }
}

fn parse_client_header(headers: &HeaderMap) -> Result<Option<DeliveryClient>, HttpError> {
    let mut vals = headers.get_all(CLIENT_HEADER).iter();
    let first = match vals.next() {
        Some(v) => {
            if vals.next().is_some() {
                return Err(HttpError::validation(
                    "the X-Logres-Client header must be {id}:{code}",
                ));
            }
            v
        }
        None => {
            let mut lvals = headers.get_all(LEGACY_CLIENT_HEADER).iter();
            let Some(lv) = lvals.next() else {
                return Ok(None);
            };
            if lvals.next().is_some() {
                return Err(HttpError::validation(
                    "the X-FlowCatalyst-Client header must be {id}:{code}",
                ));
            }
            lv
        }
    };
    let s = first.to_str().map_err(|_| {
        HttpError::validation("the X-FlowCatalyst-Client header must be {id}:{code}")
    })?;
    let caps = client_re().captures(s).ok_or_else(|| {
        HttpError::validation("the X-FlowCatalyst-Client header must be {id}:{code}")
    })?;
    let id = caps.get(1).map_or("", |m| m.as_str()).to_owned();
    let code_str = caps.get(2).map_or("", |m| m.as_str());
    let code = ClientId::try_from(code_str).map_err(|_| {
        HttpError::validation("the X-FlowCatalyst-Client header must be {id}:{code}")
    })?;
    Ok(Some(DeliveryClient { id, code }))
}

struct UniqueObject(Map<String, Value>);

impl<'de> Deserialize<'de> for UniqueObject {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct UniqueVisitor;
        impl<'de> Visitor<'de> for UniqueVisitor {
            type Value = UniqueObject;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a JSON object with unique keys")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut out = Map::new();
                while let Some((k, v)) = map.next_entry::<String, Value>()? {
                    if out.contains_key(&k) {
                        return Err(DeError::custom(format!("duplicate key '{k}'")));
                    }
                    out.insert(k, v);
                }
                Ok(UniqueObject(out))
            }
        }
        deserializer.deserialize_map(UniqueVisitor)
    }
}

fn parse_delivery(
    job_id: &str,
    event_type: &str,
    client: Option<DeliveryClient>,
    body: &[u8],
) -> Result<(DeliveryMeta, Option<Value>, Option<String>), HttpError> {
    let lenient_obj = serde_json::from_slice::<Value>(body)
        .ok()
        .and_then(|v| match v {
            Value::Object(m) => Some(m),
            Value::Null
            | Value::Bool(_)
            | Value::Number(_)
            | Value::String(_)
            | Value::Array(_) => None,
        });
    let is_envelope = lenient_obj.as_ref().is_some_and(|m| {
        m.get("id").and_then(Value::as_str) == Some(job_id)
            && m.get("type").and_then(Value::as_str) == Some(event_type)
    });

    if !is_envelope {
        let data = serde_json::from_slice::<Value>(body).ok();
        let meta = DeliveryMeta {
            job_id: job_id.to_owned(),
            event_type: event_type.to_owned(),
            client,
            attempt: 0,
            source: String::new(),
            subject: String::new(),
            message_group: String::new(),
            correlation_id: CorrelationId::generate(),
            data_only: true,
            raw: body.to_vec(),
            context_data: Vec::new(),
        };
        return Ok((meta, data, None));
    }

    let UniqueObject(root) = serde_json::from_slice::<UniqueObject>(body).map_err(|_| {
        HttpError::validation("the dispatch envelope is malformed: it has duplicate keys")
    })?;
    let attempt = positive_u32(root.get("attemptNumber")).ok_or_else(|| {
        HttpError::validation(
            "the dispatch envelope is malformed: attemptNumber must be a positive integer",
        )
    })?;
    let source = optional_string(&root, "source")?;
    let subject = optional_string(&root, "subject")?;
    let message_group = optional_string(&root, "messageGroup")?;
    let correlation_raw = optional_string(&root, "correlationId")?;
    let _ = optional_string(&root, "clientId")?;
    let client_code = optional_string(&root, "clientCode")?;
    let context_data = context_data(&root)?;
    let correlation_id = parse_correlation(&correlation_raw);
    let data = root.get("data").cloned();

    let meta = DeliveryMeta {
        job_id: job_id.to_owned(),
        event_type: event_type.to_owned(),
        client,
        attempt,
        source,
        subject,
        message_group,
        correlation_id,
        data_only: false,
        raw: body.to_vec(),
        context_data,
    };
    Ok((meta, data, (!client_code.is_empty()).then_some(client_code)))
}

fn parse_firing(body: &[u8]) -> Result<Firing, HttpError> {
    let UniqueObject(root) = serde_json::from_slice::<UniqueObject>(body).map_err(|_| {
        HttpError::validation(
            "the scheduled-job envelope is malformed: the body must be one JSON object with unique keys",
        )
    })?;
    let job_id = required_string(&root, "jobId", Some(job_id_re()))?;
    let job_code = required_string(&root, "jobCode", Some(job_code_re()))?;
    let instance_id = required_string(&root, "instanceId", Some(job_id_re()))?;
    let fired_str = required_string(&root, "firedAt", None)?;
    let fired_at = parse_rfc3339(&fired_str).ok_or_else(|| {
        HttpError::validation(
            "the scheduled-job envelope is malformed: firedAt must be an RFC 3339 time",
        )
    })?;
    let trigger = required_string(&root, "triggerKind", None)?;
    if trigger != "CRON" && trigger != "MANUAL" {
        return Err(HttpError::validation(
            "the scheduled-job envelope is malformed: triggerKind must be CRON or MANUAL",
        ));
    }
    let tracks_completion = root
        .get("tracksCompletion")
        .and_then(Value::as_bool)
        .ok_or_else(|| {
            HttpError::validation(
                "the scheduled-job envelope is malformed: tracksCompletion must be a boolean",
            )
        })?;
    let concurrent = match root.get("concurrent") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(_) => {
            return Err(HttpError::validation(
                "the scheduled-job envelope is malformed: concurrent must be a boolean",
            ));
        }
    };
    let timeout = match root.get("timeoutSeconds") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let secs = positive_u32(Some(v)).ok_or_else(|| {
                HttpError::validation(
                    "the scheduled-job envelope is malformed: timeoutSeconds must be a positive integer",
                )
            })?;
            Some(Duration::from_secs(u64::from(secs)))
        }
    };
    let sched_str = optional_string(&root, "scheduledFor")?;
    let scheduled_for = if sched_str.is_empty() {
        None
    } else {
        Some(parse_rfc3339(&sched_str).ok_or_else(|| {
            HttpError::validation(
                "the scheduled-job envelope is malformed: scheduledFor must be an RFC 3339 time",
            )
        })?)
    };
    let corr_str = optional_string(&root, "correlationId")?;
    let payload = root.get("payload").filter(|v| !v.is_null()).cloned();

    Ok(Firing {
        job_id,
        job_code,
        instance_id,
        scheduled_for,
        fired_at,
        trigger,
        correlation_id: parse_correlation(&corr_str),
        payload,
        tracks_completion,
        timeout,
        concurrent,
        fencing_token: None,
    })
}

fn required_string(
    root: &Map<String, Value>,
    field: &str,
    re: Option<&Regex>,
) -> Result<String, HttpError> {
    let Some(s) = root.get(field).and_then(Value::as_str) else {
        return Err(HttpError::validation(format!(
            "the scheduled-job envelope is malformed: {field} must be a string"
        )));
    };
    if let Some(regex) = re
        && !regex.is_match(s)
    {
        return Err(HttpError::validation(format!(
            "the scheduled-job envelope is malformed: {field} is not well formed"
        )));
    }
    Ok(s.to_owned())
}

/// The envelope's optional `contextData` (flowcatalyst contract section 4a, "Context data"): absent
/// or null is none; otherwise an array of objects, each with a string `key` and a string `value`
/// (other members of an entry are ignored, so the platform may add some). Anything else refuses the
/// delivery, as a bad `source` or `subject` does.
fn context_data(root: &Map<String, Value>) -> Result<Vec<ContextEntry>, HttpError> {
    let malformed = || {
        HttpError::validation(
            "the dispatch envelope is malformed: contextData must be an array of objects with a string key and a string value",
        )
    };
    let items = match root.get("contextData") {
        None | Some(Value::Null) => return Ok(Vec::new()),
        Some(Value::Array(items)) => items,
        Some(Value::Bool(_) | Value::Number(_) | Value::String(_) | Value::Object(_)) => {
            return Err(malformed());
        }
    };
    items
        .iter()
        .map(|item| {
            let entry = item.as_object().ok_or_else(malformed)?;
            match (entry.get("key"), entry.get("value")) {
                (Some(Value::String(key)), Some(Value::String(value))) => Ok(ContextEntry {
                    key: key.clone(),
                    value: value.clone(),
                }),
                _ => Err(malformed()),
            }
        })
        .collect()
}

/// A `[{key, value}]` list of an outbox row (an item's `metadata`, an event's `contextData`) as the
/// envelope's `contextData`: only its well-formed entries, and `None` when there are none.
fn context_member(list: Option<&Value>) -> Option<Value> {
    let entries: Vec<Value> = list
        .and_then(Value::as_array)?
        .iter()
        .filter_map(|e| {
            let key = e.get("key")?.as_str()?;
            let value = e.get("value")?.as_str()?;
            Some(serde_json::json!({"key": key, "value": value}))
        })
        .collect();
    (!entries.is_empty()).then_some(Value::Array(entries))
}

fn optional_string(root: &Map<String, Value>, field: &str) -> Result<String, HttpError> {
    match root.get(field) {
        None | Some(Value::Null) => Ok(String::new()),
        Some(Value::String(s)) => Ok(s.clone()),
        Some(_) => Err(HttpError::validation(format!(
            "the envelope is malformed: {field} must be a string"
        ))),
    }
}

fn positive_u32(val: Option<&Value>) -> Option<u32> {
    let Value::Number(n) = val? else { return None };
    let s = n.to_string();
    if s.contains('.') || s.contains('e') || s.contains('E') {
        return None;
    }
    let parsed = s.parse::<i64>().ok()?;
    if (1..=i64::from(i32::MAX)).contains(&parsed) {
        u32::try_from(parsed).ok()
    } else {
        None
    }
}

fn parse_rfc3339(s: &str) -> Option<Timestamp> {
    if s.len() > 64 {
        return None;
    }
    seroni_core::parse_instant(s).ok()
}

fn parse_correlation(s: &str) -> CorrelationId {
    if correlation_re().is_match(s)
        && let Ok(id) = CorrelationId::try_from(s)
    {
        return id;
    }
    CorrelationId::generate()
}

fn build_delivery_context(
    client: ClientId,
    principal: PrincipalId,
    app: ApplicationCode,
    correlation: CorrelationId,
    causation: &str,
) -> Result<Context, String> {
    let cause = CausationId::try_from(causation).map_err(|e| e.to_string())?;
    let exec = ExecutionId::try_from(causation).map_err(|e| e.to_string())?;
    Ok(Context::new(client)
        .with_correlation(correlation)
        .with_principal_of_kind(principal, PrincipalKind::Service)
        .with_application(app)
        .with_causation(cause)
        .with_execution(exec))
}

fn ceil_defer_seconds(d: Duration) -> Option<u64> {
    let mut secs = d.as_secs();
    if d.subsec_nanos() > 0 {
        secs = secs.checked_add(1)?;
    }
    (secs <= MAX_DEFER_SECS).then_some(secs)
}

fn is_java_blank(s: &str) -> bool {
    for c in s.chars() {
        if matches!(c, '\u{00A0}' | '\u{2007}' | '\u{202F}') {
            return false;
        }
        let code = c as u32;
        if matches!(code, 0x1C..=0x1F | 0x09..=0x0D | 0x20) || c.is_whitespace() {
            continue;
        }
        return false;
    }
    true
}

fn clean_utf16(text: &str, max_units: usize) -> String {
    let mut units: Vec<u16> = text.encode_utf16().collect();
    if units.len() > max_units {
        let mut end = max_units;
        if end > 0 && (0xD800..=0xDBFF).contains(&units[end - 1]) {
            end -= 1;
        }
        units.truncate(end);
    }
    for u in &mut units {
        if !(0xD800..=0xDFFF).contains(u)
            && let Some(ch) = char::from_u32(u32::from(*u))
            && (ch.is_control() || matches!(ch, '\u{2028}' | '\u{2029}'))
        {
            *u = u16::from(b' ');
        }
    }
    String::from_utf16_lossy(&units)
}

fn sanitise_json_result(raw: &str) -> String {
    let units: Vec<u16> = raw.encode_utf16().collect();
    if units.len() <= MAX_RESULT_CHARS {
        return raw.to_owned();
    }
    let mut end = MAX_RESULT_CHARS;
    if (0xD800..=0xDBFF).contains(&units[end - 1]) {
        end -= 1;
    }
    let preview = String::from_utf16_lossy(&units[..end]);
    let quoted = serde_json::to_string(&preview).unwrap_or_else(|_| "\"\"".to_owned());
    format!(r#"{{"truncated":true,"preview":{quoted}}}"#)
}

fn format_human_duration(d: Duration) -> String {
    if d.as_nanos() > 0 && d.subsec_nanos() == 0 {
        format!("{}s", d.as_secs())
    } else {
        format!("{}ms", d.as_millis())
    }
}

fn reject_error(reason: &str) -> HttpError {
    HttpError::new(422, "REJECTED", clean_utf16(reason, MAX_REASON_CHARS))
        .with_header(OUTCOME_HEADER, "reject")
}

fn json_response(status: StatusCode, body: &str) -> Response<Body> {
    let mut resp = Response::new(Body::from(body.to_owned()));
    *resp.status_mut() = status;
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    resp
}

#[cfg(test)]
mod tests {
    use std::str;

    use seroni_core::{FixedClock, Secret};
    use seroni_http::DispatcherConfig;

    use super::*;

    const SECRET: &str = "whsec-test-only";

    fn test_now() -> Timestamp {
        "2026-12-04T10:15:30Z".parse().unwrap()
    }

    fn make_receivers(base_url: Option<&str>, prefix: &str) -> Arc<Receivers> {
        let cfg = ReceiverConfig {
            prefix: prefix.to_owned(),
            subscription_target_base_url: base_url.map(ToOwned::to_owned),
            application: ApplicationCode::try_from("orders").unwrap(),
            gate: SignatureGate::new(
                Some(Secret::new(SECRET.to_owned())),
                None,
                true,
                Arc::new(FixedClock::at(test_now())),
            ),
            principal: Arc::new(|| {
                Box::pin(async { Ok(PrincipalId::try_from("prn_0FAKEAPPSVC01").unwrap()) })
            }),
            dispatch_timeout: Duration::from_secs(2),
            job_default_timeout: Duration::from_secs(2),
            job_lock_lease: Duration::from_secs(10),
            completion_retry_delay: Duration::from_millis(5),
            lock: None,
            completion_reporter: None,
        };
        Arc::new(Receivers::new(cfg))
    }

    fn ack_handler() -> DispatchHandler {
        Arc::new(|_ctx, _d| Box::pin(async { Ok(DispatchResult::Ack) }))
    }

    #[test]
    fn dispatch_target_follows_settings() {
        let longest = format!("a{}z", "-".repeat(62));
        let cases = [
            (
                "named endpoint",
                Some("https://orders.example.com"),
                "/fc",
                "reminders",
                "https://orders.example.com/fc/dispatch/reminders",
            ),
            (
                "default endpoint",
                Some("https://orders.example.com"),
                "/fc",
                "",
                "https://orders.example.com/fc/dispatch",
            ),
            (
                "base with trailing slash",
                Some("https://orders.example.com/"),
                "/fc",
                "reminders",
                "https://orders.example.com/fc/dispatch/reminders",
            ),
            (
                "base with path and trailing slash, default endpoint",
                Some("https://gateway.example.com/orders/"),
                "/fc",
                "",
                "https://gateway.example.com/orders/fc/dispatch",
            ),
            (
                "custom receivers path",
                Some("https://orders.example.com"),
                "/hooks/platform",
                "reminders",
                "https://orders.example.com/hooks/platform/dispatch/reminders",
            ),
            (
                "longest valid name (64 chars)",
                Some("https://orders.example.com"),
                "/fc",
                longest.as_str(),
                &format!("https://orders.example.com/fc/dispatch/{longest}"),
            ),
        ];
        for (name, base, prefix, endpoint, want) in cases {
            let recv = make_receivers(base, prefix);
            let got = recv.dispatch_target(endpoint).expect(name);
            assert_eq!(got, want, "{name}");
            // Standalone helper agrees without constructing Receivers
            let standalone = resolve_dispatch_target(base, prefix, endpoint).expect(name);
            assert_eq!(standalone, want, "{name}: standalone");
        }
    }

    #[test]
    fn dispatch_target_refuses_malformed_name_and_missing_base_url() {
        let recv = make_receivers(Some("https://orders.example.com"), "/fc");
        let too_long = "a".repeat(65);
        for bad in [
            "BadName",
            "a/b",
            "-reminders",
            "a b",
            "../scheduled-jobs",
            too_long.as_str(),
        ] {
            let err = recv.dispatch_target(bad).expect_err(bad);
            assert!(
                err.contains("is malformed: use [a-z0-9][a-z0-9._-]{0,63}"),
                "{bad}: {err}"
            );
        }

        // Exact same error wording as on_dispatch_named
        let target_err = recv.dispatch_target("BadName").unwrap_err();
        let reg_err = recv
            .on_dispatch_named("BadName", "orders:billing:invoice:created", ack_handler())
            .unwrap_err();
        assert_eq!(target_err, reg_err);

        // Missing or blank base URL fails for both named and default endpoints
        for base in [None, Some(""), Some("   ")] {
            let no_base = make_receivers(base, "/fc");
            for endpoint in ["reminders", ""] {
                let err = no_base.dispatch_target(endpoint).unwrap_err();
                assert!(
                    err.contains("logres.subscription-target-base-url is not set")
                        && err.contains("must be an absolute URL"),
                    "base={base:?} endpoint={endpoint:?}: {err}"
                );
            }
        }
    }

    #[tokio::test]
    async fn field_revocation_registers_all_three_platform_codes() {
        let recv = make_receivers(Some("https://orders.example.com"), "/fc");
        let seen: Arc<Mutex<Vec<FieldRevocation>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&seen);
        recv.on_field_revocation(Arc::new(move |_ctx, ev| {
            let sink = Arc::clone(&sink);
            Box::pin(async move {
                sink.lock().unwrap().push(ev);
                Ok(())
            })
        }))
        .unwrap();
        // A second registration collides on the same codes.
        assert!(
            recv.on_field_revocation(Arc::new(|_c, _e| Box::pin(async { Ok(()) })))
                .is_err()
        );

        let mut router = Router::new();
        recv.mount(&mut router);
        let client = TestClient::new(router.build(DispatcherConfig::default()).unwrap());
        let job = |id: &str, code: &str, payload: &str| {
            TestDelivery::of_job(
                &serde_json::json!({
                    "id": id, "kind": "TASK", "code": code, "source": "platform",
                    "targetUrl": "https://orders.example.com/fc/dispatch",
                    "payload": payload, "payloadContentType": "application/json",
                    "dataOnly": false, "correlationId": "corr-1", "clientCode": "acme"
                })
                .to_string(),
            )
            .unwrap()
        };
        let cases = [
            (
                FIELD_WORKER_SUSPENDED_EVENT,
                r#"{"workerId":"w1","clientId":"c1"}"#,
            ),
            (
                FIELD_DEVICE_REVOKED_EVENT,
                r#"{"deviceId":"d1","clientId":"c1"}"#,
            ),
            (
                FIELD_SESSION_REVOKED_EVENT,
                r#"{"familyId":"f1","clientId":"c1","reason":"REUSE"}"#,
            ),
        ];
        for (i, (code, payload)) in cases.iter().enumerate() {
            let r = deliver(
                &client,
                SECRET,
                test_now(),
                &job(&format!("dj_{i}"), code, payload),
            )
            .await
            .unwrap();
            assert_eq!(r.status, 200, "{code}");
        }
        // Data lacking the identifier the event is about is rejected (422), never delivered.
        let r = deliver(
            &client,
            SECRET,
            test_now(),
            &job(
                "dj_bad",
                FIELD_WORKER_SUSPENDED_EVENT,
                r#"{"clientId":"c1"}"#,
            ),
        )
        .await
        .unwrap();
        assert_eq!(r.status, 422);
        // The code the old registration used is not bound.
        let r = deliver(
            &client,
            SECRET,
            test_now(),
            &job(
                "dj_old",
                "platform:field:session:revoked",
                r#"{"workerId":"w1"}"#,
            ),
        )
        .await
        .unwrap();
        assert_ne!(r.status, 200);

        assert_eq!(
            seen.lock().unwrap().clone(),
            vec![
                FieldRevocation::WorkerSuspended {
                    worker_id: "w1".into(),
                    client_id: Some("c1".into())
                },
                FieldRevocation::DeviceRevoked {
                    device_id: "d1".into(),
                    client_id: Some("c1".into())
                },
                FieldRevocation::SessionRevoked {
                    session_id: Some("f1".into()),
                    worker_id: None,
                    device_id: None,
                    client_id: Some("c1".into()),
                    reason: Some("REUSE".into())
                },
            ]
        );
    }

    #[tokio::test]
    async fn named_dispatch_endpoints_and_deliver_to_route_independently() {
        let recv = make_receivers(Some("https://orders.example.com"), "/fc");
        let evt = "orders:billing:invoice:created";

        // Malformed names (including empty) are rejected on on_dispatch_named
        for bad in ["BadName", "a/b", ""] {
            assert!(recv.on_dispatch_named(bad, evt, ack_handler()).is_err());
        }

        let seen: Arc<Mutex<Vec<(String, String, String)>>> = Arc::new(Mutex::new(Vec::new()));
        let rec = |who: &'static str, result: DispatchResult| -> DispatchHandler {
            let seen = Arc::clone(&seen);
            Arc::new(move |ctx, d| {
                let seen = Arc::clone(&seen);
                let result = result.clone();
                Box::pin(async move {
                    seen.lock().unwrap().push((
                        who.to_owned(),
                        d.meta.job_id,
                        ctx.client().as_str().to_owned(),
                    ));
                    Ok(result)
                })
            })
        };

        recv.on_dispatch(evt, rec("default", DispatchResult::Ack))
            .unwrap();
        recv.on_dispatch_named("notices", evt, rec("notices", DispatchResult::Ack))
            .unwrap();
        recv.on_dispatch_named(
            "registers",
            "orders:billing:*",
            rec("registers", DispatchResult::Defer(Duration::from_secs(30))),
        )
        .unwrap();
        // Duplicate on same named endpoint is rejected
        assert!(
            recv.on_dispatch_named("notices", evt, ack_handler())
                .is_err()
        );

        let mut router = Router::new();
        recv.mount(&mut router);
        let client = TestClient::new(router.build(DispatcherConfig::default()).unwrap());

        let make_job = |id: &str| {
            let batch_item = serde_json::json!({
                "id": id,
                "kind": "TASK",
                "code": evt,
                "source": "orders",
                "targetUrl": "https://orders.example.com/fc/dispatch/notices",
                "payload": r#"{"invoiceId":"inv_1"}"#,
                "payloadContentType": "application/json",
                "dataOnly": false,
                "correlationId": "corr-1",
                "clientCode": "acme"
            })
            .to_string();
            TestDelivery::of_job(&batch_item).unwrap()
        };

        let r_def = deliver(&client, SECRET, test_now(), &make_job("dj_default"))
            .await
            .unwrap();
        assert_eq!(r_def.status, 200);
        assert!(
            str::from_utf8(&r_def.body)
                .unwrap()
                .contains(r#""ack":true"#)
        );

        let r_notices = deliver_to(
            &client,
            SECRET,
            test_now(),
            "notices",
            &make_job("dj_notices"),
        )
        .await
        .unwrap();
        assert_eq!(r_notices.status, 200);
        assert!(
            str::from_utf8(&r_notices.body)
                .unwrap()
                .contains(r#""ack":true"#)
        );

        let r_reg = deliver_to(
            &client,
            SECRET,
            test_now(),
            "registers",
            &make_job("dj_registers"),
        )
        .await
        .unwrap();
        assert_eq!(r_reg.status, 200);
        assert!(
            str::from_utf8(&r_reg.body)
                .unwrap()
                .contains(r#""ack":false"#)
        );

        let r_unknown = deliver_to(
            &client,
            SECRET,
            test_now(),
            "unknown",
            &make_job("dj_unknown"),
        )
        .await
        .unwrap();
        assert_eq!(r_unknown.status, 404);

        // Malformed endpoint name is refused by deliver_to
        assert!(
            deliver_to(&client, SECRET, test_now(), "BadName", &make_job("dj_bad"))
                .await
                .is_err()
        );

        let recorded = seen.lock().unwrap().clone();
        assert_eq!(
            recorded,
            vec![
                (
                    "default".to_owned(),
                    "dj_default".to_owned(),
                    "acme".to_owned()
                ),
                (
                    "notices".to_owned(),
                    "dj_notices".to_owned(),
                    "acme".to_owned()
                ),
                (
                    "registers".to_owned(),
                    "dj_registers".to_owned(),
                    "acme".to_owned()
                ),
            ]
        );
    }

    #[tokio::test]
    async fn context_data_reaches_the_handler_in_order_and_a_malformed_one_is_refused() {
        let recv = make_receivers(Some("https://orders.example.com"), "/fc");
        let evt = "orders:sales:order:placed";
        let seen: Arc<Mutex<Vec<DeliveryMeta>>> = Arc::new(Mutex::new(Vec::new()));
        let seen_ref = Arc::clone(&seen);
        recv.on_dispatch(
            evt,
            Arc::new(move |_ctx, d| {
                let seen = Arc::clone(&seen_ref);
                Box::pin(async move {
                    seen.lock().unwrap().push(d.meta);
                    Ok(DispatchResult::Ack)
                })
            }),
        )
        .unwrap();
        let mut router = Router::new();
        recv.mount(&mut router);
        let client = TestClient::new(router.build(DispatcherConfig::default()).unwrap());

        // an event's context data is copied onto the job and sent in the envelope, in order
        let event_row = serde_json::json!({
            "type": evt,
            "data": r#"{"orderId":"ord_1"}"#,
            "clientCode": "acme",
            "contextData": [
                {"key": "sourceEventId", "value": "01JEVT"},
                {"key": "channel", "value": "web"},
                {"key": "sourceEventId", "value": "second"}
            ]
        })
        .to_string();
        let d = TestDelivery::of_event(&event_row, "dj_1").unwrap();
        assert!(
            d.body.contains(r#""contextData":[{"key":"sourceEventId","value":"01JEVT"},{"key":"channel","value":"web"},{"key":"sourceEventId","value":"second"}]"#),
            "{}",
            d.body
        );
        assert_eq!(
            deliver(&client, SECRET, test_now(), &d)
                .await
                .unwrap()
                .status,
            200
        );

        // a job made directly sends its metadata; one without sends no member
        let item = serde_json::json!({
            "id": "dj_2", "code": evt, "payload": "{}", "clientCode": "acme",
            "metadata": [{"key": "k", "value": "v"}]
        })
        .to_string();
        let job = TestDelivery::of_job(&item).unwrap();
        assert_eq!(
            deliver(&client, SECRET, test_now(), &job)
                .await
                .unwrap()
                .status,
            200
        );
        let bare = TestDelivery::of_job(
            &serde_json::json!({"id": "dj_3", "code": evt, "payload": "{}"}).to_string(),
        )
        .unwrap();
        assert!(!bare.body.contains("contextData"), "{}", bare.body);
        assert_eq!(
            deliver(&client, SECRET, test_now(), &bare)
                .await
                .unwrap()
                .status,
            200
        );

        // a test gives a delivery its context data; a data-only one has none to give
        let given = TestDelivery::of_job(
            &serde_json::json!({"id": "dj_6", "code": evt, "payload": "{}"}).to_string(),
        )
        .unwrap()
        .with_context_data(&[ContextEntry {
            key: "sourceEventId".to_owned(),
            value: "01JGIVEN".to_owned(),
        }])
        .unwrap();
        assert!(
            !given
                .clone()
                .with_context_data(&[])
                .unwrap()
                .body
                .contains("contextData")
        );
        assert_eq!(
            deliver(&client, SECRET, test_now(), &given)
                .await
                .unwrap()
                .status,
            200
        );
        assert_eq!(
            seen.lock()
                .unwrap()
                .pop()
                .unwrap()
                .context_value("sourceEventId"),
            Some("01JGIVEN")
        );

        // a data-only body is the payload alone: no context data
        let data_only = TestDelivery {
            job_id: "dj_4".to_owned(),
            event_type: evt.to_owned(),
            client_header: Some("clt_acme:acme".to_owned()),
            body: r#"{"contextData":[{"key":"k","value":"v"}]}"#.to_owned(),
        };
        assert!(data_only.clone().with_context_data(&[]).is_err());
        assert_eq!(
            deliver(&client, SECRET, test_now(), &data_only)
                .await
                .unwrap()
                .status,
            200
        );

        let metas = seen.lock().unwrap().clone();
        assert_eq!(metas.len(), 4);
        let entry = |k: &str, v: &str| ContextEntry {
            key: k.to_owned(),
            value: v.to_owned(),
        };
        assert_eq!(
            metas[0].context_data,
            vec![
                entry("sourceEventId", "01JEVT"),
                entry("channel", "web"),
                entry("sourceEventId", "second")
            ]
        );
        assert_eq!(metas[0].context_value("sourceEventId"), Some("01JEVT"));
        assert_eq!(metas[0].context_value("missing"), None);
        assert_eq!(metas[1].context_data, vec![entry("k", "v")]);
        for m in &metas[2..] {
            assert!(
                m.context_data.is_empty(),
                "{}: {:?}",
                m.job_id,
                m.context_data
            );
            assert_eq!(m.context_value("k"), None);
        }

        // anything but an array of {key, value} strings is malformed: 400 and no handler
        for bad in [
            r#""k=v""#,
            r#"{"key":"k","value":"v"}"#,
            r#"["k"]"#,
            r#"[null]"#,
            r#"[{"key":"k"}]"#,
            r#"[{"key":"k","value":null}]"#,
            r#"[{"key":1,"value":"v"}]"#,
        ] {
            let body =
                format!(r#"{{"id":"dj_5","type":"{evt}","attemptNumber":1,"contextData":{bad}}}"#);
            let req = TestDelivery {
                job_id: "dj_5".to_owned(),
                event_type: evt.to_owned(),
                client_header: None,
                body,
            };
            let resp = deliver(&client, SECRET, test_now(), &req).await.unwrap();
            assert_eq!(resp.status, 400, "{bad}");
        }
        assert_eq!(
            seen.lock().unwrap().len(),
            4,
            "a refused delivery ran its handler"
        );
    }

    #[tokio::test]
    async fn named_only_receivers_returns_404_on_default_and_serves_named() {
        let recv = make_receivers(Some("https://orders.example.com"), "/fc");
        let evt = "orders:reminders:due";
        recv.on_dispatch_named("pm", evt, ack_handler()).unwrap();

        let mut router = Router::new();
        recv.mount(&mut router);
        let client = TestClient::new(router.build(DispatcherConfig::default()).unwrap());

        let event_row = serde_json::json!({
            "specVersion": "1.0",
            "type": evt,
            "source": "orders:reminders",
            "subject": "reminders.order.ord_1",
            "data": r#"{"orderId":"ord_1"}"#,
            "correlationId": "corr-1"
        })
        .to_string();
        let d = TestDelivery::of_event(&event_row, "dj_pm").unwrap();
        assert_eq!(d.client_header, None);

        // Default route is not mounted -> 404 before signature checks
        let r_def = deliver(&client, SECRET, test_now(), &d).await.unwrap();
        assert_eq!(r_def.status, 404);

        // Named route requires signature (401 unsigned) and accepts signed delivery (200)
        let unsigned = Request::new(Method::POST, "/fc/dispatch/pm");
        assert_eq!(client.send(unsigned).await.status, 401);

        let r_pm = deliver_to(&client, SECRET, test_now(), "pm", &d)
            .await
            .unwrap();
        assert_eq!(r_pm.status, 200);
    }

    #[tokio::test]
    async fn logres_headers_accepted_and_preferred_over_legacy() {
        let recv = make_receivers(None, "/fc");
        let evt = "orders:billing:invoice:created";
        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen_clone = Arc::clone(&seen);
        recv.on_dispatch(
            evt,
            Arc::new(move |ctx, _d: Delivery| {
                let seen = Arc::clone(&seen_clone);
                Box::pin(async move {
                    seen.lock().unwrap().push(ctx.client().as_str().to_owned());
                    Ok(DispatchResult::Ack)
                })
            }),
        )
        .unwrap();

        let mut router = Router::new();
        recv.mount(&mut router);
        let client = TestClient::new(router.build(DispatcherConfig::default()).unwrap());

        let body = format!(
            r#"{{"id":"dj_1","type":"{evt}","attemptNumber":1,"clientCode":"acme","data":"{{\"invoiceId\":\"42\"}}"}}"#
        );
        let ts = test_now().as_second().to_string();
        let sig = hmac_hex(SECRET, &ts, body.as_bytes());

        let build_req = |headers: &[(&str, &str)]| {
            let mut req = Request::new(Method::POST, "/fc/dispatch");
            req.headers.insert(
                HeaderName::from_static("content-type"),
                HeaderValue::from_static("application/json"),
            );
            for (k, v) in headers {
                req.headers.insert(
                    HeaderName::from_bytes(k.as_bytes()).unwrap(),
                    HeaderValue::from_str(v).unwrap(),
                );
            }
            req.body = Bytes::from(body.as_bytes().to_vec());
            req
        };

        let logres_req = build_req(&[
            ("x-dispatch-job-id", "dj_1"),
            ("x-event-type", evt),
            ("x-logres-signature", &sig),
            ("x-logres-timestamp", &ts),
            ("x-logres-client", "clt_1:acme"),
        ]);
        assert_eq!(client.send(logres_req).await.status, 200);

        let legacy_req = build_req(&[
            ("x-dispatch-job-id", "dj_1"),
            ("x-event-type", evt),
            ("x-flowcatalyst-signature", &sig),
            ("x-flowcatalyst-timestamp", &ts),
            ("x-flowcatalyst-client", "clt_1:acme"),
        ]);
        assert_eq!(client.send(legacy_req).await.status, 200);

        let bad_sig = "0".repeat(64);
        let precedence_req = build_req(&[
            ("x-dispatch-job-id", "dj_1"),
            ("x-event-type", evt),
            ("x-logres-signature", &sig),
            ("x-logres-timestamp", &ts),
            ("x-logres-client", "clt_1:acme"),
            ("x-flowcatalyst-signature", &bad_sig),
            ("x-flowcatalyst-timestamp", "2020-01-01T00:00:00.000Z"),
            ("x-flowcatalyst-client", "clt_1:wrong"),
        ]);
        assert_eq!(client.send(precedence_req).await.status, 200);

        assert_eq!(*seen.lock().unwrap(), vec!["acme", "acme", "acme"]);
    }
}
