//! Admin registry, visibility filtering, operators-only conflict checks, and router mounting.

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};

use axum::body::Body;
use http::{HeaderValue, Response, header};
use jiff::Timestamp;
use serde::Serialize;
use seroni_core::health::Health;
use seroni_core::{ApplicationCode, ClientId, Context, Permission};
use seroni_http::ops::OperationBuilder;
use seroni_http::{HttpError, Router};

use crate::api::{
    AdminAbout, AdminNavigation, AdminSectionView, checks_from_report, console_view_permission,
};
use crate::section::{AdminOperation, AdminSection};

/// Runtime metadata backing `GET /api/admin/about`.
#[derive(Clone)]
pub struct AdminRuntime {
    /// Application code.
    pub application: ApplicationCode,
    /// Optional framework version string.
    pub framework: Option<String>,
    /// Environment name (`APP_ENV`).
    pub environment: String,
    /// Process start time.
    pub started_at: Timestamp,
    /// Health registry.
    pub health: Arc<Health>,
}

/// Admin area registry holding sections in registration order and enforcing contract rules.
pub struct AdminRegistry {
    runtime: AdminRuntime,
    operators_only_area: bool,
    sections: Arc<Mutex<Vec<AdminSection>>>,
}

impl AdminRegistry {
    /// Creates an [`AdminRegistry`] and registers the framework's built-in `about` section first.
    #[must_use]
    pub fn new(runtime: AdminRuntime, operators_only_area: bool) -> Self {
        let sections = Arc::new(Mutex::new(Vec::new()));
        let reg = Self {
            runtime,
            operators_only_area,
            sections,
        };
        let about = reg.build_about_section();
        reg.register_raw(about);
        reg
    }

    /// Returns whether the whole admin area is declared operators-only.
    #[must_use]
    pub const fn is_operators_only(&self) -> bool {
        self.operators_only_area
    }

    /// Returns the application code.
    #[must_use]
    pub const fn application(&self) -> &ApplicationCode {
        &self.runtime.application
    }

    /// Returns the runtime metadata.
    #[must_use]
    pub const fn runtime(&self) -> &AdminRuntime {
        &self.runtime
    }

    /// Registers one or more sections in navigation order.
    pub fn section(&self, section: AdminSection) {
        self.register_raw(section);
    }

    fn register_raw(&self, section: AdminSection) {
        if let Ok(mut guard) = self.sections.lock() {
            guard.push(section);
        }
    }

    /// Returns a snapshot of all registered sections in registration order.
    #[must_use]
    pub fn sections(&self) -> Vec<AdminSection> {
        self.sections.lock().map(|g| g.clone()).unwrap_or_default()
    }

    /// Validates every section and registry-wide invariant (unique ids/paths, app prefix,
    /// operators-only area enforcement).
    #[must_use]
    pub fn problems(&self) -> Vec<String> {
        let sections = self.sections();
        let mut out = Vec::new();
        for s in &sections {
            for p in s.problems() {
                out.push(format!("admin section '{}': {p}", s.id));
            }
            if self.operators_only_area && !s.for_operators {
                out.push(format!(
                    "admin section '{}' is not operators-only, but the admin area is declared operators-only: every section of it must be",
                    s.id
                ));
            }
        }
        out.extend(registry_problems(&sections, &self.runtime.application));
        out
    }

    /// Mounts all registered admin section operations on `router` and records OpenAPI specs.
    ///
    /// # Errors
    ///
    /// Returns the list of contract violations if [`Self::problems`] is non-empty.
    pub fn mount(&self, router: &mut Router) -> Result<(), Vec<String>> {
        let probs = self.problems();
        if !probs.is_empty() {
            return Err(probs);
        }
        for sec in self.sections() {
            for op in sec.operations {
                let method = op.method();
                let pattern = op.spec.pattern.clone();
                let opts = op.route_options();
                router.add_operation_spec(op.spec);
                router.route(method, &pattern, op.handler, opts);
            }
        }
        Ok(())
    }

    fn build_about_section(&self) -> AdminSection {
        let perm = console_view_permission(&self.runtime.application);
        let mut nav_builder =
            OperationBuilder::new("GET", "/api/admin/navigation", "getAdminNavigation")
                .summary("The admin sections the caller may use")
                .tag("admin")
                .require_permission(&perm)
                .response::<AdminNavigation>(200);
        let mut about_builder = OperationBuilder::new("GET", "/api/admin/about", "getAdminAbout")
            .summary("What the application is and whether it is healthy")
            .tag("admin")
            .require_permission(&perm)
            .response::<AdminAbout>(200);
        if self.operators_only_area {
            nav_builder = nav_builder.operators_only();
            about_builder = about_builder.operators_only();
        }

        let sections_ref = Arc::clone(&self.sections);
        let nav_op = AdminOperation::new(
            nav_builder.build(),
            Arc::new(move |req| {
                let sections_ref = Arc::clone(&sections_ref);
                Box::pin(async move {
                    let ctx = req
                        .context()
                        .ok_or_else(|| HttpError::unauthenticated("authentication required"))?;
                    let all = sections_ref.lock().map(|g| g.clone()).unwrap_or_default();
                    let visible = visible_to(&all, ctx)
                        .into_iter()
                        .map(|s| AdminSectionView {
                            id: s.id,
                            title: s.title,
                            path: s.path,
                            permission: s.permission,
                            icon: s.icon,
                            description: s.description,
                        })
                        .collect();
                    json_ok(&AdminNavigation { sections: visible })
                })
            }),
        );

        let rt = self.runtime.clone();
        let about_op = AdminOperation::new(
            about_builder.build(),
            Arc::new(move |_req| {
                let rt = rt.clone();
                Box::pin(async move {
                    let report = rt.health.check().await;
                    let about = AdminAbout {
                        application: rt.application.as_str().to_owned(),
                        framework: rt.framework.clone(),
                        environment: rt.environment.clone(),
                        started_at: rt.started_at,
                        ready: report.is_ready(),
                        checks: checks_from_report(&report),
                    };
                    json_ok(&about)
                })
            }),
        );

        let mut about = AdminSection::new("about", "About", "/admin/about", perm)
            .with_icon("i-lucide-info")
            .with_description("What this application is and whether it is healthy.")
            .serving(vec![nav_op, about_op]);
        if self.operators_only_area {
            about = about.operators_only();
        }
        about
    }
}

/// Filters `sections` to those visible to `ctx` (admin contract section 3 & 3a).
#[must_use]
pub fn visible_to(sections: &[AdminSection], ctx: &Context) -> Vec<AdminSection> {
    sections
        .iter()
        .filter(|s| {
            if s.for_operators && !ctx.is_platform_operator() {
                return false;
            }
            s.parsed_permission()
                .is_some_and(|p| ctx.has_permission(&p))
        })
        .cloned()
        .collect()
}

/// Returns every distinct permission required by `sections` and their operations, sorted.
#[must_use]
pub fn all_permissions(sections: &[AdminSection]) -> Vec<Permission> {
    let mut names = BTreeSet::new();
    for s in sections {
        if !s.permission.is_empty() {
            names.insert(s.permission.clone());
        }
        for op in &s.operations {
            if let Some(p) = &op.spec.permission {
                names.insert(p.clone());
            }
        }
    }
    names
        .into_iter()
        .filter_map(|p| Permission::try_from(p.as_str()).ok())
        .collect()
}

/// Checks registry-wide uniqueness of section ids/paths and application prefix on permissions.
#[must_use]
pub fn registry_problems(sections: &[AdminSection], app: &ApplicationCode) -> Vec<String> {
    let mut out = Vec::new();
    let mut ids = BTreeSet::new();
    let mut paths = BTreeSet::new();
    for s in sections {
        if !ids.insert(s.id.clone()) {
            out.push(format!("admin section id '{}' is registered twice", s.id));
        }
        if !paths.insert(s.path.clone()) {
            out.push(format!("admin path '{}' is used by two sections", s.path));
        }
    }
    let prefix = format!("{}:", app.as_str());
    for p in all_permissions(sections) {
        if !p.as_str().starts_with(&prefix) {
            out.push(format!(
                "admin permission '{}' does not belong to application '{}'",
                p.as_str(),
                app.as_str()
            ));
        }
    }
    out
}

/// Returns every permission belonging to operators-only sections or operations, sorted.
#[must_use]
pub fn operators_only_permissions(sections: &[AdminSection]) -> Vec<Permission> {
    let mut names = BTreeSet::new();
    for s in sections {
        if s.for_operators {
            if !s.permission.is_empty() {
                names.insert(s.permission.clone());
            }
            for op in &s.operations {
                if let Some(p) = &op.spec.permission {
                    names.insert(p.clone());
                }
            }
        } else {
            for op in &s.operations {
                if op.spec.operators_only
                    && let Some(p) = &op.spec.permission
                {
                    names.insert(p.clone());
                }
            }
        }
    }
    names
        .into_iter()
        .filter_map(|p| Permission::try_from(p.as_str()).ok())
        .collect()
}

/// Returns any operators-only permissions granted by `held` patterns (under platform wildcards).
#[must_use]
pub fn operators_only_conflicts(sections: &[AdminSection], held: &[String]) -> Vec<Permission> {
    let perms: Vec<Permission> = held
        .iter()
        .filter_map(|h| Permission::try_from(h.as_str()).ok())
        .collect();
    if perms.is_empty() {
        return Vec::new();
    }
    let ctx = Context::new(ClientId::platform()).with_permissions(perms);
    operators_only_permissions(sections)
        .into_iter()
        .filter(|p| ctx.has_permission(p))
        .collect()
}

/// Helper serializing a JSON 200 OK response.
///
/// # Errors
///
/// Returns `500 INTERNAL` if serialization fails.
pub(crate) fn json_ok<T: Serialize>(value: &T) -> Result<Response<Body>, HttpError> {
    let bytes = serde_json::to_vec(value).map_err(|_| HttpError::internal())?;
    let mut resp = Response::new(Body::from(bytes));
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    Ok(resp)
}
