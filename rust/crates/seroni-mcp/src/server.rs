//! MCP JSON-RPC 2.0 HTTP server, RFC 9728 protected-resource metadata, guard middleware, and
//! router mounting (`docs/contracts/mcp.md` §3, §4, §5).

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use http::header::{AUTHORIZATION, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_TYPE};
use http::{Method, Response, StatusCode};
use serde_json::{Map, Value};
use seroni_core::metrics::{Counter, Metrics, Timer};
use seroni_core::{Context, Permission, Problem, ServiceError, StartupError};
use seroni_http::{HandlerResult, HttpError, Middleware, Next, Request, RouteOptions, Router};
use seroni_ratelimit::{RateLimitOptions, RateLimiter, principal, rate_limit_middleware};

use crate::call::handle_tool_call;
use crate::config::{
    MAX_MAX_RESULT_BYTES, MIN_MAX_RESULT_BYTES, McpConfig, WELL_KNOWN_PROTECTED_RESOURCE,
    check_origin, check_url, is_local_env, is_valid_literal_path,
};
use crate::resource::{ProtectedResource, canonical_resource, split_canonical_origin_path};
use crate::schema::{CompiledTool, compile_tools, format_manifest};
use crate::tool::McpTool;

const REVISION_STATELESS: &str = "2026-07-28";
const REVISION_LATEST_OLD: &str = "2025-11-25";
const OLD_REVISIONS: &[&str] = &[REVISION_LATEST_OLD, "2025-06-18", "2025-03-26"];
const ALL_REVISIONS: &[&str] = &[
    REVISION_STATELESS,
    REVISION_LATEST_OLD,
    "2025-06-18",
    "2025-03-26",
];

const META_PROTOCOL_VERSION: &str = "io.modelcontextprotocol/protocolVersion";
const META_CLIENT_CAPABILITIES: &str = "io.modelcontextprotocol/clientCapabilities";
const META_SERVER_INFO: &str = "io.modelcontextprotocol/serverInfo";

const CODE_PARSE_ERROR: i32 = -32700;
const CODE_INVALID_REQUEST: i32 = -32600;
const CODE_METHOD_NOT_FOUND: i32 = -32601;
pub(crate) const CODE_INVALID_PARAMS: i32 = -32602;
pub(crate) const CODE_HEADER_MISMATCH: i32 = -32020;
const CODE_UNSUPPORTED_VERSION: i32 = -32022;

const HEADER_PROTOCOL_VERSION: &str = "mcp-protocol-version";
const HEADER_METHOD: &str = "mcp-method";
pub(crate) const HEADER_NAME: &str = "mcp-name";
const LIST_TTL_MILLIS: u64 = 300_000;

/// Builder for [`McpServer`].
pub struct McpServerBuilder {
    config: McpConfig,
    tools: Vec<McpTool>,
    rate_limit: Option<Middleware>,
    rate_limit_error: Option<String>,
    metrics: Option<Metrics>,
}

impl McpServerBuilder {
    /// Starts building an [`McpServer`] from `config`.
    #[must_use]
    pub const fn new(config: McpConfig) -> Self {
        Self {
            config,
            tools: Vec::new(),
            rate_limit: None,
            rate_limit_error: None,
            metrics: None,
        }
    }

    /// Adds a single [`McpTool`].
    #[must_use]
    pub fn tool(mut self, tool: McpTool) -> Self {
        self.tools.push(tool);
        self
    }

    /// Appends multiple [`McpTool`] declarations.
    #[must_use]
    pub fn tools(mut self, tools: impl IntoIterator<Item = McpTool>) -> Self {
        self.tools.extend(tools);
        self
    }

    /// Sets the required endpoint rate-limit middleware (e.g. built via
    /// `seroni_ratelimit::rate_limit_middleware(limiter, seroni_ratelimit::principal(), ...)`).
    #[must_use]
    pub fn rate_limit(mut self, middleware: Middleware) -> Self {
        self.rate_limit = Some(middleware);
        self.rate_limit_error = None;
        self
    }

    /// Convenience helper building a principal-keyed rate-limit middleware from `limiter`.
    #[must_use]
    pub fn rate_limiter(mut self, limiter: Arc<dyn RateLimiter>) -> Self {
        let mut opts = RateLimitOptions::default();
        if let Some(m) = &self.metrics {
            opts.metrics = Some(m.clone());
        }
        match rate_limit_middleware(limiter, principal(), opts) {
            Ok(mw) => {
                self.rate_limit = Some(mw);
                self.rate_limit_error = None;
            }
            Err(err) => {
                self.rate_limit = None;
                self.rate_limit_error = Some(err.to_string());
            }
        }
        self
    }

    /// Attaches a framework [`Metrics`] registry (`fw_mcp_requests_total`,
    /// `fw_mcp_tool_calls_total`, `fw_mcp_tool_call_duration_seconds`).
    #[must_use]
    pub fn metrics(mut self, metrics: Metrics) -> Self {
        self.metrics = Some(metrics);
        self
    }

    /// Validates all tools and configuration rules (even when `mcp.enabled = false`!) and builds
    /// the [`McpServer`].
    ///
    /// # Errors
    ///
    /// Returns [`StartupError`] collecting every validation problem at once.
    pub fn build(self) -> Result<McpServer, StartupError> {
        let mut problems: Vec<Problem> = Vec::new();
        let add = |problems: &mut Vec<Problem>, key: &str, msg: String| {
            problems.push(Problem::new(Some("mcp"), Some(key), msg));
        };

        // Always validate tools — even when mcp.enabled = false.
        let compiled_tools = match compile_tools(&self.tools) {
            Ok(specs) => specs,
            Err(tool_problems) => {
                for p in tool_problems {
                    add(&mut problems, "tools", p);
                }
                Vec::new()
            }
        };

        // Always validate path, origins, and max-result-bytes settings.
        if !is_valid_literal_path(&self.config.path) {
            add(
                &mut problems,
                "mcp.path",
                "must be literal segments such as /mcp".to_owned(),
            );
        }
        for origin in &self.config.allowed_origins {
            if let Err(msg) = check_origin(origin) {
                add(&mut problems, "mcp.allowed-origins", msg);
            }
        }
        if !(MIN_MAX_RESULT_BYTES..=MAX_MAX_RESULT_BYTES).contains(&self.config.max_result_bytes) {
            add(
                &mut problems,
                "mcp.max-result-bytes",
                format!(
                    "must be between {MIN_MAX_RESULT_BYTES} and {MAX_MAX_RESULT_BYTES}, got {}",
                    self.config.max_result_bytes
                ),
            );
        }

        if !self.config.enabled {
            if !problems.is_empty() {
                return Err(StartupError::new(problems));
            }
            let manifest = format_manifest(&compiled_tools);
            return Ok(McpServer {
                enabled: false,
                manifest,
                compiled_tools,
                runtime: None,
            });
        }

        // Enabled-only checks: rate limit, public URL, authorization server, door permission.
        if let Some(err) = self.rate_limit_error {
            add(&mut problems, "limit", format!("invalid rate limit: {err}"));
        } else if self.rate_limit.is_none() {
            add(
                &mut problems,
                "limit",
                "the MCP endpoint needs a rate limit".to_owned(),
            );
        }

        let local = is_local_env(&self.config.environment);
        let raw_public = self.config.public_url.as_deref().unwrap_or("");
        let canonical_url = if let Err(msg) = check_url(raw_public, local) {
            add(&mut problems, "mcp.public-url", msg.to_owned());
            String::new()
        } else {
            match canonical_resource(raw_public) {
                Ok(uri) => uri,
                Err(err) => {
                    add(
                        &mut problems,
                        "mcp.public-url",
                        format!(
                            "is not acceptable as a resource the platform can issue tokens for: it {}",
                            err.reason()
                        ),
                    );
                    String::new()
                }
            }
        };

        let raw_issuer = self.config.authorization_server.as_deref().unwrap_or("");
        if let Err(msg) = check_url(raw_issuer, local) {
            add(&mut problems, "mcp.authorization-server", msg.to_owned());
        }

        let door_str = format!("{}:admin:mcp:call", self.config.app_name);
        let door = match Permission::try_from(door_str.as_str()) {
            Ok(p) => Some(p),
            Err(err) => {
                add(
                    &mut problems,
                    "permission",
                    format!(
                        "the application's name cannot be the first part of a permission: {err}"
                    ),
                );
                None
            }
        };

        let mut req_counter = None;
        let mut call_counter = None;
        let mut call_timer = None;
        if let Some(reg) = &self.metrics {
            match reg.counter(
                "fw_mcp_requests_total",
                "MCP requests by method and outcome.",
                &["method", "outcome"],
            ) {
                Ok(c) => req_counter = Some(c),
                Err(e) => add(&mut problems, "metrics", e.to_string()),
            }
            match reg.counter(
                "fw_mcp_tool_calls_total",
                "MCP tool calls by tool and outcome.",
                &["tool", "outcome"],
            ) {
                Ok(c) => call_counter = Some(c),
                Err(e) => add(&mut problems, "metrics", e.to_string()),
            }
            match reg.timer(
                "fw_mcp_tool_call_duration_seconds",
                "MCP tool call duration by tool.",
                &["tool"],
            ) {
                Ok(t) => call_timer = Some(t),
                Err(e) => add(&mut problems, "metrics", e.to_string()),
            }
        }

        if !problems.is_empty() {
            return Err(StartupError::new(problems));
        }

        let Some(door_permission) = door else {
            return Err(StartupError::of(
                Some("mcp"),
                Some("permission"),
                "missing endpoint permission",
            ));
        };
        let Some(rate_limit) = self.rate_limit else {
            return Err(StartupError::of(
                Some("mcp"),
                Some("limit"),
                "the MCP endpoint needs a rate limit",
            ));
        };

        let (origin, raw_path) = split_canonical_origin_path(&canonical_url);
        let trimmed_path = raw_path.trim_end_matches('/');
        let challenge =
            format!(r#"resource_metadata="{origin}{WELL_KNOWN_PROTECTED_RESOURCE}{trimmed_path}""#);

        let mut scopes: Vec<String> = vec![door_permission.as_str().to_owned()];
        for sp in &compiled_tools {
            let p = sp.permission.as_str();
            if !scopes.iter().any(|s| s == p) {
                scopes.push(p.to_owned());
            }
        }
        let mut md = Map::new();
        md.insert("resource".to_owned(), Value::String(canonical_url.clone()));
        md.insert(
            "authorization_servers".to_owned(),
            Value::Array(vec![Value::String(raw_issuer.to_owned())]),
        );
        md.insert(
            "scopes_supported".to_owned(),
            Value::Array(scopes.into_iter().map(Value::String).collect()),
        );
        md.insert(
            "bearer_methods_supported".to_owned(),
            Value::Array(vec![Value::String("header".to_owned())]),
        );
        md.insert(
            "resource_name".to_owned(),
            Value::String(self.config.app_name.clone()),
        );
        let metadata_bytes = serde_json::to_vec(&Value::Object(md)).unwrap_or_default();

        let mut server_info_map = Map::new();
        server_info_map.insert(
            "name".to_owned(),
            Value::String(self.config.app_name.clone()),
        );
        server_info_map.insert(
            "version".to_owned(),
            Value::String(self.config.version.clone()),
        );
        let server_info = Value::Object(server_info_map);

        let mut by_name = HashMap::with_capacity(compiled_tools.len());
        for sp in &compiled_tools {
            by_name.insert(sp.tool.name.clone(), sp.clone());
        }

        let manifest = format_manifest(&compiled_tools);
        let resource_def = ProtectedResource {
            uri: canonical_url.clone(),
            name: format!("{} tools", self.config.app_name),
        };

        let inner = Arc::new(ServerInner {
            path: self.config.path,
            canonical_resource: canonical_url,
            accept_issuer_audience: self.config.accept_issuer_audience,
            allowed_origins: self.config.allowed_origins,
            max_result_bytes: self.config.max_result_bytes,
            door_permission,
            instructions: self.config.instructions.filter(|s| !s.is_empty()),
            server_info,
            challenge,
            metadata_bytes,
            specs: compiled_tools.clone(),
            by_name,
            requests: req_counter,
            calls: call_counter,
            durations: call_timer,
        });

        Ok(McpServer {
            enabled: true,
            manifest,
            compiled_tools,
            runtime: Some(EnabledRuntime {
                inner,
                rate_limit,
                resource_def,
            }),
        })
    }
}

struct EnabledRuntime {
    inner: Arc<ServerInner>,
    rate_limit: Middleware,
    resource_def: ProtectedResource,
}

/// Built MCP adapter ready to mount on an [`seroni_http::Router`], emit its `mcp-tools` manifest,
/// and expose its platform `RESOURCES` sync definition.
pub struct McpServer {
    enabled: bool,
    manifest: String,
    compiled_tools: Vec<CompiledTool>,
    runtime: Option<EnabledRuntime>,
}

impl McpServer {
    /// Starts building an [`McpServer`] from `config`.
    #[must_use]
    pub const fn builder(config: McpConfig) -> McpServerBuilder {
        McpServerBuilder::new(config)
    }

    /// Reports whether the MCP endpoint is enabled (`mcp.enabled = true`).
    #[must_use]
    pub const fn is_enabled(&self) -> bool {
        self.enabled
    }

    /// Returns the deterministic, tab-indented `mcp-tools` JSON manifest (with trailing newline).
    #[must_use]
    pub fn manifest_json(&self) -> &str {
        &self.manifest
    }

    /// Returns the canonical `mcp.public-url` when enabled, or `None` when disabled.
    #[must_use]
    pub fn canonical_public_url(&self) -> Option<&str> {
        self.runtime
            .as_ref()
            .map(|r| r.inner.canonical_resource.as_str())
    }

    /// Returns the protected resource to sync to the FlowCatalyst platform (`RESOURCES` category)
    /// when `mcp.enabled = true`, or `None` when disabled (MCP contract §4.5).
    #[must_use]
    pub fn resource_definition(&self) -> Option<ProtectedResource> {
        self.runtime.as_ref().map(|r| r.resource_def.clone())
    }

    /// Returns the protected resource list for platform `RESOURCES` sync: a single entry when
    /// enabled, empty when disabled.
    #[must_use]
    pub fn resource_definitions(&self) -> Vec<ProtectedResource> {
        self.resource_definition().into_iter().collect()
    }

    /// Validates that every tool's operation is registered on `router` (even when disabled!) and,
    /// when `mcp.enabled = true`, mounts the guard middleware, the `POST {mcp.path}` JSON-RPC
    /// endpoint (with `for_resource`, `accept_issuer_audience`, `require_permission`, and the
    /// required rate limit), and the RFC 9728 protected-resource metadata `GET` routes.
    ///
    /// # Errors
    ///
    /// Returns [`StartupError`] if any declared tool references an operation whose route is not
    /// registered on `router`.
    pub fn mount(&self, router: &mut Router) -> Result<(), StartupError> {
        let mut problems = Vec::new();
        for sp in &self.compiled_tools {
            let op = &sp.tool.operation;
            let registered = Method::from_bytes(op.method.as_bytes())
                .ok()
                .is_some_and(|m| router.has_route(&m, &op.pattern));
            if !registered {
                problems.push(Problem::new(
                    Some("mcp"),
                    Some("tools"),
                    format!(
                        "tool '{}': its operation {} {} is not registered on the router",
                        sp.tool.name, op.method, op.pattern
                    ),
                ));
            }
        }
        if !problems.is_empty() {
            return Err(StartupError::new(problems));
        }

        let Some(rt) = &self.runtime else {
            // Disabled: no routes or middleware mounted.
            return Ok(());
        };

        let inner_guard = Arc::clone(&rt.inner);
        router.use_middleware(Arc::new(move |req: Request, next: Next| {
            let inner = Arc::clone(&inner_guard);
            Box::pin(async move { guard_middleware(inner, req, next).await })
        }));

        let inner_post = Arc::clone(&rt.inner);
        router.route(
            Method::POST,
            &rt.inner.path,
            Arc::new(move |req: Request| {
                let inner = Arc::clone(&inner_post);
                Box::pin(async move { inner.serve(req).await })
            }),
            RouteOptions::new()
                .for_resource(rt.inner.canonical_resource.clone())
                .accept_issuer_audience(rt.inner.accept_issuer_audience)
                .require_permission(rt.inner.door_permission.as_str())
                .with_middleware(Arc::clone(&rt.rate_limit)),
        );

        let inner_md1 = Arc::clone(&rt.inner);
        let md_path = format!("{WELL_KNOWN_PROTECTED_RESOURCE}{}", rt.inner.path);
        router.get(
            &md_path,
            Arc::new(move |_req: Request| {
                let inner = Arc::clone(&inner_md1);
                Box::pin(async move { inner.resource_metadata() })
            }),
        );

        let inner_md2 = Arc::clone(&rt.inner);
        router.get(
            WELL_KNOWN_PROTECTED_RESOURCE,
            Arc::new(move |_req: Request| {
                let inner = Arc::clone(&inner_md2);
                Box::pin(async move { inner.resource_metadata() })
            }),
        );

        Ok(())
    }
}

pub(crate) struct ServerInner {
    pub(crate) path: String,
    pub(crate) canonical_resource: String,
    pub(crate) accept_issuer_audience: bool,
    pub(crate) allowed_origins: Vec<String>,
    pub(crate) max_result_bytes: usize,
    pub(crate) door_permission: Permission,
    pub(crate) instructions: Option<String>,
    pub(crate) server_info: Value,
    pub(crate) challenge: String,
    pub(crate) metadata_bytes: Vec<u8>,
    pub(crate) specs: Vec<CompiledTool>,
    pub(crate) by_name: HashMap<String, CompiledTool>,
    pub(crate) requests: Option<Counter>,
    pub(crate) calls: Option<Counter>,
    pub(crate) durations: Option<Timer>,
}

pub(crate) struct RpcCall {
    pub(crate) cx: Context,
    pub(crate) id: Option<Value>,
    pub(crate) params: Option<Value>,
    pub(crate) meta: Option<Map<String, Value>>,
    pub(crate) modern: bool,
}

async fn guard_middleware(inner: Arc<ServerInner>, req: Request, next: Next) -> HandlerResult {
    if req.raw_path != inner.path {
        return next(req).await;
    }

    if let Some(origin) = req.headers.get("origin").and_then(|v| v.to_str().ok())
        && !origin.is_empty()
        && !inner.allowed_origins.iter().any(|o| o == origin)
    {
        inner.inc_request("-", "refused");
        return Err(HttpError::forbidden(
            "ORIGIN_NOT_ALLOWED",
            "this origin may not call the MCP endpoint",
        ));
    }

    if req.method == Method::POST && !has_bearer(&req) {
        inner.inc_request("-", "refused");
        return Err(HttpError::unauthenticated("a bearer token is required")
            .with_header("WWW-Authenticate", format!("Bearer {}", inner.challenge)));
    }

    match next(req).await {
        Ok(resp) => Ok(resp),
        Err(err) => {
            let has_www_auth = err
                .extra_headers()
                .iter()
                .any(|(k, _)| k.eq_ignore_ascii_case("www-authenticate"));
            if err.status_code() == 401 && !has_www_auth {
                return Err(
                    err.with_header("WWW-Authenticate", format!("Bearer {}", inner.challenge))
                );
            }
            if err.status_code() == 403 && err.code() == "FORBIDDEN" && !has_www_auth {
                inner.inc_request("-", "refused");
                return Err(err.with_header(
                    "WWW-Authenticate",
                    format!(
                        r#"Bearer error="insufficient_scope", scope="{}", {}"#,
                        inner.door_permission.as_str(),
                        inner.challenge
                    ),
                ));
            }
            Err(err)
        }
    }
}

fn has_bearer(req: &Request) -> bool {
    let Some(raw) = req.headers.get(AUTHORIZATION).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let Some((scheme, token)) = raw.split_once(' ') else {
        return false;
    };
    scheme.eq_ignore_ascii_case("Bearer") && !token.trim().is_empty()
}

impl ServerInner {
    pub(crate) fn inc_request(&self, method: &str, outcome: &str) {
        if let Some(c) = &self.requests
            && let Ok(s) = c.labels(&[method, outcome])
        {
            s.inc();
        }
    }

    pub(crate) fn record_tool_call(&self, tool: &str, outcome: &str, elapsed: Duration) {
        if let Some(c) = &self.calls
            && let Ok(s) = c.labels(&[tool, outcome])
        {
            s.inc();
        }
        if let Some(t) = &self.durations
            && let Ok(s) = t.labels(&[tool])
        {
            s.record(elapsed);
        }
    }

    pub(crate) fn insufficient_scope(&self, perm: &Permission) -> HttpError {
        HttpError::forbidden(
            "FORBIDDEN",
            format!("this needs the permission {}", perm.as_str()),
        )
        .with_header(
            "WWW-Authenticate",
            format!(
                r#"Bearer error="insufficient_scope", scope="{}", {}"#,
                perm.as_str(),
                self.challenge
            ),
        )
    }

    fn resource_metadata(&self) -> HandlerResult {
        Response::builder()
            .status(StatusCode::OK)
            .header(CONTENT_TYPE, "application/json")
            .header(CONTENT_LENGTH, self.metadata_bytes.len().to_string())
            .header(CACHE_CONTROL, "public, max-age=300")
            .body(Body::from(self.metadata_bytes.clone()))
            .map_err(|_| HttpError::internal())
    }

    async fn serve(&self, req: Request) -> HandlerResult {
        let Some(cx) = req.context().cloned() else {
            return Err(HttpError::unauthenticated("a bearer token is required"));
        };
        if !cx.has_permission(&self.door_permission) {
            self.inc_request("-", "refused");
            return Err(self.insufficient_scope(&self.door_permission));
        }

        let empty_call = RpcCall {
            cx: cx.clone(),
            id: None,
            params: None,
            meta: None,
            modern: false,
        };

        let trimmed = trim_ascii_bytes(&req.body);
        if trimmed.first() == Some(&b'[') {
            return self.fail(
                &empty_call,
                "-",
                StatusCode::BAD_REQUEST,
                CODE_INVALID_REQUEST,
                "a batch is not accepted; send one message",
                None,
            );
        }

        let parsed: Value = match serde_json::from_slice(&req.body) {
            Ok(v) => v,
            Err(err) => {
                if err.is_syntax() || err.is_eof() {
                    return self.fail(
                        &empty_call,
                        "-",
                        StatusCode::BAD_REQUEST,
                        CODE_PARSE_ERROR,
                        "the body is not valid JSON",
                        None,
                    );
                }
                return self.fail(
                    &empty_call,
                    "-",
                    StatusCode::BAD_REQUEST,
                    CODE_INVALID_REQUEST,
                    "the body is not a JSON-RPC message",
                    None,
                );
            }
        };

        let Some(msg_obj) = parsed.as_object() else {
            return self.fail(
                &empty_call,
                "-",
                StatusCode::BAD_REQUEST,
                CODE_INVALID_REQUEST,
                "the body is not a JSON-RPC message",
                None,
            );
        };

        let jsonrpc_ok = msg_obj.get("jsonrpc").and_then(Value::as_str) == Some("2.0");
        let id = msg_obj.get("id").cloned();
        if !jsonrpc_ok || !is_valid_id(id.as_ref()) {
            return self.fail(
                &empty_call,
                "-",
                StatusCode::BAD_REQUEST,
                CODE_INVALID_REQUEST,
                "the body is not a JSON-RPC 2.0 message",
                None,
            );
        }

        let proto_header = req
            .headers
            .get(HEADER_PROTOCOL_VERSION)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");

        let method = match msg_obj.get("method") {
            None | Some(Value::Null) => "",
            Some(Value::String(s)) => s.as_str(),
            Some(Value::Bool(_) | Value::Number(_) | Value::Array(_) | Value::Object(_)) => {
                return self.fail(
                    &empty_call,
                    "-",
                    StatusCode::BAD_REQUEST,
                    CODE_INVALID_REQUEST,
                    "the body is not a JSON-RPC message",
                    None,
                );
            }
        };

        let mut call = RpcCall {
            cx,
            id,
            params: None,
            meta: None,
            modern: false,
        };

        if method.is_empty() {
            let has_result_or_error =
                msg_obj.contains_key("result") || msg_obj.contains_key("error");
            if !has_result_or_error || proto_header == REVISION_STATELESS {
                return self.fail(
                    &call,
                    "-",
                    StatusCode::BAD_REQUEST,
                    CODE_INVALID_REQUEST,
                    "the message has no method",
                    None,
                );
            }
            return self.accepted("notification");
        }

        if call.id.is_none() {
            return self.accepted("notification");
        }

        let label = method_label(method);

        if let Some(params_val) = msg_obj.get("params") {
            match params_val {
                Value::Object(map) => {
                    if let Some(meta_val) = map.get("_meta") {
                        match meta_val {
                            Value::Object(m) => call.meta = Some(m.clone()),
                            Value::Null => {}
                            Value::Bool(_)
                            | Value::Number(_)
                            | Value::String(_)
                            | Value::Array(_) => {
                                return self.fail(
                                    &call,
                                    label,
                                    StatusCode::OK,
                                    CODE_INVALID_PARAMS,
                                    "params must be an object",
                                    None,
                                );
                            }
                        }
                    }
                    call.params = Some(params_val.clone());
                }
                Value::Null => {}
                Value::Bool(_) | Value::Number(_) | Value::String(_) | Value::Array(_) => {
                    return self.fail(
                        &call,
                        label,
                        StatusCode::OK,
                        CODE_INVALID_PARAMS,
                        "params must be an object",
                        None,
                    );
                }
            }
        }

        call.modern = method != "initialize"
            && call
                .meta
                .as_ref()
                .is_some_and(|m| m.contains_key(META_PROTOCOL_VERSION));

        if call.modern {
            if let Some(err_resp) = self.check_modern(&req, &call, method, label, proto_header) {
                return err_resp;
            }
        } else if !proto_header.is_empty() && !ALL_REVISIONS.contains(&proto_header) {
            return self.fail(
                &call,
                label,
                StatusCode::BAD_REQUEST,
                CODE_INVALID_REQUEST,
                "Unsupported protocol version",
                Some(supported_data(proto_header)),
            );
        }

        match method {
            "server/discover" if call.modern => self.discover(&call),
            "initialize" => self.initialize(&call),
            "ping" if !call.modern => self.reply(&call, label, Value::Object(Map::new())),
            "tools/list" => self.list_tools(&call),
            "tools/call" => handle_tool_call(self, &req, &call).await,
            _ => {
                let status = if call.modern {
                    StatusCode::NOT_FOUND
                } else {
                    StatusCode::OK
                };
                self.fail(
                    &call,
                    label,
                    status,
                    CODE_METHOD_NOT_FOUND,
                    "Method not found",
                    None,
                )
            }
        }
    }

    fn check_modern(
        &self,
        req: &Request,
        call: &RpcCall,
        method: &str,
        label: &str,
        proto_header: &str,
    ) -> Option<HandlerResult> {
        let meta = call.meta.as_ref()?;
        let version = meta
            .get(META_PROTOCOL_VERSION)
            .and_then(Value::as_str)
            .unwrap_or("");
        if proto_header.is_empty() || proto_header != version {
            return Some(self.fail(
                call,
                label,
                StatusCode::BAD_REQUEST,
                CODE_HEADER_MISMATCH,
                "the MCP-Protocol-Version header does not match the request's protocol version",
                None,
            ));
        }
        if version != REVISION_STATELESS {
            return Some(self.fail(
                call,
                label,
                StatusCode::BAD_REQUEST,
                CODE_UNSUPPORTED_VERSION,
                "Unsupported protocol version",
                Some(supported_data(version)),
            ));
        }
        let method_hdr = req
            .headers
            .get(HEADER_METHOD)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if method_hdr != method {
            return Some(self.fail(
                call,
                label,
                StatusCode::BAD_REQUEST,
                CODE_HEADER_MISMATCH,
                "the Mcp-Method header does not match the request's method",
                None,
            ));
        }
        if !meta.contains_key(META_CLIENT_CAPABILITIES) {
            return Some(self.fail(
                call,
                label,
                StatusCode::BAD_REQUEST,
                CODE_INVALID_PARAMS,
                &format!("Missing {META_CLIENT_CAPABILITIES}"),
                None,
            ));
        }
        None
    }

    fn discover(&self, call: &RpcCall) -> HandlerResult {
        let mut o = Map::new();
        o.insert(
            "supportedVersions".to_owned(),
            Value::Array(
                ALL_REVISIONS
                    .iter()
                    .map(|&v| Value::String(v.to_owned()))
                    .collect(),
            ),
        );
        o.insert("capabilities".to_owned(), tools_capability());
        if let Some(instr) = &self.instructions {
            o.insert("instructions".to_owned(), Value::String(instr.clone()));
        }
        o.insert("ttlMs".to_owned(), Value::Number(LIST_TTL_MILLIS.into()));
        o.insert("cacheScope".to_owned(), Value::String("public".to_owned()));
        self.result(call, "server/discover", o)
    }

    fn initialize(&self, call: &RpcCall) -> HandlerResult {
        let requested = call
            .params
            .as_ref()
            .and_then(Value::as_object)
            .and_then(|m| m.get("protocolVersion"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let version = if OLD_REVISIONS.contains(&requested) {
            requested
        } else {
            REVISION_LATEST_OLD
        };
        let mut o = Map::new();
        o.insert(
            "protocolVersion".to_owned(),
            Value::String(version.to_owned()),
        );
        o.insert("capabilities".to_owned(), tools_capability());
        o.insert("serverInfo".to_owned(), self.server_info.clone());
        if let Some(instr) = &self.instructions {
            o.insert("instructions".to_owned(), Value::String(instr.clone()));
        }
        self.reply(call, "initialize", Value::Object(o))
    }

    fn list_tools(&self, call: &RpcCall) -> HandlerResult {
        if let Some(params) = call.params.as_ref().and_then(Value::as_object)
            && let Some(cursor) = params.get("cursor")
            && !cursor.is_null()
        {
            return self.fail(
                call,
                "tools/list",
                StatusCode::OK,
                CODE_INVALID_PARAMS,
                "Invalid cursor",
                None,
            );
        }

        let visible: Vec<Value> = self
            .specs
            .iter()
            .filter(|sp| call.cx.has_permission(&sp.permission))
            .map(|sp| sp.listed.clone())
            .collect();

        let mut o = Map::new();
        o.insert("tools".to_owned(), Value::Array(visible));
        if call.modern {
            o.insert("ttlMs".to_owned(), Value::Number(LIST_TTL_MILLIS.into()));
            o.insert("cacheScope".to_owned(), Value::String("private".to_owned()));
        }
        self.result(call, "tools/list", o)
    }

    pub(crate) fn result(
        &self,
        call: &RpcCall,
        label: &str,
        mut body: Map<String, Value>,
    ) -> HandlerResult {
        if !call.modern {
            return self.reply(call, label, Value::Object(body));
        }
        let mut full = Map::new();
        full.insert(
            "resultType".to_owned(),
            Value::String("complete".to_owned()),
        );
        full.append(&mut body);
        let mut meta = Map::new();
        meta.insert(META_SERVER_INFO.to_owned(), self.server_info.clone());
        full.insert("_meta".to_owned(), Value::Object(meta));
        self.reply(call, label, Value::Object(full))
    }

    fn reply(&self, call: &RpcCall, label: &str, result: Value) -> HandlerResult {
        self.inc_request(label, "ok");
        let mut env = Map::new();
        env.insert("jsonrpc".to_owned(), Value::String("2.0".to_owned()));
        env.insert("id".to_owned(), call.id.clone().unwrap_or(Value::Null));
        env.insert("result".to_owned(), result);
        write_json_response(StatusCode::OK, &Value::Object(env))
    }

    pub(crate) fn fail(
        &self,
        call: &RpcCall,
        label: &str,
        status: StatusCode,
        code: i32,
        message: &str,
        data: Option<Value>,
    ) -> HandlerResult {
        self.inc_request(label, "error");
        let mut err_obj = Map::new();
        err_obj.insert("code".to_owned(), Value::Number(code.into()));
        err_obj.insert("message".to_owned(), Value::String(message.to_owned()));
        if let Some(d) = data {
            err_obj.insert("data".to_owned(), d);
        }
        let mut env = Map::new();
        env.insert("jsonrpc".to_owned(), Value::String("2.0".to_owned()));
        let id = match &call.id {
            Some(v) if is_valid_id(Some(v)) => v.clone(),
            _ => Value::Null,
        };
        env.insert("id".to_owned(), id);
        env.insert("error".to_owned(), Value::Object(err_obj));
        write_json_response(status, &Value::Object(env))
    }

    fn accepted(&self, label: &str) -> HandlerResult {
        self.inc_request(label, "ok");
        Response::builder()
            .status(StatusCode::ACCEPTED)
            .body(Body::empty())
            .map_err(|_| HttpError::internal())
    }
}

fn tools_capability() -> Value {
    let mut cap = Map::new();
    cap.insert("tools".to_owned(), Value::Object(Map::new()));
    Value::Object(cap)
}

fn supported_data(requested: &str) -> Value {
    let mut o = Map::new();
    o.insert(
        "supported".to_owned(),
        Value::Array(
            ALL_REVISIONS
                .iter()
                .map(|&v| Value::String(v.to_owned()))
                .collect(),
        ),
    );
    o.insert("requested".to_owned(), Value::String(clip(requested, 32)));
    Value::Object(o)
}

fn write_json_response(status: StatusCode, value: &Value) -> HandlerResult {
    let body = serde_json::to_vec(value).map_err(|_| HttpError::internal())?;
    Response::builder()
        .status(status)
        .header(CONTENT_TYPE, "application/json")
        .header(CONTENT_LENGTH, body.len().to_string())
        .body(Body::from(body))
        .map_err(|_| HttpError::internal())
}

const fn is_valid_id(id: Option<&Value>) -> bool {
    match id {
        None | Some(Value::String(_) | Value::Number(_)) => true,
        Some(Value::Null | Value::Bool(_) | Value::Array(_) | Value::Object(_)) => false,
    }
}

fn method_label(method: &str) -> &'static str {
    match method {
        "server/discover" => "server/discover",
        "initialize" => "initialize",
        "ping" => "ping",
        "tools/list" => "tools/list",
        "tools/call" => "tools/call",
        _ => "other",
    }
}

fn trim_ascii_bytes(mut bytes: &[u8]) -> &[u8] {
    while let Some(first) = bytes.first() {
        if first.is_ascii_whitespace() {
            bytes = &bytes[1..];
        } else {
            break;
        }
    }
    bytes
}

pub(crate) fn clip(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

pub(crate) fn header_value(v: &str) -> String {
    if let Some(rest) = v.strip_prefix("=?base64?")
        && let Some(enc) = rest.strip_suffix("?=")
        && let Ok(bytes) = BASE64_STANDARD.decode(enc)
        && let Ok(decoded) = String::from_utf8(bytes)
    {
        return decoded;
    }
    v.to_owned()
}
