//! OIDC browser sessions, platform bearer JWT verification, and RFC 9449 DPoP field-worker auth.

pub mod cookie_keys;
pub mod failure;
pub mod field;
pub mod jwt;
pub mod openapi;
pub mod principal;
mod record;
pub mod routes;
pub mod store;
pub mod testing;
pub mod tokens;

pub use cookie_keys::{CookieKeyError, CookieKeys, random_token};
pub use failure::{
    LoginFailure, LoginFailureHandler, ReturnToPolicy, is_navigation, is_same_origin_path,
    json_failures, redirect_failures_to, same_origin_return_to,
};
#[cfg(feature = "redis")]
pub use field::RedisFieldReplayCache;
pub use field::{
    FIELD_REPLAY_WINDOW, FieldActor, FieldError, FieldNonces, FieldPermissionResolver,
    FieldPermissions, FieldPrincipal, FieldReplayCache, FieldResult, FieldTokens,
    MemoryFieldReplayCache, p256_jwk_thumbprint,
};
pub use jwt::{
    ClaimsMapper, DiscoveryDoc, PlatformError, PlatformJwks, RsaJwk, default_claims_mapper,
};
pub use openapi::{
    AuthCsrf, AuthLogout, AuthPrincipal, AuthPrincipalKind, AuthSession, AuthSessionAnonymous,
    AuthSessionAuthenticated, AuthTier, SESSION_COOKIE_NAME, auth_security_schemes,
    get_auth_session_spec, logout_spec,
};
pub use principal::{AuthSource, AuthenticatedSession, Principal};
pub use routes::{AuthConfig, AuthService, LoginRateLimit, PermissionMapper, ResolvedAuth};
pub use seroni_http::{ClientGate, ResourceAudience, ResourceResolver, client_gate_fn};
#[cfg(feature = "redis")]
pub use store::RedisSessionStore;
#[cfg(feature = "postgres")]
pub use store::{AUTH_DB_MODULE_ID, PostgresSessionStore, migration_set};
pub use store::{CookieSessionStore, MemorySessionStore, RecordKind, SessionStore, StoreError};
pub use testing::TestFieldDevice;
pub use tokens::{AccessToken, PlatformTokens, TokenResult};
