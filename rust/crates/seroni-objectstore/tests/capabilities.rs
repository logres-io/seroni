//! Comprehensive integration tests for object store capabilities (contract sections 10-17):
//! signed URLs, streaming, listing, multipart uploads, signed HTTP routes (`axum` + `seroni-http`),
//! config settings, key rotation, unsupported drivers, and the abandoned-upload clean-up loop.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::fs;
#[cfg(unix)]
use std::os::unix::fs as unix_fs;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{Hmac, Mac};
use http::header::{
    AUTHORIZATION, CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_SECURITY_POLICY,
    CONTENT_TYPE, COOKIE, ETAG, X_CONTENT_TYPE_OPTIONS,
};
use http::{Method, Request, StatusCode};
use http_body_util::BodyExt;
use jiff::{SignedDuration, Timestamp};
use seroni_core::config::{Environment, Key, Setting};
use seroni_core::{
    AppBuilder, AppName, Boot, BoxFuture, Built, Clock, Declarations, FixedClock, ManualClock,
    Module, ModuleId, StartupError,
};
use seroni_http::{DispatcherConfig, Router as FwRouter, TestClient};
use seroni_objectstore::routes::{CODE_EXPIRED, CODE_INVALID, CODE_LENGTH_REQUIRED};
use seroni_objectstore::{
    DEFAULT_CONTENT_TYPE, FolderObjectStore, FolderStore, ListOptions, MAX_LIST_LIMIT, MAX_PARTS,
    MAX_URL_EXPIRY, MIN_PART_BYTES, MIN_URL_EXPIRY, MemoryObjectStore, MemoryStore, ObjectStore,
    ObjectStoreError, ObjectStoreFactory, ObjectStores, ObjectStoresModule, Part, PartUrlOptions,
    ReadUrlOptions, SignedUrl, StoredObject, Upload, UploadOptions, WriteStreamOptions,
    WriteUrlOptions, abort_expired_uploads, abort_upload, complete_upload, list, open_stream,
    part_url, read_url, routes, start_upload, write_part, write_stream, write_url,
};
use sha2::Sha256;
use tokio::io::AsyncReadExt;
use tokio::time;
use tower::ServiceExt;

/// Test signing key bytes 0x00..=0x1f from contract section 13.2.
const TEST_KEY_BYTES: &str = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const TEST_KEY: &str = "k1:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const OTHER_KEY_BYTES: &str = "ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8";
const BASE_URL: &str = "http://app.example.test";

fn ts(iso: &str) -> Timestamp {
    iso.parse().unwrap()
}

fn pattern(len: usize, seed: u8) -> Vec<u8> {
    (0..len)
        .map(|i| ((i.wrapping_mul(7).wrapping_add(i / 251)) as u8).wrapping_add(seed))
        .collect()
}

async fn build_app(
    env_pairs: Vec<(&str, &str)>,
    clock: Option<Arc<dyn Clock>>,
    factory: impl ObjectStoreFactory + 'static,
) -> Result<(ObjectStores, Built), StartupError> {
    let dir = tempfile::tempdir().unwrap();
    let mut app = AppBuilder::new(AppName::of("objectstore-cap-test"))
        .config_dir(dir.path().join("none"))
        .environment(Environment::from_pairs(env_pairs));
    if let Some(c) = clock {
        app = app.clock(c);
    }
    let declared = app.module(ObjectStoresModule);
    let out = Arc::new(Mutex::new(None));
    let slot = Arc::clone(&out);
    let built = app
        .configure()
        .await?
        .build(async move |boot: &mut Boot| {
            let stores = ObjectStores::builder()
                .declared(declared)
                .store("t", factory)
                .build(boot)
                .await?;
            *slot.lock().unwrap() = Some(stores);
            Ok(())
        })
        .await?;
    let stores = out.lock().unwrap().take().unwrap();
    Ok((stores, built))
}

async fn oneshot_request(
    app: &axum::Router,
    method: Method,
    uri: &str,
    headers: &[(&str, &str)],
    body: Option<Vec<u8>>,
) -> (StatusCode, http::HeaderMap, Vec<u8>) {
    let mut builder = Request::builder().method(method).uri(uri);
    for (k, v) in headers {
        builder = builder.header(*k, *v);
    }
    let req_body = match body {
        Some(bytes) => {
            if !headers
                .iter()
                .any(|(k, _)| k.eq_ignore_ascii_case("content-length"))
            {
                builder = builder.header(CONTENT_LENGTH, bytes.len().to_string());
            }
            Body::from(bytes)
        }
        None => Body::empty(),
    };
    let req = builder.body(req_body).unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let resp_headers = resp.headers().clone();
    let resp_body = resp
        .into_body()
        .collect()
        .await
        .unwrap()
        .to_bytes()
        .to_vec();
    (status, resp_headers, resp_body)
}

fn path_and_query(signed: &SignedUrl, base: &str) -> String {
    signed
        .url()
        .strip_prefix(base)
        .expect("URL should start with base")
        .to_owned()
}

// ---------------------------------------------------------------------------
// 1. Contract Section 13.2 worked example & SignedUrl redaction
// ---------------------------------------------------------------------------

#[tokio::test]
async fn signed_url_format_matches_contract_worked_example() {
    let clock = Arc::new(FixedClock::at(ts("2026-12-03T10:00:00Z")));
    let (stores, _built) = build_app(
        vec![
            ("APP_ENV", "test"),
            ("OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL", BASE_URL),
            ("OBJECT_STORES_SIGNED_URLS_KEY", TEST_KEY),
        ],
        Some(clock),
        MemoryStore::new(),
    )
    .await
    .unwrap();
    let store = stores.default_store().unwrap();

    // Independent HMAC-SHA256 verification.
    let key_bytes = URL_SAFE_NO_PAD.decode(TEST_KEY_BYTES).unwrap();
    let sign = |fields: &[&str]| -> String {
        let mut mac = Hmac::<Sha256>::new_from_slice(&key_bytes).unwrap();
        for f in fields {
            mac.update(f.as_bytes());
            mac.update(b"\n");
        }
        URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
    };

    let read = read_url(
        store,
        "clients/c1/invoices/2026-11.pdf",
        ReadUrlOptions::new().with_download_as("invoice.pdf"),
    )
    .await
    .unwrap();
    // Exact contract section 13.2 worked example:
    const EXAMPLE: &str = "/object-stores/t?v=1&key=clients%2Fc1%2Finvoices%2F2026-11.pdf&exp=1796292900&dl=invoice.pdf&kid=k1&sig=jLSUMPxG1JcVT3nCJeUr2hVzxi6H9_-QVRnMyugNSbg";
    assert_eq!(path_and_query(&read, BASE_URL), EXAMPLE);
    assert_eq!(read.method(), "GET");
    assert!(read.headers().is_empty());
    assert_eq!(read.expires_at(), ts("2026-12-03T10:15:00Z"));

    let write = write_url(
        store,
        "uploads/a1.txt",
        WriteUrlOptions::new(12).with_content_type("text/plain; charset=utf-8"),
    )
    .await
    .unwrap();
    let want_write_sig = sign(&[
        "fw-object-url-v1",
        "PUT",
        "t",
        "uploads/a1.txt",
        "1796292900",
        "text/plain; charset=utf-8",
        "12",
        "",
        "",
        "",
    ]);
    assert_eq!(
        path_and_query(&write, BASE_URL),
        format!(
            "/object-stores/t?v=1&key=uploads%2Fa1.txt&exp=1796292900&ct=text%2Fplain%3B+charset%3Dutf-8&len=12&kid=k1&sig={want_write_sig}"
        )
    );
    assert_eq!(write.method(), "PUT");
    assert_eq!(
        write.headers().get("Content-Type").map(String::as_str),
        Some("text/plain; charset=utf-8")
    );

    let up = start_upload(store, "uploads/big.bin", UploadOptions::new())
        .await
        .unwrap();
    let part = part_url(
        store,
        &up,
        3,
        PartUrlOptions::new(77).with_expires(Duration::from_secs(3600)),
    )
    .await
    .unwrap();
    let want_part_sig = sign(&[
        "fw-object-url-v1",
        "PUT",
        "t",
        "uploads/big.bin",
        "1796295600",
        "",
        "77",
        "",
        &up.id,
        "3",
    ]);
    assert_eq!(
        path_and_query(&part, BASE_URL),
        format!(
            "/object-stores/t?v=1&key=uploads%2Fbig.bin&exp=1796295600&len=77&upload={}&part=3&kid=k1&sig={want_part_sig}",
            up.id
        )
    );
    assert_eq!(part.method(), "PUT");
    assert!(part.headers().is_empty());
}

#[test]
fn signed_url_always_redacts_in_display_and_debug() {
    let signed = SignedUrl {
        method: "GET".to_owned(),
        url: "https://files.example.test/object-stores/t?sig=TOPSECRETSIG".to_owned(),
        headers: Default::default(),
        expires_at: ts("2026-12-03T10:15:00Z"),
    };
    let display = format!("{signed}");
    let debug = format!("{signed:?}");
    let pretty = format!("{signed:#?}");
    assert_eq!(display, "[signed url]");
    assert_eq!(debug, "[signed url]");
    assert_eq!(pretty, "[signed url]");
    assert!(!display.contains("TOPSECRETSIG"));
    assert!(!debug.contains("TOPSECRETSIG"));
    assert!(!pretty.contains("TOPSECRETSIG"));
}

// ---------------------------------------------------------------------------
// 2. Streaming, Listing, Multipart on MemoryStore and FolderStore
// ---------------------------------------------------------------------------

async fn run_driver_capability_tests(store: &dyn ObjectStore, max_bytes: usize, max_stream: u64) {
    // --- Streaming ---
    let data = pattern(max_bytes + 500, 7);
    write_stream(
        store,
        "streams/big.bin",
        data.as_slice(),
        WriteStreamOptions::new().with_content_type("application/octet-stream"),
    )
    .await
    .unwrap();

    // Whole-value get refuses values over max_bytes, while open_stream has no limit.
    let err = store.get_object("streams/big.bin").await.unwrap_err();
    assert!(matches!(err, ObjectStoreError::Failed { .. }), "{err}");
    let mut stream = open_stream(store, "streams/big.bin")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(stream.size, Some(data.len() as u64));
    assert_eq!(stream.content_type, DEFAULT_CONTENT_TYPE);
    let mut read_back = Vec::new();
    stream.body.read_to_end(&mut read_back).await.unwrap();
    assert_eq!(read_back, data);

    // Missing key returns None.
    assert!(
        open_stream(store, "streams/missing")
            .await
            .unwrap()
            .is_none()
    );

    // Empty stream with Some(0) and None.
    write_stream(
        store,
        "streams/empty.txt",
        &[][..],
        WriteStreamOptions::new()
            .with_content_type("text/plain")
            .with_size(0),
    )
    .await
    .unwrap();
    let obj = store
        .get_object("streams/empty.txt")
        .await
        .unwrap()
        .unwrap();
    assert!(obj.content.is_empty());
    assert_eq!(obj.content_type, "text/plain");

    // Exact size mismatch leaves previous value intact.
    store.put("streams/exact", b"original").await.unwrap();
    assert!(matches!(
        write_stream(
            store,
            "streams/exact",
            &b"1234"[..],
            WriteStreamOptions::new().with_size(5)
        )
        .await,
        Err(ObjectStoreError::Argument(_))
    ));
    assert!(matches!(
        write_stream(
            store,
            "streams/exact",
            &b"123456"[..],
            WriteStreamOptions::new().with_size(5)
        )
        .await,
        Err(ObjectStoreError::Argument(_))
    ));
    assert_eq!(
        store.get("streams/exact").await.unwrap().unwrap(),
        b"original"
    );

    // Over max_stream_bytes is refused and nothing is stored.
    let over = vec![0u8; usize::try_from(max_stream + 1).unwrap()];
    assert!(matches!(
        write_stream(
            store,
            "streams/too-big",
            over.as_slice(),
            WriteStreamOptions::new()
        )
        .await,
        Err(ObjectStoreError::Argument(_))
    ));
    assert!(
        open_stream(store, "streams/too-big")
            .await
            .unwrap()
            .is_none()
    );

    // --- Listing ---
    for k in [
        "clients/c1/a.txt",
        "clients/c1/b.txt",
        "clients/c1/sub/c.txt",
        "clients/c10/d.txt",
        "clients/c2/e.txt",
    ] {
        store.put(k, k.as_bytes()).await.unwrap();
    }
    // Prefix with trailing slash enforces tenant boundary.
    let c1_only = list(store, ListOptions::new().with_prefix("clients/c1/"))
        .await
        .unwrap();
    let keys: Vec<&str> = c1_only.entries.iter().map(|e| e.key.as_str()).collect();
    assert_eq!(
        keys,
        [
            "clients/c1/a.txt",
            "clients/c1/b.txt",
            "clients/c1/sub/c.txt"
        ]
    );
    assert!(c1_only.next.is_none());

    // Prefix without trailing slash matches c1 AND c10.
    let c1_text = list(store, ListOptions::new().with_prefix("clients/c1"))
        .await
        .unwrap();
    assert_eq!(c1_text.entries.len(), 4);

    // Pagination.
    let mut collected = Vec::new();
    let mut after = String::new();
    loop {
        let page = list(
            store,
            ListOptions::new()
                .with_prefix("clients/")
                .with_after(&after)
                .with_limit(2),
        )
        .await
        .unwrap();
        assert!(page.entries.len() <= 2);
        collected.extend(page.entries.into_iter().map(|e| e.key));
        match page.next {
            Some(cursor) => after = cursor,
            None => break,
        }
    }
    assert_eq!(
        collected,
        [
            "clients/c1/a.txt",
            "clients/c1/b.txt",
            "clients/c1/sub/c.txt",
            "clients/c10/d.txt",
            "clients/c2/e.txt",
        ]
    );

    // Invalid list arguments.
    for bad_prefix in ["/", "../a", "a//", "a/b//"] {
        assert!(matches!(
            list(store, ListOptions::new().with_prefix(bad_prefix)).await,
            Err(ObjectStoreError::Argument(_))
        ));
    }
    assert!(matches!(
        list(store, ListOptions::new().with_after("../bad")).await,
        Err(ObjectStoreError::Argument(_))
    ));
    assert!(matches!(
        list(store, ListOptions::new().with_limit(0)).await,
        Err(ObjectStoreError::Argument(_))
    ));
    assert!(matches!(
        list(store, ListOptions::new().with_limit(MAX_LIST_LIMIT + 1)).await,
        Err(ObjectStoreError::Argument(_))
    ));

    // --- Signed URL argument checks ---
    assert!(matches!(
        read_url(
            store,
            "a",
            ReadUrlOptions::new().with_expires(Duration::ZERO)
        )
        .await,
        Err(ObjectStoreError::Argument(_))
    ));
    assert!(matches!(
        read_url(
            store,
            "a",
            ReadUrlOptions::new().with_expires(MAX_URL_EXPIRY + Duration::from_secs(1))
        )
        .await,
        Err(ObjectStoreError::Argument(_))
    ));
    assert!(matches!(
        read_url(store, "a", ReadUrlOptions::new().with_download_as("a/b")).await,
        Err(ObjectStoreError::Argument(_))
    ));
    assert!(matches!(
        read_url(
            store,
            "a",
            ReadUrlOptions::new().with_download_as(".hidden")
        )
        .await,
        Err(ObjectStoreError::Argument(_))
    ));
    assert!(matches!(
        write_url(store, "a", WriteUrlOptions::new(0)).await,
        Err(ObjectStoreError::Argument(_))
    ));
    assert!(matches!(
        write_url(store, "a", WriteUrlOptions::new(max_stream + 1)).await,
        Err(ObjectStoreError::Argument(_))
    ));

    // --- Multipart uploads ---
    store.put("mp/target.bin", b"before").await.unwrap();
    let up = start_upload(
        store,
        "mp/target.bin",
        UploadOptions::new().with_content_type("application/pdf"),
    )
    .await
    .unwrap();
    // Unfinished upload does not appear in listing and does not disturb earlier value.
    let listed = list(store, ListOptions::new()).await.unwrap();
    assert!(!listed.entries.iter().any(|e| e.key.contains(&up.id)));
    assert_eq!(
        store.get("mp/target.bin").await.unwrap().unwrap(),
        b"before"
    );

    // Part 2 = 5 MiB, Part 5 = 123 bytes (non-consecutive part numbers allowed).
    let p2_data = pattern(usize::try_from(MIN_PART_BYTES).unwrap(), 11);
    let p5_data = pattern(123, 22);
    // Overwrite part 2 to confirm replacement works.
    let _old_p2 = write_part(store, &up, 2, &b"small"[..], 5).await.unwrap();
    let p2 = write_part(store, &up, 2, p2_data.as_slice(), MIN_PART_BYTES)
        .await
        .unwrap();
    let p5 = write_part(store, &up, 5, p5_data.as_slice(), 123)
        .await
        .unwrap();

    // Validation errors keep upload open.
    assert!(matches!(
        complete_upload(store, &up, &[]).await,
        Err(ObjectStoreError::Argument(_))
    ));
    assert!(matches!(
        complete_upload(store, &up, &[p5.clone(), p2.clone()]).await,
        Err(ObjectStoreError::Argument(_))
    ));
    assert!(matches!(
        complete_upload(store, &up, &[Part::new(2, "wrong-etag"), p5.clone()]).await,
        Err(ObjectStoreError::Argument(_))
    ));
    assert!(matches!(
        complete_upload(
            store,
            &up,
            &[p2.clone(), Part::new(3, "missing"), p5.clone()]
        )
        .await,
        Err(ObjectStoreError::Argument(_))
    ));
    // Non-final part under 5 MiB refused and upload stays open.
    let small_p1 = write_part(store, &up, 1, &b"tiny"[..], 4).await.unwrap();
    assert!(matches!(
        complete_upload(store, &up, &[small_p1, p5.clone()]).await,
        Err(ObjectStoreError::Argument(_))
    ));

    // Complete with unquoted ETag on part 2 and quoted on part 5.
    let unquoted_p2 = Part::new(2, p2.etag.trim_matches('"'));
    let total = complete_upload(store, &up, &[unquoted_p2, p5])
        .await
        .unwrap();
    assert_eq!(total, MIN_PART_BYTES + 123);

    // Completed value is readable as a stream with its content type.
    let mut s = open_stream(store, "mp/target.bin").await.unwrap().unwrap();
    assert_eq!(s.content_type, "application/pdf");
    assert_eq!(s.size, Some(MIN_PART_BYTES + 123));
    let mut got = Vec::new();
    s.body.read_to_end(&mut got).await.unwrap();
    let mut expected = p2_data;
    expected.extend_from_slice(&p5_data);
    assert_eq!(got, expected);

    // Completed upload is gone.
    assert!(matches!(
        complete_upload(store, &up, &[Part::new(2, "x")]).await,
        Err(ObjectStoreError::UploadNotFound(_))
    ));

    // Abort & idempotence.
    let up2 = start_upload(store, "mp/aborted", UploadOptions::new())
        .await
        .unwrap();
    write_part(store, &up2, 1, &b"abc"[..], 3).await.unwrap();
    abort_upload(store, &up2).await.unwrap();
    abort_upload(store, &up2).await.unwrap();
    abort_upload(
        store,
        &Upload {
            key: "mp/never".to_owned(),
            id: "0123456789abcdef0123456789abcdef".to_owned(),
        },
    )
    .await
    .unwrap();
    assert!(matches!(
        write_part(store, &up2, 1, &b"abc"[..], 3).await,
        Err(ObjectStoreError::UploadNotFound(_))
    ));

    // Over max_stream_bytes at completion is refused AND aborted.
    let up3 = start_upload(store, "mp/over", UploadOptions::new())
        .await
        .unwrap();
    let p_a = write_part(
        store,
        &up3,
        1,
        vec![1u8; usize::try_from(MIN_PART_BYTES).unwrap()].as_slice(),
        MIN_PART_BYTES,
    )
    .await
    .unwrap();
    let excess = max_stream - MIN_PART_BYTES + 1;
    let p_b = write_part(
        store,
        &up3,
        2,
        vec![2u8; usize::try_from(excess).unwrap()].as_slice(),
        excess,
    )
    .await
    .unwrap();
    assert!(matches!(
        complete_upload(store, &up3, &[p_a, p_b]).await,
        Err(ObjectStoreError::Argument(_))
    ));
    assert!(matches!(
        write_part(store, &up3, 3, &b"x"[..], 1).await,
        Err(ObjectStoreError::UploadNotFound(_))
    ));
}

#[tokio::test]
async fn memory_store_supports_all_capabilities() {
    let max_bytes = 4096;
    let max_stream = MIN_PART_BYTES + 1024;
    let (stores, _built) = build_app(
        vec![
            ("APP_ENV", "test"),
            ("OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL", BASE_URL),
            ("OBJECT_STORES_SIGNED_URLS_KEY", TEST_KEY),
        ],
        None,
        MemoryStore::new()
            .with_max_bytes(max_bytes)
            .with_max_stream_bytes(max_stream),
    )
    .await
    .unwrap();
    run_driver_capability_tests(
        stores.default_store().unwrap().as_ref(),
        max_bytes,
        max_stream,
    )
    .await;
}

#[tokio::test]
async fn folder_store_supports_all_capabilities_and_interoperable_upload_layout() {
    let dir = tempfile::tempdir().unwrap();
    let max_bytes = 4096;
    let max_stream = MIN_PART_BYTES + 1024;
    let clock = Arc::new(FixedClock::at(ts("2026-12-03T10:00:00Z")));
    let (stores, _built) = build_app(
        vec![
            ("APP_ENV", "test"),
            ("OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL", BASE_URL),
            ("OBJECT_STORES_SIGNED_URLS_KEY", TEST_KEY),
        ],
        Some(clock),
        FolderStore::new(dir.path())
            .with_max_bytes(max_bytes)
            .with_max_stream_bytes(max_stream),
    )
    .await
    .unwrap();
    let store = stores.default_store().unwrap();
    run_driver_capability_tests(store.as_ref(), max_bytes, max_stream).await;

    // Verify Go/Java-compatible .uploads/<id>/meta layout.
    let up = start_upload(
        store,
        "docs/report.csv",
        UploadOptions::new().with_content_type("text/csv"),
    )
    .await
    .unwrap();
    let meta = fs::read_to_string(dir.path().join(".uploads").join(&up.id).join("meta")).unwrap();
    assert_eq!(meta, "docs/report.csv\ntext/csv\n1796292000\n");
    abort_upload(store, &up).await.unwrap();
    assert!(!dir.path().join(".uploads").join(&up.id).exists());
}

#[cfg(unix)]
#[tokio::test]
async fn folder_store_refuses_symlinks_on_streaming_and_listing() {
    let dir = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    fs::write(outside.path().join("secret"), b"nope").unwrap();
    unix_fs::symlink(outside.path(), dir.path().join("escape")).unwrap();
    let root = fs::canonicalize(dir.path()).unwrap();
    let store = FolderObjectStore::new("f", root, 4096);

    assert!(matches!(
        open_stream(&store, "escape/secret").await,
        Err(ObjectStoreError::Failed { .. })
    ));
    assert!(matches!(
        write_stream(
            &store,
            "escape/secret",
            &b"x"[..],
            WriteStreamOptions::new()
        )
        .await,
        Err(ObjectStoreError::Failed { .. })
    ));
    let page = list(&store, ListOptions::new()).await.unwrap();
    assert!(page.entries.is_empty());
    assert_eq!(fs::read(outside.path().join("secret")).unwrap(), b"nope");
}

// ---------------------------------------------------------------------------
// 3. Signed HTTP routes (Axum + tower::ServiceExt::oneshot AND seroni-http Router)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn signed_http_routes_enforce_signature_expiry_headers_and_body_limits() {
    let clock = Arc::new(ManualClock::starting_at(ts("2026-12-03T10:00:00Z")));
    let (stores, _built) = build_app(
        vec![
            ("APP_ENV", "test"),
            ("OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL", BASE_URL),
            ("OBJECT_STORES_SIGNED_URLS_KEY", TEST_KEY),
        ],
        Some(clock.clone()),
        MemoryStore::new().with_max_stream_bytes(1000),
    )
    .await
    .unwrap();
    let store = stores.default_store().unwrap();
    let app = routes::router(stores.clone());

    store
        .put_object("docs/page.html", b"<script>alert(1)</script>", "text/html")
        .await
        .unwrap();

    let read = read_url(store, "docs/page.html", ReadUrlOptions::new())
        .await
        .unwrap();
    let target = path_and_query(&read, BASE_URL);

    // GET returns protective headers and bytes.
    let (status, headers, body) = oneshot_request(&app, Method::GET, &target, &[], None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, b"<script>alert(1)</script>");
    assert_eq!(headers.get(CONTENT_TYPE).unwrap(), "text/html");
    assert_eq!(headers.get(CONTENT_LENGTH).unwrap(), "25");
    assert_eq!(headers.get(X_CONTENT_TYPE_OPTIONS).unwrap(), "nosniff");
    assert_eq!(
        headers.get(CONTENT_SECURITY_POLICY).unwrap(),
        "sandbox; default-src 'none'"
    );
    assert_eq!(headers.get(CACHE_CONTROL).unwrap(), "private, no-store");
    assert!(headers.get(CONTENT_DISPOSITION).is_none());

    // HEAD returns headers with empty body.
    let (status, headers, body) = oneshot_request(&app, Method::HEAD, &target, &[], None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(body.is_empty());
    assert_eq!(headers.get(CONTENT_LENGTH).unwrap(), "25");

    // Download name produces Content-Disposition.
    let dl_read = read_url(
        store,
        "docs/page.html",
        ReadUrlOptions::new().with_download_as("report.html"),
    )
    .await
    .unwrap();
    let (status, headers, _) = oneshot_request(
        &app,
        Method::GET,
        &path_and_query(&dl_read, BASE_URL),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        headers.get(CONTENT_DISPOSITION).unwrap(),
        "attachment; filename=\"report.html\""
    );

    // Missing key returns 404.
    let missing = read_url(store, "docs/nope", ReadUrlOptions::new())
        .await
        .unwrap();
    let (status, _, _) = oneshot_request(
        &app,
        Method::GET,
        &path_and_query(&missing, BASE_URL),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Cookies, Authorization, and unknown query params are ignored.
    let (status, _, _) = oneshot_request(
        &app,
        Method::GET,
        &format!("{target}&utm_source=mail"),
        &[
            (COOKIE.as_str(), "__Host-session=abc"),
            (AUTHORIZATION.as_str(), "Bearer nope"),
        ],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Tampered URLs all return 403 SIGNED_URL_INVALID without leaking internal reasons.
    let sig_pos = target.find("sig=").unwrap();
    let sig = &target[sig_pos + 4..];
    let flipped = if let Some(rest) = sig.strip_prefix('A') {
        format!("B{rest}")
    } else {
        format!("A{}", &sig[1..])
    };
    let bad_targets = [
        target.replace(sig, &flipped),
        target.replace(sig, &sig[..20]),
        target.replace(sig, "!!!"),
        target.replace(&format!("&sig={sig}"), ""),
        target.replace("&kid=k1", ""),
        target.replace("kid=k1", "kid=k9"),
        target.replace("v=1", "v=2"),
        target.replace("v=1&", ""),
        target.replace("exp=1796292900", "exp=1999999999"),
        target.replace("exp=1796292900", "exp=01796292900"),
        target.replace("page.html", "other.html"),
        format!("{target}&key=docs%2Fother.html"),
        format!("{target}&sig={sig}"),
        format!("{target}&dl=x.html"),
        format!("{target}&ct=text%2Fplain"),
        format!("{target}&len=5"),
        format!("{target}&upload=abc&part=1"),
        target.replace("/object-stores/t?", "/object-stores/u?"),
        format!("{target}&x=%zz"),
    ];
    for bad in &bad_targets {
        let (status, _, body) = oneshot_request(&app, Method::GET, bad, &[], None).await;
        let text = String::from_utf8_lossy(&body);
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "expected 403 for {bad}: {text}"
        );
        assert!(text.contains(CODE_INVALID), "{bad}: {text}");
        assert!(!text.contains("signature does not"), "{bad}: {text}");
        assert!(!text.contains("kid"), "{bad}: {text}");
    }

    // PUT to read URL -> 403; DELETE -> 405.
    let (status, _, body) =
        oneshot_request(&app, Method::PUT, &target, &[], Some(b"x".to_vec())).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(String::from_utf8_lossy(&body).contains(CODE_INVALID));

    let (status, _, _) = oneshot_request(&app, Method::DELETE, &target, &[], None).await;
    assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED);

    // PUT write URL enforces Content-Length, max_signed_body, Content-Type.
    let write = write_url(
        store,
        "up/a.txt",
        WriteUrlOptions::new(5).with_content_type("text/plain"),
    )
    .await
    .unwrap();
    let w_target = path_and_query(&write, BASE_URL);

    // GET to write URL -> 403.
    let (status, _, _) = oneshot_request(&app, Method::GET, &w_target, &[], None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Missing Content-Length -> 411 LENGTH_REQUIRED.
    let req_no_len = Request::builder()
        .method(Method::PUT)
        .uri(&w_target)
        .header(CONTENT_TYPE, "text/plain")
        .body(Body::from("12345"))
        .unwrap();
    let resp_no_len = app.clone().oneshot(req_no_len).await.unwrap();
    assert_eq!(resp_no_len.status(), StatusCode::LENGTH_REQUIRED);
    let body_no_len = resp_no_len.into_body().collect().await.unwrap().to_bytes();
    assert!(String::from_utf8_lossy(&body_no_len).contains(CODE_LENGTH_REQUIRED));

    // Over max_signed_body (1000) -> 413 PAYLOAD_TOO_LARGE.
    let (status, _, _) = oneshot_request(
        &app,
        Method::PUT,
        &w_target,
        &[("Content-Type", "text/plain")],
        Some(vec![0u8; 1001]),
    )
    .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);

    // Wrong length -> 400 VALIDATION.
    let (status, _, body) = oneshot_request(
        &app,
        Method::PUT,
        &w_target,
        &[("Content-Type", "text/plain")],
        Some(b"1234".to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(String::from_utf8_lossy(&body).contains("VALIDATION"));

    // Wrong content type -> 400 VALIDATION.
    let (status, _, _) = oneshot_request(
        &app,
        Method::PUT,
        &w_target,
        &[("Content-Type", "text/html")],
        Some(b"12345".to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(store.get("up/a.txt").await.unwrap(), None);

    // Exact length and trimmed Content-Type -> 200, stored, repeatable.
    let (status, headers, body) = oneshot_request(
        &app,
        Method::PUT,
        &w_target,
        &[("Content-Type", " text/plain ")],
        Some(b"12345".to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(body.is_empty());
    assert!(headers.get(ETAG).is_none());
    assert_eq!(
        store.get_object("up/a.txt").await.unwrap().unwrap(),
        StoredObject::new(b"12345".to_vec(), "text/plain")
    );
    let (status, _, _) = oneshot_request(
        &app,
        Method::PUT,
        &w_target,
        &[("Content-Type", "text/plain")],
        Some(b"abcde".to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(store.get("up/a.txt").await.unwrap().unwrap(), b"abcde");

    // Part URL via HTTP PUT -> returns ETag, completes upload, finished upload returns 404.
    let up = start_upload(store, "up/parts.bin", UploadOptions::new())
        .await
        .unwrap();
    let p_url = part_url(store, &up, 1, PartUrlOptions::new(4))
        .await
        .unwrap();
    let p_target = path_and_query(&p_url, BASE_URL);
    let (status, _, _) = oneshot_request(
        &app,
        Method::PUT,
        &p_target.replace("&part=1&", "&part=2&"),
        &[],
        Some(b"part".to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, headers, body) =
        oneshot_request(&app, Method::PUT, &p_target, &[], Some(b"part".to_vec())).await;
    assert_eq!(status, StatusCode::OK);
    assert!(body.is_empty());
    let etag = headers.get(ETAG).unwrap().to_str().unwrap().to_owned();
    assert!(etag.starts_with('"') && etag.ends_with('"'));

    let n = complete_upload(store, &up, &[Part::new(1, etag)])
        .await
        .unwrap();
    assert_eq!(n, 4);
    assert_eq!(store.get("up/parts.bin").await.unwrap().unwrap(), b"part");

    // Upload is finished: PUT to its part URL returns 404.
    let (status, _, _) =
        oneshot_request(&app, Method::PUT, &p_target, &[], Some(b"part".to_vec())).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Expiry check: 1 second before expiry works, at expiry returns SIGNED_URL_EXPIRED,
    // forged expired URL returns SIGNED_URL_INVALID (signature checked before expiry!).
    clock.advance(SignedDuration::from_secs(15 * 60 - 1));
    let (status, _, _) = oneshot_request(&app, Method::GET, &target, &[], None).await;
    assert_eq!(status, StatusCode::OK);

    clock.advance(SignedDuration::from_secs(1));
    let (status, _, body) = oneshot_request(&app, Method::GET, &target, &[], None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(String::from_utf8_lossy(&body).contains(CODE_EXPIRED));

    let forged_expired = target.replace(sig, &flipped);
    let (status, _, body) = oneshot_request(&app, Method::GET, &forged_expired, &[], None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(String::from_utf8_lossy(&body).contains(CODE_INVALID));
}

#[tokio::test]
async fn fw_http_router_mount_serves_signed_read_and_write() {
    let dir = tempfile::tempdir().unwrap();
    let (stores, _built) = build_app(
        vec![
            ("APP_ENV", "test"),
            ("OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL", BASE_URL),
            ("OBJECT_STORES_SIGNED_URLS_KEY", TEST_KEY),
            ("OBJECT_STORES_SIGNED_URLS_PATH", "/files/v1"),
        ],
        None,
        FolderStore::new(dir.path()),
    )
    .await
    .unwrap();
    let store = stores.default_store().unwrap();

    let mut router = FwRouter::new();
    routes::mount(&mut router, stores.clone());
    let dispatcher = router.build(DispatcherConfig::default()).unwrap();
    let client = TestClient::new(dispatcher);

    let write = write_url(
        store,
        "notes/hello.txt",
        WriteUrlOptions::new(5).with_content_type("text/plain"),
    )
    .await
    .unwrap();
    let w_target = path_and_query(&write, BASE_URL);
    assert!(w_target.starts_with("/files/v1/t?"));

    let mut req = seroni_http::Request::new(Method::PUT, &w_target);
    req.headers
        .insert(CONTENT_TYPE, "text/plain".parse().unwrap());
    req.headers.insert(CONTENT_LENGTH, "5".parse().unwrap());
    req.body = bytes::Bytes::from_static(b"hello");
    let resp = client.send(req).await;
    assert_eq!(resp.status, StatusCode::OK);

    let read = read_url(store, "notes/hello.txt", ReadUrlOptions::new())
        .await
        .unwrap();
    let r_target = path_and_query(&read, BASE_URL);
    let resp = client
        .send(seroni_http::Request::new(Method::GET, &r_target))
        .await;
    assert_eq!(resp.status, StatusCode::OK);
    assert_eq!(resp.body.as_ref(), b"hello");
    assert_eq!(resp.headers.get(X_CONTENT_TYPE_OPTIONS).unwrap(), "nosniff");
}

// ---------------------------------------------------------------------------
// 4. Key rotation, process key, config settings, auth fallback, APP_ENV rules
// ---------------------------------------------------------------------------

#[tokio::test]
async fn signing_key_rotation_verifies_previous_and_current_keys() {
    let (older, _b1) = build_app(
        vec![
            ("APP_ENV", "test"),
            ("OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL", BASE_URL),
            ("OBJECT_STORES_SIGNED_URLS_KEY", TEST_KEY),
        ],
        None,
        MemoryStore::new(),
    )
    .await
    .unwrap();
    let rotated = format!("k2:{OTHER_KEY_BYTES},{TEST_KEY}");
    let (newer, _b2) = build_app(
        vec![
            ("APP_ENV", "test"),
            ("OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL", BASE_URL),
            ("OBJECT_STORES_SIGNED_URLS_KEY", rotated.as_str()),
        ],
        None,
        MemoryStore::new(),
    )
    .await
    .unwrap();

    older.default_store().unwrap().put("a", b"x").await.unwrap();
    newer.default_store().unwrap().put("a", b"x").await.unwrap();

    let old_url = read_url(older.default_store().unwrap(), "a", ReadUrlOptions::new())
        .await
        .unwrap();
    let new_url = read_url(newer.default_store().unwrap(), "a", ReadUrlOptions::new())
        .await
        .unwrap();
    assert!(old_url.url().contains("&kid=k1&"));
    assert!(new_url.url().contains("&kid=k2&"));

    let older_app = routes::router(older);
    let newer_app = routes::router(newer);

    // Newer verifies old key.
    let (status, _, _) = oneshot_request(
        &newer_app,
        Method::GET,
        &path_and_query(&old_url, BASE_URL),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Older refuses new key.
    let (status, _, _) = oneshot_request(
        &older_app,
        Method::GET,
        &path_and_query(&new_url, BASE_URL),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn process_signing_key_is_unique_per_instance_in_local_and_test() {
    let (one, _b1) = build_app(
        vec![
            ("APP_ENV", "test"),
            ("OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL", BASE_URL),
        ],
        None,
        MemoryStore::new(),
    )
    .await
    .unwrap();
    let (two, _b2) = build_app(
        vec![
            ("APP_ENV", "test"),
            ("OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL", BASE_URL),
        ],
        None,
        MemoryStore::new(),
    )
    .await
    .unwrap();

    one.default_store().unwrap().put("a", b"1").await.unwrap();
    two.default_store().unwrap().put("a", b"1").await.unwrap();

    let u = read_url(one.default_store().unwrap(), "a", ReadUrlOptions::new())
        .await
        .unwrap();
    assert!(u.url().contains("&kid=process&"));

    let (status, _, _) = oneshot_request(
        &routes::router(one),
        Method::GET,
        &path_and_query(&u, BASE_URL),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, _, _) = oneshot_request(
        &routes::router(two),
        Method::GET,
        &path_and_query(&u, BASE_URL),
        &[],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn without_public_base_url_signing_returns_unsupported() {
    let (stores, _built) = build_app(vec![("APP_ENV", "test")], None, MemoryStore::new())
        .await
        .unwrap();
    let store = stores.default_store().unwrap();

    let e1 = read_url(store, "a", ReadUrlOptions::new())
        .await
        .unwrap_err();
    assert!(
        matches!(e1, ObjectStoreError::Unsupported(ref m) if m.contains("object-stores.signed-urls.public-base-url")),
        "{e1}"
    );
    let e2 = write_url(store, "a", WriteUrlOptions::new(1))
        .await
        .unwrap_err();
    assert!(matches!(e2, ObjectStoreError::Unsupported(_)));

    let up = start_upload(store, "a", UploadOptions::new())
        .await
        .unwrap();
    let e3 = part_url(store, &up, 1, PartUrlOptions::new(1))
        .await
        .unwrap_err();
    assert!(matches!(e3, ObjectStoreError::Unsupported(_)));

    // Streaming works without public-base-url.
    write_stream(store, "a", &b"ok"[..], WriteStreamOptions::new())
        .await
        .unwrap();
}

#[tokio::test]
async fn public_base_url_defaults_to_auth_public_base_url() {
    struct FakeAuthModule;
    impl Module for FakeAuthModule {
        type Declared = ();
        fn id(&self) -> ModuleId {
            ModuleId::of("auth")
        }
        fn declare(self, d: &mut Declarations<'_>) {
            d.claim_component("auth");
            let _ = d.setting(Setting::<String>::new(
                Key::of("auth.public-base-url"),
                "Auth public base URL",
            ));
        }
    }

    let dir = tempfile::tempdir().unwrap();
    let mut app = AppBuilder::new(AppName::of("auth-fallback-test"))
        .config_dir(dir.path().join("none"))
        .environment(Environment::from_pairs([
            ("APP_ENV", "test"),
            ("AUTH_PUBLIC_BASE_URL", "https://orders.example.test/"),
        ]));
    app.module(FakeAuthModule);
    let declared = app.module(ObjectStoresModule);
    let out = Arc::new(Mutex::new(None));
    let slot = Arc::clone(&out);
    let _built = app
        .configure()
        .await
        .unwrap()
        .build(async move |boot: &mut Boot| {
            let stores = ObjectStores::builder()
                .declared(declared)
                .store("docs", MemoryStore::new())
                .build(boot)
                .await?;
            *slot.lock().unwrap() = Some(stores);
            Ok(())
        })
        .await
        .unwrap();
    let stores = out.lock().unwrap().take().unwrap();
    let u = read_url(stores.default_store().unwrap(), "a", ReadUrlOptions::new())
        .await
        .unwrap();
    assert!(
        u.url()
            .starts_with("https://orders.example.test/object-stores/docs?v=1&key=a&exp="),
        "{}",
        u.url()
    );
}

#[tokio::test]
async fn invalid_signed_url_and_upload_settings_fail_startup_without_leaking_key() {
    let bad_colon = format!("no-colon-{TEST_KEY_BYTES}");
    let dup_kid = format!("{TEST_KEY},k1:{OTHER_KEY_BYTES}");
    let three_keys = format!("{TEST_KEY},k2:{OTHER_KEY_BYTES},k3:{OTHER_KEY_BYTES}");

    let cases: Vec<(Vec<(&str, &str)>, &str)> = vec![
        (
            vec![
                ("APP_ENV", "test"),
                ("OBJECT_STORES_SIGNED_URLS_KEY", bad_colon.as_str()),
            ],
            "object-stores.signed-urls.key",
        ),
        (
            vec![
                ("APP_ENV", "test"),
                ("OBJECT_STORES_SIGNED_URLS_KEY", "k1:c2hvcnQ"),
            ],
            "32 to 64 bytes",
        ),
        (
            vec![
                ("APP_ENV", "test"),
                ("OBJECT_STORES_SIGNED_URLS_KEY", dup_kid.as_str()),
            ],
            "given twice",
        ),
        (
            vec![
                ("APP_ENV", "test"),
                ("OBJECT_STORES_SIGNED_URLS_KEY", three_keys.as_str()),
            ],
            "at most two",
        ),
        (
            vec![
                ("APP_ENV", "test"),
                (
                    "OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL",
                    "orders.example.test",
                ),
            ],
            "absolute URL",
        ),
        (
            vec![
                ("APP_ENV", "test"),
                (
                    "OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL",
                    "https://orders.example.test/?x=1",
                ),
            ],
            "absolute URL",
        ),
        (
            vec![
                ("APP_ENV", "production"),
                (
                    "OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL",
                    "http://orders.example.test",
                ),
            ],
            "must be https",
        ),
        (
            vec![
                ("APP_ENV", "production"),
                (
                    "OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL",
                    "https://orders.example.test",
                ),
            ],
            "object-stores.signed-urls.key",
        ),
        (
            vec![
                ("APP_ENV", "test"),
                ("OBJECT_STORES_SIGNED_URLS_PATH", "files/"),
            ],
            "object-stores.signed-urls.path",
        ),
        (
            vec![
                ("APP_ENV", "test"),
                ("OBJECT_STORES_SIGNED_URLS_PATH", "/files/{store}"),
            ],
            "object-stores.signed-urls.path",
        ),
        (
            vec![("APP_ENV", "test"), ("OBJECT_STORES_UPLOADS_MAX_AGE", "5m")],
            "object-stores.uploads.max-age",
        ),
        (
            vec![
                ("APP_ENV", "test"),
                ("OBJECT_STORES_UPLOADS_CLEANUP_INTERVAL", "1s"),
            ],
            "object-stores.uploads.cleanup-interval",
        ),
    ];

    for (env_pairs, want) in cases {
        let err = build_app(env_pairs.clone(), None, MemoryStore::new())
            .await
            .unwrap_err();
        let full = err
            .problems()
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>()
            .join("; ");
        assert!(full.contains(want), "{env_pairs:?}: {full}");
        assert!(!full.contains(TEST_KEY_BYTES), "leaked key: {full}");
        assert!(!full.contains(OTHER_KEY_BYTES), "leaked key: {full}");
    }

    // Outside local/test, production succeeds WITH key, or without public-base-url.
    build_app(
        vec![
            ("APP_ENV", "production"),
            (
                "OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL",
                "https://orders.example.test",
            ),
            ("OBJECT_STORES_SIGNED_URLS_KEY", TEST_KEY),
        ],
        None,
        MemoryStore::new(),
    )
    .await
    .unwrap();

    build_app(vec![("APP_ENV", "production")], None, MemoryStore::new())
        .await
        .unwrap();
}

// ---------------------------------------------------------------------------
// 5. Unsupported driver fallback
// ---------------------------------------------------------------------------

struct BareStore(MemoryObjectStore);

impl ObjectStore for BareStore {
    fn name(&self) -> &str {
        self.0.name()
    }
    fn put_object<'a>(
        &'a self,
        key: &'a str,
        content: &'a [u8],
        content_type: &'a str,
    ) -> BoxFuture<'a, Result<(), ObjectStoreError>> {
        self.0.put_object(key, content, content_type)
    }
    fn get_object<'a>(
        &'a self,
        key: &'a str,
    ) -> BoxFuture<'a, Result<Option<StoredObject>, ObjectStoreError>> {
        self.0.get_object(key)
    }
    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), ObjectStoreError>> {
        self.0.delete(key)
    }
}

#[tokio::test]
async fn driver_without_capabilities_returns_unsupported_and_keeps_whole_value_ops() {
    let bare = BareStore(MemoryObjectStore::new("bare", 1024));
    let up = Upload {
        key: "a".to_owned(),
        id: "x".to_owned(),
    };
    let errs = [
        read_url(&bare, "a", ReadUrlOptions::new())
            .await
            .unwrap_err(),
        write_url(&bare, "a", WriteUrlOptions::new(1))
            .await
            .unwrap_err(),
        open_stream(&bare, "a").await.unwrap_err(),
        write_stream(&bare, "a", &b"x"[..], WriteStreamOptions::new())
            .await
            .unwrap_err(),
        list(&bare, ListOptions::new()).await.unwrap_err(),
        start_upload(&bare, "a", UploadOptions::new())
            .await
            .unwrap_err(),
        part_url(&bare, &up, 1, PartUrlOptions::new(1))
            .await
            .unwrap_err(),
        write_part(&bare, &up, 1, &b"x"[..], 1).await.unwrap_err(),
        complete_upload(&bare, &up, &[Part::new(1, "etag")])
            .await
            .unwrap_err(),
        abort_upload(&bare, &up).await.unwrap_err(),
        abort_expired_uploads(&bare, ts("2026-12-03T10:00:00Z"))
            .await
            .unwrap_err(),
    ];
    for (i, err) in errs.iter().enumerate() {
        assert!(
            matches!(err, ObjectStoreError::Unsupported(m) if m.contains("object store 'bare'")),
            "op {}: {err}",
            i + 1
        );
    }
    bare.put("a", b"ok").await.unwrap();
    assert_eq!(bare.get("a").await.unwrap().unwrap(), b"ok");
}

// ---------------------------------------------------------------------------
// 6. Background abandoned-upload clean-up loop & abort_expired_uploads
// ---------------------------------------------------------------------------

#[tokio::test]
async fn abandoned_uploads_are_cleaned_by_background_loop() {
    let dir = tempfile::tempdir().unwrap();
    let start = ts("2026-12-01T08:00:00Z");

    let (first, _b1) = build_app(
        vec![("APP_ENV", "test")],
        Some(Arc::new(FixedClock::at(start))),
        FolderStore::new(dir.path()),
    )
    .await
    .unwrap();
    let abandoned = start_upload(
        first.default_store().unwrap(),
        "a/abandoned.bin",
        UploadOptions::new(),
    )
    .await
    .unwrap();
    write_part(
        first.default_store().unwrap(),
        &abandoned,
        1,
        &b"part"[..],
        4,
    )
    .await
    .unwrap();

    // Second upload 1 hour later (23h old when clean-up runs -> kept).
    let (young, _b2) = build_app(
        vec![("APP_ENV", "test")],
        Some(Arc::new(FixedClock::at(
            start + SignedDuration::from_hours(1),
        ))),
        FolderStore::new(dir.path()),
    )
    .await
    .unwrap();
    let kept = start_upload(
        young.default_store().unwrap(),
        "a/kept.bin",
        UploadOptions::new(),
    )
    .await
    .unwrap();

    // Start app 24h + 1m later: clean-up loop runs immediately at start-up.
    let (later, built) = build_app(
        vec![("APP_ENV", "test")],
        Some(Arc::new(FixedClock::at(
            start + SignedDuration::from_hours(24) + SignedDuration::from_mins(1),
        ))),
        FolderStore::new(dir.path()),
    )
    .await
    .unwrap();
    let running = built.start().await.unwrap();

    let mut cleaned = false;
    for _ in 0..100 {
        if matches!(
            write_part(
                later.default_store().unwrap(),
                &abandoned,
                1,
                &b"part"[..],
                4
            )
            .await,
            Err(ObjectStoreError::UploadNotFound(_))
        ) {
            cleaned = true;
            break;
        }
        time::sleep(Duration::from_millis(20)).await;
    }
    assert!(cleaned, "abandoned upload was not cleaned by the loop");

    // Young upload is still open.
    write_part(later.default_store().unwrap(), &kept, 1, &b"part"[..], 4)
        .await
        .unwrap();

    running.shutdown().await;
}

#[tokio::test]
async fn abort_expired_uploads_aborts_only_old_uploads_on_memory_store() {
    let clock = Arc::new(ManualClock::starting_at(ts("2026-12-03T10:00:00Z")));
    let store = MemoryObjectStore::new("m", 1024).with_clock(clock.clone());
    let old = start_upload(&store, "old", UploadOptions::new())
        .await
        .unwrap();
    clock.advance(SignedDuration::from_hours(2));
    let recent = start_upload(&store, "recent", UploadOptions::new())
        .await
        .unwrap();

    let count = abort_expired_uploads(&store, ts("2026-12-03T11:00:00Z"))
        .await
        .unwrap();
    assert_eq!(count, 1);
    assert!(matches!(
        write_part(&store, &old, 1, &b"x"[..], 1).await,
        Err(ObjectStoreError::UploadNotFound(_))
    ));
    write_part(&store, &recent, 1, &b"x"[..], 1).await.unwrap();
}

#[test]
fn expiry_and_part_constants_match_contract() {
    assert_eq!(MIN_URL_EXPIRY, Duration::from_secs(1));
    assert_eq!(MAX_URL_EXPIRY, Duration::from_secs(7 * 24 * 3600));
    assert_eq!(MIN_PART_BYTES, 5 * 1024 * 1024);
    assert_eq!(MAX_PARTS, 10_000);
    assert_eq!(MAX_LIST_LIMIT, 1_000);
}
