//! Secrets module declaration (Config-to-Code) and [`SecretsResolver`].

use std::collections::HashMap;
use std::sync::Arc;

use seroni_core::{Boot, ClientId, Declarations, Module, ModuleId, Problem, StartupError};

use crate::cache::CachePolicy;
use crate::ref_name::{SecretRef, check_store_name};
use crate::store::{SecretResult, SecretStore, SecretStoreError, SecretStoreFactory, SecretValue};

const MODULE_ID: ModuleId = ModuleId::of("secrets");

/// Module claiming the `secrets` component (stores are wired in code per Config-to-Code).
#[derive(Debug, Default, Clone, Copy)]
pub struct SecretsModule;

/// Proof that [`SecretsModule`] was declared on the application.
#[derive(Debug, Clone, Copy)]
pub struct SecretsDeclared;

impl Module for SecretsModule {
    type Declared = SecretsDeclared;

    fn id(&self) -> ModuleId {
        MODULE_ID
    }

    fn declare(self, d: &mut Declarations<'_>) -> SecretsDeclared {
        d.claim_component("secrets");
        SecretsDeclared
    }
}

/// Placeholder factory directing callers to `seroni_logres::platform_secrets`.
#[derive(Debug, Clone, Copy)]
pub struct PlatformStoreFactory {
    cache: CachePolicy,
}

impl PlatformStoreFactory {
    /// Returns the placeholder platform factory.
    pub const fn new() -> Self {
        Self {
            cache: CachePolicy::default_policy(),
        }
    }

    /// Sets a custom cache policy on the placeholder.
    pub const fn with_cache(mut self, cache: CachePolicy) -> Self {
        self.cache = cache;
        self
    }

    /// Returns the configured cache policy.
    pub const fn cache_policy(self) -> CachePolicy {
        self.cache
    }
}

impl Default for PlatformStoreFactory {
    fn default() -> Self {
        Self::new()
    }
}

impl SecretStoreFactory for PlatformStoreFactory {
    fn create(&self, _name: &str, _boot: &Boot) -> Result<Arc<dyn SecretStore>, String> {
        Err("PlatformStoreFactory cannot build the platform driver (seroni-secrets does not depend on seroni-logres): use seroni_logres::platform_secrets(client)".to_owned())
    }
}

/// Builder for [`SecretsResolver`].
#[derive(Default)]
pub struct SecretsResolverBuilder {
    stores: Vec<(String, Box<dyn SecretStoreFactory>)>,
    default_store: Option<String>,
}

impl SecretsResolverBuilder {
    /// Registers a named store factory.
    pub fn store<F: SecretStoreFactory>(mut self, name: impl Into<String>, factory: F) -> Self {
        self.stores.push((name.into(), Box::new(factory)));
        self
    }

    /// Registers a pre-built [`SecretStore`] directly.
    pub fn instance(mut self, name: impl Into<String>, store: Arc<dyn SecretStore>) -> Self {
        self.stores.push((name.into(), Box::new(Prebuilt(store))));
        self
    }

    /// Names the default store (required when more than one store is registered).
    pub fn default_store(mut self, name: impl Into<String>) -> Self {
        self.default_store = Some(name.into());
        self
    }

    /// Validates all names, builds each store, and returns the [`SecretsResolver`].
    pub fn build(self, boot: &Boot) -> Result<SecretsResolver, StartupError> {
        let mut problems = Vec::new();
        let mut seen = HashMap::new();
        let mut names = Vec::new();
        for (name, _) in &self.stores {
            let key = format!("secret store '{name}'");
            if check_store_name(name).is_err() {
                problems.push(Problem::new(
                    Some(MODULE_ID.as_str()),
                    Some(key.as_str()),
                    format!("secret store name must match [a-z][a-z0-9-]*, was '{name}'"),
                ));
            } else if seen.insert(name.clone(), ()).is_some() {
                problems.push(Problem::new(
                    Some(MODULE_ID.as_str()),
                    Some(key.as_str()),
                    format!("secret store '{name}' is already given"),
                ));
            }
            names.push(name.clone());
        }

        let default_name = match self.default_store {
            Some(def) => {
                if !seen.contains_key(&def) {
                    let key = format!("secret store '{def}'");
                    problems.push(Problem::new(
                        Some(MODULE_ID.as_str()),
                        Some(key.as_str()),
                        format!("default_store '{def}' is not a registered store"),
                    ));
                }
                Some(def)
            }
            None if names.len() == 1 => Some(names[0].clone()),
            None if names.len() > 1 => {
                problems.push(Problem::new(
                    Some(MODULE_ID.as_str()),
                    Some("secrets"),
                    format!(
                        "several secret stores ({}): name the default with default_store()",
                        names.join(", ")
                    ),
                ));
                None
            }
            None => None,
        };

        if !problems.is_empty() {
            return Err(StartupError::new(problems));
        }

        let mut built: HashMap<String, Arc<dyn SecretStore>> = HashMap::new();
        for (name, factory) in self.stores {
            match factory.create(&name, boot) {
                Ok(store) => {
                    built.insert(name, store);
                }
                Err(msg) => {
                    let key = format!("secret store '{name}'");
                    problems.push(Problem::new(
                        Some(MODULE_ID.as_str()),
                        Some(key.as_str()),
                        format!("failed: {msg}"),
                    ));
                }
            }
        }
        if !problems.is_empty() {
            return Err(StartupError::new(problems));
        }

        Ok(SecretsResolver {
            stores: Arc::new(built),
            default_store: default_name,
        })
    }
}

struct Prebuilt(Arc<dyn SecretStore>);

impl SecretStoreFactory for Prebuilt {
    fn create(&self, _name: &str, _boot: &Boot) -> Result<Arc<dyn SecretStore>, String> {
        Ok(Arc::clone(&self.0))
    }
}

/// Thread-safe resolver routing [`SecretRef`] lookups to configured stores.
#[derive(Clone)]
pub struct SecretsResolver {
    stores: Arc<HashMap<String, Arc<dyn SecretStore>>>,
    default_store: Option<String>,
}

impl SecretsResolver {
    /// Starts building a [`SecretsResolver`].
    pub fn builder() -> SecretsResolverBuilder {
        SecretsResolverBuilder::default()
    }

    fn target_store<'a>(
        &'a self,
        reference: &'a SecretRef,
    ) -> Result<(&'a str, &'a Arc<dyn SecretStore>), SecretStoreError> {
        if self.stores.is_empty() {
            return Err(SecretStoreError::NoStore);
        }
        let store_name = match reference.store() {
            Some(s) => s,
            None => self
                .default_store
                .as_deref()
                .ok_or(SecretStoreError::NoStore)?,
        };
        let store = self
            .stores
            .get(store_name)
            .ok_or_else(|| SecretStoreError::UnknownStore(store_name.to_owned()))?;
        Ok((store_name, store))
    }

    /// Resolves `reference` for `client`.
    pub async fn resolve(
        &self,
        client: &ClientId,
        reference: &SecretRef,
    ) -> Result<SecretResult, SecretStoreError> {
        let (_, store) = self.target_store(reference)?;
        store.find(client, reference.name()).await
    }

    /// Reports whether the target store for `reference` supports writing via [`SecretsResolver::put`].
    pub fn is_writable(&self, reference: &SecretRef) -> Result<bool, SecretStoreError> {
        let (_, store) = self.target_store(reference)?;
        Ok(store.is_writable())
    }

    /// Stores `value` for `(client, reference)` and invalidates the local cache entry.
    ///
    /// Exists for framework modules such as `seroni-protect` (`docs/contracts/data-protection.md` §7–8).
    /// Returns [`SecretStoreError::ReadOnly`] if the target store cannot be written to, or
    /// [`SecretStoreError::EmptyValue`] if `value` is empty.
    pub async fn put(
        &self,
        client: &ClientId,
        reference: &SecretRef,
        value: &SecretValue,
    ) -> Result<(), SecretStoreError> {
        if value.expose().is_empty() {
            return Err(SecretStoreError::EmptyValue);
        }
        let (store_name, store) = self.target_store(reference)?;
        if !store.is_writable() {
            return Err(SecretStoreError::ReadOnly(format!("store '{store_name}'")));
        }
        let res = store.put(client, reference.name(), value).await;
        // Whatever happened, invalidate any cached value for this secret.
        store.evict(client, reference.name());
        res
    }

    /// Evicts a single cached secret across its target store.
    pub fn evict(&self, client: &ClientId, reference: &SecretRef) {
        let store_name = reference.store().or(self.default_store.as_deref());
        if let Some(name) = store_name
            && let Some(store) = self.stores.get(name)
        {
            store.evict(client, reference.name());
        }
    }

    /// Evicts all cached secrets across every configured store.
    pub fn evict_all(&self) {
        for store in self.stores.values() {
            store.evict_all();
        }
    }
}
