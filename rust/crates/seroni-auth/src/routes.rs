//! OIDC login/callback/session/logout routes and request authentication resolution.

use std::collections::{BTreeMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, PoisonError, RwLock};
use std::time::Duration;

use axum::body::Body;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use http::{HeaderMap, HeaderValue, Method, Response, StatusCode, header};
use jiff::{SignedDuration, Timestamp};
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use regex::Regex;
use seroni_core::{BoxFuture, ClientId, Clock, Context, Permission, PrincipalId, PrincipalKind};
use seroni_http::csrf::CsrfGuard;
use seroni_http::{
    ClientGate, ContextResolver, HttpError, Request, ResourceAudience, ResourceResolver,
    RouteOptions, Router,
};
use seroni_ratelimit::{
    DEFAULT_MAX_KEYS, Decision, KeyFn, MemoryRateLimiter, RateLimitError, RateLimitPolicy,
    RateLimiter, ceil_seconds, client_address, forwarded_for, resolve_key,
};
use sha2::{Digest, Sha256};
use url::{Url, form_urlencoded};

use crate::cookie_keys::random_token;
use crate::failure::{
    LoginFailure, LoginFailureHandler, ReturnToPolicy, is_navigation, is_same_origin_path,
    json_failures, same_origin_return_to,
};
use crate::field::{FieldPermissionResolver, FieldPrincipal, FieldResult, FieldTokens};
use crate::jwt::{
    CheckedJwt, ClaimsMapper, PlatformError, PlatformJwks, check_id_token, constant_time_eq,
    default_claims_mapper, seconds_to_datetime, verify_jwt,
};
use crate::openapi::{
    AuthCsrf, AuthLogout, AuthPrincipal, AuthPrincipalKind, AuthSession, AuthSessionAnonymous,
    AuthSessionAuthenticated, AuthTier, SESSION_COOKIE_NAME, auth_security_schemes,
    get_auth_session_spec, logout_spec,
};
use crate::principal::{AuthSource, AuthenticatedSession, Principal};
use crate::record::{Login, Session};
use crate::store::{RecordKind, SessionStore, StoreError};
use crate::tokens::{PlatformTokens, TokenResult};

const LOGIN_LIFETIME_SECS: i64 = 10 * 60;
const LOGIN_HINT_LIFETIME_SECS: i64 = 30 * 24 * 60 * 60;
const DEFAULT_ABSOLUTE_SECS: i64 = 8 * 60 * 60;
const DEFAULT_IDLE_SECS: i64 = 30 * 60;

fn sanitize_login_hint(raw: &str) -> Option<String> {
    let s = raw.trim().to_ascii_lowercase();
    if s.is_empty() || s.len() > 320 || s.bytes().any(|b| b <= 0x20 || b == 0x7f) {
        return None;
    }
    let at = s.find('@')?;
    if at == 0 || at >= s.len() - 1 || s[at + 1..].contains('@') {
        return None;
    }
    Some(s)
}

fn sanitize_prompt(raw: &str) -> Option<&'static str> {
    match raw.trim() {
        "select_account" => Some("select_account"),
        "login" => Some("login"),
        _ => None,
    }
}

fn encode_login_hint(email: &str) -> String {
    URL_SAFE_NO_PAD.encode(email.as_bytes())
}

fn decode_login_hint(raw: &str) -> Option<String> {
    if raw.is_empty() || raw.len() > 512 {
        return None;
    }
    let bytes = URL_SAFE_NO_PAD.decode(raw).ok()?;
    let s = str::from_utf8(&bytes).ok()?;
    sanitize_login_hint(s)
}

fn state_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "constant regex")]
        Regex::new(r"^[A-Za-z0-9_-]{43}$").expect("valid regex")
    })
}

fn error_code_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "constant regex")]
        Regex::new(r"^[A-Za-z0-9_.-]{1,64}$").expect("valid regex")
    })
}

/// Role-to-permission mapper for browser sessions and bearer principals.
pub type PermissionMapper = Arc<dyn Fn(&Principal) -> Vec<String> + Send + Sync>;

/// The rate limit of the sign-in routes, which are public and make this service call the platform:
/// a limiter, and what a caller is known by.
#[derive(Clone)]
pub struct LoginRateLimit {
    limiter: Arc<dyn RateLimiter>,
    keys: KeyFn,
    /// The keys are the default ones, which take every caller behind a proxy for one.
    by_peer: bool,
}

impl LoginRateLimit {
    /// Limits the callers `keys` tells apart with `limiter`, for example one in Redis that the
    /// replicas share.
    #[must_use]
    pub fn new(limiter: Arc<dyn RateLimiter>, keys: KeyFn) -> Self {
        Self {
            limiter,
            keys,
            by_peer: false,
        }
    }

    /// The default limit for a service behind `trusted_proxies` proxies (1 to 10): the client's
    /// address is the entry of `X-Forwarded-For` the outermost of them wrote.
    ///
    /// # Errors
    ///
    /// When `trusted_proxies` is not 1 to 10.
    pub fn behind_proxies(trusted_proxies: usize) -> Result<Self, RateLimitError> {
        Ok(Self::new(
            Self::default().limiter,
            forwarded_for(trusted_proxies)?,
        ))
    }
}

/// 20 requests a minute, 20 at once, for each address a connection comes from, in memory.
impl Default for LoginRateLimit {
    fn default() -> Self {
        #[expect(clippy::expect_used, reason = "constant policy")]
        let limiter = RateLimitPolicy::of(20, Duration::from_secs(60))
            .and_then(|policy| MemoryRateLimiter::new("auth", policy, DEFAULT_MAX_KEYS))
            .expect("a valid limiter");
        Self {
            limiter: Arc::new(limiter),
            keys: client_address(),
            by_peer: true,
        }
    }
}

/// Configuration for [`AuthService`].
#[derive(Clone)]
pub struct AuthConfig {
    /// OAuth2 client id for OIDC login.
    pub client_id: String,
    /// Optional OAuth2 client secret (confidential client); empty for PKCE public client.
    pub client_secret: Option<String>,
    /// Public base URL of this application (for callback URI and DPoP `htu`).
    pub public_base_url: String,
    /// Default post-login path (same-origin, default `"/"`).
    pub default_landing: String,
    /// Optional post-logout redirect URL.
    pub post_logout_url: Option<String>,
    /// Default client identifier when a principal has no single home client.
    pub default_client: Option<ClientId>,
    /// Whether cookies set the `Secure` attribute (true in production, false for plain HTTP local).
    pub secure_cookies: bool,
    /// Absolute session lifetime (default 8h).
    pub absolute_lifetime: Duration,
    /// How long a session lasts without activity (default 30 minutes).
    pub idle_lifetime: Duration,
    /// Failure handler for `/auth/callback` and browser-navigation failures on `/auth/login`.
    pub failure_handler: LoginFailureHandler,
    /// `returnTo` policy.
    pub return_to_policy: ReturnToPolicy,
    /// Role -> permission mapper.
    pub permission_mapper: PermissionMapper,
    /// The rate limit of `/auth/login` and `/auth/callback` (default [`LoginRateLimit::default`]);
    /// `None` turns it off.
    pub login_rate_limit: Option<LoginRateLimit>,
    /// Custom claim mapper for standalone OIDC providers (defaults to FlowCatalyst claim layout).
    pub claims_mapper: ClaimsMapper,
    /// Optional expected `aud` claim on bearer access tokens (defaults to issuer URL).
    pub access_token_audience: Option<String>,
    /// Required `token_use` claim on bearer access tokens (defaults to `Some("api")`; set to `None`
    /// for standard OIDC providers that omit `token_use`).
    pub required_token_use: Option<String>,
}

impl AuthConfig {
    /// Creates a minimal configuration with safe defaults.
    #[must_use]
    pub fn new(client_id: impl Into<String>, public_base_url: impl Into<String>) -> Self {
        let base = public_base_url.into().trim_end_matches('/').to_owned();
        let secure = base.starts_with("https://");
        Self {
            client_id: client_id.into(),
            client_secret: None,
            public_base_url: base,
            default_landing: "/".to_owned(),
            post_logout_url: None,
            default_client: None,
            secure_cookies: secure,
            absolute_lifetime: Duration::from_secs(DEFAULT_ABSOLUTE_SECS.cast_unsigned()),
            idle_lifetime: Duration::from_secs(DEFAULT_IDLE_SECS.cast_unsigned()),
            failure_handler: json_failures(),
            return_to_policy: same_origin_return_to(),
            permission_mapper: Arc::new(|p| p.scopes.clone()),
            login_rate_limit: Some(LoginRateLimit::default()),
            claims_mapper: default_claims_mapper(),
            access_token_audience: None,
            required_token_use: Some("api".to_owned()),
        }
    }

    /// Sets a custom [`ClaimsMapper`] for standalone OIDC providers.
    #[must_use]
    pub fn with_claims_mapper(mut self, mapper: ClaimsMapper) -> Self {
        self.claims_mapper = mapper;
        self
    }

    /// Sets the expected `aud` claim on bearer access tokens (defaults to the issuer URL).
    #[must_use]
    pub fn with_access_token_audience(mut self, audience: impl Into<String>) -> Self {
        self.access_token_audience = Some(audience.into());
        self
    }

    /// Sets the required `token_use` claim on bearer access tokens (`None` accepts standard OIDC
    /// access tokens that omit `token_use`).
    #[must_use]
    pub fn with_required_token_use(mut self, value: Option<String>) -> Self {
        self.required_token_use = value;
        self
    }
}

/// Resolved request identity (used by HTTP routes and middleware).
#[derive(Debug, Clone)]
pub struct ResolvedAuth {
    /// Authenticated framework [`Context`].
    pub context: Context,
    /// Which credential authenticated this request.
    pub source: AuthSource,
    /// Field principal when `source == AuthSource::Field`.
    pub field: Option<FieldPrincipal>,
    /// Platform principal when `source` is `Session` or `Bearer`.
    pub principal: Option<Principal>,
}

/// Complete authentication service: OIDC browser sessions, bearer tokens, and optional DPoP field workers.
pub struct AuthService {
    cfg: AuthConfig,
    platform: Arc<PlatformJwks>,
    tokens: PlatformTokens,
    store: Arc<dyn SessionStore>,
    clock: Arc<dyn Clock>,
    csrf: CsrfGuard,
    field: Option<(Arc<FieldTokens>, Arc<dyn FieldPermissionResolver>)>,
    client_gate: RwLock<Option<Arc<dyn ClientGate>>>,
    issuer_audience_warned: AtomicBool,
    /// Whom `warn_unmapped_roles` named, a thousand at most.
    unmapped_warned: Mutex<HashSet<String>>,
    proxy_warned: AtomicBool,
}

impl AuthService {
    /// Constructs an [`AuthService`].
    #[must_use]
    pub fn new(
        cfg: AuthConfig,
        platform: Arc<PlatformJwks>,
        store: Arc<dyn SessionStore>,
        clock: Arc<dyn Clock>,
    ) -> Self {
        let base_url = Url::parse(&cfg.public_base_url).unwrap_or_else(|_| {
            #[expect(clippy::expect_used, reason = "constant fallback URL")]
            Url::parse("https://localhost").expect("valid URL")
        });
        let csrf = CsrfGuard::sessions_guard(&base_url);
        let mut tokens = PlatformTokens::from_jwks(Arc::clone(&platform), Arc::clone(&clock))
            .with_claims_mapper(Arc::clone(&cfg.claims_mapper))
            .with_required_token_use(cfg.required_token_use.clone());
        if let Some(aud) = &cfg.access_token_audience {
            tokens = tokens.with_audience(aud.clone());
        }
        Self {
            cfg,
            platform,
            tokens,
            store,
            clock,
            csrf,
            field: None,
            client_gate: RwLock::new(None),
            issuer_audience_warned: AtomicBool::new(false),
            unmapped_warned: Mutex::new(HashSet::new()),
            proxy_warned: AtomicBool::new(false),
        }
    }

    /// Installs or clears the client-lifecycle gate (`docs/contracts/tenant-lifecycle.md` §8).
    ///
    /// Called during application startup (for example by `seroni-client-lifecycle`) before serving
    /// requests; a second call replaces the first and `None` removes the gate. The gate is never
    /// invoked for `_platform`.
    pub fn gate_clients(&self, gate: Option<Arc<dyn ClientGate>>) {
        *self.client_gate.write().unwrap_or_else(|e| e.into_inner()) = gate;
    }

    /// Returns a [`ContextResolver`] backed by this [`AuthService`].
    #[must_use]
    pub fn context_resolver(self: &Arc<Self>) -> ContextResolver {
        let svc = Arc::clone(self);
        Arc::new(move |req: &mut Request| {
            let svc = Arc::clone(&svc);
            let head = req.head();
            Box::pin(async move { svc.resolve_context_from_request(&head).await })
        })
    }

    /// Returns a [`ResourceResolver`] backed by this [`AuthService`] for RFC 8707 protected
    /// resource routes (`RouteOptions::for_resource`).
    #[must_use]
    pub fn resource_resolver(self: &Arc<Self>) -> Arc<dyn ResourceResolver> {
        Arc::clone(self) as Arc<dyn ResourceResolver>
    }

    /// Installs both the standard [`ContextResolver`] and the RFC 8707 [`ResourceResolver`] on
    /// `router`.
    pub fn install_resolvers(self: &Arc<Self>, router: &mut Router) {
        router.context_resolver(self.context_resolver());
        router.resource_resolver(self.resource_resolver());
    }

    /// Enables field-worker DPoP authentication with `tokens` and `permissions`.
    #[must_use]
    pub fn with_field_workers(
        mut self,
        tokens: Arc<FieldTokens>,
        permissions: Arc<dyn FieldPermissionResolver>,
    ) -> Self {
        self.field = Some((tokens, permissions));
        self
    }

    /// Returns the bearer token verifier.
    #[must_use]
    pub const fn platform_tokens(&self) -> &PlatformTokens {
        &self.tokens
    }

    /// Returns the field-worker DPoP verifier if enabled.
    #[must_use]
    pub fn field_tokens(&self) -> Option<&Arc<FieldTokens>> {
        self.field.as_ref().map(|(t, _)| t)
    }

    /// Registers `/auth/login`, `/auth/callback`, `/auth/session`, `/auth/logout`, and OpenAPI
    /// security schemes on `router`.
    pub fn mount(self: &Arc<Self>, router: &mut Router) {
        for scheme in auth_security_schemes(self.field.is_some()) {
            router.security_scheme(scheme);
        }

        let auth_opts = RouteOptions {
            registrant: "auth".to_owned(),
            ..RouteOptions::default()
        };

        let svc = Arc::clone(self);
        router.route(
            Method::GET,
            "/auth/login",
            Arc::new(move |req| {
                let svc = Arc::clone(&svc);
                Box::pin(async move { Ok(svc.handle_login(&req).await) })
            }),
            auth_opts.clone(),
        );

        let svc = Arc::clone(self);
        router.route(
            Method::GET,
            "/auth/callback",
            Arc::new(move |req| {
                let svc = Arc::clone(&svc);
                Box::pin(async move { Ok(svc.handle_callback(&req).await) })
            }),
            auth_opts.clone(),
        );

        router.add_operation_spec(get_auth_session_spec());
        let svc = Arc::clone(self);
        router.route(
            Method::GET,
            "/auth/session",
            Arc::new(move |req| {
                let svc = Arc::clone(&svc);
                Box::pin(async move { Ok(svc.handle_session(&req).await) })
            }),
            auth_opts.clone(),
        );

        router.add_operation_spec(logout_spec());
        let svc = Arc::clone(self);
        router.route(
            Method::POST,
            "/auth/logout",
            Arc::new(move |req| {
                let svc = Arc::clone(&svc);
                Box::pin(async move { Ok(svc.handle_logout(&req).await) })
            }),
            auth_opts,
        );
    }

    fn session_cookie_name(&self) -> &'static str {
        if self.cfg.secure_cookies {
            SESSION_COOKIE_NAME
        } else {
            "fw_session"
        }
    }

    fn login_hint_cookie_name(&self) -> &'static str {
        if self.cfg.secure_cookies {
            "__Host-fw_login_hint"
        } else {
            "fw_login_hint"
        }
    }

    fn login_cookie_name(&self, state: &str) -> String {
        let prefix = state.get(..8).unwrap_or(state);
        if self.cfg.secure_cookies {
            format!("__Host-fw_login_{prefix}")
        } else {
            format!("fw_login_{prefix}")
        }
    }

    fn format_set_cookie(&self, name: &str, value: &str, max_age_secs: i64) -> String {
        let secure = if self.cfg.secure_cookies {
            "; Secure"
        } else {
            ""
        };
        format!("{name}={value}; Path=/; HttpOnly{secure}; SameSite=Lax; Max-Age={max_age_secs}")
    }

    fn format_clear_cookie(&self, name: &str) -> String {
        let secure = if self.cfg.secure_cookies {
            "; Secure"
        } else {
            ""
        };
        format!("{name}=; Path=/; HttpOnly{secure}; SameSite=Lax; Max-Age=0")
    }

    fn canonical_login_redirect(&self, req: &Request) -> Option<String> {
        let cb_url = Url::parse(&self.cfg.public_base_url).ok()?;
        let cb_host = cb_url.host_str()?.to_ascii_lowercase();
        let raw_host = req
            .headers
            .get("x-forwarded-host")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.split(',').next())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                req.headers
                    .get(header::HOST)
                    .and_then(|v| v.to_str().ok())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })?;
        let req_host = Url::parse(&format!("http://{raw_host}"))
            .ok()
            .and_then(|u| u.host_str().map(str::to_ascii_lowercase))
            .unwrap_or_else(|| raw_host.to_ascii_lowercase());
        if req_host.is_empty() || req_host == cb_host {
            return None;
        }
        let mut ser = form_urlencoded::Serializer::new(String::new());
        for key in ["returnTo", "prompt", "login_hint"] {
            if let Some(val) = query_param(req.query.as_deref(), key)
                && !val.is_empty()
            {
                ser.append_pair(key, &val);
            }
        }
        let query = ser.finish();
        let base = format!("{}/auth/login", self.cfg.public_base_url);
        if query.is_empty() {
            Some(base)
        } else {
            Some(format!("{base}?{query}"))
        }
    }

    fn choose_landing(&self, requested: &str) -> String {
        if let Some(chosen) = (self.cfg.return_to_policy)(requested)
            && is_same_origin_path(&chosen)
        {
            return chosen;
        }
        self.cfg.default_landing.clone()
    }

    async fn check_login_rate_limit(&self, req: &Request) -> Option<Response<Body>> {
        let limit = self.cfg.login_rate_limit.as_ref()?;
        if limit.by_peer
            && req.headers.contains_key("x-forwarded-for")
            && !self.proxy_warned.swap(true, Ordering::Relaxed)
        {
            tracing::warn!(
                "sign-in is rate limited by the connection's address, and this service is behind a proxy: every user shares one limit; set AuthConfig::login_rate_limit to LoginRateLimit::behind_proxies"
            );
        }
        let limiter = &limit.limiter;
        let key = resolve_key(&limit.keys, req);
        let retry_after = match limiter.acquire_with(&key, 1, limiter.policy()).await {
            Ok(Decision::Allowed { .. }) => return None,
            Ok(Decision::Limited { retry_after, .. }) => ceil_seconds(retry_after),
            Err(error) => {
                tracing::warn!(%error, "the sign-in rate limit could not be checked; the request goes on");
                return None;
            }
        };
        let limited = HttpError::rate_limited(retry_after).into_response();
        if !is_navigation(&req.method, &req.headers) {
            return Some(limited);
        }
        let mut resp = (self.cfg.failure_handler)(&LoginFailure {
            status: 429,
            code: "RATE_LIMITED".to_owned(),
            message: "too many sign-in attempts; wait a minute and try again".to_owned(),
            details: BTreeMap::new(),
        });
        if let Some(value) = limited.headers().get(header::RETRY_AFTER) {
            resp.headers_mut()
                .insert(header::RETRY_AFTER, value.clone());
        }
        Some(resp)
    }

    /// Handles `GET /auth/login`.
    pub async fn handle_login(&self, req: &Request) -> Response<Body> {
        if let Some(limited) = self.check_login_rate_limit(req).await {
            return limited;
        }
        // If the browser hit /auth/login on a secondary host whose cookies will
        // not be sent to the canonical callback host, bounce to /auth/login on
        // the callback host BEFORE creating state or setting a binding cookie.
        if let Some(target) = self.canonical_login_redirect(req) {
            let mut resp = Response::new(Body::empty());
            *resp.status_mut() = StatusCode::FOUND;
            if let Ok(val) = HeaderValue::from_str(&target) {
                resp.headers_mut().insert(header::LOCATION, val);
            }
            resp.headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            return resp;
        }
        let requested = query_param(req.query.as_deref(), "returnTo").unwrap_or_default();
        let prompt = query_param(req.query.as_deref(), "prompt")
            .as_deref()
            .and_then(sanitize_prompt);
        let explicit_hint = query_param(req.query.as_deref(), "login_hint")
            .as_deref()
            .and_then(sanitize_login_hint);
        let login_hint = explicit_hint.or_else(|| {
            if prompt == Some("select_account") {
                None
            } else {
                read_cookie(&req.headers, self.login_hint_cookie_name())
                    .as_deref()
                    .and_then(decode_login_hint)
            }
        });
        let state = random_token(32);
        let nonce = random_token(32);
        let code_verifier = random_token(32);
        let code_challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(code_verifier.as_bytes()));
        let return_to = self.choose_landing(&requested);

        let discovery = match self.platform.discovery().await {
            Ok(doc) => doc,
            Err(PlatformError::Unavailable(_) | PlatformError::InvalidIssuer(_)) => {
                let failure = LoginFailure {
                    status: 502,
                    code: "PLATFORM_UNAVAILABLE".to_owned(),
                    message: "the sign-in service cannot be reached; try again".to_owned(),
                    details: BTreeMap::new(),
                };
                return if is_navigation(&req.method, &req.headers) {
                    (self.cfg.failure_handler)(&failure)
                } else {
                    json_failures()(&failure)
                };
            }
        };

        let now = self.clock.now();
        let record = Login::new(state.clone(), nonce.clone(), code_verifier, return_to, now);
        let Ok(bytes) = record.encode() else {
            return HttpError::internal().into_response();
        };
        let exp = now + SignedDuration::from_secs(LOGIN_LIFETIME_SECS);
        let handle = match self.store.create(RecordKind::Login, bytes, exp).await {
            Ok(h) => h,
            Err(e) => return store_failed(&e).into_response(),
        };

        let callback_uri = format!("{}/auth/callback", self.cfg.public_base_url);
        let mut ser = form_urlencoded::Serializer::new(String::new());
        ser.append_pair("response_type", "code")
            .append_pair("client_id", &self.cfg.client_id)
            .append_pair("redirect_uri", &callback_uri)
            .append_pair("scope", "openid profile email")
            .append_pair("state", &state)
            .append_pair("nonce", &nonce)
            .append_pair("code_challenge", &code_challenge)
            .append_pair("code_challenge_method", "S256");
        if let Some(hint) = login_hint.as_deref() {
            ser.append_pair("login_hint", hint);
        }
        if let Some(p) = prompt {
            ser.append_pair("prompt", p);
        }
        let query: String = ser.finish();
        let sep = if discovery.authorization_endpoint.contains('?') {
            '&'
        } else {
            '?'
        };
        let location = format!("{}{sep}{query}", discovery.authorization_endpoint);

        let mut resp = Response::new(Body::empty());
        *resp.status_mut() = StatusCode::FOUND;
        if let Ok(val) = HeaderValue::from_str(&location) {
            resp.headers_mut().insert(header::LOCATION, val);
        }
        resp.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        let cookie = self.format_set_cookie(
            &self.login_cookie_name(&state),
            &handle,
            LOGIN_LIFETIME_SECS,
        );
        if let Ok(val) = HeaderValue::from_str(&cookie) {
            resp.headers_mut().append(header::SET_COOKIE, val);
        }
        resp
    }

    /// Handles `GET /auth/callback`.
    pub async fn handle_callback(&self, req: &Request) -> Response<Body> {
        if let Some(limited) = self.check_login_rate_limit(req).await {
            return limited;
        }
        let state = query_param(req.query.as_deref(), "state").unwrap_or_default();
        if !state_regex().is_match(&state) {
            return self.fail_callback(
                None,
                400,
                "INVALID_CALLBACK",
                "the sign-in answer is incomplete",
                BTreeMap::new(),
            );
        }
        let binding = self.login_cookie_name(&state);
        let Some(handle) = read_cookie(&req.headers, &binding) else {
            return self.fail_callback(
                Some(&binding),
                400,
                "LOGIN_NOT_STARTED_HERE",
                "This sign-in was not started in this browser. Start the sign-in again.",
                BTreeMap::new(),
            );
        };
        let raw = match self.store.take(RecordKind::Login, &handle).await {
            Ok(Some(b)) => b,
            Ok(None) => {
                return self.fail_callback(
                    Some(&binding),
                    400,
                    "INVALID_STATE",
                    "this sign-in has expired or was already used; start again",
                    BTreeMap::new(),
                );
            }
            Err(e) => {
                let mut resp = store_failed(&e).into_response();
                self.append_clear(&mut resp, &binding);
                return resp;
            }
        };
        let Some(login) = Login::decode(&raw) else {
            return self.fail_callback(
                Some(&binding),
                400,
                "INVALID_STATE",
                "this sign-in has expired or was already used; start again",
                BTreeMap::new(),
            );
        };
        if !constant_time_eq(&login.state, &state) {
            return self.fail_callback(
                Some(&binding),
                400,
                "INVALID_STATE",
                "this sign-in has expired or was already used; start again",
                BTreeMap::new(),
            );
        }
        if let Some(platform_err) = query_param(req.query.as_deref(), "error") {
            let code = if error_code_regex().is_match(&platform_err) {
                platform_err
            } else {
                "invalid".to_owned()
            };
            let mut details = BTreeMap::new();
            details.insert("error".to_owned(), code);
            return self.fail_callback(
                Some(&binding),
                400,
                "LOGIN_REFUSED",
                "the sign-in was not completed",
                details,
            );
        }
        let code = query_param(req.query.as_deref(), "code").unwrap_or_default();
        if code.is_empty() || code.len() > 512 {
            return self.fail_callback(
                Some(&binding),
                400,
                "INVALID_CALLBACK",
                "the sign-in answer is incomplete",
                BTreeMap::new(),
            );
        }

        let discovery = match self.platform.discovery().await {
            Ok(d) => d,
            Err(_) => {
                return self.fail_callback(
                    Some(&binding),
                    502,
                    "PLATFORM_UNAVAILABLE",
                    "the sign-in service cannot be reached; try again",
                    BTreeMap::new(),
                );
            }
        };

        let callback_uri = format!("{}/auth/callback", self.cfg.public_base_url);
        let mut form = vec![
            ("grant_type", "authorization_code"),
            ("code", code.as_str()),
            ("redirect_uri", callback_uri.as_str()),
            ("client_id", self.cfg.client_id.as_str()),
            ("code_verifier", login.code_verifier.as_str()),
        ];
        if let Some(secret) = &self.cfg.client_secret {
            form.push(("client_secret", secret.as_str()));
        }
        let token_resp = match self
            .platform
            .http()
            .post(&discovery.token_endpoint)
            .form(&form)
            .send()
            .await
        {
            Ok(r) => r,
            Err(_) => {
                return self.fail_callback(
                    Some(&binding),
                    502,
                    "PLATFORM_UNAVAILABLE",
                    "the sign-in service cannot be reached; try again",
                    BTreeMap::new(),
                );
            }
        };
        let status = token_resp.status();
        let body: serde_json::Value = match token_resp.json().await {
            Ok(v) => v,
            Err(_) => {
                return self.fail_callback(
                    Some(&binding),
                    502,
                    "PLATFORM_UNAVAILABLE",
                    "the sign-in service cannot be reached; try again",
                    BTreeMap::new(),
                );
            }
        };
        if !status.is_success() {
            let err_code = body
                .get("error")
                .and_then(serde_json::Value::as_str)
                .filter(|s| error_code_regex().is_match(s))
                .unwrap_or("token_error")
                .to_owned();
            let mut details = BTreeMap::new();
            details.insert("error".to_owned(), err_code);
            return self.fail_callback(
                Some(&binding),
                400,
                "LOGIN_FAILED",
                "the sign-in could not be completed",
                details,
            );
        }
        let Some(id_token) = body.get("id_token").and_then(serde_json::Value::as_str) else {
            let mut details = BTreeMap::new();
            details.insert("reason".to_owned(), "malformed".to_owned());
            return self.fail_callback(
                Some(&binding),
                400,
                "INVALID_ID_TOKEN",
                "the sign-in answer could not be trusted",
                details,
            );
        };

        let checked = match verify_jwt(id_token, &self.platform).await {
            Ok(c) => c,
            Err(_) => {
                return self.fail_callback(
                    Some(&binding),
                    502,
                    "PLATFORM_UNAVAILABLE",
                    "the sign-in service cannot be reached; try again",
                    BTreeMap::new(),
                );
            }
        };
        let claims = match checked {
            CheckedJwt::Valid { claims, .. } => claims,
            CheckedJwt::Invalid(reason) => {
                let mut details = BTreeMap::new();
                details.insert("reason".to_owned(), reason.to_owned());
                return self.fail_callback(
                    Some(&binding),
                    400,
                    "INVALID_ID_TOKEN",
                    "the sign-in answer could not be trusted",
                    details,
                );
            }
        };
        if let Some(reason) = check_id_token(
            &claims,
            self.platform.issuer(),
            &self.cfg.client_id,
            &login.nonce,
            self.clock.now(),
        ) {
            let mut details = BTreeMap::new();
            details.insert("reason".to_owned(), reason.to_owned());
            return self.fail_callback(
                Some(&binding),
                400,
                "INVALID_ID_TOKEN",
                "the sign-in answer could not be trusted",
                details,
            );
        }
        let Some(principal) = (self.cfg.claims_mapper)(&claims, false) else {
            let mut details = BTreeMap::new();
            details.insert("reason".to_owned(), "sub".to_owned());
            return self.fail_callback(
                Some(&binding),
                400,
                "INVALID_ID_TOKEN",
                "the sign-in answer could not be trusted",
                details,
            );
        };
        let now = self.clock.now();
        let auth_time = claims
            .get("auth_time")
            .and_then(serde_json::Value::as_f64)
            .map_or(now, seconds_to_datetime);

        if let Some(prev) = read_cookie(&req.headers, self.session_cookie_name())
            && let Err(e) = self.store.delete(RecordKind::Session, &prev).await
        {
            let mut resp = store_failed(&e).into_response();
            self.append_clear(&mut resp, &binding);
            return resp;
        }
        let abs = SignedDuration::try_from(self.cfg.absolute_lifetime)
            .unwrap_or_else(|_| SignedDuration::from_secs(DEFAULT_ABSOLUTE_SECS));
        let session = Session {
            principal,
            auth_time,
            created_at: now,
            last_seen_at: now,
            absolute_expires_at: now + abs,
        };
        let Ok(sess_bytes) = session.encode() else {
            let mut resp = HttpError::internal().into_response();
            self.append_clear(&mut resp, &binding);
            return resp;
        };
        let sess_handle = match self
            .store
            .create(RecordKind::Session, sess_bytes, self.idle_end(&session))
            .await
        {
            Ok(h) => h,
            Err(e) => {
                let mut resp = store_failed(&e).into_response();
                self.append_clear(&mut resp, &binding);
                return resp;
            }
        };

        let mut resp = Response::new(Body::empty());
        *resp.status_mut() = StatusCode::FOUND;
        if let Ok(val) = HeaderValue::from_str(&login.return_to) {
            resp.headers_mut().insert(header::LOCATION, val);
        }
        resp.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        let hint_email = sanitize_login_hint(&session.principal.email);
        let sess_cookie =
            self.format_set_cookie(self.session_cookie_name(), &sess_handle, abs.as_secs());
        if let Ok(val) = HeaderValue::from_str(&sess_cookie) {
            resp.headers_mut().append(header::SET_COOKIE, val);
        }
        self.append_clear(&mut resp, &binding);
        if let Some(hint) = hint_email {
            let hint_cookie = self.format_set_cookie(
                self.login_hint_cookie_name(),
                &encode_login_hint(&hint),
                LOGIN_HINT_LIFETIME_SECS,
            );
            if let Ok(val) = HeaderValue::from_str(&hint_cookie) {
                resp.headers_mut().append(header::SET_COOKIE, val);
            }
        }
        resp
    }

    fn fail_callback(
        &self,
        binding: Option<&str>,
        status: u16,
        code: &str,
        message: &str,
        details: BTreeMap<String, String>,
    ) -> Response<Body> {
        let failure = LoginFailure {
            status,
            code: code.to_owned(),
            message: message.to_owned(),
            details,
        };
        let mut resp = (self.cfg.failure_handler)(&failure);
        resp.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        if let Some(name) = binding {
            self.append_clear(&mut resp, name);
        }
        resp
    }

    fn append_clear(&self, resp: &mut Response<Body>, cookie_name: &str) {
        let cleared = self.format_clear_cookie(cookie_name);
        if let Ok(val) = HeaderValue::from_str(&cleared) {
            resp.headers_mut().append(header::SET_COOKIE, val);
        }
    }

    /// Reads the current browser session from request cookies, if valid and unexpired. The read
    /// counts as activity with every store but [`CookieSessionStore`](crate::CookieSessionStore),
    /// whose cookie only an answer can renew; the routes' own authentication does.
    ///
    /// # Errors
    ///
    /// Returns [`HttpError`] (`500`) when the session store fails: that is not "no session".
    pub async fn current_session(
        &self,
        headers: &HeaderMap,
    ) -> Result<Option<AuthenticatedSession>, HttpError> {
        let read = self.read_session(headers).await;
        Ok(read
            .map_err(|e| store_failed(&e))?
            .map(|(session, _)| session))
    }

    /// The session of a request; a cookie its activity renewed goes with the answer.
    async fn session_of(&self, req: &Request) -> Result<Option<AuthenticatedSession>, HttpError> {
        let read = self.read_session(&req.headers).await;
        let Some((session, renewed)) = read.map_err(|e| store_failed(&e))? else {
            return Ok(None);
        };
        if let Some(cookie) = renewed.and_then(|c| HeaderValue::from_str(&c).ok()) {
            req.append_response_header(header::SET_COOKIE, cookie);
        }
        Ok(Some(session))
    }

    /// Reads the session and writes its activity back when due. Also returns the session's new
    /// cookie, when the store keeps the session in it.
    async fn read_session(
        &self,
        headers: &HeaderMap,
    ) -> Result<Option<(AuthenticatedSession, Option<String>)>, StoreError> {
        let Some(handle) = read_cookie(headers, self.session_cookie_name()) else {
            return Ok(None);
        };
        let Some(raw) = self.store.read(RecordKind::Session, &handle).await? else {
            return Ok(None);
        };
        let now = self.clock.now();
        let live = Session::decode(&raw).filter(|s| now < self.idle_end(s));
        let Some(mut rec) = live else {
            self.store.delete(RecordKind::Session, &handle).await?;
            return Ok(None);
        };
        let Some(client) = self.resolve_client(&rec.principal, headers) else {
            return Ok(None);
        };
        let renewed = self.touch(&handle, &mut rec, now).await?;
        let mut permissions = (self.cfg.permission_mapper)(&rec.principal);
        permissions.sort();
        permissions.dedup();
        let session = AuthenticatedSession {
            idle_expires_at: self.idle_end(&rec),
            principal: rec.principal,
            client,
            permissions,
            auth_time: rec.auth_time,
            expires_at: rec.absolute_expires_at,
        };
        Ok(Some((session, renewed)))
    }

    fn idle_lifetime(&self) -> SignedDuration {
        SignedDuration::try_from(self.cfg.idle_lifetime)
            .unwrap_or_else(|_| SignedDuration::from_secs(DEFAULT_IDLE_SECS))
    }

    /// When the session ends unless there is more activity.
    fn idle_end(&self, session: &Session) -> Timestamp {
        let absolute = session.absolute_expires_at;
        session
            .last_seen_at
            .checked_add(self.idle_lifetime())
            .map_or(absolute, |end| end.min(absolute))
    }

    /// Writes the session's activity back, when that is due: not on every request of a busy
    /// session, but at most once a minute, or twice in a shorter idle lifetime.
    async fn touch(
        &self,
        handle: &str,
        rec: &mut Session,
        now: Timestamp,
    ) -> Result<Option<String>, StoreError> {
        let every = (self.idle_lifetime() / 2).min(SignedDuration::from_mins(1));
        if now.duration_since(rec.last_seen_at) < every {
            return Ok(None);
        }
        rec.last_seen_at = now;
        let data = rec
            .encode()
            .map_err(|e| StoreError::Invalid(e.to_string()))?;
        let new = self
            .store
            .update(RecordKind::Session, handle, data, self.idle_end(rec))
            .await?;
        Ok((new != handle).then(|| {
            self.format_set_cookie(
                self.session_cookie_name(),
                &new,
                rec.absolute_expires_at.duration_since(now).as_secs(),
            )
        }))
    }

    fn resolve_client(&self, principal: &Principal, headers: &HeaderMap) -> Option<ClientId> {
        if let Some(requested) = headers.get("x-client-id").and_then(|v| v.to_str().ok())
            && principal.may_act_for(requested)
            && let Ok(cid) = ClientId::try_from(requested)
        {
            return Some(cid);
        }
        if let Some(home) = principal.home_client_identifier()
            && let Ok(cid) = ClientId::try_from(home)
        {
            return Some(cid);
        }
        if principal.clients.len() == 1 {
            let entry = principal.clients[0].as_str();
            let candidate = entry.split_once(':').map_or(entry, |(_, after)| after);
            if !candidate.is_empty()
                && candidate != "*"
                && let Ok(cid) = ClientId::try_from(candidate)
            {
                return Some(cid);
            }
        }
        if let Some(def) = &self.cfg.default_client {
            return Some(def.clone());
        }
        if principal.is_operator() {
            return Some(ClientId::platform());
        }
        None
    }

    async fn check_client_gate(&self, cx: &Context, open_to_held: bool) -> Result<(), HttpError> {
        if cx.client().is_platform() {
            return Ok(());
        }
        let gate = self
            .client_gate
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(g) = gate {
            g.check(cx, open_to_held).await?;
        }
        Ok(())
    }

    /// Handles `GET /auth/session` (`getAuthSession`).
    pub async fn handle_session(&self, req: &Request) -> Response<Body> {
        let session = match self.session_of(req).await {
            Ok(session) => session,
            Err(e) => return e.into_response(),
        };
        let payload = match session {
            None => AuthSession::Anonymous(AuthSessionAnonymous {
                authenticated: false,
                login_url: "/auth/login".to_owned(),
            }),
            Some(sess) => {
                let p = sess.principal;
                AuthSession::Authenticated(Box::new(AuthSessionAuthenticated {
                    authenticated: true,
                    principal: AuthPrincipal {
                        id: p.id,
                        kind: match p.kind {
                            PrincipalKind::Service => AuthPrincipalKind::Service,
                            PrincipalKind::User => AuthPrincipalKind::User,
                            _ => AuthPrincipalKind::User,
                        },
                        name: (!p.name.is_empty()).then_some(p.name),
                        email: (!p.email.is_empty()).then_some(p.email),
                    },
                    tier: AuthTier::parse(&p.tier),
                    client: sess.client.as_str().to_owned(),
                    clients: p.clients,
                    applications: p.applications,
                    roles: p.roles,
                    permissions: sess.permissions,
                    auth_time: sess.auth_time,
                    expires_at: sess.expires_at,
                    idle_expires_at: sess.idle_expires_at,
                    csrf: AuthCsrf::default(),
                }))
            }
        };
        let bytes = serde_json::to_vec(&payload).unwrap_or_default();
        let mut resp = Response::new(Body::from(bytes));
        resp.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
        resp.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        resp
    }

    /// Handles `POST /auth/logout` (`logout`).
    pub async fn handle_logout(&self, req: &Request) -> Response<Body> {
        let mut clear_session = false;
        if let Some(handle) = read_cookie(&req.headers, self.session_cookie_name()) {
            if let Err(err) = self.csrf.check(
                &req.method,
                &req.raw_path,
                &req.headers,
                req.body.len(),
                false,
            ) {
                return err.into_response();
            }
            if let Err(e) = self.store.delete(RecordKind::Session, &handle).await {
                // the session still works: the person is not signed out
                return store_failed(&e).into_response();
            }
            clear_session = true;
        }
        let end_session_url = match self.platform.discovery().await {
            Ok(doc) => doc.end_session_endpoint.map(|ep| {
                if let Some(post) = &self.cfg.post_logout_url {
                    let enc = utf8_percent_encode(post, NON_ALPHANUMERIC).to_string();
                    let sep = if ep.contains('?') { '&' } else { '?' };
                    format!("{ep}{sep}post_logout_redirect_uri={enc}")
                } else {
                    ep
                }
            }),
            Err(_) => None,
        };
        let out = AuthLogout {
            logged_out: true,
            end_session_url,
        };
        let bytes = serde_json::to_vec(&out).unwrap_or_default();
        let mut resp = Response::new(Body::from(bytes));
        resp.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
        resp.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        if clear_session {
            self.append_clear(&mut resp, self.session_cookie_name());
            self.append_clear(&mut resp, self.login_hint_cookie_name());
        }
        resp
    }

    /// Resolves authentication for an API/page request (DPoP -> Bearer -> Session), enforcing
    /// any installed [`ClientGate`] for non-platform clients.
    ///
    /// # Errors
    ///
    /// Returns an HTTP response (401, 403 `PIN_CHANGE_REQUIRED` / `CLIENT_SUSPENDED` /
    /// `CLIENT_CLOSED`, 503, or 302 login redirect for browser navigations) when credentials are
    /// missing, invalid, gated, or require a fresh DPoP nonce.
    pub async fn authenticate(&self, req: &Request) -> Result<ResolvedAuth, Box<Response<Body>>> {
        match self.resolve(req).await {
            Ok(Some(resolved)) => Ok(resolved),
            Ok(None) => {
                if is_navigation(&req.method, &req.headers) {
                    let target = match &req.query {
                        Some(q) if !q.is_empty() => format!("{}?{q}", req.raw_path),
                        _ => req.raw_path.clone(),
                    };
                    let encoded = utf8_percent_encode(&target, NON_ALPHANUMERIC).to_string();
                    let loc = format!("/auth/login?returnTo={encoded}");
                    let mut resp = Response::new(Body::empty());
                    *resp.status_mut() = StatusCode::FOUND;
                    if let Ok(val) = HeaderValue::from_str(&loc) {
                        resp.headers_mut().insert(header::LOCATION, val);
                    }
                    resp.headers_mut()
                        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                    return Err(Box::new(resp));
                }
                Err(Box::new(
                    HttpError::unauthenticated("authentication required").into_response(),
                ))
            }
            Err(e) => Err(Box::new(e.into_response())),
        }
    }

    /// Who a request is from, with the client gate checked; `None` when it carries no credentials.
    async fn resolve(&self, req: &Request) -> Result<Option<ResolvedAuth>, HttpError> {
        let resolved = if let Some(auth_hdr) = req
            .headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
        {
            if let Some(token) = strip_scheme(auth_hdr, "DPoP") {
                self.resolve_field(req, token).await?
            } else if let Some(token) = strip_scheme(auth_hdr, "Bearer") {
                self.resolve_bearer(&req.headers, token).await?
            } else {
                return Err(HttpError::unauthenticated(
                    "unsupported authorization scheme",
                ));
            }
        } else if let Some(sess) = self.session_of(req).await? {
            let ctx = build_principal_context(sess.client, &sess.principal, &sess.permissions);
            ResolvedAuth {
                context: ctx,
                source: AuthSource::Session,
                field: None,
                principal: Some(sess.principal),
            }
        } else {
            return Ok(None);
        };
        self.check_client_gate(&resolved.context, req.open_to_held_clients)
            .await?;
        Ok(Some(resolved))
    }

    /// Resolves a framework [`Context`] for standard routes (used by [`AuthService::context_resolver`]).
    ///
    /// # Errors
    ///
    /// Returns [`HttpError`] (`401`, `403`, or `503`) on missing/invalid credentials or a
    /// [`ClientGate`] refusal.
    pub async fn resolve_context_from_request(&self, req: &Request) -> Result<Context, HttpError> {
        match self.resolve(req).await? {
            Some(resolved) => Ok(resolved.context),
            None => Err(HttpError::unauthenticated("authentication required")),
        }
    }

    /// Resolves a framework [`Context`] for a protected-resource route (`RouteOptions::for_resource`,
    /// RFC 8707, `docs/contracts/mcp.md` §4.4).
    ///
    /// Accepts ONLY a platform bearer token issued for `audience.resource` (or the platform issuer
    /// when `audience.accept_issuer_audience` is `true`, logged at WARN once per process). Session
    /// cookies, DPoP tokens, and other schemes are rejected with `401 UNAUTHENTICATED`.
    ///
    /// # Errors
    ///
    /// Returns [`HttpError`] (`401`, `403`, or `503`).
    pub async fn resolve_resource_auth(
        &self,
        req: &mut Request,
        audience: &ResourceAudience,
    ) -> Result<Context, HttpError> {
        let Some(token) = req
            .headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|h| strip_scheme(h, "Bearer"))
        else {
            return Err(HttpError::unauthenticated("authentication required"));
        };

        match self
            .tokens
            .verify_resource(token, &audience.resource, audience.accept_issuer_audience)
            .await
        {
            TokenResult::Valid(at) => {
                if at.resource.is_none()
                    && self
                        .issuer_audience_warned
                        .compare_exchange(false, true, Ordering::Relaxed, Ordering::Relaxed)
                        .is_ok()
                {
                    tracing::warn!(
                        resource = %audience.resource,
                        "a token issued for the platform, not for this resource, was accepted because accept_issuer_audience is true; agents should request a token with RFC 8707 resource indicator (MCP contract section 4.4)"
                    );
                }
                let Some(client) = self.resolve_client(&at.principal, &req.headers) else {
                    return Err(HttpError::forbidden("FORBIDDEN", "no accessible client"));
                };
                let perms = (self.cfg.permission_mapper)(&at.principal);
                self.warn_unmapped_roles(&at.principal, &perms);
                let ctx = build_principal_context(client, &at.principal, &perms);
                self.check_client_gate(&ctx, req.open_to_held_clients)
                    .await?;
                req.insert_ext(ResolvedAuth {
                    context: ctx.clone(),
                    source: AuthSource::Bearer,
                    field: None,
                    principal: Some(at.principal),
                });
                Ok(ctx)
            }
            TokenResult::Invalid(_) => Err(HttpError::unauthenticated("invalid bearer token")),
            TokenResult::Unavailable(_) => Err(HttpError::unavailable(
                "authentication service unavailable",
                5,
            )),
        }
    }

    /// Explains the 403s to come, once for each principal: the platform leaves the permissions out
    /// of a token that was requested without scopes, and only its roles remain.
    fn warn_unmapped_roles(&self, p: &Principal, permissions: &[String]) {
        if !permissions.is_empty() || !p.scopes.is_empty() || p.roles.is_empty() {
            return;
        }
        {
            let mut warned = self
                .unmapped_warned
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if warned.len() >= 1000 || !warned.insert(p.id.clone()) {
                return;
            }
        }
        tracing::warn!(
            token_principal = %p.id,
            token_roles = ?p.roles,
            "a bearer token has roles but gives no permissions here: the caller must ask for its permissions as scopes when it requests the token, or the application must map its roles"
        );
    }

    async fn resolve_bearer(
        &self,
        headers: &HeaderMap,
        token: &str,
    ) -> Result<ResolvedAuth, HttpError> {
        match self.tokens.verify(token).await {
            TokenResult::Valid(at) => {
                let Some(client) = self.resolve_client(&at.principal, headers) else {
                    return Err(HttpError::forbidden("FORBIDDEN", "no accessible client"));
                };
                let perms = (self.cfg.permission_mapper)(&at.principal);
                self.warn_unmapped_roles(&at.principal, &perms);
                let ctx = build_principal_context(client, &at.principal, &perms);
                Ok(ResolvedAuth {
                    context: ctx,
                    source: AuthSource::Bearer,
                    field: None,
                    principal: Some(at.principal),
                })
            }
            TokenResult::Invalid(_) => Err(HttpError::unauthenticated("invalid bearer token")),
            TokenResult::Unavailable(_) => Err(HttpError::unavailable(
                "authentication service unavailable",
                5,
            )),
        }
    }

    /// Verifies a field worker's token and proof. Every refusal carries a fresh nonce, so the
    /// device's next attempt need not be refused for want of one.
    async fn resolve_field(&self, req: &Request, token: &str) -> Result<ResolvedAuth, HttpError> {
        let Some((tokens, permissions)) = &self.field else {
            return Err(HttpError::unauthenticated(
                "DPoP authentication is not enabled",
            ));
        };
        self.verify_field(tokens, permissions.as_ref(), req, token)
            .await
            .map_err(|e| e.with_header("dpop-nonce", tokens.nonce()))
    }

    async fn verify_field(
        &self,
        tokens: &FieldTokens,
        permissions: &dyn FieldPermissionResolver,
        req: &Request,
        token: &str,
    ) -> Result<ResolvedAuth, HttpError> {
        let proof = req
            .headers
            .get("dpop")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        match tokens
            .verify(token, proof, req.method.as_str(), &req.raw_path)
            .await
        {
            FieldResult::Valid(fp) => {
                let perms = permissions
                    .resolve(&fp)
                    .await
                    .map_err(|_| HttpError::unavailable("permissions unavailable", 5))?;
                let client = ClientId::try_from(fp.client_identifier.as_str())
                    .map_err(|_| HttpError::unauthenticated("invalid client identifier"))?;
                let mut ctx = Context::new(client);
                if let Ok(pid) = PrincipalId::try_from(fp.worker_id.as_str()) {
                    ctx = ctx.with_principal_of_kind(pid, PrincipalKind::FieldWorker);
                }
                Ok(ResolvedAuth {
                    context: ctx.with_permissions(parse_permissions(&perms)),
                    source: AuthSource::Field,
                    field: Some(*fp),
                    principal: None,
                })
            }
            FieldResult::Invalid("pcr") => Err(HttpError::forbidden(
                "PIN_CHANGE_REQUIRED",
                "worker must change PIN",
            )),
            FieldResult::Invalid(_) => Err(HttpError::unauthenticated("invalid DPoP credential")),
            FieldResult::NonceRequired => {
                Err(
                    HttpError::new(401, "USE_DPOP_NONCE", "fresh DPoP nonce required")
                        .with_header("WWW-Authenticate", r#"DPoP error="use_dpop_nonce""#),
                )
            }
            FieldResult::Unavailable(_) => Err(HttpError::unavailable(
                "authentication service unavailable",
                5,
            )),
        }
    }
}

impl ResourceResolver for AuthService {
    fn resolve_resource<'a>(
        &'a self,
        req: &'a mut Request,
        audience: &'a ResourceAudience,
    ) -> BoxFuture<'a, Result<Context, HttpError>> {
        Box::pin(async move { self.resolve_resource_auth(req, audience).await })
    }
}

fn build_principal_context(client: ClientId, principal: &Principal, perms: &[String]) -> Context {
    let mut ctx = Context::new(client);
    if let Ok(pid) = PrincipalId::try_from(principal.id.as_str()) {
        ctx = ctx.with_principal_of_kind(pid, principal.kind);
    }
    if !principal.tier.trim().is_empty() {
        ctx = ctx.with_tier(principal.tier.clone());
    }
    if !principal.name.trim().is_empty() {
        ctx = ctx.with_subject_name(principal.name.clone());
    }
    ctx.with_permissions(parse_permissions(perms))
}

fn parse_permissions(raw: &[String]) -> Vec<Permission> {
    raw.iter()
        .filter_map(|p| Permission::try_from(p.as_str()).ok())
        .collect()
}

fn strip_scheme<'a>(header: &'a str, scheme: &str) -> Option<&'a str> {
    let (prefix, rest) = header.split_once(' ')?;
    if prefix.eq_ignore_ascii_case(scheme) {
        Some(rest.trim())
    } else {
        None
    }
}

/// A failed store is a `500`, never "no session": the person must not be sent to sign in again.
fn store_failed(error: &StoreError) -> HttpError {
    tracing::error!(%error, "the session store failed");
    HttpError::internal()
}

fn read_cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    for val in headers.get_all(header::COOKIE) {
        let Ok(s) = val.to_str() else { continue };
        for pair in s.split(';') {
            let pair = pair.trim();
            if let Some((k, v)) = pair.split_once('=')
                && k.trim() == name
                && !v.trim().is_empty()
            {
                return Some(v.trim().to_owned());
            }
        }
    }
    None
}

fn query_param(query: Option<&str>, name: &str) -> Option<String> {
    let q = query?;
    for (k, v) in form_urlencoded::parse(q.as_bytes()) {
        if k == name {
            return Some(v.into_owned());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use std::process::Command;
    use std::sync::Mutex;

    use ring::rand::SystemRandom;
    use ring::rsa::KeyPair as RsaKeyPair;
    use ring::signature::RSA_PKCS1_SHA256;
    use serde_json::{Map, Value, json};
    use seroni_core::{FixedClock, ManualClock};
    use seroni_http::{DispatcherConfig, TestClient, client_gate_fn, json_response};

    use super::*;
    use crate::cookie_keys::CookieKeys;
    use crate::store::{CookieSessionStore, MemorySessionStore};

    const ISSUER: &str = "https://platform.example.test";
    const RESOURCE: &str = "https://app.example.test/mcp";

    fn read_der_tlv(buf: &[u8], expected_tag: u8) -> (&[u8], &[u8]) {
        assert_eq!(buf[0], expected_tag, "unexpected DER tag");
        let (len, hdr) = if buf[1] & 0x80 == 0 {
            (usize::from(buf[1]), 2)
        } else {
            let nbytes = usize::from(buf[1] & 0x7f);
            let mut len = 0usize;
            for &b in &buf[2..2 + nbytes] {
                len = (len << 8) | usize::from(b);
            }
            (len, 2 + nbytes)
        };
        (&buf[hdr..hdr + len], &buf[hdr + len..])
    }

    fn parse_pkcs1_rsa_pub_der(der: &[u8]) -> (&[u8], &[u8]) {
        let (seq, _) = read_der_tlv(der, 0x30);
        let (n_raw, rest) = read_der_tlv(seq, 0x02);
        let (e_raw, _) = read_der_tlv(rest, 0x02);
        let n = n_raw.strip_prefix(&[0]).unwrap_or(n_raw);
        let e = e_raw.strip_prefix(&[0]).unwrap_or(e_raw);
        (n, e)
    }

    struct TestProvider {
        key: RsaKeyPair,
        rng: SystemRandom,
        now: Timestamp,
    }

    impl TestProvider {
        fn new(now: Timestamp) -> Self {
            let output = Command::new("openssl")
                .args([
                    "genpkey",
                    "-algorithm",
                    "RSA",
                    "-pkeyopt",
                    "rsa_keygen_bits:2048",
                    "-outform",
                    "DER",
                ])
                .output()
                .expect("openssl genpkey");
            assert!(output.status.success(), "openssl genpkey failed");
            let key = RsaKeyPair::from_pkcs8(&output.stdout)
                .or_else(|_| RsaKeyPair::from_der(&output.stdout))
                .expect("valid pkcs8 or pkcs1 rsa key");
            Self {
                key,
                rng: SystemRandom::new(),
                now,
            }
        }

        fn jwks(&self) -> Value {
            let (n_bytes, e_bytes) = parse_pkcs1_rsa_pub_der(self.key.public().as_ref());
            let n = URL_SAFE_NO_PAD.encode(n_bytes);
            let e = URL_SAFE_NO_PAD.encode(e_bytes);
            json!({
                "keys": [{
                    "kty": "RSA",
                    "use": "sig",
                    "alg": "RS256",
                    "kid": "k1",
                    "n": n,
                    "e": e,
                }]
            })
        }

        fn sign_token(&self, overrides: Map<String, Value>) -> String {
            let header = json!({ "alg": "RS256", "kid": "k1", "typ": "JWT" });
            let mut claims = json!({
                "iss": ISSUER,
                "aud": ISSUER,
                "sub": "prn_AGENT",
                "type": "SERVICE",
                "token_use": "api",
                "tier": "CLIENT",
                "clients": ["clt_1:acme"],
                "iat": self.now.as_second(),
                "exp": self.now.as_second() + 3600,
            })
            .as_object()
            .unwrap()
            .clone();
            for (k, v) in overrides {
                if v.is_null() {
                    claims.remove(&k);
                } else {
                    claims.insert(k, v);
                }
            }
            let h = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&header).unwrap());
            let c = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims).unwrap());
            let input = format!("{h}.{c}");
            let mut sig = vec![0u8; self.key.public().modulus_len()];
            self.key
                .sign(&RSA_PKCS1_SHA256, &self.rng, input.as_bytes(), &mut sig)
                .expect("rs256 sign");
            format!("{input}.{}", URL_SAFE_NO_PAD.encode(sig))
        }
    }

    async fn setup_service(
        now: Timestamp,
        accept_issuer_audience: bool,
    ) -> (TestProvider, Arc<AuthService>, TestClient) {
        let provider = TestProvider::new(now);
        let clock = Arc::new(FixedClock::at(now));
        let platform = Arc::new(
            PlatformJwks::new(ISSUER, Duration::from_secs(2), clock.clone(), false).unwrap(),
        );
        platform.load_static_jwks(&provider.jwks()).await;
        let store = Arc::new(MemorySessionStore::new(clock.clone()));
        let svc = Arc::new(AuthService::new(
            AuthConfig::new("app-client", "https://app.example.test"),
            platform,
            store,
            clock,
        ));

        let mut router = Router::new();
        svc.mount(&mut router);
        svc.install_resolvers(&mut router);

        router.route(
            Method::GET,
            "/api/me",
            Arc::new(|req| {
                Box::pin(async move {
                    let cx = req.context().unwrap();
                    json_response(
                        StatusCode::OK,
                        &json!({
                            "client": cx.client().as_str(),
                            "principal": cx.principal().map(|p| p.as_str()),
                        }),
                    )
                })
            }),
            RouteOptions::new().require_context(),
        );
        router.route(
            Method::GET,
            "/api/held",
            Arc::new(|req| {
                Box::pin(async move {
                    let cx = req.context().unwrap();
                    json_response(StatusCode::OK, &json!({ "client": cx.client().as_str() }))
                })
            }),
            RouteOptions::new().require_context().open_to_held_clients(),
        );
        router.route(
            Method::POST,
            "/mcp",
            Arc::new(|req| {
                Box::pin(async move {
                    let cx = req.context().unwrap();
                    json_response(
                        StatusCode::OK,
                        &json!({
                            "client": cx.client().as_str(),
                            "principal": cx.principal().map(|p| p.as_str()),
                        }),
                    )
                })
            }),
            RouteOptions::new()
                .for_resource(RESOURCE)
                .accept_issuer_audience(accept_issuer_audience),
        );

        let disp = router.build(DispatcherConfig::default()).unwrap();
        (provider, svc, TestClient::new(disp))
    }

    fn bearer_req(method: Method, path: &str, token: &str) -> Request {
        let mut req = Request::new(method, path);
        req.headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {token}")).unwrap(),
        );
        req
    }

    #[tokio::test]
    async fn client_gate_enforces_held_clients_and_skips_platform_client() {
        let now: Timestamp = "2026-10-18T12:00:00Z".parse().unwrap();
        let (provider, svc, client) = setup_service(now, false).await;

        let calls: Arc<Mutex<Vec<(String, bool)>>> = Arc::new(Mutex::new(Vec::new()));
        let calls_cb = Arc::clone(&calls);
        svc.gate_clients(Some(client_gate_fn(move |cx, open_to_held| {
            let calls_cb = Arc::clone(&calls_cb);
            let cid = cx.client().as_str().to_owned();
            Box::pin(async move {
                calls_cb.lock().unwrap().push((cid.clone(), open_to_held));
                if open_to_held {
                    Ok(())
                } else if cid == "deact" {
                    Err(HttpError::forbidden(
                        "CLIENT_DEACTIVATED",
                        "This client is deactivated.",
                    ))
                } else {
                    Err(HttpError::forbidden(
                        "CLIENT_SUSPENDED",
                        "This client is not available.",
                    ))
                }
            })
        })));

        let acme_tok = provider.sign_token(Map::new());
        let r_blocked = client
            .send(bearer_req(Method::GET, "/api/me", &acme_tok))
            .await;
        assert_eq!(r_blocked.status, 403);
        assert_eq!(
            r_blocked.json::<Value>().unwrap()["error"],
            "CLIENT_SUSPENDED"
        );

        let mut deact_overrides = Map::new();
        deact_overrides.insert("clients".to_owned(), json!(["clt_2:deact"]));
        let deact_tok = provider.sign_token(deact_overrides);
        let r_deact = client
            .send(bearer_req(Method::GET, "/api/me", &deact_tok))
            .await;
        assert_eq!(r_deact.status, 403);
        assert_eq!(
            r_deact.json::<Value>().unwrap()["error"],
            "CLIENT_DEACTIVATED"
        );

        let r_open = client
            .send(bearer_req(Method::GET, "/api/held", &acme_tok))
            .await;
        assert_eq!(r_open.status, 200);
        assert_eq!(r_open.json::<Value>().unwrap()["client"], "acme");

        // Operator acting on _platform bypasses ClientGate.
        let mut op_overrides = Map::new();
        op_overrides.insert("tier".to_owned(), json!("ANCHOR"));
        op_overrides.insert("clients".to_owned(), json!(["*"]));
        let op_tok = provider.sign_token(op_overrides);
        let r_op = client
            .send(bearer_req(Method::GET, "/api/me", &op_tok))
            .await;
        assert_eq!(r_op.status, 200);
        assert_eq!(r_op.json::<Value>().unwrap()["client"], "_platform");

        assert_eq!(
            *calls.lock().unwrap(),
            vec![
                ("acme".to_owned(), false),
                ("deact".to_owned(), false),
                ("acme".to_owned(), true),
            ]
        );

        // Removing the gate lets acme through again.
        svc.gate_clients(None);
        let r_after = client
            .send(bearer_req(Method::GET, "/api/me", &acme_tok))
            .await;
        assert_eq!(r_after.status, 200);
    }

    #[tokio::test]
    async fn resource_audience_strict_and_issuer_transition() {
        let now: Timestamp = "2026-10-18T12:00:00Z".parse().unwrap();
        let (provider, _svc, client) = setup_service(now, false).await;

        let mut res_overrides = Map::new();
        res_overrides.insert("aud".to_owned(), json!(RESOURCE));
        let for_resource = provider.sign_token(res_overrides);
        let for_platform = provider.sign_token(Map::new());

        // Resource token opens POST /mcp, NOT GET /api/me.
        let r_mcp = client
            .send(bearer_req(Method::POST, "/mcp", &for_resource))
            .await;
        assert_eq!(r_mcp.status, 200);
        assert_eq!(r_mcp.json::<Value>().unwrap()["principal"], "prn_AGENT");

        let r_me_with_res = client
            .send(bearer_req(Method::GET, "/api/me", &for_resource))
            .await;
        assert_eq!(r_me_with_res.status, 401);

        // Platform token opens GET /api/me, NOT POST /mcp (strict mode).
        let r_me = client
            .send(bearer_req(Method::GET, "/api/me", &for_platform))
            .await;
        assert_eq!(r_me.status, 200);

        let r_mcp_with_plat = client
            .send(bearer_req(Method::POST, "/mcp", &for_platform))
            .await;
        assert_eq!(r_mcp_with_plat.status, 401);

        // Array aud containing resource is accepted.
        let mut arr_overrides = Map::new();
        arr_overrides.insert(
            "aud".to_owned(),
            json!(["https://other.example/mcp", RESOURCE]),
        );
        let arr_tok = provider.sign_token(arr_overrides);
        let r_arr = client
            .send(bearer_req(Method::POST, "/mcp", &arr_tok))
            .await;
        assert_eq!(r_arr.status, 200);

        // Non-matching audiences are rejected.
        for bad_aud in [
            json!("https://other.example/mcp"),
            json!(["https://other.example/mcp"]),
            json!("https://APP.example.test:443/mcp"),
            json!(format!("{RESOURCE}/")),
            Value::Null,
        ] {
            let mut ov = Map::new();
            ov.insert("aud".to_owned(), bad_aud);
            let tok = provider.sign_token(ov);
            let r = client.send(bearer_req(Method::POST, "/mcp", &tok)).await;
            assert_eq!(r.status, 401);
        }

        // Session cookie never opens a for_resource route.
        let mut cookie_req = Request::new(Method::POST, "/mcp");
        cookie_req
            .headers
            .insert(header::COOKIE, HeaderValue::from_static("fw_session=x"));
        assert_eq!(client.send(cookie_req).await.status, 401);

        // Transition flag accept_issuer_audience = true accepts both issuer and resource tokens,
        // while still rejecting another resource.
        let (provider_t, _svc_t, client_t) = setup_service(now, true).await;
        let plat_t = provider_t.sign_token(Map::new());
        assert_eq!(
            client_t
                .send(bearer_req(Method::POST, "/mcp", &plat_t))
                .await
                .status,
            200
        );
        let mut res_t_ov = Map::new();
        res_t_ov.insert("aud".to_owned(), json!(RESOURCE));
        let res_t = provider_t.sign_token(res_t_ov);
        assert_eq!(
            client_t
                .send(bearer_req(Method::POST, "/mcp", &res_t))
                .await
                .status,
            200
        );
        let mut other_t_ov = Map::new();
        other_t_ov.insert("aud".to_owned(), json!("https://other.example/mcp"));
        let other_t = provider_t.sign_token(other_t_ov);
        assert_eq!(
            client_t
                .send(bearer_req(Method::POST, "/mcp", &other_t))
                .await
                .status,
            401
        );
    }

    /// A token requested without scopes carries roles alone. When they are mapped to nothing the log
    /// says why the caller is refused, once for each principal.
    #[tokio::test]
    async fn roles_that_give_no_permissions_are_explained_once() {
        let now: Timestamp = "2026-10-18T12:00:00Z".parse().unwrap();
        let (provider, svc, client) = setup_service(now, false).await;
        let named = || svc.unmapped_warned.lock().unwrap().len();
        for (sub, scope, roles, want) in [
            ("prn_SCOPED", "orders:order:read", json!(["other:clerk"]), 0),
            ("prn_NEITHER", "", json!([]), 0),
            ("prn_ROLES", "", json!(["other:clerk"]), 1),
            ("prn_ROLES", "", json!(["other:clerk"]), 1),
            ("prn_SECOND", "", json!(["other:clerk"]), 2),
        ] {
            let mut claims = Map::new();
            claims.insert("aud".to_owned(), json!(RESOURCE));
            claims.insert("sub".to_owned(), json!(sub));
            claims.insert("scope".to_owned(), json!(scope));
            claims.insert("roles".to_owned(), roles);
            let token = provider.sign_token(claims);
            let resp = client.send(bearer_req(Method::POST, "/mcp", &token)).await;
            assert_eq!((resp.status, named()), (200, want), "{sub}");
        }
    }

    #[tokio::test]
    async fn standalone_oidc_claims_mapper_and_audience() {
        let now: Timestamp = "2026-10-18T12:00:00Z".parse().unwrap();
        let provider = TestProvider::new(now);
        let clock = Arc::new(FixedClock::at(now));
        let platform = Arc::new(
            PlatformJwks::new(ISSUER, Duration::from_secs(2), clock.clone(), false).unwrap(),
        );
        platform.load_static_jwks(&provider.jwks()).await;
        let store = Arc::new(MemorySessionStore::new(clock.clone()));

        let mapper: ClaimsMapper = Arc::new(|claims, _is_access_token| {
            let sub = claims.get("sub")?.as_str()?;
            let org = claims.get("org_id")?.as_str()?;
            let roles = claims
                .get("roles")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(str::to_owned))
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            Some(Principal {
                id: sub.to_owned(),
                kind: PrincipalKind::User,
                tier: "CLIENT".to_owned(),
                home_client: org.to_owned(),
                clients: vec![org.to_owned()],
                roles,
                scopes: vec!["orders:read".to_owned()],
                email: claims
                    .get("email")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                name: claims
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                applications: Vec::new(),
            })
        });

        let cfg = AuthConfig::new("app-client", "https://app.example.test")
            .with_claims_mapper(mapper)
            .with_access_token_audience("https://api.myapp.example")
            .with_required_token_use(None);
        let svc = Arc::new(AuthService::new(cfg, platform, store, clock));

        let mut router = Router::new();
        svc.mount(&mut router);
        svc.install_resolvers(&mut router);
        router.route(
            Method::GET,
            "/api/me",
            Arc::new(|req| {
                Box::pin(async move {
                    let cx = req.context().unwrap();
                    let read_perm = seroni_core::Permission::new("orders:read").unwrap();
                    json_response(
                        StatusCode::OK,
                        &json!({
                            "client": cx.client().as_str(),
                            "principal": cx.principal().map(|p| p.as_str()),
                            "hasRead": cx.has_permission(&read_perm),
                        }),
                    )
                })
            }),
            RouteOptions::new().require_context(),
        );
        let client = TestClient::new(router.build(DispatcherConfig::default()).unwrap());

        // Standard OIDC access token: no FlowCatalyst `token_use`, no `clients`, custom `org_id` + `aud`.
        let mut overrides = Map::new();
        overrides.insert("sub".to_owned(), json!("auth0_user_42"));
        overrides.insert("aud".to_owned(), json!("https://api.myapp.example"));
        overrides.insert("token_use".to_owned(), Value::Null);
        overrides.insert("clients".to_owned(), Value::Null);
        overrides.insert("org_id".to_owned(), json!("globex"));
        overrides.insert("roles".to_owned(), json!(["member"]));
        let token = provider.sign_token(overrides);

        let resp = client
            .send(bearer_req(Method::GET, "/api/me", &token))
            .await;
        assert_eq!(resp.status, 200);
        let body: Value = resp.json().unwrap();
        assert_eq!(body["client"], "globex");
        assert_eq!(body["principal"], "auth0_user_42");
        assert_eq!(body["hasRead"], true);

        // Wrong audience is rejected even when token_use check is disabled.
        let mut wrong_aud = Map::new();
        wrong_aud.insert("aud".to_owned(), json!("https://other.example"));
        wrong_aud.insert("token_use".to_owned(), Value::Null);
        wrong_aud.insert("org_id".to_owned(), json!("globex"));
        let bad_tok = provider.sign_token(wrong_aud);
        assert_eq!(
            client
                .send(bearer_req(Method::GET, "/api/me", &bad_tok))
                .await
                .status,
            401
        );
    }

    #[tokio::test]
    async fn login_on_secondary_host_redirects_to_callback_host_before_setting_state() {
        let now: Timestamp = "2026-10-18T12:00:00Z".parse().unwrap();
        let provider = TestProvider::new(now);
        let clock = Arc::new(FixedClock::at(now));
        let platform = Arc::new(
            PlatformJwks::new(ISSUER, Duration::from_secs(2), clock.clone(), false).unwrap(),
        );
        platform.load_static_jwks(&provider.jwks()).await;
        let store = Arc::new(MemorySessionStore::new(clock.clone()));
        let cfg = AuthConfig::new("app-client", "https://app.example.test");
        let svc = Arc::new(AuthService::new(cfg, platform, store, clock));

        let mut router = Router::new();
        svc.mount(&mut router);
        let client = TestClient::new(router.build(DispatcherConfig::default()).unwrap());

        let mut req = Request::new(
            Method::GET,
            "/auth/login?returnTo=%2Forders%3Ftab%3Dopen&prompt=select_account&login_hint=ada%40example.test",
        );
        req.headers.insert(
            header::HOST,
            HeaderValue::from_static("secondary.example.test"),
        );
        let resp = client.send(req).await;
        assert_eq!(resp.status, 302);
        let loc = resp.header("location").expect("Location header");
        assert!(
            loc.starts_with("https://app.example.test/auth/login?"),
            "got {loc}"
        );
        assert!(loc.contains("returnTo=%2Forders%3Ftab%3Dopen"), "got {loc}");
        assert!(loc.contains("prompt=select_account"), "got {loc}");
        assert!(loc.contains("login_hint=ada%40example.test"), "got {loc}");
        assert!(
            resp.header("set-cookie").is_none(),
            "must not set state cookie on secondary host"
        );
    }

    fn minutes(n: i64) -> SignedDuration {
        SignedDuration::from_mins(n)
    }

    /// A browser: a session of the service's idle lifetime (one hour) in `store`, and the cookie
    /// as the answers renew it.
    struct Browser {
        clock: Arc<ManualClock>,
        client: TestClient,
        cookie: String,
    }

    impl Browser {
        async fn signed_in(
            store: impl FnOnce(Arc<dyn Clock>) -> Arc<dyn SessionStore>,
        ) -> (Self, Arc<dyn SessionStore>) {
            let now: Timestamp = "2026-10-18T08:00:00Z".parse().unwrap();
            let clock = Arc::new(ManualClock::starting_at(now));
            let store = store(clock.clone());
            let platform = Arc::new(
                PlatformJwks::new(ISSUER, Duration::from_secs(2), clock.clone(), false).unwrap(),
            );
            let mut cfg = AuthConfig::new("app-client", "https://app.example.test");
            cfg.idle_lifetime = Duration::from_secs(60 * 60);
            let svc = Arc::new(AuthService::new(
                cfg,
                platform,
                Arc::clone(&store),
                clock.clone(),
            ));
            let record = json!({
                "v": 1,
                "principal": {
                    "id": "prn_ANN", "kind": "USER", "name": "Ann", "email": "ann@example.test",
                },
                "tier": "CLIENT", "clients": ["clt_1:acme"], "applications": [], "roles": [],
                "authTime": "2026-10-18T08:00:00Z",
                "createdAt": "2026-10-18T08:00:00Z",
                "lastSeenAt": "2026-10-18T08:00:00Z",
                "absoluteExpiresAt": "2026-10-18T16:00:00Z",
            });
            let cookie = store
                .create(
                    RecordKind::Session,
                    serde_json::to_vec(&record).unwrap(),
                    now + minutes(60),
                )
                .await
                .unwrap();
            let mut router = Router::new();
            svc.mount(&mut router);
            svc.install_resolvers(&mut router);
            router.route(
                Method::GET,
                "/api/me",
                Arc::new(|_req| Box::pin(async { Ok(Response::new(Body::empty())) })),
                RouteOptions::new().require_context(),
            );
            let client = TestClient::new(router.build(DispatcherConfig::default()).unwrap());
            (
                Self {
                    clock,
                    client,
                    cookie,
                },
                store,
            )
        }

        /// The status of a request `after` more minutes, and whether it renewed the cookie.
        async fn get(&mut self, path: &str, after: i64) -> (u16, bool) {
            self.clock.advance(minutes(after));
            let mut req = Request::new(Method::GET, path);
            let cookie = format!("{SESSION_COOKIE_NAME}={}", self.cookie);
            req.headers
                .insert(header::COOKIE, HeaderValue::from_str(&cookie).unwrap());
            let resp = self.client.send(req).await;
            let renewed = resp.header("set-cookie").map(|set| {
                assert!(set.contains("; HttpOnly; Secure; SameSite=Lax; "), "{set}");
                set.split_once(';').unwrap().0.split_once('=').unwrap().1
            });
            if let Some(value) = renewed {
                self.cookie = value.to_owned();
            }
            (resp.status, renewed.is_some())
        }
    }

    fn sealed(clock: Arc<dyn Clock>) -> Arc<dyn SessionStore> {
        let keys = CookieKeys::parse(&CookieKeys::generate("k1").unwrap()).unwrap();
        Arc::new(CookieSessionStore::new(keys, clock))
    }

    #[tokio::test]
    async fn an_active_user_is_not_signed_out_at_the_idle_limit() {
        for path in ["/api/me", "/auth/session"] {
            let (mut browser, _) =
                Browser::signed_in(|clock| Arc::new(MemorySessionStore::new(clock))).await;
            for after in [50, 50, 50] {
                assert_eq!(browser.get(path, after).await, (200, false));
            }
            // Idle for the whole limit, and the session is over; so it is at the absolute limit.
            assert_eq!(browser.get("/api/me", 60).await.0, 401);
        }

        let (mut browser, _) = Browser::signed_in(sealed).await;
        for after in [50, 50, 50] {
            assert_eq!(browser.get("/api/me", after).await, (200, true));
        }
        for _ in 0..6 {
            browser.get("/api/me", 50).await;
        }
        assert_eq!(browser.get("/api/me", 30).await.0, 401, "after eight hours");
    }

    #[tokio::test]
    async fn activity_is_written_back_at_most_once_a_minute() {
        let (mut browser, _) = Browser::signed_in(sealed).await;
        assert_eq!(browser.get("/api/me", 0).await, (200, false));
        assert_eq!(browser.get("/api/me", 1).await, (200, true));
        assert_eq!(browser.get("/api/me", 0).await, (200, false));
    }

    /// A memory store that fails when told to.
    struct Failing {
        store: MemorySessionStore,
        fails: Arc<Mutex<&'static str>>,
    }

    impl Failing {
        fn check(&self, operation: &str) -> Result<(), StoreError> {
            if *self.fails.lock().unwrap() == operation {
                return Err(StoreError::Backend("down".to_owned()));
            }
            Ok(())
        }
    }

    impl SessionStore for Failing {
        fn create<'a>(
            &'a self,
            kind: RecordKind,
            data: Vec<u8>,
            expires_at: Timestamp,
        ) -> BoxFuture<'a, Result<String, StoreError>> {
            self.store.create(kind, data, expires_at)
        }

        fn read<'a>(
            &'a self,
            kind: RecordKind,
            handle: &'a str,
        ) -> BoxFuture<'a, Result<Option<Vec<u8>>, StoreError>> {
            Box::pin(async move {
                self.check("read")?;
                self.store.read(kind, handle).await
            })
        }

        fn take<'a>(
            &'a self,
            kind: RecordKind,
            handle: &'a str,
        ) -> BoxFuture<'a, Result<Option<Vec<u8>>, StoreError>> {
            self.store.take(kind, handle)
        }

        fn update<'a>(
            &'a self,
            kind: RecordKind,
            handle: &'a str,
            data: Vec<u8>,
            expires_at: Timestamp,
        ) -> BoxFuture<'a, Result<String, StoreError>> {
            Box::pin(async move {
                self.check("update")?;
                self.store.update(kind, handle, data, expires_at).await
            })
        }

        fn delete<'a>(
            &'a self,
            kind: RecordKind,
            handle: &'a str,
        ) -> BoxFuture<'a, Result<(), StoreError>> {
            Box::pin(async move {
                self.check("delete")?;
                self.store.delete(kind, handle).await
            })
        }

        fn revocable(&self) -> bool {
            true
        }
    }

    #[tokio::test]
    async fn a_store_that_fails_is_an_error_and_never_no_session() {
        let fails = Arc::new(Mutex::new(""));
        let told = Arc::clone(&fails);
        let (mut browser, _) = Browser::signed_in(move |clock| {
            let store = MemorySessionStore::new(clock);
            Arc::new(Failing { store, fails: told })
        })
        .await;
        // the second is due to write the activity back
        for operation in ["read", "update"] {
            *fails.lock().unwrap() = operation;
            for path in ["/api/me", "/auth/session"] {
                assert_eq!(browser.get(path, 1).await.0, 500, "{operation} {path}");
            }
        }

        *fails.lock().unwrap() = "delete";
        let mut logout = Request::new(Method::POST, "/auth/logout");
        for (name, value) in [
            (
                header::COOKIE,
                format!("{SESSION_COOKIE_NAME}={}", browser.cookie),
            ),
            (header::ORIGIN, "https://app.example.test".to_owned()),
            (header::CONTENT_TYPE, "application/json".to_owned()),
        ] {
            logout
                .headers
                .insert(name, HeaderValue::from_str(&value).unwrap());
        }
        let answer = browser.client.send(logout).await;
        assert_eq!(answer.status, 500);
        assert!(answer.header("set-cookie").is_none(), "still signed in");
        *fails.lock().unwrap() = "";
        assert_eq!(browser.get("/api/me", 1).await.0, 200);
    }

    #[tokio::test]
    async fn sign_in_is_limited_by_the_connections_address() {
        let (browser, _) =
            Browser::signed_in(|clock| Arc::new(MemorySessionStore::new(clock))).await;
        let attempt = |peer: String| {
            let mut req = Request::new(Method::GET, "/auth/callback");
            // What the caller says of itself does not count.
            let claimed = HeaderValue::from_str(&peer.replace(':', ".")).unwrap();
            req.headers.insert("x-forwarded-for", claimed);
            req.remote_addr = Some(peer);
            browser.client.send(req)
        };
        for port in 0..20 {
            assert_eq!(
                attempt(format!("192.0.2.7:{}", 4000 + port)).await.status,
                400
            );
        }
        let refused = attempt("192.0.2.7:5000".to_owned()).await;
        assert_eq!(refused.status, 429);
        assert!(refused.header("retry-after").is_some());
        assert_eq!(attempt("192.0.2.8:5000".to_owned()).await.status, 400);
    }
}
