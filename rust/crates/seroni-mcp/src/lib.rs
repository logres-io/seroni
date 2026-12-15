//! MCP tool adapter over typed `seroni-http` operations with RFC 8707 resource indicators
//! (`docs/contracts/mcp.md`).
//!
//! Exposes explicitly declared typed HTTP operations as Model Context Protocol (MCP) JSON-RPC 2.0
//! tools over Streamable HTTP (`POST /mcp` by default), with:
//!
//! - Exact RFC 8707 resource URI canonicalization ([`canonical_resource`]) matching
//!   `conformance/mcp/resource-uris.json`.
//! - Startup-enforced tool declaration rules ([`McpTool`], validated even when `mcp.enabled = false`).
//! - Deterministic `mcp-tools` JSON manifest emission ([`manifest_json`], [`McpServer::manifest_json`])
//!   and committed-manifest testing ([`check_committed`], [`assert_committed`]).
//! - In-process operation invocation via `seroni_http::Request::call_operation_spec` (never duplicating
//!   validation, route middleware, or authorization).
//! - RFC 9728 protected-resource metadata (`/.well-known/oauth-protected-resource`) and platform
//!   `RESOURCES` sync definitions ([`McpServer::resource_definition`]).

mod call;
pub mod config;
pub mod resource;
pub mod schema;
pub mod server;
pub mod tool;

pub use config::{
    DEFAULT_MAX_RESULT_BYTES, DEFAULT_PATH, ISSUER_AUDIENCE_SETTING, MAX_MAX_RESULT_BYTES,
    MIN_MAX_RESULT_BYTES, MODULE_ID, McpConfig, McpDeclared, McpModule,
    WELL_KNOWN_PROTECTED_RESOURCE, settings,
};
pub use resource::{MAX_RESOURCE_LENGTH, ProtectedResource, ResourceUriError, canonical_resource};
pub use schema::{assert_committed, check_committed, manifest_json};
pub use server::{McpServer, McpServerBuilder};
pub use tool::{MAX_DESCRIPTION_LEN, MAX_TOOLS, McpTool};
