//! Conformance tests for document links (`docs/contracts/document-links.md`), running 100% of
//! vectors in `conformance/document-links/links.json` and asserting byte-for-byte parity with the
//! Go migration and default refusal page.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use seroni_conformance::json;
use seroni_doclinks::{
    DEFAULT_EXPIRY, DEFAULT_PATH, ID_PREFIX_STR, MAX_EXPIRY, MAX_USES_LIMIT, MIN_EXPIRY,
    REDIRECT_EXPIRY, RETENTION, SECRET_BYTES, TABLE_NAME, check_base_url, default_refusal_page,
    encode_secret, format_link_url, hash_secret, is_valid_id, migration_set, parse_language,
    parse_secret_query, refusal_headers, table,
};
use seroni_partitions::{Interval, PartitionKey};
use sha2::{Digest, Sha256};

#[test]
fn every_conformance_vector_in_links_json_holds() {
    let vector = json("document-links/links.json");

    let secrets = vector["secrets"].as_array().unwrap();
    let urls = vector["urls"].as_array().unwrap();
    let queries = vector["queries"].as_array().unwrap();
    let ids = vector["ids"].as_array().unwrap();

    assert_eq!(secrets.len(), 4, "expected 4 secret vectors");
    assert_eq!(urls.len(), 4, "expected 4 URL vectors");
    assert_eq!(queries.len(), 16, "expected 16 query vectors");
    assert_eq!(ids.len(), 13, "expected 13 id vectors");

    // 1. Secrets: base64url encoding, SHA-256 hash, and round-trip through query parser.
    for case in secrets {
        let name = case["name"].as_str().unwrap();
        let bytes_hex = case["bytesHex"].as_str().unwrap();
        let want_text = case["text"].as_str().unwrap();
        let want_sha = case["sha256Hex"].as_str().unwrap();

        let raw = hex::decode(bytes_hex).unwrap();
        let secret: [u8; SECRET_BYTES] = raw.try_into().unwrap();

        assert_eq!(encode_secret(&secret), want_text, "secret {name}: encoding");
        assert_eq!(
            hex::encode(hash_secret(&secret)),
            want_sha,
            "secret {name}: sha256"
        );
        let parsed = parse_secret_query(&format!("k={want_text}"));
        assert_eq!(parsed, Some(secret), "secret {name}: query round-trip");
    }

    // 2. URLs: {base without trailing '/'}{path}/{id}?k={secret}.
    for case in urls {
        let name = case["name"].as_str().unwrap();
        let base = case["base"].as_str().unwrap();
        let path = case["path"].as_str().unwrap();
        let id = case["id"].as_str().unwrap();
        let secret_text = case["secretText"].as_str().unwrap();
        let want_url = case["url"].as_str().unwrap();

        let secret = parse_secret_query(&format!("k={secret_text}")).unwrap();
        assert_eq!(
            format_link_url(base, path, id, &secret),
            want_url,
            "url {name}"
        );
    }

    // 3. Queries: accepted queries return exact secretHex; refused queries return None.
    for case in queries {
        let name = case["name"].as_str().unwrap();
        let query = case["query"].as_str().unwrap();
        let refused = case["refused"].as_bool().unwrap_or(false);

        let got = parse_secret_query(query);
        if refused {
            assert!(got.is_none(), "query {name:?} must be refused");
        } else {
            let want_hex = case["secretHex"].as_str().unwrap();
            let secret = got.unwrap_or_else(|| panic!("query {name:?} must be accepted"));
            assert_eq!(hex::encode(secret), want_hex, "query {name:?}");
        }
    }

    // 4. IDs: canonical dl_<13-char uppercase Crockford TSID>.
    for case in ids {
        let name = case["name"].as_str().unwrap();
        let id = case["id"].as_str().unwrap();
        let valid = case["valid"].as_bool().unwrap();
        assert_eq!(is_valid_id(id), valid, "id {name:?} ({id:?})");
    }
}

#[test]
fn migration_matches_go_byte_for_byte() {
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
    let go_path = repo_root.join("go/doclinks/migrations/V0001__create_document_links.sql");
    let rust_path =
        repo_root.join("rust/crates/seroni-doclinks/migrations/V0001__create_document_links.sql");

    let go_bytes = fs::read(&go_path).expect("read Go migration file");
    let rust_bytes = fs::read(&rust_path).expect("read Rust migration file");
    assert_eq!(
        rust_bytes, go_bytes,
        "Rust migration file must match Go migration byte-for-byte"
    );

    let set = migration_set();
    assert_eq!(set.files().len(), 1);
    assert_eq!(set.files()[0].name(), "V0001__create_document_links.sql");
    assert_eq!(
        set.files()[0].bytes(),
        go_bytes.as_slice(),
        "embedded migration_set() bytes must match Go migration byte-for-byte"
    );
}

#[test]
fn default_refusal_page_matches_go_and_java_byte_for_byte() {
    let mut page = default_refusal_page();
    assert_eq!(page.len(), 491);
    let sha = hex::encode(Sha256::digest(&page));
    assert_eq!(
        sha,
        "255b14c6d9febc7630c62477e1547159e8747f4b90b030728073400180493d3e"
    );
    let text = String::from_utf8(page.clone()).unwrap();
    assert!(text.starts_with("<!DOCTYPE html>\n<html lang=\"en\">\n"));
    assert!(text.ends_with("</body>\n</html>\n"));
    assert!(!text.contains("<script"));
    assert!(!text.contains("http"));

    // Mutating the returned Vec does not affect subsequent calls.
    page[0] = b'x';
    assert_eq!(default_refusal_page()[0], b'<');
}

#[test]
fn language_tag_parsing_and_base_url_checks_match_contract() {
    for (header, want) in [
        ("", ""),
        ("*", ""),
        ("af-ZA,en;q=0.8", "af-za"),
        ("en;q=0.9", "en"),
        ("\tde", "de"),
        ("x<script>", ""),
        ("zu-ZA-x-private-subtag-very-long-tag-here", ""),
    ] {
        assert_eq!(parse_language(header), want, "Accept-Language {header:?}");
    }

    for (raw, allow_http) in [
        ("https://a.example", false),
        ("http://localhost:8080", true),
        ("https://a.example/billing", false),
    ] {
        assert!(
            check_base_url(raw, allow_http).is_ok(),
            "{raw:?} (allow_http={allow_http}) must be accepted"
        );
    }
    for raw in [
        "http://a.example",
        "https://user@a.example",
        "https://a.example#x",
        "https://a.example?",
        "/relative",
        "ftp://a.example",
    ] {
        assert!(
            check_base_url(raw, false).is_err(),
            "{raw:?} must be refused outside local/test"
        );
    }
}

#[test]
fn table_constants_and_refusal_headers_match_contract() {
    assert_eq!(TABLE_NAME, "fw_document_links");
    assert_eq!(ID_PREFIX_STR, "dl");
    assert_eq!(DEFAULT_PATH, "/document-links");
    assert_eq!(REDIRECT_EXPIRY, Duration::from_secs(60));
    assert_eq!(MIN_EXPIRY, Duration::from_secs(3600));
    assert_eq!(DEFAULT_EXPIRY, Duration::from_secs(30 * 24 * 3600));
    assert_eq!(MAX_EXPIRY, Duration::from_secs(90 * 24 * 3600));
    assert_eq!(RETENTION, Duration::from_secs(105 * 24 * 3600));
    assert_eq!(MAX_USES_LIMIT, 1_000);

    let t = table();
    assert_eq!(t.table, TABLE_NAME);
    assert_eq!(t.interval, Interval::Week);
    assert_eq!(t.key, PartitionKey::by_id("dl"));
    assert_eq!(t.lookahead, 4);
    assert_eq!(t.retention, Some(RETENTION));

    let headers = refusal_headers();
    assert_eq!(headers.get("Cache-Control"), Some(&"private, no-store"));
    assert_eq!(headers.get("Referrer-Policy"), Some(&"no-referrer"));
    assert_eq!(headers.get("X-Robots-Tag"), Some(&"noindex, nofollow"));
    assert_eq!(headers.get("X-Content-Type-Options"), Some(&"nosniff"));
    assert_eq!(
        headers.get("Content-Type"),
        Some(&"text/html; charset=utf-8")
    );
    assert_eq!(
        headers.get("Content-Security-Policy"),
        Some(
            &"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
        )
    );
}
