//! Module declaration, settings, start-up validation, and runtime wiring for document links
//! (`docs/contracts/document-links.md` §§8, 9, 12).

use std::collections::HashMap;
use std::error::Error;
use std::fmt;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use regex::Regex;
use seroni_core::config::{Optional, Present, SettingHandle, SettingState};
use seroni_core::metrics::Counter;
use seroni_core::{
    Boot, BoxFuture, ClientId, Clock, Declarations, IdPrefix, Ids, MigrationFile, MigrationSet,
    Module, ModuleId, Problem, StartupError,
};
use seroni_db::Db;
use seroni_http::Middleware;
use seroni_objectstore::{ObjectStoreError, ObjectStores, ReadUrlOptions, read_url};
use seroni_partitions::{Interval, ManagedTable, PartitionKey, PartitionManager};
use url::Url;

/// The module id; claims the configuration component `"document-links"` and contributes the
/// migration set that creates `fw_document_links`.
pub const MODULE_ID: ModuleId = ModuleId::of("document-links");

/// The PostgreSQL table of document links.
pub const TABLE_NAME: &str = "fw_document_links";

/// String prefix of a link id (`dl_<TSID>`). The table is partitioned on it.
pub const ID_PREFIX_STR: &str = "dl";

/// Typed TSID prefix of a link id (`dl`).
pub const ID_PREFIX: IdPrefix = IdPrefix::of(ID_PREFIX_STR);

/// How long the signed URL returned by a redirect works: 1 minute, made per request, never cached
/// or reused.
pub const REDIRECT_EXPIRY: Duration = Duration::from_secs(60);

/// Default link expiry when [`crate::LinkOptions::expires`] is not set: 30 days.
pub const DEFAULT_EXPIRY: Duration = Duration::from_secs(30 * 24 * 3600);

/// Shortest allowed link expiry: 1 hour.
pub const MIN_EXPIRY: Duration = Duration::from_secs(3600);

/// Longest allowed link expiry: 90 days.
pub const MAX_EXPIRY: Duration = Duration::from_secs(90 * 24 * 3600);

/// Highest allowed use limit for [`crate::LinkOptions::max_uses`]: 1,000.
pub const MAX_USES_LIMIT: i32 = 1_000;

/// Partition retention for `fw_document_links`: 105 days (`MAX_EXPIRY` + 15 days).
///
/// The retention is fixed by the module; shorter retention would drop live links.
pub const RETENTION: Duration = Duration::from_secs(105 * 24 * 3600);

/// Default route base path (`document-links.path`).
pub const DEFAULT_PATH: &str = "/document-links";

/// Declared configuration settings for the `document-links` module (contract §12).
pub mod settings {
    use seroni_core::config::{Key, Optional, Present, Setting};

    use super::DEFAULT_PATH;

    /// Where readers reach the application: an absolute `https` URL (`http` only when `APP_ENV` is
    /// `local` or `test`), without user info, query, or fragment. Defaults to `auth.public-base-url`
    /// when declared.
    pub const PUBLIC_BASE_URL: Setting<String, Optional> = Setting::new(
        Key::of("document-links.public-base-url"),
        "Where readers reach the application: an absolute https URL without query or fragment (http only when APP_ENV is local or test). Defaults to auth.public-base-url.",
    );

    /// Base path of the document-link route: literal segments, starting with `/` and not ending
    /// with one (default `/document-links`).
    pub const PATH: Setting<String, Present> = Setting::new(
        Key::of("document-links.path"),
        "The base path of the document-link route: literal segments, starting with / and not ending with one.",
    )
    .default(DEFAULT_PATH);
}

/// Returns the module's migration set creating the range-partitioned `fw_document_links` table.
#[must_use]
pub fn migration_set() -> MigrationSet {
    MigrationSet::new(
        MODULE_ID,
        [MigrationFile::embedded(
            "V0001__create_document_links.sql",
            include_bytes!("../migrations/V0001__create_document_links.sql"),
        )],
    )
}

/// Returns the partition declaration of `fw_document_links` for [`PartitionManager`]: partitioned on
/// the `dl_<TSID>` id by week, 4 weeks created ahead, dropped after [`RETENTION`] (105 days).
///
/// Register this table with [`PartitionManager::new`]; building [`Links`] refuses to start unless
/// `fw_document_links` is registered.
#[must_use]
pub fn table() -> ManagedTable {
    ManagedTable::new(
        TABLE_NAME,
        Interval::Week,
        PartitionKey::by_id(ID_PREFIX_STR),
    )
    .lookahead(4)
    .retention(RETENTION)
}

/// Function mapping a [`ClientId`] to the object-store key prefix under which that client's
/// documents must lie. The returned prefix must end with `/` and must not be `"/"` alone.
pub type ClientPrefixFn = Arc<dyn Fn(&ClientId) -> String + Send + Sync>;

/// Function rendering a custom HTML refusal page for the request's language tag (lower-case,
/// `""` when absent). Returning an empty `Vec` falls back to [`crate::default_refusal_page`].
pub type RefusalPageFn = Arc<dyn Fn(&str) -> Vec<u8> + Send + Sync>;

/// Default client object-store key prefix (`clients/{client}/`), matching client-lifecycle exports
/// and purge prefixes.
#[must_use]
pub fn default_client_prefix(client: &ClientId) -> String {
    format!("clients/{client}/")
}

/// Gate asked by the document-link route whether a link's client is currently `ACTIVE`
/// (contract §9).
///
/// Defined as a small trait here so `seroni-doclinks` does not depend on `seroni-client-lifecycle`.
pub trait ClientGate: Send + Sync {
    /// Returns the subset of `clients` whose lifecycle state is `ACTIVE`.
    fn only_active<'a>(
        &'a self,
        clients: &'a [ClientId],
    ) -> BoxFuture<'a, Result<Vec<ClientId>, Box<dyn Error + Send + Sync>>>;
}

struct FnClientGate<F>(F);

impl<F> ClientGate for FnClientGate<F>
where
    F: Fn(&[ClientId]) -> BoxFuture<'static, Result<Vec<ClientId>, Box<dyn Error + Send + Sync>>>
        + Send
        + Sync
        + 'static,
{
    fn only_active<'a>(
        &'a self,
        clients: &'a [ClientId],
    ) -> BoxFuture<'a, Result<Vec<ClientId>, Box<dyn Error + Send + Sync>>> {
        (self.0)(clients)
    }
}

/// Wraps an async closure as an `Arc<dyn ClientGate>`.
pub fn client_gate_fn<F>(f: F) -> Arc<dyn ClientGate>
where
    F: Fn(&[ClientId]) -> BoxFuture<'static, Result<Vec<ClientId>, Box<dyn Error + Send + Sync>>>
        + Send
        + Sync
        + 'static,
{
    Arc::new(FnClientGate(f))
}

/// Declares the `document-links` module: claims component `"document-links"`, registers
/// [`migration_set`], and declares [`settings::PUBLIC_BASE_URL`] and [`settings::PATH`].
#[derive(Clone, Default)]
pub struct DocumentLinksModule {
    client_prefix: Option<ClientPrefixFn>,
}

impl fmt::Debug for DocumentLinksModule {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DocumentLinksModule")
            .field("custom_client_prefix", &self.client_prefix.is_some())
            .finish()
    }
}

impl DocumentLinksModule {
    /// Creates the module with the default client prefix (`clients/{client}/`).
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Configures a custom function mapping each [`ClientId`] to its object-store key prefix.
    ///
    /// The returned prefix must end with `/` and must not be `"/"` alone; start-up verifies it
    /// against a probe client id.
    #[must_use]
    pub fn with_client_prefix(
        mut self,
        prefix: impl Fn(&ClientId) -> String + Send + Sync + 'static,
    ) -> Self {
        self.client_prefix = Some(Arc::new(prefix));
        self
    }
}

/// Typed handles returned by [`DocumentLinksModule`] when registered on [`seroni_core::AppBuilder`].
#[derive(Clone)]
pub struct DocumentLinksDeclared {
    public_base_url: SettingHandle<String, Optional>,
    path: SettingHandle<String, Present>,
    client_prefix: ClientPrefixFn,
}

impl fmt::Debug for DocumentLinksDeclared {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DocumentLinksDeclared")
            .field("public_base_url", &self.public_base_url)
            .field("path", &self.path)
            .finish_non_exhaustive()
    }
}

impl Module for DocumentLinksModule {
    type Declared = DocumentLinksDeclared;

    fn id(&self) -> ModuleId {
        MODULE_ID
    }

    fn declare(self, d: &mut Declarations<'_>) -> DocumentLinksDeclared {
        d.claim_component(MODULE_ID.as_str());
        d.migrations(migration_set());
        DocumentLinksDeclared {
            public_base_url: d.setting(settings::PUBLIC_BASE_URL),
            path: d.setting(settings::PATH),
            client_prefix: self
                .client_prefix
                .unwrap_or_else(|| Arc::new(default_client_prefix)),
        }
    }
}

/// Code-supplied runtime options for building [`Links`] (contract §12).
#[derive(Clone, Default)]
pub struct LinksOptions {
    /// Required: the route's rate-limiting middleware (e.g. `seroni_ratelimit::rate_limit_middleware`
    /// keyed by `seroni_ratelimit::client_address()`).
    pub limit: Option<Middleware>,
    /// Optional: client-lifecycle active check (`ClientGate`). When set, links for clients that
    /// are not `ACTIVE` receive the uniform 404 refusal.
    pub clients: Option<Arc<dyn ClientGate>>,
    /// Optional: custom HTML refusal page chosen by language tag only (never sees the link or
    /// refusal reason). Returning an empty `Vec` falls back to [`crate::default_refusal_page`].
    pub refusal_page: Option<RefusalPageFn>,
}

impl fmt::Debug for LinksOptions {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LinksOptions")
            .field("has_limit", &self.limit.is_some())
            .field("has_clients", &self.clients.is_some())
            .field("has_refusal_page", &self.refusal_page.is_some())
            .finish()
    }
}

impl LinksOptions {
    /// Empty options (caller must still set [`Self::with_limit`] before building).
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Sets the required rate-limiting middleware for the document-link route.
    #[must_use]
    pub fn with_limit(mut self, limit: Middleware) -> Self {
        self.limit = Some(limit);
        self
    }

    /// Sets the optional [`ClientGate`] for checking whether a link's client is `ACTIVE`.
    #[must_use]
    pub fn with_clients(mut self, gate: Arc<dyn ClientGate>) -> Self {
        self.clients = Some(gate);
        self
    }

    /// Sets the optional language-only refusal HTML page renderer.
    #[must_use]
    pub fn with_refusal_page(
        mut self,
        f: impl Fn(&str) -> Vec<u8> + Send + Sync + 'static,
    ) -> Self {
        self.refusal_page = Some(Arc::new(f));
        self
    }
}

impl DocumentLinksDeclared {
    /// Starts a [`LinksBuilder`] wired to this declaration.
    #[must_use]
    pub fn builder(&self) -> LinksBuilder<'_> {
        LinksBuilder::new(self)
    }

    /// Builds [`Links`] with all required dependencies and reports every start-up problem at once
    /// as a [`StartupError`].
    ///
    /// # Errors
    ///
    /// [`StartupError`] collecting every missing or invalid setting, missing rate limit,
    /// unregistered partition table, or invalid client prefix function.
    pub async fn build(
        &self,
        boot: &Boot,
        db: Db,
        partitions: &PartitionManager,
        stores: ObjectStores,
        opts: LinksOptions,
    ) -> Result<Links, StartupError> {
        self.builder()
            .db(db)
            .partitions(partitions)
            .stores(stores)
            .options(opts)
            .build(boot)
            .await
    }
}

/// Builder for [`Links`] that collects every start-up problem and reports them together.
pub struct LinksBuilder<'a> {
    declared: &'a DocumentLinksDeclared,
    db: Option<Db>,
    partitions: Option<&'a PartitionManager>,
    stores: Option<ObjectStores>,
    opts: LinksOptions,
}

impl fmt::Debug for LinksBuilder<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LinksBuilder")
            .field("has_db", &self.db.is_some())
            .field("has_partitions", &self.partitions.is_some())
            .field("has_stores", &self.stores.is_some())
            .field("opts", &self.opts)
            .finish()
    }
}

impl<'a> LinksBuilder<'a> {
    /// Creates a new builder from a [`DocumentLinksDeclared`] handle.
    #[must_use]
    pub fn new(declared: &'a DocumentLinksDeclared) -> Self {
        Self {
            declared,
            db: None,
            partitions: None,
            stores: None,
            opts: LinksOptions::default(),
        }
    }

    /// Sets the database containing `fw_document_links` (the default database instance).
    #[must_use]
    pub fn db(mut self, db: Db) -> Self {
        self.db = Some(db);
        self
    }

    /// Sets the [`PartitionManager`], which must have [`table()`] registered.
    #[must_use]
    pub const fn partitions(mut self, partitions: &'a PartitionManager) -> Self {
        self.partitions = Some(partitions);
        self
    }

    /// Sets the application's [`ObjectStores`].
    #[must_use]
    pub fn stores(mut self, stores: ObjectStores) -> Self {
        self.stores = Some(stores);
        self
    }

    /// Sets all [`LinksOptions`] at once.
    #[must_use]
    pub fn options(mut self, opts: LinksOptions) -> Self {
        self.opts = opts;
        self
    }

    /// Sets the required rate-limiting middleware for the route.
    #[must_use]
    pub fn limit(mut self, limit: Middleware) -> Self {
        self.opts.limit = Some(limit);
        self
    }

    /// Sets the optional [`ClientGate`].
    #[must_use]
    pub fn clients(mut self, gate: Arc<dyn ClientGate>) -> Self {
        self.opts.clients = Some(gate);
        self
    }

    /// Sets the optional language-only refusal HTML page renderer.
    #[must_use]
    pub fn refusal_page(mut self, f: impl Fn(&str) -> Vec<u8> + Send + Sync + 'static) -> Self {
        self.opts.refusal_page = Some(Arc::new(f));
        self
    }

    /// Validates all settings and dependencies, probes object stores for signing capability,
    /// registers metrics, and returns the built [`Links`] service.
    ///
    /// # Errors
    ///
    /// [`StartupError`] containing every detected configuration or wiring problem.
    pub async fn build(self, boot: &Boot) -> Result<Links, StartupError> {
        let mut problems = Vec::new();
        let add = |problems: &mut Vec<Problem>, key: &str, msg: String| {
            problems.push(Problem::new(Some(MODULE_ID.as_str()), Some(key), msg));
        };

        let env = boot.config().environment();
        let is_local = env == "local" || env == "test";

        let mut base = boot
            .config()
            .find(self.declared.public_base_url)
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_default();
        if base.is_empty()
            && let Some(fallback) = boot
                .config()
                .statuses()
                .iter()
                .find(|s| s.key == "auth.public-base-url" && s.state != SettingState::Unset)
                .and_then(|s| s.value.as_ref())
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty())
        {
            base = fallback;
        }

        if base.is_empty() {
            add(
                &mut problems,
                "document-links.public-base-url",
                "no public base URL: set document-links.public-base-url (or auth.public-base-url), where readers reach the application".to_owned(),
            );
        } else if let Err(msg) = check_base_url(&base, is_local) {
            add(
                &mut problems,
                "document-links.public-base-url",
                msg.to_owned(),
            );
        }

        let path = boot.config().get(self.declared.path);
        if !valid_path(&path) {
            add(
                &mut problems,
                "document-links.path",
                "must be literal segments, starting with / and not ending with one, such as /document-links".to_owned(),
            );
        }

        if self.opts.limit.is_none() {
            add(
                &mut problems,
                MODULE_ID.as_str(),
                "no rate limit: give a rate-limiting middleware (seroni_ratelimit::rate_limit_middleware keyed by seroni_ratelimit::client_address(); the Redis limiter with more than one replica)".to_owned(),
            );
        }

        if self.db.is_none() {
            add(
                &mut problems,
                MODULE_ID.as_str(),
                format!("Build needs the database {TABLE_NAME} is in"),
            );
        }

        let has_partition = self
            .partitions
            .is_some_and(|p| p.tables().iter().any(|t| t.table == TABLE_NAME));
        if !has_partition {
            add(
                &mut problems,
                TABLE_NAME,
                format!(
                    "the table {TABLE_NAME} is not registered with the partition manager: add seroni_doclinks::table() to PartitionManager::new, and build the partitions before this module"
                ),
            );
        }

        if self.stores.is_none() {
            add(
                &mut problems,
                MODULE_ID.as_str(),
                "no object stores: give Build the application's ObjectStores".to_owned(),
            );
        }

        if let Ok(probe_client) = ClientId::new("client-prefix-check") {
            let sample = (self.declared.client_prefix)(&probe_client);
            if !sample.ends_with('/') || sample == "/" {
                add(
                    &mut problems,
                    MODULE_ID.as_str(),
                    format!(
                        "the client prefix function must answer a prefix that ends with / (\"clients/c1\" is also a prefix of \"clients/c10/...\"); for a test client it answered \"{sample}\""
                    ),
                );
            }
        }

        let created = match boot.metrics().counter(
            "fw_document_links_created_total",
            "Document links written.",
            &[],
        ) {
            Ok(c) => Some(c),
            Err(e) => {
                add(&mut problems, MODULE_ID.as_str(), e.to_string());
                None
            }
        };
        let revoked = match boot.metrics().counter(
            "fw_document_links_revoked_total",
            "Document links revoked (rows).",
            &[],
        ) {
            Ok(c) => Some(c),
            Err(e) => {
                add(&mut problems, MODULE_ID.as_str(), e.to_string());
                None
            }
        };
        let requests = match boot.metrics().counter(
            "fw_document_links_requests_total",
            "Requests of the document-link route, by outcome (redirected, refused, failed) and, for a refusal, its reason.",
            &["outcome", "reason"],
        ) {
            Ok(c) => Some(c),
            Err(e) => {
                add(&mut problems, MODULE_ID.as_str(), e.to_string());
                None
            }
        };

        if !problems.is_empty() {
            return Err(StartupError::new(problems));
        }

        let (Some(db), Some(stores), Some(limit), Some(created), Some(revoked), Some(requests)) = (
            self.db,
            self.stores,
            self.opts.limit,
            created,
            revoked,
            requests,
        ) else {
            return Err(StartupError::of(
                Some(MODULE_ID.as_str()),
                None,
                "incomplete document-links build state",
            ));
        };

        let signs = probe_stores(&stores).await;

        Ok(Links {
            inner: Arc::new(LinksInner {
                db,
                stores,
                signs,
                clock: boot.clock(),
                ids: boot.ids().clone(),
                base: link_base(&base, &path),
                path,
                prefix: Arc::clone(&self.declared.client_prefix),
                gate: self.opts.clients,
                page: self.opts.refusal_page,
                limit,
                created,
                revoked,
                requests,
            }),
        })
    }
}

/// Probes each configured object store once at build time to determine whether it supports read
/// URL signing (contract §19). Any error other than [`ObjectStoreError::Unsupported`] still counts
/// as signable (runtime failures will answer `503`).
async fn probe_stores(stores: &ObjectStores) -> HashMap<String, bool> {
    let mut signs = HashMap::new();
    for name in stores.names() {
        let Some(store) = stores.get(name) else {
            continue;
        };
        let res = read_url(
            store.as_ref(),
            "document-links/probe",
            ReadUrlOptions::new().with_expires(REDIRECT_EXPIRY),
        )
        .await;
        signs.insert(
            name.to_owned(),
            !matches!(res, Err(ObjectStoreError::Unsupported(_))),
        );
    }
    signs
}

pub(crate) struct LinksInner {
    pub(crate) db: Db,
    pub(crate) stores: ObjectStores,
    pub(crate) signs: HashMap<String, bool>,
    pub(crate) clock: Arc<dyn Clock>,
    pub(crate) ids: Ids,
    pub(crate) base: String,
    pub(crate) path: String,
    pub(crate) prefix: ClientPrefixFn,
    pub(crate) gate: Option<Arc<dyn ClientGate>>,
    pub(crate) page: Option<RefusalPageFn>,
    pub(crate) limit: Middleware,
    pub(crate) created: Counter,
    pub(crate) revoked: Counter,
    pub(crate) requests: Counter,
}

/// Built document-links service: creates links ([`Links::new_link`]), writes links outside a use
/// case ([`Links::write`]), revokes links ([`Links::revoke`]), and mounts the public redirect
/// route ([`Links::mount`], [`Links::axum_router`]).
///
/// Cheap to clone; clones share the same underlying state.
#[derive(Clone)]
pub struct Links {
    pub(crate) inner: Arc<LinksInner>,
}

impl fmt::Debug for Links {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Links")
            .field("path", &self.inner.path)
            .field("has_client_gate", &self.inner.gate.is_some())
            .finish_non_exhaustive()
    }
}

impl Links {
    /// Starts a [`LinksBuilder`] from a [`DocumentLinksDeclared`] handle.
    #[must_use]
    pub fn builder(declared: &DocumentLinksDeclared) -> LinksBuilder<'_> {
        LinksBuilder::new(declared)
    }

    /// Returns the configured route base path (e.g. `"/document-links"`).
    #[must_use]
    pub fn path(&self) -> &str {
        &self.inner.path
    }
}

/// Validates a public base URL (contract §12): absolute `https` URL (`http` only when `allow_http`
/// is true, i.e. `APP_ENV` is `local` or `test`), without user info, query, or fragment.
///
/// # Errors
///
/// Returns a static diagnostic message describing what is wrong with `raw`.
pub fn check_base_url(raw: &str, allow_http: bool) -> Result<(), &'static str> {
    if raw.is_empty() {
        return Ok(());
    }
    let Ok(u) = Url::parse(raw) else {
        return Err("must be an absolute URL without user, query or fragment");
    };
    if !u.has_host()
        || !u.username().is_empty()
        || u.password().is_some()
        || u.query().is_some()
        || raw.contains('?')
        || u.fragment().is_some()
        || raw.contains('#')
    {
        return Err("must be an absolute URL without user, query or fragment");
    }
    match u.scheme() {
        "https" => Ok(()),
        "http" if allow_http => Ok(()),
        "http" => Err("must be https (http is allowed only when APP_ENV is local or test)"),
        _ => Err("must be an https URL"),
    }
}

/// Reports whether `path` is a valid `document-links.path`: one or more literal segments starting
/// with `/` and not ending with `/`.
#[must_use]
pub fn valid_path(path: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "static regex is valid")]
        Regex::new(r"^(/[A-Za-z0-9][A-Za-z0-9._-]*)+$").expect("valid literal path regex")
    });
    re.is_match(path)
}

/// Builds the URL base (`{public_base_url without trailing '/'}{path}`) that every document link
/// starts with.
#[must_use]
pub fn link_base(public_base_url: &str, path: &str) -> String {
    let trimmed = public_base_url.trim_end_matches('/');
    format!("{trimmed}{path}")
}
