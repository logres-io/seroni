//! Configuration (core contract section 4, as amended by the env-files contract): declared
//! settings, sources in a fixed order, and typed values read through the handles declaring
//! returned.
//!
//! Sources, lowest to highest: the declaration's default; the application's defaults given in
//! code; `.env`, then `.env.local`, in the configuration directory (only when `APP_ENV` is `local`
//! or `test`); environment variables named after the key. `APP_ENV` defaults to `local`. The files
//! are in the format of [`parse_dotenv`] and never set process environment variables. A name in a
//! file is read as the environment variable of a declared setting, or fails or is ignored by the
//! rules of env-files contract section 5. Every problem (malformed or missing values, duplicate
//! declarations, two keys reading one environment variable, names in files, YAML files left
//! behind) is collected into one start-up report. A leftover `application.yaml`,
//! `application-*.yaml` or `secrets.local.yaml` fails start-up in every environment.
//!
//! The database and Redis instances are named in code (`DatabaseModule::with_instances`), and
//! their keys are ordinary declared settings.
//!
//! A setting can also be read under older spellings (legacy keys, config-and-code contract
//! section 8a): see [`Setting::with_legacy_keys`]. Each source is read on its own and a legacy
//! key in it is the canonical key in that source; one source giving two spellings of a setting
//! fails start-up; a legacy key that is used is reported once per setting through
//! [`Config::legacy_key_uses`] (the application logs it at `WARN` once configuration has
//! loaded).

mod dotenv;
mod duration;
mod key;
mod keyrules;
mod loader;
mod schema;
mod setting;
mod status;
mod types;

use std::any::Any;
use std::collections::{BTreeMap, HashMap};
use std::env;
use std::fmt;
use std::sync::Arc;

pub use dotenv::{DotenvEntry, DotenvFailure, DotenvFailureKind, parse_dotenv};
pub use key::{Key, KeyError, env_name};
pub use keyrules::{ComponentClaim, KeyRules, RemovedKey, framework_removed_keys};
pub use schema::{ConfigSchemaOutput, SettingSchema};
pub use setting::{Optional, Present, Setting, SettingHandle};
pub use status::{
    ConfigUri, SettingState, SettingStatus, duration_iso8601, is_credential_key, strip_url,
};
pub use types::{ConfigEnum, NoDefault, SettingType};

pub(crate) use loader::load;
pub(crate) use schema::{
    format_aligned_table, render_config_schema_env, render_config_schema_json,
    render_config_schema_table, setting_schema_of, write_json_string,
};
pub(crate) use setting::ErasedSetting;

/// Where environment variables come from: the process, or a fixed map (tests). Variables are read
/// by exact name only; the environment is never listed.
#[derive(Clone, Default)]
pub struct Environment(Option<Arc<BTreeMap<String, String>>>);

impl Environment {
    /// The process environment.
    #[must_use]
    pub fn process() -> Self {
        Self(None)
    }

    /// A fixed set of variables, nothing else.
    #[must_use]
    pub fn from_pairs<K: Into<String>, V: Into<String>>(
        pairs: impl IntoIterator<Item = (K, V)>,
    ) -> Self {
        Self(Some(Arc::new(
            pairs
                .into_iter()
                .map(|(k, v)| (k.into(), v.into()))
                .collect(),
        )))
    }

    /// One variable, by exact name.
    #[must_use]
    pub fn get(&self, name: &str) -> Option<String> {
        match &self.0 {
            None => env::var(name).ok(),
            Some(map) => map.get(name).cloned(),
        }
    }
}

impl fmt::Debug for Environment {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.0 {
            None => f.write_str("Environment(process)"),
            Some(map) => write!(f, "Environment({} fixed variables)", map.len()),
        }
    }
}

/// One declaration with the module that made it.
pub(crate) struct Declared {
    pub(crate) module: String,
    pub(crate) setting: Box<dyn ErasedSetting>,
}

/// A legacy key of a setting that a source gave (config-and-code contract section 8a, item 7):
/// one per setting however many sources used it. The value is never part of it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LegacyKeyUse {
    /// The module that declared the setting.
    pub module: String,
    /// The canonical key.
    pub key: String,
    /// The legacy spelling that was used.
    pub legacy_key: String,
    /// The highest-precedence source that gave the legacy spelling: the file path, or
    /// `environment variable NAME`.
    pub source: String,
}

/// Resolved configuration: typed values for declared settings. Values do not change while
/// running.
pub struct Config {
    pub(crate) environment: String,
    pub(crate) values: HashMap<&'static str, Box<dyn Any + Send + Sync>>,
    pub(crate) secrets: Vec<&'static str>,
    pub(crate) statuses: Vec<SettingStatus>,
    pub(crate) legacy_uses: Vec<LegacyKeyUse>,
    pub(crate) warnings: Vec<String>,
}

impl fmt::Debug for Config {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut keys: Vec<&&str> = self.values.keys().collect();
        keys.sort();
        f.debug_struct("Config")
            .field("environment", &self.environment)
            .field("keys", &keys)
            .field("secret_keys", &self.secrets)
            .finish_non_exhaustive()
    }
}

impl Config {
    /// `APP_ENV`, default `local`.
    #[must_use]
    pub fn environment(&self) -> &str {
        &self.environment
    }

    /// Reads a setting that always has a value (it has a default or is required).
    #[must_use]
    pub fn get<T: SettingType>(&self, handle: SettingHandle<T, Present>) -> T {
        #[expect(
            clippy::expect_used,
            reason = "a Present handle comes from declaring the setting, and configure only succeeds when every \
                      declared setting with a default or marked required has a value of its type"
        )]
        self.lookup(handle.key)
            .expect("a declared setting with a default or marked required has a value")
    }

    /// Reads an optional setting.
    #[must_use]
    pub fn find<T: SettingType>(&self, handle: SettingHandle<T, Optional>) -> Option<T> {
        self.lookup(handle.key)
    }

    fn lookup<T: SettingType>(&self, key: Key) -> Option<T> {
        self.values
            .get(key.as_str())
            .and_then(|v| v.downcast_ref::<T>())
            .cloned()
    }

    /// Safe status snapshots of every declared setting, in declaration order (admin contract
    /// section 10).
    #[must_use]
    pub fn statuses(&self) -> &[SettingStatus] {
        &self.statuses
    }

    /// The legacy keys that were used, one per setting, in declaration order (config-and-code
    /// contract section 8a). The application logs each at `WARN` before any module is built.
    #[must_use]
    pub fn legacy_key_uses(&self) -> &[LegacyKeyUse] {
        &self.legacy_uses
    }

    /// The start-up warnings of loading: a file that is ignored because `APP_ENV` is not `local` or
    /// `test`, and the names in a file that are not settings. They never hold a value. The
    /// application logs each at `WARN` before any module is built.
    #[must_use]
    pub fn warnings(&self) -> &[String] {
        &self.warnings
    }
}
