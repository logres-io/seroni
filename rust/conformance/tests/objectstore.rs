//! The object store rules shared with the Java and Go frameworks:
//! - `conformance/objectstore/keys.json` (written by the Java `ObjectKeysConformanceTest`)
//! - Object Stores contract sections 10–17: signed URL v1 worked example (section 13.2),
//!   download names, listing prefixes, multipart part rules, and `SignedUrl` redaction.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)] // helpers of a test crate, as tests (clippy.toml)

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use jiff::Timestamp;
use seroni_conformance::json;
use seroni_core::config::Environment;
use seroni_core::{AppBuilder, AppName, Boot, FixedClock};
use seroni_objectstore::{
    MAX_DOWNLOAD_NAME_LENGTH, MIN_PART_BYTES, MemoryStore, ObjectStoreError, ObjectStores,
    ObjectStoresModule, Part, ReadUrlOptions, SignedUrl, SignedUrlError, bare_etag,
    check_download_name, check_key, check_parts, check_prefix, read_url,
};

#[test]
fn every_candidate_key_is_accepted_or_refused_as_in_the_vector() {
    let vector = json("objectstore/keys.json");
    let cases = vector["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 47);
    for case in cases {
        let key = match (case["repeat"].as_str(), case["length"].as_u64()) {
            (Some(text), Some(length)) => text
                .chars()
                .cycle()
                .take(usize::try_from(length).unwrap())
                .collect(),
            _ => case["key"].as_str().unwrap().to_owned(),
        };
        let valid = case["valid"].as_bool().unwrap();
        assert_eq!(
            check_key(&key).is_ok(),
            valid,
            "key {:?} should be {}",
            case["key"],
            if valid { "accepted" } else { "refused" }
        );
    }
}

#[tokio::test]
async fn signed_url_v1_matches_contract_section_13_2_worked_example() {
    // Contract section 13.2: key k1 = bytes 0x00..=0x1f, store "t",
    // key "clients/c1/invoices/2026-11.pdf", download name "invoice.pdf",
    // signed at 2026-12-03T10:00:00Z for 15 minutes (exp 1796292900).
    let dir = tempfile::tempdir().unwrap();
    let clock = Arc::new(FixedClock::at("2026-12-03T10:00:00Z".parse().unwrap()));
    let mut app = AppBuilder::new(AppName::of("objectstore-conformance"))
        .config_dir(dir.path().join("none"))
        .clock(clock)
        .environment(Environment::from_pairs([
            ("APP_ENV", "test"),
            (
                "OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL",
                "https://app.example.test",
            ),
            (
                "OBJECT_STORES_SIGNED_URLS_KEY",
                "k1:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
            ),
        ]));
    let declared = app.module(ObjectStoresModule);
    let slot = Arc::new(Mutex::new(None));
    let out = Arc::clone(&slot);
    let _built = app
        .configure()
        .await
        .unwrap()
        .build(async move |boot: &mut Boot| {
            let stores = ObjectStores::builder()
                .declared(declared)
                .store("t", MemoryStore::new())
                .build(boot)
                .await?;
            *out.lock().unwrap() = Some(stores);
            Ok(())
        })
        .await
        .unwrap();
    let stores = slot.lock().unwrap().take().unwrap();
    let store = stores.default_store().unwrap();

    let signed = read_url(
        store,
        "clients/c1/invoices/2026-11.pdf",
        ReadUrlOptions::new().with_download_as("invoice.pdf"),
    )
    .await
    .unwrap();

    const EXPECTED: &str = "https://app.example.test/object-stores/t?v=1&key=clients%2Fc1%2Finvoices%2F2026-11.pdf&exp=1796292900&dl=invoice.pdf&kid=k1&sig=jLSUMPxG1JcVT3nCJeUr2hVzxi6H9_-QVRnMyugNSbg";
    assert_eq!(signed.url(), EXPECTED);
    assert_eq!(signed.method(), "GET");
    assert_eq!(
        signed.expires_at(),
        "2026-12-03T10:15:00Z".parse::<Timestamp>().unwrap()
    );

    // Verification succeeds for GET and HEAD, and rejects wrong store or method.
    let raw_query = signed.url().split_once('?').unwrap().1;
    let verified = stores.verify_signed_request("GET", "t", raw_query).unwrap();
    assert_eq!(verified.key, "clients/c1/invoices/2026-11.pdf");
    assert_eq!(verified.download_as.as_deref(), Some("invoice.pdf"));
    stores
        .verify_signed_request("HEAD", "t", raw_query)
        .unwrap();
    assert!(matches!(
        stores.verify_signed_request("PUT", "t", raw_query),
        Err(SignedUrlError::Invalid(_))
    ));
    assert!(matches!(
        stores.verify_signed_request("GET", "other", raw_query),
        Err(SignedUrlError::Invalid(_))
    ));
}

#[test]
fn signed_url_redacts_in_display_and_debug() {
    let signed = SignedUrl {
        method: "GET".to_owned(),
        url: "https://app.example.test/object-stores/t?sig=SECRETVALUE".to_owned(),
        headers: BTreeMap::new(),
        expires_at: "2026-12-03T10:15:00Z".parse().unwrap(),
    };
    assert_eq!(format!("{signed}"), "[signed url]");
    assert_eq!(format!("{signed:?}"), "[signed url]");
}

#[test]
fn download_name_and_prefix_rules_match_contract() {
    for ok in ["", "invoice.pdf", "a", "Report_2026-12.csv"] {
        assert!(check_download_name(ok).is_ok(), "download name {ok:?}");
    }
    let max_dl = "a".repeat(MAX_DOWNLOAD_NAME_LENGTH);
    assert!(check_download_name(&max_dl).is_ok());
    let too_long_dl = "a".repeat(MAX_DOWNLOAD_NAME_LENGTH + 1);
    for bad in [
        too_long_dl.as_str(),
        "a/b.pdf",
        ".hidden",
        "../escape",
        "has space.pdf",
        "bad\"quote.pdf",
        "line\nbreak.pdf",
    ] {
        assert!(
            matches!(check_download_name(bad), Err(ObjectStoreError::Argument(_))),
            "download name {bad:?}"
        );
    }

    for ok in ["", "clients", "clients/", "clients/c1", "clients/c1/"] {
        assert!(check_prefix(ok).is_ok(), "prefix {ok:?}");
    }
    for bad in ["/", "//", "clients//", "/clients/", "../x", "a/.hidden/"] {
        assert!(
            matches!(check_prefix(bad), Err(ObjectStoreError::Argument(_))),
            "prefix {bad:?}"
        );
    }
}

#[test]
fn multipart_part_rules_enforce_five_mib_non_final_minimum_and_etag_matching() {
    assert_eq!(bare_etag(" \"abc123\" "), "abc123");
    assert_eq!(bare_etag("abc123"), "abc123");

    let parts = [Part::new(1, "tag1"), Part::new(2, "\"tag2\"")];
    let ok = check_parts(&parts, |n| match n {
        1 => Some((MIN_PART_BYTES, "\"tag1\"".to_owned())),
        2 => Some((10, "\"tag2\"".to_owned())),
        _ => None,
    })
    .unwrap();
    assert_eq!(ok, MIN_PART_BYTES + 10);

    // Non-final part under 5 MiB must be refused.
    let too_small = check_parts(&parts, |n| match n {
        1 => Some((MIN_PART_BYTES - 1, "\"tag1\"".to_owned())),
        2 => Some((10, "\"tag2\"".to_owned())),
        _ => None,
    });
    assert!(matches!(too_small, Err(ObjectStoreError::Argument(_))));
}
