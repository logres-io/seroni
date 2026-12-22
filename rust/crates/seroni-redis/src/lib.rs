//! Redis connections for the framework (database contract section 3): one standalone Redis or
//! Valkey server per named instance, a start-up ping, the health check `redis:<name>`.
//!
//! The instances are named in code (`RedisModule::with_instances`, `main` by default) and their
//! keys are ordinary settings, given in `.env` or the environment:
//!
//! ```text
//! REDIS_INSTANCES_MAIN_URL=redis://localhost:6379/0
//! REDIS_INSTANCES_MAIN_PASSWORD=       # a secret: .env.local or the environment; wins over the URL's
//! REDIS_INSTANCES_MAIN_TIMEOUT=2s
//! REDIS_INSTANCES_MAIN_POOL_MAX=16
//! ```

use std::collections::BTreeMap;
use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use redis::aio::{ConnectionManager, ConnectionManagerConfig};
use redis::{Client, IntoConnectionInfo, RedisError};
use seroni_core::config::{Config, Key, Optional, Present, Setting, SettingHandle};
use seroni_core::health::{CheckResult, Criticality};
use seroni_core::{Boot, Declarations, Module, ModuleId, Problem, Secret, StartupError};

const ID: ModuleId = ModuleId::of("redis");
/// The instance a module gets when it names none.
const DEFAULT_INSTANCE: &str = "main";

/// Declares the settings of the Redis instances, which the application names in code: with no names
/// given, one instance, `main`, which is the default; with several, the first is the default
/// (env-files contract section 7).
///
/// ```
/// use seroni_redis::RedisModule;
/// let one = RedisModule::default(); // `main`
/// let two = RedisModule::with_instances(["main", "sessions"]);
/// ```
///
/// Each instance's keys are ordinary settings: `redis.instances.<name>.url` (required),
/// `.password` (a secret), `.timeout` and `.pool.max`, given as `REDIS_INSTANCES_MAIN_URL` and so on.
#[derive(Debug, Clone)]
pub struct RedisModule {
    names: Vec<&'static str>,
}

impl Default for RedisModule {
    fn default() -> Self {
        Self {
            names: vec![DEFAULT_INSTANCE],
        }
    }
}

impl RedisModule {
    /// Instances with these names, the first being the default. No names is `main`.
    #[must_use]
    pub fn with_instances(names: impl IntoIterator<Item = &'static str>) -> Self {
        let names: Vec<&'static str> = names.into_iter().collect();
        if names.is_empty() {
            Self::default()
        } else {
            Self { names }
        }
    }
}

/// The settings of one declared instance.
#[derive(Debug, Clone, Copy)]
struct InstanceSettings {
    name: &'static str,
    url: SettingHandle<String, Present>,
    password: SettingHandle<Secret, Optional>,
    timeout: SettingHandle<Duration, Present>,
    pool_max: SettingHandle<i32, Present>,
}

/// What [`RedisModule`] declared: the instances, the first being the default.
#[derive(Debug, Clone)]
pub struct RedisDeclared {
    instances: Vec<InstanceSettings>,
}

impl RedisDeclared {
    /// The declared instance names, the default first.
    pub fn names(&self) -> impl Iterator<Item = &'static str> + '_ {
        self.instances.iter().map(|i| i.name)
    }
}

fn instance_key(name: &str, rest: &str) -> Option<Key> {
    Key::from_text(&format!("redis.instances.{name}.{rest}")).ok()
}

impl InstanceSettings {
    fn declare(d: &mut Declarations<'_>, name: &'static str) -> Option<Self> {
        let (Some(url), Some(password), Some(timeout), Some(pool_max)) = (
            instance_key(name, "url"),
            instance_key(name, "password"),
            instance_key(name, "timeout"),
            instance_key(name, "pool.max"),
        ) else {
            d.problem(
                Some(&format!("redis.instances.{name}")),
                "an instance name matches [a-z][a-z0-9_-]*",
            );
            return None;
        };
        Some(Self {
            name,
            url: d.setting(
                Setting::<String>::new(url, "Connection URL: redis:// or rediss://.").required(),
            ),
            password: d.setting(Setting::<Secret>::new(
                password,
                "Password; when set it replaces the URL's.",
            )),
            timeout: d.setting(
                Setting::<Duration>::new(
                    timeout,
                    "Connection and response timeout (more than 0, at most 5m).",
                )
                .default(Duration::from_secs(2))
                .with_range("0s<..=5m"),
            ),
            pool_max: d.setting(
                Setting::<i32>::new(pool_max, "Pool size (1 to 1000).")
                    .default(16)
                    .with_range("1..=1000"),
            ),
        })
    }

    fn read(self, config: &Config) -> Values {
        Values {
            name: self.name,
            url: config.get(self.url),
            password: config.find(self.password),
            timeout: config.get(self.timeout),
            pool_max: config.get(self.pool_max),
        }
    }
}

/// The values of one instance's settings.
struct Values {
    name: &'static str,
    url: String,
    password: Option<Secret>,
    timeout: Duration,
    pool_max: i32,
}

impl Module for RedisModule {
    type Declared = RedisDeclared;

    fn id(&self) -> ModuleId {
        ID
    }

    fn declare(self, d: &mut Declarations<'_>) -> RedisDeclared {
        let mut instances: Vec<InstanceSettings> = Vec::new();
        for name in self.names {
            if instances.iter().any(|i| i.name == name) {
                d.problem(
                    Some(&format!("redis.instances.{name}")),
                    "instance named twice",
                );
                continue;
            }
            if let Some(i) = InstanceSettings::declare(d, name) {
                instances.push(i);
            }
        }
        RedisDeclared { instances }
    }
}

/// One named connection: a `ConnectionManager` (reconnecting, multiplexed). Cloning shares it.
#[derive(Clone)]
pub struct RedisConnection {
    name: Arc<str>,
    manager: ConnectionManager,
}

impl fmt::Debug for RedisConnection {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RedisConnection")
            .field("name", &self.name)
            .finish_non_exhaustive()
    }
}

impl RedisConnection {
    /// A connection over an existing manager (tests, tools).
    #[must_use]
    pub fn from_manager(name: &str, manager: ConnectionManager) -> Self {
        Self {
            name: Arc::from(name),
            manager,
        }
    }

    /// The instance name.
    #[must_use]
    pub fn name(&self) -> &str {
        &self.name
    }

    /// The connection, for commands and scripts (clone it per use; clones share one connection).
    #[must_use]
    pub fn manager(&self) -> ConnectionManager {
        self.manager.clone()
    }

    /// Sends `PING`.
    ///
    /// # Errors
    ///
    /// When the server does not answer.
    pub async fn ping(&self) -> Result<(), RedisError> {
        let mut c = self.manager.clone();
        redis::cmd("PING")
            .query_async::<String>(&mut c)
            .await
            .map(|_| ())
    }
}

/// The configured Redis connections.
#[derive(Clone)]
pub struct RedisConnections {
    default: Option<String>,
    by_name: BTreeMap<String, RedisConnection>,
}

impl fmt::Debug for RedisConnections {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RedisConnections")
            .field("default", &self.default)
            .field("names", &self.by_name.keys())
            .finish()
    }
}

impl RedisConnections {
    /// Opens every configured instance and pings it (start-up fails naming the instance when it
    /// does not answer) and adds the health check `redis:<name>`.
    ///
    /// # Errors
    ///
    /// The instances that could not be opened.
    pub async fn connect(boot: &mut Boot, declared: &RedisDeclared) -> Result<Self, StartupError> {
        let configured: Vec<Values> = declared
            .instances
            .iter()
            .map(|i| i.read(boot.config()))
            .collect();
        let mut problems = Vec::new();
        let mut by_name = BTreeMap::new();
        for instance in &configured {
            match open(instance).await {
                Ok(c) => {
                    let check = c.clone();
                    boot.health().add(
                        format!("redis:{}", c.name),
                        Criticality::Critical,
                        move || {
                            let c = check.clone();
                            async move {
                                match c.ping().await {
                                    Ok(()) => CheckResult::Up,
                                    Err(e) => CheckResult::Down(e.to_string()),
                                }
                            }
                        },
                    )?;
                    by_name.insert(instance.name.to_owned(), c);
                }
                Err(ps) => problems.extend(ps),
            }
        }
        if !problems.is_empty() {
            return Err(StartupError::new(problems));
        }
        Ok(Self {
            default: configured.first().map(|i| i.name.to_owned()),
            by_name,
        })
    }

    /// Connections over existing managers (tests, tools).
    #[must_use]
    pub fn of(default: RedisConnection) -> Self {
        let name = default.name().to_owned();
        Self {
            default: Some(name.clone()),
            by_name: BTreeMap::from([(name, default)]),
        }
    }

    /// The named connection.
    #[must_use]
    pub fn get(&self, name: &str) -> Option<&RedisConnection> {
        self.by_name.get(name)
    }

    /// The default connection, if any is configured.
    #[must_use]
    pub fn default_connection(&self) -> Option<&RedisConnection> {
        self.default.as_deref().and_then(|n| self.by_name.get(n))
    }

    /// The instance names.
    pub fn names(&self) -> impl Iterator<Item = &str> {
        self.by_name.keys().map(String::as_str)
    }
}

fn problem(name: &str, message: impl Into<String>) -> Problem {
    Problem::new(
        Some(ID.as_str()),
        Some(&format!("redis.instances.{name}")),
        message,
    )
}

fn key_problem(name: &str, key: &str, message: impl Into<String>) -> Problem {
    Problem::new(
        Some(ID.as_str()),
        Some(&format!("redis.instances.{name}.{key}")),
        message,
    )
}

async fn open(instance: &Values) -> Result<RedisConnection, Vec<Problem>> {
    let name = instance.name;
    let mut problems = Vec::new();

    let timeout = instance.timeout;
    if timeout.is_zero() || timeout > Duration::from_secs(300) {
        problems.push(key_problem(
            name,
            "timeout",
            "must be greater than 0 and at most 5m",
        ));
    }
    let pool_max = instance.pool_max;
    if !(1..=1000).contains(&pool_max) {
        problems.push(key_problem(name, "pool.max", "must be 1 to 1000"));
    }

    let url = instance.url.as_str();
    if !(url.starts_with("redis://") || url.starts_with("rediss://")) {
        problems.push(key_problem(
            name,
            "url",
            "must start with redis:// or rediss://",
        ));
    }
    if !problems.is_empty() {
        return Err(problems);
    }

    let mut info = url
        .into_connection_info()
        .map_err(|e| vec![problem(name, format!("url is not a redis:// URL: {e}"))])?;
    if let Some(password) = instance.password.as_ref().filter(|p| !p.is_empty()) {
        info.redis.password = Some(password.reveal().to_owned());
    }
    let client =
        Client::open(info).map_err(|e| vec![problem(name, format!("url is not usable: {e}"))])?;
    let config = ConnectionManagerConfig::new()
        .set_connection_timeout(timeout)
        .set_response_timeout(timeout)
        .set_number_of_retries(1);
    let manager = ConnectionManager::new_with_config(client, config)
        .await
        .map_err(|e| {
            vec![problem(
                name,
                format!("cannot connect to Redis instance '{name}': {e}"),
            )]
        })?;
    let connection = RedisConnection {
        name: Arc::from(name),
        manager,
    };
    connection.ping().await.map_err(|e| {
        vec![problem(
            name,
            format!("cannot connect to Redis instance '{name}': {e}"),
        )]
    })?;
    Ok(connection)
}
