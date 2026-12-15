//! Client-lifecycle dispatch endpoint metadata, definition sync types, and exemption rules
//! (`docs/contracts/tenant-lifecycle.md` §§4.2, 8, 12, 18a).
//!
//! Platform receiver wiring (`serve_client_lifecycle`, `serve_client_lifecycle_with_client`,
//! `gate_dispatch`, `on_dispatch_gated`) lives in `seroni_logres::client_lifecycle`.

use serde::{Deserialize, Serialize};

use crate::module::ClientRegistry;
use crate::runs::{EXPORT_KIND_NAME, TRANSITION_KIND_NAME};
use crate::state::{EVENT_NAMES, event_type};

/// Named dispatch endpoint dedicated to client lifecycle announcements and timers:
/// `POST {flowcatalyst.receivers.path}/dispatch/client-lifecycle`.
pub const ENDPOINT_NAME: &str = "client-lifecycle";

/// Platform announcement event type (`platform:lifecycle:client:changed`).
pub const ANNOUNCEMENT_TYPE: &str = "platform:lifecycle:client:changed";

/// Platform subscription code declared for client lifecycle announcements.
pub const LIFECYCLE_SUBSCRIPTION: &str = "client-lifecycle";

/// Returns the dispatch-code pattern handled by the `client-lifecycle` endpoint:
/// `{application}:client-lifecycle:*`.
#[must_use]
pub fn job_code_pattern(application: &str) -> String {
    format!("{application}:client-lifecycle:*")
}

/// Returns the long-run kinds belonging to this module whose deliveries bypass the client gate.
#[must_use]
pub fn run_kinds() -> [&'static str; 2] {
    [TRANSITION_KIND_NAME, EXPORT_KIND_NAME]
}

/// Platform event-type definition contributed by `seroni-client-lifecycle`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LifecycleEventTypeDef {
    /// Qualified event type code (`{application}:lifecycle:client:{what}`).
    pub code: String,
    /// Human-readable display name.
    pub name: String,
    /// Description shown in the FlowCatalyst platform catalog.
    pub description: String,
}

/// Platform subscription definition contributed by `seroni-client-lifecycle`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LifecycleSubscriptionDef {
    /// Subscription code (`client-lifecycle`).
    pub code: String,
    /// Display name.
    pub name: String,
    /// Description.
    pub description: String,
    /// Target path (`{receivers_path}/dispatch/client-lifecycle`).
    pub target: String,
    /// Subscribed event types (`["platform:lifecycle:client:changed"]`).
    pub event_types: Vec<String>,
}

/// Sync definitions contributed by `seroni-client-lifecycle` (contract §10 & §18a).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LifecycleDefinitions {
    /// Subscription for `platform:lifecycle:client:changed`.
    pub subscription: LifecycleSubscriptionDef,
    /// All 14 `{application}:lifecycle:client:*` event types.
    pub event_types: Vec<LifecycleEventTypeDef>,
}

/// Builds the platform sync definitions for `application` and `receivers_path` (e.g. `"/fc"`).
#[must_use]
pub fn lifecycle_definitions(application: &str, receivers_path: &str) -> LifecycleDefinitions {
    let prefix = receivers_path.trim().trim_end_matches('/');
    let subscription = LifecycleSubscriptionDef {
        code: LIFECYCLE_SUBSCRIPTION.to_owned(),
        name: "Client lifecycle".to_owned(),
        description: "The platform's announcements that this application's answer about a client \
            changed, delivered to the named dispatch endpoint 'client-lifecycle'."
            .to_owned(),
        target: format!("{prefix}/dispatch/{ENDPOINT_NAME}"),
        event_types: vec![ANNOUNCEMENT_TYPE.to_owned()],
    };
    let event_types = EVENT_NAMES
        .iter()
        .map(|what| LifecycleEventTypeDef {
            code: event_type(application, what),
            name: format!("Client {}", what.replace('-', " ")),
            description: format!(
                "The client lifecycle of this application: {what}. The data names the client, \
                 its states, the offboarding and the runs by id; never a reason, a name or \
                 customer data."
            ),
        })
        .collect();
    LifecycleDefinitions {
        subscription,
        event_types,
    }
}

impl ClientRegistry {
    /// Reports whether a delivery on `endpoint` with `event_type` is exempt from the client gate
    /// (the `client-lifecycle` endpoint itself and this module's long-run kinds on `long-runs`).
    #[must_use]
    pub fn is_exempt_delivery(&self, endpoint: &str, event_type: &str) -> bool {
        if endpoint == ENDPOINT_NAME {
            return true;
        }
        if endpoint == seroni_longrun::ENDPOINT_NAME {
            let app = self.inner.application_code();
            return run_kinds()
                .iter()
                .any(|k| event_type == format!("{app}:long-run:{k}"));
        }
        false
    }
}
