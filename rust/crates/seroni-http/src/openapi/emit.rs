//! Deterministic OpenAPI 3.1 document emitter (OpenAPI contract sections 4–8).

use std::any::TypeId;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::OnceLock;

use regex::Regex;

use crate::openapi::constraints::{ConstraintIndex, apply_constraints};
use crate::openapi::node::{JsonNode, JsonValue};
use crate::openapi::schema::{FieldSchema, TypeSchema, UnionVariant};
use crate::validate::DescribedValidator;

const KEYWORDS: &[&str] = &[
    "$ref",
    "type",
    "const",
    "enum",
    "format",
    "contentEncoding",
    "pattern",
    "minLength",
    "maxLength",
    "minimum",
    "maximum",
    "items",
    "minItems",
    "maxItems",
    "uniqueItems",
    "properties",
    "required",
    "additionalProperties",
    "oneOf",
    "discriminator",
    "default",
    "description",
];

const METHOD_ORDER: &[&str] = &["GET", "PUT", "POST", "DELETE", "PATCH"];
const ERROR_COMPONENT: &str = "Error";
const DPOP_DESCRIPTION: &str = "A FlowCatalyst field access token as `Authorization: DPoP <token>`, with a `DPoP` proof header (RFC 9449, ES256). The application answers `401` with a `DPoP-Nonce` header when the proof needs its nonce.";

/// OpenAPI `info` block (`title`, `version`).
#[derive(Debug, Clone)]
pub struct OpenApiInfo {
    /// API title.
    pub title: String,
    /// API version string.
    pub version: String,
}

impl OpenApiInfo {
    /// Creates an [`OpenApiInfo`].
    pub fn new(title: impl Into<String>, version: impl Into<String>) -> Self {
        Self {
            title: title.into(),
            version: version.into(),
        }
    }
}

/// Authentication mechanism documented under `components.securitySchemes`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SecurityScheme {
    /// Cookie API key (`apiKey` in `cookie`).
    Cookie(String),
    /// Header API key (`apiKey` in `header`).
    Header(String),
    /// HTTP Bearer token with `bearerFormat` (for example `"JWT"`).
    Bearer(String),
    /// HTTP Basic auth.
    Basic,
    /// RFC 9449 DPoP (`fc-field+jwt`).
    DPoP,
}

/// Named security scheme contributed by an authentication module.
#[derive(Debug, Clone)]
pub struct NamedSecurityScheme {
    /// Scheme name (`session`, `bearer`, `basic`, `dpop`, ...).
    pub name: String,
    /// Scheme definition.
    pub scheme: SecurityScheme,
    /// Contributing module id (for diagnostics).
    pub module: String,
}

/// How a query parameter is read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueryMode {
    /// Required single value.
    Required,
    /// Optional single value.
    Optional,
    /// Optional single value with a default.
    Default,
    /// Repeated value (`?status=A&status=B`).
    List,
}

/// Path parameter specification.
#[derive(Debug, Clone)]
pub struct ParamSpec {
    /// Parameter name (matches `{name}` in route pattern).
    pub name: String,
    /// Parameter value schema.
    pub schema: TypeSchema,
}

/// Query parameter specification.
#[derive(Debug, Clone)]
pub struct QuerySpec {
    /// Query parameter name.
    pub name: String,
    /// Element schema.
    pub schema: TypeSchema,
    /// Reading mode.
    pub mode: QueryMode,
    /// Optional default JSON value (only used for [`QueryMode::Default`]).
    pub default: Option<JsonValue>,
}

/// Expected failure status documented by an operation.
#[derive(Debug, Clone)]
pub struct DeclaredError {
    /// HTTP status code (`400..=599`).
    pub status: u16,
    /// Machine error code.
    pub code: String,
    /// Human-readable description.
    pub message: String,
}

/// Complete specification of one typed HTTP operation for OpenAPI emission.
#[derive(Debug, Clone)]
pub struct OperationSpec {
    /// HTTP method (`GET`, `PUT`, `POST`, `DELETE`, `PATCH`).
    pub method: String,
    /// Path pattern with `{param}` placeholders.
    pub pattern: String,
    /// Unique operation id.
    pub id: String,
    /// Optional short summary.
    pub summary: Option<String>,
    /// Optional longer description.
    pub description: Option<String>,
    /// Operation tags.
    pub tags: Vec<String>,
    /// Path parameters (emitted in pattern order regardless of declaration order).
    pub path_params: Vec<ParamSpec>,
    /// Query parameters (emitted in declaration order).
    pub query_params: Vec<QuerySpec>,
    /// Optional request body schema and optional validator.
    pub body: Option<TypeSchema>,
    /// Optional request body validator (drives JSON Schema constraints).
    pub body_validator: Option<DescribedValidator>,
    /// Optional response body schema (`None` means `204 No Content`).
    pub response: Option<TypeSchema>,
    /// Success status code (200, 201, 202, 204).
    pub status: u16,
    /// Whether the operation requires an authenticated context.
    pub requires_context: bool,
    /// Optional required permission string (`x-fw-permission`).
    pub permission: Option<String>,
    /// Whether the operation is restricted to platform operators (`x-fw-operators-only: true`).
    pub operators_only: bool,
    /// Expected domain errors.
    pub errors: Vec<DeclaredError>,
    /// Build-time problems discovered while constructing the operation.
    pub problems: Vec<String>,
}

impl OperationSpec {
    /// Human label used in diagnostic messages.
    pub fn label(&self) -> String {
        if !self.id.is_empty() {
            self.id.clone()
        } else {
            format!("{} {}", self.method, self.pattern)
        }
    }

    fn documented_statuses(&self) -> Vec<u16> {
        let mut set = BTreeSet::new();
        if self.body.is_some() || !self.path_params.is_empty() || !self.query_params.is_empty() {
            set.insert(400);
        }
        if self.requires_context {
            set.insert(401);
            set.insert(403);
        }
        if self.body.is_some() {
            set.insert(413);
            set.insert(415);
        }
        for e in &self.errors {
            set.insert(e.status);
        }
        set.into_iter().collect()
    }
}

/// Complete input for [`emit`].
#[derive(Debug, Default, Clone)]
pub struct OpenApiInput {
    /// Document `info` block (`None` allowed only when `operations_only = true`).
    pub info: Option<OpenApiInfo>,
    /// Operations to emit.
    pub operations: Vec<OperationSpec>,
    /// Contributed security schemes.
    pub security: Vec<NamedSecurityScheme>,
    /// Extra problems collected prior to emission.
    pub problems: Vec<String>,
    /// Skip whole-document checks (missing `info`, missing security scheme) during server startup.
    pub operations_only: bool,
}

fn scheme_name_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "static regex is valid")]
        Regex::new("^[A-Za-z][A-Za-z0-9_-]*$").expect("valid scheme regex")
    })
}

fn pattern_param_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "static regex is valid")]
        Regex::new(r"\{([a-z][A-Za-z0-9]*)\}").expect("valid pattern param regex")
    })
}

/// Emits a deterministic OpenAPI 3.1 JSON document (byte-identical to Java/Go) or returns all
/// accumulated validation problems.
pub fn emit(input: OpenApiInput) -> Result<Vec<u8>, Vec<String>> {
    let mut problems = input.problems;
    let mut security_by_name: HashMap<String, SecurityScheme> = HashMap::new();
    let mut scheme_names: Vec<String> = Vec::new();
    for s in input.security {
        if !scheme_name_re().is_match(&s.name) {
            problems.push(format!(
                "security scheme '{}' must match [A-Za-z][A-Za-z0-9_-]*",
                s.name
            ));
        } else if security_by_name.contains_key(&s.name) {
            problems.push(format!(
                "security scheme '{}' is contributed twice (module '{}')",
                s.name, s.module
            ));
        } else {
            security_by_name.insert(s.name.clone(), s.scheme);
            scheme_names.push(s.name);
        }
    }

    let mut info_node = JsonNode::new();
    if let Some(info) = &input.info {
        info_node.set("title", info.title.clone());
        info_node.set("version", info.version.clone());
    } else if !input.operations_only {
        problems.push(
            "the document has no info: call info(title, version) once, at declaration".to_owned(),
        );
    }

    let mut constraints = ConstraintIndex::new();
    for op in &input.operations {
        if let Some(v) = &op.body_validator {
            constraints.collect(v, &format!("{}.body", op.label()), &mut problems);
        }
    }

    let mut walker = Walker::new(constraints);
    walker.reserve(ERROR_COMPONENT, error_schema());

    let scheme_order = order_schemes(&scheme_names);
    let mut paths: BTreeMap<String, HashMap<String, JsonNode>> = BTreeMap::new();
    let mut seen_ids: HashMap<String, (String, String)> = HashMap::new();
    let mut seen_shapes: HashMap<String, String> = HashMap::new();
    let mut tag_set: BTreeSet<String> = BTreeSet::new();

    for op in &input.operations {
        let label = op.label();
        for p in &op.problems {
            problems.push(format!("{label}: {p}"));
        }
        if !op.id.is_empty() {
            if let Some((first_m, first_p)) = seen_ids.get(&op.id) {
                problems.push(format!(
                    "{}: two operations have this id ({first_m} {first_p} and {} {})",
                    op.id, op.method, op.pattern
                ));
                continue;
            }
            seen_ids.insert(op.id.clone(), (op.method.clone(), op.pattern.clone()));
        }
        let shape = format!(
            "{} {}",
            op.method,
            pattern_param_re().replace_all(&op.pattern, "{}")
        );
        if let Some(prev) = seen_shapes.get(&shape) {
            problems.push(format!(
                "{label}: {} {} collides with {prev}",
                op.method, op.pattern
            ));
            continue;
        }
        seen_shapes.insert(shape, label.clone());
        if !op.problems.is_empty() {
            continue;
        }
        if op.requires_context && scheme_names.is_empty() && !input.operations_only {
            problems.push(format!(
                "{label}: the operation requires a context but no security scheme was contributed"
            ));
        }
        for t in &op.tags {
            tag_set.insert(t.clone());
        }
        let op_node = walker.emit_operation(op, &scheme_order, &mut problems);
        paths
            .entry(op.pattern.clone())
            .or_default()
            .insert(op.method.clone(), op_node);
    }

    if !problems.is_empty() {
        return Err(dedupe(problems));
    }

    let mut doc = JsonNode::new()
        .with("openapi", "3.1.0")
        .with("info", info_node);

    let mut paths_node = JsonNode::new();
    for (pat, methods) in paths {
        let mut item = JsonNode::new();
        for &m in METHOD_ORDER {
            if let Some(op_node) = methods.get(m) {
                item.set(m.to_lowercase(), op_node.clone());
            }
        }
        paths_node.set(pat, item);
    }
    doc.set("paths", paths_node);

    let mut schemas_node = JsonNode::new();
    for (name, schema) in walker.components {
        schemas_node.set(name, canonical(&schema));
    }
    let mut components = JsonNode::new().with("schemas", schemas_node).with(
        "responses",
        JsonNode::new().with(
            ERROR_COMPONENT,
            json_response("Error", schema_ref(ERROR_COMPONENT)),
        ),
    );
    if !scheme_order.is_empty() {
        let mut schemes = JsonNode::new();
        for name in &scheme_order {
            if let Some(s) = security_by_name.get(name) {
                schemes.set(name.clone(), emit_security_scheme(s));
            }
        }
        components.set("securitySchemes", schemes);
    }
    doc.set("components", components);

    if !tag_set.is_empty() {
        let tags: Vec<JsonValue> = tag_set
            .into_iter()
            .map(|t| JsonValue::Object(JsonNode::new().with("name", t)))
            .collect();
        doc.set("tags", tags);
    }

    Ok(doc.to_pretty_bytes())
}

struct Walker {
    constraints: ConstraintIndex,
    components: BTreeMap<String, JsonNode>,
    owners: HashMap<String, TypeId>,
}

impl Walker {
    fn new(constraints: ConstraintIndex) -> Self {
        Self {
            constraints,
            components: BTreeMap::new(),
            owners: HashMap::new(),
        }
    }

    fn reserve(&mut self, name: &str, schema: JsonNode) {
        self.components.insert(name.to_owned(), schema);
    }

    fn emit_operation(
        &mut self,
        op: &OperationSpec,
        schemes: &[String],
        problems: &mut Vec<String>,
    ) -> JsonNode {
        let label = op.label();
        let mut o = JsonNode::new().with("operationId", op.id.clone());
        if let Some(summary) = &op.summary
            && !summary.is_empty()
        {
            o.set("summary", summary.clone());
        }
        if let Some(desc) = &op.description
            && !desc.is_empty()
        {
            o.set("description", desc.clone());
        }
        if !op.tags.is_empty() {
            let tags: Vec<JsonValue> = op
                .tags
                .iter()
                .map(|t| JsonValue::String(t.clone()))
                .collect();
            o.set("tags", tags);
        }

        let mut parameters: Vec<JsonValue> = Vec::new();
        for cap in pattern_param_re().captures_iter(&op.pattern) {
            if let Some(m) = cap.get(1) {
                let pname = m.as_str();
                if let Some(p) = op.path_params.iter().find(|p| p.name == pname) {
                    let s = self.walk(&p.schema, &format!("{label}.path.{}", p.name), problems);
                    parameters.push(JsonValue::Object(
                        JsonNode::new()
                            .with("name", p.name.clone())
                            .with("in", "path")
                            .with("required", true)
                            .with("schema", canonical(&s)),
                    ));
                }
            }
        }
        for q in &op.query_params {
            let mut param = JsonNode::new()
                .with("name", q.name.clone())
                .with("in", "query")
                .with("required", q.mode == QueryMode::Required);
            let mut element = self.walk(&q.schema, &format!("{label}.query.{}", q.name), problems);
            if q.mode == QueryMode::List {
                param.set("style", "form");
                param.set("explode", true);
                let arr = JsonNode::typed("array").with("items", element);
                param.set("schema", canonical(&arr));
            } else {
                if q.mode == QueryMode::Default
                    && let Some(def) = &q.default
                {
                    element.set("default", def.clone());
                }
                param.set("schema", canonical(&element));
            }
            parameters.push(JsonValue::Object(param));
        }
        if !parameters.is_empty() {
            o.set("parameters", parameters);
        }

        if let Some(body) = &op.body {
            let schema = self.walk(body, &format!("{label}.body"), problems);
            if !schema.has("$ref") && !schema.is_empty() {
                problems.push(format!(
                    "{label}.body: a request body must be a struct or union"
                ));
            }
            o.set(
                "requestBody",
                JsonNode::new()
                    .with("required", true)
                    .with("content", json_content(schema)),
            );
        }

        let mut responses = JsonNode::new();
        if let Some(resp) = &op.response {
            let schema = self.walk(resp, &format!("{label}.response"), problems);
            if !schema.has("$ref") && !schema.is_empty() {
                problems.push(format!(
                    "{label}.response: a response must be a struct, union, or NoBody"
                ));
            }
            responses.set(
                op.status.to_string(),
                json_response(success_text(op.status), schema),
            );
        } else {
            responses.set("204", JsonNode::new().with("description", "No Content"));
        }

        let mut declared: BTreeMap<u16, Vec<&DeclaredError>> = BTreeMap::new();
        for e in &op.errors {
            declared.entry(e.status).or_default().push(e);
        }
        for status in op.documented_statuses() {
            if let Some(errs) = declared.get(&status) {
                let mut lines: Vec<String> = errs
                    .iter()
                    .map(|e| format!("{}: {}", e.code, e.message))
                    .collect();
                lines.sort();
                responses.set(
                    status.to_string(),
                    json_response(&lines.join("\n"), schema_ref(ERROR_COMPONENT)),
                );
            } else {
                responses.set(status.to_string(), response_ref());
            }
        }
        responses.set("default", response_ref());
        o.set("responses", responses);

        if op.requires_context && !schemes.is_empty() {
            let security: Vec<JsonValue> = schemes
                .iter()
                .map(|n| {
                    JsonValue::Object(JsonNode::new().with(n.clone(), Vec::<JsonValue>::new()))
                })
                .collect();
            o.set("security", security);
        }
        if let Some(perm) = &op.permission
            && !perm.is_empty()
        {
            o.set("x-fw-permission", perm.clone());
        }
        if op.operators_only {
            o.set("x-fw-operators-only", true);
        }
        o
    }

    fn walk(&mut self, ts: &TypeSchema, path: &str, problems: &mut Vec<String>) -> JsonNode {
        match ts {
            TypeSchema::Inline(node) => node.clone(),
            TypeSchema::Enum { values } => {
                let items: Vec<JsonValue> = values
                    .iter()
                    .map(|v| JsonValue::String(v.clone()))
                    .collect();
                JsonNode::typed("string").with("enum", items)
            }
            TypeSchema::Array {
                items,
                unique_items,
            } => {
                let item_schema = self.walk(items, &format!("{path}[]"), problems);
                let mut node = JsonNode::typed("array").with("items", item_schema);
                if *unique_items {
                    node.set("uniqueItems", true);
                }
                node
            }
            TypeSchema::Map { values } => {
                let val_schema = self.walk(values, &format!("{path}{{}}"), problems);
                JsonNode::typed("object").with("additionalProperties", val_schema)
            }
            TypeSchema::Any => JsonNode::new(),
            TypeSchema::Object {
                type_id,
                name,
                fields,
            } => {
                if self.claim_component(name, *type_id, path, problems) {
                    let obj = self.build_object(*type_id, fields, None, path, problems);
                    self.components.insert(name.clone(), obj);
                }
                schema_ref(name)
            }
            TypeSchema::TaggedUnion {
                type_id,
                name,
                property_name,
                variants,
            } => {
                if self.claim_component(name, *type_id, path, problems) {
                    let mut sorted: Vec<&UnionVariant> = variants.iter().collect();
                    sorted.sort_by(|a, b| a.tag_value.cmp(&b.tag_value));
                    let mut one_of: Vec<JsonValue> = Vec::with_capacity(sorted.len());
                    let mut mapping = JsonNode::new();
                    for v in sorted {
                        let v_ref = self.walk_union_variant(
                            property_name,
                            &v.tag_value,
                            &v.schema,
                            &format!("{path}.{}", v.tag_value),
                            problems,
                        );
                        if let Some(JsonValue::String(r)) = v_ref.get("$ref") {
                            mapping.set(v.tag_value.clone(), r.clone());
                        }
                        one_of.push(JsonValue::Object(v_ref));
                    }
                    let disc = JsonNode::new()
                        .with("propertyName", property_name.clone())
                        .with("mapping", mapping);
                    let u = JsonNode::new()
                        .with("oneOf", one_of)
                        .with("discriminator", disc);
                    self.components.insert(name.clone(), u);
                }
                schema_ref(name)
            }
            TypeSchema::OneOf {
                type_id,
                name,
                variants,
            } => {
                if self.claim_component(name, *type_id, path, problems) {
                    let mut one_of: Vec<JsonValue> = Vec::with_capacity(variants.len());
                    for (idx, v) in variants.iter().enumerate() {
                        let s = self.walk(v, &format!("{path}[{idx}]"), problems);
                        one_of.push(JsonValue::Object(s));
                    }
                    let u = JsonNode::new().with("oneOf", one_of);
                    self.components.insert(name.clone(), u);
                }
                schema_ref(name)
            }
        }
    }

    fn walk_union_variant(
        &mut self,
        disc_prop: &str,
        disc_val: &str,
        schema: &TypeSchema,
        path: &str,
        problems: &mut Vec<String>,
    ) -> JsonNode {
        if let TypeSchema::Object {
            type_id,
            name,
            fields,
        } = schema
        {
            if self.claim_component(name, *type_id, path, problems) {
                let obj = self.build_object(
                    *type_id,
                    fields,
                    Some((disc_prop, disc_val)),
                    path,
                    problems,
                );
                self.components.insert(name.clone(), obj);
            }
            return schema_ref(name);
        }
        self.walk(schema, path, problems)
    }

    fn claim_component(
        &mut self,
        name: &str,
        type_id: TypeId,
        path: &str,
        problems: &mut Vec<String>,
    ) -> bool {
        if let Some(&existing) = self.owners.get(name) {
            if existing != type_id {
                problems.push(format!(
                    "{path}: two different types share component name '{name}'"
                ));
            }
            return false;
        }
        if self.components.contains_key(name) {
            problems.push(format!("{path}: component name '{name}' is reserved"));
            return false;
        }
        self.owners.insert(name.to_owned(), type_id);
        // Reserve slot immediately to break recursive cycles.
        self.components.insert(name.to_owned(), JsonNode::new());
        true
    }

    fn build_object(
        &mut self,
        type_id: TypeId,
        fields: &[FieldSchema],
        discriminator: Option<(&str, &str)>,
        path: &str,
        problems: &mut Vec<String>,
    ) -> JsonNode {
        let mut properties = JsonNode::new();
        let mut required: Vec<JsonValue> = Vec::new();
        if let Some((prop, val)) = discriminator {
            properties.set(prop, JsonNode::typed("string").with("const", val));
            required.push(JsonValue::String(prop.to_owned()));
        }
        for f in fields {
            if let Some((prop, _)) = discriminator
                && f.name == prop
            {
                continue;
            }
            let fpath = format!("{path}.{}", f.name);
            let mut prop_schema = self.walk(&f.schema, &fpath, problems);
            let list = self.constraints.of(type_id, &f.name).to_vec();
            if !list.is_empty() {
                apply_constraints(&mut prop_schema, &list, &fpath, problems);
            }
            properties.set(f.name.clone(), prop_schema);
            if f.required {
                required.push(JsonValue::String(f.name.clone()));
            }
        }
        let mut obj = JsonNode::typed("object").with("properties", properties);
        if !required.is_empty() {
            obj.set("required", required);
        }
        obj.set("additionalProperties", false);
        obj
    }
}

fn order_schemes(names: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(names.len());
    if names.iter().any(|n| n == "session") {
        out.push("session".to_owned());
    }
    if names.iter().any(|n| n == "bearer") {
        out.push("bearer".to_owned());
    }
    let mut rest: Vec<String> = names
        .iter()
        .filter(|n| *n != "session" && *n != "bearer")
        .cloned()
        .collect();
    rest.sort();
    out.extend(rest);
    out
}

fn emit_security_scheme(scheme: &SecurityScheme) -> JsonNode {
    match scheme {
        SecurityScheme::Cookie(name) => JsonNode::new()
            .with("type", "apiKey")
            .with("in", "cookie")
            .with("name", name.clone()),
        SecurityScheme::Header(name) => JsonNode::new()
            .with("type", "apiKey")
            .with("in", "header")
            .with("name", name.clone()),
        SecurityScheme::Bearer(format) => JsonNode::new()
            .with("type", "http")
            .with("scheme", "bearer")
            .with("bearerFormat", format.clone()),
        SecurityScheme::Basic => JsonNode::new().with("type", "http").with("scheme", "basic"),
        SecurityScheme::DPoP => JsonNode::new()
            .with("type", "http")
            .with("scheme", "DPoP")
            .with("bearerFormat", "fc-field+jwt")
            .with("description", DPOP_DESCRIPTION),
    }
}

fn error_schema() -> JsonNode {
    let details = JsonNode::typed("object").with("additionalProperties", JsonNode::typed("string"));
    let props = JsonNode::new()
        .with("error", JsonNode::typed("string"))
        .with("message", JsonNode::typed("string"))
        .with("details", details);
    JsonNode::typed("object")
        .with("properties", props)
        .with(
            "required",
            vec![
                JsonValue::String("error".to_owned()),
                JsonValue::String("message".to_owned()),
            ],
        )
        .with("additionalProperties", false)
}

fn schema_ref(name: &str) -> JsonNode {
    JsonNode::new().with("$ref", format!("#/components/schemas/{name}"))
}

fn response_ref() -> JsonNode {
    JsonNode::new().with("$ref", format!("#/components/responses/{ERROR_COMPONENT}"))
}

fn json_content(schema: JsonNode) -> JsonNode {
    let media = JsonNode::new().with("schema", canonical(&schema));
    JsonNode::new().with("application/json", media)
}

fn json_response(description: &str, schema: JsonNode) -> JsonNode {
    JsonNode::new()
        .with("description", description)
        .with("content", json_content(schema))
}

const fn success_text(status: u16) -> &'static str {
    match status {
        201 => "Created",
        202 => "Accepted",
        _ => "OK",
    }
}

fn canonical(schema: &JsonNode) -> JsonNode {
    let mut out = JsonNode::new();
    for &k in KEYWORDS {
        let Some(v) = schema.get(k) else {
            continue;
        };
        match (k, v) {
            ("items", JsonValue::Object(item)) => {
                out.set(k, canonical(item));
            }
            ("additionalProperties", JsonValue::Object(ap)) => {
                out.set(k, canonical(ap));
            }
            ("properties", JsonValue::Object(props)) => {
                let mut sorted_props = JsonNode::new();
                for (name, pv) in props.iter() {
                    if let JsonValue::Object(po) = pv {
                        sorted_props.set(name, canonical(po));
                    } else {
                        sorted_props.set(name, pv.clone());
                    }
                }
                out.set(k, sorted_props);
            }
            ("oneOf", JsonValue::Array(list)) => {
                let items: Vec<JsonValue> = list
                    .iter()
                    .map(|item| {
                        if let JsonValue::Object(o) = item {
                            JsonValue::Object(canonical(o))
                        } else {
                            item.clone()
                        }
                    })
                    .collect();
                out.set(k, items);
            }
            ("discriminator", JsonValue::Object(d)) => {
                let mut sorted_mapping = JsonNode::new();
                if let Some(JsonValue::Object(m)) = d.get("mapping") {
                    let mut keys: Vec<&str> = m.iter().map(|(k, _)| k).collect();
                    keys.sort_unstable();
                    for mk in keys {
                        if let Some(mv) = m.get(mk) {
                            sorted_mapping.set(mk, mv.clone());
                        }
                    }
                }
                let mut disc = JsonNode::new();
                if let Some(pn) = d.get("propertyName") {
                    disc.set("propertyName", pn.clone());
                }
                disc.set("mapping", sorted_mapping);
                out.set(k, disc);
            }
            (_, val) => {
                out.set(k, val.clone());
            }
        }
    }
    out
}

fn dedupe(items: Vec<String>) -> Vec<String> {
    let mut seen = BTreeSet::new();
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        if seen.insert(item.clone()) {
            out.push(item);
        }
    }
    out
}
