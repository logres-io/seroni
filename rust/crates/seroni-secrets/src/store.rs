//! Secret store traits, redacted values, and errors.

use std::fmt::{Debug, Formatter, Result as FmtResult};
use std::sync::Arc;

use seroni_core::{Boot, BoxFuture, ClientId};
use thiserror::Error;
use zeroize::Zeroizing;

/// Redacted secret value whose memory is zeroized on drop.
#[derive(Clone)]
pub struct SecretValue(Arc<Zeroizing<String>>);

impl SecretValue {
    /// Wraps a plaintext secret value.
    pub fn new(value: impl Into<String>) -> Self {
        Self(Arc::new(Zeroizing::new(value.into())))
    }

    /// Exposes the underlying secret string slice.
    pub fn expose(&self) -> &str {
        self.0.as_str()
    }
}

impl Debug for SecretValue {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        f.write_str("SecretValue([REDACTED])")
    }
}

impl PartialEq for SecretValue {
    fn eq(&self, other: &Self) -> bool {
        self.0.as_str() == other.0.as_str()
    }
}

impl Eq for SecretValue {}

/// Outcome of looking up a secret in a store.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SecretResult {
    /// Secret found.
    Found(SecretValue),
    /// Secret does not exist for this client.
    NotFound,
    /// Store refused the request (for example disallowed client id shape).
    Refused {
        /// Caller-safe explanation.
        reason: String,
    },
}

/// Errors produced by secret stores and resolvers.
#[derive(Debug, Error)]
pub enum SecretStoreError {
    /// Invalid secret name or reference.
    #[error("invalid secret name: {0}")]
    InvalidName(String),
    /// No secret stores are configured.
    #[error("no secret stores are configured")]
    NoStore,
    /// Referenced store name does not exist.
    #[error("unknown secret store '{0}'")]
    UnknownStore(String),
    /// Backing store failed to answer (I/O, network, HTTP 5xx, invalid UTF-8, oversized file).
    #[error("secret store error: {0}")]
    Store(String),
    /// Backing store is read-only and does not support writing secrets.
    #[error("secret store is read-only: {0}")]
    ReadOnly(String),
    /// Secret value was empty (stores treat empty values as absent).
    #[error("secret value cannot be empty")]
    EmptyValue,
}

/// Backing store capable of looking up (and optionally storing) per-client secrets.
pub trait SecretStore: Send + Sync + 'static {
    /// Looks up `name` for `client`.
    fn find<'a>(
        &'a self,
        client: &'a ClientId,
        name: &'a str,
    ) -> BoxFuture<'a, Result<SecretResult, SecretStoreError>>;

    /// Reports whether this store supports writing secrets via [`SecretStore::put`].
    fn is_writable(&self) -> bool {
        false
    }

    /// Stores `value` as `name` for `client`, replacing any existing value.
    ///
    /// Read-only stores return [`SecretStoreError::ReadOnly`].
    fn put<'a>(
        &'a self,
        _client: &'a ClientId,
        _name: &'a str,
        _value: &'a SecretValue,
    ) -> BoxFuture<'a, Result<(), SecretStoreError>> {
        Box::pin(async {
            Err(SecretStoreError::ReadOnly(
                "the secret store cannot be written to".to_owned(),
            ))
        })
    }

    /// Returns the canonical client identifier for cache aliasing (defaults to `client` unchanged).
    fn canonical(&self, client: &ClientId) -> ClientId {
        client.clone()
    }

    /// Evicts a cached entry for `(client, name)` if this store is cached.
    fn evict(&self, _client: &ClientId, _name: &str) {}

    /// Evicts all cached entries if this store is cached.
    fn evict_all(&self) {}
}

/// Factory building a [`SecretStore`] during application startup.
pub trait SecretStoreFactory: Send + Sync + 'static {
    /// Builds the named store.
    fn create(&self, name: &str, boot: &Boot) -> Result<Arc<dyn SecretStore>, String>;
}
