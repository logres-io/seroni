//! Typed HTTP operations and shared pagination wire types (`CursorPage<T>`, `NoBody`).

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use crate::openapi::{
    ApiSchema, DeclaredError, JsonValue, OperationSpec, ParamSpec, QueryMode, QuerySpec,
};
use crate::validate::DescribedValidator;

/// Standard cursor-paginated response (`items`, `hasMore`, optional `nextCursor`).
#[derive(Debug, Clone, Serialize, Deserialize, ApiSchema)]
#[openapi(crate = crate::openapi)]
#[serde(rename_all = "camelCase")]
pub struct CursorPage<T: ApiSchema> {
    /// Page items.
    pub items: Vec<T>,
    /// True when more items follow this page.
    pub has_more: bool,
    /// Opaque cursor to pass to the next request, omitted when absent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

/// Marker type for operations that return `204 No Content`.
#[derive(Debug, Clone, Copy, Default)]
pub struct NoBody;

/// Fluent builder for [`OperationSpec`] (used for both route registration and OpenAPI emission).
pub struct OperationBuilder {
    spec: OperationSpec,
}

impl OperationBuilder {
    /// Starts an operation specification (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`).
    pub fn new(
        method: impl Into<String>,
        pattern: impl Into<String>,
        id: impl Into<String>,
    ) -> Self {
        Self {
            spec: OperationSpec {
                method: method.into().to_ascii_uppercase(),
                pattern: pattern.into(),
                id: id.into(),
                summary: None,
                description: None,
                tags: Vec::new(),
                path_params: Vec::new(),
                query_params: Vec::new(),
                body: None,
                body_validator: None,
                response: None,
                status: 200,
                requires_context: false,
                permission: None,
                operators_only: false,
                errors: Vec::new(),
                problems: Vec::new(),
            },
        }
    }

    /// Sets the operation `summary`.
    pub fn summary(mut self, s: impl Into<String>) -> Self {
        self.spec.summary = Some(s.into());
        self
    }

    /// Sets the operation `description`.
    pub fn description(mut self, d: impl Into<String>) -> Self {
        self.spec.description = Some(d.into());
        self
    }

    /// Adds a tag.
    pub fn tag(mut self, tag: impl Into<String>) -> Self {
        self.spec.tags.push(tag.into());
        self
    }

    /// Adds a typed path parameter.
    pub fn path_param<T: ApiSchema>(mut self, name: impl Into<String>) -> Self {
        self.spec.path_params.push(ParamSpec {
            name: name.into(),
            schema: T::type_schema(),
        });
        self
    }

    /// Adds an optional query parameter.
    pub fn query_optional<T: ApiSchema>(mut self, name: impl Into<String>) -> Self {
        self.spec.query_params.push(QuerySpec {
            name: name.into(),
            schema: T::type_schema(),
            mode: QueryMode::Optional,
            default: None,
        });
        self
    }

    /// Adds a required query parameter.
    pub fn query_required<T: ApiSchema>(mut self, name: impl Into<String>) -> Self {
        self.spec.query_params.push(QuerySpec {
            name: name.into(),
            schema: T::type_schema(),
            mode: QueryMode::Required,
            default: None,
        });
        self
    }

    /// Adds a query parameter with a default value.
    pub fn query_default<T: ApiSchema>(
        mut self,
        name: impl Into<String>,
        default: impl Into<JsonValue>,
    ) -> Self {
        self.spec.query_params.push(QuerySpec {
            name: name.into(),
            schema: T::type_schema(),
            mode: QueryMode::Default,
            default: Some(default.into()),
        });
        self
    }

    /// Adds a repeated query parameter (`?status=A&status=B`).
    pub fn query_list<T: ApiSchema>(mut self, name: impl Into<String>) -> Self {
        self.spec.query_params.push(QuerySpec {
            name: name.into(),
            schema: T::type_schema(),
            mode: QueryMode::List,
            default: None,
        });
        self
    }

    /// Declares a typed JSON request body (optionally with a [`DescribedValidator`]).
    ///
    /// When the description comes from [`Validator::describe`](crate::validate::Validator::describe),
    /// [`Router::operation`](crate::router::Router::operation) decodes the body (as
    /// [`Request::json`](crate::router::Request::json) does) and runs the validator before the
    /// handler, refusing a failing body with the error [`Validator::check`](crate::validate::Validator::check)
    /// gives. With `None` the body is documented only and the handler reads it.
    pub fn body<T: ApiSchema + DeserializeOwned + Send + Sync + 'static>(
        mut self,
        validator: Option<DescribedValidator>,
    ) -> Self {
        self.spec.body = Some(T::type_schema());
        self.spec.body_validator = validator.map(DescribedValidator::enforced::<T>);
        self
    }

    /// Declares a typed JSON response body with HTTP status (`200`, `201`, `202`).
    pub fn response<T: ApiSchema>(mut self, status: u16) -> Self {
        self.spec.status = status;
        self.spec.response = Some(T::type_schema());
        self
    }

    /// Declares a `204 No Content` response.
    pub fn no_content(mut self) -> Self {
        self.spec.status = 204;
        self.spec.response = None;
        self
    }

    /// Marks the operation as requiring an authenticated context.
    pub const fn require_context(mut self) -> Self {
        self.spec.requires_context = true;
        self
    }

    /// Marks the operation as requiring a permission (implies `require_context`).
    pub fn require_permission(mut self, perm: impl Into<String>) -> Self {
        self.spec.requires_context = true;
        self.spec.permission = Some(perm.into());
        self
    }

    /// Marks the operation as restricted to platform operators (`ANCHOR` tier).
    pub const fn operators_only(mut self) -> Self {
        self.spec.requires_context = true;
        self.spec.operators_only = true;
        self
    }

    /// Documents an expected domain error status.
    pub fn error(
        mut self,
        status: u16,
        code: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        self.spec.errors.push(DeclaredError {
            status,
            code: code.into(),
            message: message.into(),
        });
        self
    }

    /// Builds the [`OperationSpec`].
    pub fn build(self) -> OperationSpec {
        self.spec
    }
}
