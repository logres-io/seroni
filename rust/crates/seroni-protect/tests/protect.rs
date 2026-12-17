//! Unit and integration tests for `seroni-protect` covering lifecycle, lock-protected concurrent
//! provisioning, key rotation and re-sealing, crypto-shredding/erasure, tampering and isolation,
//! `ProtectedValue` redaction, startup validation, and metrics.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::HashMap;
use std::io::Error as IoError;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use jiff::{SignedDuration, Timestamp};
use serde::Serialize;
use seroni_core::config::Environment;
use seroni_core::metrics::Metrics;
use seroni_core::{
    AppBuilder, AppName, Boot, BoxFuture, ClientId, Context, FixedClock, ManualClock,
};
use seroni_locks::{
    LeaseLength, Lock, LockKey, LockName, LockStore, LockStoreError, Locks, MaxWait,
    MemoryLockStore,
};
use seroni_protect::{
    DEFAULT_KEY_NAME, ERASURE_WAIT, Erasure, KeyRef, KeyRing, OpenOutcome, ProtectError,
    ProtectModule, ProtectedField, ProtectedValue, Protector, REDACTED, format_erasure_marker,
    is_valid_label,
};
use seroni_secrets::{
    CachePolicy, EnvStoreFactory, MemorySecretStore, MemoryStoreFactory, SecretResult, SecretStore,
    SecretStoreError, SecretValue, SecretsModule, SecretsResolver,
};
use tokio::time::sleep;

fn ts(s: &str) -> Timestamp {
    s.parse().unwrap()
}

fn client(id: &str) -> ClientId {
    ClientId::new(id).unwrap()
}

struct TestRig {
    protector: Protector,
    secrets: Arc<MemorySecretStore>,
    clock: Arc<ManualClock>,
    metrics: Metrics,
}

async fn make_rig(fields: Vec<ProtectedField>) -> TestRig {
    let secrets = Arc::new(MemorySecretStore::new());
    let locks = Arc::new(MemoryLockStore::new());
    let clock = Arc::new(ManualClock::starting_at(ts("2026-12-03T10:15:30.789Z")));

    let mut app = AppBuilder::new(AppName::of("protect-test"));
    let _sec = app.module(SecretsModule);
    let _prot = app.module(ProtectModule);

    let holder: Arc<Mutex<Option<(Protector, Metrics)>>> = Arc::new(Mutex::new(None));
    let holder_clone = Arc::clone(&holder);
    let secrets_clone = Arc::clone(&secrets);

    app.clock(Arc::clone(&clock) as Arc<dyn seroni_core::Clock>)
        .configure()
        .await
        .unwrap()
        .build(async move |boot: &mut Boot| {
            let resolver = SecretsResolver::builder()
                .store(
                    "mem",
                    MemoryStoreFactory::new(secrets_clone)
                        .with_cache(CachePolicy::default_policy()),
                )
                .build(boot)?;
            let protector = Protector::builder(resolver)
                .fields(fields)
                .memory_lock(locks)
                .build(boot)?;
            *holder_clone.lock().unwrap() = Some((protector, boot.metrics().clone()));
            Ok(())
        })
        .await
        .unwrap();

    let (protector, metrics) = holder.lock().unwrap().take().unwrap();
    TestRig {
        protector,
        secrets,
        clock,
        metrics,
    }
}

fn metric_value(metrics: &Metrics, op: &str, outcome: &str) -> f64 {
    let snap = metrics.snapshot();
    for fam in snap.families() {
        if fam.name == "fw_protect_operations_total" {
            for sample in &fam.samples {
                if sample.label_values == [op, outcome] {
                    return sample.value;
                }
            }
        }
    }
    0.0
}

#[test]
fn protected_value_redacts_everywhere_and_compares_constant_time() {
    let secret_text = "8001015009087-SENSITIVE";
    let val = ProtectedValue::new(secret_text);

    assert_eq!(format!("{val}"), REDACTED);
    assert_eq!(format!("{val:?}"), REDACTED);
    assert_eq!(format!("{val:#?}"), REDACTED);
    assert_eq!(val.to_string(), "[protected]");
    assert_eq!(val.reveal(), secret_text);
    assert!(!val.is_empty());

    #[derive(Debug, Serialize)]
    struct Customer {
        id: &'static str,
        #[serde(skip)]
        identity_number: ProtectedValue,
    }

    let c = Customer {
        id: "cus_1",
        identity_number: val.clone(),
    };
    let dbg = format!("{c:?}");
    assert!(!dbg.contains(secret_text), "Debug leaked plaintext: {dbg}");
    assert!(
        dbg.contains("[protected]"),
        "Debug missing redaction: {dbg}"
    );

    // With #[serde(skip)] the struct serializes without the protected field.
    assert_eq!(c.identity_number.reveal(), secret_text);
    let json = serde_json::to_string(&c).unwrap();
    assert!(!json.contains(secret_text));
    assert!(!json.contains("identity_number"));

    // Constant-time equality.
    assert_eq!(val, ProtectedValue::new(secret_text));
    assert!(val.ct_eq(&ProtectedValue::new(secret_text)));
    assert_ne!(val, ProtectedValue::new("8001015009088-SENSITIVE"));
    assert_ne!(val, ProtectedValue::new(""));
    assert!(ProtectedValue::new("").is_empty());
}

#[test]
fn field_label_validation_and_key_ref_defaults() {
    assert!(is_valid_label("customer.identity-number"));
    assert!(is_valid_label("bank-2.account-number.v2"));
    assert!(!is_valid_label(""));
    assert!(!is_valid_label("single"));
    assert!(!is_valid_label("Customer.email"));
    assert!(!is_valid_label("customer.email."));
    assert!(!is_valid_label(".customer.email"));
    assert!(!is_valid_label("customer.email_1"));
    let exact_100 = format!("a.{}", "b".repeat(98));
    assert_eq!(exact_100.len(), 100);
    assert!(is_valid_label(&exact_100));
    let over_100 = format!("a.{}", "b".repeat(99));
    assert!(!is_valid_label(&over_100));

    let def = KeyRef::default();
    assert_eq!(def.name(), DEFAULT_KEY_NAME);
    assert_eq!(def.store(), None);
    assert_eq!(def.to_string(), "data-key");

    let custom = KeyRef::parse("vault:client-key").unwrap();
    assert_eq!(custom.store(), Some("vault"));
    assert_eq!(custom.name(), "client-key");
    assert!(KeyRef::parse(":bad").is_err());
}

#[tokio::test]
async fn lifecycle_auto_provisions_on_first_seal_and_opens() {
    let id_field = ProtectedField::new("customer.identity-number");
    let email_field =
        ProtectedField::new("customer.email").with_normalise(|s| s.trim().to_lowercase());

    let rig = make_rig(vec![id_field.clone(), email_field.clone()]).await;
    let acme = client("acme");
    let ctx = Context::new(acme.clone());

    assert!(rig.secrets.lookup(&acme, DEFAULT_KEY_NAME).is_none());

    // First seal auto-provisions the client key under lock.
    let sealed_1 = rig
        .protector
        .seal(&ctx, &id_field, &ProtectedValue::new("8001015009087"))
        .await
        .unwrap();
    let sealed_2 = rig
        .protector
        .seal(&ctx, &id_field, &ProtectedValue::new("8001015009087"))
        .await
        .unwrap();
    // Random nonce guarantees distinct ciphertexts for identical plaintext.
    assert_ne!(sealed_1, sealed_2);

    let stored = rig.secrets.lookup(&acme, DEFAULT_KEY_NAME).unwrap();
    let ring = KeyRing::parse(stored.expose()).unwrap();
    assert_eq!(ring.len(), 1);
    assert_eq!(ring.current_kid().len(), 12);

    let opened = rig
        .protector
        .open(&ctx, &id_field, &sealed_1)
        .await
        .unwrap();
    assert_eq!(
        opened,
        OpenOutcome::Plain(ProtectedValue::new("8001015009087"))
    );

    // Normalisation affects index/search_values, NOT seal/open.
    let raw_email = "  Zoe@Example.COM ";
    let sealed_email = rig
        .protector
        .seal(&ctx, &email_field, &ProtectedValue::new(raw_email))
        .await
        .unwrap();
    let opened_email = rig
        .protector
        .open(&ctx, &email_field, &sealed_email)
        .await
        .unwrap();
    assert_eq!(
        opened_email.plain().unwrap().reveal(),
        raw_email,
        "sealing must preserve exact un-normalised plaintext"
    );

    let idx_raw = rig
        .protector
        .index(&ctx, &email_field, &ProtectedValue::new(raw_email))
        .await
        .unwrap();
    let idx_clean = rig
        .protector
        .index(&ctx, &email_field, &ProtectedValue::new("zoe@example.com"))
        .await
        .unwrap();
    assert_eq!(idx_raw, idx_clean);

    let search = rig
        .protector
        .search_values(&ctx, &email_field, &ProtectedValue::new("ZOE@EXAMPLE.COM"))
        .await
        .unwrap();
    assert_eq!(search, vec![idx_raw]);

    assert_eq!(metric_value(&rig.metrics, "seal", "ok"), 3.0);
    assert_eq!(metric_value(&rig.metrics, "open", "ok"), 2.0);
    assert_eq!(metric_value(&rig.metrics, "index", "ok"), 3.0);
}

struct CountingWritableStore {
    inner: MemorySecretStore,
    puts: AtomicUsize,
}

impl CountingWritableStore {
    fn new() -> Self {
        Self {
            inner: MemorySecretStore::new(),
            puts: AtomicUsize::new(0),
        }
    }
}

impl SecretStore for CountingWritableStore {
    fn find<'a>(
        &'a self,
        client: &'a ClientId,
        name: &'a str,
    ) -> BoxFuture<'a, Result<SecretResult, SecretStoreError>> {
        self.inner.find(client, name)
    }

    fn is_writable(&self) -> bool {
        true
    }

    fn put<'a>(
        &'a self,
        client: &'a ClientId,
        name: &'a str,
        value: &'a SecretValue,
    ) -> BoxFuture<'a, Result<(), SecretStoreError>> {
        Box::pin(async move {
            // Slight yield to widen the race window if locking were missing.
            sleep(Duration::from_millis(15)).await;
            self.puts.fetch_add(1, Ordering::SeqCst);
            self.inner.put(client, name, value).await
        })
    }
}

#[tokio::test]
async fn concurrent_first_write_creates_only_one_key_under_lock() {
    let field = ProtectedField::new("customer.identity-number");
    let store = Arc::new(CountingWritableStore::new());
    let lock_store = Arc::new(MemoryLockStore::new());

    let mut app = AppBuilder::new(AppName::of("concurrent-test"));
    let _sec = app.module(SecretsModule);
    let _prot = app.module(ProtectModule);

    let holder: Arc<Mutex<Option<Protector>>> = Arc::new(Mutex::new(None));
    let holder_clone = Arc::clone(&holder);
    let store_clone = Arc::clone(&store);
    let field_clone = field.clone();

    app.configure()
        .await
        .unwrap()
        .build(async move |boot: &mut Boot| {
            let resolver = SecretsResolver::builder()
                .instance("counting", store_clone)
                .build(boot)?;
            let protector = Protector::builder(resolver)
                .field(field_clone)
                .memory_lock(lock_store)
                .build(boot)?;
            *holder_clone.lock().unwrap() = Some(protector);
            Ok(())
        })
        .await
        .unwrap();

    let protector = holder.lock().unwrap().take().unwrap();
    let acme = client("acme");

    let mut handles = Vec::new();
    for i in 0..8 {
        let p = protector.clone();
        let f = field.clone();
        let ctx = Context::new(acme.clone());
        handles.push(tokio::spawn(async move {
            let plain = format!("secret-{i}");
            let sealed = p
                .seal(&ctx, &f, &ProtectedValue::new(&plain))
                .await
                .unwrap();
            (plain, sealed)
        }));
    }

    let mut results = Vec::new();
    for h in handles {
        results.push(h.await.unwrap());
    }

    // Lock guarantees only a single Put ever happened.
    assert_eq!(store.puts.load(Ordering::SeqCst), 1);

    let ctx = Context::new(acme);
    for (plain, sealed) in results {
        let opened = protector.open(&ctx, &field, &sealed).await.unwrap();
        assert_eq!(opened, OpenOutcome::Plain(ProtectedValue::new(plain)));
    }
}

#[tokio::test]
async fn rotation_needs_reseal_re_seal_and_key_retirement() {
    let field = ProtectedField::new("customer.identity-number");
    let rig = make_rig(vec![field.clone()]).await;
    let acme = client("acme");
    let ctx = Context::new(acme.clone());

    let k1 = "k1:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
    let k2 = "k2:QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8";

    rig.secrets.set(&acme, DEFAULT_KEY_NAME, k1);
    let sealed_k1 = rig
        .protector
        .seal(&ctx, &field, &ProtectedValue::new("8001015009087"))
        .await
        .unwrap();
    assert!(sealed_k1.starts_with("fwp1.k1."));
    let idx_k1 = rig
        .protector
        .index(&ctx, &field, &ProtectedValue::new("8001015009087"))
        .await
        .unwrap();

    assert!(!rig.protector.needs_reseal(&ctx, &sealed_k1).await.unwrap());
    assert_eq!(
        rig.protector
            .re_seal(&ctx, &field, &sealed_k1)
            .await
            .unwrap(),
        None
    );

    // Rotate: prepend k2 ahead of k1 and advance clock past cache TTL (5m) so replica sees new ring.
    rig.secrets
        .set(&acme, DEFAULT_KEY_NAME, format!("{k2},{k1}"));
    rig.clock.advance(SignedDuration::from_mins(6));

    // Old ciphertext still opens.
    assert_eq!(
        rig.protector.open(&ctx, &field, &sealed_k1).await.unwrap(),
        OpenOutcome::Plain(ProtectedValue::new("8001015009087"))
    );

    // Search values include both k2 (first) and k1 (second).
    let search = rig
        .protector
        .search_values(&ctx, &field, &ProtectedValue::new("8001015009087"))
        .await
        .unwrap();
    assert_eq!(search.len(), 2);
    assert!(search[0].starts_with("k2."));
    assert_eq!(search[1], idx_k1);

    // Rotation sweep detects old ciphertext and re-seals under k2.
    assert!(rig.protector.needs_reseal(&ctx, &sealed_k1).await.unwrap());
    let resealed = rig
        .protector
        .re_seal(&ctx, &field, &sealed_k1)
        .await
        .unwrap()
        .expect("old ciphertext should be re-sealed under k2");
    assert!(resealed.starts_with("fwp1.k2."));
    assert!(!rig.protector.needs_reseal(&ctx, &resealed).await.unwrap());
    assert_eq!(
        rig.protector
            .re_seal(&ctx, &field, &resealed)
            .await
            .unwrap(),
        None
    );

    // Retire k1 from ring: k1 ciphertext reads as Erased, k2 ciphertext still opens.
    rig.secrets.set(&acme, DEFAULT_KEY_NAME, k2);
    rig.clock.advance(SignedDuration::from_mins(6));

    assert_eq!(
        rig.protector.open(&ctx, &field, &sealed_k1).await.unwrap(),
        OpenOutcome::Erased(Erasure::unknown())
    );
    assert!(!rig.protector.needs_reseal(&ctx, &sealed_k1).await.unwrap());
    assert_eq!(
        rig.protector
            .re_seal(&ctx, &field, &sealed_k1)
            .await
            .unwrap(),
        None
    );
    assert_eq!(
        rig.protector.open(&ctx, &field, &resealed).await.unwrap(),
        OpenOutcome::Plain(ProtectedValue::new("8001015009087"))
    );
}

#[tokio::test]
async fn destroy_crypto_shreds_is_idempotent_and_refuses_writes() {
    let field = ProtectedField::new("customer.identity-number");
    let rig = make_rig(vec![field.clone()]).await;
    let acme = client("acme");
    let ctx = Context::new(acme.clone());

    let sealed = rig
        .protector
        .seal(&ctx, &field, &ProtectedValue::new("8001015009087"))
        .await
        .unwrap();

    // Destroy with default 30-day complete_after.
    let erased = rig.protector.destroy(&ctx, None).await.unwrap();
    let expected_at = ts("2026-12-03T10:15:30Z");
    let expected_complete = expected_at.checked_add(ERASURE_WAIT).unwrap();
    assert_eq!(erased.at, Some(expected_at));
    assert_eq!(erased.complete_after, Some(expected_complete));
    assert!(!erased.already);

    // Secret store now holds the exact marker.
    let marker = rig.secrets.lookup(&acme, DEFAULT_KEY_NAME).unwrap();
    assert_eq!(marker.expose(), "erased:2026-12-03T10:15:30Z");
    assert_eq!(
        format_erasure_marker(expected_at),
        "erased:2026-12-03T10:15:30Z"
    );

    // Open immediately returns Erased with the erasure instants (cache was evicted on destroy).
    let opened = rig.protector.open(&ctx, &field, &sealed).await.unwrap();
    assert_eq!(
        opened,
        OpenOutcome::Erased(Erasure {
            at: Some(expected_at),
            complete_after: Some(expected_complete),
            already: false,
        })
    );

    // Seal, index, and provision all refuse with ProtectError::Erased.
    assert!(matches!(
        rig.protector
            .seal(&ctx, &field, &ProtectedValue::new("new"))
            .await,
        Err(ProtectError::Erased { .. })
    ));
    assert!(matches!(
        rig.protector
            .index(&ctx, &field, &ProtectedValue::new("new"))
            .await,
        Err(ProtectError::Erased { .. })
    ));
    assert!(matches!(
        rig.protector.provision(&ctx).await,
        Err(ProtectError::Erased { .. })
    ));

    // Search returns empty vec without creating a key.
    let search = rig
        .protector
        .search_values(&ctx, &field, &ProtectedValue::new("8001015009087"))
        .await
        .unwrap();
    assert!(search.is_empty());

    // Calling destroy again later is idempotent and preserves the first instant.
    rig.clock.advance(SignedDuration::from_hours(48));
    let again = rig.protector.destroy(&ctx, None).await.unwrap();
    assert_eq!(again.at, Some(expected_at));
    assert_eq!(again.complete_after, Some(expected_complete));
    assert!(again.already);

    // A client that never had a key gets marked on destroy with explicit complete_after too.
    let never = client("never-written");
    let never_ctx = Context::new(never.clone());
    let custom_done = ts("2027-02-01T00:00:00Z");
    let never_erased = rig
        .protector
        .destroy(&never_ctx, Some(custom_done))
        .await
        .unwrap();
    assert_eq!(never_erased.at, Some(ts("2026-12-05T10:15:30Z")));
    assert_eq!(never_erased.complete_after, Some(custom_done));
    assert!(!never_erased.already);

    // Hand-written marker without instant gets stamped on destroy.
    let manual = client("manual-erased");
    let manual_ctx = Context::new(manual.clone());
    rig.secrets.set(&manual, DEFAULT_KEY_NAME, "erased:");
    let stamped = rig.protector.destroy(&manual_ctx, None).await.unwrap();
    assert!(!stamped.already);
    assert_eq!(stamped.at, Some(ts("2026-12-05T10:15:30Z")));

    // Erasure JSON serialization uses camelCase `at` and `completeAfter`.
    let json = serde_json::to_string(&erased).unwrap();
    assert!(json.contains("\"at\":\"2026-12-03T10:15:30Z\""), "{json}");
    assert!(
        json.contains("\"completeAfter\":\"2027-01-02T10:15:30Z\""),
        "{json}"
    );
}

#[tokio::test]
async fn tampering_cross_client_cross_field_and_unknown_field() {
    let id_field = ProtectedField::new("customer.identity-number");
    let name_field = ProtectedField::new("customer.name");
    let undeclared = ProtectedField::new("customer.secret");
    // Same label, different instance -> must be rejected as UnknownField.
    let duplicate_instance = ProtectedField::new("customer.identity-number");

    let rig = make_rig(vec![id_field.clone(), name_field.clone()]).await;

    let acme = client("acme");
    let globex = client("globex");
    let acme_ctx = Context::new(acme.clone());
    let globex_ctx = Context::new(globex.clone());

    // Give both clients the SAME key ring with the same kid to prove AAD isolates clients.
    let shared_ring = "k1:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
    rig.secrets.set(&acme, DEFAULT_KEY_NAME, shared_ring);
    rig.secrets.set(&globex, DEFAULT_KEY_NAME, shared_ring);

    let sealed = rig
        .protector
        .seal(&acme_ctx, &id_field, &ProtectedValue::new("8001015009087"))
        .await
        .unwrap();

    // Cross-client fails as Malformed.
    assert!(matches!(
        rig.protector.open(&globex_ctx, &id_field, &sealed).await,
        Err(ProtectError::Malformed { .. })
    ));

    // Cross-field fails as Malformed.
    assert!(matches!(
        rig.protector.open(&acme_ctx, &name_field, &sealed).await,
        Err(ProtectError::Malformed { .. })
    ));

    // Tampered ciphertext fails as Malformed.
    let mut chars: Vec<char> = sealed.chars().collect();
    let last = chars.last_mut().unwrap();
    *last = if *last == 'A' { 'B' } else { 'A' };
    let tampered: String = chars.into_iter().collect();
    assert!(matches!(
        rig.protector.open(&acme_ctx, &id_field, &tampered).await,
        Err(ProtectError::Malformed { .. })
    ));

    // Undeclared field and duplicate instance fail as UnknownField without touching metrics.
    assert!(matches!(
        rig.protector
            .seal(&acme_ctx, &undeclared, &ProtectedValue::new("x"))
            .await,
        Err(ProtectError::UnknownField(_))
    ));
    assert!(matches!(
        rig.protector
            .open(&acme_ctx, &duplicate_instance, &sealed)
            .await,
        Err(ProtectError::UnknownField(_))
    ));

    assert_eq!(metric_value(&rig.metrics, "open", "malformed"), 3.0);
}

#[tokio::test]
async fn read_only_store_returns_no_key_and_read_only_on_destroy() {
    let field = ProtectedField::new("customer.identity-number");
    let mut app = AppBuilder::new(AppName::of("readonly-test"));
    let _sec = app.module(SecretsModule);
    let _prot = app.module(ProtectModule);

    let holder: Arc<Mutex<Option<Protector>>> = Arc::new(Mutex::new(None));
    let holder_clone = Arc::clone(&holder);
    let field_clone = field.clone();

    app.configure()
        .await
        .unwrap()
        .build(async move |boot: &mut Boot| {
            let resolver = SecretsResolver::builder()
                .store(
                    "env",
                    EnvStoreFactory::new("CLIENT_SECRET_").with_map(HashMap::new()),
                )
                .build(boot)?;
            // Read-only store does NOT require a lock!
            let protector = Protector::builder(resolver)
                .field(field_clone)
                .build(boot)?;
            *holder_clone.lock().unwrap() = Some(protector);
            Ok(())
        })
        .await
        .unwrap();

    let protector = holder.lock().unwrap().take().unwrap();
    let ctx = Context::new(client("acme"));

    assert!(matches!(
        protector
            .seal(&ctx, &field, &ProtectedValue::new("123"))
            .await,
        Err(ProtectError::NoKey { .. })
    ));
    assert!(matches!(
        protector.destroy(&ctx, None).await,
        Err(ProtectError::ReadOnlySecretStore { .. })
    ));
}

#[tokio::test]
async fn startup_validation_reports_all_problems_and_refuses_memory_lock_in_prod() {
    let dir = tempfile::tempdir().unwrap();
    let mut app = AppBuilder::new(AppName::of("startup-validation"))
        .config_dir(dir.path())
        .environment(Environment::from_pairs([("APP_ENV", "prod")]));
    let _sec = app.module(SecretsModule);
    let _prot = app.module(ProtectModule);

    // Build a custom writable store (since MemoryStoreFactory also refuses prod).
    let custom_store = Arc::new(CountingWritableStore::new());

    let err = app
        .configure()
        .await
        .unwrap()
        .build(async move |boot: &mut Boot| {
            let resolver = SecretsResolver::builder()
                .instance("platform", custom_store)
                .build(boot)?;
            let empty_locks = Locks::builder().build().await?;
            // Combine: bad label, duplicate label, missing default lock, memory lock in prod.
            let _ = Protector::builder(resolver.clone())
                .field(ProtectedField::new("BadLabel"))
                .field(ProtectedField::new("customer.email"))
                .field(ProtectedField::new("customer.email"))
                .locks(&empty_locks)
                .build(boot)?;
            Ok(())
        })
        .await
        .unwrap_err();

    let text = err.to_string();
    assert!(
        text.contains("BadLabel"),
        "missing bad label problem: {text}"
    );
    assert!(
        text.contains("two protected fields"),
        "missing duplicate label problem: {text}"
    );
    assert!(
        text.contains("no default lock store"),
        "missing locks problem: {text}"
    );
    assert!(
        text.contains("needs a lock"),
        "missing writable-without-lock problem: {text}"
    );

    // Separately verify memory lock is explicitly refused in APP_ENV=prod.
    let dir2 = tempfile::tempdir().unwrap();
    let mut app2 = AppBuilder::new(AppName::of("prod-memlock"))
        .config_dir(dir2.path())
        .environment(Environment::from_pairs([("APP_ENV", "prod")]));
    let _sec2 = app2.module(SecretsModule);
    let _prot2 = app2.module(ProtectModule);

    let custom_store2 = Arc::new(CountingWritableStore::new());
    let err2 = app2
        .configure()
        .await
        .unwrap()
        .build(async move |boot: &mut Boot| {
            let resolver = SecretsResolver::builder()
                .instance("platform", custom_store2)
                .build(boot)?;
            let _ = Protector::builder(resolver)
                .field(ProtectedField::new("customer.email"))
                .memory_lock(Arc::new(MemoryLockStore::new()))
                .build(boot)?;
            Ok(())
        })
        .await
        .unwrap_err();
    assert!(
        err2.to_string().contains("APP_ENV is 'prod'"),
        "expected prod memory-lock refusal, got: {err2}"
    );
}

struct RefusingOrFailingStore {
    refuse: AtomicBool,
    fail: AtomicBool,
}

impl SecretStore for RefusingOrFailingStore {
    fn find<'a>(
        &'a self,
        _client: &'a ClientId,
        _name: &'a str,
    ) -> BoxFuture<'a, Result<SecretResult, SecretStoreError>> {
        Box::pin(async move {
            if self.fail.load(Ordering::SeqCst) {
                return Err(SecretStoreError::Store("upstream 503".to_owned()));
            }
            if self.refuse.load(Ordering::SeqCst) {
                return Ok(SecretResult::Refused {
                    reason: "client disallowed".to_owned(),
                });
            }
            Ok(SecretResult::NotFound)
        })
    }

    fn is_writable(&self) -> bool {
        true
    }
}

#[tokio::test]
async fn store_failure_refusal_and_lock_contention_return_unavailable() {
    let field = ProtectedField::new("customer.email");
    let store = Arc::new(RefusingOrFailingStore {
        refuse: AtomicBool::new(true),
        fail: AtomicBool::new(false),
    });

    let mut app = AppBuilder::new(AppName::of("unavail-test"));
    let _sec = app.module(SecretsModule);
    let _prot = app.module(ProtectModule);

    let holder: Arc<Mutex<Option<Protector>>> = Arc::new(Mutex::new(None));
    let holder_clone = Arc::clone(&holder);
    let store_clone = Arc::clone(&store);
    let field_clone = field.clone();
    let lock_store = Arc::new(MemoryLockStore::new());
    let lock_store_clone = Arc::clone(&lock_store);

    app.configure()
        .await
        .unwrap()
        .build(async move |boot: &mut Boot| {
            let resolver = SecretsResolver::builder()
                .instance("flaky", store_clone)
                .build(boot)?;
            let protector = Protector::builder(resolver)
                .field(field_clone)
                .memory_lock(lock_store_clone)
                .lock_wait(MaxWait::new(Duration::from_millis(50)).unwrap())
                .build(boot)?;
            *holder_clone.lock().unwrap() = Some(protector);
            Ok(())
        })
        .await
        .unwrap();

    let protector = holder.lock().unwrap().take().unwrap();
    let acme = client("acme");
    let ctx = Context::new(acme.clone());

    // Refused -> Unavailable (never NoKey, never Erased).
    let err = protector
        .seal(&ctx, &field, &ProtectedValue::new("a@b.c"))
        .await
        .unwrap_err();
    assert!(err.is_unavailable(), "expected Unavailable, got {err:?}");

    // Store error -> Unavailable.
    store.refuse.store(false, Ordering::SeqCst);
    store.fail.store(true, Ordering::SeqCst);
    let err = protector
        .open(
            &ctx,
            &field,
            "fwp1.k1.AAECAwQFBgcICQoL3reHTlwoMIqY_r16WuJrU_e7D-GkJObhKeE1xvY",
        )
        .await
        .unwrap_err();
    assert!(err.is_unavailable(), "expected Unavailable, got {err:?}");

    // Held lock -> NotAcquired -> Unavailable.
    store.fail.store(false, Ordering::SeqCst);
    let lock = Lock::new(lock_store as Arc<dyn LockStore>);
    let lock_key = LockKey::client(&acme, &LockName::parse("fw-protect:data-key").unwrap());
    let _held = lock
        .try_acquire(
            &lock_key,
            LeaseLength::new(Duration::from_secs(10)).unwrap(),
        )
        .await
        .unwrap();
    let err = protector.provision(&ctx).await.unwrap_err();
    assert!(
        err.is_unavailable(),
        "expected Unavailable on lock contention, got {err:?}"
    );
}

#[tokio::test]
async fn corrupt_ring_is_unavailable_and_never_overwritten_except_by_destroy() {
    let field = ProtectedField::new("customer.email");
    let rig = make_rig(vec![field.clone()]).await;
    let acme = client("acme");
    let ctx = Context::new(acme.clone());

    rig.secrets.set(&acme, DEFAULT_KEY_NAME, "not-a-valid-ring");

    assert!(
        rig.protector
            .seal(&ctx, &field, &ProtectedValue::new("a@b.c"))
            .await
            .unwrap_err()
            .is_unavailable()
    );
    assert!(
        rig.protector
            .open(
                &ctx,
                &field,
                "fwp1.k1.AAECAwQFBgcICQoL3reHTlwoMIqY_r16WuJrU_e7D-GkJObhKeE1xvY",
            )
            .await
            .unwrap_err()
            .is_unavailable()
    );
    // Secret was not overwritten by seal.
    assert_eq!(
        rig.secrets
            .lookup(&acme, DEFAULT_KEY_NAME)
            .unwrap()
            .expose(),
        "not-a-valid-ring"
    );

    // Destroy CAN replace a broken ring with the erasure marker.
    let erased = rig.protector.destroy(&ctx, None).await.unwrap();
    assert!(erased.at.is_some());
    assert!(
        rig.secrets
            .lookup(&acme, DEFAULT_KEY_NAME)
            .unwrap()
            .expose()
            .starts_with("erased:")
    );
}

#[tokio::test]
async fn lock_store_error_returns_unavailable() {
    struct BrokenLockStore;
    impl LockStore for BrokenLockStore {
        fn try_acquire<'a>(
            &'a self,
            _key: &'a str,
            _owner: &'a str,
            _lease_ms: i64,
        ) -> BoxFuture<'a, Result<Option<i64>, LockStoreError>> {
            Box::pin(async {
                Err(LockStoreError::unavailable(
                    "db down",
                    IoError::other("connection refused"),
                ))
            })
        }
        fn refresh<'a>(
            &'a self,
            _key: &'a str,
            _owner: &'a str,
            _fence: i64,
            _lease_ms: i64,
        ) -> BoxFuture<'a, Result<bool, LockStoreError>> {
            Box::pin(async { Ok(false) })
        }
        fn release<'a>(
            &'a self,
            _key: &'a str,
            _owner: &'a str,
            _fence: i64,
        ) -> BoxFuture<'a, Result<bool, LockStoreError>> {
            Box::pin(async { Ok(false) })
        }
        fn expire_now<'a>(&'a self, _key: &'a str) -> BoxFuture<'a, Result<(), LockStoreError>> {
            Box::pin(async { Ok(()) })
        }
    }

    let secrets = Arc::new(MemorySecretStore::new());
    let mut app = AppBuilder::new(AppName::of("broken-lock"));
    let _sec = app.module(SecretsModule);
    let _prot = app.module(ProtectModule);

    let holder: Arc<Mutex<Option<Protector>>> = Arc::new(Mutex::new(None));
    let holder_clone = Arc::clone(&holder);

    app.clock(Arc::new(FixedClock::at(ts("2026-12-03T10:15:30Z"))))
        .configure()
        .await
        .unwrap()
        .build(async move |boot: &mut Boot| {
            let resolver = SecretsResolver::builder()
                .store("mem", MemoryStoreFactory::new(secrets))
                .build(boot)?;
            let protector = Protector::builder(resolver)
                .field(ProtectedField::new("customer.email"))
                .lock_store(Arc::new(BrokenLockStore))
                .build(boot)?;
            *holder_clone.lock().unwrap() = Some(protector);
            Ok(())
        })
        .await
        .unwrap();

    let protector = holder.lock().unwrap().take().unwrap();
    let err = protector
        .provision(&Context::new(client("acme")))
        .await
        .unwrap_err();
    assert!(err.is_unavailable(), "expected Unavailable, got {err:?}");
}
