//! In-process `tools/call` execution (`docs/contracts/mcp.md` §2 & §6).

use std::collections::{BTreeMap, HashSet};
use std::time::Instant;

use bytes::Bytes;
use http::StatusCode;
use serde_json::{Map, Value};
use seroni_http::{HandlerResult, HttpError, OperationCall, OperationResult, Request};

use crate::schema::CompiledTool;
use crate::server::{
    CODE_HEADER_MISMATCH, CODE_INVALID_PARAMS, HEADER_NAME, RpcCall, ServerInner, clip,
    header_value,
};

const NO_CONTENT_TEXT: &str = "Done. The operation returned no content.";

/// Serves JSON-RPC `tools/call` by mapping arguments onto [`OperationCall`] and invoking the
/// operation's compiled route in process via [`Request::call_operation_spec`].
pub(crate) async fn handle_tool_call(
    inner: &ServerInner,
    req: &Request,
    call: &RpcCall,
) -> HandlerResult {
    const LABEL: &str = "tools/call";

    let Some(params_obj) = call.params.as_ref().and_then(Value::as_object) else {
        return inner.fail(
            call,
            LABEL,
            StatusCode::OK,
            CODE_INVALID_PARAMS,
            "a tool call needs a name and, when the tool takes any, an arguments object",
            None,
        );
    };

    let Some(name) = params_obj
        .get("name")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        return inner.fail(
            call,
            LABEL,
            StatusCode::OK,
            CODE_INVALID_PARAMS,
            "a tool call needs a name and, when the tool takes any, an arguments object",
            None,
        );
    };

    let Some(sp) = inner.by_name.get(name) else {
        let msg = format!("Unknown tool: {}", clip(name, 64));
        return inner.fail(call, LABEL, StatusCode::OK, CODE_INVALID_PARAMS, &msg, None);
    };

    if call.modern {
        let hdr = req
            .headers
            .get(HEADER_NAME)
            .and_then(|v| v.to_str().ok())
            .map(header_value)
            .unwrap_or_default();
        if hdr != name {
            return inner.fail(
                call,
                LABEL,
                StatusCode::BAD_REQUEST,
                CODE_HEADER_MISMATCH,
                "the Mcp-Name header does not match the tool's name",
                None,
            );
        }
    }

    if !call.cx.has_permission(&sp.permission) {
        inner.inc_request(LABEL, "refused");
        return Err(inner.insufficient_scope(&sp.permission));
    }

    let empty_args = Map::new();
    let args: &Map<String, Value> = match params_obj.get("arguments") {
        None | Some(Value::Null) => &empty_args,
        Some(Value::Object(map)) => map,
        Some(Value::Bool(_) | Value::Number(_) | Value::String(_) | Value::Array(_)) => {
            return inner.fail(
                call,
                LABEL,
                StatusCode::OK,
                CODE_INVALID_PARAMS,
                "arguments must be an object",
                None,
            );
        }
    };

    let started = Instant::now();
    let (op_call, problems) = build_operation_call(sp, args, inner.max_result_bytes);
    let op_result: Option<OperationResult> = if problems.is_empty() {
        match req.call_operation_spec(&sp.tool.operation, op_call).await {
            Ok(res) => Some(res),
            Err(err) => {
                tracing::error!(
                    tool = %sp.tool.name,
                    operation = %sp.operation_id,
                    error = %err,
                    "MCP tool operation is not bound on dispatcher"
                );
                return Err(HttpError::internal());
            }
        }
    } else {
        None
    };
    let elapsed = started.elapsed();
    let took_ms = u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX);

    let mut out = Map::new();
    let mut failed = false;
    let mut error_code = String::new();
    let mut status_code: u16 = 0;

    if !problems.is_empty() {
        failed = true;
        error_code = "VALIDATION".to_owned();
        out.insert(
            "content".to_owned(),
            text_blocks(&[validation_envelope(&problems)]),
        );
    } else if let Some(res) = op_result {
        status_code = res.status.as_u16();
        if res.too_large {
            failed = true;
            error_code = "RESULT_TOO_LARGE".to_owned();
            out.insert(
                "content".to_owned(),
                text_blocks(&[too_large_envelope(sp, inner.max_result_bytes)]),
            );
        } else if !res.status.is_success() {
            failed = true;
            error_code = envelope_code(&res.body);
            let body_text = String::from_utf8_lossy(&res.body).into_owned();
            let mut texts = vec![body_text];
            if let Some(secs) = res
                .headers
                .get("retry-after")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.trim().parse::<u64>().ok())
                .filter(|&n| n > 0)
            {
                texts.push(format!("Retry after {secs} seconds."));
            }
            out.insert("content".to_owned(), text_blocks(&texts));
        } else if res.body.is_empty() {
            out.insert(
                "content".to_owned(),
                text_blocks(&[NO_CONTENT_TEXT.to_owned()]),
            );
        } else {
            let body_text = String::from_utf8_lossy(&res.body).into_owned();
            out.insert("content".to_owned(), text_blocks(&[body_text]));
            if sp.has_output_schema
                && let Ok(parsed) = serde_json::from_slice::<Value>(&res.body)
            {
                out.insert("structuredContent".to_owned(), parsed);
            }
        }
    }

    if failed {
        out.insert("isError".to_owned(), Value::Bool(true));
    }

    let outcome = if failed { "error" } else { "ok" };
    inner.record_tool_call(&sp.tool.name, outcome, elapsed);

    if failed {
        tracing::info!(
            tool = %sp.tool.name,
            operation = %sp.operation_id,
            status = status_code,
            error_code = %error_code,
            took_ms = took_ms,
            "tool call"
        );
    } else {
        tracing::info!(
            tool = %sp.tool.name,
            operation = %sp.operation_id,
            status = status_code,
            took_ms = took_ms,
            "tool call"
        );
    }

    inner.result(call, LABEL, out)
}

fn build_operation_call(
    sp: &CompiledTool,
    args: &Map<String, Value>,
    max_result_bytes: usize,
) -> (OperationCall, Vec<(String, String)>) {
    let mut path_params = BTreeMap::new();
    let mut query = Vec::new();
    let mut body: Option<Bytes> = None;
    let mut problems: Vec<(String, String)> = Vec::new();
    let mut known: HashSet<&str> = HashSet::new();

    for p in &sp.params {
        known.insert(&p.name);
        match args.get(&p.name) {
            None | Some(Value::Null) => {
                if p.in_path {
                    problems.push((p.name.clone(), "REQUIRED: is required".to_owned()));
                }
            }
            Some(val) => match extract_scalars(val, p.list) {
                None => {
                    let msg = if p.list {
                        "INVALID: must be a list of strings, numbers or booleans"
                    } else {
                        "INVALID: must be a string, a number or a boolean"
                    };
                    problems.push((p.name.clone(), msg.to_owned()));
                }
                Some(values) if p.in_path => {
                    if values.first().is_none_or(String::is_empty) {
                        problems.push((p.name.clone(), "REQUIRED: is required".to_owned()));
                    } else if let Some(first) = values.into_iter().next() {
                        path_params.insert(p.name.clone(), first);
                    }
                }
                Some(values) => {
                    for v in values {
                        query.push((p.name.clone(), v));
                    }
                }
            },
        }
    }

    if sp.has_body {
        known.insert("body");
        if let Some(b) = args.get("body") {
            match serde_json::to_vec(b) {
                Ok(bytes) => body = Some(Bytes::from(bytes)),
                Err(_) => {
                    problems.push(("body".to_owned(), "INVALID: invalid JSON value".to_owned()));
                }
            }
        } else {
            problems.push(("body".to_owned(), "REQUIRED: is required".to_owned()));
        }
    }

    let mut unknown_keys: Vec<&String> = args
        .keys()
        .filter(|k| !known.contains(k.as_str()))
        .collect();
    unknown_keys.sort();
    for key in unknown_keys {
        problems.push((
            clip(key, 100),
            "UNKNOWN: the tool takes no such argument".to_owned(),
        ));
    }

    (
        OperationCall {
            path_params,
            query,
            body,
            max_response_bytes: Some(max_result_bytes),
        },
        problems,
    )
}

fn extract_scalars(val: &Value, list: bool) -> Option<Vec<String>> {
    if list && let Value::Array(items) = val {
        let mut out = Vec::with_capacity(items.len());
        for item in items {
            out.push(extract_one_scalar(item)?);
        }
        return Some(out);
    }
    Some(vec![extract_one_scalar(val)?])
}

fn extract_one_scalar(val: &Value) -> Option<String> {
    match val {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(if *b { "true" } else { "false" }.to_owned()),
        Value::Null | Value::Array(_) | Value::Object(_) => None,
    }
}

fn text_blocks(texts: &[String]) -> Value {
    let items: Vec<Value> = texts
        .iter()
        .map(|t| {
            let mut m = Map::new();
            m.insert("type".to_owned(), Value::String("text".to_owned()));
            m.insert("text".to_owned(), Value::String(t.clone()));
            Value::Object(m)
        })
        .collect();
    Value::Array(items)
}

fn validation_envelope(problems: &[(String, String)]) -> String {
    let mut details = Map::new();
    for (field, text) in problems {
        details
            .entry(field.clone())
            .or_insert_with(|| Value::String(text.clone()));
    }
    let mut obj = Map::new();
    obj.insert("error".to_owned(), Value::String("VALIDATION".to_owned()));
    obj.insert(
        "message".to_owned(),
        Value::String("request is invalid".to_owned()),
    );
    obj.insert("details".to_owned(), Value::Object(details));
    serde_json::to_string(&Value::Object(obj))
        .unwrap_or_else(|_| r#"{"error":"VALIDATION","message":"request is invalid"}"#.to_owned())
}

fn too_large_envelope(sp: &CompiledTool, limit: usize) -> String {
    let base = format!(
        "the result is larger than {limit} bytes and was not returned; ask for less (a filter or a smaller page)"
    );
    let message = if sp.tool.writes {
        format!("the operation ran and its change was made, but {base}")
    } else {
        base
    };
    let mut obj = Map::new();
    obj.insert(
        "error".to_owned(),
        Value::String("RESULT_TOO_LARGE".to_owned()),
    );
    obj.insert("message".to_owned(), Value::String(message));
    serde_json::to_string(&Value::Object(obj)).unwrap_or_else(|_| {
        r#"{"error":"RESULT_TOO_LARGE","message":"the result is too large"}"#.to_owned()
    })
}

fn envelope_code(body: &[u8]) -> String {
    serde_json::from_slice::<Value>(body)
        .ok()
        .and_then(|v| v.get("error").and_then(Value::as_str).map(str::to_owned))
        .unwrap_or_default()
}
