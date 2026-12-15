//! Shared admin wire types (`AdminNavigation`, `AdminAbout`, `AdminPage<T>`).

use jiff::Timestamp;
use serde::{Deserialize, Serialize};
use seroni_core::ApplicationCode;
use seroni_core::health::{CheckResult, Criticality, HealthReport};
use seroni_http::openapi::ApiSchema;

/// Maximum items returned by an admin cursor page.
pub const MAX_LIMIT: usize = 200;

/// Returns the console-view permission (`"{app}:admin:console:view"`).
#[must_use]
pub fn console_view_permission(app: &ApplicationCode) -> String {
    format!("{}:admin:console:view", app.as_str())
}

/// One section entry in `GET /api/admin/navigation`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct AdminSectionView {
    /// Section id.
    pub id: String,
    /// Display title.
    pub title: String,
    /// SPA path.
    pub path: String,
    /// Required view permission.
    pub permission: String,
    /// Optional Lucide icon name.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    /// Optional one-sentence description.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// Response of `GET /api/admin/navigation` (`getAdminNavigation`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct AdminNavigation {
    /// Visible sections in registration order.
    pub sections: Vec<AdminSectionView>,
}

/// Health check state on the wire (`UP`, `DOWN`, `TIMED_OUT`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum AdminCheckStatus {
    /// Check passed.
    Up,
    /// Check failed.
    Down,
    /// Check timed out.
    TimedOut,
}

/// One health check summary (deliberately omits raw failure detail strings).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct AdminCheck {
    /// Check name.
    pub name: String,
    /// Status (`UP`, `DOWN`, `TIMED_OUT`).
    pub status: AdminCheckStatus,
    /// Whether failure affects readiness.
    pub critical: bool,
}

/// Response of `GET /api/admin/about` (`getAdminAbout`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct AdminAbout {
    /// Application code.
    pub application: String,
    /// Optional framework version string.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub framework: Option<String>,
    /// Running environment (`APP_ENV`).
    pub environment: String,
    /// Application start timestamp.
    #[serde(with = "seroni_core::instant_serde")]
    pub started_at: Timestamp,
    /// Overall readiness status.
    pub ready: bool,
    /// Individual health checks.
    pub checks: Vec<AdminCheck>,
}

/// Cursor-paginated admin list page (`items` + optional `nextCursor`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = seroni_http::openapi)]
#[serde(rename_all = "camelCase")]
pub struct AdminPage<T: ApiSchema> {
    /// Items on this page.
    pub items: Vec<T>,
    /// Opaque cursor (`after`) for the next page; omitted on the final page.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

/// Slices a page out of `sorted` items (ascending unique keys) starting strictly after `after`.
#[must_use]
pub fn page_of<T: Clone + ApiSchema>(
    sorted: &[T],
    key: impl Fn(&T) -> &str,
    after: Option<&str>,
    limit: usize,
) -> AdminPage<T> {
    let size = limit.clamp(1, MAX_LIMIT);
    let mut start = 0;
    if let Some(cursor) = after {
        while start < sorted.len() && key(&sorted[start]) <= cursor {
            start += 1;
        }
    }
    let end = (start + size).min(sorted.len());
    let items = sorted[start..end].to_vec();
    let next_cursor = if end < sorted.len() && end > start {
        Some(key(&sorted[end - 1]).to_owned())
    } else {
        None
    };
    AdminPage { items, next_cursor }
}

/// Converts a [`HealthReport`] into wire [`AdminCheck`] entries without raw failure text.
#[must_use]
pub fn checks_from_report(report: &HealthReport) -> Vec<AdminCheck> {
    report
        .results()
        .iter()
        .map(|(name, result, criticality)| {
            let status = match result {
                CheckResult::Up => AdminCheckStatus::Up,
                CheckResult::Down(_) => AdminCheckStatus::Down,
                CheckResult::TimedOut => AdminCheckStatus::TimedOut,
            };
            AdminCheck {
                name: name.clone(),
                status,
                critical: *criticality != Criticality::Informational,
            }
        })
        .collect()
}
