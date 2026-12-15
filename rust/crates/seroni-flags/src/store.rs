//! Runtime [`Flags`] evaluator and snapshot stores (in-memory, optional PostgreSQL and Redis).

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, RwLock};

use serde_json::Value;
use seroni_core::{BoxFuture, Context};

use crate::eval::{EvalContext, EvalResult, FlagState, IndexedSnapshot, Snapshot};
use crate::flag::{FlagDefinition, FlagError, FlagValue, TRACING_CAPTURE_KEY};

/// Snapshot storage backend for [`Flags`].
pub trait FlagStore: Send + Sync + 'static {
    /// Loads the latest immutable snapshot.
    fn load<'a>(&'a self) -> BoxFuture<'a, Result<Snapshot, String>>;
    /// Saves a new snapshot revision.
    fn save<'a>(&'a self, snapshot: &'a Snapshot) -> BoxFuture<'a, Result<(), String>>;
}

/// In-memory [`FlagStore`] for tests and single-process apps.
#[derive(Default, Clone)]
pub struct MemoryFlagStore {
    snapshot: Arc<RwLock<Snapshot>>,
}

impl MemoryFlagStore {
    /// Creates an empty in-memory store.
    pub fn new() -> Self {
        Self::default()
    }

    /// Creates a store pre-populated with `snapshot`.
    pub fn with_snapshot(snapshot: Snapshot) -> Self {
        Self {
            snapshot: Arc::new(RwLock::new(snapshot)),
        }
    }
}

impl FlagStore for MemoryFlagStore {
    fn load<'a>(&'a self) -> BoxFuture<'a, Result<Snapshot, String>> {
        Box::pin(async move {
            Ok(self
                .snapshot
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .clone())
        })
    }

    fn save<'a>(&'a self, snapshot: &'a Snapshot) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            *self.snapshot.write().unwrap_or_else(|e| e.into_inner()) = snapshot.clone();
            Ok(())
        })
    }
}

/// PostgreSQL [`FlagStore`] storing snapshots as JSONB in `fw_feature_flags`.
#[cfg(feature = "postgres")]
#[derive(Clone)]
pub struct PostgresFlagStore {
    db: seroni_db::Db,
    application: String,
}

#[cfg(feature = "postgres")]
impl PostgresFlagStore {
    /// SQL creating `fw_feature_flags`.
    pub const SCHEMA_SQL: &str = r#"CREATE TABLE IF NOT EXISTS fw_feature_flags (
    application TEXT PRIMARY KEY,
    revision    TEXT NOT NULL,
    snapshot    JSONB NOT NULL,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);"#;

    /// Creates a PostgreSQL flag store for `application`.
    pub fn new(db: seroni_db::Db, application: impl Into<String>) -> Self {
        Self {
            db,
            application: application.into(),
        }
    }
}

#[cfg(feature = "postgres")]
impl FlagStore for PostgresFlagStore {
    fn load<'a>(&'a self) -> BoxFuture<'a, Result<Snapshot, String>> {
        Box::pin(async move {
            let row: Option<(Value,)> =
                sqlx::query_as("SELECT snapshot FROM fw_feature_flags WHERE application = $1")
                    .bind(&self.application)
                    .fetch_optional(self.db.pool())
                    .await
                    .map_err(|e| format!("flags postgres load: {e}"))?;
            match row {
                Some((val,)) => {
                    serde_json::from_value(val).map_err(|e| format!("flags postgres decode: {e}"))
                }
                None => Ok(Snapshot {
                    application: self.application.clone(),
                    revision: String::new(),
                    flags: Vec::new(),
                }),
            }
        })
    }

    fn save<'a>(&'a self, snapshot: &'a Snapshot) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let val = serde_json::to_value(snapshot).map_err(|e| format!("flags encode: {e}"))?;
            sqlx::query(
                "INSERT INTO fw_feature_flags (application, revision, snapshot, updated_at) \
                 VALUES ($1, $2, $3, now()) \
                 ON CONFLICT (application) DO UPDATE SET \
                   revision = EXCLUDED.revision, \
                   snapshot = EXCLUDED.snapshot, \
                   updated_at = now()",
            )
            .bind(&self.application)
            .bind(&snapshot.revision)
            .bind(val)
            .execute(self.db.pool())
            .await
            .map_err(|e| format!("flags postgres save: {e}"))?;
            Ok(())
        })
    }
}

/// Redis [`FlagStore`] caching snapshots under `<prefix>:<application>`.
#[cfg(feature = "redis")]
#[derive(Clone)]
pub struct RedisFlagStore {
    redis: seroni_redis::RedisConnection,
    key: String,
    application: String,
}

#[cfg(feature = "redis")]
impl RedisFlagStore {
    /// Creates a Redis flag store.
    pub fn new(
        redis: seroni_redis::RedisConnection,
        application: impl Into<String>,
        prefix: Option<&str>,
    ) -> Self {
        let app = application.into();
        let pref = prefix.unwrap_or("fw:flags");
        Self {
            redis,
            key: format!("{pref}:{app}"),
            application: app,
        }
    }
}

#[cfg(feature = "redis")]
impl FlagStore for RedisFlagStore {
    fn load<'a>(&'a self) -> BoxFuture<'a, Result<Snapshot, String>> {
        Box::pin(async move {
            let mut conn = self.redis.manager();
            let raw: Option<String> = redis::cmd("GET")
                .arg(&self.key)
                .query_async(&mut conn)
                .await
                .map_err(|e| format!("flags redis get: {e}"))?;
            match raw {
                Some(s) => serde_json::from_str(&s).map_err(|e| format!("flags redis decode: {e}")),
                None => Ok(Snapshot {
                    application: self.application.clone(),
                    revision: String::new(),
                    flags: Vec::new(),
                }),
            }
        })
    }

    fn save<'a>(&'a self, snapshot: &'a Snapshot) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let raw = serde_json::to_string(snapshot).map_err(|e| format!("flags encode: {e}"))?;
            let mut conn = self.redis.manager();
            let _res: () = redis::cmd("SET")
                .arg(&self.key)
                .arg(raw)
                .query_async(&mut conn)
                .await
                .map_err(|e| format!("flags redis set: {e}"))?;
            Ok(())
        })
    }
}

/// Thread-safe feature flag evaluator holding declared definitions and an atomically swappable
/// [`IndexedSnapshot`].
#[derive(Clone)]
pub struct Flags {
    defs: Arc<Vec<FlagDefinition>>,
    by_key: Arc<HashMap<String, usize>>,
    snapshot: Arc<RwLock<Arc<IndexedSnapshot>>>,
}

impl Flags {
    /// Builds a [`Flags`] registry from code-declared [`FlagDefinition`]s (rejects duplicate keys).
    pub fn new(defs: Vec<FlagDefinition>) -> Result<Self, FlagError> {
        let mut by_key = HashMap::with_capacity(defs.len());
        for (i, d) in defs.iter().enumerate() {
            if by_key.insert(d.key.clone(), i).is_some() {
                return Err(FlagError(format!("duplicate feature flag key {:?}", d.key)));
            }
        }
        Ok(Self {
            defs: Arc::new(defs),
            by_key: Arc::new(by_key),
            snapshot: Arc::new(RwLock::new(Arc::new(IndexedSnapshot::default()))),
        })
    }

    /// Replaces the active snapshot atomically.
    pub fn apply_snapshot(&self, snapshot: Snapshot) {
        let indexed = Arc::new(IndexedSnapshot::from_snapshot(snapshot));
        *self.snapshot.write().unwrap_or_else(|e| e.into_inner()) = indexed;
    }

    /// Loads and applies the latest snapshot from `store`.
    pub async fn refresh(&self, store: &dyn FlagStore) -> Result<(), String> {
        let snap = store.load().await?;
        self.apply_snapshot(snap);
        Ok(())
    }

    /// Returns all declared flag definitions.
    pub fn definitions(&self) -> &[FlagDefinition] {
        &self.defs
    }

    /// Looks up a declared flag definition by key.
    pub fn definition(&self, key: &str) -> Option<&FlagDefinition> {
        self.by_key.get(key).map(|&i| &self.defs[i])
    }

    /// Evaluates a declared flag by key against `ctx`.
    pub fn evaluate(&self, key: &str, ctx: &EvalContext) -> Option<EvalResult> {
        let def = self.definition(key)?;
        let snap = Arc::clone(&self.snapshot.read().unwrap_or_else(|e| e.into_inner()));
        Some(snap.evaluate(def, ctx))
    }

    /// Convenience boolean evaluation for a [`Context`].
    pub fn is_enabled(&self, key: &str, cx: &Context) -> bool {
        let ctx = EvalContext::from_context(cx);
        matches!(
            self.evaluate(key, &ctx).map(|r| r.value),
            Some(FlagValue::Bool(true))
        )
    }

    /// Evaluates every flag marked `expose_to_client = true`.
    pub fn evaluate_client_exposed(&self, ctx: &EvalContext) -> BTreeMap<String, Value> {
        let snap = Arc::clone(&self.snapshot.read().unwrap_or_else(|e| e.into_inner()));
        snap.evaluate_client_exposed(&self.defs, ctx)
    }

    /// Returns `(clients_enabled, all_enabled)` for the built-in `tracing-capture` flag,
    /// backing the `fw_tracing_capture_clients` and `fw_tracing_capture_all` gauges.
    ///
    /// Returns `(0, false)` when the flag is absent or killed.
    #[must_use]
    pub fn tracing_capture_stats(&self) -> (usize, bool) {
        let snap = Arc::clone(&self.snapshot.read().unwrap_or_else(|e| e.into_inner()));
        let Some(state) = snap.flag_state(TRACING_CAPTURE_KEY) else {
            return (0, false);
        };
        if state.killed {
            return (0, false);
        }
        let clients = state
            .client_overrides
            .values()
            .filter(|ov| ov.value.as_ref().and_then(Value::as_bool) == Some(true))
            .count();
        let all = state.default_value.as_ref().and_then(Value::as_bool) == Some(true);
        (clients, all)
    }

    /// Convenience helper for updating a single flag state inside an in-memory test snapshot.
    pub fn set_state(&self, state: FlagState) {
        let mut snap = Snapshot {
            application: String::new(),
            revision: "test".to_owned(),
            flags: vec![state],
        };
        let current = Arc::clone(&self.snapshot.read().unwrap_or_else(|e| e.into_inner()));
        let _ = current;
        snap.revision = "updated".to_owned();
        self.apply_snapshot(snap);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::eval::ClientOverride;
    use crate::flag::{ValueType, tracing_capture};

    #[test]
    fn tracing_capture_stats_counts_enabled_clients_and_global_default() {
        let flags = Flags::new(vec![tracing_capture()]).expect("valid flag");
        assert_eq!(flags.tracing_capture_stats(), (0, false));

        let mut overrides = BTreeMap::new();
        overrides.insert(
            "clt_1".to_owned(),
            ClientOverride {
                client_identifier: "acme".to_owned(),
                value: Some(Value::Bool(true)),
                locked: false,
                sub_rules: Vec::new(),
            },
        );
        overrides.insert(
            "clt_2".to_owned(),
            ClientOverride {
                client_identifier: "globex".to_owned(),
                value: Some(Value::Bool(false)),
                locked: false,
                sub_rules: Vec::new(),
            },
        );
        flags.set_state(FlagState {
            key: TRACING_CAPTURE_KEY.to_owned(),
            value_type: ValueType::Bool,
            default_value: Some(Value::Bool(false)),
            killed: false,
            salt: String::new(),
            rules: Vec::new(),
            client_overrides: overrides.clone(),
        });
        assert_eq!(flags.tracing_capture_stats(), (1, false));

        // Killed overrides everything back to (0, false).
        flags.set_state(FlagState {
            key: TRACING_CAPTURE_KEY.to_owned(),
            value_type: ValueType::Bool,
            default_value: Some(Value::Bool(true)),
            killed: true,
            salt: String::new(),
            rules: Vec::new(),
            client_overrides: overrides.clone(),
        });
        assert_eq!(flags.tracing_capture_stats(), (0, false));

        // Global default true -> all = true.
        flags.set_state(FlagState {
            key: TRACING_CAPTURE_KEY.to_owned(),
            value_type: ValueType::Bool,
            default_value: Some(Value::Bool(true)),
            killed: false,
            salt: String::new(),
            rules: Vec::new(),
            client_overrides: overrides,
        });
        assert_eq!(flags.tracing_capture_stats(), (1, true));
    }
}
