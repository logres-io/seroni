//! Session and login-state stores (`memory`, `cookie`, and optional `postgres` / `redis`).

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use jiff::Timestamp;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use seroni_core::{BoxFuture, Clock};
use sha2::{Digest, Sha256};
use thiserror::Error;

use crate::cookie_keys::{CookieKeys, random_token};

const MAX_COOKIE_VALUE_LENGTH: usize = 3_800;
const MEMORY_SWEEP_EVERY: u32 = 1024;

/// Kind of stored record (isolates sessions from login bindings).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RecordKind {
    /// Browser session record (`fw:session`).
    Session,
    /// Login PKCE/state binding record (`fw:login`).
    Login,
}

impl RecordKind {
    /// Wire name stored in tables / keys.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Session => "session",
            Self::Login => "login",
        }
    }

    /// Additional authenticated data bytes for cookie sealing.
    #[must_use]
    pub const fn aad(self) -> &'static [u8] {
        match self {
            Self::Session => b"fw:session",
            Self::Login => b"fw:login",
        }
    }
}

/// Session store error.
#[derive(Debug, Error)]
pub enum StoreError {
    /// Storage backend unavailable or failed.
    #[error("{0}")]
    Backend(String),
    /// Record invalid or exceeds cookie size limit.
    #[error("{0}")]
    Invalid(String),
}

/// Persistence interface for browser sessions and login bindings (sessions contract section 6).
pub trait SessionStore: Send + Sync {
    /// Persists a JSON object record until `expires_at` and returns the opaque cookie handle.
    fn create<'a>(
        &'a self,
        kind: RecordKind,
        data: Vec<u8>,
        expires_at: Timestamp,
    ) -> BoxFuture<'a, Result<String, StoreError>>;

    /// Reads an unexpired record by `handle`. Returns `None` when absent, expired, or wrong kind.
    fn read<'a>(
        &'a self,
        kind: RecordKind,
        handle: &'a str,
    ) -> BoxFuture<'a, Result<Option<Vec<u8>>, StoreError>>;

    /// Atomically reads and deletes a record (used for single-use login bindings).
    fn take<'a>(
        &'a self,
        kind: RecordKind,
        handle: &'a str,
    ) -> BoxFuture<'a, Result<Option<Vec<u8>>, StoreError>>;

    /// Replaces a stored record, returning the (possibly new) cookie handle. A record that is gone
    /// stays gone: a request in flight must not bring back a session that was signed out.
    fn update<'a>(
        &'a self,
        kind: RecordKind,
        handle: &'a str,
        data: Vec<u8>,
        expires_at: Timestamp,
    ) -> BoxFuture<'a, Result<String, StoreError>>;

    /// Deletes a stored record (idempotent).
    fn delete<'a>(
        &'a self,
        kind: RecordKind,
        handle: &'a str,
    ) -> BoxFuture<'a, Result<(), StoreError>>;

    /// Whether server-side revocation (`delete`) invalidates previously issued cookie copies.
    fn revocable(&self) -> bool;
}

/// What a server store keeps of a handle: `base64url(SHA-256(handle))`, so that a copy of the store
/// holds no usable cookie. `None` for what cannot be a handle, which is never looked up.
fn handle_hash(handle: &str) -> Option<String> {
    let well_formed = handle.len() == 43
        && handle
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'));
    well_formed.then(|| hash_of(handle))
}

fn hash_of(handle: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(handle.as_bytes()))
}

#[derive(Clone)]
struct MemEntry {
    kind: RecordKind,
    data: Vec<u8>,
    expires_at: Timestamp,
}

/// In-memory session store (single-process / development / tests). An expired record is dropped when
/// it is read, and all of them every 1024 creations.
pub struct MemorySessionStore {
    clock: Arc<dyn Clock>,
    entries: Mutex<MemEntries>,
}

#[derive(Default)]
struct MemEntries {
    by_hash: HashMap<String, MemEntry>,
    created: u32,
}

impl MemorySessionStore {
    /// Creates an empty in-memory session store using `clock`.
    #[must_use]
    pub fn new(clock: Arc<dyn Clock>) -> Self {
        Self {
            clock,
            entries: Mutex::default(),
        }
    }
}

impl SessionStore for MemorySessionStore {
    fn create<'a>(
        &'a self,
        kind: RecordKind,
        data: Vec<u8>,
        expires_at: Timestamp,
    ) -> BoxFuture<'a, Result<String, StoreError>> {
        Box::pin(async move {
            let handle = random_token(32);
            let key = hash_of(&handle);
            let mut map = self
                .entries
                .lock()
                .map_err(|_| StoreError::Backend("session store lock poisoned".to_owned()))?;
            map.created = map.created.wrapping_add(1);
            if map.created.is_multiple_of(MEMORY_SWEEP_EVERY) {
                let now = self.clock.now();
                map.by_hash.retain(|_, entry| now < entry.expires_at);
            }
            map.by_hash.insert(
                key,
                MemEntry {
                    kind,
                    data,
                    expires_at,
                },
            );
            Ok(handle)
        })
    }

    fn read<'a>(
        &'a self,
        kind: RecordKind,
        handle: &'a str,
    ) -> BoxFuture<'a, Result<Option<Vec<u8>>, StoreError>> {
        Box::pin(async move {
            let Some(key) = handle_hash(handle) else {
                return Ok(None);
            };
            let now = self.clock.now();
            let mut map = self
                .entries
                .lock()
                .map_err(|_| StoreError::Backend("session store lock poisoned".to_owned()))?;
            let Some(entry) = map.by_hash.get(&key) else {
                return Ok(None);
            };
            if entry.kind != kind {
                return Ok(None);
            }
            if now >= entry.expires_at {
                map.by_hash.remove(&key);
                return Ok(None);
            }
            Ok(Some(entry.data.clone()))
        })
    }

    fn take<'a>(
        &'a self,
        kind: RecordKind,
        handle: &'a str,
    ) -> BoxFuture<'a, Result<Option<Vec<u8>>, StoreError>> {
        Box::pin(async move {
            let Some(key) = handle_hash(handle) else {
                return Ok(None);
            };
            let now = self.clock.now();
            let mut map = self
                .entries
                .lock()
                .map_err(|_| StoreError::Backend("session store lock poisoned".to_owned()))?;
            let Some(entry) = map.by_hash.get(&key) else {
                return Ok(None);
            };
            if entry.kind != kind {
                return Ok(None);
            }
            let removed = map.by_hash.remove(&key);
            Ok(removed.filter(|e| now < e.expires_at).map(|e| e.data))
        })
    }

    fn update<'a>(
        &'a self,
        kind: RecordKind,
        handle: &'a str,
        data: Vec<u8>,
        expires_at: Timestamp,
    ) -> BoxFuture<'a, Result<String, StoreError>> {
        Box::pin(async move {
            let Some(key) = handle_hash(handle) else {
                return Ok(handle.to_owned());
            };
            let mut map = self
                .entries
                .lock()
                .map_err(|_| StoreError::Backend("session store lock poisoned".to_owned()))?;
            if let Some(entry) = map.by_hash.get_mut(&key).filter(|e| e.kind == kind) {
                entry.data = data;
                entry.expires_at = expires_at;
            }
            Ok(handle.to_owned())
        })
    }

    fn delete<'a>(
        &'a self,
        _kind: RecordKind,
        handle: &'a str,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            let Some(key) = handle_hash(handle) else {
                return Ok(());
            };
            let mut map = self
                .entries
                .lock()
                .map_err(|_| StoreError::Backend("session store lock poisoned".to_owned()))?;
            map.by_hash.remove(&key);
            Ok(())
        })
    }

    fn revocable(&self) -> bool {
        true
    }
}

#[derive(Serialize, Deserialize)]
struct SealedEnvelope {
    exp: String,
    data: Value,
}

/// Stateless AES-256-GCM encrypted cookie store (sessions contract section 6.5).
pub struct CookieSessionStore {
    keys: CookieKeys,
    clock: Arc<dyn Clock>,
}

impl CookieSessionStore {
    /// Creates a cookie store sealing records with `keys`.
    #[must_use]
    pub fn new(keys: CookieKeys, clock: Arc<dyn Clock>) -> Self {
        Self { keys, clock }
    }
}

impl SessionStore for CookieSessionStore {
    fn create<'a>(
        &'a self,
        kind: RecordKind,
        data: Vec<u8>,
        expires_at: Timestamp,
    ) -> BoxFuture<'a, Result<String, StoreError>> {
        Box::pin(async move {
            let parsed: Value = serde_json::from_slice(&data).map_err(|_| {
                StoreError::Invalid("a session record is not a JSON object".to_owned())
            })?;
            if !parsed.is_object() {
                return Err(StoreError::Invalid(
                    "a session record is not a JSON object".to_owned(),
                ));
            }
            let env = SealedEnvelope {
                exp: seroni_core::instant_text(expires_at),
                data: parsed,
            };
            let plain = serde_json::to_vec(&env)
                .map_err(|_| StoreError::Invalid("cannot encode a session record".to_owned()))?;
            let sealed = self
                .keys
                .seal(kind, &plain)
                .map_err(|e| StoreError::Backend(e.to_string()))?;
            if sealed.len() > MAX_COOKIE_VALUE_LENGTH {
                return Err(StoreError::Invalid(format!(
                    "a sealed {} record is {} characters, over {MAX_COOKIE_VALUE_LENGTH}; use the database or redis store",
                    kind.as_str(),
                    sealed.len()
                )));
            }
            Ok(sealed)
        })
    }

    fn read<'a>(
        &'a self,
        kind: RecordKind,
        handle: &'a str,
    ) -> BoxFuture<'a, Result<Option<Vec<u8>>, StoreError>> {
        Box::pin(async move {
            let Some(plain) = self.keys.open(kind, handle) else {
                return Ok(None);
            };
            let Ok(env) = serde_json::from_slice::<SealedEnvelope>(&plain) else {
                return Ok(None);
            };
            let Ok(exp) = seroni_core::parse_instant(&env.exp) else {
                return Ok(None);
            };
            if !env.data.is_object() || self.clock.now() >= exp {
                return Ok(None);
            }
            let bytes = serde_json::to_vec(&env.data)
                .map_err(|_| StoreError::Invalid("cannot encode session data".to_owned()))?;
            Ok(Some(bytes))
        })
    }

    fn take<'a>(
        &'a self,
        kind: RecordKind,
        handle: &'a str,
    ) -> BoxFuture<'a, Result<Option<Vec<u8>>, StoreError>> {
        self.read(kind, handle)
    }

    fn update<'a>(
        &'a self,
        kind: RecordKind,
        _handle: &'a str,
        data: Vec<u8>,
        expires_at: Timestamp,
    ) -> BoxFuture<'a, Result<String, StoreError>> {
        self.create(kind, data, expires_at)
    }

    fn delete<'a>(
        &'a self,
        _kind: RecordKind,
        _handle: &'a str,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async { Ok(()) })
    }

    fn revocable(&self) -> bool {
        false
    }
}

#[cfg(feature = "postgres")]
mod pg {
    use jiff::Timestamp;
    use serde_json::Value;
    use seroni_core::background::LoopOptions;
    use seroni_core::{
        Boot, BoxFuture, Clock, MigrationFile, MigrationSet, ModuleId, StartupError,
    };
    use seroni_db::{Db, PgTimestamptz};
    use std::sync::Arc;
    use std::time::Duration;

    use super::{RecordKind, SessionStore, StoreError, handle_hash, hash_of};
    use crate::cookie_keys::random_token;

    const PURGE_INTERVAL: Duration = Duration::from_secs(10 * 60);
    /// How many rows one statement of the purge deletes at most.
    const PURGE_BATCH: u32 = 1000;

    /// Module id of the PostgreSQL auth session migration set.
    pub const AUTH_DB_MODULE_ID: ModuleId = ModuleId::of("auth");

    /// Returns the PostgreSQL migration set creating `fw_session`.
    #[must_use]
    pub fn migration_set() -> MigrationSet {
        MigrationSet::new(
            AUTH_DB_MODULE_ID,
            [MigrationFile::embedded(
                "V0001__create_session_table.sql",
                include_bytes!("../migrations/V0001__create_session_table.sql"),
            )],
        )
    }

    /// PostgreSQL-backed revocable session store (`fw_session`).
    pub struct PostgresSessionStore {
        db: Db,
        clock: Arc<dyn Clock>,
    }

    impl PostgresSessionStore {
        /// Creates a PostgreSQL session store on `db`.
        #[must_use]
        pub fn new(db: Db, clock: Arc<dyn Clock>) -> Self {
            Self { db, clock }
        }

        /// Deletes the expired rows of `fw_session`, 1000 at a time, and returns how many.
        ///
        /// # Errors
        ///
        /// Returns [`StoreError::Backend`] on database error.
        pub async fn purge_expired(&self) -> Result<u64, StoreError> {
            let mut total = 0;
            loop {
                let deleted = sqlx::query(
                    "DELETE FROM fw_session WHERE expires_at <= $1 AND id_hash IN \
                     (SELECT id_hash FROM fw_session WHERE expires_at <= $1 LIMIT $2)",
                )
                .bind(PgTimestamptz(self.clock.now()))
                .bind(i64::from(PURGE_BATCH))
                .execute(self.db.pool())
                .await
                .map_err(|e| StoreError::Backend(e.to_string()))?
                .rows_affected();
                total += deleted;
                if deleted < u64::from(PURGE_BATCH) {
                    return Ok(total);
                }
            }
        }

        /// Starts the loop `auth-session-purge`, which calls [`Self::purge_expired`] every 10
        /// minutes on every replica. Expired rows are refused without it, but stay in the table.
        ///
        /// # Errors
        ///
        /// When the application has the loop already.
        pub fn spawn_purge(self: &Arc<Self>, boot: &Boot) -> Result<(), StartupError> {
            let store = Arc::clone(self);
            boot.background().spawn_loop(
                "auth-session-purge",
                LoopOptions::every(PURGE_INTERVAL),
                move |_tick| {
                    let store = Arc::clone(&store);
                    Box::pin(async move {
                        let deleted = store.purge_expired().await?;
                        if deleted > 0 {
                            tracing::debug!(deleted, "purged expired sessions and login records");
                        }
                        Ok(())
                    })
                },
            )
        }
    }

    impl SessionStore for PostgresSessionStore {
        fn create<'a>(
            &'a self,
            kind: RecordKind,
            data: Vec<u8>,
            expires_at: Timestamp,
        ) -> BoxFuture<'a, Result<String, StoreError>> {
            Box::pin(async move {
                let handle = random_token(32);
                let id_hash = hash_of(&handle);
                let json: Value = serde_json::from_slice(&data)
                    .map_err(|e| StoreError::Invalid(e.to_string()))?;
                sqlx::query(
                    "INSERT INTO fw_session (id_hash, kind, data, expires_at) VALUES ($1, $2, $3, $4)",
                )
                .bind(&id_hash)
                .bind(kind.as_str())
                .bind(json)
                .bind(PgTimestamptz(expires_at))
                .execute(self.db.pool())
                .await
                .map_err(|e| StoreError::Backend(e.to_string()))?;
                Ok(handle)
            })
        }

        fn read<'a>(
            &'a self,
            kind: RecordKind,
            handle: &'a str,
        ) -> BoxFuture<'a, Result<Option<Vec<u8>>, StoreError>> {
            Box::pin(async move {
                let Some(id_hash) = handle_hash(handle) else {
                    return Ok(None);
                };
                let now = self.clock.now();
                let row: Option<(Value,)> = sqlx::query_as(
                    "SELECT data FROM fw_session WHERE id_hash = $1 AND kind = $2 AND expires_at > $3",
                )
                .bind(&id_hash)
                .bind(kind.as_str())
                .bind(PgTimestamptz(now))
                .fetch_optional(self.db.pool())
                .await
                .map_err(|e| StoreError::Backend(e.to_string()))?;
                match row {
                    Some((v,)) => Ok(Some(
                        serde_json::to_vec(&v).map_err(|e| StoreError::Invalid(e.to_string()))?,
                    )),
                    None => Ok(None),
                }
            })
        }

        fn take<'a>(
            &'a self,
            kind: RecordKind,
            handle: &'a str,
        ) -> BoxFuture<'a, Result<Option<Vec<u8>>, StoreError>> {
            Box::pin(async move {
                let Some(id_hash) = handle_hash(handle) else {
                    return Ok(None);
                };
                let now = self.clock.now();
                let row: Option<(Value, PgTimestamptz)> = sqlx::query_as(
                    "DELETE FROM fw_session WHERE id_hash = $1 AND kind = $2 RETURNING data, expires_at",
                )
                .bind(&id_hash)
                .bind(kind.as_str())
                .fetch_optional(self.db.pool())
                .await
                .map_err(|e| StoreError::Backend(e.to_string()))?;
                match row {
                    Some((v, exp)) if now < exp.0 => Ok(Some(
                        serde_json::to_vec(&v).map_err(|e| StoreError::Invalid(e.to_string()))?,
                    )),
                    _ => Ok(None),
                }
            })
        }

        fn update<'a>(
            &'a self,
            kind: RecordKind,
            handle: &'a str,
            data: Vec<u8>,
            expires_at: Timestamp,
        ) -> BoxFuture<'a, Result<String, StoreError>> {
            Box::pin(async move {
                let Some(id_hash) = handle_hash(handle) else {
                    return Ok(handle.to_owned());
                };
                let json: Value = serde_json::from_slice(&data)
                    .map_err(|e| StoreError::Invalid(e.to_string()))?;
                sqlx::query(
                    "UPDATE fw_session SET data = $3, expires_at = $4 \
                     WHERE id_hash = $1 AND kind = $2 AND expires_at > $5",
                )
                .bind(&id_hash)
                .bind(kind.as_str())
                .bind(json)
                .bind(PgTimestamptz(expires_at))
                .bind(PgTimestamptz(self.clock.now()))
                .execute(self.db.pool())
                .await
                .map_err(|e| StoreError::Backend(e.to_string()))?;
                Ok(handle.to_owned())
            })
        }

        fn delete<'a>(
            &'a self,
            _kind: RecordKind,
            handle: &'a str,
        ) -> BoxFuture<'a, Result<(), StoreError>> {
            Box::pin(async move {
                let Some(id_hash) = handle_hash(handle) else {
                    return Ok(());
                };
                sqlx::query("DELETE FROM fw_session WHERE id_hash = $1")
                    .bind(&id_hash)
                    .execute(self.db.pool())
                    .await
                    .map_err(|e| StoreError::Backend(e.to_string()))?;
                Ok(())
            })
        }

        fn revocable(&self) -> bool {
            true
        }
    }
}

#[cfg(feature = "postgres")]
pub use pg::{AUTH_DB_MODULE_ID, PostgresSessionStore, migration_set};

#[cfg(feature = "redis")]
mod rd {
    use jiff::Timestamp;
    use redis::AsyncCommands;
    use seroni_core::{BoxFuture, Clock};
    use seroni_redis::RedisConnection;
    use std::sync::Arc;

    use super::{RecordKind, SessionStore, StoreError, handle_hash, hash_of};
    use crate::cookie_keys::random_token;

    /// Redis-backed revocable session store (`fw:sess:<kind>:<hash of the handle>`). The value is
    /// `<expiry in epoch milliseconds>\n<record>`, so that the application's clock decides what has
    /// expired, as in the other stores; Redis drops the key too.
    pub struct RedisSessionStore {
        conn: RedisConnection,
        clock: Arc<dyn Clock>,
        prefix: String,
    }

    impl RedisSessionStore {
        /// Creates a Redis session store on `conn`.
        #[must_use]
        pub fn new(conn: RedisConnection, clock: Arc<dyn Clock>) -> Self {
            Self {
                conn,
                clock,
                prefix: "fw:sess".to_owned(),
            }
        }

        fn key(&self, kind: RecordKind, handle: &str) -> Option<String> {
            Some(self.key_of(kind, &handle_hash(handle)?))
        }

        fn key_of(&self, kind: RecordKind, hash: &str) -> String {
            format!("{}:{}:{hash}", self.prefix, kind.as_str())
        }

        /// The record of a stored value, unless it has expired.
        fn unexpired(&self, value: Vec<u8>) -> Option<Vec<u8>> {
            let line_end = value.iter().position(|&b| b == b'\n')?;
            let millis = str::from_utf8(&value[..line_end]).ok()?.parse().ok()?;
            let expires_at = Timestamp::from_millisecond(millis).ok()?;
            (self.clock.now() < expires_at).then(|| value[line_end + 1..].to_vec())
        }

        fn ttl_ms(&self, expires_at: Timestamp) -> i64 {
            let diff = expires_at.duration_since(self.clock.now());
            i64::try_from(diff.as_millis()).unwrap_or(i64::MAX).max(1)
        }
    }

    fn stored(expires_at: Timestamp, data: &[u8]) -> Vec<u8> {
        let mut value = format!("{}\n", expires_at.as_millisecond()).into_bytes();
        value.extend_from_slice(data);
        value
    }

    impl SessionStore for RedisSessionStore {
        fn create<'a>(
            &'a self,
            kind: RecordKind,
            data: Vec<u8>,
            expires_at: Timestamp,
        ) -> BoxFuture<'a, Result<String, StoreError>> {
            Box::pin(async move {
                let handle = random_token(32);
                let key = self.key_of(kind, &hash_of(&handle));
                let ttl = self.ttl_ms(expires_at).cast_unsigned();
                let mut mgr = self.conn.manager();
                let _: () = mgr
                    .pset_ex(&key, stored(expires_at, &data), ttl)
                    .await
                    .map_err(|e| StoreError::Backend(e.to_string()))?;
                Ok(handle)
            })
        }

        fn read<'a>(
            &'a self,
            kind: RecordKind,
            handle: &'a str,
        ) -> BoxFuture<'a, Result<Option<Vec<u8>>, StoreError>> {
            Box::pin(async move {
                let Some(key) = self.key(kind, handle) else {
                    return Ok(None);
                };
                let mut mgr = self.conn.manager();
                let val: Option<Vec<u8>> = mgr
                    .get(&key)
                    .await
                    .map_err(|e| StoreError::Backend(e.to_string()))?;
                Ok(val.and_then(|v| self.unexpired(v)))
            })
        }

        fn take<'a>(
            &'a self,
            kind: RecordKind,
            handle: &'a str,
        ) -> BoxFuture<'a, Result<Option<Vec<u8>>, StoreError>> {
            Box::pin(async move {
                let Some(key) = self.key(kind, handle) else {
                    return Ok(None);
                };
                let mut mgr = self.conn.manager();
                let val: Option<Vec<u8>> = redis::cmd("GETDEL")
                    .arg(&key)
                    .query_async(&mut mgr)
                    .await
                    .map_err(|e| StoreError::Backend(e.to_string()))?;
                Ok(val.and_then(|v| self.unexpired(v)))
            })
        }

        fn update<'a>(
            &'a self,
            kind: RecordKind,
            handle: &'a str,
            data: Vec<u8>,
            expires_at: Timestamp,
        ) -> BoxFuture<'a, Result<String, StoreError>> {
            Box::pin(async move {
                let Some(key) = self.key(kind, handle) else {
                    return Ok(handle.to_owned());
                };
                let ttl = self.ttl_ms(expires_at).cast_unsigned();
                let mut mgr = self.conn.manager();
                let _: () = redis::cmd("SET")
                    .arg(&key)
                    .arg(stored(expires_at, &data))
                    .arg("XX")
                    .arg("PX")
                    .arg(ttl)
                    .query_async(&mut mgr)
                    .await
                    .map_err(|e| StoreError::Backend(e.to_string()))?;
                Ok(handle.to_owned())
            })
        }

        fn delete<'a>(
            &'a self,
            kind: RecordKind,
            handle: &'a str,
        ) -> BoxFuture<'a, Result<(), StoreError>> {
            Box::pin(async move {
                let Some(key) = self.key(kind, handle) else {
                    return Ok(());
                };
                let mut mgr = self.conn.manager();
                let _: () = mgr
                    .del(&key)
                    .await
                    .map_err(|e| StoreError::Backend(e.to_string()))?;
                Ok(())
            })
        }

        fn revocable(&self) -> bool {
            true
        }
    }
}

#[cfg(feature = "redis")]
pub use rd::RedisSessionStore;

#[cfg(test)]
mod tests {
    use seroni_core::SystemClock;

    use super::*;

    #[tokio::test]
    async fn an_update_does_not_bring_back_a_deleted_session() {
        let store = MemorySessionStore::new(Arc::new(SystemClock));
        let later = Timestamp::MAX;
        let kind = RecordKind::Session;
        let handle = store.create(kind, b"{}".to_vec(), later).await;
        let Ok(handle) = handle else {
            unreachable!("a memory store takes every record");
        };
        assert!(store.delete(kind, &handle).await.is_ok());
        assert!(
            store
                .update(kind, &handle, b"{}".to_vec(), later)
                .await
                .is_ok()
        );
        assert!(matches!(store.read(kind, &handle).await, Ok(None)));
    }
}
