//! Comprehensive unit and HTTP integration tests for `seroni-mcp`.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::BTreeMap;
use std::fs;
use std::process::{Command, ExitCode};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use bytes::Bytes;
use http::header::{AUTHORIZATION, CONTENT_TYPE, COOKIE};
use http::{HeaderName, HeaderValue, Method, StatusCode};
use jiff::Timestamp;
use ring::rand::SystemRandom;
use ring::signature::{RSA_PKCS1_SHA256, RsaKeyPair};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use seroni_auth::{AuthConfig, AuthService, MemorySessionStore, PlatformJwks};
use seroni_core::config::Environment;
use seroni_core::metrics::{Metrics, prometheus_text};
use seroni_core::{
    AppBuilder, AppName, BoxFuture, ClientId, Context, FixedClock, Permission, PrincipalId,
};
use seroni_http::openapi::{ApiSchema, OperationSpec};
use seroni_http::validate::{Validator, max_length, min_length, not_blank};
use seroni_http::{
    DispatcherConfig, HttpError, OperationBuilder, Request, ResourceAudience, ResourceResolver,
    RouteOptions, Router, TestClient, TestResponse, json_response, no_content_response,
};
use seroni_mcp::{
    McpConfig, McpModule, McpServer, McpTool, ProtectedResource, assert_committed,
    canonical_resource, check_committed, manifest_json,
};
use seroni_ratelimit::{
    MemoryRateLimiter, RateLimitOptions, RateLimitPolicy, principal, rate_limit_middleware,
};
use tempfile::tempdir;

// ---- Sample typed operations -------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, ApiSchema)]
struct Tag {
    label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ApiSchema)]
struct Thing {
    id: String,
    name: String,
    tags: Vec<Tag>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ApiSchema)]
struct ThingList {
    items: Vec<Thing>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ApiSchema)]
#[serde(deny_unknown_fields)]
struct CreateThingBody {
    name: String,
    tags: Vec<Tag>,
}

fn list_things_spec() -> OperationSpec {
    OperationBuilder::new("GET", "/api/things", "listThings")
        .summary("List things")
        .query_optional::<String>("status")
        .query_default::<i32>("limit", 50_i32)
        .query_list::<String>("label")
        .response::<ThingList>(200)
        .require_permission("things:thing:read")
        .build()
}

fn get_thing_spec() -> OperationSpec {
    OperationBuilder::new("GET", "/api/things/{thingId}", "getThing")
        .summary("Read a thing")
        .path_param::<String>("thingId")
        .response::<Thing>(200)
        .require_permission("things:thing:read")
        .build()
}

fn create_thing_validator() -> Validator<CreateThingBody> {
    Validator::<CreateThingBody>::builder()
        .string_field(
            "name",
            |b| b.name.as_str(),
            vec![not_blank(), min_length(1), max_length(50)],
        )
        .build()
}

fn create_thing_spec() -> OperationSpec {
    OperationBuilder::new("POST", "/api/things", "createThing")
        .summary("Create a thing")
        .body::<CreateThingBody>(Some(create_thing_validator().describe()))
        .response::<Thing>(201)
        .require_permission("things:thing:manage")
        .build()
}

fn delete_thing_spec() -> OperationSpec {
    OperationBuilder::new("DELETE", "/api/things/{thingId}", "deleteThing")
        .summary("Delete a thing")
        .path_param::<String>("thingId")
        .no_content()
        .require_permission("things:thing:manage")
        .build()
}

fn big_thing_spec() -> OperationSpec {
    OperationBuilder::new("GET", "/api/things-big", "bigThing")
        .summary("Big thing")
        .response::<Thing>(200)
        .require_permission("things:thing:read")
        .build()
}

fn public_spec() -> OperationSpec {
    OperationBuilder::new("GET", "/api/public", "publicThing")
        .response::<Thing>(200)
        .build()
}

fn operators_spec() -> OperationSpec {
    OperationBuilder::new("GET", "/api/operators", "operatorsThing")
        .response::<Thing>(200)
        .require_permission("things:admin:ops:read")
        .operators_only()
        .build()
}

fn default_tools() -> Vec<McpTool> {
    vec![
        McpTool::for_operation(
            list_things_spec(),
            "list_things",
            "List the client's things, optionally by status and label.",
        ),
        McpTool::for_operation(get_thing_spec(), "get_thing", "Read one thing by id."),
        McpTool::for_operation(
            create_thing_spec(),
            "create_thing",
            "Create a thing with a name.",
        )
        .writes(),
        McpTool::for_operation(delete_thing_spec(), "delete_thing", "Delete a thing.")
            .destructive()
            .idempotent(),
        McpTool::for_operation(big_thing_spec(), "big_thing", "Return a large thing."),
    ]
}

// ---- Test harness with fake ResourceResolver ---------------------------------------------------

#[derive(Default, Clone)]
struct RecordedCall {
    principal: String,
    correlation: String,
    auth: String,
    query: String,
}

struct TokenResourceResolver {
    tokens: BTreeMap<String, Context>,
    seen_audiences: Arc<Mutex<Vec<ResourceAudience>>>,
}

impl ResourceResolver for TokenResourceResolver {
    fn resolve_resource<'a>(
        &'a self,
        req: &'a mut Request,
        audience: &'a ResourceAudience,
    ) -> BoxFuture<'a, Result<Context, HttpError>> {
        let auth = req
            .headers
            .get(AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_owned();
        let corr = req.correlation_id.clone();
        let aud = audience.clone();
        let seen = Arc::clone(&self.seen_audiences);
        let tokens = self.tokens.clone();
        Box::pin(async move {
            seen.lock().unwrap().push(aud.clone());
            let Some(tok) = auth.strip_prefix("Bearer ") else {
                return Err(HttpError::unauthenticated("missing bearer"));
            };
            if tok == "platform" && !aud.accept_issuer_audience {
                return Err(HttpError::unauthenticated("wrong audience"));
            }
            tokens
                .get(tok)
                .cloned()
                .map(|cx| cx.with_correlation(corr))
                .ok_or_else(|| HttpError::unauthenticated("invalid token"))
        })
    }
}

fn make_context(principal_id: &str, perms: &[&str]) -> Context {
    let parsed: Vec<Permission> = perms
        .iter()
        .map(|p| Permission::try_from(*p).unwrap())
        .collect();
    Context::new(ClientId::try_from("acme").unwrap())
        .with_principal(PrincipalId::try_from(principal_id).unwrap())
        .with_permissions(parsed)
}

struct TestRig {
    client: TestClient,
    mcp: McpServer,
    last_call: Arc<Mutex<Option<RecordedCall>>>,
    seen_audiences: Arc<Mutex<Vec<ResourceAudience>>>,
    metrics: Metrics,
}

struct RigOpts {
    config: McpConfig,
    endpoint_burst: i64,
    list_rate_limit_one: bool,
    big_size: usize,
}

impl Default for RigOpts {
    fn default() -> Self {
        Self {
            config: McpConfig::new("things")
                .with_enabled(true)
                .with_public_url("https://things.example.com/mcp")
                .with_authorization_server("https://platform.example.com")
                .with_instructions("Things is a list of things.")
                .with_version("1.2.3"),
            endpoint_burst: 1000,
            list_rate_limit_one: false,
            big_size: 16,
        }
    }
}

fn build_rig(opts: RigOpts) -> TestRig {
    let metrics = Metrics::memory(1000).unwrap();
    let last_call: Arc<Mutex<Option<RecordedCall>>> = Arc::new(Mutex::new(None));
    let seen_audiences: Arc<Mutex<Vec<ResourceAudience>>> = Arc::new(Mutex::new(Vec::new()));

    let mut tokens = BTreeMap::new();
    tokens.insert(
        "all".to_owned(),
        make_context(
            "agent-all",
            &[
                "things:admin:mcp:call",
                "things:thing:read",
                "things:thing:manage",
            ],
        ),
    );
    tokens.insert(
        "reader".to_owned(),
        make_context(
            "agent-reader",
            &["things:admin:mcp:call", "things:thing:read"],
        ),
    );
    tokens.insert(
        "platform".to_owned(),
        make_context(
            "agent-platform",
            &["things:admin:mcp:call", "things:thing:read"],
        ),
    );
    tokens.insert(
        "nodoor".to_owned(),
        make_context("agent-nodoor", &["things:thing:read"]),
    );

    let mut router = Router::new();
    let ctx_tokens = tokens.clone();
    router.context_resolver(Arc::new(move |req: &mut Request| {
        let auth = req
            .headers
            .get(AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_owned();
        let map = ctx_tokens.clone();
        Box::pin(async move {
            let Some(tok) = auth.strip_prefix("Bearer ") else {
                return Err(HttpError::unauthenticated("missing bearer"));
            };
            map.get(tok)
                .cloned()
                .ok_or_else(|| HttpError::unauthenticated("invalid token"))
        })
    }));
    router.resource_resolver(Arc::new(TokenResourceResolver {
        tokens,
        seen_audiences: Arc::clone(&seen_audiences),
    }));

    // Register operations.
    let mut list_opts = RouteOptions::new();
    if opts.list_rate_limit_one {
        let pol = RateLimitPolicy::of(1, Duration::from_secs(3600)).unwrap();
        let lim = Arc::new(MemoryRateLimiter::new("list", pol, 100).unwrap());
        let mw = rate_limit_middleware(lim, principal(), RateLimitOptions::default()).unwrap();
        list_opts = list_opts.with_middleware(mw);
    }
    let rec_list = Arc::clone(&last_call);
    router.operation(
        list_things_spec(),
        Arc::new(move |req: Request| {
            let rec = Arc::clone(&rec_list);
            Box::pin(async move {
                let cx = req.context().unwrap();
                *rec.lock().unwrap() = Some(RecordedCall {
                    principal: cx
                        .principal()
                        .map(|p| p.as_str().to_owned())
                        .unwrap_or_default(),
                    correlation: req.correlation_id.as_str().to_owned(),
                    auth: req
                        .headers
                        .get(AUTHORIZATION)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_owned(),
                    query: req.query.clone().unwrap_or_default(),
                });
                if let Some(status) = req.query_param("status")
                    && status != "OPEN"
                    && status != "CLOSED"
                {
                    return Err(
                        HttpError::validation("request is invalid").with_details(vec![(
                            "status".to_owned(),
                            "INVALID: must be one of: OPEN, CLOSED".to_owned(),
                        )]),
                    );
                }
                let limit: usize = match req.query_param("limit") {
                    None => 50,
                    Some(raw) => raw.parse::<usize>().map_err(|_| {
                        HttpError::validation("request is invalid").with_details(vec![(
                            "limit".to_owned(),
                            "INVALID: must be an integer".to_owned(),
                        )])
                    })?,
                };
                let labels = req.query_param_all("label");
                let name = if labels.is_empty() {
                    "default".to_owned()
                } else {
                    labels.join("+")
                };
                let mut items = vec![
                    Thing {
                        id: "th_1".to_owned(),
                        name,
                        tags: vec![],
                    },
                    Thing {
                        id: "th_2".to_owned(),
                        name: "second".to_owned(),
                        tags: vec![],
                    },
                ];
                items.truncate(limit);
                json_response(StatusCode::OK, &ThingList { items })
            })
        }),
        list_opts,
    );

    let rec_get = Arc::clone(&last_call);
    router.operation(
        get_thing_spec(),
        Arc::new(move |req: Request| {
            let rec = Arc::clone(&rec_get);
            Box::pin(async move {
                let cx = req.context().unwrap();
                *rec.lock().unwrap() = Some(RecordedCall {
                    principal: cx
                        .principal()
                        .map(|p| p.as_str().to_owned())
                        .unwrap_or_default(),
                    correlation: req.correlation_id.as_str().to_owned(),
                    auth: req
                        .headers
                        .get(AUTHORIZATION)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_owned(),
                    query: req.query.clone().unwrap_or_default(),
                });
                let id = req.path_param("thingId").unwrap().to_owned();
                if id == "missing" {
                    return Err(HttpError::not_found("there is no such thing"));
                }
                if id == "broken" {
                    return Err(HttpError::internal());
                }
                json_response(
                    StatusCode::OK,
                    &Thing {
                        id,
                        name: "A thing".to_owned(),
                        tags: vec![Tag {
                            label: "blue".to_owned(),
                        }],
                    },
                )
            })
        }),
        RouteOptions::new(),
    );

    let rec_create = Arc::clone(&last_call);
    router.operation(
        create_thing_spec(),
        Arc::new(move |req: Request| {
            let rec = Arc::clone(&rec_create);
            Box::pin(async move {
                let cx = req.context().unwrap();
                *rec.lock().unwrap() = Some(RecordedCall {
                    principal: cx
                        .principal()
                        .map(|p| p.as_str().to_owned())
                        .unwrap_or_default(),
                    correlation: req.correlation_id.as_str().to_owned(),
                    auth: req
                        .headers
                        .get(AUTHORIZATION)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_owned(),
                    query: String::new(),
                });
                let body: CreateThingBody = req.json()?;
                let validator = create_thing_validator();
                let errs = validator.validate(&body);
                if !errs.is_empty() {
                    let details = errs
                        .into_iter()
                        .map(|e| (e.field, format!("{}: {}", e.code, e.message)))
                        .collect();
                    return Err(HttpError::validation("request is invalid").with_details(details));
                }
                json_response(
                    StatusCode::CREATED,
                    &Thing {
                        id: "th_new".to_owned(),
                        name: body.name,
                        tags: body.tags,
                    },
                )
            })
        }),
        RouteOptions::new(),
    );

    router.operation(
        delete_thing_spec(),
        Arc::new(|_req: Request| Box::pin(async move { Ok(no_content_response()) })),
        RouteOptions::new(),
    );

    let big_size = opts.big_size;
    router.operation(
        big_thing_spec(),
        Arc::new(move |_req: Request| {
            Box::pin(async move {
                json_response(
                    StatusCode::OK,
                    &Thing {
                        id: "th_big".to_owned(),
                        name: "x".repeat(big_size),
                        tags: vec![],
                    },
                )
            })
        }),
        RouteOptions::new(),
    );

    let pol = RateLimitPolicy::of(opts.endpoint_burst, Duration::from_secs(3600)).unwrap();
    let limiter = Arc::new(MemoryRateLimiter::new("mcp", pol, 1000).unwrap());

    let mcp = McpServer::builder(opts.config)
        .tools(default_tools())
        .metrics(metrics.clone())
        .rate_limiter(limiter)
        .build()
        .unwrap();
    mcp.mount(&mut router).unwrap();

    let disp = router.build(DispatcherConfig::default()).unwrap();
    TestRig {
        client: TestClient::new(disp),
        mcp,
        last_call,
        seen_audiences,
        metrics,
    }
}

impl TestRig {
    async fn send(
        &self,
        method: Method,
        path: &str,
        token: Option<&str>,
        body: &str,
        extra_headers: &[(&str, &str)],
    ) -> TestResponse {
        let mut req = Request::new(method, path);
        if let Some(tok) = token {
            req.headers.insert(
                AUTHORIZATION,
                HeaderValue::from_str(&format!("Bearer {tok}")).unwrap(),
            );
        }
        for &(k, v) in extra_headers {
            req.headers.insert(
                HeaderName::from_bytes(k.as_bytes()).unwrap(),
                HeaderValue::from_str(v).unwrap(),
            );
        }
        if !body.is_empty() {
            req.headers
                .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
            req.body = Bytes::from(body.to_owned());
        }
        self.client.send(req).await
    }

    async fn old(&self, token: &str, method: &str, params_json: &str) -> TestResponse {
        let body = if params_json.is_empty() {
            format!(r#"{{"jsonrpc":"2.0","id":1,"method":"{method}"}}"#)
        } else {
            format!(r#"{{"jsonrpc":"2.0","id":1,"method":"{method}","params":{params_json}}}"#)
        };
        self.send(Method::POST, "/mcp", Some(token), &body, &[])
            .await
    }

    async fn modern(
        &self,
        token: &str,
        method: &str,
        tool_name: Option<&str>,
        extra_params: &str,
    ) -> TestResponse {
        let meta = r#""_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}"#;
        let params = if extra_params.is_empty() {
            format!("{{{meta}}}")
        } else {
            format!("{{{extra_params},{meta}}}")
        };
        let body = format!(r#"{{"jsonrpc":"2.0","id":"a","method":"{method}","params":{params}}}"#);
        let mut hdrs = vec![
            ("Mcp-Protocol-Version", "2026-07-28"),
            ("Mcp-Method", method),
        ];
        if let Some(n) = tool_name {
            hdrs.push(("Mcp-Name", n));
        }
        self.send(Method::POST, "/mcp", Some(token), &body, &hdrs)
            .await
    }

    async fn call_tool(&self, token: &str, name: &str, args_json: &str) -> Value {
        let params = format!(r#"{{"name":"{name}","arguments":{args_json}}}"#);
        let resp = self.old(token, "tools/call", &params).await;
        assert_eq!(resp.status, 200, "tools/call status: {}", resp.text());
        let v: Value = resp.json().unwrap();
        assert!(v.get("error").is_none(), "unexpected rpc error: {v}");
        v["result"].clone()
    }
}

// ---- Startup validation tests ------------------------------------------------------------------

#[test]
fn startup_validation_enforced_even_when_disabled() {
    let bad_tools = vec![
        McpTool::for_operation(list_things_spec(), "List-Things", "x"),
        McpTool::for_operation(get_thing_spec(), "get_thing", "   "),
        McpTool::for_operation(create_thing_spec(), "create_thing", "Create."),
        McpTool::for_operation(delete_thing_spec(), "delete_thing", "Delete.").writes(),
        McpTool::for_operation(big_thing_spec(), "big_thing", "Big.").writes(),
        McpTool::for_operation(public_spec(), "public_thing", "Public."),
        McpTool::for_operation(operators_spec(), "operators_thing", "Operators."),
    ];

    let err = McpServer::builder(McpConfig::new("things").with_enabled(false))
        .tools(bad_tools)
        .build()
        .err()
        .expect("invalid tools must fail even when mcp.enabled = false");
    let text = err.to_string();
    for expected in [
        "tool 'List-Things': the name must match [a-z][a-z0-9_]{0,63}",
        "tool 'get_thing' needs a description",
        "tool 'create_thing' is over a POST operation and must be marked writes() or destructive()",
        "tool 'delete_thing' is over a DELETE operation and must be marked destructive()",
        "tool 'big_thing' is over a GET operation and cannot be marked as writing",
        "tool 'public_thing': its operation names no permission",
        "tool 'operators_thing': an operators-only operation cannot be a tool",
    ] {
        assert!(text.contains(expected), "expected {expected:?} in:\n{text}");
    }

    // Duplicate tool names and duplicate operations.
    let dup_err = McpServer::builder(McpConfig::new("things").with_enabled(false))
        .tools([
            McpTool::for_operation(list_things_spec(), "things", "List."),
            McpTool::for_operation(get_thing_spec(), "things", "Read."),
            McpTool::for_operation(list_things_spec(), "things_again", "List again."),
        ])
        .build()
        .err()
        .unwrap();
    let dup_text = dup_err.to_string();
    assert!(
        dup_text.contains("two tools are named 'things'"),
        "{dup_text}"
    );
    assert!(
        dup_text
            .contains("tool 'things_again' and tool 'things' are over one operation, listThings"),
        "{dup_text}"
    );

    // Parameter collisions: path+query same name, and param named 'body' with a body.
    let collide_op = OperationBuilder::new("POST", "/api/x/{body}", "collideOp")
        .path_param::<String>("body")
        .query_optional::<String>("body")
        .body::<CreateThingBody>(None)
        .response::<Thing>(200)
        .require_permission("things:thing:manage")
        .build();
    let col_err = McpServer::builder(McpConfig::new("things").with_enabled(false))
        .tool(McpTool::for_operation(collide_op, "collide", "Collide.").writes())
        .build()
        .err()
        .unwrap()
        .to_string();
    assert!(col_err.contains("named 'body'"), "{col_err}");
}

#[test]
fn unregistered_route_is_rejected_even_when_disabled() {
    let mcp = McpServer::builder(McpConfig::new("things").with_enabled(false))
        .tool(McpTool::for_operation(
            list_things_spec(),
            "list_things",
            "List.",
        ))
        .build()
        .unwrap();

    let mut router = Router::new();
    let err = mcp
        .mount(&mut router)
        .expect_err("unregistered route must fail mount even when disabled");
    assert!(
        err.to_string().contains("is not registered on the router"),
        "{err}"
    );
}

#[test]
fn enabled_requires_rate_limit_and_valid_urls() {
    let err = McpServer::builder(
        McpConfig::new("things")
            .with_enabled(true)
            .with_environment("production")
            .with_authorization_server("http://platform.example.com"),
    )
    .build()
    .err()
    .unwrap()
    .to_string();
    assert!(err.contains("needs a rate limit"), "{err}");
    assert!(err.contains("key 'mcp.public-url'"), "{err}");
    assert!(
        err.contains("key 'mcp.authorization-server': must be https"),
        "{err}"
    );

    // Non-resource public URL refused.
    let pol = RateLimitPolicy::of(10, Duration::from_secs(60)).unwrap();
    let lim = Arc::new(MemoryRateLimiter::new("mcp", pol, 100).unwrap());
    for bad_url in [
        "http://things.example.com/mcp",
        "https://things.example.com/{tool}",
        "https://things.example.com/mcp?x=1",
    ] {
        let err = McpServer::builder(
            McpConfig::new("things")
                .with_enabled(true)
                .with_public_url(bad_url)
                .with_authorization_server("https://platform.example.com"),
        )
        .rate_limiter(lim.clone())
        .build()
        .err()
        .unwrap()
        .to_string();
        assert!(err.contains("mcp.public-url"), "{bad_url}: {err}");
    }
}

#[tokio::test]
async fn disabled_mounts_no_routes_and_returns_empty_resource_definition() {
    let rig = build_rig(RigOpts {
        config: McpConfig::new("things").with_enabled(false),
        ..RigOpts::default()
    });
    assert!(!rig.mcp.is_enabled());
    assert_eq!(rig.mcp.resource_definition(), None);
    assert!(rig.mcp.resource_definitions().is_empty());

    let r1 = rig
        .send(
            Method::POST,
            "/mcp",
            Some("all"),
            r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#,
            &[],
        )
        .await;
    assert_eq!(r1.status, 404);
    let r2 = rig
        .send(
            Method::GET,
            "/.well-known/oauth-protected-resource",
            None,
            "",
            &[],
        )
        .await;
    assert_eq!(r2.status, 404);
}

// ---- Manifest & assert_committed ---------------------------------------------------------------

#[test]
fn manifest_json_and_assert_committed() {
    let tools = default_tools();
    let manifest = manifest_json(&tools).unwrap();
    assert!(manifest.ends_with('\n'));
    assert!(manifest.starts_with("{\n\t\"tools\": [\n"));

    let parsed: Value = serde_json::from_str(&manifest).unwrap();
    let arr = parsed["tools"].as_array().unwrap();
    assert_eq!(arr.len(), 5);

    // list_things: read-only, outputSchema with $defs (Tag, Thing sorted alphabetically)
    let list_t = &arr[0];
    assert_eq!(list_t["name"], "list_things");
    assert_eq!(list_t["title"], "List things");
    assert_eq!(list_t["inputSchema"]["additionalProperties"], false);
    assert_eq!(list_t["inputSchema"]["properties"]["limit"]["default"], 50);
    assert_eq!(
        list_t["inputSchema"]["properties"]["label"]["type"],
        "array"
    );
    assert_eq!(list_t["outputSchema"]["type"], "object");
    let defs = list_t["outputSchema"]["$defs"].as_object().unwrap();
    let def_keys: Vec<&String> = defs.keys().collect();
    assert_eq!(def_keys, vec!["Tag", "Thing"]);
    assert_eq!(
        list_t["annotations"],
        json!({
            "readOnlyHint": true,
            "destructiveHint": false,
            "idempotentHint": true,
            "openWorldHint": false,
        })
    );

    // create_thing: body under $defs with validator constraints
    let create_t = &arr[2];
    assert_eq!(
        create_t["inputSchema"]["properties"]["body"]["$ref"],
        "#/$defs/CreateThingBody"
    );
    assert_eq!(create_t["inputSchema"]["required"], json!(["body"]));
    assert_eq!(
        create_t["inputSchema"]["$defs"]["CreateThingBody"]["properties"]["name"]["maxLength"],
        50
    );
    assert_eq!(
        create_t["annotations"],
        json!({
            "readOnlyHint": false,
            "destructiveHint": false,
            "idempotentHint": false,
            "openWorldHint": false,
        })
    );

    // delete_thing: no outputSchema (204), destructive + idempotent
    let del_t = &arr[3];
    assert!(del_t.get("outputSchema").is_none());
    assert_eq!(
        del_t["annotations"],
        json!({
            "readOnlyHint": false,
            "destructiveHint": true,
            "idempotentHint": true,
            "openWorldHint": false,
        })
    );

    // check_committed / assert_committed
    let dir = tempdir().unwrap();
    let file = dir.path().join("mcp-tools.json");
    assert!(check_committed(&manifest, &file).is_err());
    fs::write(&file, &manifest).unwrap();
    assert_committed(&manifest, &file);
    fs::write(&file, "{}\n").unwrap();
    let diff_err = check_committed(&manifest, &file).unwrap_err();
    assert!(diff_err.contains("is stale"), "{diff_err}");
}

// ---- Protocol & tools/list & tools/call --------------------------------------------------------

#[tokio::test]
async fn initialize_notifications_ping_and_stateless_discover() {
    let rig = build_rig(RigOpts::default());

    // initialize (2025-06-18 echoed)
    let r = rig
        .old(
            "reader",
            "initialize",
            r#"{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}"#,
        )
        .await;
    assert_eq!(r.status, 200);
    assert!(r.header("mcp-session-id").is_none());
    assert_eq!(
        r.text(),
        r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{}},"serverInfo":{"name":"things","version":"1.2.3"},"instructions":"Things is a list of things."}}"#
    );

    // unknown requested version negotiates 2025-11-25
    let r2 = rig
        .old(
            "reader",
            "initialize",
            r#"{"protocolVersion":"2024-11-05"}"#,
        )
        .await;
    assert_eq!(
        r2.json::<Value>().unwrap()["result"]["protocolVersion"],
        "2025-11-25"
    );

    // notifications/initialized -> 202 empty
    let notif = rig
        .send(
            Method::POST,
            "/mcp",
            Some("reader"),
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
            &[],
        )
        .await;
    assert_eq!(notif.status, 202);
    assert!(notif.body.is_empty());

    // ping -> {}
    let ping = rig.old("reader", "ping", "").await;
    assert_eq!(ping.status, 200);
    assert_eq!(ping.text(), r#"{"jsonrpc":"2.0","id":1,"result":{}}"#);

    // 2026-07-28 server/discover
    let disc = rig.modern("reader", "server/discover", None, "").await;
    assert_eq!(disc.status, 200);
    let dv: Value = disc.json().unwrap();
    assert_eq!(dv["result"]["resultType"], "complete");
    assert_eq!(dv["result"]["cacheScope"], "public");
    assert_eq!(dv["result"]["ttlMs"], 300_000);
    assert_eq!(
        dv["result"]["_meta"]["io.modelcontextprotocol/serverInfo"],
        json!({"name": "things", "version": "1.2.3"})
    );

    // 2026-07-28 Base64 Mcp-Name header
    let b64_resp = rig
        .send(
            Method::POST,
            "/mcp",
            Some("reader"),
            r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_thing","arguments":{"thingId":"th_9"},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}"#,
            &[
                ("Mcp-Protocol-Version", "2026-07-28"),
                ("Mcp-Method", "tools/call"),
                ("Mcp-Name", "=?base64?Z2V0X3RoaW5n?="),
            ],
        )
        .await;
    assert_eq!(b64_resp.status, 200);
    assert_eq!(
        b64_resp.json::<Value>().unwrap()["result"]["resultType"],
        "complete"
    );

    // GET and DELETE -> 405
    for m in [Method::GET, Method::DELETE] {
        let r = rig.send(m, "/mcp", Some("all"), "", &[]).await;
        assert_eq!(r.status, 405);
    }
}

#[tokio::test]
async fn tools_list_filters_by_caller_permissions_and_rejects_cursor() {
    let rig = build_rig(RigOpts::default());

    let all: Value = rig.old("all", "tools/list", "").await.json().unwrap();
    let all_names: Vec<&str> = all["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        all_names,
        vec![
            "list_things",
            "get_thing",
            "create_thing",
            "delete_thing",
            "big_thing"
        ]
    );

    let reader: Value = rig.old("reader", "tools/list", "").await.json().unwrap();
    let reader_names: Vec<&str> = reader["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert_eq!(reader_names, vec!["list_things", "get_thing", "big_thing"]);

    let cur_resp = rig.old("all", "tools/list", r#"{"cursor":""}"#).await;
    assert_eq!(cur_resp.status, 200);
    let cur: Value = cur_resp.json().unwrap();
    assert_eq!(cur["error"]["code"], -32602);
    assert_eq!(cur["error"]["message"], "Invalid cursor");
}

#[tokio::test]
async fn tools_call_in_process_success_validation_forbidden_size_and_rate_limit() {
    let rig = build_rig(RigOpts {
        config: McpConfig::new("things")
            .with_enabled(true)
            .with_public_url("https://things.example.com/mcp")
            .with_authorization_server("https://platform.example.com")
            .with_max_result_bytes(2048),
        big_size: 4000,
        list_rate_limit_one: true,
        ..RigOpts::default()
    });

    // Path param with space + slash, correlation ID forwarded
    let r = rig
        .send(
            Method::POST,
            "/mcp",
            Some("reader"),
            r#"{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"get_thing","arguments":{"thingId":"th 1/x"}}}"#,
            &[("X-Correlation-Id", "corr-42")],
        )
        .await;
    assert_eq!(r.status, 200);
    let v: Value = r.json().unwrap();
    assert_eq!(v["id"], 7);
    assert!(v["result"].get("isError").is_none());
    let expected = r#"{"id":"th 1/x","name":"A thing","tags":[{"label":"blue"}]}"#;
    assert_eq!(v["result"]["content"][0]["text"], expected);
    assert_eq!(
        serde_json::to_string(&v["result"]["structuredContent"]).unwrap(),
        expected
    );
    let saw = rig.last_call.lock().unwrap().clone().unwrap();
    assert_eq!(saw.principal, "agent-reader");
    assert_eq!(saw.correlation, "corr-42");
    assert_eq!(saw.auth, "Bearer reader");

    // Writing tool + 204 tool
    let created = rig
        .call_tool(
            "all",
            "create_thing",
            r#"{"body":{"name":"Lamp","tags":[{"label":"new"}]}}"#,
        )
        .await;
    assert!(created.get("isError").is_none());
    assert_eq!(
        created["content"][0]["text"],
        r#"{"id":"th_new","name":"Lamp","tags":[{"label":"new"}]}"#
    );

    let deleted = rig
        .call_tool("all", "delete_thing", r#"{"thingId":"th_1"}"#)
        .await;
    assert_eq!(
        deleted["content"][0]["text"],
        "Done. The operation returned no content."
    );
    assert!(deleted.get("structuredContent").is_none());

    // Operation validation 400 -> tool error (isError: true)
    let val_err = rig
        .call_tool("all", "create_thing", r#"{"body":{"name":" ","tags":[]}}"#)
        .await;
    assert_eq!(val_err["isError"], true);
    assert!(val_err.get("structuredContent").is_none());
    assert!(
        val_err["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("NOT_BLANK")
    );

    // Adapter validation: missing body, unknown arg
    let missing_body = rig.call_tool("all", "create_thing", "{}").await;
    assert_eq!(missing_body["isError"], true);
    assert_eq!(
        missing_body["content"][0]["text"],
        r#"{"error":"VALIDATION","message":"request is invalid","details":{"body":"REQUIRED: is required"}}"#
    );

    let unknown_arg = rig
        .call_tool("all", "get_thing", r#"{"thingId":"x","extra":1}"#)
        .await;
    assert_eq!(unknown_arg["isError"], true);
    assert_eq!(
        unknown_arg["content"][0]["text"],
        r#"{"error":"VALIDATION","message":"request is invalid","details":{"extra":"UNKNOWN: the tool takes no such argument"}}"#
    );

    // Forbidden 403 for missing tool permission (answered at HTTP level, handler never runs)
    *rig.last_call.lock().unwrap() = None;
    let forb = rig
        .old(
            "reader",
            "tools/call",
            r#"{"name":"create_thing","arguments":{"body":{"name":"x","tags":[]}}}"#,
        )
        .await;
    assert_eq!(forb.status, 403);
    assert_eq!(
        forb.header("www-authenticate"),
        Some(
            r#"Bearer error="insufficient_scope", scope="things:thing:manage", resource_metadata="https://things.example.com/.well-known/oauth-protected-resource/mcp""#
        )
    );
    assert!(rig.last_call.lock().unwrap().is_none());

    // Forbidden 403 for missing door permission ({app}:admin:mcp:call)
    let nodoor = rig.old("nodoor", "tools/list", "").await;
    assert_eq!(nodoor.status, 403);
    assert_eq!(
        nodoor.header("www-authenticate"),
        Some(
            r#"Bearer error="insufficient_scope", scope="things:admin:mcp:call", resource_metadata="https://things.example.com/.well-known/oauth-protected-resource/mcp""#
        )
    );

    // Result size limit exceeded -> RESULT_TOO_LARGE
    let too_big = rig.call_tool("reader", "big_thing", "{}").await;
    assert_eq!(too_big["isError"], true);
    assert!(
        too_big["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("RESULT_TOO_LARGE")
    );

    // Operation's own rate limiter -> RATE_LIMITED + Retry after N seconds
    let first_list = rig
        .call_tool(
            "reader",
            "list_things",
            r#"{"limit":1,"label":["a b","c&d"],"status":"OPEN"}"#,
        )
        .await;
    assert!(first_list.get("isError").is_none());
    let list_saw = rig.last_call.lock().unwrap().clone().unwrap();
    assert_eq!(list_saw.query, "status=OPEN&limit=1&label=a+b&label=c%26d");
    let second_list = rig.call_tool("reader", "list_things", "{}").await;
    assert_eq!(second_list["isError"], true);
    assert!(
        second_list["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("RATE_LIMITED")
    );
    assert!(
        second_list["content"][1]["text"]
            .as_str()
            .unwrap()
            .starts_with("Retry after ")
    );

    // Metrics recorded
    let prom = prometheus_text(&rig.metrics.snapshot());
    assert!(
        prom.contains(r#"fw_mcp_tool_calls_total{outcome="ok",tool="get_thing"} 1"#)
            || prom.contains(r#"fw_mcp_tool_calls_total{tool="get_thing",outcome="ok"} 1"#),
        "{prom}"
    );
}

#[tokio::test]
async fn metadata_origin_guard_and_endpoint_rate_limit() {
    let rig = build_rig(RigOpts {
        config: McpConfig::new("things")
            .with_enabled(true)
            .with_public_url("HTTPS://Things.Example.com:443/mcp")
            .with_authorization_server("https://platform.example.com")
            .with_allowed_origins(vec!["https://agent.example.com".to_owned()]),
        endpoint_burst: 2,
        ..RigOpts::default()
    });

    // Resource sync definition is canonicalized
    assert_eq!(
        rig.mcp.resource_definition(),
        Some(ProtectedResource {
            uri: "https://things.example.com/mcp".to_owned(),
            name: "things tools".to_owned(),
        })
    );

    // RFC 9728 protected-resource metadata (both paths, unauthenticated)
    let want_md = r#"{"resource":"https://things.example.com/mcp","authorization_servers":["https://platform.example.com"],"scopes_supported":["things:admin:mcp:call","things:thing:read","things:thing:manage"],"bearer_methods_supported":["header"],"resource_name":"things"}"#;
    for path in [
        "/.well-known/oauth-protected-resource/mcp",
        "/.well-known/oauth-protected-resource",
    ] {
        let r = rig.send(Method::GET, path, None, "", &[]).await;
        assert_eq!(r.status, 200);
        assert_eq!(r.text(), want_md);
    }

    // Origin guard
    let evil = rig
        .send(
            Method::POST,
            "/mcp",
            Some("all"),
            r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#,
            &[("Origin", "https://evil.example.com")],
        )
        .await;
    assert_eq!(evil.status, 403);
    assert!(evil.text().contains("ORIGIN_NOT_ALLOWED"));

    let ok_origin = rig
        .send(
            Method::POST,
            "/mcp",
            Some("all"),
            r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#,
            &[("Origin", "https://agent.example.com")],
        )
        .await;
    assert_eq!(ok_origin.status, 200);

    // Endpoint rate limit keyed by principal (2 allowed for reader, 3rd -> 429, all unaffected)
    assert_eq!(rig.old("reader", "ping", "").await.status, 200);
    assert_eq!(rig.old("reader", "ping", "").await.status, 200);
    let limited = rig.old("reader", "ping", "").await;
    assert_eq!(limited.status, 429);
    assert!(limited.header("retry-after").is_some());
    assert_eq!(rig.old("all", "ping", "").await.status, 200);

    // ResourceResolver received canonical audience URI
    {
        let auds = rig.seen_audiences.lock().unwrap();
        assert!(
            auds.iter().all(
                |a| a.resource == "https://things.example.com/mcp" && !a.accept_issuer_audience
            )
        );
    }

    // Non-bearer requests -> 401 with WWW-Authenticate challenge
    let no_cred = rig
        .send(
            Method::POST,
            "/mcp",
            None,
            r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#,
            &[],
        )
        .await;
    assert_eq!(no_cred.status, 401);
    assert_eq!(
        no_cred.header("www-authenticate"),
        Some(
            r#"Bearer resource_metadata="https://things.example.com/.well-known/oauth-protected-resource/mcp""#
        )
    );
}

// ---- End-to-end RFC 8707 with seroni-auth ----------------------------------------------------------

const TEST_ISSUER: &str = "https://platform.example.test";
const TEST_RESOURCE: &str = "https://things.example.test/mcp";

struct TestRsaProvider {
    key: RsaKeyPair,
    rng: SystemRandom,
    now: Timestamp,
}

impl TestRsaProvider {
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
        assert!(output.status.success());
        let key = RsaKeyPair::from_pkcs8(&output.stdout)
            .or_else(|_| RsaKeyPair::from_der(&output.stdout))
            .expect("pkcs8 or pkcs1 rsa key");
        Self {
            key,
            rng: SystemRandom::new(),
            now,
        }
    }

    fn jwks(&self) -> Value {
        let (n, e) = parse_pkcs1_rsa_pub_der(self.key.public().as_ref());
        json!({
            "keys": [{
                "kty": "RSA",
                "use": "sig",
                "alg": "RS256",
                "kid": "k1",
                "n": URL_SAFE_NO_PAD.encode(n),
                "e": URL_SAFE_NO_PAD.encode(e),
            }]
        })
    }

    fn sign(&self, aud: Value, scope: &str) -> String {
        let header = json!({ "alg": "RS256", "kid": "k1", "typ": "JWT" });
        let claims = json!({
            "iss": TEST_ISSUER,
            "aud": aud,
            "sub": "prn_AGENT1",
            "type": "SERVICE",
            "token_use": "api",
            "tier": "CLIENT",
            "clients": ["clt_1:acme"],
            "scope": scope,
            "iat": self.now.as_second(),
            "exp": self.now.as_second() + 3600,
        });
        let h = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&header).unwrap());
        let c = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims).unwrap());
        let input = format!("{h}.{c}");
        let mut sig = vec![0u8; self.key.public().modulus_len()];
        self.key
            .sign(&RSA_PKCS1_SHA256, &self.rng, input.as_bytes(), &mut sig)
            .unwrap();
        format!("{input}.{}", URL_SAFE_NO_PAD.encode(sig))
    }
}

fn parse_pkcs1_rsa_pub_der(der: &[u8]) -> (&[u8], &[u8]) {
    fn read_len(b: &[u8], i: &mut usize) -> usize {
        let first = b[*i];
        *i += 1;
        if first & 0x80 == 0 {
            first as usize
        } else {
            let n = (first & 0x7f) as usize;
            let mut v = 0usize;
            for _ in 0..n {
                v = (v << 8) | (b[*i] as usize);
                *i += 1;
            }
            v
        }
    }
    let mut i = 0;
    assert_eq!(der[i], 0x30);
    i += 1;
    let _ = read_len(der, &mut i);
    assert_eq!(der[i], 0x02);
    i += 1;
    let n_len = read_len(der, &mut i);
    let mut n = &der[i..i + n_len];
    if n.first() == Some(&0) {
        n = &n[1..];
    }
    i += n_len;
    assert_eq!(der[i], 0x02);
    i += 1;
    let e_len = read_len(der, &mut i);
    let mut e = &der[i..i + e_len];
    if e.first() == Some(&0) {
        e = &e[1..];
    }
    (n, e)
}

#[tokio::test]
async fn rfc8707_for_resource_enforced_with_fw_auth() {
    let now: Timestamp = "2026-10-18T12:00:00Z".parse().unwrap();
    let provider = TestRsaProvider::new(now);
    let clock = Arc::new(FixedClock::at(now));
    let jwks = Arc::new(
        PlatformJwks::new(TEST_ISSUER, Duration::from_secs(2), clock.clone(), false).unwrap(),
    );
    jwks.load_static_jwks(&provider.jwks()).await;
    let store = Arc::new(MemorySessionStore::new(clock.clone()));
    let auth = Arc::new(AuthService::new(
        AuthConfig::new("things-app", "https://things.example.test"),
        jwks,
        store,
        clock,
    ));

    let mut router = Router::new();
    auth.mount(&mut router);
    auth.install_resolvers(&mut router);

    router.operation(
        get_thing_spec(),
        Arc::new(|req: Request| {
            Box::pin(async move {
                let id = req.path_param("thingId").unwrap().to_owned();
                json_response(
                    StatusCode::OK,
                    &Thing {
                        id,
                        name: "Auth thing".to_owned(),
                        tags: vec![],
                    },
                )
            })
        }),
        RouteOptions::new(),
    );

    let pol = RateLimitPolicy::of(100, Duration::from_secs(60)).unwrap();
    let lim = Arc::new(MemoryRateLimiter::new("mcp", pol, 100).unwrap());

    let mcp = McpServer::builder(
        McpConfig::new("things")
            .with_enabled(true)
            .with_public_url("HTTPS://Things.Example.Test:443/mcp")
            .with_authorization_server(TEST_ISSUER),
    )
    .tool(McpTool::for_operation(
        get_thing_spec(),
        "get_thing",
        "Get a thing by id.",
    ))
    .rate_limiter(lim)
    .build()
    .unwrap();
    assert_eq!(mcp.canonical_public_url(), Some(TEST_RESOURCE));
    mcp.mount(&mut router).unwrap();

    let client = TestClient::new(router.build(DispatcherConfig::default()).unwrap());

    let res_tok = provider.sign(
        json!(TEST_RESOURCE),
        "things:admin:mcp:call things:thing:read",
    );
    let issuer_tok = provider.sign(
        json!(TEST_ISSUER),
        "things:admin:mcp:call things:thing:read",
    );

    // Resource token opens POST /mcp and invokes get_thing in process!
    let mut call_req = Request::new(Method::POST, "/mcp");
    call_req.headers.insert(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {res_tok}")).unwrap(),
    );
    call_req
        .headers
        .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    call_req.body = Bytes::from_static(
        br#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_thing","arguments":{"thingId":"th_42"}}}"#,
    );
    let ok = client.send(call_req).await;
    assert_eq!(ok.status, 200, "{}", ok.text());
    let body: Value = ok.json().unwrap();
    assert_eq!(body["result"]["structuredContent"]["id"], "th_42");

    // Resource token does NOT open GET /api/things/th_42 directly!
    let mut direct_res = Request::new(Method::GET, "/api/things/th_42");
    direct_res.headers.insert(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {res_tok}")).unwrap(),
    );
    assert_eq!(client.send(direct_res).await.status, 401);

    // Platform-issuer token opens GET /api/things/th_42, NOT POST /mcp!
    let mut direct_iss = Request::new(Method::GET, "/api/things/th_42");
    direct_iss.headers.insert(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {issuer_tok}")).unwrap(),
    );
    assert_eq!(client.send(direct_iss).await.status, 200);

    let mut mcp_iss = Request::new(Method::POST, "/mcp");
    mcp_iss.headers.insert(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {issuer_tok}")).unwrap(),
    );
    mcp_iss.body = Bytes::from_static(br#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#);
    let rejected = client.send(mcp_iss).await;
    assert_eq!(rejected.status, 401);
    assert_eq!(
        rejected.header("www-authenticate"),
        Some(
            r#"Bearer resource_metadata="https://things.example.test/.well-known/oauth-protected-resource/mcp""#
        )
    );

    // Session cookie never opens /mcp
    let mut cookie_req = Request::new(Method::POST, "/mcp");
    cookie_req
        .headers
        .insert(COOKIE, HeaderValue::from_static("fw_session=abc"));
    assert_eq!(client.send(cookie_req).await.status, 401);
}

// ---- Module declaration & mcp-tools command ----------------------------------------------------

#[tokio::test]
async fn module_declares_config_and_runs_mcp_tools_command() {
    let dir = tempdir().unwrap();
    let mut app = AppBuilder::new(AppName::of("things"));
    let declared = app.module(McpModule::new([McpTool::for_operation(
        get_thing_spec(),
        "get_thing",
        "Get a thing by id.",
    )]));

    // Declaration-phase command `mcp-tools` runs without config or DB.
    let mut out = Vec::new();
    let code = app.run_declaration_command("mcp-tools", vec![], &mut out);
    assert_eq!(code, Some(ExitCode::SUCCESS));
    let printed = String::from_utf8(out).unwrap();
    assert!(printed.contains("\"name\": \"get_thing\""), "{printed}");

    // Config loading via McpModule settings
    let env = Environment::from_pairs([
        ("APP_ENV", "test"),
        ("MCP_ENABLED", "true"),
        ("MCP_PATH", "/agent-mcp"),
        ("MCP_PUBLIC_URL", "https://things.example.com/agent-mcp"),
        ("MCP_AUTHORIZATION_SERVER", "https://platform.example.com"),
        ("MCP_ACCEPT_ISSUER_AUDIENCE", "true"),
        ("MCP_MAX_RESULT_BYTES", "8192"),
        ("MCP_INSTRUCTIONS", "Use carefully."),
    ]);
    let configured = app
        .config_dir(dir.path())
        .environment(env)
        .configure()
        .await
        .unwrap();
    let cfg = McpConfig::from_config("things", configured.config(), &declared, None, None);
    assert!(cfg.enabled);
    assert_eq!(cfg.path, "/agent-mcp");
    assert_eq!(
        cfg.public_url.as_deref(),
        Some("https://things.example.com/agent-mcp")
    );
    assert!(cfg.accept_issuer_audience);
    assert_eq!(cfg.max_result_bytes, 8192);
    assert_eq!(cfg.instructions.as_deref(), Some("Use carefully."));
    assert_eq!(
        canonical_resource(cfg.public_url.as_deref().unwrap()).unwrap(),
        "https://things.example.com/agent-mcp"
    );
}
