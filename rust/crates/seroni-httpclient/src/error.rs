//! Outbound HTTP client error types (resilience contract section 1.3 & 1.8).

use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::time::Duration;

/// Machine-readable classification of an outbound HTTP client failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ClientErrorKind {
    /// Failed to establish a network connection or resolve DNS.
    Connect,
    /// Attempt exceeded its connect or request timeout.
    Timeout,
    /// Transport or body read/write I/O error.
    Io,
    /// Caller cancelled the operation.
    Canceled,
    /// Client was closed before the request finished.
    Closed,
    /// Response body exceeded `max_response_bytes`.
    ResponseTooLarge,
    /// Failed to decode the response body as expected (for example invalid JSON).
    Decode,
    /// Failed to obtain or apply authentication credentials.
    Auth,
    /// Upstream returned an unexpected HTTP status code.
    UnexpectedStatus,
    /// Refused locally because the service's circuit breaker is open or half-open probes are full.
    CircuitOpen,
}

impl ClientErrorKind {
    /// Lowercase metric/vector label matching `conformance/httpclient/circuit-breaker.json`.
    pub const fn as_label(self) -> &'static str {
        match self {
            Self::Connect => "connect",
            Self::Timeout => "timeout",
            Self::Io => "io",
            Self::Canceled => "canceled",
            Self::Closed => "closed",
            Self::ResponseTooLarge => "response_too_large",
            Self::Decode => "decode",
            Self::Auth => "auth",
            Self::UnexpectedStatus => "unexpected_status",
            Self::CircuitOpen => "circuit_open",
        }
    }
}

#[derive(Debug, Clone)]
struct ClientErrorInner {
    kind: ClientErrorKind,
    service: String,
    status: Option<u16>,
    retry_after: Option<Duration>,
    message: String,
}

/// Outbound HTTP client error (boxed inner payload so `Result<_, ClientError>` stays compact).
#[derive(Debug, Clone)]
pub struct ClientError(Box<ClientErrorInner>);

impl ClientError {
    /// Creates a new client error.
    pub fn new(
        kind: ClientErrorKind,
        service: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self(Box::new(ClientErrorInner {
            kind,
            service: service.into(),
            status: None,
            retry_after: None,
            message: message.into(),
        }))
    }

    /// Attaches the upstream HTTP status code.
    pub fn with_status(mut self, status: u16) -> Self {
        self.0.status = Some(status);
        self
    }

    /// Attaches a `Retry-After` duration (for example from an open circuit breaker).
    pub fn with_retry_after(mut self, retry_after: Duration) -> Self {
        self.0.retry_after = Some(retry_after);
        self
    }

    /// Returns the error classification.
    pub fn kind(&self) -> ClientErrorKind {
        self.0.kind
    }

    /// Returns the named service this call targeted.
    pub fn service(&self) -> &str {
        &self.0.service
    }

    /// Returns the HTTP status code when the upstream answered.
    pub fn status(&self) -> Option<u16> {
        self.0.status
    }

    /// Returns the suggested wait before retrying, when known.
    pub fn retry_after(&self) -> Option<Duration> {
        self.0.retry_after
    }

    /// Returns the caller-safe error message (never includes secrets or response bodies).
    pub fn message(&self) -> &str {
        &self.0.message
    }

    /// Reports whether this error represents a circuit-breaker refusal (maps to `503 UNAVAILABLE`).
    pub fn is_circuit_open(&self) -> bool {
        self.0.kind == ClientErrorKind::CircuitOpen
    }
}

impl Display for ClientError {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        if let Some(status) = self.0.status {
            write!(
                f,
                "httpclient '{}' ({}, HTTP {}): {}",
                self.0.service,
                self.0.kind.as_label(),
                status,
                self.0.message
            )
        } else {
            write!(
                f,
                "httpclient '{}' ({}): {}",
                self.0.service,
                self.0.kind.as_label(),
                self.0.message
            )
        }
    }
}

impl Error for ClientError {}

#[cfg(feature = "module")]
impl seroni_core::UnavailableError for ClientError {
    fn unavailable(&self) -> Option<seroni_core::UnavailableInfo> {
        if self.0.kind == ClientErrorKind::CircuitOpen {
            Some(seroni_core::UnavailableInfo {
                retry_after: self.0.retry_after,
            })
        } else {
            None
        }
    }
}
