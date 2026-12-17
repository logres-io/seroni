//! Integration tests for `seroni-secrets` (refs, env, file, cache, stale-if-error, eviction).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::HashMap;
use std::fs;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use jiff::Timestamp;
use seroni_core::config::Environment;
use seroni_core::{AppBuilder, AppName, Boot, BoxFuture, ClientId, Clock};
use seroni_secrets::{
    CachePolicy, CachedSecretStore, EnvStoreFactory, FileStoreFactory, MemorySecretStore,
    MemoryStoreFactory, SecretRef, SecretResult, SecretStore, SecretStoreError, SecretValue,
    SecretsModule, SecretsResolver,
};
use tempfile::tempdir;

#[derive(Debug)]
struct ManualClock(Mutex<Timestamp>);
impl Clock for ManualClock {
    fn now(&self) -> Timestamp {
        *self.0.lock().unwrap()
    }
}

struct CountingStore {
    calls: AtomicUsize,
    fail: AtomicBool,
    val: Mutex<String>,
}

impl SecretStore for CountingStore {
    fn find<'a>(
        &'a self,
        _client: &'a ClientId,
        _name: &'a str,
    ) -> BoxFuture<'a, Result<SecretResult, SecretStoreError>> {
        Box::pin(async move {
            self.calls.fetch_add(1, Ordering::SeqCst);
            if self.fail.load(Ordering::SeqCst) {
                return Err(SecretStoreError::Store("boom".to_owned()));
            }
            let s = self.val.lock().unwrap().clone();
            Ok(SecretResult::Found(SecretValue::new(s)))
        })
    }
}

#[tokio::test]
async fn ref_parsing_env_file_and_cache() {
    let r = SecretRef::parse("stripe-key").unwrap();
    assert_eq!(r.store(), None);
    assert_eq!(r.name(), "stripe-key");
    let r2 = SecretRef::parse("vault:api-token").unwrap();
    assert_eq!(r2.store(), Some("vault"));
    assert_eq!(r2.name(), "api-token");
    assert!(SecretRef::parse(":bad").is_err());
    assert!(SecretRef::parse("../etc").is_err());

    let dir = tempdir().unwrap();
    let client_dir = dir.path().join("acme");
    fs::create_dir_all(&client_dir).unwrap();
    fs::write(client_dir.join("webhook-secret"), "shh-value\n").unwrap();
    fs::write(client_dir.join("empty"), "\n").unwrap();

    let mut env_map = HashMap::new();
    env_map.insert(
        "CLIENT_SECRET_ACME__API_KEY".to_owned(),
        "env-secret".to_owned(),
    );

    let mut builder = AppBuilder::new(AppName::of("test"));
    let _decl = builder.module(SecretsModule);
    let resolver_slot: Arc<Mutex<Option<SecretsResolver>>> = Arc::new(Mutex::new(None));
    let slot_clone = Arc::clone(&resolver_slot);
    let dir_path = dir.path().to_path_buf();
    let _running = builder
        .configure()
        .await
        .unwrap()
        .build(async move |boot: &mut Boot| {
            let resolver = SecretsResolver::builder()
                .store(
                    "env",
                    EnvStoreFactory::new("CLIENT_SECRET_").with_map(env_map),
                )
                .store(
                    "files",
                    FileStoreFactory::new(&dir_path).with_cache(CachePolicy::no_cache()),
                )
                .default_store("files")
                .build(boot)?;
            *slot_clone.lock().unwrap() = Some(resolver);
            Ok(())
        })
        .await
        .unwrap();
    let resolver = resolver_slot.lock().unwrap().clone().unwrap();

    let acme = ClientId::try_from("acme").unwrap();
    let found = resolver
        .resolve(&acme, &SecretRef::parse("webhook-secret").unwrap())
        .await
        .unwrap();
    assert_eq!(found, SecretResult::Found(SecretValue::new("shh-value")));
    assert_eq!(
        format!("{:?}", SecretValue::new("shh-value")),
        "SecretValue([REDACTED])"
    );

    let empty = resolver
        .resolve(&acme, &SecretRef::parse("empty").unwrap())
        .await
        .unwrap();
    assert_eq!(empty, SecretResult::NotFound);

    let from_env = resolver
        .resolve(&acme, &SecretRef::parse("env:api-key").unwrap())
        .await
        .unwrap();
    assert_eq!(
        from_env,
        SecretResult::Found(SecretValue::new("env-secret"))
    );

    // Cached store: TTL hit, stale-if-error fallback, and explicit eviction.
    let start: Timestamp = "2026-10-18T12:00:00Z".parse().unwrap();
    let clock = Arc::new(ManualClock(Mutex::new(start)));
    let inner = Arc::new(CountingStore {
        calls: AtomicUsize::new(0),
        fail: AtomicBool::new(false),
        val: Mutex::new("v1".to_owned()),
    });
    let cached = CachedSecretStore::wrap(
        inner.clone(),
        CachePolicy {
            ttl: Duration::from_secs(60),
            max_entries: 100,
            stale_if_error: Duration::from_secs(300),
        },
        clock.clone(),
    )
    .unwrap();

    assert_eq!(
        cached.find(&acme, "tok").await.unwrap(),
        SecretResult::Found(SecretValue::new("v1"))
    );
    assert_eq!(
        cached.find(&acme, "tok").await.unwrap(),
        SecretResult::Found(SecretValue::new("v1"))
    );
    assert_eq!(inner.calls.load(Ordering::SeqCst), 1);

    // Past TTL, store fails -> stale value served.
    *clock.0.lock().unwrap() = start + jiff::SignedDuration::from_secs(90);
    inner.fail.store(true, Ordering::SeqCst);
    assert_eq!(
        cached.find(&acme, "tok").await.unwrap(),
        SecretResult::Found(SecretValue::new("v1"))
    );

    // Store recovers and returns v2 after eviction.
    inner.fail.store(false, Ordering::SeqCst);
    *inner.val.lock().unwrap() = "v2".to_owned();
    cached.evict(&acme, "tok");
    assert_eq!(
        cached.find(&acme, "tok").await.unwrap(),
        SecretResult::Found(SecretValue::new("v2"))
    );
}

#[tokio::test]
async fn put_cache_invalidation_and_readonly_stores() {
    let dir = tempdir().unwrap();
    let mem = Arc::new(MemorySecretStore::new());
    let mem_for_boot = Arc::clone(&mem);
    let dir_path = dir.path().to_path_buf();

    let mut builder = AppBuilder::new(AppName::of("test-put"));
    let _decl = builder.module(SecretsModule);
    let resolver_slot: Arc<Mutex<Option<SecretsResolver>>> = Arc::new(Mutex::new(None));
    let slot_clone = Arc::clone(&resolver_slot);
    let _running = builder
        .configure()
        .await
        .unwrap()
        .build(async move |boot: &mut Boot| {
            let resolver = SecretsResolver::builder()
                .store(
                    "mem",
                    MemoryStoreFactory::new(mem_for_boot).with_cache(CachePolicy {
                        ttl: Duration::from_secs(300),
                        max_entries: 100,
                        stale_if_error: Duration::from_secs(60),
                    }),
                )
                .store(
                    "env",
                    EnvStoreFactory::new("CLIENT_SECRET_").with_map(HashMap::new()),
                )
                .store(
                    "files",
                    FileStoreFactory::new(&dir_path).with_cache(CachePolicy::no_cache()),
                )
                .default_store("mem")
                .build(boot)?;
            *slot_clone.lock().unwrap() = Some(resolver);
            Ok(())
        })
        .await
        .unwrap();
    let resolver = resolver_slot.lock().unwrap().clone().unwrap();

    let acme = ClientId::try_from("acme").unwrap();
    let data_key = SecretRef::parse("data-key").unwrap();
    let env_ref = SecretRef::parse("env:api-key").unwrap();
    let file_ref = SecretRef::parse("files:api-key").unwrap();

    assert!(resolver.is_writable(&data_key).unwrap());
    assert!(!resolver.is_writable(&env_ref).unwrap());
    assert!(!resolver.is_writable(&file_ref).unwrap());

    // Initially absent, then write via put, read back (populates cache), overwrite via put -> cache invalidated immediately.
    assert_eq!(
        resolver.resolve(&acme, &data_key).await.unwrap(),
        SecretResult::NotFound
    );
    resolver
        .put(&acme, &data_key, &SecretValue::new("ring-v1"))
        .await
        .unwrap();
    assert_eq!(
        resolver.resolve(&acme, &data_key).await.unwrap(),
        SecretResult::Found(SecretValue::new("ring-v1"))
    );
    assert_eq!(
        mem.lookup(&acme, "data-key"),
        Some(SecretValue::new("ring-v1"))
    );

    // Overwrite through resolver while cache entry is still fresh.
    resolver
        .put(&acme, &data_key, &SecretValue::new("ring-v2"))
        .await
        .unwrap();
    assert_eq!(
        resolver.resolve(&acme, &data_key).await.unwrap(),
        SecretResult::Found(SecretValue::new("ring-v2"))
    );

    // Empty value is refused.
    let err = resolver
        .put(&acme, &data_key, &SecretValue::new(""))
        .await
        .unwrap_err();
    assert!(matches!(err, SecretStoreError::EmptyValue));

    // Read-only stores refuse put with ReadOnly.
    let err = resolver
        .put(&acme, &env_ref, &SecretValue::new("v"))
        .await
        .unwrap_err();
    assert!(matches!(err, SecretStoreError::ReadOnly(_)));

    let err = resolver
        .put(&acme, &file_ref, &SecretValue::new("v"))
        .await
        .unwrap_err();
    assert!(matches!(err, SecretStoreError::ReadOnly(_)));
}

#[tokio::test]
async fn memory_store_factory_refuses_production_env() {
    let mem = Arc::new(MemorySecretStore::new());
    let mut builder = AppBuilder::new(AppName::of("prod-check"))
        .environment(Environment::from_pairs([("APP_ENV", "production")]));
    let _decl = builder.module(SecretsModule);
    let err = builder
        .configure()
        .await
        .unwrap()
        .build(async move |boot: &mut Boot| {
            let _ = SecretsResolver::builder()
                .store("mem", MemoryStoreFactory::new(mem))
                .build(boot)?;
            Ok(())
        })
        .await
        .unwrap_err();
    let msg = err.to_string();
    assert!(
        msg.contains("local or test"),
        "expected env guard error, got: {msg}"
    );
}
