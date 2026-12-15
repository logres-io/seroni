//! FlowCatalyst platform source and receiver integration for [`seroni_client_lifecycle`]
//! (`docs/contracts/tenant-lifecycle.md` §§4.2, 8, 12, 18a).

use std::fmt;
use std::sync::Arc;

use jiff::Timestamp;
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use reqwest::Method;
use serde::Deserialize;
use serde_json::{Map, Value};
use seroni_client_lifecycle::{
    ANNOUNCEMENT_TYPE, Admission, ClaimAnswer, ClientRegistry, Disposition, ENDPOINT_NAME,
    LifecycleDefinitions, LifecycleJob, MODULE_ID, PLATFORM_ACTIVE, PLATFORM_INACTIVE,
    PLATFORM_SUSPENDED, PlatformOffboarding, PlatformSource, PlatformState, PurgeProof,
    SourceError, job_code_pattern, lifecycle_definitions,
};
use seroni_core::{BoxFuture, ClientId, Problem, StartupError, instant_text, parse_instant};

use crate::client::{PlatformClient, PlatformError, PlatformErrorKind};
use crate::receivers::{DispatchHandler, DispatchResult, Receivers};

fn map_platform_error(err: PlatformError) -> SourceError {
    if matches!(err.kind, PlatformErrorKind::Other) {
        SourceError::unavailable(err.message)
    } else {
        SourceError::protocol(err.message)
    }
}

/// Production [`PlatformSource`] backed by [`PlatformClient`] over the section 18a HTTP wire contract.
#[derive(Clone)]
pub struct PlatformLifecycleSource {
    client: Arc<PlatformClient>,
}

impl fmt::Debug for PlatformLifecycleSource {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PlatformLifecycleSource")
            .field("application", self.client.application())
            .field("enabled", &self.client.enabled())
            .finish()
    }
}

impl PlatformLifecycleSource {
    /// Wraps `client` as a [`PlatformSource`].
    #[must_use]
    pub const fn new(client: Arc<PlatformClient>) -> Self {
        Self { client }
    }

    /// Returns the underlying [`PlatformClient`].
    #[must_use]
    pub const fn client(&self) -> &Arc<PlatformClient> {
        &self.client
    }

    fn app_path(&self) -> String {
        format!("/api/applications/{}", self.client.application().as_str())
    }
}

fn encode_segment(segment: &str) -> String {
    utf8_percent_encode(segment, NON_ALPHANUMERIC).to_string()
}

fn clean_text(raw: &str, max_chars: usize) -> String {
    raw.chars()
        .filter(|c| !c.is_control())
        .take(max_chars)
        .collect()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireOffboarding {
    #[serde(default)]
    id: String,
    #[serde(default)]
    announced_at: String,
    #[serde(default)]
    offboard_date: String,
    #[serde(default)]
    claimed_at: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireClientState {
    #[serde(default)]
    client_id: String,
    #[serde(default)]
    identifier: String,
    #[serde(default)]
    status: String,
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    entitled_at: Option<String>,
    #[serde(default)]
    offboarding: Option<WireOffboarding>,
    #[serde(default)]
    revision: i64,
}

impl WireClientState {
    fn into_state(self) -> Result<PlatformState, SourceError> {
        let client = ClientId::new(&self.identifier).map_err(|e| {
            SourceError::protocol(format!(
                "the platform answered a client whose identifier is not a client code: {e}"
            ))
        })?;
        if self.client_id.is_empty() {
            return Err(SourceError::protocol(
                "the platform answered a client without its id",
            ));
        }
        match self.status.as_str() {
            PLATFORM_ACTIVE | PLATFORM_SUSPENDED | PLATFORM_INACTIVE => {}
            other => {
                return Err(SourceError::protocol(format!(
                    "the platform answered a client status '{}' this version does not know",
                    clean_text(other, 40)
                )));
            }
        }
        let entitled_at = match self.entitled_at.as_deref().filter(|s| !s.is_empty()) {
            Some(s) => Some(parse_instant(s).map_err(|e| {
                SourceError::protocol(format!("invalid entitledAt timestamp: {e}"))
            })?),
            None => None,
        };
        let offboarding = match self.offboarding {
            Some(o) => {
                if o.id.is_empty() || o.announced_at.is_empty() || o.offboard_date.is_empty() {
                    return Err(SourceError::protocol(
                        "the platform answered an offboarding without its id, announcement or date",
                    ));
                }
                let announced_at = parse_instant(&o.announced_at).map_err(|e| {
                    SourceError::protocol(format!("invalid offboarding announcedAt: {e}"))
                })?;
                let offboard_date = parse_instant(&o.offboard_date).map_err(|e| {
                    SourceError::protocol(format!("invalid offboarding offboardDate: {e}"))
                })?;
                let claimed_at = match o.claimed_at.as_deref().filter(|s| !s.is_empty()) {
                    Some(s) => Some(parse_instant(s).map_err(|e| {
                        SourceError::protocol(format!("invalid offboarding claimedAt: {e}"))
                    })?),
                    None => None,
                };
                Some(PlatformOffboarding {
                    id: o.id,
                    announced_at,
                    offboard_date,
                    claimed_at,
                })
            }
            None => None,
        };
        Ok(PlatformState {
            platform_id: self.client_id,
            client: Some(client),
            status: self.status,
            enabled: self.enabled,
            entitled_at,
            offboarding,
            revision: self.revision,
        })
    }
}

#[derive(Deserialize)]
struct WireList {
    #[serde(default)]
    items: Vec<WireClientState>,
}

#[derive(Deserialize)]
struct WireClaim {
    #[serde(default)]
    result: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireReport {
    #[serde(default)]
    reported_at: String,
}

impl PlatformSource for PlatformLifecycleSource {
    fn list(&self) -> BoxFuture<'_, Result<Vec<PlatformState>, SourceError>> {
        Box::pin(async move {
            let path = format!("{}/client-states", self.app_path());
            let val = self
                .client
                .exchange(Method::GET, &path, &[], None, false)
                .await
                .map_err(map_platform_error)?;
            let list: WireList = serde_json::from_value(val)
                .map_err(|e| SourceError::protocol(format!("invalid client-states list: {e}")))?;
            list.items
                .into_iter()
                .map(WireClientState::into_state)
                .collect()
        })
    }

    fn one<'a>(
        &'a self,
        platform_id: &'a str,
    ) -> BoxFuture<'a, Result<Option<PlatformState>, SourceError>> {
        Box::pin(async move {
            let path = format!(
                "{}/client-states/{}",
                self.app_path(),
                encode_segment(platform_id)
            );
            match self
                .client
                .exchange(Method::GET, &path, &[], None, false)
                .await
            {
                Ok(val) => {
                    let wire: WireClientState = serde_json::from_value(val).map_err(|e| {
                        SourceError::protocol(format!("invalid client-state payload: {e}"))
                    })?;
                    wire.into_state().map(Some)
                }
                Err(err) if err.status == 404 && err.code == "CLIENT_STATE_NOT_FOUND" => Ok(None),
                Err(err) => Err(map_platform_error(err)),
            }
        })
    }

    fn claim<'a>(
        &'a self,
        offboarding_id: &'a str,
    ) -> BoxFuture<'a, Result<ClaimAnswer, SourceError>> {
        Box::pin(async move {
            let path = format!(
                "{}/client-offboardings/{}/claim",
                self.app_path(),
                encode_segment(offboarding_id)
            );
            let empty = Value::Object(Map::new());
            let val = self
                .client
                .exchange(Method::POST, &path, &[], Some(&empty), false)
                .await
                .map_err(map_platform_error)?;
            let wire: WireClaim = serde_json::from_value(val)
                .map_err(|e| SourceError::protocol(format!("invalid claim response: {e}")))?;
            match wire.result.as_str() {
                "ACCEPTED" => Ok(ClaimAnswer::Accepted),
                "CANCELLED" => Ok(ClaimAnswer::Cancelled),
                "UNKNOWN" => Ok(ClaimAnswer::Unknown),
                other => Err(SourceError::protocol(format!(
                    "the platform answered a claim with '{}', which this version does not know",
                    clean_text(other, 40)
                ))),
            }
        })
    }

    fn report<'a>(
        &'a self,
        offboarding_id: &'a str,
        proof: &'a PurgeProof,
    ) -> BoxFuture<'a, Result<Timestamp, SourceError>> {
        Box::pin(async move {
            let path = format!(
                "{}/client-offboardings/{}/report",
                self.app_path(),
                encode_segment(offboarding_id)
            );
            let mut body = Map::new();
            body.insert(
                "purgeStartedAt".to_owned(),
                Value::String(instant_text(proof.purge_started_at)),
            );
            if let Some(key_at) = proof.key_destroyed_at {
                body.insert(
                    "keyDestroyedAt".to_owned(),
                    Value::String(instant_text(key_at)),
                );
            }
            body.insert(
                "purgedAt".to_owned(),
                Value::String(instant_text(proof.purged_at)),
            );
            body.insert(
                "noCopyAfter".to_owned(),
                Value::String(instant_text(proof.no_copy_after)),
            );
            let val = self
                .client
                .exchange(Method::POST, &path, &[], Some(&Value::Object(body)), false)
                .await
                .map_err(map_platform_error)?;
            let wire: WireReport = serde_json::from_value(val)
                .map_err(|e| SourceError::protocol(format!("invalid report response: {e}")))?;
            parse_instant(&wire.reported_at)
                .map_err(|e| SourceError::protocol(format!("invalid reportedAt timestamp: {e}")))
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AnnouncementPayload {
    #[serde(default)]
    client_id: String,
}

fn map_disposition(d: Disposition) -> DispatchResult {
    match d.retry_in {
        Some(delay) => DispatchResult::Defer(delay),
        None => DispatchResult::Ack,
    }
}

fn url_path_of(url: &str) -> Option<&str> {
    let after_scheme = url.split_once("://").map_or(url, |(_, rest)| rest);
    let idx = after_scheme.find('/')?;
    Some(&after_scheme[idx..])
}

/// Mounts the `client-lifecycle` named dispatch endpoint on `receivers` using `source` and connects
/// `registry` to the platform.
///
/// # Errors
///
/// Returns [`StartupError`] on static-clients conflict, missing `subscription-target-base-url`,
/// invalid application/target, or duplicate handler registration.
pub fn serve_client_lifecycle(
    receivers: &Receivers,
    application: &str,
    source: Arc<dyn PlatformSource>,
    registry: &ClientRegistry,
) -> Result<LifecycleDefinitions, StartupError> {
    if registry.is_static() {
        return Err(StartupError::new(vec![Problem::new(
            Some(MODULE_ID.as_str()),
            Some("serve_client_lifecycle"),
            "the client lifecycle names its clients in code (static_clients); it cannot also take \
             them from the platform",
        )]));
    }

    let target = receivers.dispatch_target(ENDPOINT_NAME).map_err(|msg| {
        StartupError::new(vec![Problem::new(
            Some(MODULE_ID.as_str()),
            Some("flowcatalyst.subscription-target-base-url"),
            msg,
        )])
    })?;

    registry.connect_platform(source, application, &target)?;

    let reg_ann = registry.clone();
    receivers
        .on_dispatch_named(
            ENDPOINT_NAME,
            ANNOUNCEMENT_TYPE,
            Arc::new(move |cx, delivery| {
                let reg = reg_ann.clone();
                Box::pin(async move {
                    let payload: AnnouncementPayload = match delivery.data {
                        Some(val) => serde_json::from_value(val)
                            .map_err(|e| format!("invalid announcement payload: {e}"))?,
                        None => serde_json::from_slice(&delivery.meta.raw)
                            .map_err(|e| format!("invalid raw announcement payload: {e}"))?,
                    };
                    if !payload.client_id.starts_with("clt_") {
                        return Ok(DispatchResult::Reject(
                            "the announcement names no client id".to_owned(),
                        ));
                    }
                    let disp = reg
                        .announced(&cx, &payload.client_id)
                        .await
                        .map_err(|e| e.to_string())?;
                    Ok(map_disposition(disp))
                })
            }),
        )
        .map_err(|msg| {
            StartupError::new(vec![Problem::new(
                Some(MODULE_ID.as_str()),
                Some("serve_client_lifecycle"),
                msg,
            )])
        })?;

    let pattern = job_code_pattern(application);
    let reg_job = registry.clone();
    receivers
        .on_dispatch_named(
            ENDPOINT_NAME,
            &pattern,
            Arc::new(move |cx, delivery| {
                let reg = reg_job.clone();
                Box::pin(async move {
                    if cx.client().is_platform() {
                        return Ok(DispatchResult::Reject(
                            "a job of the client lifecycle names no client".to_owned(),
                        ));
                    }
                    let job: LifecycleJob = match delivery.data {
                        Some(val) => serde_json::from_value(val)
                            .map_err(|e| format!("invalid lifecycle job payload: {e}"))?,
                        None => serde_json::from_slice(&delivery.meta.raw)
                            .map_err(|e| format!("invalid raw lifecycle job payload: {e}"))?,
                    };
                    let disp = reg.deliver(&cx, &job).await.map_err(|e| e.to_string())?;
                    Ok(map_disposition(disp))
                })
            }),
        )
        .map_err(|msg| {
            StartupError::new(vec![Problem::new(
                Some(MODULE_ID.as_str()),
                Some("serve_client_lifecycle"),
                msg,
            )])
        })?;

    let prefix = target
        .rsplit_once("/dispatch/")
        .and_then(|(head, _)| url_path_of(head))
        .unwrap_or("/fc");

    Ok(lifecycle_definitions(application, prefix))
}

/// Convenience wrapper over [`serve_client_lifecycle`] taking a FlowCatalyst [`PlatformClient`].
///
/// # Errors
///
/// Returns [`StartupError`] when the platform is disabled, static clients are configured, or
/// receiver registration fails.
pub fn serve_client_lifecycle_with_client(
    receivers: &Receivers,
    platform: Arc<PlatformClient>,
    registry: &ClientRegistry,
) -> Result<LifecycleDefinitions, StartupError> {
    if registry.is_static() {
        return Err(StartupError::new(vec![Problem::new(
            Some(MODULE_ID.as_str()),
            Some("serve_client_lifecycle"),
            "the client lifecycle names its clients in code (static_clients); it cannot also take \
             them from the platform",
        )]));
    }
    if !platform.enabled() {
        return Err(StartupError::new(vec![Problem::new(
            Some(MODULE_ID.as_str()),
            Some("flowcatalyst.enabled"),
            "must be true for the client lifecycle to take its clients from the platform; \
             without the platform, build it with static_clients",
        )]));
    }
    let app = platform.application().as_str().to_owned();
    let source = Arc::new(PlatformLifecycleSource::new(platform));
    serve_client_lifecycle(receivers, &app, source, registry)
}

/// Wraps a [`DispatchHandler`] for the default dispatch endpoint so deliveries pass through
/// [`ClientRegistry::admit`] before invoking `handler`.
#[must_use]
pub fn gate_dispatch(registry: &ClientRegistry, handler: DispatchHandler) -> DispatchHandler {
    gate_dispatch_for(registry, "", handler)
}

/// Wraps a [`DispatchHandler`] for `endpoint` (`""` for default) so non-exempt deliveries pass
/// through [`ClientRegistry::admit`] before invoking `handler`.
#[must_use]
pub fn gate_dispatch_for(
    registry: &ClientRegistry,
    endpoint: impl Into<String>,
    handler: DispatchHandler,
) -> DispatchHandler {
    let reg = registry.clone();
    let endpoint = endpoint.into();
    Arc::new(move |cx, delivery| {
        let reg = reg.clone();
        let handler = Arc::clone(&handler);
        let endpoint = endpoint.clone();
        Box::pin(async move {
            if !reg.is_exempt_delivery(&endpoint, &delivery.meta.event_type) {
                match reg.admit(&cx).await.map_err(|e| e.to_string())? {
                    Admission::Admit => {}
                    Admission::Hold(delay) => return Ok(DispatchResult::Defer(delay)),
                    Admission::Drop => return Ok(DispatchResult::Ack),
                    Admission::Refuse(reason) => return Ok(DispatchResult::Reject(reason)),
                }
            }
            handler(cx, delivery).await
        })
    })
}

/// Registers a client-gated handler on the default dispatch endpoint (`POST {prefix}/dispatch`).
///
/// # Errors
///
/// Returns an error on malformed or duplicate pattern.
pub fn on_dispatch_gated(
    receivers: &Receivers,
    registry: &ClientRegistry,
    pattern: &str,
    handler: DispatchHandler,
) -> Result<(), String> {
    receivers.on_dispatch(pattern, gate_dispatch(registry, handler))
}

/// Registers a client-gated handler on a named dispatch endpoint
/// (`POST {prefix}/dispatch/{endpoint}`).
///
/// # Errors
///
/// Returns an error on malformed endpoint name or duplicate pattern.
pub fn on_dispatch_named_gated(
    receivers: &Receivers,
    registry: &ClientRegistry,
    endpoint: &str,
    pattern: &str,
    handler: DispatchHandler,
) -> Result<(), String> {
    receivers.on_dispatch_named(
        endpoint,
        pattern,
        gate_dispatch_for(registry, endpoint, handler),
    )
}
