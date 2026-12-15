//! The s3 driver against an in-process S3: the real AWS SDK over real HTTP, path-style GET, PUT,
//! DELETE, HEAD bucket, ListObjectsV2, presigned URLs, and multipart uploads.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)] // helpers of a test crate, as tests (clippy.toml)

use std::collections::BTreeMap;
use std::env;
use std::io;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Once};
use std::time::Duration;

use jiff::Timestamp;
use seroni_core::config::Environment;
use seroni_core::{AppBuilder, AppName, Boot, Clock, FixedClock, StartupError};
use seroni_objectstore::testing::ObjectStoreHarness;
use seroni_objectstore::{
    ListOptions, MIN_PART_BYTES, ObjectStore, ObjectStoreError, ObjectStores, Part, PartUrlOptions,
    ReadUrlOptions, S3Store, UploadOptions, WriteStreamOptions, WriteUrlOptions,
    abort_expired_uploads, abort_upload, complete_upload, list, open_stream, part_url, read_url,
    start_upload, write_part, write_stream, write_url,
};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;
use url::Url;

const BUCKET: &str = "test-bucket";

/// The SDK's default chain finds credentials in the environment.
fn test_credentials() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        #[expect(
            unsafe_code,
            reason = "set once, before any SDK client of this test process exists, so no thread is reading the environment"
        )]
        // SAFETY: every test calls this before building a client; nothing else touches the environment.
        unsafe {
            env::set_var("AWS_ACCESS_KEY_ID", "test");
            env::set_var("AWS_SECRET_ACCESS_KEY", "test");
        }
    });
}

struct FakeUpload {
    key: String,
    content_type: Option<String>,
    initiated: String,
    parts: BTreeMap<u32, Vec<u8>>,
}

#[derive(Default)]
struct State {
    objects: BTreeMap<String, (Vec<u8>, Option<String>)>,
    uploads: BTreeMap<String, FakeUpload>,
    next_upload_id: u64,
}

fn etag_of(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    format!("\"{}\"", hex::encode(&digest[..16]))
}

struct FakeS3 {
    endpoint: String,
    state: Arc<Mutex<State>>,
    /// Answer this many more requests with 403 (not retried by the SDK).
    fail_next: Arc<AtomicUsize>,
    server: JoinHandle<()>,
}

impl Drop for FakeS3 {
    fn drop(&mut self) {
        self.server.abort();
    }
}

impl FakeS3 {
    async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let state = Arc::new(Mutex::new(State::default()));
        let fail_next = Arc::new(AtomicUsize::new(0));
        let (s, f) = (Arc::clone(&state), Arc::clone(&fail_next));
        let server = tokio::spawn(async move {
            loop {
                let Ok((socket, _)) = listener.accept().await else {
                    return;
                };
                let (s, f) = (Arc::clone(&s), Arc::clone(&f));
                tokio::spawn(async move {
                    if let Err(e) = serve(socket, &s, &f).await {
                        eprintln!("fake S3: {e}");
                    }
                });
            }
        });
        Self {
            endpoint,
            state,
            fail_next,
            server,
        }
    }

    fn object(&self, key: &str) -> Option<Vec<u8>> {
        self.state
            .lock()
            .unwrap()
            .objects
            .get(key)
            .map(|(b, _)| b.clone())
    }

    fn put_raw(&self, key: &str, content: Vec<u8>) {
        self.state
            .lock()
            .unwrap()
            .objects
            .insert(key.to_owned(), (content, None));
    }

    fn set_upload_initiated(&self, upload_id: &str, iso_utc: &str) {
        if let Some(u) = self.state.lock().unwrap().uploads.get_mut(upload_id) {
            u.initiated = iso_utc.to_owned();
        }
    }

    fn open_upload_count(&self) -> usize {
        self.state.lock().unwrap().uploads.len()
    }
}

struct Request {
    method: String,
    path: String,
    content_type: Option<String>,
    body: Vec<u8>,
}

/// Reads one request (headers, then a body by `Content-Length` or HTTP chunking; an `aws-chunked`
/// body is decoded too).
async fn read_request(socket: &mut TcpStream) -> io::Result<Request> {
    let mut buf = Vec::new();
    let head_end = loop {
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
        let mut chunk = [0u8; 4096];
        let n = socket.read(&mut chunk).await?;
        if n == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        buf.extend_from_slice(&chunk[..n]);
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).into_owned();
    let mut lines = head.lines();
    let mut first = lines.next().unwrap_or_default().split(' ');
    let method = first.next().unwrap_or_default().to_owned();
    let path = first.next().unwrap_or_default().to_owned();
    let header = |name: &str| {
        lines
            .clone()
            .filter_map(|l| l.split_once(':'))
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.trim().to_owned())
    };
    let length: usize = header("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    let http_chunked = header("transfer-encoding").is_some_and(|v| v.contains("chunked"));
    let aws_chunked = header("content-encoding").is_some_and(|v| v.contains("aws-chunked"));
    let mut body = buf[head_end..].to_vec();
    if http_chunked {
        while !body.ends_with(b"0\r\n\r\n") {
            let mut chunk = [0u8; 4096];
            let n = socket.read(&mut chunk).await?;
            if n == 0 {
                break;
            }
            body.extend_from_slice(&chunk[..n]);
        }
        body = decode_chunks(&body);
    } else {
        while body.len() < length {
            let mut chunk = [0u8; 4096];
            let n = socket.read(&mut chunk).await?;
            if n == 0 {
                break;
            }
            body.extend_from_slice(&chunk[..n]);
        }
    }
    if aws_chunked {
        body = decode_chunks(&body);
    }
    let content_type = header("content-type");
    Ok(Request {
        method,
        path,
        content_type,
        body,
    })
}

/// `<hex size>[;extension]\r\n<data>\r\n` frames up to a zero-size frame (HTTP and aws-chunked).
fn decode_chunks(mut raw: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    while let Some(eol) = raw.windows(2).position(|w| w == b"\r\n") {
        let size_text = String::from_utf8_lossy(&raw[..eol]);
        let size_text = size_text.split(';').next().unwrap_or_default();
        let Ok(size) = usize::from_str_radix(size_text.trim(), 16) else {
            break;
        };
        if size == 0 || raw.len() < eol + 2 + size {
            break;
        }
        out.extend_from_slice(&raw[eol + 2..eol + 2 + size]);
        raw = raw.get(eol + 2 + size + 2..).unwrap_or_default();
    }
    out
}

fn percent_decode(text: &str) -> String {
    let b = text.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        match (b[i], b.get(i + 1..i + 3)) {
            (b'%', Some(hex)) if u8::from_str_radix(&String::from_utf8_lossy(hex), 16).is_ok() => {
                out.push(u8::from_str_radix(&String::from_utf8_lossy(hex), 16).unwrap());
                i += 3;
            }
            (b'+', _) => {
                out.push(b' ');
                i += 1;
            }
            (c, _) => {
                out.push(c);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_query(raw: &str) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    if raw.is_empty() {
        return map;
    }
    for pair in raw.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = match pair.split_once('=') {
            Some((k, v)) => (percent_decode(k), percent_decode(v)),
            None => (percent_decode(pair), String::new()),
        };
        map.insert(k, v);
    }
    map
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn xml_error(code: &str) -> Vec<u8> {
    format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?><Error><Code>{code}</Code><Message>{code}</Message><RequestId>1</RequestId></Error>").into_bytes()
}

/// Extracts `(PartNumber, ETag)` pairs from an S3 CompleteMultipartUpload XML body.
fn parse_complete_parts(body: &[u8]) -> Vec<(u32, String)> {
    let text = String::from_utf8_lossy(body);
    let mut parts = Vec::new();
    for chunk in text.split("<Part>").skip(1) {
        let num = chunk
            .split("<PartNumber>")
            .nth(1)
            .and_then(|s| s.split("</PartNumber>").next())
            .and_then(|s| s.trim().parse::<u32>().ok());
        let etag = chunk
            .split("<ETag>")
            .nth(1)
            .and_then(|s| s.split("</ETag>").next())
            .map(|s| s.trim().replace("&quot;", "\""));
        if let (Some(n), Some(t)) = (num, etag) {
            parts.push((n, t));
        }
    }
    parts
}

async fn serve(
    mut socket: TcpStream,
    state: &Mutex<State>,
    fail_next: &AtomicUsize,
) -> io::Result<()> {
    let request = read_request(&mut socket).await?;
    let (raw_path, raw_query) = request.path.split_once('?').unwrap_or((&request.path, ""));
    let query = parse_query(raw_query);
    let path = percent_decode(raw_path.trim_start_matches('/'));
    let (bucket, key) = path.split_once('/').unwrap_or((path.as_str(), ""));
    let failing = fail_next
        .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1))
        .is_ok();

    let (status, headers, body): (&str, String, Vec<u8>) = if failing {
        ("403 Forbidden", String::new(), xml_error("AccessDenied"))
    } else if bucket != BUCKET {
        ("404 Not Found", String::new(), xml_error("NoSuchBucket"))
    } else if key.is_empty() {
        // Bucket-level operations: HEAD bucket, ListObjectsV2, ListMultipartUploads
        if request.method == "HEAD" {
            ("200 OK", String::new(), Vec::new())
        } else if request.method == "GET" && query.contains_key("uploads") {
            let prefix = query.get("prefix").map(String::as_str).unwrap_or("");
            let state = state.lock().unwrap();
            let mut xml = String::from(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?><ListMultipartUploadsResult><IsTruncated>false</IsTruncated>",
            );
            for (uid, u) in &state.uploads {
                if u.key.starts_with(prefix) {
                    xml.push_str(&format!(
                        "<Upload><Key>{}</Key><UploadId>{}</UploadId><Initiated>{}</Initiated></Upload>",
                        xml_escape(&u.key),
                        xml_escape(uid),
                        xml_escape(&u.initiated)
                    ));
                }
            }
            xml.push_str("</ListMultipartUploadsResult>");
            (
                "200 OK",
                "Content-Type: application/xml\r\n".to_owned(),
                xml.into_bytes(),
            )
        } else if request.method == "GET" {
            let prefix = query.get("prefix").map(String::as_str).unwrap_or("");
            let start_after = query.get("start-after").map(String::as_str).unwrap_or("");
            let max_keys: usize = query
                .get("max-keys")
                .and_then(|s| s.parse().ok())
                .unwrap_or(1000);
            let state = state.lock().unwrap();
            let mut matching: Vec<(&String, usize)> = state
                .objects
                .iter()
                .filter(|(k, _)| k.starts_with(prefix) && k.as_str() > start_after)
                .map(|(k, (v, _))| (k, v.len()))
                .collect();
            let is_truncated = matching.len() > max_keys;
            if is_truncated {
                matching.truncate(max_keys);
            }
            let mut xml = format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?><ListBucketResult><IsTruncated>{is_truncated}</IsTruncated>"
            );
            for (k, size) in matching {
                xml.push_str(&format!(
                    "<Contents><Key>{}</Key><Size>{size}</Size></Contents>",
                    xml_escape(k)
                ));
            }
            xml.push_str("</ListBucketResult>");
            (
                "200 OK",
                "Content-Type: application/xml\r\n".to_owned(),
                xml.into_bytes(),
            )
        } else {
            ("405 Method Not Allowed", String::new(), Vec::new())
        }
    } else if query.contains_key("uploads") && request.method == "POST" {
        // CreateMultipartUpload
        let mut state = state.lock().unwrap();
        state.next_upload_id += 1;
        let id = format!("upload-{}-fake", state.next_upload_id);
        state.uploads.insert(
            id.clone(),
            FakeUpload {
                key: key.to_owned(),
                content_type: request.content_type,
                initiated: "2026-12-03T10:00:00.000Z".to_owned(),
                parts: BTreeMap::new(),
            },
        );
        let xml = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?><InitiateMultipartUploadResult><Bucket>{BUCKET}</Bucket><Key>{}</Key><UploadId>{id}</UploadId></InitiateMultipartUploadResult>",
            xml_escape(key)
        );
        (
            "200 OK",
            "Content-Type: application/xml\r\n".to_owned(),
            xml.into_bytes(),
        )
    } else if let Some(upload_id) = query.get("uploadId") {
        // UploadPart, ListParts, CompleteMultipartUpload, AbortMultipartUpload
        let mut state = state.lock().unwrap();
        let valid = state.uploads.get(upload_id).is_some_and(|u| u.key == key);
        if !valid {
            ("404 Not Found", String::new(), xml_error("NoSuchUpload"))
        } else {
            match request.method.as_str() {
                "PUT" => {
                    let part_num: u32 = query
                        .get("partNumber")
                        .and_then(|s| s.parse().ok())
                        .unwrap_or(0);
                    let etag = etag_of(&request.body);
                    state
                        .uploads
                        .get_mut(upload_id)
                        .unwrap()
                        .parts
                        .insert(part_num, request.body);
                    ("200 OK", format!("ETag: {etag}\r\n"), Vec::new())
                }
                "GET" => {
                    let u = state.uploads.get(upload_id).unwrap();
                    let mut xml = String::from(
                        "<?xml version=\"1.0\" encoding=\"UTF-8\"?><ListPartsResult><IsTruncated>false</IsTruncated>",
                    );
                    for (num, data) in &u.parts {
                        xml.push_str(&format!(
                            "<Part><PartNumber>{num}</PartNumber><ETag>{}</ETag><Size>{}</Size></Part>",
                            xml_escape(&etag_of(data)),
                            data.len()
                        ));
                    }
                    xml.push_str("</ListPartsResult>");
                    (
                        "200 OK",
                        "Content-Type: application/xml\r\n".to_owned(),
                        xml.into_bytes(),
                    )
                }
                "DELETE" => {
                    state.uploads.remove(upload_id);
                    ("204 No Content", String::new(), Vec::new())
                }
                "POST" => {
                    let asked = parse_complete_parts(&request.body);
                    let mut assembled = Vec::new();
                    let mut err_code: Option<&str> = None;
                    {
                        let u = state.uploads.get(upload_id).unwrap();
                        for (i, (num, tag)) in asked.iter().enumerate() {
                            let Some(data) = u.parts.get(num) else {
                                err_code = Some("InvalidPart");
                                break;
                            };
                            if etag_of(data).trim_matches('"') != tag.trim_matches('"') {
                                err_code = Some("InvalidPart");
                                break;
                            }
                            if i + 1 < asked.len() && (data.len() as u64) < MIN_PART_BYTES {
                                err_code = Some("EntityTooSmall");
                                break;
                            }
                            assembled.extend_from_slice(data);
                        }
                    }
                    if let Some(code) = err_code {
                        ("400 Bad Request", String::new(), xml_error(code))
                    } else {
                        let u = state.uploads.remove(upload_id).unwrap();
                        let etag = etag_of(&assembled);
                        state
                            .objects
                            .insert(key.to_owned(), (assembled, u.content_type));
                        let xml = format!(
                            "<?xml version=\"1.0\" encoding=\"UTF-8\"?><CompleteMultipartUploadResult><Bucket>{BUCKET}</Bucket><Key>{}</Key><ETag>{}</ETag></CompleteMultipartUploadResult>",
                            xml_escape(key),
                            xml_escape(&etag)
                        );
                        (
                            "200 OK",
                            "Content-Type: application/xml\r\n".to_owned(),
                            xml.into_bytes(),
                        )
                    }
                }
                _ => ("405 Method Not Allowed", String::new(), Vec::new()),
            }
        }
    } else {
        // Object-level GET / PUT / DELETE
        let mut state = state.lock().unwrap();
        match request.method.as_str() {
            "PUT" => {
                let etag = etag_of(&request.body);
                state
                    .objects
                    .insert(key.to_owned(), (request.body, request.content_type));
                ("200 OK", format!("ETag: {etag}\r\n"), Vec::new())
            }
            "GET" => match state.objects.get(key) {
                Some((v, ct)) => {
                    let mut h = ct
                        .as_deref()
                        .map_or_else(String::new, |c| format!("Content-Type: {c}\r\n"));
                    if let Some(disp) = query.get("response-content-disposition") {
                        h.push_str(&format!("Content-Disposition: {disp}\r\n"));
                    }
                    ("200 OK", h, v.clone())
                }
                None => ("404 Not Found", String::new(), xml_error("NoSuchKey")),
            },
            "DELETE" => {
                state.objects.remove(key);
                ("204 No Content", String::new(), Vec::new())
            }
            _ => ("405 Method Not Allowed", String::new(), Vec::new()),
        }
    };

    let head = format!(
        "HTTP/1.1 {status}\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    socket.write_all(head.as_bytes()).await?;
    if request.method != "HEAD" {
        socket.write_all(&body).await?;
    }
    socket.shutdown().await
}

fn store_config(fake: &FakeS3, bucket: &str) -> S3Store {
    S3Store::new(bucket)
        .with_endpoint(&fake.endpoint)
        .with_region("us-east-1")
}

async fn build_with_clock(
    builder: seroni_objectstore::ObjectStoresBuilder,
    clock: Option<Arc<dyn Clock>>,
) -> Result<ObjectStores, StartupError> {
    test_credentials();
    let dir = tempfile::tempdir().unwrap();
    let out = Arc::new(Mutex::new(None));
    let slot = Arc::clone(&out);
    let mut app = AppBuilder::new(AppName::of("s3-test"))
        .config_dir(dir.path().join("none"))
        .environment(Environment::from_pairs::<&str, &str>([]));
    if let Some(c) = clock {
        app = app.clock(c);
    }
    app.configure()
        .await?
        .build(async move |boot: &mut Boot| {
            *slot.lock().unwrap() = Some(builder.build(boot).await?);
            Ok(())
        })
        .await?;
    let stores = out.lock().unwrap().take().unwrap();
    Ok(stores)
}

async fn build(
    builder: seroni_objectstore::ObjectStoresBuilder,
) -> Result<ObjectStores, StartupError> {
    build_with_clock(builder, None).await
}

struct S3 {
    fake: FakeS3,
    store: Arc<dyn ObjectStore>,
}

impl ObjectStoreHarness for S3 {
    fn store(&self) -> Arc<dyn ObjectStore> {
        Arc::clone(&self.store)
    }
    fn limit(&self) -> usize {
        4096
    }
}

async fn harness() -> S3 {
    let fake = FakeS3::start().await;
    let config = store_config(&fake, BUCKET)
        .with_prefix("p/q")
        .with_max_bytes(4096);
    let stores = build(ObjectStores::builder().store("s3", config))
        .await
        .unwrap();
    let store = Arc::clone(stores.default_store().unwrap());
    S3 { fake, store }
}

seroni_objectstore::testing::suite!(harness(), #[tokio::test(flavor = "multi_thread")]);

#[tokio::test]
async fn values_live_under_the_prefix_in_the_bucket() {
    let h = harness().await;
    h.store().put("hello/world.json", &[1, 2]).await.unwrap();
    assert_eq!(h.fake.object("p/q/hello/world.json"), Some(vec![1, 2]));
}

#[tokio::test]
async fn a_server_error_on_read_write_and_delete_is_a_failure_naming_store_and_key() {
    let h = harness().await;
    let s = h.store();
    h.fake.fail_next.store(100, Ordering::SeqCst);
    for (what, result) in [
        ("cannot read 'x'", s.get("x").await.map(|_| ())),
        ("cannot write 'x'", s.put("x", &[1]).await),
        ("cannot delete 'x'", s.delete("x").await),
    ] {
        let e = result.unwrap_err();
        assert!(matches!(e, ObjectStoreError::Failed { .. }));
        assert!(e.to_string().contains(what), "{e}");
        assert!(e.to_string().contains("object store 's3'"), "{e}");
    }
    h.fake.fail_next.store(0, Ordering::SeqCst);
}

#[tokio::test]
async fn a_value_over_the_limit_in_the_bucket_is_refused_on_read() {
    let h = harness().await;
    h.fake.put_raw("p/q/big", vec![0; 5000]);
    let e = h.store().get("big").await.unwrap_err();
    assert!(matches!(e, ObjectStoreError::Failed { .. }));
    assert!(e.to_string().contains("over the limit"), "{e}");
}

#[tokio::test]
async fn a_missing_bucket_fails_start_up_naming_the_store() {
    let fake = FakeS3::start().await;
    let e = build(ObjectStores::builder().store("lost", store_config(&fake, "no-such-bucket")))
        .await
        .unwrap_err();
    let m = e
        .problems()
        .iter()
        .map(ToString::to_string)
        .collect::<String>();
    assert!(
        m.contains("object store 'lost'") && m.contains("no-such-bucket"),
        "{m}"
    );
}

#[tokio::test]
async fn verify_at_startup_can_be_turned_off() {
    let fake = FakeS3::start().await;
    let config = store_config(&fake, "no-such-bucket").with_verify_at_startup(false);
    let stores = build(ObjectStores::builder().store("quiet", config))
        .await
        .unwrap();
    assert!(stores.get("quiet").is_some());
}

#[tokio::test]
async fn bad_bucket_names_prefixes_and_limits_fail_start_up() {
    let fake = FakeS3::start().await;
    for bad in ["", "UPPER", "a", "has space", "-lead", "trail-"] {
        let e = build(ObjectStores::builder().store("s", store_config(&fake, bad)))
            .await
            .unwrap_err();
        assert!(!e.problems().is_empty(), "{bad}");
    }
    let bad_prefix = store_config(&fake, BUCKET).with_prefix("../x");
    assert!(
        build(ObjectStores::builder().store("s", bad_prefix))
            .await
            .is_err()
    );
    let bad_limit = store_config(&fake, BUCKET).with_max_bytes(0);
    assert!(
        build(ObjectStores::builder().store("s", bad_limit))
            .await
            .is_err()
    );
    let bad_stream = store_config(&fake, BUCKET).with_max_stream_bytes(0);
    assert!(
        build(ObjectStores::builder().store("s", bad_stream))
            .await
            .is_err()
    );
}

// ---------------------------------------------------------------------------
// S3 Capabilities (Contract sections 12-16)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn s3_presigned_read_and_write_urls_work_over_http() {
    let fake = FakeS3::start().await;
    let clock = Arc::new(FixedClock::at(
        "2026-12-03T10:00:00Z".parse::<Timestamp>().unwrap(),
    ));
    let config = store_config(&fake, BUCKET)
        .with_prefix("p/q")
        .with_max_bytes(4096)
        .with_max_stream_bytes(10 * 1024 * 1024);
    let stores = build_with_clock(ObjectStores::builder().store("s3", config), Some(clock))
        .await
        .unwrap();
    let store = stores.default_store().unwrap();

    let client = reqwest::Client::new();

    // Presign write URL and verify content-length & content-type are signed in X-Amz-SignedHeaders.
    let w = write_url(
        store,
        "uploads/doc.txt",
        WriteUrlOptions::new(11)
            .with_content_type("text/plain")
            .with_expires(Duration::from_secs(300)),
    )
    .await
    .unwrap();
    assert_eq!(w.method(), "PUT");
    assert_eq!(
        w.headers().get("Content-Type").map(String::as_str),
        Some("text/plain")
    );
    assert_eq!(format!("{w}"), "[signed url]");
    assert_eq!(format!("{w:?}"), "[signed url]");

    let parsed = Url::parse(w.url()).unwrap();
    let qp: BTreeMap<String, String> = parsed.query_pairs().into_owned().collect();
    assert_eq!(
        qp.get("X-Amz-Algorithm").map(String::as_str),
        Some("AWS4-HMAC-SHA256")
    );
    assert_eq!(qp.get("X-Amz-Expires").map(String::as_str), Some("300"));
    let signed_headers = qp.get("X-Amz-SignedHeaders").unwrap();
    assert!(
        signed_headers.contains("content-length"),
        "{signed_headers}"
    );
    assert!(signed_headers.contains("content-type"), "{signed_headers}");

    let put_resp = client
        .put(w.url())
        .header("Content-Type", "text/plain")
        .body("hello world")
        .send()
        .await
        .unwrap();
    assert!(put_resp.status().is_success(), "{}", put_resp.status());

    // Presign read URL with download_as and fetch over HTTP.
    let r = read_url(
        store,
        "uploads/doc.txt",
        ReadUrlOptions::new()
            .with_expires(Duration::from_secs(600))
            .with_download_as("greeting.txt"),
    )
    .await
    .unwrap();
    assert_eq!(r.method(), "GET");
    assert!(r.headers().is_empty());
    let get_resp = client.get(r.url()).send().await.unwrap();
    assert_eq!(get_resp.status(), 200);
    assert_eq!(
        get_resp.headers().get("content-type").unwrap(),
        "text/plain"
    );
    assert_eq!(
        get_resp.headers().get("content-disposition").unwrap(),
        "attachment; filename=\"greeting.txt\""
    );
    assert_eq!(get_resp.bytes().await.unwrap().as_ref(), b"hello world");
}

#[tokio::test]
async fn s3_streaming_handles_small_and_multipart_large_streams() {
    let fake = FakeS3::start().await;
    let config = store_config(&fake, BUCKET)
        .with_prefix("stream")
        .with_max_bytes(4096)
        .with_max_stream_bytes(12 * 1024 * 1024);
    let stores = build(ObjectStores::builder().store("s3", config))
        .await
        .unwrap();
    let store = stores.default_store().unwrap();

    // Small stream (single PutObject path).
    write_stream(
        store,
        "small.txt",
        &b"small stream"[..],
        WriteStreamOptions::new()
            .with_content_type("text/plain")
            .with_size(12),
    )
    .await
    .unwrap();
    let mut s = open_stream(store, "small.txt").await.unwrap().unwrap();
    assert_eq!(s.size, Some(12));
    assert_eq!(s.content_type, "text/plain");
    let mut out = Vec::new();
    s.body.read_to_end(&mut out).await.unwrap();
    assert_eq!(out, b"small stream");

    // Exact size mismatch refused.
    assert!(matches!(
        write_stream(
            store,
            "bad.txt",
            &b"short"[..],
            WriteStreamOptions::new().with_size(10)
        )
        .await,
        Err(ObjectStoreError::Argument(_))
    ));
    assert!(open_stream(store, "bad.txt").await.unwrap().is_none());

    // Large stream (> 8 MiB -> exercises S3 internal multipart streaming upload!).
    let large_len = 8 * 1024 * 1024 + 512;
    let large: Vec<u8> = (0..large_len).map(|i| (i % 251) as u8).collect();
    write_stream(
        store,
        "large.bin",
        large.as_slice(),
        WriteStreamOptions::new().with_content_type("application/octet-stream"),
    )
    .await
    .unwrap();
    assert_eq!(fake.open_upload_count(), 0);

    let mut s = open_stream(store, "large.bin").await.unwrap().unwrap();
    assert_eq!(s.size, Some(large_len as u64));
    let mut read_back = Vec::new();
    s.body.read_to_end(&mut read_back).await.unwrap();
    assert_eq!(read_back, large);
}

#[tokio::test]
async fn s3_listing_supports_prefixes_pagination_and_skips_invalid_keys() {
    let h = harness().await;
    let store = h.store();
    for k in [
        "clients/c1/a.json",
        "clients/c1/b.json",
        "clients/c10/c.json",
        "clients/c2/d.json",
    ] {
        store.put(k, k.as_bytes()).await.unwrap();
    }
    // Foreign object under the bucket prefix that is not a valid contract key: must be skipped.
    h.fake
        .put_raw("p/q/clients/c1/.foreign", b"skip me".to_vec());

    let p1 = list(
        store.as_ref(),
        ListOptions::new().with_prefix("clients/c1/").with_limit(1),
    )
    .await
    .unwrap();
    assert_eq!(p1.entries.len(), 1);
    assert_eq!(p1.entries[0].key, "clients/c1/a.json");
    assert_eq!(p1.next.as_deref(), Some("clients/c1/a.json"));

    let p2 = list(
        store.as_ref(),
        ListOptions::new()
            .with_prefix("clients/c1/")
            .with_after(p1.next.unwrap())
            .with_limit(10),
    )
    .await
    .unwrap();
    assert_eq!(p2.entries.len(), 1);
    assert_eq!(p2.entries[0].key, "clients/c1/b.json");
    assert!(p2.next.is_none());
}

#[tokio::test]
async fn s3_multipart_lifecycle_part_url_and_expired_cleanup() {
    let fake = FakeS3::start().await;
    let config = store_config(&fake, BUCKET)
        .with_prefix("mp")
        .with_max_stream_bytes(MIN_PART_BYTES + 1024)
        .with_upload_cleanup(false);
    let stores = build(ObjectStores::builder().store("s3", config))
        .await
        .unwrap();
    let store = stores.default_store().unwrap();
    assert!(!store.as_multiparter().unwrap().cleans_uploads());

    let client = reqwest::Client::new();

    // Start upload, upload part 1 (5 MiB) via presigned part URL, part 2 (100B) via write_part.
    let up = start_upload(
        store,
        "video.bin",
        UploadOptions::new().with_content_type("video/mp4"),
    )
    .await
    .unwrap();

    let p1_bytes = vec![0xABu8; usize::try_from(MIN_PART_BYTES).unwrap()];
    let p1_url = part_url(store, &up, 1, PartUrlOptions::new(MIN_PART_BYTES))
        .await
        .unwrap();
    let parsed = Url::parse(p1_url.url()).unwrap();
    let signed_headers = parsed
        .query_pairs()
        .find(|(k, _)| k == "X-Amz-SignedHeaders")
        .unwrap()
        .1;
    assert!(
        signed_headers.contains("content-length"),
        "{signed_headers}"
    );

    let put1 = client
        .put(p1_url.url())
        .body(p1_bytes.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(put1.status(), 200);
    let etag1 = put1
        .headers()
        .get("etag")
        .unwrap()
        .to_str()
        .unwrap()
        .to_owned();

    let p2_bytes = vec![0xCDu8; 100];
    let p2 = write_part(store, &up, 2, p2_bytes.as_slice(), 100)
        .await
        .unwrap();

    let total = complete_upload(store, &up, &[Part::new(1, etag1), p2])
        .await
        .unwrap();
    assert_eq!(total, MIN_PART_BYTES + 100);

    let mut s = open_stream(store, "video.bin").await.unwrap().unwrap();
    assert_eq!(s.content_type, "video/mp4");
    assert_eq!(s.size, Some(MIN_PART_BYTES + 100));
    let mut got = Vec::new();
    s.body.read_to_end(&mut got).await.unwrap();
    assert_eq!(&got[..p1_bytes.len()], p1_bytes.as_slice());
    assert_eq!(&got[p1_bytes.len()..], p2_bytes.as_slice());

    // Over max_stream_bytes at completion -> refused and aborted on S3.
    let up_over = start_upload(store, "over.bin", UploadOptions::new())
        .await
        .unwrap();
    let pa = write_part(
        store,
        &up_over,
        1,
        vec![1u8; usize::try_from(MIN_PART_BYTES).unwrap()].as_slice(),
        MIN_PART_BYTES,
    )
    .await
    .unwrap();
    let pb = write_part(store, &up_over, 2, vec![2u8; 1025].as_slice(), 1025)
        .await
        .unwrap();
    assert!(matches!(
        complete_upload(store, &up_over, &[pa, pb]).await,
        Err(ObjectStoreError::Argument(_))
    ));
    assert_eq!(fake.open_upload_count(), 0);

    // Abort expired uploads.
    let old_up = start_upload(store, "old.bin", UploadOptions::new())
        .await
        .unwrap();
    fake.set_upload_initiated(&old_up.id, "2026-12-01T00:00:00.000Z");
    let new_up = start_upload(store, "new.bin", UploadOptions::new())
        .await
        .unwrap();
    fake.set_upload_initiated(&new_up.id, "2026-12-03T12:00:00.000Z");

    let aborted = abort_expired_uploads(store, "2026-12-02T00:00:00Z".parse().unwrap())
        .await
        .unwrap();
    assert_eq!(aborted, 1);
    assert_eq!(fake.open_upload_count(), 1);

    // Unknown upload returns UploadNotFound; abort is idempotent.
    assert!(matches!(
        write_part(store, &old_up, 1, &b"x"[..], 1).await,
        Err(ObjectStoreError::UploadNotFound(_))
    ));
    abort_upload(store, &old_up).await.unwrap();
    abort_upload(store, &new_up).await.unwrap();
    assert_eq!(fake.open_upload_count(), 0);
}
