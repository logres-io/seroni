//! Module declaration, builder, and [`Protector`] runtime (`docs/contracts/data-protection.md`).

use std::any::TypeId;
use std::collections::HashMap;
use std::fmt::{Debug, Formatter, Result as FmtResult};
use std::sync::Arc;
use std::time::Duration;

use jiff::Timestamp;
use seroni_core::metrics::{Counter, Metrics};
use seroni_core::{
    Boot, ClientId, Clock, Context, Declarations, Module, ModuleId, Problem, StartupError,
};
use seroni_locks::{
    LeaseLength, Lock, LockKey, LockName, LockStore, Locks, MaxWait, MemoryLockStore, WithLock,
};
use seroni_secrets::{SecretResult, SecretStoreError, SecretValue, SecretsResolver};
use tracing::{error, info};

use crate::crypto::{
    NONCE_SIZE, generate_nonce, generate_ring_key, index_text, open_data, parse_sealed, seal_text,
};
use crate::error::{Erasure, KeyRef, OpenOutcome, ProtectError, Provisioned, add_erasure_wait};
use crate::field::ProtectedField;
use crate::ring::{KeyRing, ParsedSecret, format_erasure_marker, parse_secret, truncate_to_second};
use crate::value::ProtectedValue;

/// Module id of the data-protection module.
pub const MODULE_ID: ModuleId = ModuleId::of("protect");

const DEFAULT_LOCK_LEASE: Duration = Duration::from_secs(30);
const DEFAULT_LOCK_WAIT: Duration = Duration::from_secs(10);

const OP_SEAL: &str = "seal";
const OP_OPEN: &str = "open";
const OP_INDEX: &str = "index";

/// Framework module claiming the `protect` component (`docs/contracts/data-protection.md` §10).
///
/// The module has no configuration keys and no database tables; fields and dependencies are wired
/// in code via [`Protector::builder`].
#[derive(Debug, Default, Clone, Copy)]
pub struct ProtectModule;

/// Proof that [`ProtectModule`] was declared on the application.
#[derive(Debug, Clone, Copy)]
pub struct ProtectDeclared;

impl Module for ProtectModule {
    type Declared = ProtectDeclared;

    fn id(&self) -> ModuleId {
        MODULE_ID
    }

    fn declare(self, d: &mut Declarations<'_>) -> ProtectDeclared {
        d.claim_component("protect");
        ProtectDeclared
    }
}

/// Builder for [`Protector`].
pub struct ProtectorBuilder {
    resolver: SecretsResolver,
    key_ref: KeyRef,
    fields: Vec<ProtectedField>,
    lock: Option<Lock>,
    is_memory_lock: bool,
    lock_problems: Vec<Problem>,
    lock_lease: LeaseLength,
    lock_wait: MaxWait,
}

impl Debug for ProtectorBuilder {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        f.debug_struct("ProtectorBuilder")
            .field("key_ref", &self.key_ref)
            .field("fields", &self.fields)
            .field("has_lock", &self.lock.is_some())
            .finish_non_exhaustive()
    }
}

impl ProtectorBuilder {
    fn new(resolver: SecretsResolver) -> Self {
        #[expect(clippy::expect_used, reason = "30s is within 100ms..=24h")]
        let lock_lease = LeaseLength::new(DEFAULT_LOCK_LEASE).expect("valid default lock lease");
        #[expect(clippy::expect_used, reason = "10s is within 0..=24h")]
        let lock_wait = MaxWait::new(DEFAULT_LOCK_WAIT).expect("valid default lock wait");
        Self {
            resolver,
            key_ref: KeyRef::default(),
            fields: Vec::new(),
            lock: None,
            is_memory_lock: false,
            lock_problems: Vec::new(),
            lock_lease,
            lock_wait,
        }
    }

    /// Declares one protected field on this protector.
    #[must_use]
    pub fn field(mut self, field: ProtectedField) -> Self {
        self.fields.push(field);
        self
    }

    /// Declares multiple protected fields on this protector.
    #[must_use]
    pub fn fields(mut self, fields: impl IntoIterator<Item = ProtectedField>) -> Self {
        self.fields.extend(fields);
        self
    }

    /// Sets the per-client secret reference holding the key ring (default `"data-key"` in the
    /// default secret store).
    #[must_use]
    pub fn key_ref(mut self, key_ref: KeyRef) -> Self {
        self.key_ref = key_ref;
        self
    }

    /// Provides the lock used to coordinate concurrent first-write key creation and key
    /// destruction.
    #[must_use]
    pub fn lock(mut self, lock: Lock) -> Self {
        self.lock = Some(lock);
        self.is_memory_lock = false;
        self
    }

    /// Provides a typed [`LockStore`] for coordinating key creation and destruction.
    ///
    /// When `S` is [`MemoryLockStore`], [`ProtectorBuilder::build`] refuses startup unless
    /// `APP_ENV` is `local` or `test`.
    #[must_use]
    pub fn lock_store<S: LockStore + 'static>(mut self, store: Arc<S>) -> Self {
        self.is_memory_lock = TypeId::of::<S>() == TypeId::of::<MemoryLockStore>();
        self.lock = Some(Lock::new(store));
        self
    }

    /// Provides an in-process [`MemoryLockStore`], allowed only in `local` or `test` environments
    /// when built via [`ProtectorBuilder::build`].
    #[must_use]
    pub fn memory_lock(self, store: Arc<MemoryLockStore>) -> Self {
        self.lock_store(store)
    }

    /// Uses the default lock from a [`Locks`] registry (reports a startup problem if absent).
    #[must_use]
    pub fn locks(mut self, locks: &Locks) -> Self {
        match locks.default_lock() {
            Some(lock) => {
                self.lock = Some(lock.clone());
                self.is_memory_lock = false;
            }
            None => {
                self.lock_problems.push(Problem::new(
                    Some(MODULE_ID.as_str()),
                    Some("protect.locks"),
                    "no default lock store is configured in Locks",
                ));
            }
        }
        self
    }

    /// Uses a named lock store from a [`Locks`] registry (reports a startup problem if unknown).
    #[must_use]
    pub fn lock_named(mut self, locks: &Locks, name: &str) -> Self {
        match locks.get(name) {
            Some(lock) => {
                self.lock = Some(lock.clone());
                self.is_memory_lock = false;
            }
            None => {
                self.lock_problems.push(Problem::new(
                    Some(MODULE_ID.as_str()),
                    Some("protect.locks"),
                    format!("lock store '{name}' is not configured in Locks"),
                ));
            }
        }
        self
    }

    /// Overrides the lock lease duration (default 30 seconds).
    #[must_use]
    pub const fn lock_lease(mut self, lease: LeaseLength) -> Self {
        self.lock_lease = lease;
        self
    }

    /// Overrides the maximum wait for the lock (default 10 seconds).
    #[must_use]
    pub const fn lock_wait(mut self, wait: MaxWait) -> Self {
        self.lock_wait = wait;
        self
    }

    /// Builds the [`Protector`] during application startup, collecting all startup problems
    /// together.
    ///
    /// Refuses a memory lock store outside `local` and `test` environments.
    ///
    /// # Errors
    ///
    /// Returns [`StartupError`] if any field label is invalid or duplicated, the secret store is
    /// missing/unknown, a writable secret store has no lock, a memory lock is configured outside
    /// `local`/`test`, the derived lock name exceeds 200 characters, or metrics registration fails.
    pub fn build(self, boot: &Boot) -> Result<Protector, StartupError> {
        let env = boot.config().environment().to_owned();
        let clock = boot.clock();
        let metrics = boot.metrics();
        self.build_inner(Some(&env), clock, metrics)
    }

    /// Builds a [`Protector`] without a full [`Boot`] context (for tests and standalone tools).
    ///
    /// Performs all field, secret-store, lock-presence, lock-name, and metrics checks, skipping
    /// only the `APP_ENV` check on memory locks.
    ///
    /// # Errors
    ///
    /// Returns [`StartupError`] on invalid configuration.
    pub fn build_standalone(
        self,
        clock: Arc<dyn Clock>,
        metrics: &Metrics,
    ) -> Result<Protector, StartupError> {
        self.build_inner(None, clock, metrics)
    }

    fn build_inner(
        self,
        app_env: Option<&str>,
        clock: Arc<dyn Clock>,
        metrics: &Metrics,
    ) -> Result<Protector, StartupError> {
        let mut problems = self.lock_problems;
        let mut fields_map: HashMap<String, ProtectedField> = HashMap::new();
        let mut field_order: Vec<String> = Vec::new();

        for field in self.fields {
            if let Some(msg) = field.label_problem() {
                let key = format!("field {}", field.label());
                problems.push(Problem::new(Some(MODULE_ID.as_str()), Some(&key), msg));
                continue;
            }
            if fields_map.contains_key(field.label()) {
                let key = format!("field {}", field.label());
                problems.push(Problem::new(
                    Some(MODULE_ID.as_str()),
                    Some(&key),
                    format!("two protected fields have the label '{}'", field.label()),
                ));
                continue;
            }
            field_order.push(field.label().to_owned());
            fields_map.insert(field.label().to_owned(), field);
        }

        let secret_key = format!("secret {}", self.key_ref);
        let lock_name_text = format!("fw-protect:{}", self.key_ref);
        let lock_name = match LockName::parse(&lock_name_text) {
            Ok(name) => Some(name),
            Err(_) => {
                problems.push(Problem::new(
                    Some(MODULE_ID.as_str()),
                    Some(&secret_key),
                    "the store and the name of the key's secret are too long together to name the key's lock",
                ));
                None
            }
        };

        let writable = match self.resolver.is_writable(self.key_ref.as_secret_ref()) {
            Ok(w) => {
                if w && self.lock.is_none() {
                    problems.push(Problem::new(
                        Some(MODULE_ID.as_str()),
                        Some(&secret_key),
                        "the secret store of the clients' keys can be written to, so a client's key is created on its first protected write, and that needs a lock every replica shares",
                    ));
                }
                w
            }
            Err(err) => {
                problems.push(Problem::new(
                    Some(MODULE_ID.as_str()),
                    Some(&secret_key),
                    format!("no secrets module for the clients' keys: {err}"),
                ));
                false
            }
        };

        if let Some(env) = app_env
            && self.is_memory_lock
            && env != "local"
            && env != "test"
        {
            problems.push(Problem::new(
                Some(MODULE_ID.as_str()),
                Some("protect.locks"),
                format!(
                    "a memory lock store is for tests and local development: APP_ENV is '{env}', not local or test; provide a shared database or Redis lock"
                ),
            ));
        }

        let ops = match metrics.counter(
            "fw_protect_operations_total",
            "Seals, opens and index values of protected fields, by operation and outcome.",
            &["op", "outcome"],
        ) {
            Ok(counter) => Some(counter),
            Err(err) => {
                problems.push(Problem::new(
                    Some(MODULE_ID.as_str()),
                    Some("protect"),
                    err.to_string(),
                ));
                None
            }
        };

        if !problems.is_empty() {
            return Err(StartupError::new(problems));
        }

        let (Some(lock_name), Some(ops)) = (lock_name, ops) else {
            return Err(StartupError::new(vec![Problem::new(
                Some(MODULE_ID.as_str()),
                Some("protect"),
                "internal startup invariant failed",
            )]));
        };

        Ok(Protector {
            inner: Arc::new(ProtectorInner {
                resolver: self.resolver,
                key_ref: self.key_ref,
                lock: self.lock,
                lock_name,
                lock_lease: self.lock_lease,
                lock_wait: self.lock_wait,
                writable,
                clock,
                fields: fields_map,
                field_order,
                ops,
            }),
        })
    }
}

struct ProtectorInner {
    resolver: SecretsResolver,
    key_ref: KeyRef,
    lock: Option<Lock>,
    lock_name: LockName,
    lock_lease: LeaseLength,
    lock_wait: MaxWait,
    writable: bool,
    clock: Arc<dyn Clock>,
    fields: HashMap<String, ProtectedField>,
    field_order: Vec<String>,
    ops: Counter,
}

enum ClientKeys {
    None,
    Ring(KeyRing),
    Erased { at: Option<Timestamp> },
    Broken,
}

/// Thread-safe data protector sealing, opening, indexing, and erasing per-client protected fields
/// (`docs/contracts/data-protection.md`).
///
/// Cloning shares the same underlying state cheaply. No keys are cached inside `Protector`; every
/// operation reads through [`SecretsResolver`].
#[derive(Clone)]
pub struct Protector {
    inner: Arc<ProtectorInner>,
}

impl Debug for Protector {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        f.debug_struct("Protector")
            .field("key_ref", &self.inner.key_ref)
            .field("fields", &self.inner.field_order)
            .field("writable", &self.inner.writable)
            .finish_non_exhaustive()
    }
}

impl Protector {
    /// Starts building a [`Protector`] backed by `resolver`.
    #[must_use]
    pub fn builder(resolver: SecretsResolver) -> ProtectorBuilder {
        ProtectorBuilder::new(resolver)
    }

    /// Returns the configured per-client key reference.
    #[must_use]
    pub fn key_ref(&self) -> &KeyRef {
        &self.inner.key_ref
    }

    /// Returns the declared field labels in registration order.
    #[must_use]
    pub fn declared_fields(&self) -> Vec<&str> {
        self.inner.field_order.iter().map(String::as_str).collect()
    }

    /// Encrypts `value` for `(ctx.client(), field)` and returns the sealed wire text
    /// `fwp1.<kid>.<data>`.
    ///
    /// On a client's first write with a writable secret store, creates a new client key under the
    /// fleet-wide lock before sealing.
    ///
    /// # Errors
    ///
    /// - [`ProtectError::UnknownField`] if `field` was not declared on this protector.
    /// - [`ProtectError::NoKey`] if the client has no key and the secret store is read-only.
    /// - [`ProtectError::Erased`] if the client's key was destroyed.
    /// - [`ProtectError::Unavailable`] if the secret store, lock, or key ring is unavailable.
    pub async fn seal(
        &self,
        ctx: &Context,
        field: &ProtectedField,
        value: &ProtectedValue,
    ) -> Result<String, ProtectError> {
        self.check_field(field)?;
        let res = self.seal_impl(ctx.client(), field, value, None).await;
        self.count_result(OP_SEAL, &res);
        res
    }

    /// Conformance test hook: seals with an explicit 12-byte nonce instead of drawing random bytes.
    ///
    /// Not part of the public application API; applications must always call [`Protector::seal`].
    ///
    /// # Errors
    ///
    /// Same errors as [`Protector::seal`].
    #[doc(hidden)]
    pub async fn seal_with_nonce_for_conformance(
        &self,
        ctx: &Context,
        field: &ProtectedField,
        value: &ProtectedValue,
        nonce: [u8; NONCE_SIZE],
    ) -> Result<String, ProtectError> {
        self.check_field(field)?;
        let res = self
            .seal_impl(ctx.client(), field, value, Some(nonce))
            .await;
        self.count_result(OP_SEAL, &res);
        res
    }

    /// Decrypts a sealed text for `(ctx.client(), field)`.
    ///
    /// Returns [`OpenOutcome::Plain`] with the decrypted [`ProtectedValue`], or
    /// [`OpenOutcome::Erased`] when the client has no key, its key was destroyed, or the key id was
    /// retired from the ring (an expected outcome, not an error).
    ///
    /// Never creates a key. Validates the wire format before contacting the secret store.
    ///
    /// # Errors
    ///
    /// - [`ProtectError::UnknownField`] if `field` was not declared on this protector.
    /// - [`ProtectError::Malformed`] if the text is not a valid sealed text for this client and
    ///   field (wrong format, tampering, wrong client, wrong field, or non-UTF-8 plaintext).
    /// - [`ProtectError::Unavailable`] if the secret store or key ring cannot be read.
    pub async fn open(
        &self,
        ctx: &Context,
        field: &ProtectedField,
        sealed: &str,
    ) -> Result<OpenOutcome, ProtectError> {
        self.check_field(field)?;
        let res = self.open_impl(ctx.client(), field, sealed).await;
        match &res {
            Ok(OpenOutcome::Plain(_)) => self.count(OP_OPEN, "ok"),
            Ok(OpenOutcome::Erased(_)) => self.count(OP_OPEN, "erased"),
            Err(err) => self.count(OP_OPEN, outcome_of(err)),
        }
        res
    }

    /// Computes the blind equality index value `<kid>.<hmac>` for storing alongside a sealed text,
    /// using the field's normalisation function and the client's current key.
    ///
    /// Like [`Protector::seal`], this is a write operation and auto-provisions the client's key on
    /// first write when the secret store is writable.
    ///
    /// # Errors
    ///
    /// Same errors as [`Protector::seal`].
    pub async fn index(
        &self,
        ctx: &Context,
        field: &ProtectedField,
        value: &ProtectedValue,
    ) -> Result<String, ProtectError> {
        self.check_field(field)?;
        let normalised = field.normalise(value.reveal());
        let client = ctx.client();
        let res = match self.write_keys(client).await {
            Ok((ring, _)) => match ring.current() {
                Some(current) => index_text(current, field.label(), &normalised)
                    .map_err(|reason| unavailable(client, reason)),
                None => Err(unavailable(client, "the key ring is empty")),
            },
            Err(err) => Err(err),
        };
        self.count_result(OP_INDEX, &res);
        res
    }

    /// Computes blind equality index values across every key in the client's key ring (current key
    /// first) so equality queries remain valid during key rotation.
    ///
    /// Returns an empty `Vec` when the client has no key or was erased; never creates a key.
    ///
    /// # Errors
    ///
    /// - [`ProtectError::UnknownField`] if `field` was not declared on this protector.
    /// - [`ProtectError::Unavailable`] if the secret store or key ring cannot be read.
    pub async fn search_values(
        &self,
        ctx: &Context,
        field: &ProtectedField,
        value: &ProtectedValue,
    ) -> Result<Vec<String>, ProtectError> {
        self.check_field(field)?;
        let normalised = field.normalise(value.reveal());
        let client = ctx.client();
        let ring = match self.read_keys(client).await {
            Ok(Some(ring)) => ring,
            Ok(None) => {
                self.count(OP_INDEX, "erased");
                return Ok(Vec::new());
            }
            Err(err) => {
                self.count(OP_INDEX, outcome_of(&err));
                return Err(err);
            }
        };

        let mut out = Vec::with_capacity(ring.len());
        for entry in ring.entries() {
            match index_text(entry, field.label(), &normalised) {
                Ok(v) => out.push(v),
                Err(reason) => {
                    let err = unavailable(client, reason);
                    self.count(OP_INDEX, outcome_of(&err));
                    return Err(err);
                }
            }
        }
        self.count(OP_INDEX, "ok");
        Ok(out)
    }

    /// Ensures the client of `ctx` has a data key (useful during tenant onboarding; optional
    /// because the first [`Protector::seal`] or [`Protector::index`] provisions automatically).
    ///
    /// # Errors
    ///
    /// Returns [`ProtectError::NoKey`], [`ProtectError::Erased`], or [`ProtectError::Unavailable`].
    pub async fn provision(&self, ctx: &Context) -> Result<Provisioned, ProtectError> {
        let (ring, created) = self.write_keys(ctx.client()).await?;
        Ok(Provisioned {
            key_id: ring.current_kid().to_owned(),
            created,
        })
    }

    /// Destroys the client's data key by replacing its secret with the erasure marker
    /// `erased:<instant>` under the client lock and evicting the local cache entry.
    ///
    /// Idempotent: if the client was already destroyed with a recorded instant, leaves the store
    /// untouched and returns that earlier instant with `already = true`. If `complete_after` is
    /// `None`, defaults to `at + ERASURE_WAIT` (30 days).
    ///
    /// # Errors
    ///
    /// - [`ProtectError::ReadOnlySecretStore`] if the secret store cannot be written to.
    /// - [`ProtectError::Unavailable`] if the lock or secret store fails.
    pub async fn destroy(
        &self,
        ctx: &Context,
        complete_after: Option<Timestamp>,
    ) -> Result<Erasure, ProtectError> {
        let client = ctx.client();
        let Some(lock) = &self.inner.lock else {
            return Err(ProtectError::ReadOnlySecretStore {
                client: client.as_str().to_owned(),
                secret: self.inner.key_ref.to_string(),
            });
        };
        if !self.inner.writable {
            return Err(ProtectError::ReadOnlySecretStore {
                client: client.as_str().to_owned(),
                secret: self.inner.key_ref.to_string(),
            });
        }

        let lock_key = LockKey::client(client, &self.inner.lock_name);
        let outcome = lock
            .with_lock(
                &lock_key,
                self.inner.lock_lease,
                self.inner.lock_wait,
                async |lease| {
                    // Always decide on what the store holds, not what this process cached.
                    self.inner
                        .resolver
                        .evict(client, self.inner.key_ref.as_secret_ref());
                    let ks = self.keys(client).await?;
                    if let ClientKeys::Erased {
                        at: Some(existing_at),
                    } = ks
                    {
                        return Ok(Erasure {
                            at: Some(existing_at),
                            complete_after: Some(
                                complete_after.unwrap_or_else(|| add_erasure_wait(existing_at)),
                            ),
                            already: true,
                        });
                    }
                    if lease.lost().is_cancelled() {
                        return Err(unavailable(client, "the key's lock was lost"));
                    }
                    let at = truncate_to_second(self.inner.clock.now());
                    let done_at = complete_after.unwrap_or_else(|| add_erasure_wait(at));
                    let marker_text = format_erasure_marker(at);
                    let marker_secret = SecretValue::new(marker_text);
                    self.inner
                        .resolver
                        .put(client, self.inner.key_ref.as_secret_ref(), &marker_secret)
                        .await
                        .map_err(|err| {
                            unavailable(
                                client,
                                format!("the erasure marker could not be stored: {err}"),
                            )
                        })?;

                    let kids: Vec<String> = match ks {
                        ClientKeys::Ring(ring) => {
                            ring.kids().into_iter().map(str::to_owned).collect()
                        }
                        ClientKeys::None | ClientKeys::Erased { .. } | ClientKeys::Broken => {
                            Vec::new()
                        }
                    };
                    info!(
                        client = %client,
                        kids = ?kids,
                        destroyed_at = %seroni_core::instant_text(at),
                        complete_after = %seroni_core::instant_text(done_at),
                        "protect: destroyed the data key of a client"
                    );
                    Ok(Erasure {
                        at: Some(at),
                        complete_after: Some(done_at),
                        already: false,
                    })
                },
            )
            .await
            .map_err(|err| {
                unavailable(
                    client,
                    format!("the key's lock or secret store failed: {err}"),
                )
            })?;

        match outcome {
            WithLock::Completed(res) => res,
            WithLock::NotAcquired => {
                Err(unavailable(client, "another replica holds the key's lock"))
            }
            WithLock::Lost(_) => Err(unavailable(client, "the key's lock was lost")),
        }
    }

    /// Reports whether `sealed` was sealed under a non-current key that is still present in the
    /// client's ring (meaning a rotation sweep can re-seal it).
    ///
    /// Returns `false` if already under the current key or if the key is retired/erased/absent.
    ///
    /// # Errors
    ///
    /// - [`ProtectError::Malformed`] if `sealed` is not a valid `fwp1.<kid>.<data>` text.
    /// - [`ProtectError::Unavailable`] if the secret store or key ring cannot be read.
    pub async fn needs_reseal(&self, ctx: &Context, sealed: &str) -> Result<bool, ProtectError> {
        let client = ctx.client();
        let Some((kid, _)) = parse_sealed(sealed) else {
            return Err(ProtectError::Malformed {
                client: client.as_str().to_owned(),
                field: String::new(),
                reason: "the text is not fwp1.<kid>.<data>".to_owned(),
            });
        };
        let Some(ring) = self.read_keys(client).await? else {
            return Ok(false);
        };
        if ring.current_kid() == kid {
            return Ok(false);
        }
        Ok(ring.by_kid(kid).is_some())
    }

    /// Re-seals `sealed` under the client's current key when it was encrypted under an older key
    /// still present in the ring.
    ///
    /// Returns:
    /// - `Ok(Some(new_sealed))` when re-sealed under the current key.
    /// - `Ok(None)` when already sealed under the current key, or when the client/key is erased
    ///   (nothing to re-seal).
    ///
    /// # Errors
    ///
    /// - [`ProtectError::UnknownField`] if `field` was not declared on this protector.
    /// - [`ProtectError::Malformed`] if `sealed` is malformed or fails authentication.
    /// - [`ProtectError::Unavailable`] if the secret store or key ring cannot be read.
    pub async fn re_seal(
        &self,
        ctx: &Context,
        field: &ProtectedField,
        sealed: &str,
    ) -> Result<Option<String>, ProtectError> {
        self.check_field(field)?;
        let client = ctx.client();
        let Some((kid, data)) = parse_sealed(sealed) else {
            let err = self.malformed(client, field, "the text is not fwp1.<kid>.<data>");
            self.count(OP_OPEN, outcome_of(&err));
            return Err(err);
        };
        let Some(ring) = self.read_keys(client).await? else {
            return Ok(None);
        };
        let Some(current) = ring.current() else {
            return Ok(None);
        };
        if current.kid == kid {
            return Ok(None);
        }
        let Some(old_key) = ring.by_kid(kid) else {
            return Ok(None);
        };
        let Some(plain_bytes) = open_data(old_key, client.as_str(), field.label(), &data) else {
            let err = self.malformed(
                client,
                field,
                "the text does not open for this client and field under its key",
            );
            self.count(OP_OPEN, outcome_of(&err));
            return Err(err);
        };
        let plaintext = match String::from_utf8(plain_bytes.to_vec()) {
            Ok(s) => s,
            Err(_) => {
                let err = self.malformed(client, field, "the opened value is not UTF-8");
                self.count(OP_OPEN, outcome_of(&err));
                return Err(err);
            }
        };
        self.count(OP_OPEN, "ok");

        let nonce = generate_nonce().map_err(|reason| unavailable(client, reason))?;
        let re_sealed = seal_text(
            current,
            client.as_str(),
            field.label(),
            nonce,
            plaintext.as_bytes(),
        )
        .map_err(|reason| unavailable(client, reason));
        self.count_result(OP_SEAL, &re_sealed);
        re_sealed.map(Some)
    }

    fn check_field(&self, field: &ProtectedField) -> Result<(), ProtectError> {
        match self.inner.fields.get(field.label()) {
            Some(registered) if registered.ptr_eq(field) => Ok(()),
            _ => Err(ProtectError::UnknownField(field.label().to_owned())),
        }
    }

    fn count(&self, op: &str, outcome: &str) {
        if let Ok(series) = self.inner.ops.labels(&[op, outcome]) {
            series.inc();
        }
    }

    fn count_result<T>(&self, op: &str, res: &Result<T, ProtectError>) {
        match res {
            Ok(_) => self.count(op, "ok"),
            Err(err) => self.count(op, outcome_of(err)),
        }
    }

    fn malformed(&self, client: &ClientId, field: &ProtectedField, reason: &str) -> ProtectError {
        error!(
            client = %client,
            field = %field.label(),
            reason = %reason,
            "protect: a stored text is not a sealed text of this field and client"
        );
        ProtectError::Malformed {
            client: client.as_str().to_owned(),
            field: field.label().to_owned(),
            reason: reason.to_owned(),
        }
    }

    async fn keys(&self, client: &ClientId) -> Result<ClientKeys, ProtectError> {
        let res = self
            .inner
            .resolver
            .resolve(client, self.inner.key_ref.as_secret_ref())
            .await
            .map_err(|err| {
                unavailable(client, format!("the secret store could not be read: {err}"))
            })?;

        match res {
            SecretResult::NotFound => Ok(ClientKeys::None),
            SecretResult::Refused { reason } => Err(unavailable(
                client,
                format!("the secret store refused the key's secret ({reason})"),
            )),
            SecretResult::Found(secret) => match parse_secret(secret.expose()) {
                Ok(ParsedSecret::Erased { at }) => Ok(ClientKeys::Erased { at }),
                Ok(ParsedSecret::Ring(ring)) => Ok(ClientKeys::Ring(ring)),
                Err(err) => {
                    error!(
                        client = %client,
                        secret = %self.inner.key_ref,
                        reason = %err,
                        "protect: the secret of a client's data key is neither a key ring nor an erasure marker"
                    );
                    Ok(ClientKeys::Broken)
                }
            },
        }
    }

    async fn read_keys(&self, client: &ClientId) -> Result<Option<KeyRing>, ProtectError> {
        match self.keys(client).await? {
            ClientKeys::Ring(ring) => Ok(Some(ring)),
            ClientKeys::None | ClientKeys::Erased { .. } => Ok(None),
            ClientKeys::Broken => Err(unavailable(client, "the key ring cannot be read")),
        }
    }

    async fn write_keys(&self, client: &ClientId) -> Result<(KeyRing, bool), ProtectError> {
        match self.keys(client).await? {
            ClientKeys::Ring(ring) => return Ok((ring, false)),
            ClientKeys::Erased { .. } => {
                return Err(ProtectError::Erased {
                    client: client.as_str().to_owned(),
                });
            }
            ClientKeys::Broken => {
                return Err(unavailable(client, "the key ring cannot be read"));
            }
            ClientKeys::None => {}
        }

        if !self.inner.writable || self.inner.lock.is_none() {
            return Err(ProtectError::NoKey {
                client: client.as_str().to_owned(),
                secret: self.inner.key_ref.to_string(),
            });
        }
        self.provision_under_lock(client).await
    }

    async fn provision_under_lock(
        &self,
        client: &ClientId,
    ) -> Result<(KeyRing, bool), ProtectError> {
        let Some(lock) = &self.inner.lock else {
            return Err(ProtectError::NoKey {
                client: client.as_str().to_owned(),
                secret: self.inner.key_ref.to_string(),
            });
        };

        let lock_key = LockKey::client(client, &self.inner.lock_name);
        let outcome = lock
            .with_lock(
                &lock_key,
                self.inner.lock_lease,
                self.inner.lock_wait,
                async |lease| {
                    // Evict any stale cache entry and re-check inside the lock.
                    self.inner
                        .resolver
                        .evict(client, self.inner.key_ref.as_secret_ref());
                    match self.keys(client).await? {
                        ClientKeys::Ring(ring) => return Ok((ring, false)),
                        ClientKeys::Erased { .. } => {
                            return Err(ProtectError::Erased {
                                client: client.as_str().to_owned(),
                            });
                        }
                        ClientKeys::Broken => {
                            return Err(unavailable(client, "the key ring cannot be read"));
                        }
                        ClientKeys::None => {}
                    }

                    let fresh =
                        generate_ring_key().map_err(|reason| unavailable(client, reason))?;
                    let fresh_kid = fresh.kid.clone();
                    let ring_text = KeyRing::from_single(fresh).encode();

                    if lease.lost().is_cancelled() {
                        return Err(unavailable(client, "the key's lock was lost"));
                    }

                    let secret_val = SecretValue::new(ring_text);
                    if let Err(err) = self
                        .inner
                        .resolver
                        .put(client, self.inner.key_ref.as_secret_ref(), &secret_val)
                        .await
                    {
                        return Err(map_put_error(client, &self.inner.key_ref, err));
                    }

                    // The store has the last word: read back what the store now holds.
                    let stored = self.keys(client).await?;
                    let ClientKeys::Ring(stored_ring) = stored else {
                        return Err(unavailable(
                            client,
                            "the secret store does not hold the key it was given",
                        ));
                    };
                    let created = stored_ring.current_kid() == fresh_kid;
                    if created {
                        info!(
                            client = %client,
                            kid = %fresh_kid,
                            "protect: created the data key of a client"
                        );
                    }
                    Ok((stored_ring, created))
                },
            )
            .await
            .map_err(|err| {
                unavailable(
                    client,
                    format!("the key's lock or secret store failed: {err}"),
                )
            })?;

        match outcome {
            WithLock::Completed(res) => res,
            WithLock::NotAcquired => {
                Err(unavailable(client, "another replica holds the key's lock"))
            }
            WithLock::Lost(_) => Err(unavailable(client, "the key's lock was lost")),
        }
    }

    async fn seal_impl(
        &self,
        client: &ClientId,
        field: &ProtectedField,
        value: &ProtectedValue,
        explicit_nonce: Option<[u8; NONCE_SIZE]>,
    ) -> Result<String, ProtectError> {
        let (ring, _) = self.write_keys(client).await?;
        let Some(current) = ring.current() else {
            return Err(unavailable(client, "the key ring is empty"));
        };
        let nonce = match explicit_nonce {
            Some(n) => n,
            None => generate_nonce().map_err(|reason| unavailable(client, reason))?,
        };
        seal_text(
            current,
            client.as_str(),
            field.label(),
            nonce,
            value.reveal().as_bytes(),
        )
        .map_err(|reason| unavailable(client, reason))
    }

    async fn open_impl(
        &self,
        client: &ClientId,
        field: &ProtectedField,
        sealed: &str,
    ) -> Result<OpenOutcome, ProtectError> {
        let Some((kid, data)) = parse_sealed(sealed) else {
            return Err(self.malformed(client, field, "the text is not fwp1.<kid>.<data>"));
        };

        match self.keys(client).await? {
            ClientKeys::None => Ok(OpenOutcome::Erased(Erasure::unknown())),
            ClientKeys::Erased { at } => Ok(OpenOutcome::Erased(Erasure::from_optional_at(at))),
            ClientKeys::Broken => Err(unavailable(client, "the key ring cannot be read")),
            ClientKeys::Ring(ring) => {
                let Some(key) = ring.by_kid(kid) else {
                    return Ok(OpenOutcome::Erased(Erasure::unknown()));
                };
                let Some(plain_bytes) = open_data(key, client.as_str(), field.label(), &data)
                else {
                    return Err(self.malformed(
                        client,
                        field,
                        "the text does not open for this client and field under its key",
                    ));
                };
                let plaintext = match String::from_utf8(plain_bytes.to_vec()) {
                    Ok(s) => s,
                    Err(_) => {
                        return Err(self.malformed(client, field, "the opened value is not UTF-8"));
                    }
                };
                Ok(OpenOutcome::Plain(ProtectedValue::new(plaintext)))
            }
        }
    }
}

fn unavailable(client: &ClientId, reason: impl Into<String>) -> ProtectError {
    ProtectError::Unavailable {
        client: client.as_str().to_owned(),
        reason: reason.into(),
    }
}

fn map_put_error(client: &ClientId, key_ref: &KeyRef, err: SecretStoreError) -> ProtectError {
    match err {
        SecretStoreError::ReadOnly(_) => ProtectError::NoKey {
            client: client.as_str().to_owned(),
            secret: key_ref.to_string(),
        },
        SecretStoreError::InvalidName(_)
        | SecretStoreError::NoStore
        | SecretStoreError::UnknownStore(_)
        | SecretStoreError::Store(_)
        | SecretStoreError::EmptyValue => {
            unavailable(client, format!("the new key could not be stored: {err}"))
        }
    }
}

fn outcome_of(err: &ProtectError) -> &'static str {
    match err {
        ProtectError::Erased { .. } => "erased",
        ProtectError::NoKey { .. } => "no_key",
        ProtectError::Malformed { .. } => "malformed",
        ProtectError::Unavailable { .. }
        | ProtectError::InvalidArgument(_)
        | ProtectError::UnknownField(_)
        | ProtectError::ReadOnlySecretStore { .. } => "unavailable",
    }
}
