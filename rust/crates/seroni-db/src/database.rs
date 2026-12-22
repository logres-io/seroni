//! Database instances, `Db` and `Tx`.

use std::collections::BTreeMap;
use std::fmt;
use std::ops::{Deref, DerefMut};
use std::panic::AssertUnwindSafe;
use std::sync::{Arc, Mutex as StdMutex, PoisonError};
use std::time::Duration;

use futures::FutureExt as _;
use seroni_core::config::{Config, Key, Optional, Present, Setting, SettingHandle};
use seroni_core::health::{CheckResult, Criticality};
use seroni_core::{Boot, BoxFuture, Declarations, Module, ModuleId, Problem, Secret, StartupError};
use sqlx::pool::PoolConnection;
use sqlx::postgres::PgPoolOptions;
use sqlx::{Connection as _, Executor, PgConnection, PgPool, Postgres, Transaction};
use tokio::sync::{Mutex, MutexGuard};

use crate::migrations;
use crate::url::parse_url;

/// A database failure, as the driver reports it.
pub type DbError = sqlx::Error;

const ID: ModuleId = ModuleId::of("database");
/// The instance a module gets when it names none.
const DEFAULT_INSTANCE: &str = "main";

/// Declares the settings of the database instances, which the application names in code: with no
/// names given, one instance, `main`, which is the default; with several, the first is the
/// default (env-files contract section 7).
///
/// ```
/// use seroni_db::DatabaseModule;
/// let one = DatabaseModule::default(); // `main`
/// let two = DatabaseModule::with_instances(["main", "reporting"]);
/// ```
///
/// Each instance's keys are ordinary settings: `database.instances.<name>.url` (required),
/// `.username`, `.password` (a secret), `.pool.max`, `.pool.min-idle`, `.pool.connect-timeout`,
/// `.pool.login-timeout` and `.migrate`, given as `DATABASE_INSTANCES_MAIN_URL` and so on.
#[derive(Debug, Clone)]
pub struct DatabaseModule {
    names: Vec<&'static str>,
}

impl Default for DatabaseModule {
    fn default() -> Self {
        Self {
            names: vec![DEFAULT_INSTANCE],
        }
    }
}

impl DatabaseModule {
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
    username: SettingHandle<String, Optional>,
    password: SettingHandle<Secret, Optional>,
    pool_max: SettingHandle<i32, Present>,
    pool_min_idle: SettingHandle<i32, Present>,
    connect_timeout: SettingHandle<Duration, Present>,
    login_timeout: SettingHandle<Duration, Present>,
    migrate: SettingHandle<bool, Present>,
}

/// What [`DatabaseModule`] declared: the instances, the first being the default.
#[derive(Debug, Clone)]
pub struct DatabaseDeclared {
    instances: Vec<InstanceSettings>,
}

impl DatabaseDeclared {
    /// The declared instance names, the default first.
    pub fn names(&self) -> impl Iterator<Item = &'static str> + '_ {
        self.instances.iter().map(|i| i.name)
    }
}

fn instance_key(name: &str, rest: &str) -> Option<Key> {
    Key::from_text(&format!("database.instances.{name}.{rest}")).ok()
}

impl InstanceSettings {
    fn declare(d: &mut Declarations<'_>, name: &'static str) -> Option<Self> {
        let key = |rest: &str| instance_key(name, rest);
        let (
            Some(url),
            Some(username),
            Some(password),
            Some(pool_max),
            Some(min_idle),
            Some(connect),
            Some(login),
            Some(migrate),
        ) = (
            key("url"),
            key("username"),
            key("password"),
            key("pool.max"),
            key("pool.min-idle"),
            key("pool.connect-timeout"),
            key("pool.login-timeout"),
            key("migrate"),
        )
        else {
            d.problem(
                Some(&format!("database.instances.{name}")),
                "an instance name matches [a-z][a-z0-9_-]*",
            );
            return None;
        };
        Some(Self {
            name,
            url: d.setting(
                Setting::<String>::new(
                    url,
                    "Connection URL: postgres://, postgresql:// or jdbc:postgresql://.",
                )
                .required(),
            ),
            username: d.setting(Setting::<String>::new(
                username,
                "User name; when set it replaces the URL's.",
            )),
            password: d.setting(Setting::<Secret>::new(
                password,
                "Password; when set it replaces the URL's.",
            )),
            pool_max: d.setting(
                Setting::<i32>::new(pool_max, "Most connections in the pool (1 to 1000).")
                    .default(10)
                    .with_range("1..=1000"),
            ),
            pool_min_idle: d.setting(
                Setting::<i32>::new(
                    min_idle,
                    "Connections kept open when idle (0 to pool.max).",
                )
                .default(1)
                .with_range("0..=pool.max"),
            ),
            connect_timeout: d.setting(
                Setting::<Duration>::new(
                    connect,
                    "Time to wait for a connection from the pool (250ms to 5m).",
                )
                .default(Duration::from_secs(5))
                .with_range("250ms..=5m"),
            ),
            login_timeout: d.setting(
                Setting::<Duration>::new(
                    login,
                    "Time one connection attempt may take (1s to 5m, whole seconds).",
                )
                .default(Duration::from_secs(10))
                .with_range("1s..=5m"),
            ),
            migrate: d.setting(
                Setting::<bool>::new(
                    migrate,
                    "Whether migrations may run on this instance; only the default instance's value is used.",
                )
                .default(true),
            ),
        })
    }

    fn read(self, config: &Config) -> Values {
        Values {
            name: self.name,
            url: config.get(self.url),
            username: config.find(self.username),
            password: config.find(self.password),
            pool_max: config.get(self.pool_max),
            pool_min_idle: config.get(self.pool_min_idle),
            connect_timeout: config.get(self.connect_timeout),
            login_timeout: config.get(self.login_timeout),
            migrate: config.get(self.migrate),
        }
    }
}

/// The values of one instance's settings.
struct Values {
    name: &'static str,
    url: String,
    username: Option<String>,
    password: Option<Secret>,
    pool_max: i32,
    pool_min_idle: i32,
    connect_timeout: Duration,
    login_timeout: Duration,
    migrate: bool,
}

impl Module for DatabaseModule {
    type Declared = DatabaseDeclared;

    fn id(&self) -> ModuleId {
        ID
    }

    fn declare(self, d: &mut Declarations<'_>) -> DatabaseDeclared {
        let mut instances: Vec<InstanceSettings> = Vec::new();
        for name in self.names {
            if instances.iter().any(|i| i.name == name) {
                d.problem(
                    Some(&format!("database.instances.{name}")),
                    "instance named twice",
                );
                continue;
            }
            if let Some(i) = InstanceSettings::declare(d, name) {
                instances.push(i);
            }
        }
        DatabaseDeclared { instances }
    }
}

/// One named database instance: a pool. Cloning shares the pool.
#[derive(Clone)]
pub struct Db {
    name: Arc<str>,
    pool: PgPool,
    migrate: bool,
}

impl fmt::Debug for Db {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Db")
            .field("name", &self.name)
            .field("migrate", &self.migrate)
            .finish_non_exhaustive()
    }
}

impl Db {
    /// An instance over an existing pool (tests, tools).
    #[must_use]
    pub fn from_pool(name: &str, pool: PgPool, migrate: bool) -> Self {
        Self {
            name: Arc::from(name),
            pool,
            migrate,
        }
    }

    /// The instance name.
    #[must_use]
    pub fn name(&self) -> &str {
        &self.name
    }

    /// The pool, for reads outside use cases (screens, lists, the lock driver).
    #[must_use]
    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    /// A [`Reader`] over the pool: what a read outside a use case hands to a repository, as in
    /// `repository.find(&db.reader(), &client, &id)`. A use case is handed its reader by the
    /// runner, and in a run joined to a caller's transaction that one reads in the transaction.
    #[must_use]
    pub fn reader(&self) -> Reader<'_> {
        Reader {
            inner: ReaderInner::Pool(&self.pool),
        }
    }

    /// Whether migrations may run on this instance (when it is the default one).
    #[must_use]
    pub fn migrates(&self) -> bool {
        self.migrate
    }

    /// Checks that the database answers.
    ///
    /// # Errors
    ///
    /// When it does not.
    pub async fn ping(&self) -> Result<(), DbError> {
        self.pool.execute("SELECT 1").await.map(|_| ())
    }

    /// Whether a table (or another relation) exists.
    ///
    /// # Errors
    ///
    /// On a database error.
    pub async fn table_exists(&self, qualified_name: &str) -> Result<bool, DbError> {
        sqlx::query_scalar::<_, bool>("SELECT to_regclass($1) IS NOT NULL")
            .bind(qualified_name)
            .fetch_one(&self.pool)
            .await
    }

    /// Fails start-up unless a table exists: for a module whose code needs a table on an instance
    /// that is not the default one, where migrations do not run (database contract section 2).
    ///
    /// # Errors
    ///
    /// When the table is missing, or the check fails.
    pub async fn require_table(
        &self,
        qualified_name: &str,
        needer: &str,
    ) -> Result<(), StartupError> {
        match self.table_exists(qualified_name).await {
            Ok(true) => Ok(()),
            Ok(false) => Err(StartupError::of(
                None,
                Some(&format!("database:{}", self.name)),
                format!(
                    "{needer} needs table '{qualified_name}' in database instance '{}', but it does not exist; migrations do \
                     not run on this instance, so create the table yourself or use the default database instance",
                    self.name
                ),
            )),
            Err(e) => Err(StartupError::of(
                None,
                Some(&format!("database:{}", self.name)),
                format!(
                    "cannot check for table '{qualified_name}' in database instance '{}': {e}",
                    self.name
                ),
            )),
        }
    }

    /// Begins a `READ COMMITTED` transaction.
    ///
    /// Framework-internal: only the use-case runner (and the receivers' `once`) begin
    /// transactions; application code writes through use-case plans.
    ///
    /// # Errors
    ///
    /// When the transaction cannot begin.
    #[doc(hidden)]
    pub async fn begin_read_committed(&self) -> Result<Tx, DbError> {
        let inner = self
            .pool
            .begin_with("BEGIN ISOLATION LEVEL READ COMMITTED")
            .await?;
        Ok(Tx {
            inner,
            after_commit: StdMutex::new(Vec::new()),
        })
    }
}

impl<'a> From<&'a Db> for Reader<'a> {
    fn from(db: &'a Db) -> Self {
        db.reader()
    }
}

/// What a use case, and a repository's `find`, reads through.
///
/// In a run of its own it is the instance's pool. In a run joined to a caller's transaction
/// (write-path contract section 4a) it is **that transaction's connection**, so a read sees what
/// the caller wrote earlier in the transaction and the run takes no second connection from the
/// pool. A repository does not know which: it asks [`Reader::conn`] for a connection and runs
/// one statement on it.
///
/// A reader cannot commit or roll back: it hands out a connection to read on and nothing that
/// ends the transaction. Writes go through a plan, never through a reader.
///
/// A read outside a use case is `repository.find(&db.reader(), ...)`; `&Db` converts with
/// `Reader::from(&db)`.
pub struct Reader<'a> {
    inner: ReaderInner<'a>,
}

enum ReaderInner<'a> {
    Pool(&'a PgPool),
    Joined(&'a Mutex<dyn ConnAccess + 'a>),
}

impl fmt::Debug for Reader<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let kind = match self.inner {
            ReaderInner::Pool(_) => "pool",
            ReaderInner::Joined(_) => "joined",
        };
        f.debug_struct("Reader").field("on", &kind).finish()
    }
}

impl Reader<'_> {
    /// The connection to run **one statement** on: a connection from the pool in a run of its
    /// own, the caller's transaction connection in a joined run.
    ///
    /// ```ignore
    /// sqlx::query_as("SELECT ... WHERE id = $1 AND client_id = $2")
    ///     .bind(id)
    ///     .bind(client.as_str())
    ///     .fetch_optional(&mut *db.conn().await?)
    ///     .await?
    /// ```
    ///
    /// In a joined run there is one connection and the reader serialises its users, so
    /// reads started together (`join!`) run one after the other. **The guard is for one
    /// statement**: drop it (end the statement's expression) before you call `conn()` again.
    /// Holding it while you await another `conn()` waits forever in a joined run, because the
    /// second call waits for the first guard, and in a run of its own it holds a pooled
    /// connection longer than the read needs. A streaming read must collect its rows first.
    ///
    /// # Errors
    ///
    /// In a run of its own, when no pooled connection can be had (a closed pool, or the pool's
    /// acquire time-out). A joined run never fails here.
    pub async fn conn(&self) -> Result<ReadConn<'_>, DbError> {
        match &self.inner {
            ReaderInner::Pool(pool) => Ok(ReadConn {
                inner: ReadConnInner::Pool(pool.acquire().await?),
            }),
            ReaderInner::Joined(shared) => Ok(ReadConn {
                inner: ReadConnInner::Joined(Box::new(Held(shared.lock().await))),
            }),
        }
    }
}

/// The connection of one read: see [`Reader::conn`]. It dereferences to the sqlx connection, so
/// `&mut *conn` is the executor of a query. It is not a way to end a transaction.
pub struct ReadConn<'a> {
    inner: ReadConnInner<'a>,
}

enum ReadConnInner<'a> {
    Pool(PoolConnection<Postgres>),
    Joined(Box<dyn ConnAccess + 'a>),
}

impl fmt::Debug for ReadConn<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ReadConn")
    }
}

impl Deref for ReadConn<'_> {
    type Target = PgConnection;

    fn deref(&self) -> &PgConnection {
        match &self.inner {
            ReadConnInner::Pool(c) => c,
            ReadConnInner::Joined(g) => g.connection_ref(),
        }
    }
}

impl DerefMut for ReadConn<'_> {
    fn deref_mut(&mut self) -> &mut PgConnection {
        match &mut self.inner {
            ReadConnInner::Pool(c) => c,
            ReadConnInner::Joined(g) => g.connection(),
        }
    }
}

/// The caller's connection as the readers of a joined run see it.
trait ConnAccess: Send {
    fn connection(&mut self) -> &mut PgConnection;
    fn connection_ref(&self) -> &PgConnection;
}

/// The lock held for one read. Boxed into the [`ReadConn`], so that the reader's own lifetime
/// (invariant inside the lock) does not leak into the connection's.
struct Held<'s, 'r>(MutexGuard<'s, dyn ConnAccess + 'r>);

impl ConnAccess for Held<'_, '_> {
    fn connection(&mut self) -> &mut PgConnection {
        self.0.connection()
    }

    fn connection_ref(&self) -> &PgConnection {
        self.0.connection_ref()
    }
}

impl ConnAccess for &mut Tx {
    fn connection(&mut self) -> &mut PgConnection {
        self.conn()
    }

    fn connection_ref(&self) -> &PgConnection {
        &self.inner
    }
}

/// The caller's transaction while a joined run uses it: one lock around the `&mut Tx`, so the
/// readers handed to the use case and the runner's own writes take turns on the one connection.
/// Framework-internal: only the use-case runner makes one.
#[doc(hidden)]
pub struct JoinedTx<'t> {
    shared: Mutex<&'t mut Tx>,
}

impl fmt::Debug for JoinedTx<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("JoinedTx")
    }
}

impl<'t> JoinedTx<'t> {
    /// Shares `tx` for the length of one attempt.
    #[must_use]
    pub fn new(tx: &'t mut Tx) -> Self {
        Self {
            shared: Mutex::new(tx),
        }
    }

    /// A reader on the caller's connection. It borrows the lock, not the transaction, so the
    /// runner can still [`lock`](Self::lock) for its writes while a plan built from this reader
    /// is alive.
    #[must_use]
    pub fn reader(&self) -> Reader<'_> {
        Reader {
            inner: ReaderInner::Joined(&self.shared),
        }
    }

    /// The transaction, for the runner's writes and savepoint statements. Waits for a read that
    /// is running.
    pub async fn lock(&self) -> JoinedGuard<'_, 't> {
        JoinedGuard(self.shared.lock().await)
    }
}

/// The caller's transaction, locked by the runner: see [`JoinedTx::lock`].
#[doc(hidden)]
pub struct JoinedGuard<'g, 't>(MutexGuard<'g, &'t mut Tx>);

impl Deref for JoinedGuard<'_, '_> {
    type Target = Tx;

    fn deref(&self) -> &Tx {
        &self.0
    }
}

impl DerefMut for JoinedGuard<'_, '_> {
    fn deref_mut(&mut self) -> &mut Tx {
        &mut self.0
    }
}

/// What was queued to run after a commit: starts the work and returns the future to await.
type AfterCommitWork = Box<dyn FnOnce() -> BoxFuture<'static, ()> + Send>;

/// A transaction of the use-case runner. Rolled back when dropped without a commit (also when the
/// future holding it is cancelled).
///
/// It owns a queue of **after-commit work** (write-path contract section 4a, item 7): a use
/// case run joined to the transaction hands its after-commit functions to it, and
/// [`Tx::commit`] runs them, in order, once the database commit has succeeded. A rollback, a
/// failed commit and dropping the `Tx` discard them. Every `Tx` is made by the framework, so none
/// is a transaction whose commit the queue cannot see.
pub struct Tx {
    inner: Transaction<'static, Postgres>,
    /// In a mutex only so that `Tx` stays `Sync`; nothing contends for it (every access holds
    /// the `Tx` by value or by `&mut`).
    after_commit: StdMutex<Vec<(&'static str, AfterCommitWork)>>,
}

impl fmt::Debug for Tx {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Tx")
    }
}

impl Tx {
    /// The connection, for repository writes: `query.execute(tx.conn())`.
    pub fn conn(&mut self) -> &mut PgConnection {
        &mut self.inner
    }

    /// Commits, then runs the queued after-commit work in the order it was queued, each
    /// awaited before the next, on the task that called `commit`. A panic in one is caught and
    /// logged at ERROR; the commit stands and the rest still run. A commit that fails runs
    /// none. Framework-internal, as [`Db::begin_read_committed`].
    ///
    /// # Errors
    ///
    /// When the commit fails, and when an earlier statement failed and its error was ignored:
    /// PostgreSQL has then aborted the transaction (SQLSTATE `25P02`) and nothing of it is kept.
    #[doc(hidden)]
    pub async fn commit(self) -> Result<(), DbError> {
        let Self {
            mut inner,
            after_commit,
        } = self;
        // PostgreSQL answers COMMIT in an aborted transaction with a rollback and no error, and
        // the driver does not pass that answer on. Any statement is refused there, so one that
        // does nothing tells.
        inner.execute("SELECT 1").await?;
        inner.commit().await?;
        let queued = after_commit
            .into_inner()
            .unwrap_or_else(PoisonError::into_inner);
        for (label, work) in queued {
            let ran = AssertUnwindSafe(async move { work().await })
                .catch_unwind()
                .await;
            if ran.is_err() {
                tracing::error!(
                    use_case = label,
                    "an after-commit function panicked; the run stays committed"
                );
            }
        }
        Ok(())
    }

    /// Rolls back and drops the queued after-commit work. Framework-internal.
    ///
    /// # Errors
    ///
    /// When the rollback fails.
    #[doc(hidden)]
    pub async fn rollback(self) -> Result<(), DbError> {
        self.inner.rollback().await
    }

    /// Queues `work` to run after this transaction commits (see [`Tx::commit`]); `label` names
    /// the use case for the log line of a panic. Used by the framework across its crates: the
    /// use-case runner, and the modules that run their own use cases. Application code writes an
    /// after-commit function with `ModuleStep::after_commit`, not with this.
    #[doc(hidden)]
    pub fn queue_after_commit(
        &mut self,
        label: &'static str,
        work: impl FnOnce() -> BoxFuture<'static, ()> + Send + 'static,
    ) {
        self.after_commit
            .get_mut()
            .unwrap_or_else(PoisonError::into_inner)
            .push((label, Box::new(work)));
    }

    /// Creates a savepoint within this transaction. Framework-internal (for joined use cases).
    ///
    /// # Errors
    ///
    /// When the SQL statement fails.
    #[doc(hidden)]
    pub async fn savepoint(&mut self, name: &str) -> Result<(), DbError> {
        self.inner
            .execute(format!("SAVEPOINT {name}").as_str())
            .await
            .map(|_| ())
    }

    /// Releases a savepoint. Framework-internal.
    ///
    /// # Errors
    ///
    /// When the SQL statement fails.
    #[doc(hidden)]
    pub async fn release_savepoint(&mut self, name: &str) -> Result<(), DbError> {
        self.inner
            .execute(format!("RELEASE SAVEPOINT {name}").as_str())
            .await
            .map(|_| ())
    }

    /// Rolls back to a savepoint. Framework-internal.
    ///
    /// # Errors
    ///
    /// When the SQL statement fails.
    #[doc(hidden)]
    pub async fn rollback_to_savepoint(&mut self, name: &str) -> Result<(), DbError> {
        self.inner
            .execute(format!("ROLLBACK TO SAVEPOINT {name}").as_str())
            .await
            .map(|_| ())
    }
}

/// The configured database instances.
#[derive(Clone)]
pub struct Databases {
    default: Option<String>,
    by_name: BTreeMap<String, Db>,
}

impl fmt::Debug for Databases {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Databases")
            .field("default", &self.default)
            .field("names", &self.by_name.keys())
            .finish()
    }
}

fn problem(name: &str, message: impl Into<String>) -> Problem {
    Problem::new(
        Some(ID.as_str()),
        Some(&format!("database.instances.{name}")),
        message,
    )
}

impl Databases {
    /// Opens every configured instance: builds its pool, pings it (start-up fails naming the
    /// instance when it does not answer), adds the health check `database:<name>` and closes the
    /// pool at shutdown. Every instance is tried; the problems are reported together.
    ///
    /// # Errors
    ///
    /// The instances that could not be opened.
    pub async fn connect(
        boot: &mut Boot,
        declared: &DatabaseDeclared,
    ) -> Result<Self, StartupError> {
        let configured: Vec<Values> = declared
            .instances
            .iter()
            .map(|i| i.read(boot.config()))
            .collect();
        let mut problems = Vec::new();
        let mut by_name = BTreeMap::new();
        for instance in &configured {
            match open(instance).await {
                Ok(db) => {
                    let pool = db.pool.clone();
                    boot.on_shutdown(format!("database:{}", db.name), move || async move {
                        pool.close().await
                    });
                    let check = db.clone();
                    boot.health().add(
                        format!("database:{}", db.name),
                        Criticality::Critical,
                        move || {
                            let db = check.clone();
                            async move {
                                match db.ping().await {
                                    Ok(()) => CheckResult::Up,
                                    Err(e) => CheckResult::Down(e.to_string()),
                                }
                            }
                        },
                    )?;
                    by_name.insert(instance.name.to_owned(), db);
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

    /// Instances over existing pools (tests, tools).
    #[must_use]
    pub fn of(default: Db) -> Self {
        let name = default.name().to_owned();
        Self {
            default: Some(name.clone()),
            by_name: BTreeMap::from([(name, default)]),
        }
    }

    /// The named instance.
    #[must_use]
    pub fn get(&self, name: &str) -> Option<&Db> {
        self.by_name.get(name)
    }

    /// The default instance, if any instance is configured.
    #[must_use]
    pub fn default_db(&self) -> Option<&Db> {
        self.default.as_deref().and_then(|n| self.by_name.get(n))
    }

    /// The default instance, or a start-up problem naming `needer` when none is configured.
    ///
    /// # Errors
    ///
    /// When no database instance is configured.
    pub fn require_default(&self, needer: &str) -> Result<&Db, StartupError> {
        self.default_db().ok_or_else(|| {
            StartupError::of(
                Some(ID.as_str()),
                Some("database"),
                format!("{needer} needs a database, but no instance is configured"),
            )
        })
    }

    /// The instance names.
    pub fn names(&self) -> impl Iterator<Item = &str> {
        self.by_name.keys().map(String::as_str)
    }

    /// Applies every module's migration set (in declaration order) to the default instance, when
    /// one is configured and its `migrate` is true (database contract section 2).
    ///
    /// # Errors
    ///
    /// Every problem the runner found: changed or missing files, versions below the applied ones,
    /// duplicate versions, a failing file (rolled back).
    pub async fn migrate(&self, boot: &Boot) -> Result<(), StartupError> {
        let sets = boot.migration_sets();
        let Some(db) = self.default_db() else {
            return Ok(());
        };
        if sets.is_empty() || !db.migrates() {
            return Ok(());
        }
        migrations::apply(db.name(), db.pool(), sets).await
    }
}

fn key_problem(name: &str, key: &str, message: impl Into<String>) -> Problem {
    Problem::new(
        Some(ID.as_str()),
        Some(&format!("database.instances.{name}.{key}")),
        message,
    )
}

async fn open(instance: &Values) -> Result<Db, Vec<Problem>> {
    let name = instance.name;
    let mut problems = Vec::new();

    let max_i32 = instance.pool_max;
    if !(1..=1000).contains(&max_i32) {
        problems.push(key_problem(name, "pool.max", "must be 1 to 1000"));
    }
    let min_i32 = instance.pool_min_idle;
    if min_i32 < 0 || (max_i32 >= 1 && min_i32 > max_i32) {
        problems.push(key_problem(
            name,
            "pool.min-idle",
            format!("must be 0 to pool.max ({max_i32})"),
        ));
    }
    let timeout = instance.connect_timeout;
    if timeout < Duration::from_millis(250) || timeout > Duration::from_secs(300) {
        problems.push(key_problem(
            name,
            "pool.connect-timeout",
            "must be 250ms to 5m",
        ));
    }
    let login_timeout = instance.login_timeout;
    if login_timeout < Duration::from_secs(1)
        || login_timeout > Duration::from_secs(300)
        || login_timeout.subsec_nanos() != 0
    {
        problems.push(key_problem(
            name,
            "pool.login-timeout",
            "must be 1s to 5m in whole seconds",
        ));
    }

    let options = match parse_url(&instance.url) {
        Ok(mut opts) => {
            if let Some(user) = instance.username.as_deref().filter(|u| !u.is_empty()) {
                opts = opts.username(user);
            }
            if let Some(password) = instance.password.as_ref().filter(|p| !p.is_empty()) {
                opts = opts.password(password.reveal());
            }
            Some(opts)
        }
        Err(e) => {
            problems.push(problem(name, e));
            None
        }
    };

    if !problems.is_empty() {
        return Err(problems);
    }
    let Some(options) = options else {
        return Err(problems);
    };

    let max = u32::try_from(max_i32).unwrap_or(10);
    let min = u32::try_from(min_i32).unwrap_or(1);
    let pool = PgPoolOptions::new()
        .max_connections(max)
        .min_connections(min)
        .acquire_timeout(timeout)
        .test_before_acquire(false)
        .before_acquire(|conn, meta| {
            Box::pin(async move {
                if meta.idle_for > Duration::from_millis(500) {
                    Ok(conn.ping().await.is_ok())
                } else {
                    Ok(true)
                }
            })
        })
        .connect_lazy_with(options);
    let db = Db {
        name: Arc::from(name),
        pool,
        migrate: instance.migrate,
    };
    if let Err(e) = db.ping().await {
        db.pool.close().await;
        return Err(vec![problem(
            name,
            format!("cannot connect to database instance '{name}': {e}"),
        )]);
    }
    Ok(db)
}
