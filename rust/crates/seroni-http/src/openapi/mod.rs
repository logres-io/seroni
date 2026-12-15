//! Deterministic OpenAPI 3.1 emission (`docs/contracts/openapi.md`).

mod constraints;
mod emit;
mod node;
mod schema;

pub use emit::{
    DeclaredError, NamedSecurityScheme, OpenApiInfo, OpenApiInput, OperationSpec, ParamSpec,
    QueryMode, QuerySpec, SecurityScheme, emit,
};
pub use node::{JsonNode, JsonValue};
pub use schema::{
    ApiSchema, Base64Bytes, FieldSchema, IsoDuration, Schema, TypeSchema, UnionVariant,
};
pub use seroni_openapi_derive::ApiSchema;
