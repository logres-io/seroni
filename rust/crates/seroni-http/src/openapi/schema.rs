//! Schema model and [`ApiSchema`] trait for Rust wire types.

use std::any::TypeId;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use indexmap::IndexMap;
use jiff::Timestamp;
use jiff::civil::Date;
use serde::de::Error as DeError;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use seroni_core::{ApplicationCode, ClientId, CorrelationId, PrincipalId};
use seroni_measure::{Currency, Decimal, Money, Quantity, Unit, UnitPrice};
use uuid::Uuid;

use crate::openapi::node::{JsonNode, JsonValue};

/// One property of an object schema.
#[derive(Debug, Clone)]
pub struct FieldSchema {
    /// JSON property name.
    pub name: String,
    /// Whether the property is listed in `required`.
    pub required: bool,
    /// Property value schema.
    pub schema: TypeSchema,
}

/// One variant of a discriminated union (`#[serde(tag = "...")]`).
#[derive(Debug, Clone)]
pub struct UnionVariant {
    /// Discriminator literal value (for example `"circle"`).
    pub tag_value: String,
    /// Inner object schema for this variant.
    pub schema: TypeSchema,
}

/// Declarative schema representation returned by [`ApiSchema::type_schema`].
#[derive(Debug, Clone)]
pub enum TypeSchema {
    /// Inline JSON Schema object (primitives, strings, formats, patterns, descriptions, etc.).
    Inline(JsonNode),
    /// Closed string enum (`{"type": "string", "enum": [...]}`).
    Enum {
        /// Allowed wire values in declaration order.
        values: Vec<String>,
    },
    /// Array schema (`{"type": "array", "items": ...}` with optional `uniqueItems`).
    Array {
        /// Element schema.
        items: Box<Self>,
        /// True for set collections (`HashSet`, `BTreeSet`).
        unique_items: bool,
    },
    /// String-keyed map (`{"type": "object", "additionalProperties": ...}`).
    Map {
        /// Map value schema.
        values: Box<Self>,
    },
    /// Named component object schema.
    Object {
        /// Rust [`TypeId`] used to detect distinct types colliding on one component name and to
        /// match validator constraints.
        type_id: TypeId,
        /// Component name under `#/components/schemas/<name>`.
        name: String,
        /// Fields in declaration order.
        fields: Vec<FieldSchema>,
    },
    /// Named component discriminated union (`oneOf` + `discriminator`).
    TaggedUnion {
        /// Rust [`TypeId`].
        type_id: TypeId,
        /// Component name under `#/components/schemas/<name>`.
        name: String,
        /// Discriminator property name (for example `"kind"`).
        property_name: String,
        /// Union variants (sorted by `tag_value` during emission).
        variants: Vec<UnionVariant>,
    },
    /// Named component untagged `oneOf` union.
    OneOf {
        /// Rust [`TypeId`].
        type_id: TypeId,
        /// Component name under `#/components/schemas/<name>`.
        name: String,
        /// Variant schemas in declaration order.
        variants: Vec<Self>,
    },
    /// Unconstrained JSON value (`{}`).
    Any,
}

/// Manual schema builder for custom value types (such as application-specific scalars or inline
/// schemas).
#[derive(Debug, Clone)]
pub struct Schema {
    node: JsonNode,
}

impl Schema {
    /// `{"type": "string"}`.
    pub fn string() -> Self {
        Self {
            node: JsonNode::typed("string"),
        }
    }

    /// `{"type": "integer", "format": "int32"}`.
    pub fn int32() -> Self {
        Self {
            node: JsonNode::formatted("integer", "int32"),
        }
    }

    /// `{"type": "integer", "format": "int64"}`.
    pub fn int64() -> Self {
        Self {
            node: JsonNode::formatted("integer", "int64"),
        }
    }

    /// `{"type": "number", "format": "double"}`.
    pub fn double() -> Self {
        Self {
            node: JsonNode::formatted("number", "double"),
        }
    }

    /// `{"type": "boolean"}`.
    pub fn bool() -> Self {
        Self {
            node: JsonNode::typed("boolean"),
        }
    }

    /// Sets `"format"`.
    pub fn format(mut self, f: impl Into<String>) -> Self {
        self.node.set("format", f.into());
        self
    }

    /// Sets `"contentEncoding"`.
    pub fn content_encoding(mut self, enc: impl Into<String>) -> Self {
        self.node.set("contentEncoding", enc.into());
        self
    }

    /// Sets `"pattern"`.
    pub fn pattern(mut self, re: impl Into<String>) -> Self {
        self.node.set("pattern", re.into());
        self
    }

    /// Sets `"minLength"`.
    pub fn min_length(mut self, n: i64) -> Self {
        self.node.set("minLength", n);
        self
    }

    /// Sets `"maxLength"`.
    pub fn max_length(mut self, n: i64) -> Self {
        self.node.set("maxLength", n);
        self
    }

    /// Sets `"minimum"` as raw JSON number text.
    pub fn minimum(mut self, n: impl Into<String>) -> Self {
        self.node.set("minimum", JsonValue::Number(n.into()));
        self
    }

    /// Sets `"maximum"` as raw JSON number text.
    pub fn maximum(mut self, n: impl Into<String>) -> Self {
        self.node.set("maximum", JsonValue::Number(n.into()));
        self
    }

    /// Sets `"const"` to a string literal.
    pub fn const_str(mut self, v: impl Into<String>) -> Self {
        self.node.set("const", v.into());
        self
    }

    /// Sets `"const"` to a boolean literal.
    pub fn const_bool(mut self, v: bool) -> Self {
        self.node.set("const", v);
        self
    }

    /// Sets `"enum"` to string values.
    pub fn enum_values(mut self, values: &[&str]) -> Self {
        self.node.set(
            "enum",
            values
                .iter()
                .map(|s| JsonValue::String((*s).to_owned()))
                .collect::<Vec<_>>(),
        );
        self
    }

    /// Sets `"description"`.
    pub fn description(mut self, desc: impl Into<String>) -> Self {
        self.node.set("description", desc.into());
        self
    }

    /// Converts this builder into a [`TypeSchema::Inline`].
    pub fn into_type_schema(self) -> TypeSchema {
        TypeSchema::Inline(self.node)
    }

    /// Returns the underlying [`JsonNode`].
    pub fn into_node(self) -> JsonNode {
        self.node
    }
}

/// Trait implemented by wire types (usually via `#[derive(ApiSchema)]`) so the OpenAPI 3.1
/// emitter can produce deterministic schemas without reflection.
#[diagnostic::on_unimplemented(
    message = "`{Self}` cannot be described in the OpenAPI 3.1 document",
    label = "derive `seroni_http::openapi::ApiSchema` on `{Self}`",
    note = "use dedicated wire DTOs (never domain aggregates or `ProtectedValue`) and derive `ApiSchema` alongside `Serialize`/`Deserialize`"
)]
pub trait ApiSchema: 'static {
    /// True only for `Option<T>`.
    const IS_OPTIONAL: bool = false;

    /// Component name fragment (for example `"Widget"`, `"CursorPageWidget"`).
    fn type_name() -> String;

    /// Returns this type's OpenAPI schema tree.
    fn type_schema() -> TypeSchema;
}

/// Wrapper for binary payloads serialized as base64 strings (`contentEncoding: "base64"`).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Base64Bytes(pub Vec<u8>);

impl Serialize for Base64Bytes {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let encoded = BASE64_STANDARD.encode(&self.0);
        serializer.serialize_str(&encoded)
    }
}

impl<'de> Deserialize<'de> for Base64Bytes {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let s = String::deserialize(deserializer)?;
        BASE64_STANDARD
            .decode(s)
            .map(Self)
            .map_err(D::Error::custom)
    }
}

impl ApiSchema for Base64Bytes {
    fn type_name() -> String {
        "Bytes".to_owned()
    }

    fn type_schema() -> TypeSchema {
        Schema::string()
            .content_encoding("base64")
            .into_type_schema()
    }
}

/// Wrapper for `std::time::Duration` serialized as ISO-8601 duration (`format: "duration"`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IsoDuration(pub Duration);

impl ApiSchema for IsoDuration {
    fn type_name() -> String {
        "Duration".to_owned()
    }

    fn type_schema() -> TypeSchema {
        Schema::string().format("duration").into_type_schema()
    }
}

// ---- Standard Rust & framework scalar implementations -------------------------------------------

impl ApiSchema for String {
    fn type_name() -> String {
        "String".to_owned()
    }

    fn type_schema() -> TypeSchema {
        Schema::string().into_type_schema()
    }
}

impl ApiSchema for bool {
    fn type_name() -> String {
        "Boolean".to_owned()
    }

    fn type_schema() -> TypeSchema {
        Schema::bool().into_type_schema()
    }
}

impl ApiSchema for i32 {
    fn type_name() -> String {
        "Int32".to_owned()
    }

    fn type_schema() -> TypeSchema {
        Schema::int32().into_type_schema()
    }
}

impl ApiSchema for i64 {
    fn type_name() -> String {
        "Int64".to_owned()
    }

    fn type_schema() -> TypeSchema {
        Schema::int64().into_type_schema()
    }
}

impl ApiSchema for f64 {
    fn type_name() -> String {
        "Double".to_owned()
    }

    fn type_schema() -> TypeSchema {
        Schema::double().into_type_schema()
    }
}

impl ApiSchema for Duration {
    fn type_name() -> String {
        "Duration".to_owned()
    }

    fn type_schema() -> TypeSchema {
        Schema::string().format("duration").into_type_schema()
    }
}

impl ApiSchema for Timestamp {
    fn type_name() -> String {
        "Instant".to_owned()
    }

    fn type_schema() -> TypeSchema {
        Schema::string().format("date-time").into_type_schema()
    }
}

impl ApiSchema for Date {
    fn type_name() -> String {
        "Date".to_owned()
    }

    fn type_schema() -> TypeSchema {
        Schema::string().format("date").into_type_schema()
    }
}

impl ApiSchema for Uuid {
    fn type_name() -> String {
        "Uuid".to_owned()
    }

    fn type_schema() -> TypeSchema {
        Schema::string().format("uuid").into_type_schema()
    }
}

impl ApiSchema for Value {
    fn type_name() -> String {
        "Any".to_owned()
    }

    fn type_schema() -> TypeSchema {
        TypeSchema::Any
    }
}

impl<T: ApiSchema> ApiSchema for Option<T> {
    const IS_OPTIONAL: bool = true;

    fn type_name() -> String {
        T::type_name()
    }

    fn type_schema() -> TypeSchema {
        T::type_schema()
    }
}

impl<T: ApiSchema> ApiSchema for Box<T> {
    fn type_name() -> String {
        T::type_name()
    }

    fn type_schema() -> TypeSchema {
        T::type_schema()
    }
}

impl<T: ApiSchema> ApiSchema for Vec<T> {
    fn type_name() -> String {
        format!("List{}", T::type_name())
    }

    fn type_schema() -> TypeSchema {
        TypeSchema::Array {
            items: Box::new(T::type_schema()),
            unique_items: false,
        }
    }
}

impl<T: ApiSchema> ApiSchema for HashSet<T> {
    fn type_name() -> String {
        format!("Set{}", T::type_name())
    }

    fn type_schema() -> TypeSchema {
        TypeSchema::Array {
            items: Box::new(T::type_schema()),
            unique_items: true,
        }
    }
}

impl<T: ApiSchema> ApiSchema for BTreeSet<T> {
    fn type_name() -> String {
        format!("Set{}", T::type_name())
    }

    fn type_schema() -> TypeSchema {
        TypeSchema::Array {
            items: Box::new(T::type_schema()),
            unique_items: true,
        }
    }
}

impl<V: ApiSchema> ApiSchema for HashMap<String, V> {
    fn type_name() -> String {
        format!("Map{}", V::type_name())
    }

    fn type_schema() -> TypeSchema {
        TypeSchema::Map {
            values: Box::new(V::type_schema()),
        }
    }
}

impl<V: ApiSchema> ApiSchema for BTreeMap<String, V> {
    fn type_name() -> String {
        format!("Map{}", V::type_name())
    }

    fn type_schema() -> TypeSchema {
        TypeSchema::Map {
            values: Box::new(V::type_schema()),
        }
    }
}

impl<V: ApiSchema> ApiSchema for IndexMap<String, V> {
    fn type_name() -> String {
        format!("Map{}", V::type_name())
    }

    fn type_schema() -> TypeSchema {
        TypeSchema::Map {
            values: Box::new(V::type_schema()),
        }
    }
}

// ---- seroni-core ID types ---------------------------------------------------------------------------

impl ApiSchema for ClientId {
    fn type_name() -> String {
        "ClientId".to_owned()
    }

    fn type_schema() -> TypeSchema {
        Schema::string()
            .pattern("^[A-Za-z0-9._-]{1,100}$")
            .into_type_schema()
    }
}

impl ApiSchema for PrincipalId {
    fn type_name() -> String {
        "PrincipalId".to_owned()
    }

    fn type_schema() -> TypeSchema {
        Schema::string()
            .pattern(r"\S")
            .min_length(1)
            .into_type_schema()
    }
}

impl ApiSchema for ApplicationCode {
    fn type_name() -> String {
        "ApplicationCode".to_owned()
    }

    fn type_schema() -> TypeSchema {
        Schema::string()
            .pattern("^[a-z][a-z0-9-]*$")
            .into_type_schema()
    }
}

impl ApiSchema for CorrelationId {
    fn type_name() -> String {
        "CorrelationId".to_owned()
    }

    fn type_schema() -> TypeSchema {
        Schema::string()
            .pattern(r"\S")
            .min_length(1)
            .into_type_schema()
    }
}

// ---- seroni-measure types ---------------------------------------------------------------------------

impl ApiSchema for Decimal {
    fn type_name() -> String {
        "Decimal".to_owned()
    }

    fn type_schema() -> TypeSchema {
        Schema::string().format("decimal").into_type_schema()
    }
}

impl ApiSchema for Currency {
    fn type_name() -> String {
        "Currency".to_owned()
    }

    fn type_schema() -> TypeSchema {
        Schema::string().pattern("^[A-Z]{3}$").into_type_schema()
    }
}

impl ApiSchema for Money {
    fn type_name() -> String {
        "Money".to_owned()
    }

    fn type_schema() -> TypeSchema {
        TypeSchema::Object {
            type_id: TypeId::of::<Self>(),
            name: "Money".to_owned(),
            fields: vec![
                FieldSchema {
                    name: "amount".to_owned(),
                    required: true,
                    schema: Decimal::type_schema(),
                },
                FieldSchema {
                    name: "currency".to_owned(),
                    required: true,
                    schema: Currency::type_schema(),
                },
            ],
        }
    }
}

impl ApiSchema for Unit {
    fn type_name() -> String {
        "Unit".to_owned()
    }

    fn type_schema() -> TypeSchema {
        Schema::string().into_type_schema()
    }
}

impl ApiSchema for Quantity {
    fn type_name() -> String {
        "Quantity".to_owned()
    }

    fn type_schema() -> TypeSchema {
        TypeSchema::Object {
            type_id: TypeId::of::<Self>(),
            name: "Quantity".to_owned(),
            fields: vec![
                FieldSchema {
                    name: "value".to_owned(),
                    required: true,
                    schema: Decimal::type_schema(),
                },
                FieldSchema {
                    name: "unit".to_owned(),
                    required: true,
                    schema: Unit::type_schema(),
                },
            ],
        }
    }
}

impl ApiSchema for UnitPrice {
    fn type_name() -> String {
        "UnitPrice".to_owned()
    }

    fn type_schema() -> TypeSchema {
        TypeSchema::Object {
            type_id: TypeId::of::<Self>(),
            name: "UnitPrice".to_owned(),
            fields: vec![
                FieldSchema {
                    name: "price".to_owned(),
                    required: true,
                    schema: Money::type_schema(),
                },
                FieldSchema {
                    name: "per".to_owned(),
                    required: true,
                    schema: Unit::type_schema(),
                },
            ],
        }
    }
}
