//! Operators-only feature flags admin section (`GET /api/admin/flags`).

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use seroni_core::ApplicationCode;
use seroni_flags::{FlagState, FlagStore};
use seroni_http::HttpError;
use seroni_http::ops::OperationBuilder;
use seroni_openapi_derive::ApiSchema;

use crate::registry::{AdminRegistry, json_ok};
use crate::section::{AdminOperation, AdminSection};

/// Returns the flags view permission (`"{app}:admin:flags:view"`).
#[must_use]
pub fn flags_view_permission(app: &ApplicationCode) -> String {
    format!("{}:admin:flags:view", app.as_str())
}

/// Returns the flags manage permission (`"{app}:admin:flags:manage"`).
#[must_use]
pub fn flags_manage_permission(app: &ApplicationCode) -> String {
    format!("{}:admin:flags:manage", app.as_str())
}

/// Wire summary of a stored feature flag.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct AdminFlagSummary {
    /// Flag key.
    pub key: String,
    /// Whether the flag kill switch is engaged.
    pub killed: bool,
    /// Optional default value serialized as JSON text.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_value: Option<String>,
}

/// Wire list of feature flags.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct AdminFlagList {
    /// Snapshot revision token.
    pub revision: String,
    /// Stored flags sorted by key.
    pub items: Vec<AdminFlagSummary>,
}

fn summarize_flag(f: &FlagState) -> AdminFlagSummary {
    AdminFlagSummary {
        key: f.key.clone(),
        killed: f.killed,
        default_value: f.default_value.as_ref().map(ToString::to_string),
    }
}

/// Registers the operators-only `flags` admin section on `registry`.
pub fn register_flags_section(registry: &AdminRegistry, store: Arc<dyn FlagStore>) {
    let view_perm = flags_view_permission(registry.application());
    let list_spec = OperationBuilder::new("GET", "/api/admin/flags", "listAdminFlags")
        .summary("Feature flags and their current state")
        .tag("admin")
        .require_permission(&view_perm)
        .operators_only()
        .response::<AdminFlagList>(200)
        .build();

    let list_op = AdminOperation::new(
        list_spec,
        Arc::new(move |_req| {
            let store = Arc::clone(&store);
            Box::pin(async move {
                let snap = store
                    .load()
                    .await
                    .map_err(|_| HttpError::unavailable("flag store unavailable", 5))?;
                let mut items: Vec<AdminFlagSummary> =
                    snap.flags.iter().map(summarize_flag).collect();
                items.sort_by(|a, b| a.key.cmp(&b.key));
                json_ok(&AdminFlagList {
                    revision: snap.revision,
                    items,
                })
            })
        }),
    );

    registry.section(
        AdminSection::new("flags", "Feature Flags", "/admin/flags", view_perm)
            .with_icon("i-lucide-flag")
            .with_description("Feature flag state and targeting rules.")
            .operators_only()
            .serving(vec![list_op]),
    );
}
