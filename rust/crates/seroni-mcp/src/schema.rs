//! OpenAPI-to-MCP tool schema compilation, manifest rendering, and committed-manifest testing
//! (`docs/contracts/mcp.md` §2.1, §2.2, §7).

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::env;
use std::fs;
use std::path::Path;

use serde::Serialize;
use serde_json::ser::PrettyFormatter;
use serde_json::{Map, Serializer, Value};
use seroni_core::{Permission, Problem, StartupError};
use seroni_http::openapi::{OpenApiInput, OperationSpec, emit};

use crate::tool::{MAX_TOOLS, McpTool};

const COMPONENT_PREFIX: &str = "#/components/schemas/";
const DEFS_PREFIX: &str = "#/$defs/";

/// One path or query parameter expected by a compiled tool.
#[derive(Debug, Clone)]
pub(crate) struct CompiledParam {
    pub(crate) name: String,
    pub(crate) in_path: bool,
    pub(crate) list: bool,
}

/// Validated and schema-compiled MCP tool ready for listing and invocation.
#[derive(Debug, Clone)]
pub(crate) struct CompiledTool {
    pub(crate) tool: McpTool,
    pub(crate) permission: Permission,
    pub(crate) operation_id: String,
    pub(crate) params: Vec<CompiledParam>,
    pub(crate) has_body: bool,
    pub(crate) has_output_schema: bool,
    /// Pre-rendered JSON object returned in `tools/list` and `mcp-tools`.
    pub(crate) listed: Value,
}

/// Validates `tools` and compiles their input/output JSON Schemas from their [`OperationSpec`]
/// definitions via `seroni-http`'s OpenAPI 3.1 emitter.
pub(crate) fn compile_tools(tools: &[McpTool]) -> Result<Vec<CompiledTool>, Vec<String>> {
    let mut problems = Vec::new();
    if tools.len() > MAX_TOOLS {
        problems.push(format!(
            "{} tools are declared; at most {MAX_TOOLS}",
            tools.len()
        ));
    }

    let mut seen_names: HashSet<String> = HashSet::new();
    let mut seen_ops: HashMap<String, String> = HashMap::new();
    let mut valid_tools: Vec<&McpTool> = Vec::new();
    let mut unique_specs: Vec<OperationSpec> = Vec::new();

    for t in tools {
        let tool_problems = t.validate();
        if !tool_problems.is_empty() {
            problems.extend(tool_problems);
            continue;
        }
        let label = format!("tool '{}'", t.name);
        if !seen_names.insert(t.name.clone()) {
            problems.push(format!("two tools are named '{}'", t.name));
            continue;
        }
        if let Some(first) = seen_ops.get(&t.operation.id) {
            problems.push(format!(
                "{label} and tool '{first}' are over one operation, {}",
                t.operation.id
            ));
            continue;
        }
        seen_ops.insert(t.operation.id.clone(), t.name.clone());
        valid_tools.push(t);
        unique_specs.push(t.operation.clone());
    }

    if !problems.is_empty() {
        return Err(problems);
    }

    if valid_tools.is_empty() {
        return Ok(Vec::new());
    }

    let doc_bytes = match emit(OpenApiInput {
        info: None,
        operations: unique_specs,
        security: Vec::new(),
        problems: Vec::new(),
        operations_only: true,
    }) {
        Ok(bytes) => bytes,
        Err(doc_problems) => {
            for p in doc_problems {
                problems.push(format!(
                    "the OpenAPI document the tools are described from cannot be written: {p}"
                ));
            }
            return Err(problems);
        }
    };

    let doc: Value = match serde_json::from_slice(&doc_bytes) {
        Ok(v) => v,
        Err(err) => {
            return Err(vec![format!("the OpenAPI document cannot be read: {err}")]);
        }
    };

    let mut ops_by_id: HashMap<String, &Value> = HashMap::new();
    if let Some(paths) = doc.get("paths").and_then(Value::as_object) {
        for methods in paths.values() {
            if let Some(method_map) = methods.as_object() {
                for op in method_map.values() {
                    if let Some(id) = op.get("operationId").and_then(Value::as_str)
                        && !id.is_empty()
                    {
                        ops_by_id.insert(id.to_owned(), op);
                    }
                }
            }
        }
    }

    let empty_components = Map::new();
    let components = doc
        .get("components")
        .and_then(|c| c.get("schemas"))
        .and_then(Value::as_object)
        .unwrap_or(&empty_components);

    let mut compiled = Vec::with_capacity(valid_tools.len());
    for t in valid_tools {
        let label = format!("tool '{}'", t.name);
        let Some(doc_op) = ops_by_id.get(&t.operation.id) else {
            problems.push(format!(
                "{label}: its operation {} is not declared",
                t.operation.id
            ));
            continue;
        };
        match describe_tool(t, doc_op, components) {
            Ok(spec) => compiled.push(spec),
            Err(ps) => {
                for p in ps {
                    problems.push(format!("{label}: {p}"));
                }
            }
        }
    }

    if !problems.is_empty() {
        return Err(problems);
    }
    Ok(compiled)
}

fn describe_tool(
    tool: &McpTool,
    doc_op: &Value,
    components: &Map<String, Value>,
) -> Result<CompiledTool, Vec<String>> {
    let mut problems = Vec::new();

    let perm_str = tool.operation.permission.as_deref().unwrap_or_default();
    let permission = match Permission::try_from(perm_str) {
        Ok(p) => p,
        Err(err) => {
            return Err(vec![format!("invalid operation permission: {err}")]);
        }
    };

    let title = doc_op
        .get("summary")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let has_body = doc_op.get("requestBody").is_some();

    let mut seen_params: HashSet<String> = HashSet::new();
    let mut params = Vec::new();
    let mut properties = Map::new();
    let mut required: Vec<Value> = Vec::new();

    if let Some(doc_params) = doc_op.get("parameters").and_then(Value::as_array) {
        for p in doc_params {
            let loc = p.get("in").and_then(Value::as_str).unwrap_or("");
            if loc != "path" && loc != "query" {
                continue;
            }
            let pname = p.get("name").and_then(Value::as_str).unwrap_or("");
            if !seen_params.insert(pname.to_owned()) {
                problems.push(format!(
                    "a path and a query parameter are both named '{pname}'"
                ));
                continue;
            }
            if pname == "body" && has_body {
                problems.push(
                    "a parameter is named 'body', which is the argument that holds the request body"
                        .to_owned(),
                );
                continue;
            }
            let Some(raw_schema) = p.get("schema") else {
                problems.push(format!("parameter '{pname}' has no schema in the document"));
                continue;
            };
            let schema = rewrite_refs(raw_schema);
            let is_path = loc == "path";
            let is_required =
                is_path || p.get("required").and_then(Value::as_bool).unwrap_or(false);
            let is_list = schema_type(&schema) == Some("array");
            params.push(CompiledParam {
                name: pname.to_owned(),
                in_path: is_path,
                list: is_list,
            });
            properties.insert(pname.to_owned(), schema);
            if is_required {
                required.push(Value::String(pname.to_owned()));
            }
        }
    }

    if has_body {
        let body_schema = doc_op
            .get("requestBody")
            .and_then(|rb| rb.get("content"))
            .and_then(|c| c.get("application/json"))
            .and_then(|m| m.get("schema"));
        match body_schema {
            Some(raw) => {
                properties.insert("body".to_owned(), rewrite_refs(raw));
                required.push(Value::String("body".to_owned()));
            }
            None => {
                problems.push(
                    "the request body has no application/json schema in the document".to_owned(),
                );
            }
        }
    }

    if !problems.is_empty() {
        return Err(problems);
    }

    let mut input_obj = Map::new();
    input_obj.insert("type".to_owned(), Value::String("object".to_owned()));
    input_obj.insert("properties".to_owned(), Value::Object(properties));
    if !required.is_empty() {
        input_obj.insert("required".to_owned(), Value::Array(required));
    }
    input_obj.insert("additionalProperties".to_owned(), Value::Bool(false));
    let input_schema = attach_defs(Value::Object(input_obj), components).map_err(|e| vec![e])?;

    let mut output_schema = None;
    if let Some(raw_out) = success_response_schema(doc_op) {
        let mut root = rewrite_refs(raw_out);
        // Inline a top-level $ref component so older MCP clients see root `"type": "object"`.
        if let Some(ref_name) = single_defs_ref(&root)
            && let Some(comp) = components.get(ref_name)
        {
            root = rewrite_refs(comp);
        }
        if schema_type(&root) == Some("object") {
            let with_defs = attach_defs(root, components).map_err(|e| vec![e])?;
            output_schema = Some(with_defs);
        }
    }

    let read_only = !tool.writes;
    let mut annotations = Map::new();
    annotations.insert("readOnlyHint".to_owned(), Value::Bool(read_only));
    annotations.insert("destructiveHint".to_owned(), Value::Bool(tool.destructive));
    annotations.insert(
        "idempotentHint".to_owned(),
        Value::Bool(read_only || tool.idempotent),
    );
    annotations.insert("openWorldHint".to_owned(), Value::Bool(false));

    let mut listed = Map::new();
    listed.insert("name".to_owned(), Value::String(tool.name.clone()));
    if !title.is_empty() {
        listed.insert("title".to_owned(), Value::String(title));
    }
    listed.insert(
        "description".to_owned(),
        Value::String(tool.description.clone()),
    );
    listed.insert("inputSchema".to_owned(), input_schema);
    let has_output_schema = output_schema.is_some();
    if let Some(out) = output_schema {
        listed.insert("outputSchema".to_owned(), out);
    }
    listed.insert("annotations".to_owned(), Value::Object(annotations));

    Ok(CompiledTool {
        tool: tool.clone(),
        permission,
        operation_id: tool.operation.id.clone(),
        params,
        has_body,
        has_output_schema,
        listed: Value::Object(listed),
    })
}

fn success_response_schema(doc_op: &Value) -> Option<&Value> {
    let responses = doc_op.get("responses")?.as_object()?;
    for status in ["200", "201", "202"] {
        if let Some(resp) = responses.get(status) {
            return resp
                .get("content")
                .and_then(|c| c.get("application/json"))
                .and_then(|m| m.get("schema"));
        }
    }
    None
}

fn rewrite_refs(val: &Value) -> Value {
    match val {
        Value::Object(map) => {
            let mut out = Map::with_capacity(map.len());
            for (k, v) in map {
                if k == "$ref"
                    && let Some(s) = v.as_str()
                    && let Some(name) = s.strip_prefix(COMPONENT_PREFIX)
                {
                    out.insert(k.clone(), Value::String(format!("{DEFS_PREFIX}{name}")));
                } else {
                    out.insert(k.clone(), rewrite_refs(v));
                }
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(rewrite_refs).collect()),
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => val.clone(),
    }
}

fn collect_defs_refs(val: &Value, out: &mut Vec<String>) {
    match val {
        Value::Object(map) => {
            for (k, v) in map {
                if k == "$ref"
                    && let Some(s) = v.as_str()
                    && let Some(name) = s.strip_prefix(DEFS_PREFIX)
                {
                    out.push(name.to_owned());
                } else {
                    collect_defs_refs(v, out);
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_defs_refs(item, out);
            }
        }
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {}
    }
}

fn single_defs_ref(val: &Value) -> Option<&str> {
    let obj = val.as_object()?;
    if obj.len() != 1 {
        return None;
    }
    obj.get("$ref")
        .and_then(Value::as_str)
        .and_then(|s| s.strip_prefix(DEFS_PREFIX))
}

fn attach_defs(mut root: Value, components: &Map<String, Value>) -> Result<Value, String> {
    let mut initial = Vec::new();
    collect_defs_refs(&root, &mut initial);
    let mut pending: VecDeque<String> = initial.into();
    let mut visited: BTreeSet<String> = BTreeSet::new();
    let mut defs: BTreeMap<String, Value> = BTreeMap::new();

    while let Some(name) = pending.pop_front() {
        if !visited.insert(name.clone()) {
            continue;
        }
        let Some(comp) = components.get(&name) else {
            return Err(format!("the document has no schema named '{name}'"));
        };
        let rewritten = rewrite_refs(comp);
        let mut nested = Vec::new();
        collect_defs_refs(&rewritten, &mut nested);
        for n in nested {
            pending.push_back(n);
        }
        defs.insert(name, rewritten);
    }

    if defs.is_empty() {
        return Ok(root);
    }

    let mut defs_map = Map::with_capacity(defs.len());
    for (k, v) in defs {
        defs_map.insert(k, v);
    }
    if let Value::Object(ref mut obj) = root {
        obj.insert("$defs".to_owned(), Value::Object(defs_map));
    }
    Ok(root)
}

fn schema_type(val: &Value) -> Option<&str> {
    val.as_object()?.get("type")?.as_str()
}

/// Formats compiled tools as the tab-indented `mcp-tools` JSON manifest with trailing newline
/// (byte-for-byte identical to Go `mcp-tools` and Java `McpTesting.toolsDocument`).
pub(crate) fn format_manifest(tools: &[CompiledTool]) -> String {
    let list: Vec<Value> = tools.iter().map(|t| t.listed.clone()).collect();
    let mut doc = Map::new();
    doc.insert("tools".to_owned(), Value::Array(list));
    let val = Value::Object(doc);

    let mut buf = Vec::new();
    let formatter = PrettyFormatter::with_indent(b"\t");
    let mut ser = Serializer::with_formatter(&mut buf, formatter);
    if val.serialize(&mut ser).is_err() {
        return "{\"tools\":[]}\n".to_owned();
    }
    buf.push(b'\n');
    String::from_utf8(buf).unwrap_or_else(|_| "{\"tools\":[]}\n".to_owned())
}

/// Validates `tools` and emits the deterministic tab-indented `mcp-tools` manifest JSON without
/// needing runtime configuration, a rate limiter, or a database (`docs/contracts/mcp.md` §7).
///
/// # Errors
///
/// Returns [`StartupError`] if any tool breaks a declaration or OpenAPI schema rule.
pub fn manifest_json(tools: &[McpTool]) -> Result<String, StartupError> {
    match compile_tools(tools) {
        Ok(compiled) => Ok(format_manifest(&compiled)),
        Err(problems) => Err(StartupError::new(
            problems
                .into_iter()
                .map(|msg| Problem::new(Some("mcp"), Some("tools"), msg))
                .collect(),
        )),
    }
}

/// Checks that the committed manifest file at `path` equals `generated`, or rewrites it when
/// `MCP_UPDATE=true` or `MCP_UPDATE=1` is set in the environment.
///
/// # Errors
///
/// Returns a human-readable diagnostic message describing the missing file or first differing line.
pub fn check_committed(generated: &str, path: impl AsRef<Path>) -> Result<(), String> {
    let path = path.as_ref();
    let update = env::var("MCP_UPDATE")
        .map(|v| v.eq_ignore_ascii_case("true") || v == "1")
        .unwrap_or(false);
    if update {
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            fs::create_dir_all(parent)
                .map_err(|e| format!("cannot create directory {}: {e}", parent.display()))?;
        }
        fs::write(path, generated).map_err(|e| format!("cannot write {}: {e}", path.display()))?;
        return Ok(());
    }

    if !path.exists() {
        return Err(format!(
            "{} does not exist; write it with `mcp-tools --out {}` or run this test with MCP_UPDATE=1, then commit it",
            path.display(),
            path.display()
        ));
    }

    let current =
        fs::read_to_string(path).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
    if current != generated {
        return Err(format!(
            "{} is stale: the tools or their operations changed and the list was not regenerated (run with MCP_UPDATE=1 or `mcp-tools`, then commit)\n{}",
            path.display(),
            first_difference(&current, generated)
        ));
    }
    Ok(())
}

/// Test assertion helper matching Java `McpTesting.assertCommitted`: fails the test unless the
/// committed manifest file at `path` equals `generated` (rewriting it when `MCP_UPDATE=1` or
/// `MCP_UPDATE=true` is set).
///
/// # Panics
///
/// Panics with a diff pointing at the first differing line when the committed file is missing or
/// stale.
#[track_caller]
#[expect(
    clippy::panic,
    reason = "test assertion helper matching Java McpTesting.assertCommitted"
)]
pub fn assert_committed(generated: &str, path: impl AsRef<Path>) {
    if let Err(msg) = check_committed(generated, path) {
        panic!("{msg}");
    }
}

fn first_difference(committed: &str, generated: &str) -> String {
    let a: Vec<&str> = committed.split('\n').collect();
    let b: Vec<&str> = generated.split('\n').collect();
    let max_len = a.len().max(b.len());
    for i in 0..max_len {
        let x = a.get(i).copied().unwrap_or("(end of file)");
        let y = b.get(i).copied().unwrap_or("(end of file)");
        if x != y {
            return format!("line {}:\n- {x}\n+ {y}", i + 1);
        }
    }
    String::new()
}
