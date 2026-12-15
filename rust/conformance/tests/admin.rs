//! Admin conformance suites:
//! - `conformance/admin/navigation.json`
//! - `conformance/admin/operators-only-area.json`
//! - `conformance/admin/config.json`
//! - `conformance/admin/partitions.json`
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use http::{HeaderValue, Method, header};
use jiff::Timestamp;
use serde_json::Value;
use seroni_admin::{
    AdminRegistry, AdminRuntime, AdminSection, PartitionKeyView, PartitionRetentionInput,
    PartitionTableStatusInput, PartitionsAdminBackend, format_iso_duration_seconds,
    project_partition_status, register_config_section, register_partitions_section,
};
use seroni_conformance::json;
use seroni_core::config::{ConfigUri, Environment, Key, Setting};
use seroni_core::health::Health;
use seroni_core::{
    AppBuilder, AppName, ApplicationCode, BoxFuture, ClientId, Context, Declarations, Module,
    ModuleId, Permission, Secret,
};
use seroni_http::{DispatcherConfig, HttpError, Request, Router, TestClient};

fn test_runtime(app: &str, env: &str) -> AdminRuntime {
    AdminRuntime {
        application: ApplicationCode::try_from(app).unwrap(),
        framework: Some("flowcatalyst-rust".to_owned()),
        environment: env.to_owned(),
        started_at: "2026-10-18T12:00:00Z".parse().unwrap(),
        health: Arc::new(Health::new(Duration::from_secs(1), [], [])),
    }
}

fn attach_header_auth(router: &mut Router) {
    router.context_resolver(Arc::new(|req| {
        let perms_hdr = req
            .headers
            .get("x-test-permissions")
            .and_then(|v| v.to_str().ok())
            .map(ToOwned::to_owned);
        let tier_hdr = req
            .headers
            .get("x-test-tier")
            .and_then(|v| v.to_str().ok())
            .map(ToOwned::to_owned);
        Box::pin(async move {
            let Some(raw) = perms_hdr else {
                return Err(HttpError::unauthenticated("not signed in"));
            };
            let perms: Vec<Permission> = raw
                .split(',')
                .filter(|s| !s.is_empty())
                .filter_map(|p| Permission::try_from(p).ok())
                .collect();
            let mut ctx = Context::new(ClientId::try_from("acme").unwrap()).with_permissions(perms);
            if let Some(t) = tier_hdr
                && !t.trim().is_empty()
            {
                ctx = ctx.with_tier(t);
            }
            Ok(ctx)
        })
    }));
}

fn req_as(method: Method, path: &str, tier: Option<&str>, perms: &[String]) -> Request {
    let mut req = Request::new(method, path);
    req.headers.insert(
        "x-test-permissions",
        HeaderValue::from_str(&perms.join(",")).unwrap(),
    );
    if let Some(t) = tier
        && !t.is_empty()
    {
        req.headers
            .insert("x-test-tier", HeaderValue::from_str(t).unwrap());
    }
    req
}

#[tokio::test]
async fn admin_navigation_conformance() {
    let doc = json("admin/navigation.json");
    let app = doc["application"].as_str().unwrap();
    let reg = AdminRegistry::new(test_runtime(app, "test"), false);
    for s in doc["sections"].as_array().unwrap() {
        let mut sec = AdminSection::new(
            s["id"].as_str().unwrap(),
            s["title"].as_str().unwrap(),
            s["path"].as_str().unwrap(),
            s["permission"].as_str().unwrap(),
        );
        if let Some(icon) = s.get("icon").and_then(Value::as_str) {
            sec = sec.with_icon(icon);
        }
        if let Some(desc) = s.get("description").and_then(Value::as_str) {
            sec = sec.with_description(desc);
        }
        reg.section(sec);
    }

    let mut router = Router::new();
    attach_header_auth(&mut router);
    reg.mount(&mut router).unwrap();
    let client = TestClient::new(router.build(DispatcherConfig::default()).unwrap());

    for case in doc["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let perms: Vec<String> = case["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_owned())
            .collect();
        let resp = client
            .send(req_as(Method::GET, "/api/admin/navigation", None, &perms))
            .await;
        let exp = &case["expect"];
        assert_eq!(
            resp.status,
            exp["status"].as_u64().unwrap() as u16,
            "{name}"
        );
        let body: Value = serde_json::from_slice(&resp.body).unwrap();
        if let Some(err_code) = exp.get("error").and_then(Value::as_str) {
            assert_eq!(body["error"].as_str().unwrap(), err_code, "{name}");
        }
        if let Some(exp_ids) = exp.get("sections").and_then(Value::as_array) {
            let got_ids: Vec<&str> = body["sections"]
                .as_array()
                .unwrap()
                .iter()
                .map(|s| s["id"].as_str().unwrap())
                .collect();
            let want_ids: Vec<&str> = exp_ids.iter().map(|v| v.as_str().unwrap()).collect();
            assert_eq!(got_ids, want_ids, "{name}");
        }
        if let Some(detail) = exp.get("sectionsDetail") {
            assert_eq!(&body["sections"], detail, "{name}");
        }
    }
}

#[tokio::test]
async fn admin_operators_only_area_conformance() {
    let doc = json("admin/operators-only-area.json");
    let app = doc["application"].as_str().unwrap();
    let reg = AdminRegistry::new(test_runtime(app, "test"), true);

    let mut router = Router::new();
    attach_header_auth(&mut router);
    reg.mount(&mut router).unwrap();
    let client = TestClient::new(router.build(DispatcherConfig::default()).unwrap());

    // Unauthenticated gets 401.
    for op in doc["operations"].as_array().unwrap() {
        let resp = client
            .send(Request::new(Method::GET, op["path"].as_str().unwrap()))
            .await;
        assert_eq!(resp.status, 401);
    }

    for case in doc["gate"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let tier = case["tier"].as_str().unwrap_or("");
        let perms: Vec<String> = case["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_owned())
            .collect();
        let allowed = case["allowed"].as_bool().unwrap();

        for op in doc["operations"].as_array().unwrap() {
            let path = op["path"].as_str().unwrap();
            let resp = client
                .send(req_as(Method::GET, path, Some(tier), &perms))
                .await;
            let body: Value = serde_json::from_slice(&resp.body).unwrap();
            if allowed {
                assert_eq!(resp.status, 200, "{name} {path}");
                if path == "/api/admin/navigation" {
                    let got: Vec<&str> = body["sections"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|s| s["id"].as_str().unwrap())
                        .collect();
                    let want: Vec<&str> = case["navigation"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|v| v.as_str().unwrap())
                        .collect();
                    assert_eq!(got, want, "{name}");
                }
            } else {
                assert_eq!(resp.status, 403, "{name} {path}");
                assert_eq!(
                    body["error"].as_str().unwrap(),
                    "FORBIDDEN",
                    "{name} {path}"
                );
                let msg = body["message"].as_str().unwrap().to_ascii_lowercase();
                match case["message"].as_str().unwrap() {
                    "permission" => {
                        assert!(msg.contains("acme:admin:console:view"), "{name}: {msg}");
                    }
                    "operators" => {
                        assert!(msg.contains("operator"), "{name}: {msg}");
                    }
                    other => panic!("unexpected message kind {other}"),
                }
            }
        }
    }
}

fn leak(s: &str) -> &'static str {
    Box::leak(s.to_owned().into_boxed_str())
}

struct DemoConfigModule {
    decls: Vec<Value>,
}

impl Module for DemoConfigModule {
    type Declared = ();

    fn id(&self) -> ModuleId {
        ModuleId::of("demo")
    }

    fn declare(self, d: &mut Declarations<'_>) -> Self::Declared {
        for decl in &self.decls {
            let key = Key::parse(leak(decl["key"].as_str().unwrap())).unwrap();
            let desc = decl
                .get("description")
                .and_then(Value::as_str)
                .map_or("", leak);
            let req = decl
                .get("required")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let def = decl.get("default").and_then(Value::as_str);

            match decl["type"].as_str().unwrap() {
                "secret" => {
                    let s = Setting::<Secret>::new(key, desc);
                    if req {
                        let _ = d.setting(s.required());
                    } else {
                        let _ = d.setting(s);
                    }
                }
                "string" => {
                    let s = Setting::<String>::new(key, desc);
                    if let Some(dv) = def {
                        let _ = d.setting(s.default(leak(dv)));
                    } else if req {
                        let _ = d.setting(s.required());
                    } else {
                        let _ = d.setting(s);
                    }
                }
                "duration" => {
                    let s = Setting::<Duration>::new(key, desc);
                    if let Some(dv) = def {
                        let secs = dv
                            .strip_suffix('s')
                            .and_then(|n| n.parse::<u64>().ok())
                            .unwrap_or(30);
                        let _ = d.setting(s.default(Duration::from_secs(secs)));
                    } else if req {
                        let _ = d.setting(s.required());
                    } else {
                        let _ = d.setting(s);
                    }
                }
                "integer" => {
                    let s = Setting::<i64>::new(key, desc);
                    if req {
                        let _ = d.setting(s.required());
                    } else {
                        let _ = d.setting(s);
                    }
                }
                "uri" => {
                    let s = Setting::<ConfigUri>::new(key, desc);
                    if req {
                        let _ = d.setting(s.required());
                    } else {
                        let _ = d.setting(s);
                    }
                }
                "list" => {
                    let _ = d.setting(Setting::<Vec<String>>::new(key, desc));
                }
                "bool" => {
                    let s = Setting::<bool>::new(key, desc);
                    if let Some(dv) = def {
                        let _ = d.setting(s.default(dv == "true"));
                    } else {
                        let _ = d.setting(s);
                    }
                }
                other => panic!("unexpected declare type {other}"),
            }
        }
    }
}

#[tokio::test]
async fn admin_config_conformance() {
    let doc = json("admin/config.json");
    let app = doc["application"].as_str().unwrap();
    let mut env_map = BTreeMap::new();
    for (k, v) in doc["environment"].as_object().unwrap() {
        env_map.insert(k.clone(), v.as_str().unwrap().to_owned());
    }
    let tmp = tempfile::tempdir().unwrap();
    let decls = doc["declare"].as_array().unwrap().clone();
    let mut app_builder = AppBuilder::new(AppName::of("acme"))
        .without_key_rules()
        .environment(Environment::from_pairs(env_map))
        .config_dir(tmp.path());
    app_builder.module(DemoConfigModule { decls });
    let configured = app_builder.configure().await.unwrap();
    let statuses = Arc::new(configured.config().statuses().to_vec());
    let reg = AdminRegistry::new(test_runtime(app, "test"), false);
    register_config_section(&reg, statuses, true);

    let mut router = Router::new();
    attach_header_auth(&mut router);
    reg.mount(&mut router).unwrap();
    let client = TestClient::new(router.build(DispatcherConfig::default()).unwrap());

    for case in doc["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let path = case["path"].as_str().unwrap();
        let perms: Vec<String> = case["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_owned())
            .collect();
        let resp = client.send(req_as(Method::GET, path, None, &perms)).await;
        let exp = &case["expect"];
        assert_eq!(
            resp.status,
            exp["status"].as_u64().unwrap() as u16,
            "{name}"
        );
        let body: Value = serde_json::from_slice(&resp.body).unwrap();
        if let Some(err_code) = exp.get("error").and_then(Value::as_str) {
            assert_eq!(body["error"].as_str().unwrap(), err_code, "{name}");
            continue;
        }
        let exp_body = &exp["body"];
        if let Some(exp_settings) = exp_body.get("settings").and_then(Value::as_array) {
            assert_eq!(
                body["environment"].as_str().unwrap(),
                exp_body["environment"].as_str().unwrap(),
                "{name}"
            );
            // Filter to demo module settings and compare every contract field except human `type`.
            let got_demo: Vec<Value> = body["settings"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|s| s["module"].as_str() == Some("demo"))
                .cloned()
                .map(strip_type_field)
                .collect();
            let want_demo: Vec<Value> =
                exp_settings.iter().cloned().map(strip_type_field).collect();
            assert_eq!(got_demo, want_demo, "{name}");
        } else {
            // Single setting endpoint GET /api/admin/config/{key}.
            assert_eq!(
                strip_type_field(body),
                strip_type_field(exp_body.clone()),
                "{name}"
            );
        }
    }
}

fn strip_type_field(mut v: Value) -> Value {
    if let Some(obj) = v.as_object_mut() {
        obj.remove("type");
    }
    v
}

struct StubPartitionsBackend {
    tables: Vec<PartitionTableStatusInput>,
}

impl PartitionsAdminBackend for StubPartitionsBackend {
    fn list_tables<'a>(
        &'a self,
    ) -> BoxFuture<'a, Result<Vec<PartitionTableStatusInput>, HttpError>> {
        let out = self.tables.clone();
        Box::pin(async move { Ok(out) })
    }

    fn run_pass<'a>(
        &'a self,
        table: Option<&'a str>,
        _actor: Option<&'a str>,
    ) -> BoxFuture<'a, Result<i32, HttpError>> {
        let count = if table.is_some() {
            1
        } else {
            i32::try_from(self.tables.len()).unwrap_or(0)
        };
        Box::pin(async move { Ok(count) })
    }

    fn ensure_range<'a>(
        &'a self,
        _table: &'a str,
        _from: Timestamp,
        _to: Timestamp,
    ) -> BoxFuture<'a, Result<i32, HttpError>> {
        Box::pin(async move { Ok(1) })
    }
}

#[tokio::test]
async fn admin_partitions_conformance() {
    let doc = json("admin/partitions.json");

    // 1. ISO-8601 durations.
    for d in doc["durations"].as_array().unwrap() {
        let secs = d["seconds"].as_f64().unwrap();
        let want = d["iso"].as_str().unwrap();
        assert_eq!(format_iso_duration_seconds(secs), want, "seconds={secs}");
    }

    // 2. Projection vectors.
    for proj in doc["projection"].as_array().unwrap() {
        let name = proj["name"].as_str().unwrap();
        let input: PartitionTableStatusInput =
            serde_json::from_value(proj["input"].clone()).unwrap();
        let (summary, table) = project_partition_status(&input);
        let got_summary = serde_json::to_value(&summary).unwrap();
        let got_table = serde_json::to_value(&table).unwrap();
        assert_eq!(got_summary, proj["expect"]["summary"], "{name}: summary");
        assert_eq!(got_table, proj["expect"]["table"], "{name}: table");
    }

    // 3. Gate & Refusals against mounted router.
    let app = doc["application"].as_str().unwrap();
    let backend = Arc::new(StubPartitionsBackend {
        tables: vec![
            PartitionTableStatusInput {
                name: "readings".to_owned(),
                database: None,
                key: PartitionKeyView {
                    kind: "ID".to_owned(),
                    column: "id".to_owned(),
                    prefix: Some("rdg".to_owned()),
                    column_type: None,
                },
                interval: "MONTH".to_owned(),
                ahead: 2,
                retention: PartitionRetentionInput {
                    kind: "KEEP".to_owned(),
                    after_seconds: None,
                    store: None,
                },
                healthy: true,
                last_pass: None,
                partitions: Vec::new(),
                detached: Vec::new(),
                strays: Vec::new(),
            },
            PartitionTableStatusInput {
                name: "samples".to_owned(),
                database: None,
                key: PartitionKeyView {
                    kind: "COLUMN".to_owned(),
                    column: "created_at".to_owned(),
                    prefix: None,
                    column_type: Some("TIMESTAMPTZ".to_owned()),
                },
                interval: "WEEK".to_owned(),
                ahead: 2,
                retention: PartitionRetentionInput {
                    kind: "KEEP".to_owned(),
                    after_seconds: None,
                    store: None,
                },
                healthy: true,
                last_pass: None,
                partitions: Vec::new(),
                detached: Vec::new(),
                strays: Vec::new(),
            },
        ],
    });
    let reg = AdminRegistry::new(test_runtime(app, "test"), false);
    register_partitions_section(&reg, backend);
    let mut router = Router::new();
    attach_header_auth(&mut router);
    reg.mount(&mut router).unwrap();
    let client = TestClient::new(router.build(DispatcherConfig::default()).unwrap());

    // Gate checks.
    for case in doc["gate"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let tier = case["tier"].as_str().unwrap_or("");
        let perms: Vec<String> = case["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_owned())
            .collect();
        let allow_view = case["view"].as_bool().unwrap();
        let allow_manage = case["manage"].as_bool().unwrap();
        let in_nav = case["navigation"].as_bool().unwrap();

        let nav_resp = client
            .send(req_as(
                Method::GET,
                "/api/admin/navigation",
                Some(tier),
                &perms,
            ))
            .await;
        assert_eq!(nav_resp.status, 200, "{name}: nav");
        let nav_body: Value = serde_json::from_slice(&nav_resp.body).unwrap();
        let has_part = nav_body["sections"]
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s["id"].as_str() == Some("partitions"));
        assert_eq!(has_part, in_nav, "{name}: navigation visibility");

        for op in doc["operations"].as_array().unwrap() {
            let method = Method::from_bytes(op["method"].as_str().unwrap().as_bytes()).unwrap();
            let path = op["path"].as_str().unwrap().replace("{table}", "readings");
            let mut req = req_as(method.clone(), &path, Some(tier), &perms);
            if method == Method::POST {
                req.headers.insert(
                    header::CONTENT_TYPE,
                    HeaderValue::from_static("application/json"),
                );
                if path.ends_with("/ensure") {
                    req.body = Bytes::from_static(
                        br#"{"from":"2026-05-01T00:00:00Z","to":"2026-06-01T00:00:00Z"}"#,
                    );
                } else {
                    req.body = Bytes::from_static(b"{}");
                }
            }
            let resp = client.send(req).await;
            let allowed = if op["permission"].as_str().unwrap() == "view" {
                allow_view
            } else {
                allow_manage
            };
            if allowed {
                assert_ne!(resp.status, 403, "{name} {path}");
            } else {
                assert_eq!(resp.status, 403, "{name} {path}");
                let body: Value = serde_json::from_slice(&resp.body).unwrap();
                assert_eq!(
                    body["error"].as_str().unwrap(),
                    "FORBIDDEN",
                    "{name} {path}"
                );
            }
        }
    }

    // Refusals.
    let op_perms = vec![
        "acme:admin:partitions:view".to_owned(),
        "acme:admin:partitions:manage".to_owned(),
    ];
    for r in doc["refusals"].as_array().unwrap() {
        let name = r["name"].as_str().unwrap();
        let method = Method::from_bytes(r["method"].as_str().unwrap().as_bytes()).unwrap();
        let path = r["path"].as_str().unwrap();
        let mut req = req_as(method, path, Some("ANCHOR"), &op_perms);
        if let Some(body) = r.get("body") {
            req.headers.insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/json"),
            );
            req.body = Bytes::from(serde_json::to_vec(body).unwrap());
        }
        let resp = client.send(req).await;
        let exp = &r["expect"];
        assert_eq!(
            resp.status,
            exp["status"].as_u64().unwrap() as u16,
            "{name}"
        );
        if let Some(code) = exp.get("error").and_then(Value::as_str) {
            let body: Value = serde_json::from_slice(&resp.body).unwrap();
            assert_eq!(body["error"].as_str().unwrap(), code, "{name}");
        }
    }
}
