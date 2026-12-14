//! Outbound HTTP client with circuit breaker, retries, OAuth2 auth, streaming size limits, and
//! framework module integration (`docs/contracts/resilience.md` section 1).

pub mod auth;
pub mod breaker;
pub mod client;
pub mod error;
#[cfg(feature = "module")]
pub mod module;
pub mod retry;
pub mod testing;

pub use auth::{AuthStrategy, ClientCredentialsManager};
pub use breaker::{
    AcquireOutcome, CircuitBreaker, CircuitBreakerPolicy, CircuitChange, CircuitObserver,
    CircuitOutcome, CircuitPermit, CircuitState, MillisClock,
};
pub use client::{
    DEFAULT_CONNECT_TIMEOUT, DEFAULT_MAX_RESPONSE_BYTES, DEFAULT_REQUEST_TIMEOUT, HttpClient,
    HttpClientConfig, HttpResponse, OutboundRequest, Transport, TransportRequest,
    check_header_value, check_path_segment, header_name,
};
pub use error::{ClientError, ClientErrorKind};
#[cfg(feature = "module")]
pub use module::HttpClients;
pub use retry::{RetryPolicy, parse_retry_after};
