//! Per-client typed settings (`docs/contracts/client-settings.md`).

use std::collections::BTreeMap;
use std::marker::PhantomData;
use std::sync::{Arc, OnceLock};

use regex::Regex;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};
use seroni_core::{ClientId, MigrationFile, MigrationSet, ModuleId};
use seroni_db::{Db, DbError, Reader, Tx};
use seroni_usecase::{Aggregate, Loaded, Repository, Version, VersionCheck};
use thiserror::Error;

/// Module id of the client-settings migration set.
pub const MODULE_ID: ModuleId = ModuleId::of("client-settings");

/// Returns the migration set creating `fw_client_settings`.
pub fn migration_set() -> MigrationSet {
    MigrationSet::new(
        MODULE_ID,
        [MigrationFile::embedded(
            "V0001__create_client_settings.sql",
            include_bytes!("../migrations/V0001__create_client_settings.sql"),
        )],
    )
}

fn key_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "static regex is valid")]
        Regex::new(r"^[a-z][a-z0-9._-]{0,99}$").expect("valid client setting key regex")
    })
}

/// Reports whether `key` satisfies `^[a-z][a-z0-9._-]{0,99}$`.
pub fn is_valid_key(key: &str) -> bool {
    key_re().is_match(key)
}

/// Errors produced when defining, reading, or updating per-client settings.
#[derive(Debug, Error)]
pub enum ClientSettingsError {
    /// Invalid setting key.
    #[error("invalid client setting key '{0}': must match [a-z][a-z0-9._-]{{0,99}}")]
    InvalidKey(String),
    /// Setting validation rule refused a value.
    #[error("client setting {key}: {message}")]
    RuleRefused {
        /// Setting key.
        key: String,
        /// Rule violation message.
        message: String,
    },
    /// Stored JSONB value could not be decoded into the setting's type.
    #[error("stored value of client setting {key} for client {client} does not decode: {reason}")]
    Decode {
        /// Setting key.
        key: String,
        /// Client id.
        client: String,
        /// Decode failure reason.
        reason: String,
    },
    /// Value could not be serialized to JSON.
    #[error("client setting {key}: value cannot be encoded as JSON: {reason}")]
    Encode {
        /// Setting key.
        key: String,
        /// Encode failure reason.
        reason: String,
    },
    /// Database error.
    #[error(transparent)]
    Db(#[from] DbError),
}

type RuleFn<T> = Arc<dyn Fn(&T) -> Option<String> + Send + Sync>;

/// Typed declaration of one per-client setting: key, default value, and optional validation rule.
pub struct ClientSetting<T> {
    key: String,
    default: T,
    rule: Option<RuleFn<T>>,
    _marker: PhantomData<T>,
}

impl<T: Clone> Clone for ClientSetting<T> {
    fn clone(&self) -> Self {
        Self {
            key: self.key.clone(),
            default: self.default.clone(),
            rule: self.rule.clone(),
            _marker: PhantomData,
        }
    }
}

impl<T> ClientSetting<T> {
    /// Declares a typed setting with a validated key and code default.
    pub fn new(key: impl Into<String>, default: T) -> Result<Self, ClientSettingsError> {
        let key = key.into();
        if !is_valid_key(&key) {
            return Err(ClientSettingsError::InvalidKey(key));
        }
        Ok(Self {
            key,
            default,
            rule: None,
            _marker: PhantomData,
        })
    }

    /// Attaches a validation rule returning `Some(message)` when a value is invalid.
    pub fn with_rule(
        mut self,
        rule: impl Fn(&T) -> Option<String> + Send + Sync + 'static,
    ) -> Self {
        self.rule = Some(Arc::new(rule));
        self
    }

    /// Returns the setting key.
    pub fn key(&self) -> &str {
        &self.key
    }

    /// Returns a reference to the default value.
    pub const fn default_value(&self) -> &T {
        &self.default
    }

    /// Runs the setting's validation rule, returning `Some(message)` on refusal.
    pub fn check(&self, value: &T) -> Option<String> {
        self.rule.as_ref().and_then(|f| f(value))
    }
}

/// Immutable per-client settings aggregate (`id` = client id).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientSettings {
    client: ClientId,
    id: String,
    values: BTreeMap<String, Value>,
}

impl ClientSettings {
    /// Returns an empty settings aggregate for `client` (every default applies).
    pub fn empty(client: ClientId) -> Self {
        let id = client.as_str().to_owned();
        Self {
            client,
            id,
            values: BTreeMap::new(),
        }
    }

    /// Constructs an aggregate from an already-loaded map of JSON values.
    pub fn from_map(client: ClientId, values: BTreeMap<String, Value>) -> Self {
        let id = client.as_str().to_owned();
        Self { client, id, values }
    }

    /// Returns the owning client.
    pub const fn client(&self) -> &ClientId {
        &self.client
    }

    /// Returns the stored key -> JSON value map.
    pub const fn values(&self) -> &BTreeMap<String, Value> {
        &self.values
    }

    /// Reports whether this client has an explicit value for `setting`.
    pub fn is_set<T>(&self, setting: &ClientSetting<T>) -> bool {
        self.values.contains_key(&setting.key)
    }

    /// Reads `setting` from this aggregate, returning the code default when absent or JSON `null`.
    ///
    /// Fails with [`ClientSettingsError::Decode`] naming both key and client when a stored value
    /// cannot decode as `T`.
    pub fn get<T: Clone + Serialize + DeserializeOwned>(
        &self,
        setting: &ClientSetting<T>,
    ) -> Result<T, ClientSettingsError> {
        let Some(raw) = self.values.get(&setting.key) else {
            return Ok(setting.default.clone());
        };
        if raw.is_null() {
            return Ok(setting.default.clone());
        }
        // Serde's derived Deserialize for named structs accepts JSON arrays positionally; reject
        // arrays when the setting's schema is a JSON object.
        if raw.is_array()
            && serde_json::to_value(&setting.default)
                .ok()
                .is_some_and(|v| v.is_object())
        {
            return Err(ClientSettingsError::Decode {
                key: setting.key.clone(),
                client: self.id.clone(),
                reason: "expected JSON object, got array".to_owned(),
            });
        }
        let normalized = normalize_zero_fraction_numbers(raw);
        serde_json::from_value::<T>(normalized).map_err(|e| ClientSettingsError::Decode {
            key: setting.key.clone(),
            client: self.id.clone(),
            reason: e.to_string(),
        })
    }

    /// Returns a copy with `setting` set to `value` after checking its rule.
    pub fn with<T: Serialize>(
        &self,
        setting: &ClientSetting<T>,
        value: &T,
    ) -> Result<Self, ClientSettingsError> {
        if let Some(message) = setting.check(value) {
            return Err(ClientSettingsError::RuleRefused {
                key: setting.key.clone(),
                message,
            });
        }
        let json_val = serde_json::to_value(value).map_err(|e| ClientSettingsError::Encode {
            key: setting.key.clone(),
            reason: e.to_string(),
        })?;
        let mut next = self.values.clone();
        next.insert(setting.key.clone(), json_val);
        Ok(Self {
            client: self.client.clone(),
            id: self.id.clone(),
            values: next,
        })
    }

    /// Returns a copy with `setting` removed so the default applies again.
    pub fn without<T>(&self, setting: &ClientSetting<T>) -> Self {
        let mut next = self.values.clone();
        next.remove(&setting.key);
        Self {
            client: self.client.clone(),
            id: self.id.clone(),
            values: next,
        }
    }

    /// Serializes the stored map as a JSON object value.
    pub fn to_json_object(&self) -> Value {
        let mut obj = Map::new();
        for (k, v) in &self.values {
            obj.insert(k.clone(), v.clone());
        }
        Value::Object(obj)
    }
}

impl Aggregate for ClientSettings {
    type Id = String;

    fn id(&self) -> &Self::Id {
        &self.id
    }
}

/// Normalizes JSON floats with zero fractional parts (`12.0` -> `12`) so integer settings decode
/// consistently with Jackson and Go's `clientsettings`.
fn normalize_zero_fraction_numbers(v: &Value) -> Value {
    match v {
        Value::Number(n) => {
            if let Some(f) = n.as_f64()
                && !n.is_i64()
                && !n.is_u64()
                && f.is_finite()
                && f.fract() == 0.0
                && f >= (i64::MIN as f64)
                && f <= (i64::MAX as f64)
            {
                return Value::Number(serde_json::Number::from(f as i64));
            }
            v.clone()
        }
        Value::Array(arr) => {
            Value::Array(arr.iter().map(normalize_zero_fraction_numbers).collect())
        }
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, val)| (k.clone(), normalize_zero_fraction_numbers(val)))
                .collect(),
        ),
        Value::Null | Value::Bool(_) | Value::String(_) => v.clone(),
    }
}

/// PostgreSQL repository for [`ClientSettings`] over `fw_client_settings`.
#[derive(Debug, Default, Clone, Copy)]
pub struct ClientSettingsRepository;

impl Repository<ClientSettings> for ClientSettingsRepository {
    async fn find(
        &self,
        db: &Reader<'_>,
        client: &ClientId,
        id: &String,
    ) -> Result<Option<Loaded<ClientSettings>>, DbError> {
        if id != client.as_str() {
            return Ok(None);
        }
        let row: Option<(i64, Value)> =
            sqlx::query_as("SELECT version, settings FROM fw_client_settings WHERE client_id = $1")
                .bind(client.as_str())
                .fetch_optional(&mut *db.conn().await?)
                .await?;
        Ok(match row {
            Some((version, settings)) => {
                let ver = Version::stored(version)
                    .map_err(|e| DbError::Protocol(format!("invalid version: {e}")))?;
                let map = match settings {
                    Value::Object(m) => m.into_iter().collect(),
                    Value::Null
                    | Value::Bool(_)
                    | Value::Number(_)
                    | Value::String(_)
                    | Value::Array(_) => BTreeMap::new(),
                };
                Some(Loaded::new(
                    client.clone(),
                    ver,
                    ClientSettings::from_map(client.clone(), map),
                ))
            }
            None => None,
        })
    }

    async fn insert(
        &self,
        tx: &mut Tx,
        client: &ClientId,
        aggregate: &ClientSettings,
    ) -> Result<(), DbError> {
        if aggregate.client().as_str() != client.as_str() {
            return Err(DbError::Protocol(
                "client settings aggregate does not belong to context client".to_owned(),
            ));
        }
        sqlx::query(
            "INSERT INTO fw_client_settings (client_id, version, settings) VALUES ($1, 1, $2)",
        )
        .bind(client.as_str())
        .bind(aggregate.to_json_object())
        .execute(tx.conn())
        .await?;
        Ok(())
    }

    async fn update(
        &self,
        tx: &mut Tx,
        client: &ClientId,
        aggregate: &ClientSettings,
        version: VersionCheck,
    ) -> Result<u64, DbError> {
        if aggregate.client().as_str() != client.as_str() {
            return Err(DbError::Protocol(
                "client settings aggregate does not belong to context client".to_owned(),
            ));
        }
        let res = sqlx::query(
            "UPDATE fw_client_settings SET version = $3, settings = $4 \
             WHERE client_id = $1 AND version = $2",
        )
        .bind(client.as_str())
        .bind(version.expected.get())
        .bind(version.next.get())
        .bind(aggregate.to_json_object())
        .execute(tx.conn())
        .await?;
        Ok(res.rows_affected())
    }

    async fn delete(
        &self,
        tx: &mut Tx,
        client: &ClientId,
        aggregate: &ClientSettings,
        version: VersionCheck,
    ) -> Result<u64, DbError> {
        if aggregate.client().as_str() != client.as_str() {
            return Err(DbError::Protocol(
                "client settings aggregate does not belong to context client".to_owned(),
            ));
        }
        let res =
            sqlx::query("DELETE FROM fw_client_settings WHERE client_id = $1 AND version = $2")
                .bind(client.as_str())
                .bind(version.expected.get())
                .execute(tx.conn())
                .await?;
        Ok(res.rows_affected())
    }
}

/// Read-side store for per-client settings.
#[derive(Clone)]
pub struct ClientSettingsStore {
    db: Db,
}

impl ClientSettingsStore {
    /// Creates a store over `db`.
    pub const fn new(db: Db) -> Self {
        Self { db }
    }

    /// Loads the client's current settings aggregate (empty if no row exists yet).
    pub async fn load(&self, client: &ClientId) -> Result<ClientSettings, ClientSettingsError> {
        let id = client.as_str().to_owned();
        let loaded = ClientSettingsRepository
            .find(&self.db.reader(), client, &id)
            .await?;
        Ok(loaded.map_or_else(
            || ClientSettings::empty(client.clone()),
            |l| l.get().clone(),
        ))
    }

    /// Reads one typed setting for `client` (returning the default when absent).
    pub async fn get<T: Clone + Serialize + DeserializeOwned>(
        &self,
        client: &ClientId,
        setting: &ClientSetting<T>,
    ) -> Result<T, ClientSettingsError> {
        let all = self.load(client).await?;
        all.get(setting)
    }
}
