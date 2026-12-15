//! Admin section declarations and startup validation rules (admin contract sections 2 & 3a).

use std::sync::OnceLock;

use http::Method;
use regex::Regex;
use seroni_core::Permission;
use seroni_http::openapi::OperationSpec;
use seroni_http::{HandlerFn, RouteOptions};

/// URL prefix every admin HTTP operation must live under.
pub const API_PREFIX: &str = "/api/admin/";
/// SPA route prefix every admin section path must equal or live under.
pub const PATH_PREFIX: &str = "/admin";

fn id_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "constant regex")]
        Regex::new(r"^[a-z][a-z0-9-]*$").expect("valid regex")
    })
}

fn permission_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "constant regex")]
        Regex::new(r"^[^:\s]+:[^:\s]+:[^:\s]+:[^:\s]+$").expect("valid regex")
    })
}

/// One admin operation combining its OpenAPI spec with its HTTP handler.
#[derive(Clone)]
pub struct AdminOperation {
    /// OpenAPI specification (carries method, pattern, id, permission, `operators_only`).
    pub spec: OperationSpec,
    /// HTTP handler executed after route auth/permission/operator gates pass.
    pub handler: HandlerFn,
}

impl AdminOperation {
    /// Creates an [`AdminOperation`] from its OpenAPI spec and handler.
    #[must_use]
    pub fn new(spec: OperationSpec, handler: HandlerFn) -> Self {
        Self { spec, handler }
    }

    /// Converts this operation's method into an [`http::Method`].
    #[must_use]
    pub fn method(&self) -> Method {
        Method::from_bytes(self.spec.method.as_bytes()).unwrap_or(Method::GET)
    }

    /// Builds [`RouteOptions`] matching the operation's security gates.
    #[must_use]
    pub fn route_options(&self) -> RouteOptions {
        RouteOptions {
            require_context: true,
            permission: self.spec.permission.clone(),
            operators_only: self.spec.operators_only,
            registrant: "admin".to_owned(),
            ..RouteOptions::default()
        }
    }
}

/// One section of the application's admin area (admin contract section 2).
#[derive(Clone)]
pub struct AdminSection {
    /// Unique section id (`[a-z][a-z0-9-]*`).
    pub id: String,
    /// Navigation label.
    pub title: String,
    /// SPA route (`/admin` or `/admin/...`).
    pub path: String,
    /// Four-segment permission controlling section visibility.
    pub permission: String,
    /// Optional Lucide icon name (`"i-lucide-..."`).
    pub icon: Option<String>,
    /// Optional one-sentence description.
    pub description: Option<String>,
    /// Typed HTTP operations served by this section.
    pub operations: Vec<AdminOperation>,
    /// Whether this section is restricted to platform operators (`ANCHOR` tier).
    pub for_operators: bool,
}

impl AdminSection {
    /// Creates an [`AdminSection`] with required metadata.
    #[must_use]
    pub fn new(
        id: impl Into<String>,
        title: impl Into<String>,
        path: impl Into<String>,
        permission: impl Into<String>,
    ) -> Self {
        Self {
            id: id.into(),
            title: title.into(),
            path: path.into(),
            permission: permission.into(),
            icon: None,
            description: None,
            operations: Vec::new(),
            for_operators: false,
        }
    }

    /// Sets the navigation icon name.
    #[must_use]
    pub fn with_icon(mut self, icon: impl Into<String>) -> Self {
        let icon = icon.into();
        self.icon = (!icon.is_empty()).then_some(icon);
        self
    }

    /// Sets the one-sentence description.
    #[must_use]
    pub fn with_description(mut self, description: impl Into<String>) -> Self {
        let description = description.into();
        self.description = (!description.is_empty()).then_some(description);
        self
    }

    /// Marks the section operators-only (`ANCHOR` tier required on navigation and every operation).
    #[must_use]
    pub const fn operators_only(mut self) -> Self {
        self.for_operators = true;
        self
    }

    /// Sets the operations served by this section.
    #[must_use]
    pub fn serving(mut self, operations: Vec<AdminOperation>) -> Self {
        self.operations = operations;
        self
    }

    /// Parses the section's permission if well-formed.
    #[must_use]
    pub fn parsed_permission(&self) -> Option<Permission> {
        Permission::try_from(self.permission.as_str()).ok()
    }

    /// Reports section-local contract violations (admin contract section 2 & 3a).
    #[must_use]
    pub fn problems(&self) -> Vec<String> {
        let mut out = Vec::new();
        if !id_regex().is_match(&self.id) {
            out.push("the id must match [a-z][a-z0-9-]*".to_owned());
        }
        if self.title.trim().is_empty() {
            out.push("the title is blank".to_owned());
        }
        if self.path != PATH_PREFIX && !self.path.starts_with(&format!("{PATH_PREFIX}/")) {
            out.push(format!("the path must be {PATH_PREFIX} or under it"));
        }
        if !permission_regex().is_match(&self.permission) {
            out.push("the permission must have four ':'-separated segments".to_owned());
        }
        for op in &self.operations {
            let spec = &op.spec;
            let label = if spec.id.is_empty() {
                format!("{} {}", spec.method, spec.pattern)
            } else {
                spec.id.clone()
            };
            match &spec.permission {
                None => out.push(format!("operation {label} has no required permission")),
                Some(p) if !permission_regex().is_match(p) => out.push(format!(
                    "operation {label}: the permission must have four ':'-separated segments"
                )),
                Some(_) => {}
            }
            if !spec.pattern.starts_with(API_PREFIX) {
                out.push(format!("operation {label} must be under {API_PREFIX}"));
            }
            if self.for_operators && !spec.operators_only {
                out.push(format!(
                    "operation {label} is in an operators-only section but is not declared with operators_only(), so it would not require a platform operator"
                ));
            }
        }
        out
    }
}
