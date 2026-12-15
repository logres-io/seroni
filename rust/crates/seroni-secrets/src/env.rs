//! Environment-variable secret store driver (`<PREFIX>_<CLIENT>_<NAME>`).

use std::collections::HashMap;
use std::env;
use std::sync::Arc;

use seroni_core::{Boot, BoxFuture, ClientId};

use crate::ref_name::check_secret_name;
use crate::store::{SecretResult, SecretStore, SecretStoreError, SecretStoreFactory, SecretValue};

/// Factory creating an environment-variable [`SecretStore`].
#[derive(Debug, Clone)]
pub struct EnvStoreFactory {
    prefix: String,
    override_env: Option<HashMap<String, String>>,
}

impl EnvStoreFactory {
    /// Creates an env-backed secret store reading `<PREFIX>_<CLIENT>_<NAME>` (normalized to
    /// uppercase ASCII with non-alphanumeric chars replaced by `_`).
    pub fn new(prefix: impl Into<String>) -> Self {
        Self {
            prefix: prefix.into(),
            override_env: None,
        }
    }

    /// Uses an explicit in-memory map instead of process `std::env` (for deterministic tests).
    pub fn with_map(mut self, map: HashMap<String, String>) -> Self {
        self.override_env = Some(map);
        self
    }
}

impl SecretStoreFactory for EnvStoreFactory {
    fn create(&self, _name: &str, _boot: &Boot) -> Result<Arc<dyn SecretStore>, String> {
        let prefix = self.prefix.trim();
        if prefix.is_empty()
            || !prefix
                .chars()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
        {
            return Err(format!(
                "env secret store prefix must match [A-Z0-9_]+, was '{prefix}'"
            ));
        }
        Ok(Arc::new(EnvSecretStore {
            prefix: prefix.to_owned(),
            override_env: self.override_env.clone(),
        }))
    }
}

struct EnvSecretStore {
    prefix: String,
    override_env: Option<HashMap<String, String>>,
}

impl EnvSecretStore {
    fn var_name(&self, client: &ClientId, name: &str) -> String {
        format!(
            "{}_{}_{}",
            self.prefix,
            normalize_env_part(client.as_str()),
            normalize_env_part(name)
        )
    }
}

fn normalize_env_part(s: &str) -> String {
    s.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_uppercase()
            } else {
                '_'
            }
        })
        .collect()
}

impl SecretStore for EnvSecretStore {
    fn find<'a>(
        &'a self,
        client: &'a ClientId,
        name: &'a str,
    ) -> BoxFuture<'a, Result<SecretResult, SecretStoreError>> {
        Box::pin(async move {
            check_secret_name(name).map_err(|e| SecretStoreError::InvalidName(e.to_string()))?;
            let key = self.var_name(client, name);
            let raw = match &self.override_env {
                Some(map) => map.get(&key).cloned(),
                None => env::var(&key).ok(),
            };
            let Some(mut text) = raw else {
                return Ok(SecretResult::NotFound);
            };
            if let Some(stripped) = text.strip_suffix("\r\n") {
                text = stripped.to_owned();
            } else if let Some(stripped) = text.strip_suffix('\n') {
                text = stripped.to_owned();
            }
            if text.is_empty() {
                return Ok(SecretResult::NotFound);
            }
            Ok(SecretResult::Found(SecretValue::new(text)))
        })
    }
}
