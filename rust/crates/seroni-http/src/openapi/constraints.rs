//! Applies [`crate::validate::Constraint`] values to OpenAPI JSON Schema nodes.

use std::any::TypeId;
use std::collections::{BTreeMap, HashMap};

use seroni_measure::Decimal;

use crate::openapi::node::{JsonNode, JsonValue};
use crate::validate::{Constraint, DescribedValidator, OneOfValue};

pub(crate) struct ConstraintIndex {
    by_type: HashMap<TypeId, ConstraintEntry>,
}

struct ConstraintEntry {
    fields: HashMap<String, Vec<Constraint>>,
    signature: String,
}

impl ConstraintIndex {
    pub(crate) fn new() -> Self {
        Self {
            by_type: HashMap::new(),
        }
    }

    pub(crate) fn collect(
        &mut self,
        v: &DescribedValidator,
        path: &str,
        problems: &mut Vec<String>,
    ) {
        let mut fields: HashMap<String, Vec<Constraint>> = HashMap::new();
        let mut sig_map: BTreeMap<String, String> = BTreeMap::new();
        for f in v.fields.iter() {
            for c in &f.constraints {
                self.collect_nested(c, &format!("{path}.{}", f.name), problems);
                if documents(c) {
                    fields.entry(f.name.clone()).or_default().push(c.clone());
                }
            }
        }
        for (name, list) in &fields {
            sig_map.insert(name.clone(), format!("{list:?}"));
        }
        let sig: String = sig_map
            .into_iter()
            .map(|(k, v)| format!("{k}={v};"))
            .collect();
        if let Some(existing) = self.by_type.get(&v.type_id) {
            if existing.signature != sig {
                problems.push(format!(
                    "{path}: two validators give {} different constraints; a type has one component, so give each its own body type or share the validator",
                    v.type_name
                ));
            }
        } else {
            self.by_type.insert(
                v.type_id,
                ConstraintEntry {
                    fields,
                    signature: sig,
                },
            );
        }
    }

    fn collect_nested(&mut self, c: &Constraint, path: &str, problems: &mut Vec<String>) {
        match c {
            Constraint::Valid(v) => self.collect(v, path, problems),
            Constraint::Each(el) => self.collect_nested(el, &format!("{path}[]"), problems),
            Constraint::None
            | Constraint::NotNull
            | Constraint::NotBlank
            | Constraint::MinLength(_)
            | Constraint::MaxLength(_)
            | Constraint::Pattern(_)
            | Constraint::Range { .. }
            | Constraint::Size { .. }
            | Constraint::OneOf(_) => {}
        }
    }

    pub(crate) fn of(&self, type_id: TypeId, field: &str) -> &[Constraint] {
        self.by_type
            .get(&type_id)
            .and_then(|e| e.fields.get(field))
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }
}

fn documents(c: &Constraint) -> bool {
    match c {
        Constraint::None | Constraint::NotNull | Constraint::Valid(_) => false,
        Constraint::Each(el) => documents(el),
        Constraint::NotBlank
        | Constraint::MinLength(_)
        | Constraint::MaxLength(_)
        | Constraint::Pattern(_)
        | Constraint::Range { .. }
        | Constraint::Size { .. }
        | Constraint::OneOf(_) => true,
    }
}

/// Applies all constraints for one property onto `schema`.
pub(crate) fn apply_constraints(
    schema: &mut JsonNode,
    list: &[Constraint],
    path: &str,
    problems: &mut Vec<String>,
) {
    let explicit_pattern = list.iter().any(|c| matches!(c, Constraint::Pattern(_)));
    for c in list {
        apply_one(schema, c, path, explicit_pattern, problems);
    }
}

fn apply_one(
    schema: &mut JsonNode,
    c: &Constraint,
    path: &str,
    explicit_pattern: bool,
    problems: &mut Vec<String>,
) {
    let kind = kind_of(schema);
    match c {
        Constraint::NotBlank => {
            if !require_kind(kind, "string", "notBlank", path, problems) {
                return;
            }
            tighten(schema, "minLength", "1", true);
            if !explicit_pattern {
                set_pattern(schema, r"\S", path, problems);
            }
        }
        Constraint::MinLength(n) => {
            if require_kind(kind, "string", "minLength", path, problems) {
                tighten(schema, "minLength", &n.to_string(), true);
            }
        }
        Constraint::MaxLength(n) => {
            if require_kind(kind, "string", "maxLength", path, problems) {
                tighten(schema, "maxLength", &n.to_string(), false);
            }
        }
        Constraint::Pattern(re) => {
            if !require_kind(kind, "string", "pattern", path, problems) {
                return;
            }
            if let Some(why) = ecma_problem(re) {
                problems.push(format!(
                    "{path}: the pattern {re} cannot be documented: {why}; use custom"
                ));
                return;
            }
            set_pattern(schema, &format!("^(?:{re})$"), path, problems);
        }
        Constraint::Range { min, max } => {
            if kind != "integer" && kind != "number" {
                problems.push(format!("{path}: range applies to a number, not a {kind}"));
                return;
            }
            tighten(schema, "minimum", min, true);
            tighten(schema, "maximum", max, false);
        }
        Constraint::Size { min, max } => {
            if require_kind(kind, "array", "size", path, problems) {
                tighten(schema, "minItems", &min.to_string(), true);
                tighten(schema, "maxItems", &max.to_string(), false);
            }
        }
        Constraint::OneOf(vals) => {
            if matches!(kind, "ref" | "array" | "object" | "any") {
                problems.push(format!(
                    "{path}: oneOf applies to a single value, not a {kind}"
                ));
                return;
            }
            let values: Vec<JsonValue> = vals
                .iter()
                .map(|v| match v {
                    OneOfValue::String(s) => JsonValue::String(s.clone()),
                    OneOfValue::Bool(b) => JsonValue::Bool(*b),
                    OneOfValue::Int(n) => JsonValue::Number(n.clone()),
                })
                .collect();
            if let Some(JsonValue::Array(existing)) = schema.get("enum") {
                for v in &values {
                    if !existing.contains(v) {
                        problems.push(format!(
                            "{path}: oneOf names {v:?}, which is not a constant of the enum"
                        ));
                        return;
                    }
                }
            }
            schema.set("enum", values);
        }
        Constraint::Each(el) => {
            if !require_kind(kind, "array", "each", path, problems) {
                return;
            }
            if let Some(JsonValue::Object(items)) = schema.get("items").cloned() {
                let mut cloned = items;
                let is_pat = matches!(el.as_ref(), Constraint::Pattern(_));
                apply_one(&mut cloned, el, &format!("{path}[]"), is_pat, problems);
                schema.set("items", cloned);
            }
        }
        Constraint::None | Constraint::NotNull | Constraint::Valid(_) => {}
    }
}

fn kind_of(schema: &JsonNode) -> &'static str {
    if schema.has("$ref") || schema.has("oneOf") {
        return "ref";
    }
    if let Some(JsonValue::String(t)) = schema.get("type") {
        match t.as_str() {
            "string" => return "string",
            "integer" => return "integer",
            "number" => return "number",
            "boolean" => return "boolean",
            "array" => return "array",
            "object" => return "object",
            _ => {}
        }
    }
    "any"
}

fn require_kind(
    kind: &str,
    wanted: &str,
    rule: &str,
    path: &str,
    problems: &mut Vec<String>,
) -> bool {
    if kind != wanted {
        let article = if wanted == "array" { "an " } else { "a " };
        problems.push(format!(
            "{path}: {rule} applies to {article}{wanted}, not a {kind}"
        ));
        return false;
    }
    true
}

fn set_pattern(schema: &mut JsonNode, pat: &str, path: &str, problems: &mut Vec<String>) {
    if let Some(JsonValue::String(existing)) = schema.get("pattern")
        && existing != pat
    {
        problems.push(format!(
            "{path}: two patterns apply to one value ({existing} and {pat})"
        ));
        return;
    }
    schema.set("pattern", pat);
}

fn tighten(schema: &mut JsonNode, key: &str, value: &str, lower: bool) {
    let replace = match schema.get(key) {
        None => true,
        Some(existing) => {
            let a = parse_num(existing);
            let b = Decimal::parse(value).ok();
            match (a, b) {
                (Some(a), Some(b)) => {
                    if lower {
                        b > a
                    } else {
                        b < a
                    }
                }
                _ => false,
            }
        }
    };
    if replace {
        schema.set(key, JsonValue::Number(value.to_owned()));
    }
}

fn parse_num(v: &JsonValue) -> Option<Decimal> {
    match v {
        JsonValue::Int(n) => Some(Decimal::from_i64(*n)),
        JsonValue::Number(s) => Decimal::parse(s).ok(),
        JsonValue::Object(_) | JsonValue::Array(_) | JsonValue::String(_) | JsonValue::Bool(_) => {
            None
        }
    }
}

/// Checks for non-ECMA-262 regex constructs (inline flags, possessive quantifiers, Java classes).
fn ecma_problem(re: &str) -> Option<&'static str> {
    if re.contains("(?i")
        || re.contains("(?m")
        || re.contains("(?s")
        || re.contains("(?u")
        || re.contains("(?x")
        || re.contains("(?-")
    {
        return Some("inline regex flags are not valid in ECMA-262");
    }
    if re.contains("\\A") || re.contains("\\z") || re.contains("\\Z") {
        return Some("\\A, \\z and \\Z are not valid in ECMA-262");
    }
    if re.contains("\\p{") || re.contains("\\P{") {
        return Some("Unicode property escapes are not portable without the u flag");
    }
    if re.contains("++") || re.contains("*+") || re.contains("?+") {
        return Some("possessive quantifiers are not valid in ECMA-262");
    }
    None
}
