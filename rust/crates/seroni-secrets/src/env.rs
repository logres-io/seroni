//! Environment-variable secret store driver (`docs/contracts/secrets.md` section 4, `env`).
//!
//! The variable of (client, name) is `prefix + E(client) + "__" + E(name)`, where `E` upper-cases
//! and turns `-` into `_`. The prefix matches `[A-Z][A-Z0-9_]*_`, has at least 4 characters and does
//! not start with a framework component's prefix. A client that is not lowercase letters, digits
//! and single hyphens is refused, so the encoding is injective. An absent or empty variable is
//! not found; the value is returned exactly as set (only the `file` driver strips a newline).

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
    /// Creates an env-backed secret store reading `prefix + E(client) + "__" + E(name)`, for
    /// example prefix `CLIENT_SECRET_`, client `acme-corp`, name `sftp-password` reads
    /// `CLIENT_SECRET_ACME_CORP__SFTP_PASSWORD`. The prefix is checked when the store is built.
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
    fn create(&self, name: &str, _boot: &Boot) -> Result<Arc<dyn SecretStore>, String> {
        build_store(name, &self.prefix, self.override_env.clone())
    }
}

fn build_store(
    name: &str,
    prefix: &str,
    override_env: Option<HashMap<String, String>>,
) -> Result<Arc<dyn SecretStore>, String> {
    check_env_prefix(prefix)?;
    Ok(Arc::new(EnvSecretStore {
        instance: name.to_owned(),
        prefix: prefix.to_owned(),
        override_env,
    }))
}

struct EnvSecretStore {
    instance: String,
    prefix: String,
    override_env: Option<HashMap<String, String>>,
}

/// Variable prefixes of the framework's own components, which an env store may not read.
const FORBIDDEN_PREFIXES: [&str; 7] = [
    "APP_",
    "HTTP_",
    "DATABASE_",
    "REDIS_",
    "LOCKS_",
    "FLOWCATALYST_",
    "SECRETS_",
];

fn check_env_prefix(prefix: &str) -> Result<(), String> {
    let mut chars = prefix.chars();
    let shape_ok = prefix.len() >= 4
        && chars.next().is_some_and(|c| c.is_ascii_uppercase())
        && prefix.ends_with('_')
        && prefix
            .chars()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_');
    if !shape_ok {
        return Err(format!(
            "env secret store prefix must match [A-Z][A-Z0-9_]*_ and be at least 4 characters, was '{prefix}'"
        ));
    }
    if let Some(f) = FORBIDDEN_PREFIXES.iter().find(|f| prefix.starts_with(**f)) {
        return Err(format!(
            "env secret store prefix must not start with {f} (a framework component's variables), was '{prefix}'"
        ));
    }
    Ok(())
}

/// Whether `client` is lowercase letters, digits and single hyphens (`[a-z0-9]+(-[a-z0-9]+)*`).
fn client_encodable(client: &str) -> bool {
    !client.is_empty()
        && client.split('-').all(|p| {
            !p.is_empty()
                && p.chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        })
}

fn encode(part: &str) -> String {
    part.to_ascii_uppercase().replace('-', "_")
}

impl EnvSecretStore {
    /// The variable of (client, name), or `None` when the client cannot be encoded injectively.
    fn var_name(&self, client: &ClientId, name: &str) -> Option<String> {
        client_encodable(client.as_str()).then(|| {
            format!(
                "{}{}__{}",
                self.prefix,
                encode(client.as_str()),
                encode(name)
            )
        })
    }
}

impl SecretStore for EnvSecretStore {
    fn find<'a>(
        &'a self,
        client: &'a ClientId,
        name: &'a str,
    ) -> BoxFuture<'a, Result<SecretResult, SecretStoreError>> {
        Box::pin(async move {
            check_secret_name(name).map_err(|e| SecretStoreError::InvalidName(e.to_string()))?;
            let Some(key) = self.var_name(client, name) else {
                return Ok(SecretResult::Refused {
                    reason: format!(
                        "secret store '{}' (env) cannot encode client '{}': only lowercase letters, digits and single hyphens",
                        self.instance,
                        client.as_str()
                    ),
                });
            };
            let raw = match &self.override_env {
                Some(map) => map.get(&key).cloned(),
                None => env::var(&key).ok(),
            };
            match raw {
                Some(text) if !text.is_empty() => Ok(SecretResult::Found(SecretValue::new(text))),
                _ => Ok(SecretResult::NotFound),
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store(prefix: &str, vars: &[(&str, &str)]) -> Arc<dyn SecretStore> {
        let map = vars
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        build_store("env", prefix, Some(map)).unwrap()
    }

    fn client(c: &str) -> ClientId {
        ClientId::try_from(c).unwrap()
    }

    #[tokio::test]
    async fn contract_example_reads_the_documented_variable() {
        let s = store(
            "CLIENT_SECRET_",
            &[("CLIENT_SECRET_ACME_CORP__SFTP_PASSWORD", "pw\n")],
        );
        let got = s.find(&client("acme-corp"), "sftp-password").await.unwrap();
        // The value is returned exactly as set: only the file driver strips a newline.
        assert_eq!(got, SecretResult::Found(SecretValue::new("pw\n")));
    }

    #[tokio::test]
    async fn colliding_pair_reads_different_variables() {
        let s = store(
            "CLIENT_SECRET_",
            &[
                ("CLIENT_SECRET_ACME__CORP_KEY", "one"),
                ("CLIENT_SECRET_ACME_CORP__KEY", "two"),
            ],
        );
        assert_eq!(
            s.find(&client("acme"), "corp-key").await.unwrap(),
            SecretResult::Found(SecretValue::new("one"))
        );
        assert_eq!(
            s.find(&client("acme-corp"), "key").await.unwrap(),
            SecretResult::Found(SecretValue::new("two"))
        );
    }

    #[tokio::test]
    async fn unencodable_clients_are_refused() {
        let s = store("CLIENT_SECRET_", &[("CLIENT_SECRET_ACME__KEY", "x")]);
        for bad in ["Acme", "acme_corp", "acme--corp"] {
            if let Ok(c) = ClientId::try_from(bad) {
                assert!(
                    matches!(
                        s.find(&c, "key").await.unwrap(),
                        SecretResult::Refused { .. }
                    ),
                    "{bad}"
                );
            }
        }
    }

    #[tokio::test]
    async fn absent_and_empty_variables_are_not_found() {
        let s = store("CLIENT_SECRET_", &[("CLIENT_SECRET_ACME__EMPTY", "")]);
        assert_eq!(
            s.find(&client("acme"), "empty").await.unwrap(),
            SecretResult::NotFound
        );
        assert_eq!(
            s.find(&client("acme"), "absent").await.unwrap(),
            SecretResult::NotFound
        );
    }

    #[test]
    fn prefix_rules() {
        for ok in ["CLIENT_SECRET_", "X1_Y_", "ABC_"] {
            assert!(check_env_prefix(ok).is_ok(), "{ok}");
        }
        for bad in [
            "",
            "ABC",
            "AB_",
            "_ABC_",
            "1ABC_",
            "client_",
            "CLIENT-X_",
            "CLIENT_SECRET",
            "APP_X_",
            "HTTP_X_",
            "DATABASE_X_",
            "REDIS_X_",
            "LOCKS_X_",
            "FLOWCATALYST_X_",
            "SECRETS_X_",
            "APP",
            "APP_",
        ] {
            assert!(check_env_prefix(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn building_a_store_rejects_a_bad_prefix() {
        assert!(build_store("env", "CLIENT", None).is_err());
        assert!(build_store("env", "APP_X_", None).is_err());
    }
}
