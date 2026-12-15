//! The registry of named lock instances, built in code (config-and-code contract section 3.7).

use std::collections::BTreeMap;
#[cfg(not(any(feature = "postgres", feature = "redis")))]
use std::marker::PhantomData;
use std::sync::Arc;
use std::{fmt, mem};

use seroni_core::{Declarations, Module, ModuleId, Problem, StartupError};

use crate::lock::Lock;
use crate::memory::MemoryLockStore;
#[cfg(feature = "postgres")]
use crate::postgres::PostgresLockStore;
#[cfg(feature = "redis")]
use crate::redis_store::{DEFAULT_PREFIX, RedisLockStore};
use crate::store::LockStore;

const ID: ModuleId = ModuleId::of("locks");

/// The migration set of the `database` driver: the table `fw_lock` and the sequence
/// `fw_lock_fence`, recorded under the Java module id `locks-database` with the Java file's bytes.
#[cfg(feature = "postgres")]
#[must_use]
pub fn migration_set() -> seroni_core::MigrationSet {
    seroni_core::MigrationSet::new(
        ModuleId::of("locks-database"),
        [seroni_core::MigrationFile::embedded(
            "V0001__create_lock_table.sql",
            include_bytes!("../migrations/locks/V0001__create_lock_table.sql"),
        )],
    )
}

/// Claims the `locks` configuration component (which has no configuration keys: lock stores are
/// named in code via [`Locks::builder`]) and, with feature `postgres`, contributes the
/// `locks-database` migration set.
#[derive(Debug, Default, Clone, Copy)]
pub struct LocksModule;

/// What [`LocksModule`] declared.
#[derive(Debug, Clone, Copy)]
pub struct LocksDeclared;

impl Module for LocksModule {
    type Declared = LocksDeclared;

    fn id(&self) -> ModuleId {
        ID
    }

    fn declare(self, d: &mut Declarations<'_>) -> LocksDeclared {
        d.claim_component("locks");
        #[cfg(feature = "postgres")]
        d.migrations(migration_set());
        LocksDeclared
    }
}

/// A factory describing which lock driver backs one named lock store.
#[derive(Clone)]
pub enum LockStoreFactory {
    /// In-process memory store (one process only).
    Memory,
    /// PostgreSQL store on the default or a named database instance.
    #[cfg(feature = "postgres")]
    Database {
        /// `None` uses the default database instance.
        instance: Option<String>,
    },
    /// Redis store on the default or a named Redis connection, with a key prefix.
    #[cfg(feature = "redis")]
    Redis {
        /// `None` uses the default Redis connection.
        connection: Option<String>,
        /// Key prefix (default `fw:lock:`, not blank, at most 100 chars).
        prefix: String,
    },
    /// A custom or pre-built store (tests, extensions).
    Custom(Arc<dyn LockStore>),
}

impl fmt::Debug for LockStoreFactory {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Memory => f.write_str("Memory"),
            #[cfg(feature = "postgres")]
            Self::Database { instance } => f
                .debug_struct("Database")
                .field("instance", instance)
                .finish(),
            #[cfg(feature = "redis")]
            Self::Redis { connection, prefix } => f
                .debug_struct("Redis")
                .field("connection", connection)
                .field("prefix", prefix)
                .finish(),
            Self::Custom(_) => f.write_str("Custom(..)"),
        }
    }
}

/// Constructors for [`LockStoreFactory`] values passed to [`LocksBuilder::store`].
pub struct LockStores;

impl LockStores {
    /// In-process memory lock store.
    #[must_use]
    pub fn memory() -> LockStoreFactory {
        LockStoreFactory::Memory
    }

    /// PostgreSQL lock store on the default database instance.
    #[cfg(feature = "postgres")]
    #[must_use]
    pub fn database() -> LockStoreFactory {
        LockStoreFactory::Database { instance: None }
    }

    /// PostgreSQL lock store on a named database instance.
    #[cfg(feature = "postgres")]
    #[must_use]
    pub fn database_instance(instance: impl Into<String>) -> LockStoreFactory {
        LockStoreFactory::Database {
            instance: Some(instance.into()),
        }
    }

    /// Redis lock store on the default Redis connection with prefix `fw:lock:`.
    #[cfg(feature = "redis")]
    #[must_use]
    pub fn redis() -> LockStoreFactory {
        LockStoreFactory::Redis {
            connection: None,
            prefix: DEFAULT_PREFIX.to_owned(),
        }
    }

    /// Redis lock store on a named connection (or `None` for default) with a custom prefix.
    #[cfg(feature = "redis")]
    #[must_use]
    pub fn redis_with(connection: Option<String>, prefix: impl Into<String>) -> LockStoreFactory {
        LockStoreFactory::Redis {
            connection,
            prefix: prefix.into(),
        }
    }

    /// A pre-built custom lock store.
    #[must_use]
    pub fn custom(store: Arc<dyn LockStore>) -> LockStoreFactory {
        LockStoreFactory::Custom(store)
    }
}

/// The configured lock instances.
#[derive(Clone)]
pub struct Locks {
    default: Option<String>,
    by_name: BTreeMap<String, Lock>,
}

impl fmt::Debug for Locks {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Locks")
            .field("default", &self.default)
            .field("names", &self.by_name.keys())
            .finish()
    }
}

impl Locks {
    /// Starts a lock registry builder (stores are named in code; config-and-code contract 3.7).
    #[must_use]
    pub fn builder<'b>() -> LocksBuilder<'b> {
        LocksBuilder {
            factories: Vec::new(),
            default: None,
            problems: Vec::new(),
            #[cfg(feature = "postgres")]
            databases: None,
            #[cfg(feature = "redis")]
            redis: None,
            #[cfg(not(any(feature = "postgres", feature = "redis")))]
            _marker: PhantomData,
        }
    }

    /// One instance over a driver (tests, tools).
    #[must_use]
    pub fn single(name: &str, store: Arc<dyn LockStore>) -> Self {
        Self {
            default: Some(name.to_owned()),
            by_name: BTreeMap::from([(name.to_owned(), Lock::new(store))]),
        }
    }

    /// The named instance.
    #[must_use]
    pub fn get(&self, name: &str) -> Option<&Lock> {
        self.by_name.get(name)
    }

    /// The default instance, when one is configured.
    #[must_use]
    pub fn default_lock(&self) -> Option<&Lock> {
        self.default.as_deref().and_then(|n| self.by_name.get(n))
    }

    /// The instance names.
    pub fn names(&self) -> impl Iterator<Item = &str> {
        self.by_name.keys().map(String::as_str)
    }
}

/// Builds [`Locks`] (from [`Locks::builder`]).
pub struct LocksBuilder<'b> {
    factories: Vec<(String, LockStoreFactory)>,
    default: Option<String>,
    problems: Vec<Problem>,
    #[cfg(feature = "postgres")]
    databases: Option<&'b seroni_db::Databases>,
    #[cfg(feature = "redis")]
    redis: Option<&'b seroni_redis::RedisConnections>,
    #[cfg(not(any(feature = "postgres", feature = "redis")))]
    _marker: PhantomData<&'b ()>,
}

impl fmt::Debug for LocksBuilder<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("LocksBuilder")
    }
}

fn problem(name: &str, message: impl Into<String>) -> Problem {
    Problem::new(
        Some(ID.as_str()),
        Some(&format!("locks.instances.{name}")),
        message,
    )
}

fn is_store_name(name: &str) -> bool {
    let b = name.as_bytes();
    b.first().is_some_and(u8::is_ascii_lowercase)
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

impl<'b> LocksBuilder<'b> {
    /// Adds a named lock store (`[a-z][a-z0-9-]*`, unique).
    #[must_use]
    pub fn store(mut self, name: &str, factory: LockStoreFactory) -> Self {
        if !is_store_name(name) {
            self.problems.push(problem(
                name,
                format!("lock store name must match [a-z][a-z0-9-]*, was '{name}'"),
            ));
        } else if self.factories.iter().any(|(n, _)| n == name) {
            self.problems.push(problem(
                name,
                format!("lock store '{name}' is already given"),
            ));
        } else {
            self.factories.push((name.to_owned(), factory));
        }
        self
    }

    /// Names the default store returned by [`Locks::default_lock`]. Required when registering
    /// multiple stores; with one store, that store is the default automatically.
    #[must_use]
    pub fn default_store(mut self, name: &str) -> Self {
        self.default = Some(name.to_owned());
        self
    }

    /// The database instances, for the `database` driver.
    #[cfg(feature = "postgres")]
    #[must_use]
    pub fn databases(mut self, databases: &'b seroni_db::Databases) -> Self {
        self.databases = Some(databases);
        self
    }

    /// The Redis connections, for the `redis` driver.
    #[cfg(feature = "redis")]
    #[must_use]
    pub fn redis(mut self, redis: &'b seroni_redis::RedisConnections) -> Self {
        self.redis = Some(redis);
        self
    }

    /// Builds every registered store; all problems are reported together.
    ///
    /// # Errors
    ///
    /// Bad or duplicate names, missing default with multiple stores, missing database/Redis
    /// connections, unknown instance names, missing `fw_lock` on non-default DB, or invalid prefix.
    pub async fn build(mut self) -> Result<Locks, StartupError> {
        let mut problems = mem::take(&mut self.problems);
        let names_list = || {
            if self.factories.is_empty() {
                "(none)".to_owned()
            } else {
                self.factories
                    .iter()
                    .map(|(n, _)| n.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            }
        };
        let default = match self.default {
            Some(ref d) if !self.factories.iter().any(|(n, _)| n == d) => {
                problems.push(Problem::new(
                    Some(ID.as_str()),
                    Some("locks.default"),
                    format!(
                        "default store '{d}' is not a store; stores: {}",
                        names_list()
                    ),
                ));
                None
            }
            Some(ref d) => Some(d.clone()),
            None if self.factories.len() == 1 => self.factories.first().map(|(n, _)| n.clone()),
            None if self.factories.len() > 1 => {
                problems.push(Problem::new(
                    Some(ID.as_str()),
                    Some("locks.default"),
                    format!(
                        "several lock stores ({}): name the default with default_store",
                        names_list()
                    ),
                ));
                None
            }
            None => None,
        };

        let mut by_name = BTreeMap::new();
        for (name, factory) in &self.factories {
            match self.build_store(name, factory).await {
                Ok(store) => {
                    by_name.insert(name.clone(), Lock::new(store));
                }
                Err(p) => problems.push(p),
            }
        }
        if !problems.is_empty() {
            return Err(StartupError::new(problems));
        }
        Ok(Locks { default, by_name })
    }

    async fn build_store(
        &self,
        #[cfg_attr(
            not(any(feature = "postgres", feature = "redis")),
            allow(unused_variables)
        )]
        name: &str,
        factory: &LockStoreFactory,
    ) -> Result<Arc<dyn LockStore>, Problem> {
        match factory {
            LockStoreFactory::Memory => Ok(Arc::new(MemoryLockStore::new())),
            LockStoreFactory::Custom(store) => Ok(Arc::clone(store)),
            #[cfg(feature = "postgres")]
            LockStoreFactory::Database { instance } => {
                let dbs = self.databases.ok_or_else(|| {
                    problem(name, "uses driver 'database', but Locks::builder was not given the databases (.databases(&dbs))")
                })?;
                let db = match instance.as_deref() {
                    Some(n) => dbs.get(n).ok_or_else(|| {
                        problem(
                            name,
                            format!("names database instance '{n}', which is not configured"),
                        )
                    })?,
                    None => dbs.default_db().ok_or_else(|| {
                        problem(
                            name,
                            "uses driver 'database', but no database instance is configured",
                        )
                    })?,
                };
                if dbs.default_db().is_none_or(|d| d.name() != db.name()) {
                    db.require_table(
                        "fw_lock",
                        &format!("the database lock driver (instance '{name}')"),
                    )
                    .await
                    .map_err(|e| {
                        problem(
                            name,
                            e.problems()
                                .first()
                                .map_or_else(String::new, |p| p.message().to_owned()),
                        )
                    })?;
                }
                Ok(Arc::new(PostgresLockStore::new(db.clone())))
            }
            #[cfg(feature = "redis")]
            LockStoreFactory::Redis { connection, prefix } => {
                if prefix.trim().is_empty() || prefix.len() > 100 {
                    return Err(problem(
                        name,
                        "Redis lock prefix must not be blank and must be at most 100 characters",
                    ));
                }
                let conns = self.redis.ok_or_else(|| {
                    problem(name, "uses driver 'redis', but Locks::builder was not given the Redis connections (.redis(&redis))")
                })?;
                let conn = match connection.as_deref() {
                    Some(n) => conns.get(n).ok_or_else(|| {
                        problem(
                            name,
                            format!("names Redis instance '{n}', which is not configured"),
                        )
                    })?,
                    None => conns.default_connection().ok_or_else(|| {
                        problem(
                            name,
                            "uses driver 'redis', but no Redis instance is configured",
                        )
                    })?,
                };
                let store = RedisLockStore::new(conn.clone(), prefix)
                    .await
                    .map_err(|e| problem(name, format!("driver 'redis' failed: {e}")))?;
                Ok(Arc::new(store))
            }
        }
    }
}
