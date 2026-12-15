//! Platform-backed admin sections: event-types, roles, users/invitations, and activity
//! (admin contract sections 11 & 12).

use std::sync::{Arc, OnceLock};

use axum::body::Body;
use http::{HeaderValue, Response, StatusCode, header};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::json;
use seroni_admin::{AdminOperation, AdminPage, AdminRegistry, AdminSection, MAX_LIMIT, page_of};
use seroni_http::ops::OperationBuilder;
use seroni_http::{HttpError, Request};
use seroni_openapi_derive::ApiSchema;

use crate::client::{
    AttemptInfo, DispatchJobInfo, EventInfo, EventTypeInfo, PlatformClient, PlatformError,
    PlatformErrorKind, RoleInfo, UserInfo,
};

const DATA_LIMIT: usize = 20_000;
const BODY_LIMIT: usize = 4_000;

fn id_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "constant regex")]
        Regex::new(r"^[A-Za-z0-9_-]{1,64}$").expect("valid regex")
    })
}

fn status_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "constant regex")]
        Regex::new(r"^[A-Z_]{1,40}$").expect("valid regex")
    })
}

fn email_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "constant regex")]
        Regex::new(r"^[^@\s]+@[^@\s]+\.[^@\s]+$").expect("valid regex")
    })
}

/// Event type status (`CURRENT` / `ARCHIVED`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum AdminEventTypeStatus {
    /// Active event type.
    Current,
    /// Archived event type.
    Archived,
}

/// Wire summary of an event type.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct AdminEventType {
    /// Id.
    pub id: String,
    /// Code.
    pub code: String,
    /// Name.
    pub name: String,
    /// Optional description.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Subdomain.
    pub subdomain: String,
    /// Aggregate.
    pub aggregate: String,
    /// Event name.
    pub event: String,
    /// Status.
    pub status: AdminEventTypeStatus,
    /// Count of specification versions.
    pub version_count: i32,
}

/// Wire view of one specification version.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct AdminSpecVersion {
    /// Version label.
    pub version: String,
    /// Version status.
    pub status: String,
    /// Optional JSON schema text.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
}

/// Wire detail of an event type.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct AdminEventTypeDetail {
    /// Event type summary.
    pub event_type: AdminEventType,
    /// Specification versions.
    pub versions: Vec<AdminSpecVersion>,
}

/// Wire summary of a platform role.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct AdminRole {
    /// Id.
    pub id: String,
    /// Role name.
    pub name: String,
    /// Display name.
    pub display_name: String,
    /// Optional description.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Source.
    pub source: String,
    /// Client-managed flag.
    pub client_managed: bool,
    /// Permission count.
    pub permission_count: i32,
}

/// Wire detail of a platform role.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct AdminRoleDetail {
    /// Role summary.
    pub role: AdminRole,
    /// Sorted permissions.
    pub permissions: Vec<String>,
}

/// Invitation status (`PENDING` / `EXPIRED`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum AdminInvitationStatus {
    /// Live invitation.
    Pending,
    /// Expired invitation.
    Expired,
}

/// Wire user view.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct AdminUser {
    /// User id.
    pub id: String,
    /// Email.
    pub email: String,
    /// Name.
    pub name: String,
    /// Active flag.
    pub active: bool,
    /// Client id.
    pub client_id: String,
    /// Identity provider type.
    pub idp_type: String,
    /// Roles of this application only.
    pub roles: Vec<String>,
    /// Optional invitation status.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invitation: Option<String>,
    /// Optional last login timestamp.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_login_at: Option<String>,
    /// Created timestamp.
    pub created_at: String,
}

/// Wire invitation view.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct AdminInvitation {
    /// User id.
    pub user_id: String,
    /// Email.
    pub email: String,
    /// Name.
    pub name: String,
    /// Client id.
    pub client_id: String,
    /// Roles of this application only.
    pub roles: Vec<String>,
    /// Status.
    pub status: AdminInvitationStatus,
    /// Created timestamp.
    pub created_at: String,
    /// Optional expiry timestamp.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
}

/// Request body of `POST /api/admin/users`.
#[derive(Debug, Clone, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct InviteBody {
    /// Email address.
    pub email: String,
    /// Display name.
    pub name: String,
    /// Client id or identifier.
    pub client_id: String,
    /// Roles to assign.
    pub roles: Vec<String>,
    /// Whether to send email invitation (default true).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub send_invitation: Option<bool>,
    /// Whether to include one-time invite link in response (default false).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub return_invite_link: Option<bool>,
}

/// Response body of `POST /api/admin/users`.
#[derive(Debug, Clone, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct InviteResult {
    /// Created user id.
    pub id: String,
    /// Whether email invitation was sent.
    pub invitation_sent: bool,
    /// One-time link when requested (never cached).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invite_link: Option<String>,
}

/// Request body of `POST /api/admin/invitations/{id}/resend`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct ResendBody {
    /// Whether to return one-time invite link (default false).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub return_invite_link: Option<bool>,
}

/// Response body of `POST /api/admin/invitations/{id}/resend`.
#[derive(Debug, Clone, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct ResendResult {
    /// Optional expiration timestamp.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    /// One-time link when requested.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invite_link: Option<String>,
}

/// Wire event summary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct AdminEvent {
    /// Event id.
    pub id: String,
    /// Event type.
    #[serde(rename = "type")]
    pub event_type: String,
    /// Source.
    pub source: String,
    /// Optional subject.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    /// Event timestamp.
    pub time: String,
    /// Optional message group.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_group: Option<String>,
    /// Optional correlation id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub correlation_id: Option<String>,
    /// Optional client id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
}

/// Wire event context entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct AdminContextEntry {
    /// Key.
    pub key: String,
    /// Value.
    pub value: String,
}

/// Wire dispatch job summary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct AdminDispatchJob {
    /// Job id.
    pub id: String,
    /// Optional event id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub event_id: Option<String>,
    /// Optional subscription id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subscription_id: Option<String>,
    /// Optional client id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
    /// Job code.
    pub code: String,
    /// Status.
    pub status: String,
    /// Kind.
    pub kind: String,
    /// Target URL with userinfo/query/fragment stripped.
    pub target_url: String,
    /// Mode.
    pub mode: String,
    /// Optional message group.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_group: Option<String>,
    /// Optional descriptor.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub descriptor: Option<String>,
    /// Created timestamp.
    pub created_at: String,
    /// Optional last attempt timestamp.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_attempt_at: Option<String>,
    /// Optional completed timestamp.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
    /// Attempt count.
    pub attempt_count: i32,
}

/// Wire event detail.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct AdminEventDetail {
    /// Event summary.
    pub event: AdminEvent,
    /// Payload JSON text (truncated at 20,000 UTF-16 units).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<String>,
    /// Whether `data` was truncated.
    pub data_truncated: bool,
    /// Context entries.
    pub context: Vec<AdminContextEntry>,
    /// Optional causation id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub causation_id: Option<String>,
    /// Associated dispatch jobs.
    pub dispatch_jobs: Vec<AdminDispatchJob>,
}

/// Wire delivery attempt view.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct AdminAttempt {
    /// Attempt number.
    pub attempt_number: i32,
    /// Attempted timestamp.
    pub attempted_at: String,
    /// Optional completed timestamp.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
    /// Optional duration ms.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_millis: Option<i64>,
    /// Optional HTTP status code.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response_code: Option<i32>,
    /// Response body (truncated at 4,000 UTF-16 units).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response_body: Option<String>,
    /// Whether response body was truncated.
    pub response_body_truncated: bool,
    /// Success flag.
    pub success: bool,
    /// Optional error message.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    /// Optional error type.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_type: Option<String>,
}

/// Wire dispatch job detail.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct AdminDispatchJobDetail {
    /// Job summary.
    pub job: AdminDispatchJob,
    /// Optional protocol.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub protocol: Option<String>,
    /// Optional timeout seconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout_seconds: Option<i32>,
    /// Optional max retries.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_retries: Option<i32>,
    /// Optional retry strategy.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_strategy: Option<String>,
    /// Optional last error.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    /// Delivery attempts.
    pub attempts: Vec<AdminAttempt>,
}

/// Registers the `event-types` and `roles` admin sections (admin contract section 11).
pub fn register_catalog_sections(registry: &AdminRegistry, client: Arc<PlatformClient>) {
    let app = registry.application().clone();
    let et_perm = format!("{}:admin:event-types:view", app.as_str());
    let roles_perm = format!("{}:admin:roles:view", app.as_str());

    let list_et_spec =
        OperationBuilder::new("GET", "/api/admin/event-types", "listAdminEventTypes")
            .summary("The application's event types, as the platform holds them")
            .tag("admin")
            .require_permission(&et_perm)
            .response::<AdminPage<AdminEventType>>(200)
            .build();
    let get_et_spec =
        OperationBuilder::new("GET", "/api/admin/event-types/{id}", "getAdminEventType")
            .summary("One event type with its specification versions")
            .tag("admin")
            .path_param::<String>("id")
            .require_permission(&et_perm)
            .response::<AdminEventTypeDetail>(200)
            .build();
    let list_roles_spec = OperationBuilder::new("GET", "/api/admin/roles", "listAdminRoles")
        .summary("The application's roles, as the platform holds them")
        .tag("admin")
        .require_permission(&roles_perm)
        .response::<AdminPage<AdminRole>>(200)
        .build();
    let get_role_spec = OperationBuilder::new("GET", "/api/admin/roles/{name}", "getAdminRole")
        .summary("One role with its permissions")
        .tag("admin")
        .path_param::<String>("name")
        .require_permission(&roles_perm)
        .response::<AdminRoleDetail>(200)
        .build();

    let own = app.as_str().to_owned();
    let cl = Arc::clone(&client);
    let own_c = own.clone();
    let list_et = AdminOperation::new(
        list_et_spec,
        Arc::new(move |req| {
            let cl = Arc::clone(&cl);
            let own = own_c.clone();
            Box::pin(async move {
                ensure_enabled(&cl)?;
                let status = query_opt(&req, "status");
                if let Some(ref st) = status
                    && st != "CURRENT"
                    && st != "ARCHIVED"
                {
                    return Err(HttpError::validation(format!("invalid status: {st}")));
                }
                let subdomain = query_opt(&req, "subdomain");
                let aggregate = query_opt(&req, "aggregate");
                let needle = query_opt(&req, "q").map(|s| s.to_ascii_lowercase());
                let limit = parse_limit(&req)?;
                let after = query_opt(&req, "after");
                let found = cl
                    .event_types(
                        status.as_deref(),
                        subdomain.as_deref(),
                        aggregate.as_deref(),
                    )
                    .await
                    .map_err(|e| map_platform_error(e, None, false))?;
                let mut items: Vec<AdminEventType> = found
                    .into_iter()
                    .filter(|e| {
                        e.application == own
                            && status
                                .as_deref()
                                .is_none_or(|s| s.eq_ignore_ascii_case(&e.status))
                            && subdomain.as_deref().is_none_or(|s| s == e.subdomain)
                            && aggregate.as_deref().is_none_or(|a| a == e.aggregate)
                            && matches_needle(
                                needle.as_deref(),
                                &[&e.code, &e.name, &e.description],
                            )
                    })
                    .map(et_view)
                    .collect();
                items.sort_by(|a, b| a.code.cmp(&b.code));
                let page = page_of(&items, |e| &e.code, after.as_deref(), limit);
                json_ok(&page)
            })
        }),
    );

    let cl = Arc::clone(&client);
    let own_c = own.clone();
    let get_et = AdminOperation::new(
        get_et_spec,
        Arc::new(move |req| {
            let cl = Arc::clone(&cl);
            let own = own_c.clone();
            Box::pin(async move {
                ensure_enabled(&cl)?;
                let id = req.path_param("id").unwrap_or("");
                if !id_re().is_match(id) {
                    return Err(HttpError::new(
                        404,
                        "EVENT_TYPE_NOT_FOUND",
                        "there is no such event type of this application",
                    ));
                }
                let et = cl.event_type(id).await.map_err(|e| {
                    map_platform_error(
                        e,
                        Some((
                            "EVENT_TYPE_NOT_FOUND",
                            "there is no such event type of this application",
                        )),
                        false,
                    )
                })?;
                if et.application != own {
                    return Err(HttpError::new(
                        404,
                        "EVENT_TYPE_NOT_FOUND",
                        "there is no such event type of this application",
                    ));
                }
                let versions = et
                    .spec_versions
                    .iter()
                    .map(|sv| AdminSpecVersion {
                        version: sv.version.clone(),
                        status: sv.status.clone(),
                        schema: sv.schema.clone(),
                    })
                    .collect();
                json_ok(&AdminEventTypeDetail {
                    event_type: et_view(et),
                    versions,
                })
            })
        }),
    );

    let cl = Arc::clone(&client);
    let own_c = own.clone();
    let list_roles = AdminOperation::new(
        list_roles_spec,
        Arc::new(move |req| {
            let cl = Arc::clone(&cl);
            let own = own_c.clone();
            Box::pin(async move {
                ensure_enabled(&cl)?;
                let source = query_opt(&req, "source");
                let needle = query_opt(&req, "q").map(|s| s.to_ascii_lowercase());
                let limit = parse_limit(&req)?;
                let after = query_opt(&req, "after");
                let found = cl
                    .roles()
                    .await
                    .map_err(|e| map_platform_error(e, None, false))?;
                let mut items: Vec<AdminRole> = found
                    .into_iter()
                    .filter(|r| {
                        owns_role(&own, r)
                            && source
                                .as_deref()
                                .is_none_or(|s| s.eq_ignore_ascii_case(&r.source))
                            && matches_needle(
                                needle.as_deref(),
                                &[&r.name, &r.display_name, &r.description],
                            )
                    })
                    .map(role_view)
                    .collect();
                items.sort_by(|a, b| a.name.cmp(&b.name));
                let page = page_of(&items, |r| &r.name, after.as_deref(), limit);
                json_ok(&page)
            })
        }),
    );

    let cl = client;
    let get_role = AdminOperation::new(
        get_role_spec,
        Arc::new(move |req| {
            let cl = Arc::clone(&cl);
            let own = own.clone();
            Box::pin(async move {
                ensure_enabled(&cl)?;
                let name = req.path_param("name").unwrap_or("");
                if !name.starts_with(&format!("{own}:"))
                    || name.contains('/')
                    || name.contains("..")
                {
                    return Err(HttpError::new(
                        404,
                        "ROLE_NOT_FOUND",
                        "there is no such role of this application",
                    ));
                }
                let r = cl.role(name).await.map_err(|e| {
                    map_platform_error(
                        e,
                        Some((
                            "ROLE_NOT_FOUND",
                            "there is no such role of this application",
                        )),
                        false,
                    )
                })?;
                if !owns_role(&own, &r) {
                    return Err(HttpError::new(
                        404,
                        "ROLE_NOT_FOUND",
                        "there is no such role of this application",
                    ));
                }
                let mut permissions = r.permissions.clone();
                permissions.sort();
                json_ok(&AdminRoleDetail {
                    role: role_view(r),
                    permissions,
                })
            })
        }),
    );

    registry.section(
        AdminSection::new("event-types", "Event types", "/admin/event-types", et_perm)
            .with_icon("i-lucide-zap")
            .with_description(
                "The event types this application publishes, as the platform holds them.",
            )
            .serving(vec![list_et, get_et]),
    );
    registry.section(
        AdminSection::new("roles", "Roles", "/admin/roles", roles_perm)
            .with_icon("i-lucide-key-round")
            .with_description("This application's roles and the permissions each grants.")
            .serving(vec![list_roles, get_role]),
    );
}

/// Registers the `users` admin section (admin contract section 12.1).
pub fn register_users_section(registry: &AdminRegistry, client: Arc<PlatformClient>) {
    let app = registry.application().clone();
    let own = app.as_str().to_owned();
    let view_perm = format!("{own}:admin:users:view");
    let invite_perm = format!("{own}:admin:users:invite");
    let resend_perm = format!("{own}:admin:users:resend");
    let revoke_perm = format!("{own}:admin:users:revoke");

    let list_users_spec = OperationBuilder::new("GET", "/api/admin/users", "listAdminUsers")
        .tag("admin")
        .require_permission(&view_perm)
        .response::<AdminPage<AdminUser>>(200)
        .build();
    let get_user_spec = OperationBuilder::new("GET", "/api/admin/users/{id}", "getAdminUser")
        .tag("admin")
        .path_param::<String>("id")
        .require_permission(&view_perm)
        .response::<AdminUser>(200)
        .build();
    let invite_spec = OperationBuilder::new("POST", "/api/admin/users", "inviteAdminUser")
        .tag("admin")
        .body::<InviteBody>(None)
        .require_permission(&invite_perm)
        .response::<InviteResult>(201)
        .build();
    let list_inv_spec =
        OperationBuilder::new("GET", "/api/admin/invitations", "listAdminInvitations")
            .tag("admin")
            .require_permission(&view_perm)
            .response::<AdminPage<AdminInvitation>>(200)
            .build();
    let resend_spec = OperationBuilder::new(
        "POST",
        "/api/admin/invitations/{id}/resend",
        "resendAdminInvitation",
    )
    .tag("admin")
    .path_param::<String>("id")
    .body::<ResendBody>(None)
    .require_permission(&resend_perm)
    .response::<ResendResult>(200)
    .build();
    let revoke_spec = OperationBuilder::new(
        "DELETE",
        "/api/admin/invitations/{id}",
        "revokeAdminInvitation",
    )
    .tag("admin")
    .path_param::<String>("id")
    .require_permission(&revoke_perm)
    .no_content()
    .build();

    let cl = Arc::clone(&client);
    let own_c = own.clone();
    let list_users = AdminOperation::new(
        list_users_spec,
        Arc::new(move |req| {
            let cl = Arc::clone(&cl);
            let own = own_c.clone();
            Box::pin(async move {
                ensure_enabled(&cl)?;
                let limit = parse_limit(&req)?;
                let page_num = parse_cursor_int(&req)?;
                let mut q = vec![
                    ("page".to_owned(), page_num.to_string()),
                    ("pageSize".to_owned(), limit.to_string()),
                ];
                if let Some(s) = query_opt(&req, "q") {
                    q.push(("q".to_owned(), s));
                }
                if let Some(a) = query_opt(&req, "active") {
                    if a != "true" && a != "false" {
                        return Err(HttpError::validation("active must be true or false"));
                    }
                    q.push(("active".to_owned(), a));
                }
                if let Some(cid) = query_opt(&req, "clientId") {
                    q.push(("clientId".to_owned(), cid));
                }
                if let Some(roles_raw) = query_opt(&req, "roles") {
                    let filtered: Vec<&str> = roles_raw
                        .split(',')
                        .map(str::trim)
                        .filter(|r| !r.is_empty() && may_grant(&own, r))
                        .collect();
                    if !filtered.is_empty() {
                        q.push(("roles".to_owned(), filtered.join(",")));
                    }
                }
                let page = cl
                    .users(&q)
                    .await
                    .map_err(|e| map_platform_error(e, None, false))?;
                let items: Vec<AdminUser> =
                    page.users.into_iter().map(|u| user_view(&own, u)).collect();
                let next_cursor = if (page.page + 1) * page.page_size < page.total {
                    Some((page.page + 1).to_string())
                } else {
                    None
                };
                json_ok(&AdminPage { items, next_cursor })
            })
        }),
    );

    let cl = Arc::clone(&client);
    let own_c = own.clone();
    let get_user = AdminOperation::new(
        get_user_spec,
        Arc::new(move |req| {
            let cl = Arc::clone(&cl);
            let own = own_c.clone();
            Box::pin(async move {
                ensure_enabled(&cl)?;
                let id = req.path_param("id").unwrap_or("");
                if !id_re().is_match(id) {
                    return Err(HttpError::new(
                        404,
                        "USER_NOT_FOUND",
                        "there is no such user of this application",
                    ));
                }
                let u = cl.user(id).await.map_err(|e| {
                    map_platform_error(
                        e,
                        Some((
                            "USER_NOT_FOUND",
                            "there is no such user of this application",
                        )),
                        false,
                    )
                })?;
                json_ok(&user_view(&own, u))
            })
        }),
    );

    let cl = Arc::clone(&client);
    let own_c = own.clone();
    let invite_op = AdminOperation::new(
        invite_spec,
        Arc::new(move |req| {
            let cl = Arc::clone(&cl);
            let own = own_c.clone();
            Box::pin(async move {
                ensure_enabled(&cl)?;
                let body: InviteBody = serde_json::from_slice(&req.body)
                    .map_err(|e| HttpError::validation(format!("invalid invite body: {e}")))?;
                if body.email.trim().is_empty()
                    || body.email.len() > 254
                    || !email_re().is_match(&body.email)
                    || body.name.trim().is_empty()
                    || body.name.len() > 200
                    || body.client_id.trim().is_empty()
                    || body.client_id.len() > 100
                    || body.roles.is_empty()
                    || body.roles.len() > 50
                    || body
                        .roles
                        .iter()
                        .any(|r| r.trim().is_empty() || r.len() > 100)
                {
                    return Err(HttpError::validation("invalid invite fields"));
                }
                for r in &body.roles {
                    if !may_grant(&own, r) {
                        return Err(HttpError::new(
                            403,
                            "ROLE_APP_FORBIDDEN",
                            format!("role '{r}' belongs to another application"),
                        ));
                    }
                }
                let send_inv = body.send_invitation.unwrap_or(true);
                let ret_link = body.return_invite_link.unwrap_or(false);
                let payload = json!({
                    "email": body.email,
                    "name": body.name,
                    "clientId": body.client_id,
                    "roles": body.roles,
                    "sendInvitation": send_inv,
                    "returnInviteLink": ret_link,
                });
                let ans = cl
                    .invite_user(&payload)
                    .await
                    .map_err(|e| map_platform_error(e, None, true))?;
                let out = InviteResult {
                    id: ans
                        .get("id")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or("")
                        .to_owned(),
                    invitation_sent: ans
                        .get("invitationSent")
                        .and_then(serde_json::Value::as_bool)
                        .unwrap_or(false),
                    invite_link: if ret_link {
                        ans.get("inviteLink")
                            .and_then(serde_json::Value::as_str)
                            .filter(|s| !s.trim().is_empty())
                            .map(ToOwned::to_owned)
                    } else {
                        None
                    },
                };
                json_with_status(StatusCode::CREATED, &out, true)
            })
        }),
    );

    let cl = Arc::clone(&client);
    let own_c = own.clone();
    let list_inv = AdminOperation::new(
        list_inv_spec,
        Arc::new(move |req| {
            let cl = Arc::clone(&cl);
            let own = own_c.clone();
            Box::pin(async move {
                ensure_enabled(&cl)?;
                let limit = parse_limit(&req)?;
                let page_num = parse_cursor_int(&req)?;
                let mut q = vec![
                    ("page".to_owned(), page_num.to_string()),
                    ("pageSize".to_owned(), limit.to_string()),
                ];
                if let Some(st) = query_opt(&req, "status") {
                    if st != "PENDING" && st != "EXPIRED" {
                        return Err(HttpError::validation(format!("invalid status: {st}")));
                    }
                    q.push(("status".to_owned(), st));
                }
                let page = cl
                    .invitations(&q)
                    .await
                    .map_err(|e| map_platform_error(e, None, false))?;
                let items: Vec<AdminInvitation> = page
                    .invitations
                    .into_iter()
                    .map(|inv| AdminInvitation {
                        user_id: inv.user_id,
                        email: inv.email,
                        name: inv.name,
                        client_id: inv.client_id,
                        roles: own_only_roles(&own, inv.roles),
                        status: if inv.status.eq_ignore_ascii_case("EXPIRED") {
                            AdminInvitationStatus::Expired
                        } else {
                            AdminInvitationStatus::Pending
                        },
                        created_at: inv.created_at,
                        expires_at: non_blank(inv.expires_at),
                    })
                    .collect();
                let next_cursor = if (page.page + 1) * page.page_size < page.total {
                    Some((page.page + 1).to_string())
                } else {
                    None
                };
                json_ok(&AdminPage { items, next_cursor })
            })
        }),
    );

    let cl = Arc::clone(&client);
    let resend_op = AdminOperation::new(
        resend_spec,
        Arc::new(move |req| {
            let cl = Arc::clone(&cl);
            Box::pin(async move {
                ensure_enabled(&cl)?;
                let id = req.path_param("id").unwrap_or("");
                if !id_re().is_match(id) {
                    return Err(HttpError::new(
                        404,
                        "INVITATION_NOT_FOUND",
                        "there is no such invitation of this application",
                    ));
                }
                let body: ResendBody = if req.body.is_empty() {
                    ResendBody::default()
                } else {
                    serde_json::from_slice(&req.body)
                        .map_err(|e| HttpError::validation(format!("invalid resend body: {e}")))?
                };
                let ret_link = body.return_invite_link.unwrap_or(false);
                let payload = json!({
                    "sendInvitation": true,
                    "returnInviteLink": ret_link,
                });
                let ans = cl.resend_invitation(id, &payload).await.map_err(|e| {
                    map_platform_error(
                        e,
                        Some((
                            "INVITATION_NOT_FOUND",
                            "there is no such invitation of this application",
                        )),
                        true,
                    )
                })?;
                let out = ResendResult {
                    expires_at: ans
                        .get("expiresAt")
                        .and_then(serde_json::Value::as_str)
                        .filter(|s| !s.trim().is_empty())
                        .map(ToOwned::to_owned),
                    invite_link: if ret_link {
                        ans.get("inviteLink")
                            .and_then(serde_json::Value::as_str)
                            .filter(|s| !s.trim().is_empty())
                            .map(ToOwned::to_owned)
                    } else {
                        None
                    },
                };
                json_with_status(StatusCode::OK, &out, true)
            })
        }),
    );

    let cl = client;
    let revoke_op = AdminOperation::new(
        revoke_spec,
        Arc::new(move |req| {
            let cl = Arc::clone(&cl);
            Box::pin(async move {
                ensure_enabled(&cl)?;
                let id = req.path_param("id").unwrap_or("");
                if !id_re().is_match(id) {
                    return Err(HttpError::new(
                        404,
                        "INVITATION_NOT_FOUND",
                        "there is no such invitation of this application",
                    ));
                }
                cl.revoke_invitation(id).await.map_err(|e| {
                    map_platform_error(
                        e,
                        Some((
                            "INVITATION_NOT_FOUND",
                            "there is no such invitation of this application",
                        )),
                        true,
                    )
                })?;
                let mut resp = Response::new(Body::empty());
                *resp.status_mut() = StatusCode::NO_CONTENT;
                Ok(resp)
            })
        }),
    );

    registry.section(
        AdminSection::new("users", "Users", "/admin/users", view_perm)
            .with_icon("i-lucide-users")
            .with_description(
                "The people who hold this application's roles, and their invitations.",
            )
            .serving(vec![
                list_users, get_user, invite_op, list_inv, resend_op, revoke_op,
            ]),
    );
}

/// Registers the `activity` admin section (admin contract section 12.2).
pub fn register_activity_section(registry: &AdminRegistry, client: Arc<PlatformClient>) {
    let app = registry.application().clone();
    let own = app.as_str().to_owned();
    let view_perm = format!("{own}:admin:activity:view");

    let list_ev_spec = OperationBuilder::new("GET", "/api/admin/events", "listAdminEvents")
        .tag("admin")
        .require_permission(&view_perm)
        .response::<AdminPage<AdminEvent>>(200)
        .build();
    let get_ev_spec = OperationBuilder::new("GET", "/api/admin/events/{id}", "getAdminEvent")
        .tag("admin")
        .path_param::<String>("id")
        .require_permission(&view_perm)
        .response::<AdminEventDetail>(200)
        .build();
    let list_jobs_spec =
        OperationBuilder::new("GET", "/api/admin/dispatch-jobs", "listAdminDispatchJobs")
            .tag("admin")
            .require_permission(&view_perm)
            .response::<AdminPage<AdminDispatchJob>>(200)
            .build();
    let get_job_spec = OperationBuilder::new(
        "GET",
        "/api/admin/dispatch-jobs/{id}",
        "getAdminDispatchJob",
    )
    .tag("admin")
    .path_param::<String>("id")
    .require_permission(&view_perm)
    .response::<AdminDispatchJobDetail>(200)
    .build();

    let cl = Arc::clone(&client);
    let own_c = own.clone();
    let list_ev = AdminOperation::new(
        list_ev_spec,
        Arc::new(move |req| {
            let cl = Arc::clone(&cl);
            let own = own_c.clone();
            Box::pin(async move {
                ensure_enabled(&cl)?;
                let limit = parse_limit(&req)?;
                let offset = parse_cursor_int(&req)?;
                let since = parse_rfc3339_param(&req, "since")?;
                let until = parse_rfc3339_param(&req, "until")?;
                let mut q = vec![
                    ("applications".to_owned(), own.clone()),
                    ("size".to_owned(), (limit + 1).to_string()),
                    ("offset".to_owned(), offset.to_string()),
                ];
                if let Some(t) = query_opt(&req, "type") {
                    q.push(("types".to_owned(), t));
                }
                if let Some(s) = query_opt(&req, "subject") {
                    q.push(("subject".to_owned(), s));
                }
                if let Some(c) = query_opt(&req, "correlationId") {
                    q.push(("correlationId".to_owned(), c));
                }
                if let Some(c) = query_opt(&req, "clientId") {
                    q.push(("clientIds".to_owned(), c));
                }
                if let Some(s) = since {
                    q.push(("timeAfter".to_owned(), s));
                }
                if let Some(u) = until {
                    q.push(("timeBefore".to_owned(), u));
                }
                let raw = cl
                    .events(&q)
                    .await
                    .map_err(|e| map_platform_error(e, None, false))?;
                let has_more = raw.len() > limit;
                let items: Vec<AdminEvent> = raw
                    .into_iter()
                    .take(limit)
                    .filter(|e| owns_event(&own, e))
                    .map(event_view)
                    .collect();
                let next_cursor = has_more.then(|| (offset + limit).to_string());
                json_ok(&AdminPage { items, next_cursor })
            })
        }),
    );

    let cl = Arc::clone(&client);
    let own_c = own.clone();
    let get_ev = AdminOperation::new(
        get_ev_spec,
        Arc::new(move |req| {
            let cl = Arc::clone(&cl);
            let own = own_c.clone();
            Box::pin(async move {
                ensure_enabled(&cl)?;
                let id = req.path_param("id").unwrap_or("");
                if !id_re().is_match(id) {
                    return Err(HttpError::new(
                        404,
                        "EVENT_NOT_FOUND",
                        "there is no such event of this application",
                    ));
                }
                let ev = cl.event(id).await.map_err(|e| {
                    map_platform_error(
                        e,
                        Some((
                            "EVENT_NOT_FOUND",
                            "there is no such event of this application",
                        )),
                        false,
                    )
                })?;
                if !owns_event(&own, &ev) {
                    return Err(HttpError::new(
                        404,
                        "EVENT_NOT_FOUND",
                        "there is no such event of this application",
                    ));
                }
                let jobs = cl
                    .dispatch_jobs_for_event(id)
                    .await
                    .map_err(|e| map_platform_error(e, None, false))?;
                let (data, data_truncated) = match ev.data.as_deref() {
                    Some(d) => {
                        let (cut_text, trunc) = cut_utf16(d, DATA_LIMIT);
                        (Some(cut_text), trunc)
                    }
                    None => (None, false),
                };
                let context = ev
                    .context_data
                    .iter()
                    .map(|(k, v)| AdminContextEntry {
                        key: k.clone(),
                        value: v.clone(),
                    })
                    .collect();
                let causation_id = non_blank(ev.causation_id.clone());
                let dispatch_jobs = jobs.into_iter().map(job_view).collect();
                json_ok(&AdminEventDetail {
                    event: event_view(ev),
                    data,
                    data_truncated,
                    context,
                    causation_id,
                    dispatch_jobs,
                })
            })
        }),
    );

    let cl = Arc::clone(&client);
    let own_c = own.clone();
    let list_jobs = AdminOperation::new(
        list_jobs_spec,
        Arc::new(move |req| {
            let cl = Arc::clone(&cl);
            let own = own_c.clone();
            Box::pin(async move {
                ensure_enabled(&cl)?;
                let limit = parse_limit(&req)?;
                let offset = parse_cursor_int(&req)?;
                let since = parse_rfc3339_param(&req, "since")?;
                let until = parse_rfc3339_param(&req, "until")?;
                let status = query_opt(&req, "status");
                if let Some(ref st) = status
                    && !status_re().is_match(st)
                {
                    return Err(HttpError::new(
                        400,
                        "INVALID_STATUS",
                        "the status is an upper-case word",
                    ));
                }
                let mut q = vec![
                    ("applications".to_owned(), own.clone()),
                    ("size".to_owned(), (limit + 1).to_string()),
                    ("offset".to_owned(), offset.to_string()),
                ];
                if let Some(s) = status {
                    q.push(("statuses".to_owned(), s));
                }
                if let Some(c) = query_opt(&req, "code") {
                    q.push(("codes".to_owned(), c));
                }
                if let Some(c) = query_opt(&req, "clientId") {
                    q.push(("clientIds".to_owned(), c));
                }
                if let Some(m) = query_opt(&req, "messageGroup") {
                    q.push(("messageGroup".to_owned(), m));
                }
                if let Some(s) = since {
                    q.push(("createdAfter".to_owned(), s));
                }
                if let Some(u) = until {
                    q.push(("createdBefore".to_owned(), u));
                }
                let raw = cl
                    .dispatch_jobs(&q)
                    .await
                    .map_err(|e| map_platform_error(e, None, false))?;
                let has_more = raw.len() > limit;
                let items: Vec<AdminDispatchJob> = raw
                    .into_iter()
                    .take(limit)
                    .filter(|j| owns_job(&own, j))
                    .map(job_view)
                    .collect();
                let next_cursor = has_more.then(|| (offset + limit).to_string());
                json_ok(&AdminPage { items, next_cursor })
            })
        }),
    );

    let cl = client;
    let get_job = AdminOperation::new(
        get_job_spec,
        Arc::new(move |req| {
            let cl = Arc::clone(&cl);
            let own = own.clone();
            Box::pin(async move {
                ensure_enabled(&cl)?;
                let id = req.path_param("id").unwrap_or("");
                if !id_re().is_match(id) {
                    return Err(HttpError::new(
                        404,
                        "DISPATCH_JOB_NOT_FOUND",
                        "there is no such dispatch job of this application",
                    ));
                }
                let job = cl.dispatch_job(id).await.map_err(|e| {
                    map_platform_error(
                        e,
                        Some((
                            "DISPATCH_JOB_NOT_FOUND",
                            "there is no such dispatch job of this application",
                        )),
                        false,
                    )
                })?;
                if !owns_job(&own, &job) {
                    return Err(HttpError::new(
                        404,
                        "DISPATCH_JOB_NOT_FOUND",
                        "there is no such dispatch job of this application",
                    ));
                }
                let attempts = cl
                    .dispatch_job_attempts(id)
                    .await
                    .map_err(|e| map_platform_error(e, None, false))?;
                let protocol = non_blank(job.protocol.clone());
                let timeout_seconds = job.timeout_seconds;
                let max_retries = job.max_retries;
                let retry_strategy = non_blank(job.retry_strategy.clone());
                let last_error = non_blank(job.last_error.clone());
                json_ok(&AdminDispatchJobDetail {
                    job: job_view(job),
                    protocol,
                    timeout_seconds,
                    max_retries,
                    retry_strategy,
                    last_error,
                    attempts: attempts.into_iter().map(attempt_view).collect(),
                })
            })
        }),
    );

    registry.section(
        AdminSection::new("activity", "Activity", "/admin/activity", view_perm)
            .with_icon("i-lucide-activity")
            .with_description("This application's events and the dispatch jobs that deliver them.")
            .serving(vec![list_ev, get_ev, list_jobs, get_job]),
    );
}

fn ensure_enabled(cl: &PlatformClient) -> Result<(), HttpError> {
    if !cl.enabled() {
        return Err(HttpError::new(
            503,
            "PLATFORM_NOT_CONFIGURED",
            "the application has no platform connection (flowcatalyst.enabled is false)",
        ));
    }
    Ok(())
}

fn map_platform_error(
    err: PlatformError,
    not_found: Option<(&str, &str)>,
    is_write: bool,
) -> HttpError {
    match err.kind {
        PlatformErrorKind::NotFound => {
            if let Some((code, msg)) = not_found {
                return HttpError::new(404, code, msg);
            }
            HttpError::new(
                502,
                "PLATFORM_ERROR",
                "the platform could not be reached or answered with an error",
            )
        }
        PlatformErrorKind::Rejected => {
            let status = if err.status >= 500 || err.status < 400 {
                502
            } else {
                err.status
            };
            let code = match err.code.as_str() {
                "" => "REQUEST_REFUSED",
                "FORBIDDEN" => "CLIENT_NOT_AVAILABLE",
                other => other,
            };
            let msg = if err.server_message.is_empty() {
                "the platform refused the request"
            } else {
                err.server_message.as_str()
            };
            HttpError::new(status, code, msg)
        }
        PlatformErrorKind::Forbidden => {
            let msg = if is_write {
                "the platform refused this change for the application's service account; it needs the platform's permission to manage this resource"
            } else {
                "the platform refused this read for the application's service account; it needs the platform's view permission for this resource"
            };
            HttpError::new(502, "PLATFORM_ERROR", msg)
        }
        PlatformErrorKind::Other => HttpError::new(
            502,
            "PLATFORM_ERROR",
            "the platform could not be reached or answered with an error",
        ),
    }
}

fn query_opt(req: &Request, name: &str) -> Option<String> {
    req.query_pairs()
        .into_iter()
        .find(|(k, _)| k == name)
        .map(|(_, v)| v)
        .filter(|v| !v.trim().is_empty())
}

fn parse_limit(req: &Request) -> Result<usize, HttpError> {
    match query_opt(req, "limit") {
        None => Ok(50),
        Some(raw) => {
            let n: i32 = raw
                .parse()
                .map_err(|_| HttpError::validation(format!("invalid limit: {raw}")))?;
            Ok(usize::try_from(n.clamp(1, i32::try_from(MAX_LIMIT).unwrap_or(200))).unwrap_or(1))
        }
    }
}

fn parse_cursor_int(req: &Request) -> Result<usize, HttpError> {
    match query_opt(req, "after") {
        None => Ok(0),
        Some(raw) => raw.parse::<usize>().map_err(|_| {
            HttpError::new(
                400,
                "INVALID_CURSOR",
                "the cursor is not one this server gave",
            )
        }),
    }
}

fn parse_rfc3339_param(req: &Request, name: &str) -> Result<Option<String>, HttpError> {
    let Some(raw) = query_opt(req, name) else {
        return Ok(None);
    };
    if seroni_core::parse_instant(&raw).is_ok() {
        return Ok(Some(raw));
    }
    Err(HttpError::new(
        400,
        "INVALID_TIMESTAMP",
        "since and until are RFC 3339 times",
    ))
}

fn matches_needle(needle: Option<&str>, fields: &[&str]) -> bool {
    let Some(n) = needle else { return true };
    if n.is_empty() {
        return true;
    }
    fields.iter().any(|f| f.to_ascii_lowercase().contains(n))
}

fn non_blank(s: String) -> Option<String> {
    (!s.trim().is_empty()).then_some(s)
}

fn owns_role(own: &str, r: &RoleInfo) -> bool {
    let owner = if r.application.trim().is_empty() {
        r.name.split_once(':').map_or("", |(a, _)| a)
    } else {
        r.application.as_str()
    };
    owner == own && r.name.starts_with(&format!("{own}:"))
}

fn may_grant(own: &str, role: &str) -> bool {
    !role.contains(':') || role.starts_with(&format!("{own}:"))
}

fn own_only_roles(own: &str, roles: Vec<String>) -> Vec<String> {
    let prefix = format!("{own}:");
    roles
        .into_iter()
        .filter(|r| r.starts_with(&prefix))
        .collect()
}

fn owns_event(own: &str, e: &EventInfo) -> bool {
    e.event_type.starts_with(&format!("{own}:"))
}

fn owns_job(own: &str, j: &DispatchJobInfo) -> bool {
    j.code.split_once(':').map_or(j.code.as_str(), |(a, _)| a) == own
}

fn et_view(e: EventTypeInfo) -> AdminEventType {
    let status = if e.status.eq_ignore_ascii_case("ARCHIVED") {
        AdminEventTypeStatus::Archived
    } else {
        AdminEventTypeStatus::Current
    };
    AdminEventType {
        id: e.id,
        code: e.code,
        name: e.name,
        description: non_blank(e.description),
        subdomain: e.subdomain,
        aggregate: e.aggregate,
        event: e.event,
        status,
        version_count: i32::try_from(e.spec_versions.len()).unwrap_or(i32::MAX),
    }
}

fn role_view(r: RoleInfo) -> AdminRole {
    AdminRole {
        id: r.id,
        name: r.name,
        display_name: r.display_name,
        description: non_blank(r.description),
        source: r.source,
        client_managed: r.client_managed,
        permission_count: i32::try_from(r.permissions.len()).unwrap_or(i32::MAX),
    }
}

fn user_view(own: &str, u: UserInfo) -> AdminUser {
    AdminUser {
        id: u.id,
        email: u.email,
        name: u.name,
        active: u.active,
        client_id: u.client_id,
        idp_type: u.idp_type,
        roles: own_only_roles(own, u.roles),
        invitation: non_blank(u.invitation),
        last_login_at: non_blank(u.last_login_at),
        created_at: u.created_at,
    }
}

fn event_view(e: EventInfo) -> AdminEvent {
    AdminEvent {
        id: e.id,
        event_type: e.event_type,
        source: e.source,
        subject: non_blank(e.subject),
        time: e.time,
        message_group: non_blank(e.message_group),
        correlation_id: non_blank(e.correlation_id),
        client_id: non_blank(e.client_id),
    }
}

fn job_view(j: DispatchJobInfo) -> AdminDispatchJob {
    AdminDispatchJob {
        id: j.id,
        event_id: non_blank(j.event_id),
        subscription_id: non_blank(j.subscription_id),
        client_id: non_blank(j.client_id),
        code: j.code,
        status: j.status,
        kind: j.kind,
        target_url: strip_url_secrets(&j.target_url),
        mode: j.mode,
        message_group: non_blank(j.message_group),
        descriptor: non_blank(j.descriptor),
        created_at: j.created_at,
        last_attempt_at: non_blank(j.last_attempt_at),
        completed_at: non_blank(j.completed_at),
        attempt_count: j.attempt_count,
    }
}

fn attempt_view(a: AttemptInfo) -> AdminAttempt {
    let (response_body, response_body_truncated) = if a.response_body.is_empty() {
        (None, false)
    } else {
        let (cut_text, trunc) = cut_utf16(&a.response_body, BODY_LIMIT);
        (Some(cut_text), trunc)
    };
    AdminAttempt {
        attempt_number: a.attempt_number,
        attempted_at: a.attempted_at,
        completed_at: non_blank(a.completed_at),
        duration_millis: a.duration_millis,
        response_code: a.response_code,
        response_body,
        response_body_truncated,
        success: a.success,
        error_message: non_blank(a.error_message),
        error_type: non_blank(a.error_type),
    }
}

fn strip_url_secrets(target: &str) -> String {
    let without_qf = target.split(['?', '#']).next().unwrap_or(target);
    if let Some(scheme_pos) = without_qf.find("://") {
        let rest = &without_qf[scheme_pos + 3..];
        let auth = rest.split('/').next().unwrap_or(rest);
        if let Some(at) = auth.rfind('@') {
            return format!("{}{}", &without_qf[..scheme_pos + 3], &rest[at + 1..]);
        }
    }
    without_qf.to_owned()
}

fn cut_utf16(text: &str, limit: usize) -> (String, bool) {
    let mut units = 0_usize;
    for (idx, ch) in text.char_indices() {
        let width = ch.len_utf16();
        if units + width > limit {
            return (text[..idx].to_owned(), true);
        }
        units += width;
    }
    (text.to_owned(), false)
}

fn json_ok<T: Serialize>(value: &T) -> Result<Response<Body>, HttpError> {
    json_with_status(StatusCode::OK, value, false)
}

fn json_with_status<T: Serialize>(
    status: StatusCode,
    value: &T,
    no_store: bool,
) -> Result<Response<Body>, HttpError> {
    let bytes = serde_json::to_vec(value).map_err(|_| HttpError::internal())?;
    let mut resp = Response::new(Body::from(bytes));
    *resp.status_mut() = status;
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    if no_store {
        resp.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    Ok(resp)
}
