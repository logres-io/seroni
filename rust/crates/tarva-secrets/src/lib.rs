//! Per-client secret resolution (`docs/contracts/secrets.md`).

mod cache;
mod env;
mod file;
mod memory;
mod ref_name;
mod resolver;
mod store;

pub use cache::{
    CachePolicy, CachedSecretStore, DEFAULT_STALE_IF_ERROR, MAX_CACHE_ENTRIES, MAX_CACHE_TTL,
};
pub use env::EnvStoreFactory;
pub use file::{DEFAULT_MAX_BYTES, FileStoreFactory, MAX_ALLOWED_BYTES};
pub use memory::{MemorySecretStore, MemoryStoreFactory};
pub use ref_name::{InvalidSecretRef, SecretRef, check_secret_name, check_store_name};
pub use resolver::{
    PlatformStoreFactory, SecretsDeclared, SecretsModule, SecretsResolver, SecretsResolverBuilder,
};
pub use store::{SecretResult, SecretStore, SecretStoreError, SecretStoreFactory, SecretValue};
