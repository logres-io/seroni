//! HTTP error envelope conformance suite: `conformance/http/errors.json`.
//!
//! Builds the vector's `fixture` (eleven typed operations and a context resolver reading
//! `X-Test-*` headers) with the real `seroni-http` API, sends every case to it in process and
//! compares the response by the vector's rules.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io;
use std::sync::{Arc, Mutex};

use axum::body::Body;
use bytes::Bytes;
use http::{HeaderName, HeaderValue, Method, Response, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use seroni_conformance::json;
use seroni_core::{ClientId, Context, Permission, PrincipalId};
use seroni_http::openapi::ApiSchema;
use seroni_http::validate::{self, Validator};
use seroni_http::{
    DispatcherConfig, HttpError, NoBody, OperationBuilder, Request, RouteOptions, Router,
    TestClient, TestResponse, error_to_response, json_response, no_content_response,
};
use seroni_usecase::{ErrorCode, ErrorKind, UseCaseError};

type Counts = Arc<Mutex<HashMap<&'static str, usize>>>;

/// The body of `create`, `guarded` and `limited`: `{"name": string, "count": integer}`.
/// Unknown members and wrong types are refused by the decoder; a missing count reads as 0.
#[derive(Debug, Deserialize, Serialize, ApiSchema)]
#[serde(deny_unknown_fields)]
struct Thing {
    #[serde(default)]
    name: String,
    #[serde(default)]
    count: i32,
}

fn thing_validator() -> Validator<Thing> {
    Validator::<Thing>::builder()
        .string_field(
            "name",
            |t: &Thing| t.name.as_str(),
            vec![validate::not_blank(), validate::max_length(10)],
        )
        .field(
            "count",
            |t: &Thing| &t.count,
            vec![validate::range_i32(1, 99)],
        )
        .build()
}

fn ok() -> Result<Response<Body>, HttpError> {
    json_response(StatusCode::OK, &serde_json::json!({ "ok": true }))
}

/// Records that the handler of `id` ran.
fn record(counts: &Counts, id: &'static str) {
    *counts.lock().unwrap().entry(id).or_insert(0) += 1;
}

/// A typed path parameter `id` (64-bit signed integer): `400 VALIDATION` naming it when bad.
fn path_id(req: &Request) -> Result<i64, HttpError> {
    let raw = req.path_param("id").unwrap_or("");
    raw.parse::<i64>().map_err(|_| {
        HttpError::validation("request is invalid").with_details(vec![(
            "id".to_owned(),
            "INVALID: must be a 64-bit integer".to_owned(),
        )])
    })
}

struct Fixture {
    client: TestClient,
    counts: Counts,
    /// `(id, method, pattern)` of every route built.
    routes: Vec<(String, String, String)>,
}

fn build_fixture() -> Fixture {
    let counts: Counts = Arc::new(Mutex::new(HashMap::new()));
    let mut router = Router::new();
    let mut routes = Vec::new();

    router.context_resolver(Arc::new(|req| {
        let header = |n: &str| {
            req.headers
                .get(n)
                .and_then(|v| v.to_str().ok())
                .map(ToOwned::to_owned)
        };
        let principal = header("x-test-principal");
        let client = header("x-test-client").unwrap_or_else(|| "acme".to_owned());
        let permissions = header("x-test-permissions");
        let tier = header("x-test-tier");
        Box::pin(async move {
            let Some(principal) = principal else {
                return Err(HttpError::unauthenticated("no credentials"));
            };
            let mut cx = Context::new(ClientId::try_from(client).unwrap())
                .with_principal(PrincipalId::try_from(principal).unwrap())
                .with_permissions(
                    permissions
                        .unwrap_or_default()
                        .split(',')
                        .map(str::trim)
                        .filter(|p| !p.is_empty())
                        .map(|p| Permission::try_from(p).unwrap()),
                );
            if let Some(t) = tier {
                cx = cx.with_tier(t);
            }
            Ok(cx)
        })
    }));

    // Registers one typed operation; the handler records that it ran.
    let mut add =
        |spec: OperationBuilder,
         id: &'static str,
         opts: RouteOptions,
         run: Arc<dyn Fn(Request) -> Result<Response<Body>, HttpError> + Send + Sync>| {
            let spec = spec.build();
            routes.push((id.to_owned(), spec.method.clone(), spec.pattern.clone()));
            router.operation(
                spec,
                Arc::new(move |req| {
                    let out = run(req);
                    Box::pin(async move { out })
                }),
                opts,
            );
        };

    // A handler counts itself once it has run: the refusals of the typed operation (the body's
    // decoding and validation, the path parameter's type) come first, as the vector requires.
    let body_handler =
        |id: &'static str| -> Arc<dyn Fn(Request) -> Result<_, HttpError> + Send + Sync> {
            let validator = thing_validator();
            let counts = Arc::clone(&counts);
            Arc::new(move |req: Request| {
                let thing: Thing = req.json()?;
                validator.check(&thing)?;
                record(&counts, id);
                ok()
            })
        };
    let ok_handler =
        |id: &'static str| -> Arc<dyn Fn(Request) -> Result<_, HttpError> + Send + Sync> {
            let counts = Arc::clone(&counts);
            Arc::new(move |_| {
                record(&counts, id);
                ok()
            })
        };

    let described = || Some(thing_validator().describe());

    add(
        OperationBuilder::new("GET", "/fixture/open", "open").response::<Value>(200),
        "open",
        RouteOptions::new(),
        ok_handler("open"),
    );
    add(
        OperationBuilder::new("GET", "/fixture/secure", "secure")
            .require_context()
            .response::<Value>(200),
        "secure",
        RouteOptions::new(),
        ok_handler("secure"),
    );
    add(
        OperationBuilder::new("POST", "/fixture/guarded", "guarded")
            .require_permission("fixture:thing:write")
            .body::<Thing>(described())
            .response::<Value>(200),
        "guarded",
        RouteOptions::new(),
        body_handler("guarded"),
    );
    add(
        OperationBuilder::new("GET", "/fixture/operators", "operators")
            .operators_only()
            .response::<Value>(200),
        "operators",
        RouteOptions::new(),
        ok_handler("operators"),
    );
    add(
        OperationBuilder::new("POST", "/fixture/things", "create")
            .body::<Thing>(described())
            .response::<Value>(200),
        "create",
        RouteOptions::new(),
        body_handler("create"),
    );
    add(
        OperationBuilder::new("POST", "/fixture/limited", "limited")
            .body::<Thing>(described())
            .response::<Value>(200),
        "limited",
        RouteOptions {
            max_body_bytes: Some(64),
            ..RouteOptions::new()
        },
        body_handler("limited"),
    );
    add(
        OperationBuilder::new("GET", "/fixture/things/{id}", "read")
            .path_param::<i64>("id")
            .response::<Value>(200),
        "read",
        RouteOptions::new(),
        {
            let counts = Arc::clone(&counts);
            Arc::new(move |req| {
                path_id(&req)?;
                record(&counts, "read");
                ok()
            })
        },
    );
    add(
        OperationBuilder::new("DELETE", "/fixture/things/{id}", "remove")
            .path_param::<i64>("id")
            .no_content(),
        "remove",
        RouteOptions::new(),
        {
            let counts = Arc::clone(&counts);
            Arc::new(move |req| {
                path_id(&req)?;
                record(&counts, "remove");
                Ok(no_content_response())
            })
        },
    );
    add(
        OperationBuilder::new("GET", "/fixture/fail/{kind}", "fail")
            .path_param::<String>("kind")
            .query_optional::<String>("code")
            .query_optional::<String>("message")
            .query_optional::<String>("detailKey")
            .query_optional::<String>("detailValue")
            .response::<Value>(200),
        "fail",
        RouteOptions::new(),
        {
            let counts = Arc::clone(&counts);
            Arc::new(move |req| {
                record(&counts, "fail");
                let kind = match req.path_param("kind").unwrap_or("") {
                    "VALIDATION" => ErrorKind::Validation,
                    "AUTHORIZATION" => ErrorKind::Authorization,
                    "NOT_FOUND" => ErrorKind::NotFound,
                    "CONFLICT" => ErrorKind::Conflict,
                    "BUSINESS_RULE" => ErrorKind::BusinessRule,
                    "INTERNAL" => ErrorKind::Internal,
                    other => panic!("fixture: unknown kind {other}"),
                };
                let code = ErrorCode::parse(&req.query_param("code").unwrap_or_default()).unwrap();
                let mut err =
                    UseCaseError::new(kind, code, req.query_param("message").unwrap_or_default());
                if let Some(k) = req.query_param("detailKey") {
                    let v = req.query_param("detailValue").unwrap_or_default();
                    err = err.with_details(BTreeMap::from([(k, v)]));
                }
                // The framework maps a use case's error as it maps any service error.
                Err(HttpError::from_service_error(&err))
            })
        },
    );
    add(
        OperationBuilder::new("GET", "/fixture/boom", "boom").response::<Value>(200),
        "boom",
        RouteOptions::new(),
        {
            let counts = Arc::clone(&counts);
            Arc::new(move |_| {
                record(&counts, "boom");
                // An ordinary error that is not a service error, mapped by the framework's own
                // error-to-response mapping (a handler returns `HttpError` only).
                let err = io::Error::other("db down: password=hunter2");
                Ok(error_to_response(&err, None))
            })
        },
    );
    add(
        OperationBuilder::new("GET", "/fixture/panic", "panic").response::<Value>(200),
        "panic",
        RouteOptions::new(),
        {
            let counts = Arc::clone(&counts);
            Arc::new(move |_| {
                record(&counts, "panic");
                panic!("kaboom: password=hunter2")
            })
        },
    );
    let _ = NoBody;

    let dispatcher = router
        .build(DispatcherConfig::default())
        .expect("fixture builds");
    Fixture {
        client: TestClient::new(dispatcher),
        counts,
        routes,
    }
}

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k)
        .and_then(Value::as_str)
        .unwrap_or_else(|| panic!("missing string '{k}' in {v}"))
}

fn media_type(v: &str) -> String {
    v.split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
}

fn is_upper_snake(s: &str) -> bool {
    !s.is_empty()
        && s.chars().next().is_some_and(|c| c.is_ascii_uppercase())
        && s.chars()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
}

/// `<CODE>: <text>` with a non-empty text; returns CODE.
fn code_of(detail: &str) -> Result<&str, String> {
    match detail.split_once(": ") {
        Some((code, text)) if is_upper_snake(code) && !text.is_empty() => Ok(code),
        _ => Err(format!("detail {detail:?} is not '<CODE>: <text>'")),
    }
}

/// Checks the response against the case. Returns the first difference.
fn check(case: &Value, resp: &TestResponse, handled: bool) -> Result<(), String> {
    let expect = &case["expect"];
    let exp = expect.as_object().ok_or("expect is not an object")?;
    let known = [
        "status",
        "handled",
        "headers",
        "body",
        "json",
        "empty",
        "bodyMustNotContain",
    ];
    for k in exp.keys() {
        if !known.contains(&k.as_str()) {
            panic!("unknown expect member '{k}' in case {}", s(case, "name"));
        }
    }
    let body_kinds = ["body", "json", "empty"]
        .iter()
        .filter(|k| exp.contains_key(**k))
        .count();
    assert_eq!(body_kinds, 1, "exactly one of body, json, empty");

    let want_status = exp["status"].as_u64().unwrap();
    if u64::from(resp.status) != want_status {
        return Err(format!(
            "status {} != {want_status}; body {}",
            resp.status,
            resp.text()
        ));
    }
    let want_handled = exp["handled"].as_bool().expect("handled is required");
    if handled != want_handled {
        return Err(format!("handled {handled} != {want_handled}"));
    }
    // Every response carries nosniff.
    if resp.header("x-content-type-options") != Some("nosniff") {
        return Err("missing X-Content-Type-Options: nosniff".to_owned());
    }
    if let Some(headers) = exp.get("headers") {
        for (name, want) in headers.as_object().unwrap() {
            let want = want.as_str().unwrap();
            let got = resp
                .header(name)
                .ok_or_else(|| format!("header {name} missing"))?;
            let ok = match name.to_ascii_lowercase().as_str() {
                "content-type" => media_type(got) == media_type(want),
                "allow" => {
                    let list = |v: &str| {
                        v.split(',')
                            .map(|m| m.trim().to_owned())
                            .collect::<Vec<_>>()
                    };
                    list(got) == list(want)
                }
                _ => got == want,
            };
            if !ok {
                return Err(format!("header {name}: {got:?} != {want:?}"));
            }
        }
    }
    if let Some(Value::Bool(true)) = exp.get("empty")
        && !resp.body.is_empty()
    {
        return Err(format!("body not empty: {}", resp.text()));
    }
    if let Some(want) = exp.get("json") {
        let got: Value = resp.json().map_err(|e| format!("body is not JSON: {e}"))?;
        if &got != want {
            return Err(format!("json {got} != {want}"));
        }
    }
    if let Some(forbidden) = exp.get("bodyMustNotContain") {
        let text = resp.text();
        for f in forbidden.as_array().unwrap() {
            if text.contains(f.as_str().unwrap()) {
                return Err(format!("body contains {f}"));
            }
        }
    }
    if let Some(body) = exp.get("body") {
        check_envelope(body, resp)?;
    }
    Ok(())
}

fn check_envelope(body: &Value, resp: &TestResponse) -> Result<(), String> {
    let b = body.as_object().unwrap();
    for k in b.keys() {
        let known = [
            "error",
            "message",
            "messageGo",
            "messageJava",
            "messageRust",
            "messageTs",
            "details",
            "detailCodes",
            "detailKeys",
            "singleDetailCode",
        ];
        assert!(known.contains(&k.as_str()), "unknown body member '{k}'");
    }
    let ct = resp.header("content-type").unwrap_or("");
    if media_type(ct) != "application/json" {
        return Err(format!("content type {ct:?} is not application/json"));
    }
    let got: Value = resp.json().map_err(|e| format!("body is not JSON: {e}"))?;
    let obj = got.as_object().ok_or("body is not an object")?;
    for k in obj.keys() {
        if !["error", "message", "details"].contains(&k.as_str()) {
            return Err(format!("envelope member {k} is not part of the envelope"));
        }
    }
    let gerr = obj
        .get("error")
        .and_then(Value::as_str)
        .ok_or("error missing")?;
    if gerr != s(body, "error") {
        return Err(format!("error {gerr:?} != {:?}", s(body, "error")));
    }
    let gmsg = obj
        .get("message")
        .and_then(Value::as_str)
        .ok_or("message missing")?;
    if gmsg.is_empty() {
        return Err("message is empty".to_owned());
    }
    if let Some(m) = b.get("message")
        && gmsg != m.as_str().unwrap()
    {
        return Err(format!("message {gmsg:?} != {m}"));
    }
    if let Some(m) = b.get("messageRust") {
        let _ = m; // a note, never compared
    }
    let details = match obj.get("details") {
        None => None,
        Some(Value::Object(d)) if !d.is_empty() => {
            if d.values().any(|v| !v.is_string()) {
                return Err("details has a non-string value".to_owned());
            }
            Some(d)
        }
        Some(other) => return Err(format!("details must be a non-empty object: {other}")),
    };
    if let Some(want) = b.get("details") {
        let got = details.map_or(Value::Null, |d| Value::Object(d.clone()));
        if &got != want {
            return Err(format!("details {got} != {want}"));
        }
    } else if let Some(want) = b.get("detailCodes") {
        let d = details.ok_or("details missing")?;
        let want = want.as_object().unwrap();
        let gk: BTreeSet<_> = d.keys().collect();
        let wk: BTreeSet<_> = want.keys().collect();
        if gk != wk {
            return Err(format!("detail keys {gk:?} != {wk:?}"));
        }
        for (k, v) in want {
            let code = code_of(d[k].as_str().unwrap())?;
            if code != v.as_str().unwrap() {
                return Err(format!("detail {k}: code {code} != {v}"));
            }
        }
    } else if let Some(want) = b.get("detailKeys") {
        let d = details.ok_or("details missing")?;
        let gk: BTreeSet<_> = d.keys().cloned().collect();
        let wk: BTreeSet<_> = want
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_owned())
            .collect();
        if gk != wk {
            return Err(format!("detail keys {gk:?} != {wk:?}"));
        }
        for v in d.values() {
            code_of(v.as_str().unwrap())?;
        }
    } else if let Some(want) = b.get("singleDetailCode") {
        let d = details.ok_or("details missing")?;
        if d.len() != 1 {
            return Err(format!("expected one detail, got {}", d.len()));
        }
        let code = code_of(d.values().next().unwrap().as_str().unwrap())?;
        if code != want.as_str().unwrap() {
            return Err(format!("detail code {code} != {want}"));
        }
    } else if details.is_some() {
        return Err(format!("unexpected details: {}", obj["details"]));
    }
    Ok(())
}

#[tokio::test]
async fn http_error_vector() {
    let root = json("http/errors.json");
    let fx = build_fixture();

    // The fixture built differs from fixture.routes?
    let want: Vec<(String, String, String)> = root["fixture"]["routes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| {
            (
                s(r, "id").to_owned(),
                s(r, "method").to_owned(),
                s(r, "pattern").to_owned(),
            )
        })
        .collect();
    let mut got = fx.routes.clone();
    got.sort();
    let mut want_sorted = want.clone();
    want_sorted.sort();
    assert_eq!(got, want_sorted, "the fixture differs from fixture.routes");
    let route_ids: BTreeSet<&str> = want.iter().map(|r| r.0.as_str()).collect();

    let cases = root["cases"].as_array().expect("cases");
    assert!(!cases.is_empty(), "cases is empty");

    let mut failures = Vec::new();
    for case in cases {
        let name = s(case, "name");
        let route = s(case, "route");
        assert!(
            route == "none" || route_ids.contains(route),
            "case {name:?} names a route the fixture lacks: {route}"
        );
        fx.counts.lock().unwrap().clear();
        let r = &case["request"];
        let mut req = Request::new(
            Method::from_bytes(s(r, "method").as_bytes()).unwrap(),
            s(r, "path"),
        );
        for h in r["headers"].as_array().unwrap() {
            let h = h.as_array().unwrap();
            req.headers.append(
                HeaderName::from_bytes(h[0].as_str().unwrap().as_bytes()).unwrap(),
                HeaderValue::from_str(h[1].as_str().unwrap()).unwrap(),
            );
        }
        req.body = Bytes::from(s(r, "body").to_owned());

        // A panicking handler must come back as a response, not unwind through the dispatcher.
        let client = fx.client.clone();
        let sent = tokio::spawn(async move { client.send(req).await }).await;
        let resp = match sent {
            Ok(resp) => resp,
            Err(e) => {
                failures.push(format!(
                    "{name}: the dispatcher panicked instead of answering: {e}"
                ));
                continue;
            }
        };
        let handled = if route == "none" {
            fx.counts.lock().unwrap().values().any(|n| *n > 0)
        } else {
            fx.counts.lock().unwrap().get(route).copied().unwrap_or(0) > 0
        };
        if let Err(why) = check(case, &resp, handled) {
            failures.push(format!("{name}: {why}"));
        }
    }
    println!("http/errors.json: ran {} cases", cases.len());
    assert!(
        root["undecided"].as_array().is_some_and(Vec::is_empty),
        "undecided is not empty"
    );
    assert!(
        failures.is_empty(),
        "{} of {} cases failed:\n{}",
        failures.len(),
        cases.len(),
        failures.join("\n")
    );
}
