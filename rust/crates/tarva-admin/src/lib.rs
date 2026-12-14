//! Application admin area skeleton, navigation, config inspection, partitions, and flags sections.

pub mod api;
pub mod config;
pub mod flags;
pub mod partitions;
pub mod registry;
pub mod section;

pub use api::{
    AdminAbout, AdminCheck, AdminCheckStatus, AdminNavigation, AdminPage, AdminSectionView,
    MAX_LIMIT, checks_from_report, console_view_permission, page_of,
};
pub use config::{
    AdminConfig, AdminConfigSetting, AdminConfigState, AdminHealth, config_view_permission,
    register_config_section,
};
pub use flags::{
    AdminFlagList, AdminFlagSummary, flags_manage_permission, flags_view_permission,
    register_flags_section,
};
pub use partitions::{
    AdminPartitionArchives, AdminPartitionList, AdminPartitionSummary, AdminPartitionTable,
    EnsurePartitionsRequest, EnsurePartitionsResponse, MAX_ENSURE_PARTITIONS,
    PartitionArchivedView, PartitionChildView, PartitionKeyView, PartitionPassView,
    PartitionRetentionInput, PartitionRetentionView, PartitionTableStatusInput,
    PartitionsAdminBackend, RunPassRequest, RunPassResponse, format_iso_duration_seconds,
    partitions_manage_permission, partitions_view_permission, project_partition_status,
    register_partitions_section,
};
pub use registry::{
    AdminRegistry, AdminRuntime, all_permissions, operators_only_conflicts,
    operators_only_permissions, registry_problems, visible_to,
};
pub use section::{API_PREFIX, AdminOperation, AdminSection, PATH_PREFIX};
