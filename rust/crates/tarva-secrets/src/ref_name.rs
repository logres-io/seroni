//! Secret reference parsing and validation (`docs/contracts/secrets.md`).

use std::fmt::{Display, Formatter, Result as FmtResult};
use std::str::FromStr;
use std::sync::OnceLock;

use regex::Regex;
use thiserror::Error;

const NAME_MAX: usize = 100;

fn store_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "static regex is valid")]
        Regex::new(r"^[a-z][a-z0-9-]*$").expect("valid store regex")
    })
}

fn name_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "static regex is valid")]
        Regex::new(r"^[a-z0-9]+(-[a-z0-9]+)*$").expect("valid secret name regex")
    })
}

/// Invalid secret store name or secret name.
#[derive(Debug, Clone, Error, PartialEq, Eq)]
#[error("{0}")]
pub struct InvalidSecretRef(String);

/// Validates a secret store name (`^[a-z][a-z0-9-]*$`, at most 100 chars).
pub fn check_store_name(store: &str) -> Result<(), InvalidSecretRef> {
    if store.len() > NAME_MAX || !store_re().is_match(store) {
        return Err(InvalidSecretRef(
            "secret store name must match [a-z][a-z0-9-]*".to_owned(),
        ));
    }
    Ok(())
}

/// Validates a secret name (`^[a-z0-9]+(-[a-z0-9]+)*$`, at most 100 chars).
pub fn check_secret_name(name: &str) -> Result<(), InvalidSecretRef> {
    if name.len() > NAME_MAX || !name_re().is_match(name) {
        return Err(InvalidSecretRef(format!(
            "secret name must match [a-z0-9]+(-[a-z0-9]+)*, at most {NAME_MAX} characters"
        )));
    }
    Ok(())
}

/// A validated secret reference: optional store name (`None` = default store) and secret name.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct SecretRef {
    store: Option<String>,
    name: String,
}

impl SecretRef {
    /// Builds a secret reference with optional store and validated secret name.
    pub fn new(store: Option<&str>, name: &str) -> Result<Self, InvalidSecretRef> {
        let store_opt = match store {
            Some(s) if !s.is_empty() => {
                check_store_name(s)?;
                Some(s.to_owned())
            }
            _ => None,
        };
        check_secret_name(name)?;
        Ok(Self {
            store: store_opt,
            name: name.to_owned(),
        })
    }

    /// Parses `"name"` or `"store:name"`. Never echoes input longer than 200 bytes in errors.
    pub fn parse(text: &str) -> Result<Self, InvalidSecretRef> {
        let res = match text.split_once(':') {
            Some((store, name)) => {
                if store.is_empty() {
                    Err(InvalidSecretRef(
                        "secret store name must match [a-z][a-z0-9-]*".to_owned(),
                    ))
                } else {
                    Self::new(Some(store), name)
                }
            }
            None => Self::new(None, text),
        };
        res.map_err(|err| {
            let shown = if text.len() > 200 {
                format!("({} characters)", text.len())
            } else {
                format!("'{text}'")
            };
            InvalidSecretRef(format!("not a secret reference {shown}: {err}"))
        })
    }

    /// Optional explicit store name (`None` means the default store).
    pub fn store(&self) -> Option<&str> {
        self.store.as_deref()
    }

    /// Secret name.
    pub fn name(&self) -> &str {
        &self.name
    }
}

impl Display for SecretRef {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        match &self.store {
            Some(s) => write!(f, "{s}:{}", self.name),
            None => f.write_str(&self.name),
        }
    }
}

impl FromStr for SecretRef {
    type Err = InvalidSecretRef;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse(s)
    }
}
