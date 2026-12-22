//! Framework HTTP router, fixed middleware pipeline, and in-process [`TestClient`].

use std::any::{Any, TypeId};
use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::future::ready;
use std::mem;
use std::panic::AssertUnwindSafe;
use std::str::FromStr;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use axum::body::Body;
use bytes::Bytes;
use futures::FutureExt;
use http::header::{ALLOW, CONTENT_LENGTH, CONTENT_TYPE};
use http::{HeaderMap, HeaderName, HeaderValue, Method, Response, StatusCode};
use http_body_util::BodyExt;
use percent_encoding::{NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use serde::de::DeserializeOwned;
use seroni_core::health::{CheckResult, Health};
use seroni_core::metrics::{CONTENT_TYPE as PROMETHEUS_CONTENT_TYPE, Metrics, prometheus_text};
use seroni_core::{
    BoxFuture, Context, CorrelationId, DrainSignal, Permission, ServiceError, Unavailability,
};
use thiserror::Error;
use url::form_urlencoded;

use crate::bind::Binder;
use crate::cors::Cors;
use crate::error::{HttpError, error_envelope_bytes};
use crate::json::decode_json;
use crate::openapi::{NamedSecurityScheme, OpenApiInfo, OpenApiInput, OperationSpec, emit};
use crate::spa::{MountedSpa, RouteSummary, Spa, extract_if_none_match};

/// Correlation ID header name.
pub const CORRELATION_HEADER: &str = "X-Correlation-Id";
/// Default global request body size limit (`5 MiB`, the default of `http.max-body-bytes` in the
/// http contract, section 8).
pub const DEFAULT_MAX_BODY_BYTES: usize = 5 * 1024 * 1024;

/// Framework HTTP request passed to handlers and middleware.
pub struct Request {
    /// HTTP method (`GET`, `POST`, ...).
    pub method: Method,
    /// Raw request path before percent-decoding (for example `"/api/orders/123"`).
    pub raw_path: String,
    /// Optional raw query string (without leading `?`).
    pub query: Option<String>,
    /// Request headers.
    pub headers: HeaderMap,
    /// Buffered request body bytes (checked against global/route body limits).
    pub body: Bytes,
    /// Why the body could not be read: the answer once the route is known.
    pub(crate) body_error: Option<HttpError>,
    /// Optional peer address (`"10.0.0.1"` or `"10.0.0.1:54321"`).
    pub remote_addr: Option<String>,
    /// Extracted path parameter values (populated after routing).
    pub path_params: BTreeMap<String, String>,
    /// Correlation id assigned to this request.
    pub correlation_id: CorrelationId,
    /// Authenticated request [`Context`], populated when a route requires context or a resolver ran.
    context: Option<Context>,
    /// Whether the matched route permits HTML form bodies under CSRF checks.
    pub accept_forms: bool,
    /// Whether the matched route was registered with [`RouteOptions::open_to_held_clients`].
    pub open_to_held_clients: bool,
    /// Dispatcher currently serving this request (for in-process [`Request::call_operation`]).
    dispatcher: Option<Dispatcher>,
    /// What [`Request::append_response_header`] was given.
    response_headers: Arc<Mutex<HeaderMap>>,
    /// Arbitrary typed extensions for middleware (such as auth session info).
    extensions: HashMap<TypeId, Box<dyn Any + Send + Sync>>,
}

impl Request {
    /// Creates a new request for testing or server dispatch.
    pub fn new(method: Method, uri: &str) -> Self {
        let (raw_path, query) = match uri.split_once('?') {
            Some((p, q)) => (p.to_owned(), Some(q.to_owned())),
            None => (uri.to_owned(), None),
        };
        Self {
            method,
            raw_path,
            query,
            headers: HeaderMap::new(),
            body: Bytes::new(),
            body_error: None,
            remote_addr: None,
            path_params: BTreeMap::new(),
            correlation_id: CorrelationId::generate(),
            context: None,
            accept_forms: false,
            open_to_held_clients: false,
            dispatcher: None,
            response_headers: Arc::default(),
            extensions: HashMap::new(),
        }
    }

    /// A copy without the body, the context and the extensions, for code that looks at the head of
    /// a request while the request itself goes on. Both add to the same response.
    pub fn head(&self) -> Self {
        Self {
            method: self.method.clone(),
            raw_path: self.raw_path.clone(),
            query: self.query.clone(),
            headers: self.headers.clone(),
            body: Bytes::new(),
            body_error: None,
            remote_addr: self.remote_addr.clone(),
            path_params: self.path_params.clone(),
            correlation_id: self.correlation_id.clone(),
            context: None,
            accept_forms: self.accept_forms,
            open_to_held_clients: self.open_to_held_clients,
            dispatcher: self.dispatcher.clone(),
            response_headers: Arc::clone(&self.response_headers),
            extensions: HashMap::new(),
        }
    }

    /// Adds a header to the response of this request, whoever answers it: a context resolver
    /// renews a cookie with it. It comes before the headers of the response itself, so a cookie
    /// the handler sets or clears wins.
    pub fn append_response_header(&self, name: HeaderName, value: HeaderValue) {
        self.response_headers
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .append(name, value);
    }

    /// Returns a path parameter by name.
    pub fn path_param(&self, name: &str) -> Option<&str> {
        self.path_params.get(name).map(String::as_str)
    }

    /// Returns a path parameter parsed as `T`, or `None` when it is absent or does not parse.
    ///
    /// On a route registered with [`Router::operation`] the value was already checked against the
    /// declared type, so a declared parameter is `Some`.
    pub fn path_as<T: FromStr>(&self, name: &str) -> Option<T> {
        self.path_param(name)?.parse().ok()
    }

    /// Returns the first value of a query parameter parsed as `T`, or `None` when it is absent or
    /// does not parse.
    ///
    /// On a route registered with [`Router::operation`] the value was already checked against the
    /// declared type and an absent parameter with a default reads as the default, so a required
    /// parameter and one with a default are `Some`.
    pub fn query_as<T: FromStr>(&self, name: &str) -> Option<T> {
        self.query_param(name)?.parse().ok()
    }

    /// Returns all query parameters decoded as `(key, value)` pairs in order.
    pub fn query_pairs(&self) -> Vec<(String, String)> {
        let Some(q) = &self.query else {
            return Vec::new();
        };
        if q.is_empty() {
            return Vec::new();
        }
        q.split('&')
            .filter(|part| !part.is_empty())
            .map(|pair| match pair.split_once('=') {
                Some((k, v)) => (decode_query_part(k), decode_query_part(v)),
                None => (decode_query_part(pair), String::new()),
            })
            .collect()
    }

    /// Returns the first value of a query parameter by name.
    pub fn query_param(&self, name: &str) -> Option<String> {
        self.query_pairs()
            .into_iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v)
    }

    /// Returns all values of a repeated query parameter.
    pub fn query_param_all(&self, name: &str) -> Vec<String> {
        self.query_pairs()
            .into_iter()
            .filter(|(k, _)| k == name)
            .map(|(_, v)| v)
            .collect()
    }

    /// Returns the authenticated request [`Context`], if present.
    pub const fn context(&self) -> Option<&Context> {
        self.context.as_ref()
    }

    /// Sets the request [`Context`].
    pub fn set_context(&mut self, ctx: Context) {
        self.context = Some(ctx);
    }

    /// Inserts a typed extension value.
    pub fn insert_ext<T: Send + Sync + 'static>(&mut self, val: T) {
        self.extensions.insert(TypeId::of::<T>(), Box::new(val));
    }

    /// Retrieves a typed extension value.
    pub fn ext<T: Send + Sync + 'static>(&self) -> Option<&T> {
        self.extensions
            .get(&TypeId::of::<T>())
            .and_then(|b| b.downcast_ref::<T>())
    }

    /// Decodes the request body strictly as JSON.
    pub fn json<T: DeserializeOwned>(&self) -> Result<T, HttpError> {
        decode_json(&self.headers, &self.body)
    }

    /// Returns the [`Dispatcher`] serving this request, if dispatched through one.
    #[must_use]
    pub const fn dispatcher(&self) -> Option<&Dispatcher> {
        self.dispatcher.as_ref()
    }

    /// Invokes a registered operation in process on the dispatcher serving this request,
    /// inheriting this request's authenticated [`Context`] and forwarding `Authorization`,
    /// `User-Agent`, `X-Forwarded-For`, and `X-Correlation-Id`.
    ///
    /// Intended for protocol adapters (`seroni-mcp`, `adminui`) over typed operations — never for
    /// application handlers calling other endpoints (call the use case directly instead).
    ///
    /// # Errors
    ///
    /// Returns [`CallOperationError`] if no dispatcher is attached, the operation is not bound,
    /// a required context is missing, or a path parameter is absent.
    pub async fn call_operation(
        &self,
        method: Method,
        pattern: &str,
        call: OperationCall,
    ) -> Result<OperationResult, CallOperationError> {
        let Some(dispatcher) = &self.dispatcher else {
            return Err(CallOperationError::NotBound(format!("{method} {pattern}")));
        };
        dispatcher
            .call_operation(
                method,
                pattern,
                self.context.clone(),
                Some(&self.headers),
                call,
            )
            .await
    }

    /// Invokes a registered [`OperationSpec`] in process on the dispatcher serving this request.
    ///
    /// # Errors
    ///
    /// Returns [`CallOperationError`] if the operation cannot be dispatched.
    pub async fn call_operation_spec(
        &self,
        spec: &OperationSpec,
        call: OperationCall,
    ) -> Result<OperationResult, CallOperationError> {
        let Some(dispatcher) = &self.dispatcher else {
            return Err(CallOperationError::NotBound(spec.id.clone()));
        };
        dispatcher
            .call_operation_spec(spec, self.context.clone(), Some(&self.headers), call)
            .await
    }

    /// Invokes a registered operation by its [`OperationSpec::id`] in process on the dispatcher
    /// serving this request.
    ///
    /// # Errors
    ///
    /// Returns [`CallOperationError`] if the operation cannot be dispatched.
    pub async fn call_operation_by_id(
        &self,
        operation_id: &str,
        call: OperationCall,
    ) -> Result<OperationResult, CallOperationError> {
        let Some(dispatcher) = &self.dispatcher else {
            return Err(CallOperationError::NotBound(operation_id.to_owned()));
        };
        dispatcher
            .call_operation_by_id(
                operation_id,
                self.context.clone(),
                Some(&self.headers),
                call,
            )
            .await
    }
}

fn decode_query_part(s: &str) -> String {
    let plus_spaces = s.replace('+', " ");
    percent_decode_str(&plus_spaces)
        .decode_utf8_lossy()
        .into_owned()
}

/// Result type returned by framework HTTP handlers and middleware.
pub type HandlerResult = Result<Response<Body>, HttpError>;

/// Continuation passed to [`Middleware`].
pub type Next = Box<dyn FnOnce(Request) -> BoxFuture<'static, HandlerResult> + Send>;

/// Framework HTTP handler function.
pub type HandlerFn = Arc<dyn Fn(Request) -> BoxFuture<'static, HandlerResult> + Send + Sync>;

/// Framework HTTP middleware function (global or per-route).
pub type Middleware = Arc<dyn Fn(Request, Next) -> BoxFuture<'static, HandlerResult> + Send + Sync>;

/// Resolves an authenticated [`Context`] from an incoming request (e.g. session cookie, bearer
/// JWT, or DPoP field token).
pub type ContextResolver =
    Arc<dyn Fn(&mut Request) -> BoxFuture<'static, Result<Context, HttpError>> + Send + Sync>;

/// Protected-resource audience requirement for routes marked with [`RouteOptions::for_resource`]
/// (RFC 8707, `docs/contracts/mcp.md` §4.4).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResourceAudience {
    /// Canonical URI of the protected resource (bearer token `aud` must equal or contain this).
    pub resource: String,
    /// One-release transition flag: when `true`, also accepts tokens issued for the platform issuer
    /// (logged once at WARN).
    pub accept_issuer_audience: bool,
}

impl ResourceAudience {
    /// Creates a strict resource audience requirement (rejects platform-issuer tokens).
    #[must_use]
    pub fn new(resource: impl Into<String>) -> Self {
        Self {
            resource: resource.into(),
            accept_issuer_audience: false,
        }
    }

    /// Configures the one-release transition flag accepting platform-issuer tokens.
    #[must_use]
    pub const fn with_accept_issuer_audience(mut self, accept: bool) -> Self {
        self.accept_issuer_audience = accept;
        self
    }
}

/// Resolver capable of authenticating requests to routes marked with [`RouteOptions::for_resource`]
/// (RFC 8707 resource indicators).
///
/// Only a platform bearer token issued for `audience.resource` opens the route (never a session
/// cookie, field credential, or another resource's token).
pub trait ResourceResolver: Send + Sync + 'static {
    /// Resolves an authenticated [`Context`] for a protected-resource route.
    fn resolve_resource<'a>(
        &'a self,
        req: &'a mut Request,
        audience: &'a ResourceAudience,
    ) -> BoxFuture<'a, Result<Context, HttpError>>;
}

/// Gate invoked after an authenticated [`Context`] is resolved for a non-platform client
/// (`docs/contracts/tenant-lifecycle.md` §8).
///
/// Returns `Ok(())` to serve the request, or `Err(HttpError)` (such as `403 CLIENT_SUSPENDED`,
/// `403 CLIENT_CLOSED`, or `503 CLIENT_NOT_READY`) to refuse it before any handler runs.
pub trait ClientGate: Send + Sync + 'static {
    /// Checks whether `cx.client()` may be served on the matched route.
    ///
    /// `open_to_held` is `true` when the route was marked with [`RouteOptions::open_to_held_clients`].
    fn check<'a>(
        &'a self,
        cx: &'a Context,
        open_to_held: bool,
    ) -> BoxFuture<'a, Result<(), HttpError>>;
}

struct FnClientGate<F>(F);

impl<F> ClientGate for FnClientGate<F>
where
    F: Fn(&Context, bool) -> BoxFuture<'static, Result<(), HttpError>> + Send + Sync + 'static,
{
    fn check<'a>(
        &'a self,
        cx: &'a Context,
        open_to_held: bool,
    ) -> BoxFuture<'a, Result<(), HttpError>> {
        (self.0)(cx, open_to_held)
    }
}

/// Wraps a closure as an `Arc<dyn ClientGate>`.
pub fn client_gate_fn<F>(f: F) -> Arc<dyn ClientGate>
where
    F: Fn(&Context, bool) -> BoxFuture<'static, Result<(), HttpError>> + Send + Sync + 'static,
{
    Arc::new(FnClientGate(f))
}

/// Input for one in-process invocation of a registered operation ([`Dispatcher::call_operation`]).
#[derive(Debug, Clone, Default)]
pub struct OperationCall {
    /// Unescaped path parameter values keyed by parameter name.
    pub path_params: BTreeMap<String, String>,
    /// Query parameters as `(name, value)` pairs.
    pub query: Vec<(String, String)>,
    /// Optional JSON request body (`Content-Type: application/json` is added when `Some`).
    pub body: Option<Bytes>,
    /// Optional maximum response body size to keep in bytes. Larger responses are dropped and
    /// reported with [`OperationResult::too_large`] set to `true`.
    pub max_response_bytes: Option<usize>,
}

/// Outcome of an in-process operation invocation ([`Dispatcher::call_operation`]).
#[derive(Debug, Clone)]
pub struct OperationResult {
    /// HTTP status code.
    pub status: StatusCode,
    /// Response headers.
    pub headers: HeaderMap,
    /// Collected response body bytes (empty when `too_large` is `true`).
    pub body: Bytes,
    /// `true` when the response body exceeded `OperationCall::max_response_bytes` and was dropped.
    pub too_large: bool,
}

/// Errors returned when an in-process operation call cannot be dispatched.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum CallOperationError {
    /// No route matching the requested operation is registered in this dispatcher.
    #[error("operation '{0}' is not bound in this dispatcher")]
    NotBound(String),
    /// The operation requires an authenticated context and none was provided.
    #[error("operation '{0}' requires an authenticated context")]
    MissingContext(String),
    /// A path parameter required by the route pattern was not supplied in [`OperationCall::path_params`].
    #[error("missing path parameter '{param}' for operation '{operation}'")]
    MissingPathParam {
        /// Operation label or pattern.
        operation: String,
        /// Missing parameter name.
        param: String,
    },
}

/// Checks a route's required permission against the caller. A permission string that does not
/// parse never matches: the route is closed (403), not served open.
fn check_permission(ctx: &Context, perm: &str) -> Result<(), HttpError> {
    match Permission::try_from(perm) {
        Ok(parsed) if ctx.has_permission(&parsed) => Ok(()),
        _ => Err(HttpError::forbidden(
            "FORBIDDEN",
            format!("requires permission {perm}"),
        )),
    }
}

/// Per-route options.
#[derive(Clone, Default)]
pub struct RouteOptions {
    /// Route-specific middleware (runs after routing and context resolution).
    pub middleware: Vec<Middleware>,
    /// Override global body byte limit for this route.
    pub max_body_bytes: Option<usize>,
    /// Require an authenticated [`Context`].
    pub require_context: bool,
    /// Require a specific permission string (implies `require_context`).
    pub permission: Option<String>,
    /// Restrict to platform operators (`ANCHOR` tier, implies `require_context`).
    pub operators_only: bool,
    /// Allow HTML form bodies on this route under F16 CSRF checks.
    pub accept_forms: bool,
    /// Protected resource canonical URI (RFC 8707, MCP contract §4.4; implies `require_context`).
    pub for_resource: Option<String>,
    /// One-release transition flag allowing platform-issuer tokens on a `for_resource` route.
    pub accept_issuer_audience: bool,
    /// Whether held (suspended / offboarding) clients may still call this route
    /// (`docs/contracts/tenant-lifecycle.md` §8).
    pub open_to_held_clients: bool,
    /// Optional operation identifier (`OperationSpec::id`) for [`Dispatcher::call_operation_by_id`].
    pub operation_id: Option<String>,
    /// Module name for diagnostics and SPA mount checks.
    pub registrant: String,
    /// Server-owned route (bypasses application global middleware and drain guard).
    pub is_server_route: bool,
}

impl RouteOptions {
    /// Creates default route options.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Marks the route as requiring an authenticated [`Context`].
    #[must_use]
    pub const fn require_context(mut self) -> Self {
        self.require_context = true;
        self
    }

    /// Marks the route as requiring a specific permission (implies `require_context`).
    #[must_use]
    pub fn require_permission(mut self, perm: impl Into<String>) -> Self {
        self.require_context = true;
        self.permission = Some(perm.into());
        self
    }

    /// Marks the route as restricted to platform operators (`ANCHOR` tier; implies `require_context`).
    #[must_use]
    pub const fn operators_only(mut self) -> Self {
        self.require_context = true;
        self.operators_only = true;
        self
    }

    /// Marks the route as a protected resource of its own (RFC 8707, MCP contract §4.4).
    ///
    /// Implies `require_context`. Only a bearer token issued for `uri` (resolved via
    /// [`ResourceResolver`]) opens the route.
    #[must_use]
    pub fn for_resource(mut self, uri: impl Into<String>) -> Self {
        self.require_context = true;
        self.for_resource = Some(uri.into());
        self
    }

    /// Sets the one-release transition flag accepting platform-issuer tokens on a `for_resource` route.
    #[must_use]
    pub const fn accept_issuer_audience(mut self, allow: bool) -> Self {
        self.accept_issuer_audience = allow;
        self
    }

    /// Marks the route as open to held (suspended / offboarding) clients (tenant-lifecycle §8).
    #[must_use]
    pub const fn open_to_held_clients(mut self) -> Self {
        self.open_to_held_clients = true;
        self
    }

    /// Associates this route with an [`OperationSpec::id`] for in-process invocation.
    #[must_use]
    pub fn operation_id(mut self, id: impl Into<String>) -> Self {
        self.operation_id = Some(id.into());
        self
    }

    /// Appends route-specific middleware.
    #[must_use]
    pub fn with_middleware(mut self, mw: Middleware) -> Self {
        self.middleware.push(mw);
        self
    }
}

#[derive(Clone)]
struct Segment {
    literal: Option<String>,
    param: Option<String>,
}

#[derive(Clone)]
struct CompiledRoute {
    method: Method,
    pattern: String,
    segments: Vec<Segment>,
    raw_segments: Vec<String>,
    handler: HandlerFn,
    options: RouteOptions,
}

impl CompiledRoute {
    fn matches(&self, decoded: &[String]) -> Option<BTreeMap<String, String>> {
        if self.segments.len() != decoded.len() {
            return None;
        }
        let mut params = BTreeMap::new();
        for (seg, val) in self.segments.iter().zip(decoded.iter()) {
            if let Some(lit) = &seg.literal {
                if lit != val {
                    return None;
                }
            } else if let Some(name) = &seg.param {
                if val.is_empty() {
                    return None;
                }
                params.insert(name.clone(), val.clone());
            }
        }
        Some(params)
    }

    fn specificity(&self) -> (usize, usize) {
        let literals = self.segments.iter().filter(|s| s.literal.is_some()).count();
        (literals, self.segments.len())
    }
}

/// Builder collecting application routes, global middleware, typed OpenAPI operations, security
/// schemes, and an optional SPA fallback.
#[derive(Default)]
pub struct Router {
    routes: Vec<CompiledRoute>,
    global_middleware: Vec<Middleware>,
    context_resolver: Option<ContextResolver>,
    resource_resolver: Option<Arc<dyn ResourceResolver>>,
    client_gate: Option<Arc<dyn ClientGate>>,
    spa: Option<(Spa, String)>,
    openapi_info: Option<OpenApiInfo>,
    operations: Vec<OperationSpec>,
    security_schemes: Vec<NamedSecurityScheme>,
    problems: Vec<String>,
}

impl Router {
    /// Creates an empty router.
    pub fn new() -> Self {
        Self::default()
    }

    /// Sets the OpenAPI document `info` (`title`, `version`).
    pub fn openapi_info(&mut self, title: impl Into<String>, version: impl Into<String>) {
        if self.openapi_info.is_some() {
            self.problems
                .push("OpenAPI info was declared twice".to_owned());
        } else {
            self.openapi_info = Some(OpenApiInfo::new(title, version));
        }
    }

    /// Registers a security scheme for the OpenAPI document.
    pub fn security_scheme(&mut self, scheme: NamedSecurityScheme) {
        self.security_schemes.push(scheme);
    }

    /// Sets the [`ContextResolver`] used by routes requiring authentication.
    pub fn context_resolver(&mut self, resolver: ContextResolver) {
        self.context_resolver = Some(resolver);
    }

    /// Sets the [`ResourceResolver`] used by routes marked with [`RouteOptions::for_resource`].
    pub fn resource_resolver(&mut self, resolver: Arc<dyn ResourceResolver>) {
        self.resource_resolver = Some(resolver);
    }

    /// Installs a [`ClientGate`] evaluated after context resolution for non-platform clients
    /// (`docs/contracts/tenant-lifecycle.md` §8).
    pub fn client_gate(&mut self, gate: Arc<dyn ClientGate>) {
        self.client_gate = Some(gate);
    }

    /// Appends global middleware (runs on application routes, never on `/health/*` or `/metrics`).
    pub fn use_middleware(&mut self, mw: Middleware) {
        self.global_middleware.push(mw);
    }

    /// Mounts a built [`Spa`] as the router's unmatched-route fallback.
    pub fn spa(&mut self, spa: Spa, registrant: impl Into<String>) {
        if self.spa.is_some() {
            self.problems.push("SPA mounted twice".to_owned());
        } else {
            self.spa = Some((spa, registrant.into()));
        }
    }

    /// Registers a route with full [`RouteOptions`].
    pub fn route(
        &mut self,
        method: Method,
        pattern: &str,
        handler: HandlerFn,
        options: RouteOptions,
    ) {
        match parse_pattern(pattern) {
            Ok((segments, raw_segments)) => {
                self.routes.push(CompiledRoute {
                    method,
                    pattern: pattern.to_owned(),
                    segments,
                    raw_segments,
                    handler,
                    options,
                });
            }
            Err(e) => self.problems.push(format!("route {method} {pattern}: {e}")),
        }
    }

    /// Registers a public `GET` route.
    pub fn get(&mut self, pattern: &str, handler: HandlerFn) {
        self.route(Method::GET, pattern, handler, RouteOptions::default());
    }

    /// Registers a public `POST` route.
    pub fn post(&mut self, pattern: &str, handler: HandlerFn) {
        self.route(Method::POST, pattern, handler, RouteOptions::default());
    }

    /// Registers a public `PUT` route.
    pub fn put(&mut self, pattern: &str, handler: HandlerFn) {
        self.route(Method::PUT, pattern, handler, RouteOptions::default());
    }

    /// Registers a public `PATCH` route.
    pub fn patch(&mut self, pattern: &str, handler: HandlerFn) {
        self.route(Method::PATCH, pattern, handler, RouteOptions::default());
    }

    /// Registers a public `DELETE` route.
    pub fn delete(&mut self, pattern: &str, handler: HandlerFn) {
        self.route(Method::DELETE, pattern, handler, RouteOptions::default());
    }

    /// Records a typed operation's OpenAPI specification alongside its route.
    pub fn add_operation_spec(&mut self, spec: OperationSpec) {
        self.operations.push(spec);
    }

    /// Registers a typed operation's route and OpenAPI specification together.
    ///
    /// Propagates `spec.requires_context`, `spec.permission`, `spec.operators_only`, and
    /// `spec.id` onto `options` so in-process calls via [`Dispatcher::call_operation_by_id`] and
    /// HTTP requests share the exact same middleware and authorization gates.
    ///
    /// The spec is also enforced, right before the handler runs and after the middleware and the
    /// permission checks, for HTTP requests and in-process calls alike:
    /// - a required query parameter that is absent, and a query or path value that does not parse
    ///   as its declared type, are refused with `400 VALIDATION` (`REQUIRED: is required`,
    ///   `INVALID: ...` details, all failing parameters in one error);
    /// - an absent query parameter with a default reads as that default through
    ///   [`Request::query_param`] and [`Request::query_as`];
    /// - a body declared with [`OperationBuilder::body`](crate::OperationBuilder::body) and a
    ///   described validator is decoded and validated, failing with the error
    ///   [`Validator::check`](crate::validate::Validator::check) gives.
    ///
    /// A declaration that cannot be enforced (a query parameter declared twice, a default that is
    /// not a value of the declared type, a parameter whose schema is not a primitive) is a router
    /// problem reported at start-up.
    pub fn operation(
        &mut self,
        spec: OperationSpec,
        handler: HandlerFn,
        mut options: RouteOptions,
    ) {
        let method = match Method::from_bytes(spec.method.as_bytes()) {
            Ok(m) => m,
            Err(e) => {
                self.problems.push(format!(
                    "operation {} has invalid method '{}': {e}",
                    spec.id, spec.method
                ));
                return;
            }
        };
        if spec.requires_context {
            options.require_context = true;
        }
        if options.permission.is_none() {
            options.permission = spec.permission.clone();
        }
        if spec.operators_only {
            options.operators_only = true;
            options.require_context = true;
        }
        if options.operation_id.is_none() && !spec.id.is_empty() {
            options.operation_id = Some(spec.id.clone());
        }
        let (binder, problems) = Binder::new(&spec);
        self.problems.extend(problems);
        let handler = if binder.is_empty() {
            handler
        } else {
            let binder = Arc::new(binder);
            let inner = handler;
            Arc::new(move |mut req: Request| match binder.bind(&mut req) {
                Ok(()) => inner(req),
                Err(e) => ready(Err(e)).boxed(),
            }) as HandlerFn
        };
        let pattern = spec.pattern.clone();
        self.route(method, &pattern, handler, options);
        self.add_operation_spec(spec);
    }

    /// Reports whether a route with exact `(method, pattern)` has been registered.
    #[must_use]
    pub fn has_route(&self, method: &Method, pattern: &str) -> bool {
        self.routes
            .iter()
            .any(|r| r.method == *method && r.pattern == pattern)
    }

    /// Emits the OpenAPI 3.1 document from all declared operations.
    pub fn emit_openapi(&self) -> Result<Vec<u8>, Vec<String>> {
        emit(OpenApiInput {
            info: self.openapi_info.clone(),
            operations: self.operations.clone(),
            security: self.security_schemes.clone(),
            problems: self.problems.clone(),
            operations_only: false,
        })
    }

    /// Compiles the router into a runnable [`Dispatcher`].
    pub fn build(mut self, config: DispatcherConfig) -> Result<Dispatcher, Vec<String>> {
        let mut problems = self.problems;

        // Detect duplicate route shapes (method + param-normalized pattern) and validate resource routes.
        let mut seen: HashMap<(Method, Vec<String>), String> = HashMap::new();
        for r in &self.routes {
            let norm: Vec<String> = r
                .segments
                .iter()
                .map(|s| s.literal.clone().unwrap_or_else(|| "{}".to_owned()))
                .collect();
            if let Some(prev) = seen.insert((r.method.clone(), norm), r.pattern.clone()) {
                problems.push(format!(
                    "duplicate route {} {} (collides with {})",
                    r.method, r.pattern, prev
                ));
            }
            if let Some(perm) = &r.options.permission
                && Permission::try_from(perm.as_str()).is_err()
            {
                problems.push(format!(
                    "route {} {} requires permission {perm:?}, which is not a valid permission",
                    r.method, r.pattern
                ));
            }
            if let Some(res_uri) = &r.options.for_resource {
                if res_uri.trim().is_empty() {
                    problems.push(format!(
                        "route {} {} sets for_resource to an empty URI",
                        r.method, r.pattern
                    ));
                }
                if self.resource_resolver.is_none() {
                    problems.push(format!(
                        "route {} {} accepts only tokens issued for its resource (for_resource), but no ResourceResolver is configured",
                        r.method, r.pattern
                    ));
                }
            }
        }

        // Validate OpenAPI operations (operations_only mode at server startup).
        if !self.operations.is_empty()
            && let Err(errs) = emit(OpenApiInput {
                info: self.openapi_info.clone(),
                operations: self.operations.clone(),
                security: self.security_schemes.clone(),
                problems: Vec::new(),
                operations_only: true,
            })
        {
            problems.extend(errs);
        }

        // Mount SPA against the route table.
        let mut mounted_spa = None;
        if let Some((spa, registrant)) = self.spa.take() {
            let summaries: Vec<RouteSummary> = self
                .routes
                .iter()
                .map(|r| RouteSummary {
                    method: r.method.as_str().to_owned(),
                    pattern: r.pattern.clone(),
                    segments: r.raw_segments.clone(),
                    registrant: if r.options.registrant.is_empty() {
                        "app".to_owned()
                    } else {
                        r.options.registrant.clone()
                    },
                })
                .collect();
            match MountedSpa::mount(spa, &registrant, &summaries, &config.environment) {
                Ok((h, line)) => {
                    tracing::info!("{line}");
                    mounted_spa = Some(h);
                }
                Err(errs) => problems.extend(errs),
            }
        }

        if !problems.is_empty() {
            return Err(problems);
        }

        // Sort routes so more specific (more literal segments) always win.
        self.routes.sort_by_key(|r| Reverse(r.specificity()));

        Ok(Dispatcher {
            inner: Arc::new(DispatcherInner {
                routes: self.routes,
                operations: self.operations,
                global_middleware: self.global_middleware,
                context_resolver: self.context_resolver,
                resource_resolver: self.resource_resolver,
                client_gate: self.client_gate,
                spa: mounted_spa,
                config,
            }),
        })
    }
}

/// Runtime configuration for [`Dispatcher`].
#[derive(Clone)]
pub struct DispatcherConfig {
    /// Global maximum request body bytes (default [`DEFAULT_MAX_BODY_BYTES`]).
    pub max_body_bytes: usize,
    /// How long a request may take to arrive, its head and then its body, and how long a
    /// connection may stay idle (default [`DEFAULT_REQUEST_TIMEOUT`]).
    pub request_timeout: Duration,
    /// How long the requests in flight may take once shutdown has begun (default 10 seconds;
    /// [`Dispatcher::serve_with`] sets `app.shutdown.drain`).
    pub shutdown_grace: Duration,
    /// Optional CORS handler.
    pub cors: Option<Cors>,
    /// `APP_ENV` (`local`, `test`, `staging`, `production`).
    pub environment: String,
    /// Optional framework health registry (enables `/health/live`, `/health/ready`).
    pub health: Option<Health>,
    /// Optional framework metrics registry (enables `/metrics` and HTTP metrics).
    pub metrics: Option<Metrics>,
    /// Optional drain signal (rejects new non-health requests with 503 when draining).
    pub drain: Option<DrainSignal>,
    /// Optional unavailability cause-chain detector.
    pub unavailability: Option<Unavailability>,
}

impl Default for DispatcherConfig {
    fn default() -> Self {
        Self {
            max_body_bytes: DEFAULT_MAX_BODY_BYTES,
            request_timeout: DEFAULT_REQUEST_TIMEOUT,
            shutdown_grace: Duration::from_secs(10),
            cors: None,
            environment: "test".to_owned(),
            health: None,
            metrics: None,
            drain: None,
            unavailability: None,
        }
    }
}

#[derive(Clone)]
struct DispatcherInner {
    routes: Vec<CompiledRoute>,
    operations: Vec<OperationSpec>,
    global_middleware: Vec<Middleware>,
    context_resolver: Option<ContextResolver>,
    resource_resolver: Option<Arc<dyn ResourceResolver>>,
    client_gate: Option<Arc<dyn ClientGate>>,
    spa: Option<MountedSpa>,
    config: DispatcherConfig,
}

/// Compiled HTTP dispatcher executing the fixed framework middleware pipeline.
#[derive(Clone)]
pub struct Dispatcher {
    inner: Arc<DispatcherInner>,
}

impl Dispatcher {
    /// Returns all registered OpenAPI [`OperationSpec`] definitions.
    #[must_use]
    pub fn operations(&self) -> &[OperationSpec] {
        &self.inner.operations
    }

    /// Reports whether a route with exact `(method, pattern)` is bound in this dispatcher.
    #[must_use]
    pub fn has_route(&self, method: &Method, pattern: &str) -> bool {
        self.inner
            .routes
            .iter()
            .any(|r| r.method == *method && r.pattern == pattern)
    }

    /// Invokes a registered route/operation in process through its permission check, operator
    /// guard, route middleware, and handler without re-running global middleware, CORS, or
    /// authentication resolution (`docs/contracts/mcp.md` §6).
    ///
    /// Intended for protocol adapters (`seroni-mcp`, `adminui`) over typed operations.
    ///
    /// # Errors
    ///
    /// Returns [`CallOperationError`] if the route is not bound, a required context is missing, or
    /// a path parameter is missing.
    pub async fn call_operation(
        &self,
        method: Method,
        pattern: &str,
        cx: Option<Context>,
        outer_headers: Option<&HeaderMap>,
        call: OperationCall,
    ) -> Result<OperationResult, CallOperationError> {
        let Some(route) = self
            .inner
            .routes
            .iter()
            .find(|r| r.method == method && r.pattern == pattern)
        else {
            return Err(CallOperationError::NotBound(format!("{method} {pattern}")));
        };
        self.invoke_route(route, cx, outer_headers, call).await
    }

    /// Invokes a registered [`OperationSpec`] in process.
    ///
    /// # Errors
    ///
    /// Returns [`CallOperationError`] if the operation's route is not bound, a required context is
    /// missing, or a path parameter is missing.
    pub async fn call_operation_spec(
        &self,
        spec: &OperationSpec,
        cx: Option<Context>,
        outer_headers: Option<&HeaderMap>,
        call: OperationCall,
    ) -> Result<OperationResult, CallOperationError> {
        let Ok(method) = Method::from_bytes(spec.method.as_bytes()) else {
            return Err(CallOperationError::NotBound(format!(
                "{} {}",
                spec.method, spec.pattern
            )));
        };
        self.call_operation(method, &spec.pattern, cx, outer_headers, call)
            .await
    }

    /// Invokes a registered operation by its [`OperationSpec::id`] in process.
    ///
    /// Matches routes whose [`RouteOptions::operation_id`] equals `operation_id`, or falls back to
    /// matching an [`OperationSpec`] recorded via [`Router::add_operation_spec`].
    ///
    /// # Errors
    ///
    /// Returns [`CallOperationError`] if no matching route is bound, a required context is
    /// missing, or a path parameter is missing.
    pub async fn call_operation_by_id(
        &self,
        operation_id: &str,
        cx: Option<Context>,
        outer_headers: Option<&HeaderMap>,
        call: OperationCall,
    ) -> Result<OperationResult, CallOperationError> {
        if let Some(route) = self
            .inner
            .routes
            .iter()
            .find(|r| r.options.operation_id.as_deref() == Some(operation_id))
        {
            return self.invoke_route(route, cx, outer_headers, call).await;
        }
        if let Some(spec) = self
            .inner
            .operations
            .iter()
            .find(|op| op.id == operation_id)
        {
            return self
                .call_operation_spec(spec, cx, outer_headers, call)
                .await;
        }
        Err(CallOperationError::NotBound(operation_id.to_owned()))
    }

    async fn invoke_route(
        &self,
        route: &CompiledRoute,
        cx: Option<Context>,
        outer_headers: Option<&HeaderMap>,
        call: OperationCall,
    ) -> Result<OperationResult, CallOperationError> {
        let label = format!("{} {}", route.method, route.pattern);
        let needs_ctx = route.options.require_context
            || route.options.permission.is_some()
            || route.options.operators_only
            || route.options.for_resource.is_some();
        if needs_ctx && cx.is_none() {
            return Err(CallOperationError::MissingContext(label));
        }

        // Build percent-encoded raw_path and validate all required path parameters are present.
        let mut raw_path = String::new();
        let mut extracted_params = BTreeMap::new();
        if route.pattern == "/" {
            raw_path.push('/');
        } else {
            for seg in &route.segments {
                raw_path.push('/');
                if let Some(lit) = &seg.literal {
                    raw_path.push_str(lit);
                } else if let Some(name) = &seg.param {
                    let Some(val) = call.path_params.get(name) else {
                        return Err(CallOperationError::MissingPathParam {
                            operation: label,
                            param: name.clone(),
                        });
                    };
                    let encoded = utf8_percent_encode(val, NON_ALPHANUMERIC).to_string();
                    raw_path.push_str(&encoded);
                    extracted_params.insert(name.clone(), val.clone());
                }
            }
        }

        let query = if call.query.is_empty() {
            None
        } else {
            let mut ser = form_urlencoded::Serializer::new(String::new());
            for (k, v) in &call.query {
                ser.append_pair(k, v);
            }
            Some(ser.finish())
        };

        let mut req = Request::new(route.method.clone(), &raw_path);
        req.query = query;
        req.path_params = extracted_params;
        req.accept_forms = route.options.accept_forms;
        req.open_to_held_clients = route.options.open_to_held_clients;
        req.dispatcher = Some(self.clone());

        if let Some(outer) = outer_headers {
            for name in [
                "authorization",
                "user-agent",
                "x-forwarded-for",
                "x-correlation-id",
            ] {
                if let Ok(hn) = HeaderName::from_bytes(name.as_bytes()) {
                    for val in outer.get_all(&hn) {
                        req.headers.append(hn.clone(), val.clone());
                    }
                }
            }
            if let Some(inbound) = outer
                .get(CORRELATION_HEADER)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| CorrelationId::try_from(s).ok())
            {
                req.correlation_id = inbound;
            }
        }

        if let Some(ctx) = &cx {
            req.correlation_id = ctx.correlation().clone();
            if let Ok(hv) = HeaderValue::from_str(ctx.correlation().as_str()) {
                req.headers
                    .insert(HeaderName::from_static("x-correlation-id"), hv);
            }
        }

        if let Some(body) = call.body {
            req.headers
                .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
            req.body = body;
        }

        let raw_path = req.raw_path.clone();
        let correlation_id = req.correlation_id.clone();
        let resp_res: HandlerResult = async {
            let limit = route
                .options
                .max_body_bytes
                .unwrap_or(self.inner.config.max_body_bytes);
            if req.body.len() > limit {
                return Err(HttpError::payload_too_large("request body exceeds limit"));
            }

            if let Some(ctx) = cx {
                if let Some(perm) = &route.options.permission {
                    check_permission(&ctx, perm)?;
                }
                if route.options.operators_only && !ctx.is_platform_operator() {
                    return Err(HttpError::forbidden(
                        "FORBIDDEN",
                        "this is for platform operators only",
                    ));
                }
                req.set_context(ctx);
            }

            let handler = Arc::clone(&route.handler);
            let base: Next = Box::new(move |r: Request| handler(r));
            let chain = route
                .options
                .middleware
                .iter()
                .rev()
                .fold(base, |next, mw| {
                    let mw = Arc::clone(mw);
                    Box::new(move |r: Request| mw(r, next))
                });
            chain(req).await
        }
        .await;

        let resp = match resp_res {
            Ok(r) => r,
            Err(err) => {
                self.log_failure(&err, &route.method, &raw_path, &correlation_id);
                err.into_response()
            }
        };

        let status = resp.status();
        let headers = resp.headers().clone();
        let collected = resp
            .into_body()
            .collect()
            .await
            .map(|c| c.to_bytes())
            .unwrap_or_default();

        let (body, too_large) = match call.max_response_bytes {
            Some(max) if collected.len() > max => (Bytes::new(), true),
            _ => (collected, false),
        };

        Ok(OperationResult {
            status,
            headers,
            body,
            too_large,
        })
    }
    /// Dispatches one framework [`Request`] through the fixed pipeline.
    pub async fn dispatch(&self, mut req: Request) -> Response<Body> {
        let started = Instant::now();
        let method = req.method.clone();
        let raw_path = req.raw_path.clone();
        let req_headers = req.headers.clone();
        let response_headers = Arc::clone(&req.response_headers);

        // 1. Correlation ID (honor inbound valid X-Correlation-Id or generate one).
        if let Some(inbound) = req
            .headers
            .get(CORRELATION_HEADER)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| CorrelationId::try_from(s).ok())
        {
            req.correlation_id = inbound;
        }
        let corr_id = req.correlation_id.clone();

        // 2. Built-in server endpoints (/health/live, /health/ready, /metrics) bypass app global middleware.
        if let Some(resp) = self.maybe_server_endpoint(&req).await {
            return finalize_response(resp, &corr_id, &method, None, &req_headers);
        }

        // 3. CORS preflight (outside auth and application middleware).
        if let Some(cors) = &self.inner.config.cors
            && let Some(preflight) = cors.maybe_preflight(&method, &req_headers)
        {
            return finalize_response(preflight, &corr_id, &method, None, &req_headers);
        }

        // 4. Drain guard: reject new requests once draining begins.
        if let Some(drain) = &self.inner.config.drain
            && drain.is_draining()
        {
            let resp = HttpError::unavailable("server is shutting down", 5)
                .with_header("Connection", "close")
                .into_response();
            return finalize_response(
                resp,
                &corr_id,
                &method,
                self.inner.config.cors.as_ref(),
                &req_headers,
            );
        }

        // 5. Execute global middleware wrapping route matching + handler dispatch.
        let disp = self.clone();
        let core_handler: Next = Box::new(move |req: Request| {
            Box::pin(async move { dispatch_routed(&disp, req).await })
        });

        let chain = self
            .inner
            .global_middleware
            .iter()
            .rev()
            .fold(core_handler, |next, mw| {
                let mw = Arc::clone(mw);
                Box::new(move |req: Request| mw(req, next))
            });

        // A handler that panics is an uncaught failure: answered `500 INTERNAL`, never unwound
        // through the server (http contract section 5); the cause is logged, never returned.
        let mut resp = match AssertUnwindSafe(chain(req)).catch_unwind().await {
            Ok(Ok(r)) => r,
            Ok(Err(err)) => {
                self.log_failure(&err, &method, &raw_path, &corr_id);
                err.into_response()
            }
            Err(_) => {
                tracing::error!(correlation_id = %corr_id, "unhandled panic in a request handler");
                HttpError::internal().into_response()
            }
        };

        let mut headers = mem::take(
            &mut *response_headers
                .lock()
                .unwrap_or_else(PoisonError::into_inner),
        );
        if !headers.is_empty() {
            for (name, value) in resp.headers() {
                headers.append(name, value.clone());
            }
            *resp.headers_mut() = headers;
        }

        let status = resp.status().as_u16();
        let elapsed = started.elapsed();
        if let Some(metrics) = &self.inner.config.metrics {
            let status_s = status.to_string();
            if let Ok(c) = metrics.counter(
                "fw_http_requests_total",
                "Total HTTP requests handled.",
                &["method", "status"],
            ) && let Ok(s) = c.labels(&[method.as_str(), status_s.as_str()])
            {
                s.inc();
            }
            if let Ok(t) = metrics.timer(
                "fw_http_request_duration_seconds",
                "HTTP request duration in seconds.",
                &["method"],
            ) && let Ok(s) = t.labels(&[method.as_str()])
            {
                s.record(elapsed);
            }
        }

        finalize_response(
            resp,
            &corr_id,
            &method,
            self.inner.config.cors.as_ref(),
            &req_headers,
        )
    }

    async fn maybe_server_endpoint(&self, req: &Request) -> Option<Response<Body>> {
        if req.method != Method::GET && req.method != Method::HEAD {
            return None;
        }
        match req.raw_path.as_str() {
            "/health/live" if self.inner.config.health.is_some() => {
                let body = br#"{"status":"UP"}"#.to_vec();
                let resp = build_static_json(StatusCode::OK, body, &req.method);
                Some(resp)
            }
            "/health/ready" => {
                let health = self.inner.config.health.as_ref()?;
                let report = health.check().await;
                let ready = report.is_ready();
                let status = if ready {
                    StatusCode::OK
                } else {
                    StatusCode::SERVICE_UNAVAILABLE
                };
                let mut checks = serde_json::Map::new();
                for (name, res, _) in report.results() {
                    let mut entry = serde_json::Map::new();
                    match res {
                        CheckResult::Up => {
                            entry.insert(
                                "status".to_owned(),
                                serde_json::Value::String("UP".to_owned()),
                            );
                        }
                        CheckResult::Down(msg) => {
                            entry.insert(
                                "status".to_owned(),
                                serde_json::Value::String("DOWN".to_owned()),
                            );
                            entry.insert(
                                "message".to_owned(),
                                serde_json::Value::String(msg.clone()),
                            );
                        }
                        CheckResult::TimedOut => {
                            entry.insert(
                                "status".to_owned(),
                                serde_json::Value::String("DOWN".to_owned()),
                            );
                            entry.insert(
                                "message".to_owned(),
                                serde_json::Value::String("timed out".to_owned()),
                            );
                        }
                    }
                    checks.insert(name.clone(), serde_json::Value::Object(entry));
                }
                let mut root = serde_json::Map::new();
                root.insert(
                    "status".to_owned(),
                    serde_json::Value::String(if ready { "UP" } else { "DOWN" }.to_owned()),
                );
                root.insert("checks".to_owned(), serde_json::Value::Object(checks));
                let body = serde_json::to_vec(&serde_json::Value::Object(root))
                    .unwrap_or_else(|_| br#"{"status":"DOWN"}"#.to_vec());
                Some(build_static_json(status, body, &req.method))
            }
            "/metrics" => {
                let metrics = self.inner.config.metrics.as_ref()?;
                let text = prometheus_text(&metrics.snapshot());
                let bytes = text.into_bytes();
                let body = if req.method == Method::HEAD {
                    Body::empty()
                } else {
                    Body::from(bytes.clone())
                };
                Some(
                    Response::builder()
                        .status(StatusCode::OK)
                        .header(CONTENT_TYPE, PROMETHEUS_CONTENT_TYPE)
                        .header(CONTENT_LENGTH, bytes.len().to_string())
                        .body(body)
                        .unwrap_or_else(|_| Response::new(Body::empty())),
                )
            }
            _ => None,
        }
    }

    pub(crate) fn config(&self) -> &DispatcherConfig {
        &self.inner.config
    }

    pub(crate) fn with_shutdown_grace(mut self, grace: Duration) -> Self {
        // A dispatcher that is shared already keeps its own; its copy here serves.
        Arc::make_mut(&mut self.inner).config.shutdown_grace = grace;
        self
    }

    /// The largest body a request may have: its route's own limit, or the server's.
    pub(crate) fn body_limit(&self, method: &Method, raw_path: &str) -> usize {
        self.route_of(method, raw_path)
            .and_then(|route| route.options.max_body_bytes)
            .unwrap_or(self.inner.config.max_body_bytes)
    }

    fn route_of(&self, method: &Method, raw_path: &str) -> Option<&CompiledRoute> {
        let decoded = split_and_decode_segments(raw_path).ok()?;
        self.inner
            .find(method, &decoded)
            .ok()
            .map(|(route, _)| route)
    }

    /// The one line of a request that ended with a server error (http contract section 5). It
    /// names the route's pattern, never the path.
    fn log_failure(
        &self,
        err: &HttpError,
        method: &Method,
        raw_path: &str,
        correlation_id: &CorrelationId,
    ) {
        if err.status_code() < 500 || err.reported() {
            return;
        }
        let route = self
            .route_of(method, raw_path)
            .map(|route| route.pattern.as_str());
        let (code, error) = (err.code(), err.message());
        if code == "UNAVAILABLE" {
            tracing::warn!(%correlation_id, %method, route, error_code = code, error, "service unavailable");
        } else {
            tracing::error!(%correlation_id, %method, route, error_code = code, error, "request failed");
        }
    }
}

impl DispatcherInner {
    /// The route of a request with its path parameters, or the methods the path has routes for.
    fn find(
        &self,
        method: &Method,
        decoded: &[String],
    ) -> Result<(&CompiledRoute, BTreeMap<String, String>), BTreeSet<String>> {
        // A HEAD request is answered by the GET route.
        let wanted = if *method == Method::HEAD {
            &Method::GET
        } else {
            method
        };
        let mut allowed = BTreeSet::new();
        for route in &self.routes {
            if let Some(params) = route.matches(decoded) {
                if route.method == *wanted {
                    return Ok((route, params));
                }
                allowed.insert(route.method.as_str().to_owned());
                if route.method == Method::GET {
                    allowed.insert("HEAD".to_owned());
                }
            }
        }
        Err(allowed)
    }
}

async fn dispatch_routed(dispatcher: &Dispatcher, mut req: Request) -> HandlerResult {
    let inner = &dispatcher.inner;
    // Split and percent-decode path segments.
    let decoded = match split_and_decode_segments(&req.raw_path) {
        Ok(segs) => segs,
        Err(()) => {
            return Err(
                HttpError::validation("request is invalid").with_details(vec![(
                    "path".to_owned(),
                    "INVALID_ENCODING: contains an invalid percent-escape".to_owned(),
                )]),
            );
        }
    };

    let found = inner.find(&req.method, &decoded);
    if let Ok((route, params)) = found {
        if let Some(e) = req.body_error.take() {
            return Err(e);
        }
        // A request that did not come through the server has its body already.
        let limit = route
            .options
            .max_body_bytes
            .unwrap_or(inner.config.max_body_bytes);
        if req.body.len() > limit {
            return Err(HttpError::payload_too_large("request body exceeds limit"));
        }

        req.path_params = params;
        req.accept_forms = route.options.accept_forms;
        req.open_to_held_clients = route.options.open_to_held_clients;
        req.dispatcher = Some(dispatcher.clone());

        // Resolve context if required.
        let needs_ctx = route.options.require_context
            || route.options.permission.is_some()
            || route.options.operators_only
            || route.options.for_resource.is_some();
        if needs_ctx {
            let ctx = if let Some(resource) = &route.options.for_resource {
                let resolver = inner.resource_resolver.as_ref().ok_or_else(|| {
                    HttpError::unauthenticated("resource authentication is not configured")
                })?;
                let audience = ResourceAudience {
                    resource: resource.clone(),
                    accept_issuer_audience: route.options.accept_issuer_audience,
                };
                resolver.resolve_resource(&mut req, &audience).await?
            } else {
                let resolver = inner.context_resolver.as_ref().ok_or_else(|| {
                    HttpError::unauthenticated("authentication is not configured")
                })?;
                resolver(&mut req).await?
            };
            if let Some(gate) = &inner.client_gate
                && !ctx.client().is_platform()
            {
                gate.check(&ctx, route.options.open_to_held_clients).await?;
            }
            if let Some(perm) = &route.options.permission {
                check_permission(&ctx, perm)?;
            }
            if route.options.operators_only && !ctx.is_platform_operator() {
                return Err(HttpError::forbidden(
                    "FORBIDDEN",
                    "this is for platform operators only",
                ));
            }
            req.set_context(ctx);
        }

        // Run route-level middleware around the handler.
        let handler = Arc::clone(&route.handler);
        let base: Next = Box::new(move |r: Request| handler(r));
        let chain = route
            .options
            .middleware
            .iter()
            .rev()
            .fold(base, |next, mw| {
                let mw = Arc::clone(mw);
                Box::new(move |r: Request| mw(r, next))
            });
        let is_head = req.method == Method::HEAD;
        let resp = chain(req).await?;
        if is_head {
            let (parts, _) = resp.into_parts();
            return Ok(Response::from_parts(parts, Body::empty()));
        }
        return Ok(resp);
    }

    // Path matched another method -> OPTIONS or 405 Method Not Allowed.
    if let Err(mut allowed_methods) = found
        && !allowed_methods.is_empty()
    {
        allowed_methods.insert("OPTIONS".to_owned());
        let allow = allowed_methods.into_iter().collect::<Vec<_>>().join(", ");
        if req.method == Method::OPTIONS {
            return Ok(Response::builder()
                .status(StatusCode::NO_CONTENT)
                .header(ALLOW, allow)
                .body(Body::empty())
                .unwrap_or_else(|_| Response::new(Body::empty())));
        }
        return Err(HttpError::method_not_allowed(&allow));
    }

    // Fallback to mounted SPA if any.
    if let Some(spa) = &inner.spa {
        let inm = extract_if_none_match(&req.headers);
        if let Some((resp, _)) = spa.answer(&req.method, &decoded, &inm) {
            return Ok(resp);
        }
    }

    Err(HttpError::not_found("no route for this path"))
}

fn finalize_response(
    mut resp: Response<Body>,
    corr_id: &CorrelationId,
    method: &Method,
    cors: Option<&Cors>,
    req_headers: &HeaderMap,
) -> Response<Body> {
    if let Ok(hv) = HeaderValue::from_str(corr_id.as_str()) {
        resp.headers_mut()
            .insert(HeaderName::from_static("x-correlation-id"), hv);
    }
    resp.headers_mut()
        .entry(HeaderName::from_static("x-content-type-options"))
        .or_insert(HeaderValue::from_static("nosniff"));
    if let Some(c) = cors {
        c.apply_to_response(req_headers, resp.headers_mut());
    }
    if method == Method::HEAD {
        let (parts, _) = resp.into_parts();
        return Response::from_parts(parts, Body::empty());
    }
    resp
}

fn build_static_json(status: StatusCode, body: Vec<u8>, method: &Method) -> Response<Body> {
    let len = body.len().to_string();
    let payload = if method == Method::HEAD {
        Body::empty()
    } else {
        Body::from(body)
    };
    Response::builder()
        .status(status)
        .header(CONTENT_TYPE, "application/json")
        .header(CONTENT_LENGTH, len)
        .body(payload)
        .unwrap_or_else(|_| Response::new(Body::empty()))
}

fn parse_pattern(pattern: &str) -> Result<(Vec<Segment>, Vec<String>), String> {
    if !pattern.starts_with('/') {
        return Err("route pattern must start with '/'".to_owned());
    }
    if pattern == "/" {
        return Ok((
            vec![Segment {
                literal: Some(String::new()),
                param: None,
            }],
            vec![String::new()],
        ));
    }
    let mut segs = Vec::new();
    let mut raw = Vec::new();
    for part in pattern[1..].split('/') {
        raw.push(part.to_owned());
        if part.starts_with('{') && part.ends_with('}') && part.len() > 2 {
            segs.push(Segment {
                literal: None,
                param: Some(part[1..part.len() - 1].to_owned()),
            });
        } else {
            segs.push(Segment {
                literal: Some(part.to_owned()),
                param: None,
            });
        }
    }
    Ok((segs, raw))
}

fn split_and_decode_segments(raw_path: &str) -> Result<Vec<String>, ()> {
    if !raw_path.starts_with('/') {
        return Err(());
    }
    if raw_path == "/" {
        return Ok(vec![String::new()]);
    }
    let mut out = Vec::new();
    for seg in raw_path[1..].split('/') {
        // Reject malformed percent escapes such as `%ZZ` or trailing `%`.
        let bytes = seg.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == b'%' {
                if i + 2 >= bytes.len()
                    || !bytes[i + 1].is_ascii_hexdigit()
                    || !bytes[i + 2].is_ascii_hexdigit()
                {
                    return Err(());
                }
                i += 3;
            } else {
                i += 1;
            }
        }
        let decoded = percent_decode_str(seg)
            .decode_utf8()
            .map_err(|_| ())?
            .into_owned();
        out.push(decoded);
    }
    Ok(out)
}

/// In-process HTTP test client for [`Dispatcher`] (no TCP socket required).
#[derive(Clone)]
pub struct TestClient {
    dispatcher: Dispatcher,
}

/// Captured HTTP response returned by [`TestClient`].
#[derive(Debug, Clone)]
pub struct TestResponse {
    /// HTTP status code.
    pub status: u16,
    /// Response headers.
    pub headers: HeaderMap,
    /// Collected response body bytes.
    pub body: Bytes,
}

impl TestResponse {
    /// Returns the first header value by case-insensitive name.
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).and_then(|v| v.to_str().ok())
    }

    /// Returns the response body as UTF-8 text.
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }

    /// Parses the response body as JSON.
    pub fn json<T: DeserializeOwned>(&self) -> Result<T, serde_json::Error> {
        serde_json::from_slice(&self.body)
    }
}

impl TestClient {
    /// Wraps a compiled [`Dispatcher`].
    pub const fn new(dispatcher: Dispatcher) -> Self {
        Self { dispatcher }
    }

    /// Sends a [`Request`] through the dispatcher and collects the full response body.
    pub async fn send(&self, req: Request) -> TestResponse {
        let resp = self.dispatcher.dispatch(req).await;
        let status = resp.status().as_u16();
        let headers = resp.headers().clone();
        let body = resp
            .into_body()
            .collect()
            .await
            .map(|c| c.to_bytes())
            .unwrap_or_default();
        TestResponse {
            status,
            headers,
            body,
        }
    }

    /// Convenience `GET` request.
    pub async fn get(&self, uri: &str) -> TestResponse {
        self.send(Request::new(Method::GET, uri)).await
    }

    /// Convenience `POST` request with a JSON body.
    pub async fn post_json<T: serde::Serialize>(&self, uri: &str, body: &T) -> TestResponse {
        let mut req = Request::new(Method::POST, uri);
        req.headers
            .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        req.body = Bytes::from(serde_json::to_vec(body).unwrap_or_default());
        self.send(req).await
    }
}

/// Converts an `HttpError` into raw JSON envelope bytes (re-exported helper for tests).
pub fn envelope_json(code: &str, message: &str) -> Vec<u8> {
    error_envelope_bytes(code, message, &[])
}

/// Helper converting any [`ServiceError`] into an [`HttpError`] inside handlers.
pub fn map_service_error<E: ServiceError>(err: E) -> HttpError {
    HttpError::from_service_error(&err)
}

/// Standard HTTP server defaults for module registration.
pub const DEFAULT_HOST: &str = "0.0.0.0";
/// Default HTTP listen port.
pub const DEFAULT_PORT: u16 = 8080;
/// Default request timeout.
pub const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

#[cfg(test)]
mod tests {
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use serde_json::{Value, json};
    use seroni_core::{ClientId, PrincipalId};

    use super::*;
    use crate::json::json_response;
    use crate::ops::OperationBuilder;

    struct StaticResourceResolver {
        seen: Arc<Mutex<Vec<ResourceAudience>>>,
    }

    impl ResourceResolver for StaticResourceResolver {
        fn resolve_resource<'a>(
            &'a self,
            _req: &'a mut Request,
            audience: &'a ResourceAudience,
        ) -> BoxFuture<'a, Result<Context, HttpError>> {
            let seen = Arc::clone(&self.seen);
            let aud = audience.clone();
            Box::pin(async move {
                seen.lock().unwrap().push(aud);
                let cx = Context::new(ClientId::try_from("acme").unwrap())
                    .with_principal(PrincipalId::try_from("prn_AGENT").unwrap())
                    .with_permissions(vec![
                        Permission::try_from("orders:sales:order:read").unwrap(),
                    ]);
                Ok(cx)
            })
        }
    }

    #[test]
    fn for_resource_without_resource_resolver_is_a_build_problem() {
        let mut router = Router::new();
        router.route(
            Method::POST,
            "/mcp",
            Arc::new(|_req| Box::pin(async { json_response(StatusCode::OK, &json!({})) })),
            RouteOptions::new().for_resource("https://app.example/mcp"),
        );
        let errs = router.build(DispatcherConfig::default()).err().unwrap();
        assert!(
            errs.iter().any(|e| e.contains("ResourceResolver")),
            "expected ResourceResolver error, got: {errs:?}"
        );
    }

    #[tokio::test]
    async fn resource_resolver_and_client_gate_and_open_to_held_clients() {
        let seen_aud = Arc::new(Mutex::new(Vec::new()));
        let seen_gate = Arc::new(Mutex::new(Vec::<(String, bool)>::new()));
        let seen_gate_cb = Arc::clone(&seen_gate);

        let mut router = Router::new();
        router.context_resolver(Arc::new(|req: &mut Request| {
            let client_hdr = req
                .headers
                .get("x-test-client")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("acme")
                .to_owned();
            let open = req.open_to_held_clients;
            Box::pin(async move {
                let mut cx = Context::new(ClientId::try_from(client_hdr.as_str()).unwrap());
                if open {
                    cx = cx.with_principal(PrincipalId::try_from("saw-open").unwrap());
                }
                Ok(cx)
            })
        }));
        router.resource_resolver(Arc::new(StaticResourceResolver {
            seen: Arc::clone(&seen_aud),
        }));
        router.client_gate(client_gate_fn(move |cx, open_to_held| {
            let seen_gate_cb = Arc::clone(&seen_gate_cb);
            let client = cx.client().as_str().to_owned();
            Box::pin(async move {
                seen_gate_cb.lock().unwrap().push((client, open_to_held));
                if open_to_held {
                    Ok(())
                } else {
                    Err(HttpError::forbidden(
                        "CLIENT_SUSPENDED",
                        "This client is not available.",
                    ))
                }
            })
        }));

        router.route(
            Method::GET,
            "/api/normal",
            Arc::new(|req| {
                Box::pin(async move {
                    let client = req.context().unwrap().client().as_str().to_owned();
                    json_response(StatusCode::OK, &json!({ "client": client }))
                })
            }),
            RouteOptions::new().require_context(),
        );
        router.route(
            Method::GET,
            "/api/export",
            Arc::new(|req| {
                Box::pin(async move {
                    let principal = req
                        .context()
                        .unwrap()
                        .principal()
                        .map(|p| p.as_str().to_owned());
                    json_response(StatusCode::OK, &json!({ "principal": principal }))
                })
            }),
            RouteOptions::new().require_context().open_to_held_clients(),
        );
        router.route(
            Method::POST,
            "/mcp",
            Arc::new(|req| {
                Box::pin(async move {
                    let p = req
                        .context()
                        .unwrap()
                        .principal()
                        .unwrap()
                        .as_str()
                        .to_owned();
                    json_response(StatusCode::OK, &json!({ "principal": p }))
                })
            }),
            RouteOptions::new()
                .for_resource("https://app.example/mcp")
                .accept_issuer_audience(true)
                .open_to_held_clients(),
        );

        let disp = router.build(DispatcherConfig::default()).unwrap();
        let client = TestClient::new(disp);

        // Normal route blocked by client gate for held client.
        let r1 = client.get("/api/normal").await;
        assert_eq!(r1.status, 403);
        let body1: Value = r1.json().unwrap();
        assert_eq!(body1["error"], "CLIENT_SUSPENDED");

        // Route open to held clients passes gate and resolver saw open_to_held_clients=true.
        let r2 = client.get("/api/export").await;
        assert_eq!(r2.status, 200);
        let body2: Value = r2.json().unwrap();
        assert_eq!(body2["principal"], "saw-open");

        // Platform client bypasses ClientGate completely.
        let mut plat_req = Request::new(Method::GET, "/api/normal");
        plat_req
            .headers
            .insert("x-test-client", HeaderValue::from_static("_platform"));
        let r3 = client.send(plat_req).await;
        assert_eq!(r3.status, 200);

        // Resource route invokes ResourceResolver with ResourceAudience.
        let r4 = client.send(Request::new(Method::POST, "/mcp")).await;
        assert_eq!(r4.status, 200);
        let auds = seen_aud.lock().unwrap();
        assert_eq!(auds.len(), 1);
        assert_eq!(auds[0].resource, "https://app.example/mcp");
        assert!(auds[0].accept_issuer_audience);

        // Gate saw acme(false), acme(true), acme(true) — never _platform.
        let gate_calls = seen_gate.lock().unwrap();
        assert_eq!(
            *gate_calls,
            vec![
                ("acme".to_owned(), false),
                ("acme".to_owned(), true),
                ("acme".to_owned(), true),
            ]
        );
    }

    #[tokio::test]
    async fn call_operation_runs_route_middleware_permissions_and_handler_without_global_middleware()
     {
        let global_hits = Arc::new(AtomicUsize::new(0));
        let route_hits = Arc::new(AtomicUsize::new(0));
        let global_hits_mw = Arc::clone(&global_hits);
        let route_hits_mw = Arc::clone(&route_hits);

        let mut router = Router::new();
        router.use_middleware(Arc::new(move |req, next| {
            global_hits_mw.fetch_add(1, Ordering::SeqCst);
            next(req)
        }));
        router.context_resolver(Arc::new(|_req| {
            Box::pin(async {
                Ok(
                    Context::new(ClientId::try_from("acme").unwrap()).with_permissions(vec![
                        Permission::try_from("orders:sales:order:read").unwrap(),
                    ]),
                )
            })
        }));

        let spec = OperationBuilder::new("POST", "/api/orders/{id}", "updateOrder")
            .require_permission("orders:sales:order:write")
            .build();
        router.operation(
            spec.clone(),
            Arc::new(|req| {
                Box::pin(async move {
                    let id = req.path_param("id").unwrap_or("").to_owned();
                    let note = req.query_param("note").unwrap_or_default();
                    let body: Value = req.json()?;
                    json_response(
                        StatusCode::OK,
                        &json!({ "id": id, "note": note, "body": body }),
                    )
                })
            }),
            RouteOptions::new().with_middleware(Arc::new(move |req, next| {
                route_hits_mw.fetch_add(1, Ordering::SeqCst);
                next(req)
            })),
        );

        // Adapter route invoking updateOrder via Request::call_operation_by_id.
        router.route(
            Method::POST,
            "/adapter",
            Arc::new(|req| {
                Box::pin(async move {
                    let mut path_params = BTreeMap::new();
                    path_params.insert("id".to_owned(), "ord-42".to_owned());
                    let res = req
                        .call_operation_by_id(
                            "updateOrder",
                            OperationCall {
                                path_params,
                                query: vec![("note".to_owned(), "hi".to_owned())],
                                body: Some(Bytes::from_static(br#"{"qty":3}"#)),
                                max_response_bytes: None,
                            },
                        )
                        .await
                        .map_err(|e| HttpError::validation(e.to_string()))?;
                    Ok(Response::builder()
                        .status(res.status)
                        .header(CONTENT_TYPE, "application/json")
                        .body(Body::from(res.body))
                        .unwrap())
                })
            }),
            RouteOptions::new().require_context(),
        );

        let disp = router.build(DispatcherConfig::default()).unwrap();

        // Missing permission via adapter returns 403 FORBIDDEN (permission checked, route mw NOT run).
        let client = TestClient::new(disp.clone());
        let r_denied = client.send(Request::new(Method::POST, "/adapter")).await;
        assert_eq!(r_denied.status, 403);
        assert_eq!(global_hits.load(Ordering::SeqCst), 1);
        assert_eq!(route_hits.load(Ordering::SeqCst), 0);

        // Direct Dispatcher::call_operation_spec with write permission succeeds without running global mw.
        let writer_cx = Context::new(ClientId::try_from("acme").unwrap()).with_permissions(vec![
            Permission::try_from("orders:sales:order:write").unwrap(),
        ]);
        let mut path_params = BTreeMap::new();
        path_params.insert("id".to_owned(), "ord 99".to_owned());
        let res = disp
            .call_operation_spec(
                &spec,
                Some(writer_cx.clone()),
                None,
                OperationCall {
                    path_params: path_params.clone(),
                    query: vec![("note".to_owned(), "ok".to_owned())],
                    body: Some(Bytes::from_static(br#"{"qty":7}"#)),
                    max_response_bytes: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(res.status, StatusCode::OK);
        assert!(!res.too_large);
        let parsed: Value = serde_json::from_slice(&res.body).unwrap();
        assert_eq!(parsed["id"], "ord 99");
        assert_eq!(parsed["note"], "ok");
        assert_eq!(parsed["body"]["qty"], 7);
        assert_eq!(global_hits.load(Ordering::SeqCst), 1);
        assert_eq!(route_hits.load(Ordering::SeqCst), 1);

        // max_response_bytes exceeded drops body and sets too_large.
        let res_small = disp
            .call_operation_by_id(
                "updateOrder",
                Some(writer_cx.clone()),
                None,
                OperationCall {
                    path_params,
                    query: Vec::new(),
                    body: Some(Bytes::from_static(br#"{"qty":7}"#)),
                    max_response_bytes: Some(5),
                },
            )
            .await
            .unwrap();
        assert_eq!(res_small.status, StatusCode::OK);
        assert!(res_small.too_large);
        assert!(res_small.body.is_empty());

        // Missing path param returns MissingPathParam.
        let err = disp
            .call_operation_by_id(
                "updateOrder",
                Some(writer_cx),
                None,
                OperationCall::default(),
            )
            .await
            .unwrap_err();
        assert!(matches!(
            err,
            CallOperationError::MissingPathParam { ref param, .. } if param == "id"
        ));

        // Missing context returns MissingContext.
        let err = disp
            .call_operation_by_id("updateOrder", None, None, OperationCall::default())
            .await
            .unwrap_err();
        assert!(matches!(err, CallOperationError::MissingContext(_)));

        // Unknown operation returns NotBound.
        let err = disp
            .call_operation_by_id("nope", None, None, OperationCall::default())
            .await
            .unwrap_err();
        assert!(matches!(err, CallOperationError::NotBound(_)));
    }
    fn permission_router(perm: &str, held: Option<&str>) -> Router {
        let held = held.map(|h| Permission::try_from(h).unwrap());
        let mut router = Router::new();
        router.context_resolver(Arc::new(move |_req| {
            let held = held.clone();
            Box::pin(async move {
                let cx = Context::new(ClientId::try_from("acme").unwrap());
                Ok(match held {
                    Some(p) => cx.with_permissions(vec![p]),
                    None => cx,
                })
            })
        }));
        router.route(
            Method::GET,
            "/guarded",
            Arc::new(|_req| {
                Box::pin(async move { json_response(StatusCode::OK, &json!({ "ok": true })) })
            }),
            RouteOptions::new().require_permission(perm),
        );
        router
    }

    #[tokio::test]
    async fn unparseable_route_permission_is_a_startup_problem() {
        let router = permission_router("orders::write", None);
        let problems = router
            .build(DispatcherConfig::default())
            .err()
            .expect("an unparseable permission must fail the build");
        assert!(
            problems.iter().any(|p| p.contains("orders::write")),
            "{problems:?}"
        );
    }

    #[tokio::test]
    async fn valid_route_permission_is_enforced_both_ways() {
        let perm = "orders:sales:order:write";
        let held = permission_router(perm, Some(perm))
            .build(DispatcherConfig::default())
            .unwrap();
        let r = TestClient::new(held)
            .send(Request::new(Method::GET, "/guarded"))
            .await;
        assert_eq!(r.status, 200);
        let missing = permission_router(perm, None)
            .build(DispatcherConfig::default())
            .unwrap();
        let r = TestClient::new(missing)
            .send(Request::new(Method::GET, "/guarded"))
            .await;
        assert_eq!(r.status, 403);
    }

    #[test]
    fn check_permission_fails_closed_on_an_unparseable_value() {
        let cx = Context::new(ClientId::try_from("acme").unwrap());
        let err = check_permission(&cx, "orders::write").unwrap_err();
        assert_eq!(err.http_status(), StatusCode::FORBIDDEN);
    }
}
