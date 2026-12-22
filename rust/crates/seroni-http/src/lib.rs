//! FlowCatalyst HTTP server, router, strict JSON, validation, OpenAPI 3.1, SPA, CORS, CSRF,
//! SSE/Datastar, idempotency, and concurrency limits.

mod bind;
pub mod compress;
pub mod concurrency;
pub mod cors;
pub mod csrf;
pub mod error;
pub mod idempotency;
pub mod json;
pub mod openapi;
pub mod ops;
pub mod router;
mod server;
pub mod spa;
pub mod sse;
pub mod validate;

pub use concurrency::{
    ConcurrencyLimiter, ConcurrencyPermit, ConcurrencyPolicy, PerKeyConcurrencyLimiter,
};
pub use cors::Cors;
pub use csrf::{
    CsrfGuard, apply_security_headers, is_form_media_type, is_json_media_type, origin_of,
    unsafe_method,
};
pub use error::{
    HttpError, error_envelope_bytes, error_to_response, retry_after_seconds, service_error_to_http,
    unavailable_response,
};
#[cfg(feature = "postgres")]
pub use idempotency::PostgresIdempotencyStore;
pub use idempotency::{
    CompletedResponse, DEFAULT_IN_FLIGHT_TIMEOUT, DEFAULT_RETENTION, DEFAULT_WAIT,
    IDEMPOTENCY_KEY_HEADER, IDEMPOTENCY_REPLAYED_HEADER, IdempotencyConfig, IdempotencyScope,
    IdempotencyStore, MemoryIdempotencyStore, idempotency_middleware, spawn_idempotency_prune,
};
pub use json::{bytes_response, decode_json, json_response, no_content_response};
pub use ops::{CursorPage, NoBody, OperationBuilder};
pub use router::{
    CORRELATION_HEADER, CallOperationError, ClientGate, ContextResolver, DEFAULT_HOST,
    DEFAULT_MAX_BODY_BYTES, DEFAULT_PORT, DEFAULT_REQUEST_TIMEOUT, Dispatcher, DispatcherConfig,
    HandlerFn, HandlerResult, Middleware, Next, OperationCall, OperationResult, Request,
    ResourceAudience, ResourceResolver, RouteOptions, Router, TestClient, TestResponse,
    client_gate_fn, map_service_error,
};
pub use spa::{
    Csp, DEFAULT_MAX_BYTES, DEFAULT_MAX_FILES, MountedSpa, RouteSummary, Spa, SpaOptions,
};
pub use sse::{
    DEFAULT_HEARTBEAT, DEFAULT_REPLAY_LIMIT, DEFAULT_RETRY, DatastarPatchMode, SseEvent,
    SseOptions, SseReplayFn, datastar_patch_elements, datastar_patch_signals, parse_last_event_id,
    serve_sse,
};
