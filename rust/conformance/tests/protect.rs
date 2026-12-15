//! Conformance vector runner for `conformance/protect/` (`seal.json`, `index.json`,
//! `keyrings.json`) per `docs/contracts/data-protection.md`.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use jiff::Timestamp;
use serde::Deserialize;
use seroni_conformance::json;
use seroni_core::metrics::Metrics;
use seroni_core::{AppBuilder, AppName, Boot, ClientId, Context, FixedClock};
use seroni_locks::MemoryLockStore;
use seroni_protect::{
    DEFAULT_KEY_NAME, OpenOutcome, ParsedSecret, ProtectError, ProtectModule, ProtectedField,
    ProtectedValue, Protector, parse_secret,
};
use seroni_secrets::{MemorySecretStore, MemoryStoreFactory, SecretsModule, SecretsResolver};

#[derive(Deserialize)]
struct SealVectors {
    seal: Vec<SealCase>,
    open: Vec<OpenCase>,
}

#[derive(Deserialize)]
struct SealCase {
    name: String,
    ring: String,
    client: String,
    field: String,
    nonce: String,
    plaintext: String,
    sealed: String,
}

#[derive(Deserialize)]
struct OpenCase {
    name: String,
    ring: Option<String>,
    client: String,
    field: String,
    sealed: String,
    expect: OpenExpect,
}

#[derive(Deserialize)]
struct OpenExpect {
    outcome: String,
    plaintext: Option<String>,
}

#[derive(Deserialize)]
struct IndexVectors {
    cases: Vec<IndexCase>,
}

#[derive(Deserialize)]
struct IndexCase {
    name: String,
    ring: String,
    field: String,
    normalised: String,
    values: Vec<String>,
}

#[derive(Deserialize)]
struct KeyringVectors {
    cases: Vec<KeyringCase>,
}

#[derive(Deserialize)]
struct KeyringCase {
    name: String,
    secret: String,
    expect: KeyringExpect,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct KeyringExpect {
    outcome: String,
    #[serde(default)]
    kids: Vec<String>,
    erased_at: Option<String>,
}

async fn build_protector(store: Arc<MemorySecretStore>, fields: Vec<ProtectedField>) -> Protector {
    let mut app = AppBuilder::new(AppName::of("protect-conformance"));
    let _sec = app.module(SecretsModule);
    let _prot = app.module(ProtectModule);

    let holder: Arc<Mutex<Option<Protector>>> = Arc::new(Mutex::new(None));
    let holder_clone = Arc::clone(&holder);
    let clock = Arc::new(FixedClock::at(
        "2026-12-03T10:15:30Z".parse::<Timestamp>().unwrap(),
    ));

    app.clock(clock)
        .configure()
        .await
        .unwrap()
        .build(async move |boot: &mut Boot| {
            let resolver = SecretsResolver::builder()
                .store("mem", MemoryStoreFactory::new(Arc::clone(&store)))
                .build(boot)?;
            let protector = Protector::builder(resolver)
                .fields(fields)
                .memory_lock(Arc::new(MemoryLockStore::new()))
                .build(boot)?;
            *holder_clone.lock().unwrap() = Some(protector);
            Ok(())
        })
        .await
        .unwrap();

    let taken = holder.lock().unwrap().take();
    taken.unwrap()
}

#[tokio::test]
async fn vectors_seal_and_open() {
    let doc: SealVectors = serde_json::from_value(json("protect/seal.json")).unwrap();
    assert!(
        doc.seal.len() >= 8 && doc.open.len() >= 25,
        "vector file lost cases: {} seal, {} open",
        doc.seal.len(),
        doc.open.len()
    );

    let mut fields_by_label: HashMap<String, ProtectedField> = HashMap::new();
    for c in &doc.seal {
        fields_by_label
            .entry(c.field.clone())
            .or_insert_with(|| ProtectedField::new(&c.field));
    }
    for c in &doc.open {
        fields_by_label
            .entry(c.field.clone())
            .or_insert_with(|| ProtectedField::new(&c.field));
    }

    let store = Arc::new(MemorySecretStore::new());
    let protector = build_protector(
        Arc::clone(&store),
        fields_by_label.values().cloned().collect(),
    )
    .await;

    for c in &doc.seal {
        let client = ClientId::new(&c.client).unwrap();
        let ctx = Context::new(client.clone());
        let field = &fields_by_label[&c.field];
        let nonce_vec = hex::decode(&c.nonce).unwrap();
        let nonce: [u8; 12] = nonce_vec.try_into().unwrap();

        store.set(&client, DEFAULT_KEY_NAME, &c.ring);
        let sealed = protector
            .seal_with_nonce_for_conformance(&ctx, field, &ProtectedValue::new(&c.plaintext), nonce)
            .await
            .unwrap_or_else(|e| panic!("seal case '{}': {e}", c.name));
        assert_eq!(sealed, c.sealed, "seal case '{}' exact bytes", c.name);

        let opened = protector
            .open(&ctx, field, &sealed)
            .await
            .unwrap_or_else(|e| panic!("roundtrip open '{}': {e}", c.name));
        match opened {
            OpenOutcome::Plain(v) => {
                assert_eq!(v.reveal(), c.plaintext, "roundtrip plaintext '{}'", c.name);
            }
            OpenOutcome::Erased(e) => {
                panic!("roundtrip '{}': unexpectedly erased ({e:?})", c.name);
            }
        }
        store.delete(&client, DEFAULT_KEY_NAME);
    }

    for c in &doc.open {
        let client = ClientId::new(&c.client).unwrap();
        let ctx = Context::new(client.clone());
        let field = &fields_by_label[&c.field];

        match &c.ring {
            Some(ring) => store.set(&client, DEFAULT_KEY_NAME, ring),
            None => store.delete(&client, DEFAULT_KEY_NAME),
        }

        let res = protector.open(&ctx, field, &c.sealed).await;
        match c.expect.outcome.as_str() {
            "opened" => {
                let want = c.expect.plaintext.as_deref().unwrap();
                match res {
                    Ok(OpenOutcome::Plain(v)) => {
                        assert_eq!(v.reveal(), want, "open case '{}'", c.name);
                    }
                    other => panic!(
                        "open case '{}': got {other:?}, want opened({want:?})",
                        c.name
                    ),
                }
            }
            "erased" => match res {
                Ok(OpenOutcome::Erased(_)) => {}
                other => panic!("open case '{}': got {other:?}, want erased", c.name),
            },
            "malformed" => match res {
                Err(ProtectError::Malformed { .. }) => {}
                other => panic!("open case '{}': got {other:?}, want malformed", c.name),
            },
            other => panic!("open case '{}': unknown expected outcome '{other}'", c.name),
        }

        store.delete(&client, DEFAULT_KEY_NAME);
    }
}

#[tokio::test]
async fn vectors_index() {
    let doc: IndexVectors = serde_json::from_value(json("protect/index.json")).unwrap();
    assert!(
        doc.cases.len() >= 6,
        "vector file lost cases: {}",
        doc.cases.len()
    );

    let mut fields_by_label: HashMap<String, ProtectedField> = HashMap::new();
    for c in &doc.cases {
        fields_by_label
            .entry(c.field.clone())
            .or_insert_with(|| ProtectedField::new(&c.field));
    }

    let store = Arc::new(MemorySecretStore::new());
    let protector = build_protector(
        Arc::clone(&store),
        fields_by_label.values().cloned().collect(),
    )
    .await;

    let client = ClientId::new("acme").unwrap();
    let ctx = Context::new(client.clone());

    for c in &doc.cases {
        store.set(&client, DEFAULT_KEY_NAME, &c.ring);
        let field = &fields_by_label[&c.field];
        let val = ProtectedValue::new(&c.normalised);

        let search = protector
            .search_values(&ctx, field, &val)
            .await
            .unwrap_or_else(|e| panic!("index search '{}': {e}", c.name));
        assert_eq!(search, c.values, "index search '{}'", c.name);

        let stored = protector
            .index(&ctx, field, &val)
            .await
            .unwrap_or_else(|e| panic!("index store '{}': {e}", c.name));
        assert_eq!(stored, c.values[0], "index store '{}'", c.name);
    }
}

#[tokio::test]
async fn vectors_keyrings() {
    let doc: KeyringVectors = serde_json::from_value(json("protect/keyrings.json")).unwrap();
    assert!(
        doc.cases.len() >= 25,
        "vector file lost cases: {}",
        doc.cases.len()
    );

    let store = Arc::new(MemorySecretStore::new());
    let field = ProtectedField::new("customer.identity-number");
    let protector = build_protector(Arc::clone(&store), vec![field]).await;
    let client = ClientId::new("acme").unwrap();
    let ctx = Context::new(client.clone());

    for c in &doc.cases {
        // 1. Direct secret parser check against every vector case (including empty string).
        match parse_secret(&c.secret) {
            Ok(ParsedSecret::Ring(ring)) => {
                assert_eq!(c.expect.outcome, "ring", "case '{}': expected ring", c.name);
                let got_kids: Vec<String> = ring.kids().into_iter().map(str::to_owned).collect();
                assert_eq!(got_kids, c.expect.kids, "case '{}': kids", c.name);
                assert!(c.expect.erased_at.is_none(), "case '{}'", c.name);
                // Re-encoding must parse back identically.
                let reparsed = parse_secret(&ring.encode()).unwrap();
                match reparsed {
                    ParsedSecret::Ring(r2) => assert_eq!(r2.kids(), ring.kids()),
                    ParsedSecret::Erased { .. } => panic!("re-encoded ring read as erased"),
                }
            }
            Ok(ParsedSecret::Erased { at }) => {
                assert_eq!(
                    c.expect.outcome, "erased",
                    "case '{}': expected erased",
                    c.name
                );
                let want_at: Option<Timestamp> = c
                    .expect
                    .erased_at
                    .as_deref()
                    .map(|s| s.parse::<Timestamp>().unwrap());
                assert_eq!(at, want_at, "case '{}': erasedAt", c.name);
            }
            Err(_) => {
                assert_eq!(
                    c.expect.outcome, "refused",
                    "case '{}': expected refused",
                    c.name
                );
            }
        }

        // 2. Protector behavior check (empty string means absent in secret stores, skip like Go).
        if c.secret.is_empty() {
            continue;
        }
        store.set(&client, DEFAULT_KEY_NAME, &c.secret);
        let res = protector.provision(&ctx).await;
        match c.expect.outcome.as_str() {
            "ring" => {
                let prov = res.unwrap_or_else(|e| panic!("provision '{}': {e}", c.name));
                assert!(
                    !prov.created,
                    "case '{}': must not recreate existing ring",
                    c.name
                );
                assert_eq!(prov.key_id, c.expect.kids[0], "case '{}': key_id", c.name);
            }
            "erased" => match res {
                Err(ProtectError::Erased { .. }) => {}
                other => panic!("provision '{}': got {other:?}, want Erased", c.name),
            },
            "refused" => match res {
                Err(ProtectError::Unavailable { .. }) => {}
                other => panic!("provision '{}': got {other:?}, want Unavailable", c.name),
            },
            other => panic!("case '{}': unknown expected outcome '{other}'", c.name),
        }
        // The secret must NEVER have been overwritten.
        let still = store.lookup(&client, DEFAULT_KEY_NAME).unwrap();
        assert_eq!(
            still.expose(),
            c.secret,
            "case '{}': secret was unexpectedly modified",
            c.name
        );
    }

    // Also verify standalone builder smoke check compiles & works with Metrics::noop().
    let _noop = Metrics::noop();
}
