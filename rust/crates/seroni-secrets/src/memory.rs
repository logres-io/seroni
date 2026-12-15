//! In-memory writable [`SecretStore`] for tests and local development (`APP_ENV=local|test`).

use std::collections::HashMap;
use std::fmt::{Debug, Formatter, Result as FmtResult};
use std::sync::{Arc, Mutex};

use seroni_core::{Boot, BoxFuture, ClientId};

use crate::cache::{CachePolicy, CachedSecretStore};
use crate::ref_name::check_secret_name;
use crate::store::{SecretResult, SecretStore, SecretStoreError, SecretStoreFactory, SecretValue};

/// Writable in-memory [`SecretStore`] for tests and local development.
///
/// Secrets stored here do not survive process exit; [`MemoryStoreFactory`] refuses to start unless
/// `APP_ENV` is `local` or `test`.
#[derive(Clone, Default)]
pub struct MemorySecretStore {
    values: Arc<Mutex<HashMap<(String, String), String>>>,
}

impl MemorySecretStore {
    /// Creates an empty in-memory secret store.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Stores a secret directly (for test setup). An empty `value` removes the entry.
    pub fn set(&self, client: &ClientId, name: &str, value: impl Into<String>) {
        let val = value.into();
        let mut map = self.values.lock().unwrap_or_else(|e| e.into_inner());
        let key = (client.as_str().to_owned(), name.to_owned());
        if val.is_empty() {
            map.remove(&key);
        } else {
            map.insert(key, val);
        }
    }

    /// Removes a secret directly (for test setup).
    pub fn delete(&self, client: &ClientId, name: &str) {
        self.set(client, name, "");
    }

    /// Reads the current value held for `(client, name)`, if any.
    #[must_use]
    pub fn lookup(&self, client: &ClientId, name: &str) -> Option<SecretValue> {
        let map = self.values.lock().unwrap_or_else(|e| e.into_inner());
        map.get(&(client.as_str().to_owned(), name.to_owned()))
            .map(|v| SecretValue::new(v.clone()))
    }
}

impl Debug for MemorySecretStore {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        f.write_str("MemorySecretStore")
    }
}

impl SecretStore for MemorySecretStore {
    fn find<'a>(
        &'a self,
        client: &'a ClientId,
        name: &'a str,
    ) -> BoxFuture<'a, Result<SecretResult, SecretStoreError>> {
        Box::pin(async move {
            check_secret_name(name).map_err(|e| SecretStoreError::InvalidName(e.to_string()))?;
            match self.lookup(client, name) {
                Some(val) => Ok(SecretResult::Found(val)),
                None => Ok(SecretResult::NotFound),
            }
        })
    }

    fn is_writable(&self) -> bool {
        true
    }

    fn put<'a>(
        &'a self,
        client: &'a ClientId,
        name: &'a str,
        value: &'a SecretValue,
    ) -> BoxFuture<'a, Result<(), SecretStoreError>> {
        Box::pin(async move {
            check_secret_name(name).map_err(|e| SecretStoreError::InvalidName(e.to_string()))?;
            if value.expose().is_empty() {
                return Err(SecretStoreError::EmptyValue);
            }
            self.set(client, name, value.expose());
            Ok(())
        })
    }
}

/// Factory wiring a [`MemorySecretStore`] into [`SecretsResolver`](crate::SecretsResolver).
///
/// Refuses to start unless `APP_ENV` is `local` or `test`. Defaults to [`CachePolicy::no_cache`].
#[derive(Debug, Clone)]
pub struct MemoryStoreFactory {
    store: Arc<MemorySecretStore>,
    cache: CachePolicy,
}

impl MemoryStoreFactory {
    /// Creates a factory backed by `store` with caching disabled by default.
    #[must_use]
    pub const fn new(store: Arc<MemorySecretStore>) -> Self {
        Self {
            store,
            cache: CachePolicy::no_cache(),
        }
    }

    /// Configures a cache policy on top of the in-memory store (for testing stale/eviction behavior).
    #[must_use]
    pub const fn with_cache(mut self, cache: CachePolicy) -> Self {
        self.cache = cache;
        self
    }
}

impl SecretStoreFactory for MemoryStoreFactory {
    fn create(&self, _name: &str, boot: &Boot) -> Result<Arc<dyn SecretStore>, String> {
        let env = boot.config().environment();
        if env != "local" && env != "test" {
            return Err(format!(
                "the memory secret store is for tests and local development: APP_ENV is '{env}', not local or test"
            ));
        }
        self.cache.validate()?;
        let inner: Arc<dyn SecretStore> = Arc::clone(&self.store) as Arc<dyn SecretStore>;
        CachedSecretStore::wrap(inner, self.cache, boot.clock())
    }
}
