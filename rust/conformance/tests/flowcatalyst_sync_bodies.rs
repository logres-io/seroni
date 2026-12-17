//! Definition-sync request conformance: `conformance/flowcatalyst/sync-bodies.json`.
//!
//! For each case the definitions are declared with the real `seroni-logres` declaring API from the
//! vector's neutral input, the real sync runs against a stand-in platform that records method,
//! path, query and body, and the requests are compared with `expect.requests` as a set keyed by
//! method and path, plus the `expect.order` pairs. The test fails on an empty `cases`, on an input
//! member it cannot declare, and on a request the vector does not list.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router as AxumRouter;
use axum::body::{Body, to_bytes};
use axum::response::Response;
use http::{StatusCode, header};
use serde_json::{Map, Value, json as json_val};
use seroni_conformance::json;
use seroni_core::{ApplicationCode, FixedClock, PrincipalId, Secret};
use seroni_logres::{
    CatalogConfig, Definitions, DeliveryMode, DispatchPoolDef, JobTargetConfig, PlatformClient,
    PlatformConfig, ProcessDef, RoleDef, ScheduledJobDef, SubscriptionDef, SyncMode, sync,
};
use tokio::net::TcpListener;

/// The members of a JSON object, each consumed once; whatever is left over is an input the
/// runner cannot declare.
struct Members<'a> {
    what: String,
    map: &'a Map<String, Value>,
    taken: BTreeSet<String>,
}

impl<'a> Members<'a> {
    fn new(what: impl Into<String>, v: &'a Value) -> Self {
        Self {
            what: what.into(),
            map: v.as_object().unwrap_or_else(|| panic!("not an object")),
            taken: BTreeSet::new(),
        }
    }
    fn get(&mut self, k: &str) -> Option<&'a Value> {
        self.taken.insert(k.to_owned());
        self.map.get(k)
    }
    fn str(&mut self, k: &str) -> Option<&'a str> {
        self.get(k).map(|v| {
            v.as_str()
                .unwrap_or_else(|| panic!("{}.{k} is not a string", self.what))
        })
    }
    fn must(&mut self, k: &str) -> &'a str {
        self.str(k)
            .unwrap_or_else(|| panic!("{} lacks {k}", self.what))
    }
    fn uint(&mut self, k: &str) -> Option<u32> {
        self.get(k)
            .map(|v| u32::try_from(v.as_u64().unwrap()).unwrap())
    }
    fn boolean(&mut self, k: &str) -> Option<bool> {
        self.get(k).map(|v| v.as_bool().unwrap())
    }
    fn strings(&mut self, k: &str) -> Option<Vec<String>> {
        self.get(k).map(|v| {
            v.as_array()
                .unwrap()
                .iter()
                .map(|s| s.as_str().unwrap().to_owned())
                .collect()
        })
    }
    fn end(self) {
        for k in self.map.keys() {
            assert!(
                self.taken.contains(k),
                "{}: the input member '{k}' cannot be declared by the Rust declaring API",
                self.what
            );
        }
    }
}

fn items<'a>(defs: &mut Members<'a>, key: &str) -> Vec<&'a Value> {
    defs.get(key)
        .map(|v| v.as_array().unwrap().iter().collect())
        .unwrap_or_default()
}

type Recorded = Arc<Mutex<Vec<(String, String, String, Value)>>>;

async fn start_platform() -> (String, Recorded) {
    let recorded: Recorded = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&recorded);
    let app = AxumRouter::new().fallback(move |req: http::Request<Body>| {
        let seen = Arc::clone(&seen);
        async move {
            let (parts, body) = req.into_parts();
            let bytes = to_bytes(body, 1 << 20).await.unwrap();
            let parsed: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
            seen.lock().unwrap().push((
                parts.method.as_str().to_owned(),
                parts.uri.path().to_owned(),
                parts.uri.query().unwrap_or("").to_owned(),
                parsed,
            ));
            let answer = serde_json::to_vec(&json_val!({
                "created": 0, "updated": 0, "deleted": 0,
                "syncedCodes": [], "archived": []
            }))
            .unwrap();
            let mut resp = Response::new(Body::from(answer));
            *resp.status_mut() = StatusCode::OK;
            resp.headers_mut().insert(
                header::CONTENT_TYPE,
                header::HeaderValue::from_static("application/json"),
            );
            resp
        }
    });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });
    (format!("http://{addr}"), recorded)
}

/// Declares the neutral `definitions` with the real declaring API.
fn declare(defs: &mut Definitions, input: &Value) {
    let mut d = Members::new("definitions", input);
    let mut module = defs.module("app");
    for p in items(&mut d, "permissions") {
        let mut m = Members::new("permission", p);
        module = module.permission(m.must("code"), m.must("description"));
        m.end();
    }
    for r in items(&mut d, "roles") {
        let mut m = Members::new("role", r);
        let mut role = RoleDef::new(m.must("name"), m.strings("permissions").unwrap_or_default());
        if let Some(v) = m.str("displayName") {
            role = role.with_display_name(v);
        }
        if let Some(v) = m.str("description") {
            role = role.with_description(v);
        }
        if m.boolean("clientManaged") == Some(true) {
            role = role.with_client_managed();
        }
        module = module.role(role);
        m.end();
    }
    for e in items(&mut d, "eventTypes") {
        let mut m = Members::new("eventType", e);
        module = module.event_type(
            m.must("code"),
            m.must("name"),
            m.str("description").unwrap_or(""),
        );
        m.end();
    }
    for c in items(&mut d, "connections") {
        let mut m = Members::new("connection", c);
        module = module.connection_described(
            m.must("code"),
            m.must("name"),
            m.str("description").unwrap_or(""),
        );
        m.end();
    }
    for p in items(&mut d, "dispatchPools") {
        let mut m = Members::new("dispatchPool", p);
        let mut pool = DispatchPoolDef::new(m.must("code"), m.must("name"));
        if let Some(v) = m.str("description") {
            pool = pool.with_description(v);
        }
        if let Some(v) = m.uint("concurrency") {
            pool = pool.with_concurrency(v);
        }
        if let Some(v) = m.uint("rateLimit") {
            pool = pool.with_rate_limit(v);
        }
        module = module.dispatch_pool(pool);
        m.end();
    }
    for s in items(&mut d, "subscriptions") {
        let mut m = Members::new("subscription", s);
        let mut sub = SubscriptionDef::new(
            m.must("code"),
            m.must("name"),
            m.must("target"),
            m.strings("eventTypes").unwrap(),
        );
        if let Some(v) = m.str("description") {
            sub = sub.with_description(v);
        }
        let shared = m.boolean("sharedConnection") == Some(true);
        if let Some(code) = m.str("connectionCode") {
            sub = if shared {
                sub.via_shared_connection(code)
            } else {
                sub.via_connection(code)
            };
        }
        if let Some(v) = m.str("dispatchPoolCode") {
            sub = sub.in_pool(v);
        }
        if let Some(mode) = m.str("mode") {
            sub = sub.with_mode(match mode {
                "IMMEDIATE" => DeliveryMode::Immediate,
                "BLOCK_ON_ERROR" => DeliveryMode::BlockOnError,
                other => panic!("unknown mode {other}"),
            });
        }
        if let Some(v) = m.uint("maxRetries") {
            sub = sub.with_max_retries(v);
        }
        if let Some(v) = m.uint("timeoutSeconds") {
            sub = sub.with_timeout_seconds(v);
        }
        if m.boolean("dataOnly") == Some(true) {
            sub = sub.data_only();
        }
        module = module.subscription(sub);
        m.end();
    }
    for p in items(&mut d, "processes") {
        let mut m = Members::new("process", p);
        module = module.process(ProcessDef {
            code: m.must("code").to_owned(),
            name: m.must("name").to_owned(),
            description: m.str("description").unwrap_or("").to_owned(),
            body: m.str("body").unwrap_or("").to_owned(),
            diagram_type: m.str("diagramType").unwrap_or("").to_owned(),
            tags: m.strings("tags").unwrap_or_default(),
        });
        m.end();
    }
    for j in items(&mut d, "scheduledJobs") {
        let mut m = Members::new("scheduledJob", j);
        let crons = m.strings("crons").unwrap();
        let mut job = ScheduledJobDef::new(m.must("code"), m.must("name"), crons[0].clone());
        for extra in &crons[1..] {
            job = job.with_cron(extra.clone());
        }
        if let Some(v) = m.str("description") {
            job = job.with_description(v);
        }
        if let Some(v) = m.str("timezone") {
            job = job.in_zone(v);
        }
        if let Some(v) = m.get("payload") {
            job = job.with_payload(v.clone());
        }
        if let Some(v) = m.boolean("concurrent") {
            job = job.allowing_concurrent(v);
        }
        if let Some(v) = m.boolean("tracksCompletion") {
            job = job.tracking(v);
        }
        if let Some(v) = m.uint("timeoutSeconds") {
            job = job.with_timeout_seconds(v);
        }
        if let Some(v) = m.uint("deliveryMaxAttempts") {
            job = job.with_delivery_attempts(v);
        }
        if let Some(v) = m.str("targetUrl") {
            job = job.with_target_url(v);
        }
        module = module.scheduled_job(job);
        m.end();
    }
    for p in items(&mut d, "docs") {
        let mut m = Members::new("doc", p);
        module = module.docs_titled(
            m.must("slug"),
            m.str("title").unwrap_or(""),
            m.must("content"),
        );
        m.end();
    }
    drop(module);
    d.end();
}

/// One `absentEquals.members` entry: a member that, carrying `value`, equals absence.
struct AbsentMember {
    resource: String,
    /// `Some(list)` for `list[].field`; `None` for a member at the top of the body.
    list: Option<String>,
    field: String,
    value: Value,
}

/// The vector's closed list of what equals absence (`absentEquals`).
struct Absent {
    members: Vec<AbsentMember>,
    /// `(resource, parameter, value)`.
    query: Vec<(String, String, String)>,
}

fn only_keys(v: &Value, what: &str, keys: &[&str]) {
    for k in v
        .as_object()
        .unwrap_or_else(|| panic!("{what} is not an object"))
        .keys()
    {
        assert!(keys.contains(&k.as_str()), "{what}: unknown member '{k}'");
    }
    for k in keys {
        assert!(v.get(*k).is_some(), "{what}: lacks '{k}'");
    }
}

fn parse_absent(v: &Value) -> Absent {
    let o = v.as_object().expect("absentEquals is an object");
    for k in o.keys() {
        assert!(
            ["members", "query", "notListed"].contains(&k.as_str()),
            "absentEquals: unknown member '{k}'"
        );
    }
    let mut members = Vec::new();
    for m in o["members"].as_array().expect("absentEquals.members") {
        only_keys(
            m,
            "absentEquals.members entry",
            &["resource", "member", "value", "source"],
        );
        let path = m["member"].as_str().unwrap();
        let (list, field) = match path.split_once("[].") {
            Some((l, f)) if !l.contains(['.', '[']) && !f.contains(['.', '[']) => {
                (Some(l.to_owned()), f.to_owned())
            }
            None if !path.contains(['.', '[']) => (None, path.to_owned()),
            _ => panic!("absentEquals: cannot parse the member path {path:?}"),
        };
        members.push(AbsentMember {
            resource: m["resource"].as_str().unwrap().to_owned(),
            list,
            field,
            value: m["value"].clone(),
        });
    }
    let mut query = Vec::new();
    for q in o["query"].as_array().expect("absentEquals.query") {
        only_keys(
            q,
            "absentEquals.query entry",
            &["resource", "parameter", "value", "source"],
        );
        query.push((
            q["resource"].as_str().unwrap().to_owned(),
            q["parameter"].as_str().unwrap().to_owned(),
            q["value"].as_str().unwrap().to_owned(),
        ));
    }
    Absent { members, query }
}

/// `allowedDifferences`: entries of other languages are ignored; every entry must parse. Rust
/// applies none (the Java entry drops the docs request, which Rust sends).
fn check_allowed_differences(v: &Value) {
    for e in v.as_array().expect("allowedDifferences is an array") {
        only_keys(
            e,
            "allowedDifferences entry",
            &["language", "difference", "drop", "reason"],
        );
        for k in ["language", "difference", "drop", "reason"] {
            assert!(
                e[k].is_string(),
                "allowedDifferences entry: '{k}' is not a string"
            );
        }
        let drop = e["drop"].as_str().unwrap();
        assert!(
            drop.starts_with("POST /api/applications/{appCode}/") && drop.ends_with("/sync"),
            "allowedDifferences: cannot parse drop {drop:?}"
        );
    }
}

/// The resource of a sync path (`/api/applications/{app}/<resource>/sync`).
fn resource_of(path: &str) -> &str {
    path.strip_suffix("/sync")
        .and_then(|p| p.rsplit('/').next())
        .unwrap_or_else(|| panic!("not a sync path: {path}"))
}

/// Removes from `body` every listed member of `resource` that carries the listed value.
fn strip_absent(absent: &Absent, resource: &str, body: &mut Value) {
    for m in absent.members.iter().filter(|m| m.resource == resource) {
        match &m.list {
            None => {
                if let Some(o) = body.as_object_mut()
                    && o.get(&m.field) == Some(&m.value)
                {
                    o.remove(&m.field);
                }
            }
            Some(list) => {
                if let Some(items) = body.get_mut(list).and_then(Value::as_array_mut) {
                    for item in items {
                        if let Some(o) = item.as_object_mut()
                            && o.get(&m.field) == Some(&m.value)
                        {
                            o.remove(&m.field);
                        }
                    }
                }
            }
        }
    }
}

/// The query pairs left once the listed ones for `resource` are removed.
fn strip_query(absent: &Absent, resource: &str, query: &str) -> Vec<String> {
    query
        .split('&')
        .filter(|p| !p.is_empty())
        .filter(|p| {
            !absent
                .query
                .iter()
                .any(|(r, k, v)| r == resource && *p == format!("{k}={v}"))
        })
        .map(ToOwned::to_owned)
        .collect()
}

#[tokio::test]
async fn sync_bodies_vector() {
    let root = json("flowcatalyst/sync-bodies.json");
    let cases = root["cases"].as_array().expect("cases");
    assert!(!cases.is_empty(), "no cases");
    for u in root["undecided"].as_array().expect("undecided") {
        assert!(
            u["name"].is_string() && u["question"].is_string(),
            "an undecided entry lacks name or question"
        );
    }

    let absent = parse_absent(&root["absentEquals"]);
    check_allowed_differences(&root["allowedDifferences"]);

    let mut failures = Vec::new();
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let mut app = Members::new("application", &case["application"]);
        let code = app.must("code");
        let base = app.str("subscriptionTargetBaseUrl");
        let receivers_path = app.str("receiversPath").unwrap_or("/fc");
        let handlers = app.strings("handlers").unwrap_or_default();
        app.end();

        let mut defs = Definitions::new();
        declare(&mut defs, &case["definitions"]);
        let application = ApplicationCode::try_from(code).unwrap();
        let config = CatalogConfig {
            targets: JobTargetConfig {
                subscription_target_base_url: base.map(ToOwned::to_owned),
                receivers_path: receivers_path.to_owned(),
                receivers_enabled: true,
                has_scheduled_job_handler: !handlers.is_empty(),
            },
            admin_sections: &[],
        };
        let catalog = defs
            .catalog(&application, &config)
            .unwrap_or_else(|p| panic!("{name}: the definitions are refused: {p:?}"));

        let (base_url, recorded) = start_platform().await;
        let client = PlatformClient::new(
            PlatformConfig {
                enabled: true,
                base_url,
                application,
                client_id: "orders-svc".to_owned(),
                client_secret: None,
                static_token: Some(Secret::new("test-token".to_owned())),
                static_service_principal: Some(PrincipalId::try_from("prn_0SVC").unwrap()),
                timeout: Duration::from_secs(5),
            },
            Arc::new(FixedClock::at("2026-12-17T09:00:00Z".parse().unwrap())),
        )
        .unwrap();
        sync(&client, &catalog, SyncMode::Apply)
            .await
            .unwrap_or_else(|e| panic!("{name}: the sync failed: {e}"));

        let exp = &case["expect"];
        let want_reqs = exp["requests"].as_array().unwrap();
        let mut want: BTreeMap<String, Value> = BTreeMap::new();
        for r in want_reqs {
            let key = format!(
                "{} {}",
                r["method"].as_str().unwrap(),
                r["path"].as_str().unwrap()
            );
            let mut b = r["body"].clone();
            strip_absent(&absent, resource_of(r["path"].as_str().unwrap()), &mut b);
            assert!(
                want.insert(key.clone(), b).is_none(),
                "{name}: the vector lists {key} twice"
            );
        }
        let got = recorded.lock().unwrap().clone();
        let mut got_keys = Vec::new();
        let mut got_map: BTreeMap<String, Value> = BTreeMap::new();
        for (method, path, query, body) in got {
            let key = format!("{method} {path}");
            let left = strip_query(&absent, resource_of(&path), &query);
            if !left.is_empty() {
                failures.push(format!("{name}: {key} sent a query string {query:?}"));
            }
            let mut body = body;
            strip_absent(&absent, resource_of(&path), &mut body);
            if got_map.insert(key.clone(), body).is_some() {
                failures.push(format!("{name}: {key} was sent twice"));
            }
            got_keys.push(key);
        }
        for key in want.keys() {
            if !got_map.contains_key(key) {
                failures.push(format!("{name}: {key} was not sent"));
            }
        }
        for (key, body) in &got_map {
            match want.get(key) {
                None => failures.push(format!(
                    "{name}: {key} was sent but the vector does not list it"
                )),
                Some(w) if w != body => {
                    failures.push(format!(
                        "{name}: {key} body differs\n   want {w}\n   got  {body}"
                    ));
                }
                Some(_) => {}
            }
        }
        for pair in exp["order"].as_array().unwrap() {
            let (a, b) = (pair[0].as_str().unwrap(), pair[1].as_str().unwrap());
            let at = |res: &str| {
                got_keys
                    .iter()
                    .position(|k| k.ends_with(&format!("/{res}/sync")))
            };
            if let (Some(ia), Some(ib)) = (at(a), at(b))
                && ia >= ib
            {
                failures.push(format!("{name}: {a} must be sent before {b}"));
            }
        }
    }
    println!("flowcatalyst/sync-bodies.json: ran {} cases", cases.len());
    assert!(
        failures.is_empty(),
        "{} problem(s) over {} cases:\n{}",
        failures.len(),
        cases.len(),
        failures.join("\n")
    );
}
