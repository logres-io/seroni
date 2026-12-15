//! The registry of named object stores, built in code, plus the optional configuration module for
//! signed application routes and abandoned multipart upload clean-up (object-stores contract
//! sections 5, 13.5 and 16.3).

use std::collections::HashSet;
use std::fmt;
use std::io;
use std::sync::Arc;
use std::time::Duration;

use jiff::{SignedDuration, Timestamp};
use seroni_core::background::{LoopError, LoopOptions, LoopTick};
use seroni_core::config::{Optional, Present, SettingHandle, SettingState};
use seroni_core::{Boot, Clock, Declarations, Module, ModuleId, Problem, Secret, StartupError};

use crate::capabilities::Multiparter;
use crate::factories::ObjectStoreFactory;
use crate::folder::FolderObjectStore;
use crate::memory::MemoryObjectStore;
#[cfg(feature = "s3")]
use crate::s3::S3ObjectStore;
use crate::signed_url::{
    DEFAULT_SIGNED_PATH, SignedRequest, SignedUrlError, UrlSigner, check_base_url,
    parse_signing_keys, random_signing_key, valid_signed_path,
};
use crate::store::ObjectStore;

const MODULE: &str = "object-stores";
const MODULE_ID: ModuleId = ModuleId::of(MODULE);

/// Name of the background loop that aborts abandoned multipart uploads (contract section 16.3).
pub const UPLOAD_CLEANUP_LOOP: &str = "object-stores-upload-cleanup";

/// Default maximum age of an unfinished multipart upload before clean-up aborts it: 24 hours.
pub const DEFAULT_UPLOAD_MAX_AGE: Duration = Duration::from_secs(24 * 3600);
/// Minimum allowed value for `object-stores.uploads.max-age`: 1 hour.
pub const MIN_UPLOAD_MAX_AGE: Duration = Duration::from_secs(3600);
/// Maximum allowed value for `object-stores.uploads.max-age`: 168 hours (7 days).
pub const MAX_UPLOAD_MAX_AGE: Duration = Duration::from_secs(168 * 3600);

/// Default interval between abandoned-upload clean-up runs: 1 hour.
pub const DEFAULT_UPLOAD_CLEANUP_INTERVAL: Duration = Duration::from_secs(3600);
/// Minimum allowed value for `object-stores.uploads.cleanup-interval`: 1 minute.
pub const MIN_UPLOAD_CLEANUP_INTERVAL: Duration = Duration::from_secs(60);
/// Maximum allowed value for `object-stores.uploads.cleanup-interval`: 24 hours.
pub const MAX_UPLOAD_CLEANUP_INTERVAL: Duration = Duration::from_secs(24 * 3600);

/// Declared settings for the `object-stores` module (contract section 13.5).
pub mod settings {
    use std::time::Duration;

    use seroni_core::Secret;
    use seroni_core::config::{Key, Optional, Present, Setting};

    use super::{DEFAULT_SIGNED_PATH, DEFAULT_UPLOAD_CLEANUP_INTERVAL, DEFAULT_UPLOAD_MAX_AGE};

    /// The keys that sign and verify application-route URLs:
    /// `<kid>:<base64url of 32 to 64 random bytes>`, comma-separated, current key first, at most
    /// two. Optional in `local` and `test` (a process key is generated); required elsewhere when a
    /// store signs application-route URLs.
    pub const SIGNED_URLS_KEY: Setting<Secret, Optional> = Setting::new(
        Key::of("object-stores.signed-urls.key"),
        "The keys that sign the URLs of the memory and folder stores: <kid>:<base64url of 32 to 64 random bytes>, comma-separated, the current key first, then the previous one.",
    );

    /// Where clients reach the application (absolute URL), for `memory` and `folder` signed URLs;
    /// defaults to `auth.public-base-url` when declared.
    pub const SIGNED_URLS_PUBLIC_BASE_URL: Setting<String, Optional> = Setting::new(
        Key::of("object-stores.signed-urls.public-base-url"),
        "Where clients reach the application (an absolute URL), for the signed URLs of the memory and folder stores; defaults to auth.public-base-url.",
    );

    /// Base path of the signed HTTP routes (default `/object-stores`).
    pub const SIGNED_URLS_PATH: Setting<String, Present> = Setting::new(
        Key::of("object-stores.signed-urls.path"),
        "The base path of the signed routes of the memory and folder stores.",
    )
    .default(DEFAULT_SIGNED_PATH);

    /// Maximum age of an unfinished multipart upload before clean-up aborts it (1h to 168h).
    pub const UPLOADS_MAX_AGE: Setting<Duration, Present> = Setting::new(
        Key::of("object-stores.uploads.max-age"),
        "An unfinished multipart upload older than this is aborted (1h to 168h).",
    )
    .default(DEFAULT_UPLOAD_MAX_AGE);

    /// How often the abandoned-upload clean-up loop runs (1m to 24h).
    pub const UPLOADS_CLEANUP_INTERVAL: Setting<Duration, Present> = Setting::new(
        Key::of("object-stores.uploads.cleanup-interval"),
        "How often abandoned multipart uploads are looked for (1m to 24h).",
    )
    .default(DEFAULT_UPLOAD_CLEANUP_INTERVAL);
}

/// Declares the `object-stores` configuration component and its signed-URL and upload-clean-up
/// settings (contract section 13.5).
#[derive(Debug, Default, Clone, Copy)]
pub struct ObjectStoresModule;

/// Typed handles returned by [`ObjectStoresModule`], passed to
/// [`ObjectStoresBuilder::declared`].
#[derive(Debug, Clone, Copy)]
pub struct ObjectStoresDeclared {
    signing_key: SettingHandle<Secret, Optional>,
    public_base_url: SettingHandle<String, Optional>,
    signed_path: SettingHandle<String, Present>,
    upload_max_age: SettingHandle<Duration, Present>,
    cleanup_interval: SettingHandle<Duration, Present>,
}

impl Module for ObjectStoresModule {
    type Declared = ObjectStoresDeclared;

    fn id(&self) -> ModuleId {
        MODULE_ID
    }

    fn declare(self, d: &mut Declarations<'_>) -> ObjectStoresDeclared {
        d.claim_component(MODULE);
        ObjectStoresDeclared {
            signing_key: d.setting(settings::SIGNED_URLS_KEY),
            public_base_url: d.setting(settings::SIGNED_URLS_PUBLIC_BASE_URL),
            signed_path: d.setting(settings::SIGNED_URLS_PATH),
            upload_max_age: d.setting(settings::UPLOADS_MAX_AGE),
            cleanup_interval: d.setting(settings::UPLOADS_CLEANUP_INTERVAL),
        }
    }
}

/// The object stores of an application, by name (cheap to clone; clones share the stores).
#[derive(Clone)]
pub struct ObjectStores {
    default: Option<String>,
    /// In the order they were added.
    stores: Arc<Vec<(String, Arc<dyn ObjectStore>)>>,
    signer: Option<Arc<UrlSigner>>,
    signed_path: Arc<str>,
    routed: Arc<HashSet<String>>,
}

impl fmt::Debug for ObjectStores {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ObjectStores")
            .field("default", &self.default)
            .field("names", &self.names().collect::<Vec<_>>())
            .field("signed_path", &self.signed_path)
            .finish()
    }
}

impl ObjectStores {
    /// Starts a definition with no store. Stores are named in code.
    #[must_use]
    pub fn builder() -> ObjectStoresBuilder {
        ObjectStoresBuilder::default()
    }

    /// One store over a driver (tests, tools).
    #[must_use]
    pub fn single(name: &str, store: Arc<dyn ObjectStore>) -> Self {
        Self {
            default: Some(name.to_owned()),
            stores: Arc::new(vec![(name.to_owned(), store)]),
            signer: None,
            signed_path: Arc::from(DEFAULT_SIGNED_PATH),
            routed: Arc::new(HashSet::new()),
        }
    }

    /// The named store.
    #[must_use]
    pub fn get(&self, name: &str) -> Option<&Arc<dyn ObjectStore>> {
        self.stores.iter().find(|(n, _)| n == name).map(|(_, s)| s)
    }

    /// The default store, when one is configured.
    #[must_use]
    pub fn default_store(&self) -> Option<&Arc<dyn ObjectStore>> {
        self.default.as_deref().and_then(|n| self.get(n))
    }

    /// The store names, in the order they were added.
    pub fn names(&self) -> impl Iterator<Item = &str> {
        self.stores.iter().map(|(n, _)| n.as_str())
    }

    /// Base path of the signed HTTP routes (`object-stores.signed-urls.path`, default
    /// `/object-stores`).
    #[must_use]
    pub fn signed_path(&self) -> &str {
        &self.signed_path
    }

    /// Largest body a signed write may carry: the maximum `max_stream_bytes` among the stores
    /// served by the signed HTTP routes (`memory` and `folder`), or `0` when none are served.
    #[must_use]
    pub fn max_signed_body(&self) -> u64 {
        let mut most = 0u64;
        for (name, store) in self.stores.iter() {
            if !self.routed.contains(name) {
                continue;
            }
            if let Some(limit) = route_signed_limit(store.as_ref()) {
                most = most.max(limit);
            }
        }
        most
    }

    /// Verifies an incoming HTTP request to the signed routes (contract section 13.3).
    ///
    /// `method` is the HTTP method (`HEAD` is verified as `GET`), `store` is the `{store}` path
    /// segment, and `raw_query` is the raw query string without a leading `?`.
    ///
    /// # Errors
    ///
    /// [`SignedUrlError::Expired`] when the signature is valid but expired;
    /// [`SignedUrlError::Invalid`] for any other failure.
    pub fn verify_signed_request(
        &self,
        method: &str,
        store: &str,
        raw_query: &str,
    ) -> Result<SignedRequest, SignedUrlError> {
        let Some(signer) = &self.signer else {
            return Err(SignedUrlError::Invalid(
                "this application signs no URLs".to_owned(),
            ));
        };
        signer.verify(method, store, raw_query, |name| {
            if self.routed.contains(name) {
                self.get(name).cloned()
            } else {
                None
            }
        })
    }

    /// Closes every store (each store's [`ObjectStore::close`]). Registered on the application's
    /// shutdown by [`ObjectStoresBuilder::build`].
    pub async fn close(&self) {
        for (_, store) in self.stores.iter() {
            store.close().await;
        }
    }
}

fn is_route_signed(store: &dyn ObjectStore) -> bool {
    let Some(any) = store.as_any() else {
        return false;
    };
    any.is::<MemoryObjectStore>() || any.is::<FolderObjectStore>()
}

fn route_signed_limit(store: &dyn ObjectStore) -> Option<u64> {
    let any = store.as_any()?;
    if let Some(m) = any.downcast_ref::<MemoryObjectStore>() {
        return Some(m.stream_limit());
    }
    if let Some(f) = any.downcast_ref::<FolderObjectStore>() {
        return Some(f.stream_limit());
    }
    None
}

fn bind_route_signer(store: &dyn ObjectStore, clock: Arc<dyn Clock>, signer: Arc<UrlSigner>) {
    if let Some(any) = store.as_any() {
        if let Some(m) = any.downcast_ref::<MemoryObjectStore>() {
            m.bind_runtime(clock, signer);
        } else if let Some(f) = any.downcast_ref::<FolderObjectStore>() {
            f.bind_runtime(clock, signer);
        }
    }
}

fn bind_store_clock(store: &dyn ObjectStore, clock: Arc<dyn Clock>) {
    #[cfg(feature = "s3")]
    if let Some(any) = store.as_any()
        && let Some(s3) = any.downcast_ref::<S3ObjectStore>()
    {
        s3.bind_clock(clock);
    }
    #[cfg(not(feature = "s3"))]
    let _ = (store, clock);
}

/// Builds [`ObjectStores`] (from [`ObjectStores::builder`]).
///
/// ```no_run
/// # use seroni_objectstore::{FolderStore, MemoryStore, ObjectStores};
/// # async fn demo(boot: &mut seroni_core::Boot) -> Result<(), seroni_core::StartupError> {
/// let stores = ObjectStores::builder()
///     .store("archive", MemoryStore::new())
///     .store("scratch", FolderStore::new("/var/tmp/scratch")) // local and test only
///     .default_store("archive")
///     .build(boot)
///     .await?;
/// # Ok(()) }
/// ```
#[derive(Default)]
pub struct ObjectStoresBuilder {
    factories: Vec<(String, Box<dyn ObjectStoreFactory>)>,
    default: Option<String>,
    declared: Option<ObjectStoresDeclared>,
    problems: Vec<Problem>,
}

impl fmt::Debug for ObjectStoresBuilder {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ObjectStoresBuilder")
    }
}

fn problem(message: impl Into<String>) -> Problem {
    Problem::new(Some(MODULE), None, message)
}

fn key_problem(key: &'static str, message: impl Into<String>) -> Problem {
    Problem::new(Some(MODULE), Some(key), message)
}

fn is_name(name: &str) -> bool {
    let b = name.as_bytes();
    b.first().is_some_and(u8::is_ascii_lowercase)
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

impl ObjectStoresBuilder {
    /// Adds a named store (`[a-z][a-z0-9-]*`, unique), built at start-up with the driver given.
    /// A bad or repeated name fails [`build`](Self::build).
    #[must_use]
    pub fn store(mut self, name: &str, factory: impl ObjectStoreFactory + 'static) -> Self {
        if !is_name(name) {
            self.problems.push(problem(format!(
                "object store name must match [a-z][a-z0-9-]*, was '{name}'"
            )));
        } else if self.factories.iter().any(|(n, _)| n == name) {
            self.problems
                .push(problem(format!("object store '{name}' is already given")));
        } else {
            self.factories.push((name.to_owned(), Box::new(factory)));
        }
        self
    }

    /// Names the store [`ObjectStores::default_store`] returns. Needed with several stores; with
    /// one, that one is the default.
    #[must_use]
    pub fn default_store(mut self, name: &str) -> Self {
        self.default = Some(name.to_owned());
        self
    }

    /// Passes the settings declared by [`ObjectStoresModule`] so signed application routes and
    /// upload clean-up read their configured values.
    #[must_use]
    pub fn declared(mut self, declared: ObjectStoresDeclared) -> Self {
        self.declared = Some(declared);
        self
    }

    /// Builds every store, in the order added, binds the application clock and signed-URL signer,
    /// registers the abandoned-upload clean-up loop, and registers shutdown hooks.
    ///
    /// # Errors
    ///
    /// A bad or repeated name, a default that names no store, several stores and no default, any
    /// invalid `object-stores.*` setting, or any store that cannot be built.
    pub async fn build(self, boot: &mut Boot) -> Result<ObjectStores, StartupError> {
        let Self {
            factories,
            default,
            declared,
            mut problems,
        } = self;

        let names = || {
            if factories.is_empty() {
                "(none)".to_owned()
            } else {
                factories
                    .iter()
                    .map(|(n, _)| n.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            }
        };

        let default = match default {
            Some(d) if !factories.iter().any(|(n, _)| *n == d) => {
                problems.push(problem(format!(
                    "default store '{d}' is not a store; stores: {}",
                    names()
                )));
                None
            }
            Some(d) => Some(d),
            None if factories.len() == 1 => factories.first().map(|(n, _)| n.clone()),
            None if factories.len() > 1 => {
                problems.push(problem(format!(
                    "several object stores ({}): name the default with default_store",
                    names()
                )));
                None
            }
            None => None,
        };

        // Validate upload clean-up settings when declared.
        let mut upload_max_age = DEFAULT_UPLOAD_MAX_AGE;
        let mut cleanup_interval = DEFAULT_UPLOAD_CLEANUP_INTERVAL;
        if let Some(decl) = declared {
            let max_age = boot.config().get(decl.upload_max_age);
            if !(MIN_UPLOAD_MAX_AGE..=MAX_UPLOAD_MAX_AGE).contains(&max_age) {
                problems.push(key_problem(
                    "object-stores.uploads.max-age",
                    "must be between 1h and 168h",
                ));
            } else {
                upload_max_age = max_age;
            }
            let interval = boot.config().get(decl.cleanup_interval);
            if !(MIN_UPLOAD_CLEANUP_INTERVAL..=MAX_UPLOAD_CLEANUP_INTERVAL).contains(&interval) {
                problems.push(key_problem(
                    "object-stores.uploads.cleanup-interval",
                    "must be between 1m and 24h",
                ));
            } else {
                cleanup_interval = interval;
            }
        }

        let environment = boot.config().environment().to_owned();
        let clock = boot.clock();
        let mut built = Vec::new();
        for (name, factory) in &factories {
            match factory.create(name, &environment).await {
                Ok(store) => {
                    bind_store_clock(store.as_ref(), Arc::clone(&clock));
                    built.push((name.clone(), store));
                }
                Err(message) => problems.push(problem(format!("object store '{name}': {message}"))),
            }
        }

        // Configure application-route signed URLs when any built store is route-signed.
        let mut routed = HashSet::new();
        for (name, store) in &built {
            if is_route_signed(store.as_ref()) {
                routed.insert(name.clone());
            }
        }

        let mut signed_path = DEFAULT_SIGNED_PATH.to_owned();
        let mut signer: Option<Arc<UrlSigner>> = None;

        if !routed.is_empty() && problems.is_empty() {
            let mut raw_key: Option<Secret> = None;
            let mut raw_base: Option<String> = None;

            if let Some(decl) = declared {
                signed_path = boot.config().get(decl.signed_path);
                raw_key = boot.config().find(decl.signing_key);
                raw_base = boot
                    .config()
                    .find(decl.public_base_url)
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty());
            }

            if raw_base.is_none() {
                raw_base = boot
                    .config()
                    .statuses()
                    .iter()
                    .find(|s| s.key == "auth.public-base-url" && s.state != SettingState::Unset)
                    .and_then(|s| s.value.as_ref())
                    .map(|v| v.trim().to_owned())
                    .filter(|v| !v.is_empty());
            }

            if !valid_signed_path(&signed_path) {
                problems.push(key_problem(
                    "object-stores.signed-urls.path",
                    format!(
                        "starts with / and does not end with one, of literal segments: '{signed_path}'"
                    ),
                ));
            }

            let mut parsed_keys = Vec::new();
            if let Some(secret) = raw_key
                && !secret.is_empty()
            {
                match parse_signing_keys(secret.reveal()) {
                    Ok(keys) => parsed_keys = keys,
                    Err(msg) => problems.push(key_problem("object-stores.signed-urls.key", msg)),
                }
            }

            let is_local = environment == "local" || environment == "test";
            let mut signer_base = String::new();
            if let Some(base) = raw_base {
                match check_base_url(&base, is_local) {
                    Ok(()) => {
                        let trimmed = base.trim_end_matches('/');
                        signer_base = format!("{trimmed}{signed_path}");
                    }
                    Err(msg) => problems.push(key_problem(
                        "object-stores.signed-urls.public-base-url",
                        msg,
                    )),
                }
            }

            if problems.is_empty() {
                if parsed_keys.is_empty() {
                    if !signer_base.is_empty() && !is_local {
                        problems.push(key_problem(
                            "object-stores.signed-urls.key",
                            format!(
                                "required when APP_ENV is not local or test (it is '{environment}') and a store signs URLs of the application's routes: a process without it would sign with a key no other process has"
                            ),
                        ));
                    } else {
                        parsed_keys.push(random_signing_key());
                        if !signer_base.is_empty() {
                            tracing::info!(
                                "object-stores.signed-urls.key is not set: this process signs the URLs of its memory and folder stores with a random key of its own, which no other process can verify"
                            );
                        }
                    }
                }

                if problems.is_empty() {
                    let s = Arc::new(UrlSigner::new(parsed_keys, signer_base, Arc::clone(&clock)));
                    for (name, store) in &built {
                        if routed.contains(name) {
                            bind_route_signer(store.as_ref(), Arc::clone(&clock), Arc::clone(&s));
                        }
                    }
                    signer = Some(s);
                }
            }
        }

        let stores = ObjectStores {
            default,
            stores: Arc::new(built),
            signer,
            signed_path: Arc::from(signed_path),
            routed: Arc::new(routed),
        };

        if !problems.is_empty() {
            stores.close().await;
            return Err(StartupError::new(problems));
        }

        // Register the abandoned-upload clean-up loop when any store participates.
        let cleaned: Vec<(String, Arc<dyn ObjectStore>)> = stores
            .stores
            .iter()
            .filter(|(_, s)| s.as_multiparter().is_some_and(Multiparter::cleans_uploads))
            .cloned()
            .collect();

        if !cleaned.is_empty() {
            let max_age_signed = SignedDuration::try_from(upload_max_age)
                .unwrap_or_else(|_| SignedDuration::from_hours(24));
            let loop_clock = Arc::clone(&clock);
            let cleaned = Arc::new(cleaned);
            if let Err(err) = boot.background().spawn_loop(
                UPLOAD_CLEANUP_LOOP,
                LoopOptions::every(cleanup_interval),
                move |_tick: LoopTick| {
                    let cleaned = Arc::clone(&cleaned);
                    let clock = Arc::clone(&loop_clock);
                    Box::pin(async move {
                        let before = clock
                            .now()
                            .checked_sub(max_age_signed)
                            .unwrap_or(Timestamp::MIN);
                        let mut failures: Vec<String> = Vec::new();
                        for (name, store) in cleaned.iter() {
                            if let Some(m) = store.as_multiparter() {
                                match m.abort_uploads_before(before).await {
                                    Ok(n) if n > 0 => {
                                        tracing::info!(
                                            store = %name,
                                            uploads = n,
                                            "aborted abandoned multipart uploads"
                                        );
                                    }
                                    Ok(_) => {}
                                    Err(e) => {
                                        tracing::warn!(
                                            store = %name,
                                            error = %e,
                                            "abandoned multipart uploads could not be cleaned"
                                        );
                                        failures.push(format!("object store '{name}': {e}"));
                                    }
                                }
                            }
                        }
                        if failures.is_empty() {
                            Ok(())
                        } else {
                            let err: LoopError = Box::new(io::Error::other(failures.join("; ")));
                            Err(err)
                        }
                    })
                },
            ) {
                stores.close().await;
                return Err(err);
            }
        }

        let closing = stores.clone();
        boot.on_shutdown(MODULE, move || async move { closing.close().await });
        Ok(stores)
    }
}
