//! OpenAPI 3.1 wire types and operation specs for `/auth/session` and `/auth/logout`
//! (matching `conformance/openapi/auth.json` byte-for-byte).

use std::any::TypeId;

use jiff::Timestamp;
use serde::{Deserialize, Serialize};
use seroni_http::openapi::{
    ApiSchema, FieldSchema, JsonNode, NamedSecurityScheme, OperationSpec, SecurityScheme,
    TypeSchema,
};
use seroni_http::ops::OperationBuilder;

/// Session cookie name (`__Host-fw_session`).
pub const SESSION_COOKIE_NAME: &str = "__Host-fw_session";

/// CSRF metadata reported in [`AuthSessionAuthenticated`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthCsrf {
    /// Always `"fetch-metadata"`.
    pub mode: String,
    /// Always `true`.
    pub json_bodies: bool,
}

impl Default for AuthCsrf {
    fn default() -> Self {
        Self {
            mode: "fetch-metadata".to_owned(),
            json_bodies: true,
        }
    }
}

impl ApiSchema for AuthCsrf {
    fn type_name() -> String {
        "AuthCsrf".to_owned()
    }

    fn type_schema() -> TypeSchema {
        TypeSchema::Object {
            type_id: TypeId::of::<Self>(),
            name: "AuthCsrf".to_owned(),
            fields: vec![
                FieldSchema {
                    name: "mode".to_owned(),
                    required: true,
                    schema: TypeSchema::Inline(
                        JsonNode::typed("string").with("const", "fetch-metadata"),
                    ),
                },
                FieldSchema {
                    name: "jsonBodies".to_owned(),
                    required: true,
                    schema: TypeSchema::Inline(JsonNode::typed("boolean").with("const", true)),
                },
            ],
        }
    }
}

/// Response body of `POST /auth/logout` (`logout`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthLogout {
    /// Always `true`.
    pub logged_out: bool,
    /// Platform RP-initiated end-session URL when available.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_session_url: Option<String>,
}

impl ApiSchema for AuthLogout {
    fn type_name() -> String {
        "AuthLogout".to_owned()
    }

    fn type_schema() -> TypeSchema {
        TypeSchema::Object {
            type_id: TypeId::of::<Self>(),
            name: "AuthLogout".to_owned(),
            fields: vec![
                FieldSchema {
                    name: "loggedOut".to_owned(),
                    required: true,
                    schema: TypeSchema::Inline(JsonNode::typed("boolean").with("const", true)),
                },
                FieldSchema {
                    name: "endSessionUrl".to_owned(),
                    required: false,
                    schema: String::type_schema(),
                },
            ],
        }
    }
}

/// Principal kind on the wire (`USER` or `SERVICE`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum AuthPrincipalKind {
    /// Human user.
    User,
    /// Service account.
    Service,
}

impl ApiSchema for AuthPrincipalKind {
    fn type_name() -> String {
        "AuthPrincipalKind".to_owned()
    }

    fn type_schema() -> TypeSchema {
        TypeSchema::Enum {
            values: vec!["USER".to_owned(), "SERVICE".to_owned()],
        }
    }
}

/// Platform tier on the wire (`ANCHOR`, `PARTNER`, `CLIENT`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum AuthTier {
    /// Platform operator.
    Anchor,
    /// Partner tier.
    Partner,
    /// Client tier.
    Client,
}

impl AuthTier {
    /// Parses a tier claim string (`ANCHOR`, `PARTNER`, `CLIENT`).
    #[must_use]
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "ANCHOR" => Some(Self::Anchor),
            "PARTNER" => Some(Self::Partner),
            "CLIENT" => Some(Self::Client),
            _ => None,
        }
    }
}

impl ApiSchema for AuthTier {
    fn type_name() -> String {
        "AuthTier".to_owned()
    }

    fn type_schema() -> TypeSchema {
        TypeSchema::Enum {
            values: vec![
                "ANCHOR".to_owned(),
                "PARTNER".to_owned(),
                "CLIENT".to_owned(),
            ],
        }
    }
}

/// Principal summary inside [`AuthSessionAuthenticated`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthPrincipal {
    /// Principal id.
    pub id: String,
    /// Principal kind (`USER` or `SERVICE`).
    pub kind: AuthPrincipalKind,
    /// Optional display name.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Optional email address.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
}

impl ApiSchema for AuthPrincipal {
    fn type_name() -> String {
        "AuthPrincipal".to_owned()
    }

    fn type_schema() -> TypeSchema {
        TypeSchema::Object {
            type_id: TypeId::of::<Self>(),
            name: "AuthPrincipal".to_owned(),
            fields: vec![
                FieldSchema {
                    name: "id".to_owned(),
                    required: true,
                    schema: String::type_schema(),
                },
                FieldSchema {
                    name: "kind".to_owned(),
                    required: true,
                    schema: AuthPrincipalKind::type_schema(),
                },
                FieldSchema {
                    name: "name".to_owned(),
                    required: false,
                    schema: String::type_schema(),
                },
                FieldSchema {
                    name: "email".to_owned(),
                    required: false,
                    schema: String::type_schema(),
                },
            ],
        }
    }
}

/// Unauthenticated response variant of `GET /auth/session`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthSessionAnonymous {
    /// Always `false`.
    pub authenticated: bool,
    /// Relative login URL (`"/auth/login"`).
    pub login_url: String,
}

impl ApiSchema for AuthSessionAnonymous {
    fn type_name() -> String {
        "AuthSessionAnonymous".to_owned()
    }

    fn type_schema() -> TypeSchema {
        TypeSchema::Object {
            type_id: TypeId::of::<Self>(),
            name: "AuthSessionAnonymous".to_owned(),
            fields: vec![
                FieldSchema {
                    name: "authenticated".to_owned(),
                    required: true,
                    schema: TypeSchema::Inline(JsonNode::typed("boolean").with("const", false)),
                },
                FieldSchema {
                    name: "loginUrl".to_owned(),
                    required: true,
                    schema: String::type_schema(),
                },
            ],
        }
    }
}

/// Authenticated response variant of `GET /auth/session`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthSessionAuthenticated {
    /// Always `true`.
    pub authenticated: bool,
    /// Authenticated principal.
    pub principal: AuthPrincipal,
    /// Optional tier (`ANCHOR`, `PARTNER`, `CLIENT`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tier: Option<AuthTier>,
    /// Active client identifier.
    pub client: String,
    /// Clients the principal may act for.
    pub clients: Vec<String>,
    /// Applications the principal may use.
    pub applications: Vec<String>,
    /// Platform roles.
    pub roles: Vec<String>,
    /// Effective permissions (sorted).
    pub permissions: Vec<String>,
    /// Authentication timestamp.
    #[serde(with = "seroni_core::instant_serde")]
    pub auth_time: Timestamp,
    /// Absolute session expiry.
    #[serde(with = "seroni_core::instant_serde")]
    pub expires_at: Timestamp,
    /// Idle session expiry.
    #[serde(with = "seroni_core::instant_serde")]
    pub idle_expires_at: Timestamp,
    /// CSRF protection metadata.
    pub csrf: AuthCsrf,
}

impl ApiSchema for AuthSessionAuthenticated {
    fn type_name() -> String {
        "AuthSessionAuthenticated".to_owned()
    }

    fn type_schema() -> TypeSchema {
        TypeSchema::Object {
            type_id: TypeId::of::<Self>(),
            name: "AuthSessionAuthenticated".to_owned(),
            fields: vec![
                FieldSchema {
                    name: "authenticated".to_owned(),
                    required: true,
                    schema: TypeSchema::Inline(JsonNode::typed("boolean").with("const", true)),
                },
                FieldSchema {
                    name: "principal".to_owned(),
                    required: true,
                    schema: AuthPrincipal::type_schema(),
                },
                FieldSchema {
                    name: "tier".to_owned(),
                    required: false,
                    schema: AuthTier::type_schema(),
                },
                FieldSchema {
                    name: "client".to_owned(),
                    required: true,
                    schema: String::type_schema(),
                },
                FieldSchema {
                    name: "clients".to_owned(),
                    required: true,
                    schema: Vec::<String>::type_schema(),
                },
                FieldSchema {
                    name: "applications".to_owned(),
                    required: true,
                    schema: Vec::<String>::type_schema(),
                },
                FieldSchema {
                    name: "roles".to_owned(),
                    required: true,
                    schema: Vec::<String>::type_schema(),
                },
                FieldSchema {
                    name: "permissions".to_owned(),
                    required: true,
                    schema: Vec::<String>::type_schema(),
                },
                FieldSchema {
                    name: "authTime".to_owned(),
                    required: true,
                    schema: Timestamp::type_schema(),
                },
                FieldSchema {
                    name: "expiresAt".to_owned(),
                    required: true,
                    schema: Timestamp::type_schema(),
                },
                FieldSchema {
                    name: "idleExpiresAt".to_owned(),
                    required: true,
                    schema: Timestamp::type_schema(),
                },
                FieldSchema {
                    name: "csrf".to_owned(),
                    required: true,
                    schema: AuthCsrf::type_schema(),
                },
            ],
        }
    }
}

/// Union response of `GET /auth/session` (`getAuthSession`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum AuthSession {
    /// Signed-in session.
    Authenticated(Box<AuthSessionAuthenticated>),
    /// Anonymous visitor.
    Anonymous(AuthSessionAnonymous),
}

impl ApiSchema for AuthSession {
    fn type_name() -> String {
        "AuthSession".to_owned()
    }

    fn type_schema() -> TypeSchema {
        TypeSchema::OneOf {
            type_id: TypeId::of::<Self>(),
            name: "AuthSession".to_owned(),
            variants: vec![
                AuthSessionAuthenticated::type_schema(),
                AuthSessionAnonymous::type_schema(),
            ],
        }
    }
}

/// Returns the OpenAPI [`OperationSpec`] for `GET /auth/session` (`getAuthSession`).
#[must_use]
pub fn get_auth_session_spec() -> OperationSpec {
    OperationBuilder::new("GET", "/auth/session", "getAuthSession")
        .summary("Read the browser session")
        .tag("auth")
        .response::<AuthSession>(200)
        .build()
}

/// Returns the OpenAPI [`OperationSpec`] for `POST /auth/logout` (`logout`).
#[must_use]
pub fn logout_spec() -> OperationSpec {
    OperationBuilder::new("POST", "/auth/logout", "logout")
        .summary("Sign out of the application")
        .tag("auth")
        .response::<AuthLogout>(200)
        .error(
            403,
            "CROSS_ORIGIN_REQUEST",
            "the request did not come from this application's pages",
        )
        .error(415, "UNSUPPORTED_MEDIA_TYPE", "a request body must be JSON")
        .build()
}

/// Returns the OpenAPI security schemes contributed by `seroni-auth`.
///
/// Pass `include_dpop = true` when field workers are enabled.
#[must_use]
pub fn auth_security_schemes(include_dpop: bool) -> Vec<NamedSecurityScheme> {
    let mut schemes = vec![
        NamedSecurityScheme {
            name: "session".to_owned(),
            scheme: SecurityScheme::Cookie(SESSION_COOKIE_NAME.to_owned()),
            module: "auth".to_owned(),
        },
        NamedSecurityScheme {
            name: "bearer".to_owned(),
            scheme: SecurityScheme::Bearer("JWT".to_owned()),
            module: "auth".to_owned(),
        },
    ];
    if include_dpop {
        schemes.push(NamedSecurityScheme {
            name: "dpop".to_owned(),
            scheme: SecurityScheme::DPoP,
            module: "auth".to_owned(),
        });
    }
    schemes
}
