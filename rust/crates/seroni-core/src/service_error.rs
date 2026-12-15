//! `ServiceError`, `Unavailability`, and `DrainSignal` (http contract section 5, MA item 8,
//! resilience contract section 1.8 & 10), so the HTTP crate does not depend on the use-case or
//! HTTP-client crates.

use std::any;
use std::collections::BTreeMap;
use std::error::Error;
use std::fmt;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use tokio_util::sync::CancellationToken;

use crate::errlog::{ErrorOrigin, ReportedError};

/// An error with an HTTP status, an `UPPER_SNAKE` code, a message safe to show a caller, and
/// details.
pub trait ServiceError {
    /// The HTTP status.
    fn http_status(&self) -> u16;
    /// The code, `UPPER_SNAKE`.
    fn code(&self) -> &str;
    /// The message, safe to show a caller.
    fn message(&self) -> &str;
    /// Details (a string map; empty when there are none).
    fn details(&self) -> &BTreeMap<String, String>;

    /// Optional error kind for structured logging (e.g. a use-case kind such as `"internal"`).
    fn error_kind(&self) -> Option<&str> {
        None
    }

    /// The Rust type name of this error for structured logging (`error_type`).
    fn error_type(&self) -> &'static str {
        any::type_name::<Self>()
    }

    /// Where the error was made, for structured logging (tracing contract section 9 rule 7).
    /// Never included in the caller-facing message, details, or HTTP envelope.
    fn origin(&self) -> Option<ErrorOrigin> {
        None
    }

    /// Underlying internal cause for structured logging, kept out of the caller-facing message.
    fn error_cause(&self) -> Option<&(dyn Error + 'static)> {
        None
    }

    /// Whether the framework already logged this failure at `ERROR` (tracing contract section 9
    /// rule 8).
    fn reported(&self) -> bool {
        false
    }

    /// Alias for [`ServiceError::reported`].
    fn is_reported(&self) -> bool {
        self.reported()
    }

    /// Marks this error as already reported, when supported by the concrete error type.
    fn mark_reported(&mut self) {}

    /// Wraps this error in a [`ReportedError`] marked as already reported so outer boundaries do
    /// not log a second `ERROR` line.
    fn with_reported(self) -> ReportedError<Self>
    where
        Self: Sized,
    {
        ReportedError::new(self)
    }
}

/// Information returned when an error represents a temporarily unavailable dependency (such as an
/// open circuit breaker), mapping to `503 UNAVAILABLE` with `Retry-After`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UnavailableInfo {
    /// Suggested wait before retrying, when known (`None` renders `Retry-After: 1`).
    pub retry_after: Option<Duration>,
}

impl UnavailableInfo {
    /// Converts `retry_after` into the `Retry-After` header seconds (rounded up, minimum 1).
    #[must_use]
    pub fn retry_after_secs(&self) -> u64 {
        match self.retry_after {
            None => 1,
            Some(d) => {
                let secs = d.as_secs();
                let rounded = if d.subsec_nanos() > 0 {
                    secs.saturating_add(1)
                } else {
                    secs
                };
                rounded.max(1)
            }
        }
    }
}

/// An error that directly indicates an unavailable upstream dependency (`503 UNAVAILABLE`).
pub trait UnavailableError: Error {
    /// Returns `Some(info)` when this error represents temporary unavailability (e.g. circuit open).
    fn unavailable(&self) -> Option<UnavailableInfo>;
}

/// Function inspecting a dynamic error to see whether it signals temporary unavailability.
pub type UnavailableDetector =
    Arc<dyn Fn(&(dyn Error + 'static)) -> Option<UnavailableInfo> + Send + Sync>;

/// Registry of unavailability detectors (resilience contract section 1.8), shared between modules
/// (e.g. `seroni-httpclient`) and the HTTP error-mapping layer (`seroni-http`).
#[derive(Clone, Default)]
pub struct Unavailability {
    detectors: Arc<RwLock<Vec<UnavailableDetector>>>,
}

impl fmt::Debug for Unavailability {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let count = self.detectors.read().map(|d| d.len()).unwrap_or(0);
        f.debug_struct("Unavailability")
            .field("detectors", &count)
            .finish()
    }
}

impl Unavailability {
    /// An empty registry.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers a detector; detectors are tried in registration order.
    pub fn register<F>(&self, detector: F)
    where
        F: Fn(&(dyn Error + 'static)) -> Option<UnavailableInfo> + Send + Sync + 'static,
    {
        if let Ok(mut list) = self.detectors.write() {
            list.push(Arc::new(detector));
        }
    }

    /// Walks `err` and its `.source()` chain (at most 10 deep) and returns the first match.
    #[must_use]
    pub fn find(&self, err: &(dyn Error + 'static)) -> Option<UnavailableInfo> {
        let detectors = self.detectors.read().ok()?.clone();
        let mut current: Option<&(dyn Error + 'static)> = Some(err);
        let mut depth = 0;
        while let Some(e) = current
            && depth < 10
        {
            for d in &detectors {
                if let Some(info) = d(e) {
                    return Some(info);
                }
            }
            current = e.source();
            depth += 1;
        }
        None
    }
}

/// A signal fired when the HTTP server starts draining (resilience contract section 2.2 & 10),
/// allowing SSE streams and queued concurrency-limited requests to stop waiting promptly.
#[derive(Clone, Default)]
pub struct DrainSignal(CancellationToken);

impl fmt::Debug for DrainSignal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DrainSignal")
            .field("draining", &self.is_draining())
            .finish()
    }
}

impl DrainSignal {
    /// A fresh, non-draining signal.
    #[must_use]
    pub fn new() -> Self {
        Self(CancellationToken::new())
    }

    /// Wraps an existing [`CancellationToken`].
    #[must_use]
    pub fn from_token(token: CancellationToken) -> Self {
        Self(token)
    }

    /// Triggers the drain.
    pub fn trigger(&self) {
        self.0.cancel();
    }

    /// Whether drain has started.
    #[must_use]
    pub fn is_draining(&self) -> bool {
        self.0.is_cancelled()
    }

    /// Waits until drain begins.
    pub async fn draining(&self) {
        self.0.cancelled().await;
    }

    /// Returns a child token cancelled when this signal triggers.
    #[must_use]
    pub fn child_token(&self) -> CancellationToken {
        self.0.child_token()
    }
}
