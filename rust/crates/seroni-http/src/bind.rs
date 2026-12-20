//! Run-time binding of an [`OperationSpec`]: what the spec declares about path parameters, query
//! parameters and the request body is enforced before the handler runs (HTTP contract section 7,
//! OpenAPI contract section 2).
//!
//! A bad parameter is one `400 VALIDATION` ("request is invalid") whose details name every
//! failing parameter: `REQUIRED: is required` for a missing required one and `INVALID: ...` for a
//! value that does not parse as its declared type. The value is never echoed. Parameter errors are
//! answered before the body is read.

use std::sync::Arc;

use http::HeaderMap;

use crate::error::HttpError;
use crate::openapi::{JsonValue, OperationSpec, QueryMode, TypeSchema};
use crate::router::Request;
use crate::validate::BodyCheck;

/// The primitive type a path or query value is parsed as.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Kind {
    Int32,
    Int64,
    Number,
    Bool,
    Text,
    Enum(Vec<String>),
}

impl Kind {
    /// Reads the kind from a declared schema, or `None` for a schema that is not a primitive.
    fn of(schema: &TypeSchema) -> Option<Self> {
        match schema {
            TypeSchema::Enum { values } => Some(Self::Enum(values.clone())),
            TypeSchema::Inline(node) => {
                let ty = match node.get("type") {
                    Some(JsonValue::String(t)) => t.as_str(),
                    _ => return None,
                };
                let format = match node.get("format") {
                    Some(JsonValue::String(f)) => f.as_str(),
                    _ => "",
                };
                match ty {
                    "integer" if format == "int32" => Some(Self::Int32),
                    "integer" => Some(Self::Int64),
                    "number" => Some(Self::Number),
                    "boolean" => Some(Self::Bool),
                    "string" => Some(Self::Text),
                    _ => None,
                }
            }
            TypeSchema::Array { .. }
            | TypeSchema::Map { .. }
            | TypeSchema::Object { .. }
            | TypeSchema::TaggedUnion { .. }
            | TypeSchema::OneOf { .. }
            | TypeSchema::Any => None,
        }
    }

    /// Checks that `raw` parses as this kind, returning the reason when it does not.
    fn check(&self, raw: &str) -> Result<(), String> {
        let bad = |why: &str| Err(why.to_owned());
        match self {
            Self::Int32 => raw
                .parse::<i32>()
                .map(drop)
                .or_else(|_| bad("must be an integer")),
            Self::Int64 => raw
                .parse::<i64>()
                .map(drop)
                .or_else(|_| bad("must be an integer")),
            Self::Number => match raw.parse::<f64>() {
                Ok(n) if n.is_finite() => Ok(()),
                _ => bad("must be a number"),
            },
            Self::Bool => match raw {
                "true" | "false" => Ok(()),
                _ => bad("must be true or false"),
            },
            Self::Text => Ok(()),
            Self::Enum(values) => {
                if values.iter().any(|v| v == raw) {
                    Ok(())
                } else {
                    bad(&format!("must be one of: {}", values.join(", ")))
                }
            }
        }
    }

    /// Renders a declared default as the query value it stands for, or `None` when the default
    /// is not a value of this kind.
    fn render_default(&self, def: &JsonValue) -> Option<String> {
        let text = match def {
            JsonValue::Int(i) => i.to_string(),
            JsonValue::Number(n) => n.clone(),
            JsonValue::Bool(b) => b.to_string(),
            JsonValue::String(s) => s.clone(),
            JsonValue::Object(_) | JsonValue::Array(_) => return None,
        };
        let fits = matches!(
            (self, def),
            (Self::Int32 | Self::Int64, JsonValue::Int(_))
                | (Self::Number, JsonValue::Int(_) | JsonValue::Number(_))
                | (Self::Bool, JsonValue::Bool(_))
                | (Self::Text | Self::Enum(_), JsonValue::String(_))
        );
        (fits && self.check(&text).is_ok()).then_some(text)
    }
}

struct PathBind {
    name: String,
    kind: Kind,
}

struct QueryBind {
    name: String,
    kind: Kind,
    mode: QueryMode,
    /// The rendered default of a [`QueryMode::Default`] parameter.
    default: Option<String>,
}

/// What [`Router::operation`](crate::router::Router::operation) enforces for one operation.
pub(crate) struct Binder {
    path: Vec<PathBind>,
    query: Vec<QueryBind>,
    body: Option<BodyCheck>,
}

impl Binder {
    /// Builds the binder for `spec`, returning it with the programming errors found in the
    /// declaration (reported as router problems at start-up).
    pub(crate) fn new(spec: &OperationSpec) -> (Self, Vec<String>) {
        let label = format!("operation {}", spec.id);
        let mut problems = Vec::new();
        let mut path = Vec::new();
        for p in &spec.path_params {
            match Kind::of(&p.schema) {
                Some(kind) => path.push(PathBind {
                    name: p.name.clone(),
                    kind,
                }),
                None => problems.push(format!(
                    "{label}: path parameter '{}' must be a string, integer, number, boolean or enum",
                    p.name
                )),
            }
        }
        let mut query: Vec<QueryBind> = Vec::new();
        for q in &spec.query_params {
            if query.iter().any(|b| b.name == q.name) {
                problems.push(format!(
                    "{label}: query parameter '{}' is declared twice",
                    q.name
                ));
                continue;
            }
            let Some(kind) = Kind::of(&q.schema) else {
                problems.push(format!(
                    "{label}: query parameter '{}' must be a string, integer, number, boolean or enum",
                    q.name
                ));
                continue;
            };
            let mut default = None;
            if q.mode == QueryMode::Default {
                match q.default.as_ref().and_then(|d| kind.render_default(d)) {
                    Some(text) => default = Some(text),
                    None => problems.push(format!(
                        "{label}: the default of query parameter '{}' is not a value of its declared type",
                        q.name
                    )),
                }
            }
            query.push(QueryBind {
                name: q.name.clone(),
                kind,
                mode: q.mode,
                default,
            });
        }
        let body = spec
            .body_validator
            .as_ref()
            .and_then(|v| v.check.as_ref().map(Arc::clone));
        (Self { path, query, body }, problems)
    }

    /// True when the operation declares nothing to enforce.
    pub(crate) fn is_empty(&self) -> bool {
        self.path.is_empty() && self.query.is_empty() && self.body.is_none()
    }

    /// Enforces the declaration on `req` and applies the defaults of absent parameters to it.
    pub(crate) fn bind(&self, req: &mut Request) -> Result<(), HttpError> {
        let mut details: Vec<(String, String)> = Vec::new();
        let mut fail = |field: &str, code: &str, why: &str| {
            if !details.iter().any(|(f, _)| f == field) {
                details.push((field.to_owned(), format!("{code}: {why}")));
            }
        };
        for p in &self.path {
            if let Some(raw) = req.path_param(&p.name)
                && let Err(why) = p.kind.check(raw)
            {
                fail(&p.name, "INVALID", &why);
            }
        }
        let pairs = req.query_pairs();
        let mut defaults: Vec<(&str, &str)> = Vec::new();
        for q in &self.query {
            let mut values = pairs.iter().filter(|(k, _)| *k == q.name).map(|(_, v)| v);
            match q.mode {
                QueryMode::List => {
                    for raw in values {
                        if let Err(why) = q.kind.check(raw) {
                            fail(&q.name, "INVALID", &why);
                        }
                    }
                }
                QueryMode::Required | QueryMode::Optional | QueryMode::Default => {
                    match values.next() {
                        Some(raw) => {
                            if let Err(why) = q.kind.check(raw) {
                                fail(&q.name, "INVALID", &why);
                            }
                        }
                        None => match (&q.mode, &q.default) {
                            (QueryMode::Required, _) => fail(&q.name, "REQUIRED", "is required"),
                            (QueryMode::Default, Some(def)) => defaults.push((&q.name, def)),
                            _ => {}
                        },
                    }
                }
            }
        }
        if !details.is_empty() {
            return Err(HttpError::validation("request is invalid").with_details(details));
        }
        if !defaults.is_empty() {
            let mut ser = url::form_urlencoded::Serializer::for_suffix(
                req.query.take().unwrap_or_default(),
                0,
            );
            for (name, value) in defaults {
                ser.append_pair(name, value);
            }
            req.query = Some(ser.finish());
        }
        if let Some(check) = &self.body {
            let headers: &HeaderMap = &req.headers;
            check(headers, &req.body)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use bytes::Bytes;
    use http::{HeaderValue, Method, StatusCode};
    use serde::Deserialize;
    use serde_json::{Value, json};

    use crate::json::json_response;
    use crate::openapi::{ApiSchema, OperationSpec};
    use crate::ops::OperationBuilder;
    use crate::router::{
        CallOperationError, Dispatcher, DispatcherConfig, HandlerFn, OperationCall, Request,
        RouteOptions, Router, TestClient,
    };
    use crate::validate::{Validator, max_length, not_blank};

    #[derive(Debug, Deserialize, ApiSchema)]
    #[openapi(crate = crate::openapi)]
    struct ThingBody {
        name: String,
    }

    fn thing_validator() -> Validator<ThingBody> {
        Validator::<ThingBody>::builder()
            .string_field(
                "name",
                |b| b.name.as_str(),
                vec![not_blank(), max_length(5)],
            )
            .build()
    }

    /// Echoes what the handler sees and counts its calls.
    fn echo(hits: &Arc<AtomicUsize>) -> HandlerFn {
        let hits = Arc::clone(hits);
        Arc::new(move |req: Request| {
            hits.fetch_add(1, Ordering::SeqCst);
            Box::pin(async move {
                json_response(
                    StatusCode::OK,
                    &json!({
                        "limit": req.query_param("limit"),
                        "limitTyped": req.query_as::<i32>("limit"),
                        "status": req.query_param_all("status"),
                        "id": req.path_as::<i64>("id"),
                    }),
                )
            })
        })
    }

    fn query_operation() -> OperationSpec {
        OperationBuilder::new("GET", "/things/{id}", "getThing")
            .path_param::<i64>("id")
            .query_required::<String>("q")
            .query_default::<i32>("limit", 50_i32)
            .query_optional::<bool>("flag")
            .query_list::<i32>("status")
            .build()
    }

    fn dispatcher(router: Router) -> Dispatcher {
        router.build(DispatcherConfig::default()).ok().unwrap()
    }

    async fn get(client: &TestClient, uri: &str) -> (u16, Value) {
        let res = client.send(Request::new(Method::GET, uri)).await;
        let body = res.json::<Value>().unwrap_or(Value::Null);
        (res.status, body)
    }

    #[tokio::test]
    async fn a_missing_required_query_parameter_is_refused_before_the_handler() {
        let hits = Arc::new(AtomicUsize::new(0));
        let mut router = Router::new();
        router.operation(query_operation(), echo(&hits), RouteOptions::default());
        let client = TestClient::new(dispatcher(router));
        let (status, body) = get(&client, "/things/7").await;
        assert_eq!(status, 400);
        assert_eq!(body["error"], "VALIDATION");
        assert_eq!(body["details"]["q"], "REQUIRED: is required");
        assert_eq!(hits.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn malformed_typed_query_and_path_parameters_are_refused_together() {
        let hits = Arc::new(AtomicUsize::new(0));
        let mut router = Router::new();
        router.operation(query_operation(), echo(&hits), RouteOptions::default());
        let client = TestClient::new(dispatcher(router));
        let (status, body) = get(
            &client,
            "/things/abc?q=x&limit=ten&flag=yes&status=1&status=two",
        )
        .await;
        assert_eq!(status, 400);
        assert_eq!(body["error"], "VALIDATION");
        assert_eq!(body["details"]["id"], "INVALID: must be an integer");
        assert_eq!(body["details"]["limit"], "INVALID: must be an integer");
        assert_eq!(body["details"]["flag"], "INVALID: must be true or false");
        assert_eq!(body["details"]["status"], "INVALID: must be an integer");
        assert_eq!(hits.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn an_absent_defaulted_parameter_reads_as_its_default_and_a_list_keeps_all_values() {
        let hits = Arc::new(AtomicUsize::new(0));
        let mut router = Router::new();
        router.operation(query_operation(), echo(&hits), RouteOptions::default());
        let client = TestClient::new(dispatcher(router));

        let (status, body) = get(&client, "/things/7?q=x&status=1&status=2").await;
        assert_eq!(status, 200);
        assert_eq!(body["limit"], "50");
        assert_eq!(body["limitTyped"], 50);
        assert_eq!(body["status"], json!(["1", "2"]));
        assert_eq!(body["id"], 7);

        // A supplied value wins over the default and nothing else changes.
        let (status, body) = get(&client, "/things/7?q=x&limit=3").await;
        assert_eq!(status, 200);
        assert_eq!(body["limit"], "3");
        assert_eq!(body["status"], json!([]));
        assert_eq!(hits.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn an_enum_query_value_outside_the_declared_values_is_refused() {
        #[derive(Deserialize, ApiSchema)]
        #[openapi(crate = crate::openapi)]
        #[serde(rename_all = "SCREAMING_SNAKE_CASE")]
        #[allow(dead_code)]
        enum Phase {
            Open,
            Closed,
        }
        let hits = Arc::new(AtomicUsize::new(0));
        let mut router = Router::new();
        router.operation(
            OperationBuilder::new("GET", "/phases", "listPhases")
                .query_optional::<Phase>("phase")
                .build(),
            echo(&hits),
            RouteOptions::default(),
        );
        let client = TestClient::new(dispatcher(router));
        assert_eq!(get(&client, "/phases?phase=OPEN").await.0, 200);
        let (status, body) = get(&client, "/phases?phase=LOST").await;
        assert_eq!(status, 400);
        assert_eq!(
            body["details"]["phase"],
            "INVALID: must be one of: OPEN, CLOSED"
        );
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }

    fn body_request(body: &'static str) -> Request {
        let mut req = Request::new(Method::POST, "/things");
        req.headers
            .insert("content-type", HeaderValue::from_static("application/json"));
        req.body = Bytes::from_static(body.as_bytes());
        req
    }

    fn body_router(hits: &Arc<AtomicUsize>) -> Router {
        let validator = thing_validator();
        let mut router = Router::new();
        router.operation(
            OperationBuilder::new("POST", "/things", "createThing")
                .body::<ThingBody>(Some(validator.describe()))
                .build(),
            echo(hits),
            RouteOptions::default(),
        );
        // The same body checked by hand, as handlers did before the router did it.
        let by_hand = thing_validator();
        router.post(
            "/by-hand",
            Arc::new(move |req: Request| {
                let by_hand = by_hand.clone();
                Box::pin(async move {
                    let body: ThingBody = req.json()?;
                    by_hand.check(&body)?;
                    json_response(StatusCode::OK, &json!({}))
                })
            }),
        );
        router
    }

    #[tokio::test]
    async fn a_body_failing_the_validator_is_refused_with_the_error_check_gives() {
        let hits = Arc::new(AtomicUsize::new(0));
        let client = TestClient::new(dispatcher(body_router(&hits)));
        for payload in [
            r#"{"name":"   "}"#,
            r#"{"name":"far too long"}"#,
            r#"{"name":7}"#,
            "not json",
        ] {
            let bound = client.send(body_request(payload)).await;
            let mut manual = body_request(payload);
            manual.raw_path = "/by-hand".to_owned();
            let manual = client.send(manual).await;
            assert_eq!(bound.status, 400, "{payload}");
            assert_eq!(bound.text(), manual.text(), "{payload}");
        }
        assert_eq!(hits.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn a_valid_body_and_a_wrong_content_type_behave_as_request_json_does() {
        let hits = Arc::new(AtomicUsize::new(0));
        let client = TestClient::new(dispatcher(body_router(&hits)));
        assert_eq!(
            client.send(body_request(r#"{"name":"ok"}"#)).await.status,
            200
        );
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        let mut req = body_request(r#"{"name":"ok"}"#);
        req.headers
            .insert("content-type", HeaderValue::from_static("text/plain"));
        assert_eq!(client.send(req).await.status, 415);
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_body_declared_without_a_validator_is_left_to_the_handler() {
        let hits = Arc::new(AtomicUsize::new(0));
        let mut router = Router::new();
        router.operation(
            OperationBuilder::new("POST", "/things", "createThing")
                .body::<ThingBody>(None)
                .build(),
            echo(&hits),
            RouteOptions::default(),
        );
        let client = TestClient::new(dispatcher(router));
        assert_eq!(client.send(body_request("not json")).await.status, 200);
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn in_process_calls_apply_the_same_checks() {
        let hits = Arc::new(AtomicUsize::new(0));
        let mut router = Router::new();
        router.operation(query_operation(), echo(&hits), RouteOptions::default());
        router.operation(
            OperationBuilder::new("POST", "/things", "createThing")
                .body::<ThingBody>(Some(thing_validator().describe()))
                .build(),
            echo(&hits),
            RouteOptions::default(),
        );
        let disp = dispatcher(router);
        let call = |id: &str, query: Vec<(&str, &str)>| OperationCall {
            path_params: [("id".to_owned(), id.to_owned())].into(),
            query: query
                .into_iter()
                .map(|(k, v)| (k.to_owned(), v.to_owned()))
                .collect(),
            ..OperationCall::default()
        };

        let missing = disp
            .call_operation_by_id("getThing", None, None, call("7", vec![]))
            .await
            .unwrap();
        assert_eq!(missing.status, StatusCode::BAD_REQUEST);
        let malformed = disp
            .call_operation_by_id("getThing", None, None, call("x", vec![("q", "a")]))
            .await
            .unwrap();
        assert_eq!(malformed.status, StatusCode::BAD_REQUEST);
        assert_eq!(hits.load(Ordering::SeqCst), 0);

        let ok = disp
            .call_operation_by_id("getThing", None, None, call("7", vec![("q", "a")]))
            .await
            .unwrap();
        assert_eq!(ok.status, StatusCode::OK);
        let seen: Value = serde_json::from_slice(&ok.body).unwrap();
        assert_eq!(seen["limit"], "50");

        let bad_body = disp
            .call_operation_by_id(
                "createThing",
                None,
                None,
                OperationCall {
                    body: Some(Bytes::from_static(br#"{"name":""}"#)),
                    ..OperationCall::default()
                },
            )
            .await;
        assert!(!matches!(bad_body, Err(CallOperationError::NotBound(_))));
        assert_eq!(bad_body.unwrap().status, StatusCode::BAD_REQUEST);
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_route_registered_without_a_spec_is_unchanged() {
        let hits = Arc::new(AtomicUsize::new(0));
        let mut router = Router::new();
        router.get("/plain/{id}", echo(&hits));
        let client = TestClient::new(dispatcher(router));
        let (status, body) = get(&client, "/plain/abc?limit=ten").await;
        assert_eq!(status, 200);
        assert_eq!(body["limit"], "ten");
        assert_eq!(body["id"], Value::Null);
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }

    fn start_up_problems(router: Router) -> Vec<String> {
        router.build(DispatcherConfig::default()).err().unwrap()
    }

    #[test]
    fn a_default_of_the_wrong_type_is_a_start_up_problem() {
        let hits = Arc::new(AtomicUsize::new(0));
        let mut router = Router::new();
        router.operation(
            OperationBuilder::new("GET", "/a", "listA")
                .query_default::<i32>("limit", "fifty")
                .query_default::<bool>("flag", 1_i32)
                .query_default::<i32>("big", 5_000_000_000_i64)
                .build(),
            echo(&hits),
            RouteOptions::default(),
        );
        let problems = start_up_problems(router);
        for name in ["limit", "flag", "big"] {
            assert!(
                problems
                    .iter()
                    .any(|p| p.contains(&format!("default of query parameter '{name}'"))),
                "{problems:?}"
            );
        }
    }

    #[test]
    fn a_query_parameter_declared_twice_is_a_start_up_problem() {
        let hits = Arc::new(AtomicUsize::new(0));
        let mut router = Router::new();
        router.operation(
            OperationBuilder::new("GET", "/a", "listA")
                .query_optional::<String>("after")
                .query_required::<String>("after")
                .build(),
            echo(&hits),
            RouteOptions::default(),
        );
        let problems = start_up_problems(router);
        assert!(
            problems
                .iter()
                .any(|p| p.contains("query parameter 'after' is declared twice")),
            "{problems:?}"
        );
    }
}
