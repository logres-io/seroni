//! Admin configuration inspection section (`GET /api/admin/config`, admin contract section 10).

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use seroni_core::ApplicationCode;
use seroni_core::config::{SettingState, SettingStatus};
use seroni_http::HttpError;
use seroni_http::ops::OperationBuilder;
use seroni_openapi_derive::ApiSchema;

use crate::api::{AdminCheck, checks_from_report};
use crate::registry::{AdminRegistry, json_ok};
use crate::section::{AdminOperation, AdminSection};

/// Returns the config view permission (`"{app}:admin:config:view"`).
#[must_use]
pub fn config_view_permission(app: &ApplicationCode) -> String {
    format!("{}:admin:config:view", app.as_str())
}

/// Effective value state on the wire (`SET`, `DEFAULT`, `UNSET`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum AdminConfigState {
    /// File or environment variable provided a value.
    Set,
    /// Declared default applies.
    Default,
    /// Optional setting is unset.
    Unset,
}

impl From<SettingState> for AdminConfigState {
    fn from(value: SettingState) -> Self {
        match value {
            SettingState::Set => Self::Set,
            SettingState::Default => Self::Default,
            SettingState::Unset => Self::Unset,
        }
    }
}

/// Wire view of one declared setting. Secrets are never included.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct AdminConfigSetting {
    /// Dotted setting key.
    pub key: String,
    /// Declaring module name.
    pub module: String,
    /// Human-readable type description.
    #[serde(rename = "type")]
    pub value_type: String,
    /// Whether declared secret.
    pub secret: bool,
    /// Whether required.
    pub required: bool,
    /// Effective state.
    pub state: AdminConfigState,
    /// Source description (`"environment variable ..."`, `"default"`, `"not set"`, or file path).
    pub source: String,
    /// Safe display value when present and not withheld.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    /// True when a value exists and is withheld.
    pub withheld: bool,
    /// Optional description.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// Health summary embedded in [`AdminConfig`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct AdminHealth {
    /// Readiness boolean.
    pub ready: bool,
    /// Health check list.
    pub checks: Vec<AdminCheck>,
}

/// Response of `GET /api/admin/config` (`listAdminConfig`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct AdminConfig {
    /// Running environment.
    pub environment: String,
    /// Count of settings matching the query filters.
    pub total: i32,
    /// Total count of `SET` settings across all declarations.
    pub set: i32,
    /// Total count of `DEFAULT` settings across all declarations.
    pub defaulted: i32,
    /// Total count of `UNSET` settings across all declarations.
    pub unset: i32,
    /// Filtered settings in declaration order.
    pub settings: Vec<AdminConfigSetting>,
    /// Application health snapshot.
    pub health: AdminHealth,
}

fn to_wire_setting(s: &SettingStatus, show_values: bool) -> AdminConfigSetting {
    let (value, withheld) = if s.value.is_some() {
        if show_values {
            (s.value.clone(), s.withheld)
        } else {
            (None, true)
        }
    } else {
        (None, s.withheld)
    };
    AdminConfigSetting {
        key: s.key.clone(),
        module: s.module.clone(),
        value_type: s.value_type.clone(),
        secret: s.secret,
        required: s.required,
        state: s.state.into(),
        source: s.source.clone(),
        value,
        withheld,
        description: s.description.clone(),
    }
}

/// Registers the `config` admin section (`GET /api/admin/config` and `GET /api/admin/config/{key}`).
pub fn register_config_section(
    registry: &AdminRegistry,
    statuses: Arc<Vec<SettingStatus>>,
    show_values: bool,
) {
    let perm = config_view_permission(registry.application());
    let list_spec = OperationBuilder::new("GET", "/api/admin/config", "listAdminConfig")
        .summary("The application's settings, where they came from, and secret status")
        .tag("admin")
        .query_optional::<AdminConfigState>("state")
        .query_optional::<bool>("secret")
        .query_optional::<String>("q")
        .require_permission(&perm)
        .response::<AdminConfig>(200)
        .build();

    let get_spec = OperationBuilder::new("GET", "/api/admin/config/{key}", "getAdminConfigSetting")
        .summary("One setting")
        .tag("admin")
        .path_param::<String>("key")
        .require_permission(&perm)
        .response::<AdminConfigSetting>(200)
        .error(404, "SETTING_NOT_FOUND", "no such setting is declared")
        .build();

    let rt = registry.runtime().clone();
    let list_statuses = Arc::clone(&statuses);
    let list_op = AdminOperation::new(
        list_spec,
        Arc::new(move |req| {
            let rt = rt.clone();
            let list_statuses = Arc::clone(&list_statuses);
            Box::pin(async move {
                let mut filter_state: Option<AdminConfigState> = None;
                let mut filter_secret: Option<bool> = None;
                let mut filter_q: Option<String> = None;
                for (k, v) in req.query_pairs() {
                    match k.as_str() {
                        "state" => {
                            filter_state = match v.as_str() {
                                "SET" => Some(AdminConfigState::Set),
                                "DEFAULT" => Some(AdminConfigState::Default),
                                "UNSET" => Some(AdminConfigState::Unset),
                                _ => {
                                    return Err(HttpError::validation(format!(
                                        "invalid state filter: {v}"
                                    )));
                                }
                            };
                        }
                        "secret" => {
                            filter_secret = match v.as_str() {
                                "true" => Some(true),
                                "false" => Some(false),
                                _ => {
                                    return Err(HttpError::validation(format!(
                                        "invalid secret filter: {v}"
                                    )));
                                }
                            };
                        }
                        "q" => filter_q = Some(v.to_ascii_lowercase()),
                        _ => {}
                    }
                }

                let mut set = 0_i32;
                let mut defaulted = 0_i32;
                let mut unset = 0_i32;
                let mut matched = Vec::new();
                for s in list_statuses.iter() {
                    match s.state {
                        SettingState::Set => set += 1,
                        SettingState::Default => defaulted += 1,
                        SettingState::Unset => unset += 1,
                    }
                    if let Some(st) = filter_state
                        && AdminConfigState::from(s.state) != st
                    {
                        continue;
                    }
                    if let Some(sec) = filter_secret
                        && s.secret != sec
                    {
                        continue;
                    }
                    if let Some(needle) = &filter_q
                        && !s.key.to_ascii_lowercase().contains(needle)
                        && !s.module.to_ascii_lowercase().contains(needle)
                    {
                        continue;
                    }
                    matched.push(to_wire_setting(s, show_values));
                }
                let report = rt.health.check().await;
                let total = i32::try_from(matched.len()).unwrap_or(i32::MAX);
                json_ok(&AdminConfig {
                    environment: rt.environment.clone(),
                    total,
                    set,
                    defaulted,
                    unset,
                    settings: matched,
                    health: AdminHealth {
                        ready: report.is_ready(),
                        checks: checks_from_report(&report),
                    },
                })
            })
        }),
    );

    let get_statuses = statuses;
    let get_op = AdminOperation::new(
        get_spec,
        Arc::new(move |req| {
            let get_statuses = Arc::clone(&get_statuses);
            Box::pin(async move {
                let key = req.path_param("key").unwrap_or("");
                for s in get_statuses.iter() {
                    if s.key == key {
                        return json_ok(&to_wire_setting(s, show_values));
                    }
                }
                Err(HttpError::new(
                    404,
                    "SETTING_NOT_FOUND",
                    format!("no setting '{key}' is declared"),
                ))
            })
        }),
    );

    registry.section(
        AdminSection::new("config", "Configuration", "/admin/config", perm)
            .with_icon("i-lucide-sliders-horizontal")
            .with_description(
                "The settings the application runs with, where they came from, and secret status.",
            )
            .serving(vec![list_op, get_op]),
    );
}
