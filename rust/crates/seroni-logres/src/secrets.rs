//! Platform secrets driver implementing `seroni_secrets::SecretStore`.

use std::sync::{Arc, OnceLock};

use regex::Regex;
use seroni_core::{BoxFuture, ClientId};
use seroni_secrets::{SecretResult, SecretStore, SecretStoreError, SecretValue};

use crate::client::{PlatformClient, PlatformErrorKind};

/// Default platform configuration section for secrets.
pub const DEFAULT_SECRETS_SECTION: &str = "secrets";

fn section_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "constant regex")]
        Regex::new(r"^[a-z][a-z0-9-]{0,63}$").expect("valid regex")
    })
}

fn platform_client_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "constant regex")]
        Regex::new(r"^(clt_[A-Za-z0-9]{1,60}|[A-Za-z0-9]([A-Za-z0-9-]{0,98}[A-Za-z0-9])?)$")
            .expect("valid regex")
    })
}

/// Platform-backed [`SecretStore`] revealing per-client secrets via `PlatformClient`.
pub struct PlatformSecretStore {
    instance: String,
    platform: Arc<PlatformClient>,
    section: String,
}

impl PlatformSecretStore {
    /// Creates a [`PlatformSecretStore`] reading `section` (`DEFAULT_SECRETS_SECTION` by default).
    ///
    /// # Errors
    ///
    /// Returns [`SecretStoreError`] when `section` is invalid or `platform` is disabled.
    pub fn new(
        instance: impl Into<String>,
        platform: Arc<PlatformClient>,
        section: impl Into<String>,
    ) -> Result<Self, SecretStoreError> {
        let section = section.into();
        if !section_regex().is_match(&section) {
            return Err(SecretStoreError::Store(format!(
                "section must match [a-z][a-z0-9-]{{0,63}}, was '{section}'"
            )));
        }
        if !platform.enabled() {
            return Err(SecretStoreError::Store(
                "flowcatalyst platform client is disabled".to_owned(),
            ));
        }
        Ok(Self {
            instance: instance.into(),
            platform,
            section,
        })
    }

    fn failure(&self, what: &str, client: &ClientId, name: &str) -> SecretStoreError {
        SecretStoreError::Store(format!(
            "secret store '{}' (platform): secret '{name}' of client '{}' {what}",
            self.instance,
            client.as_str()
        ))
    }
}

impl SecretStore for PlatformSecretStore {
    fn find<'a>(
        &'a self,
        client: &'a ClientId,
        name: &'a str,
    ) -> BoxFuture<'a, Result<SecretResult, SecretStoreError>> {
        Box::pin(async move {
            if !platform_client_regex().is_match(client.as_str()) {
                return Ok(SecretResult::Refused {
                    reason:
                        "the client must be the platform's client id (clt_...) or its identifier"
                            .to_owned(),
                });
            }
            match self
                .platform
                .reveal_config_secret(&self.section, name, client.as_str())
                .await
            {
                Ok(secret) => {
                    if secret.reveal().is_empty() {
                        return Err(self.failure("answered without a value", client, name));
                    }
                    Ok(SecretResult::Found(SecretValue::new(
                        secret.reveal().to_owned(),
                    )))
                }
                Err(pe) => match pe.kind {
                    PlatformErrorKind::NotFound => {
                        if pe.code == "Config_NOT_FOUND" || pe.code == "Client_NOT_FOUND" {
                            Ok(SecretResult::NotFound)
                        } else {
                            Err(self.failure(
                                &format!(
                                    "could not be read: {} (not a platform not-found answer)",
                                    pe.message
                                ),
                                client,
                                name,
                            ))
                        }
                    }
                    PlatformErrorKind::Rejected => {
                        if pe.code == "NOT_A_SECRET" {
                            Ok(SecretResult::Refused {
                                reason: "the platform property is not a secret".to_owned(),
                            })
                        } else {
                            Err(self.failure(
                                &format!("was refused by the platform ({})", pe.message),
                                client,
                                name,
                            ))
                        }
                    }
                    PlatformErrorKind::Forbidden => Err(self.failure(
                        &format!(
                            "was not read: application '{}' is not authorised to reveal it",
                            self.platform.application().as_str()
                        ),
                        client,
                        name,
                    )),
                    PlatformErrorKind::Other => Err(self.failure(
                        &format!("could not be read: {}", pe.message),
                        client,
                        name,
                    )),
                },
            }
        })
    }

    fn canonical(&self, client: &ClientId) -> ClientId {
        let canonical = self.platform.canonical_client(client.as_str());
        ClientId::try_from(canonical.as_str()).unwrap_or_else(|_| client.clone())
    }
}
