//! FlowCatalyst platform client, signed webhook receivers, definition sync, platform secrets,
//! and platform-backed admin sections.

pub mod admin;
pub mod catalog;
pub mod client;
#[cfg(feature = "client-lifecycle")]
pub mod client_lifecycle;
pub mod definitions;
pub mod gate;
mod health;
#[cfg(feature = "longrun")]
pub mod longrun;
#[cfg(feature = "mail")]
pub mod mail;
mod module;
pub mod once;
#[cfg(feature = "push")]
pub mod push;
pub mod receivers;
pub mod secrets;
pub mod settings;
pub mod sync;
#[cfg(feature = "workflow")]
pub mod workflow;

pub use admin::{
    AdminAttempt, AdminContextEntry, AdminDispatchJob, AdminDispatchJobDetail, AdminEvent,
    AdminEventDetail, AdminEventType, AdminEventTypeDetail, AdminEventTypeStatus, AdminInvitation,
    AdminInvitationStatus, AdminRole, AdminRoleDetail, AdminSpecVersion, AdminUser, InviteBody,
    InviteResult, ResendBody, ResendResult, register_activity_section, register_catalog_sections,
    register_users_section,
};
pub use catalog::{Catalog, CatalogConfig, CatalogJob, Definitions, ModuleDefinitions};
pub use client::{
    AttemptInfo, DispatchJobInfo, EventInfo, EventTypeInfo, InvitationInfo, InvitationPageInfo,
    PlatformClient, PlatformConfig, PlatformError, PlatformErrorKind, RoleInfo, SpecVersionInfo,
    UserInfo, UserPageInfo,
};
pub use definitions::{
    ConnectionDef, DeliveryMode, DispatchPoolDef, DocDef, EventTypeDef, FlagDef, FlagGovernance,
    FlagLifecycle, FlagValueType, JobTargetConfig, JobTypeDef, MAX_RESOURCE_URI_LENGTH,
    MailTypeDef, MeterDef, PermissionDef, ProcessDef, PushRuleDef, PushSyncDef, ResourceDef,
    RoleDef, ScheduledJobDef, SubscriptionDef, canonical_resource_uri,
    check_client_managed_role_conflicts, resolve_job_targets,
};
pub use gate::{
    SIGNATURE_HEADER, SignatureFailure, SignatureGate, TIMESTAMP_HEADER, check_bearer, hmac_hex,
    parse_timestamp,
};
pub use health::{OUTBOX_CHECK_NAME, PLATFORM_CHECK_NAME};
pub use module::{Logres, LogresBuilder};
#[cfg(feature = "postgres")]
pub use once::{
    FLOWCATALYST_MODULE_ID, Once, OnceError, claim_once, migration_set, purge_once_before,
};
pub use receivers::{
    CompletionReporter, ContextEntry, Delivery, DeliveryClient, DeliveryMeta, DispatchHandler,
    DispatchResult, FIELD_DEVICE_REVOKED_EVENT, FIELD_SESSION_REVOKED_EVENT,
    FIELD_WORKER_SUSPENDED_EVENT, FieldRevocation, FieldRevocationHandler, Firing, JobDelivery,
    JobHandler, JobOptions, JobResult, JobTypeEntry, JobTypeHandler, ReceiverConfig, Receivers,
    ServicePrincipalProvider, TestDelivery, deliver, deliver_to, deliver_to_path,
    resolve_dispatch_target,
};
pub use secrets::{DEFAULT_SECRETS_SECTION, PlatformSecretStore};
pub use settings::{LogresSettings, LogresSettingsDeclared};
pub use sync::{
    Category, CategoryResult, Outcome, SYNC_ON_BOOT_ACTION, SyncCommand, SyncError, SyncMode,
    SyncOnBoot, SyncReport, register_sync_on_boot, sync,
};

#[cfg(feature = "client-lifecycle")]
pub use client_lifecycle::{
    PlatformLifecycleSource, gate_dispatch, gate_dispatch_for, on_dispatch_gated,
    on_dispatch_named_gated, serve_client_lifecycle, serve_client_lifecycle_with_client,
};
#[cfg(feature = "longrun")]
pub use longrun::serve_long_runs;
#[cfg(feature = "mail")]
pub use mail::{MailOutcomeHandler, mail_outcome_delivery, on_mail_outcomes};
#[cfg(feature = "workflow")]
pub use workflow::serve_workflows;
