//! Response compression (`docs/contracts/server-rendered-ui.md` section 12): the middleware of
//! `seroni_http::compress` and the assets handler's opt-in compression. Each test names the Go test
//! it mirrors (`go/ui/compress/compress_test.go`, `go/ui/assets/compression_test.go`).
#![expect(clippy::unwrap_used, reason = "conformance test harness")]

use std::io::{self, Read, Write};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use axum::body::Body;
use brotli::{Decompressor, DecompressorWriter};
use bytes::Bytes;
use flate2::read::GzDecoder;
use flate2::write::GzDecoder as GzStreamDecoder;
use http::header::{
    ACCEPT_ENCODING, CACHE_CONTROL, CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_TYPE, ETAG,
    IF_NONE_MATCH, VARY,
};
use http::{HeaderMap, HeaderValue, Method, StatusCode};
use http_body_util::BodyExt as _;
use seroni_http::compress::{self, Coding};
use seroni_http::router::{HandlerFn, RouteOptions};
use seroni_http::{Dispatcher, DispatcherConfig, Request, Router};
use seroni_ui::assets::{Assets, SPRITE_NAME};
use seroni_ui::html::Html;
use seroni_ui::live::{LiveOptions, live_stream};
use tokio::runtime::Builder;
use tokio::sync::mpsc;
use tokio::time::timeout;
use tokio_stream::wrappers::ReceiverStream;

const BR: &str = "br";
const GZ: &str = "gzip";
const CSS_CACHE: &str = "public, max-age=31536000, immutable";

fn decode(coding: &str, body: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    match coding {
        BR => {
            Decompressor::new(body, 4096).read_to_end(&mut out).unwrap();
        }
        GZ => {
            GzDecoder::new(body).read_to_end(&mut out).unwrap();
        }
        _ => out.extend_from_slice(body),
    }
    out
}

struct Answer {
    status: StatusCode,
    headers: HeaderMap,
    body: Bytes,
}

impl Answer {
    fn h(&self, name: &str) -> &str {
        self.headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
    }

    fn vary(&self) -> String {
        self.headers
            .get_all(VARY)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .collect::<Vec<_>>()
            .join(",")
    }
}

async fn send(d: &Dispatcher, method: Method, uri: &str, headers: &[(&str, &str)]) -> Answer {
    let mut req = Request::new(method, uri);
    for (k, v) in headers {
        req.headers.insert(
            http::HeaderName::from_bytes(k.as_bytes()).unwrap(),
            HeaderValue::from_str(v).unwrap(),
        );
    }
    let resp = d.dispatch(req).await;
    let (parts, body) = resp.into_parts();
    Answer {
        status: parts.status,
        headers: parts.headers,
        body: body.collect().await.unwrap().to_bytes(),
    }
}

fn ae(coding: &str) -> Vec<(&str, &str)> {
    if coding.is_empty() {
        vec![]
    } else {
        vec![("accept-encoding", coding)]
    }
}

fn dispatcher(with_middleware: bool, routes: impl FnOnce(&mut Router)) -> Dispatcher {
    let mut router = Router::new();
    if with_middleware {
        router.use_middleware(compress::middleware());
    }
    routes(&mut router);
    router.build(DispatcherConfig::default()).unwrap()
}

fn handler(f: impl Fn() -> http::Response<Body> + Send + Sync + 'static) -> HandlerFn {
    Arc::new(move |_req: Request| {
        let resp = f();
        Box::pin(async move { Ok(resp) })
    })
}

fn assets_routes(assets: &Arc<Assets>, router: &mut Router) {
    for method in [Method::GET, Method::HEAD] {
        let a = Arc::clone(assets);
        router.route(
            method,
            "/fw-ui/{file}",
            Arc::new(move |req: Request| {
                let a = Arc::clone(&a);
                Box::pin(async move {
                    Ok(a.serve(
                        &req.method,
                        &req.raw_path,
                        req.query.as_deref(),
                        &req.headers,
                    ))
                })
            }),
            RouteOptions::default(),
        );
    }
}

const PAGE: &str = "<!doctype html><title>x</title><tr><td>row</td></tr>";

fn html_page() -> http::Response<Body> {
    // A stale Content-Length must not survive compression.
    http::Response::builder()
        .header(CONTENT_TYPE, "text/html; charset=utf-8")
        .header(CONTENT_LENGTH, "999")
        .body(Body::from(PAGE.repeat(200)))
        .unwrap()
}

// ---- go/ui/compress/compress_test.go ---------------------------------------------------------

/// TestNegotiate.
#[test]
fn negotiate_table() {
    for (input, want) in [
        ("", None),
        ("identity", None),
        ("gzip", Some(Coding::Gzip)),
        ("GZIP", Some(Coding::Gzip)),
        ("x-gzip", Some(Coding::Gzip)),
        ("br", Some(Coding::Brotli)),
        ("gzip, deflate, br, zstd", Some(Coding::Brotli)),
        ("gzip, deflate, br", Some(Coding::Brotli)),
        ("br;q=0, gzip", Some(Coding::Gzip)),
        ("gzip;q=0", None),
        ("gzip; q=0.000", None),
        ("br;q=0.5, gzip;q=0.8", Some(Coding::Gzip)),
        ("br;q=0.8, gzip;q=0.8", Some(Coding::Brotli)),
        ("*", Some(Coding::Brotli)),
        ("*;q=0", None),
        ("br;q=0, *", Some(Coding::Gzip)),
        ("deflate, zstd", None),
        ("gzip;q=nonsense, br;q=0.1", Some(Coding::Brotli)),
        (" br ; q=1 ,gzip;q=0.9 ", Some(Coding::Brotli)),
        ("gzip;q=1, br;q=0, *;q=0.5 ", Some(Coding::Gzip)),
    ] {
        assert_eq!(compress::negotiate(input), want, "negotiate({input:?})");
    }
}

/// TestHandlerCompressesPages.
#[tokio::test]
async fn the_middleware_compresses_pages() {
    let d = dispatcher(true, |r| r.get("/ui/x", handler(html_page)));
    let want = PAGE.repeat(200);
    for coding in [BR, GZ] {
        let a = send(&d, Method::GET, "/ui/x", &ae(coding)).await;
        assert_eq!(a.h(CONTENT_ENCODING.as_str()), coding);
        assert_eq!(a.vary(), "Accept-Encoding");
        assert_eq!(a.h(CONTENT_LENGTH.as_str()), "", "{coding}: stale length");
        assert!(a.body.len() < want.len() / 10, "{coding}: {}", a.body.len());
        // the stream is complete (the gzip trailer / the last brotli block): a strict decoder
        // reads it to the end
        assert_eq!(decode(coding, &a.body), want.as_bytes(), "{coding}");
    }
    // No acceptable coding: plain, but the answer still varies.
    let a = send(&d, Method::GET, "/ui/x", &ae("gzip;q=0")).await;
    assert_eq!(a.h(CONTENT_ENCODING.as_str()), "");
    assert_eq!(a.vary(), "Accept-Encoding");
    assert_eq!(a.body, want.as_bytes());
}

/// TestHandlerLeavesOtherResponsesAlone.
#[tokio::test]
async fn the_middleware_leaves_other_answers_alone() {
    type Make = fn() -> http::Response<Body>;
    let cases: [(&str, Make); 3] = [
        ("zip download", || {
            http::Response::builder()
                .header(CONTENT_TYPE, "application/zip")
                .body(Body::from("PK\x03\x04"))
                .unwrap()
        }),
        ("plain text (a guard's bare refusal)", || {
            http::Response::builder()
                .status(StatusCode::FORBIDDEN)
                .header(CONTENT_TYPE, "text/plain; charset=utf-8")
                .body(Body::from("refused\n"))
                .unwrap()
        }),
        ("already encoded", || {
            http::Response::builder()
                .header(CONTENT_TYPE, "text/html")
                .header(CONTENT_ENCODING, "gzip")
                .body(Body::from(vec![0x1f, 0x8b, b'p', b'r', b'e']))
                .unwrap()
        }),
    ];
    for (name, make) in cases {
        let d = dispatcher(true, |r| r.get("/x", handler(make)));
        let plain = send(&d, Method::GET, "/x", &ae("")).await;
        let a = send(&d, Method::GET, "/x", &ae("br, gzip")).await;
        assert_eq!(a.body, plain.body, "{name}: body changed");
        assert_eq!(
            a.h(CONTENT_ENCODING.as_str()),
            plain.h(CONTENT_ENCODING.as_str()),
            "{name}"
        );
    }
    // A 304 has no body to encode, and an existing Vary is kept.
    let d = dispatcher(true, |r| {
        r.get(
            "/n",
            handler(|| {
                http::Response::builder()
                    .status(StatusCode::NOT_MODIFIED)
                    .header(CONTENT_TYPE, "text/html")
                    .header(VARY, "Cookie")
                    .body(Body::empty())
                    .unwrap()
            }),
        );
    });
    let a = send(&d, Method::GET, "/n", &ae("br")).await;
    assert_eq!(a.h(CONTENT_ENCODING.as_str()), "");
    assert_eq!(a.vary(), "Cookie,Accept-Encoding");
}

/// A streaming decoder: feed it the chunks as they arrive and read what has been decoded so far.
enum Streaming {
    Gz(Box<GzStreamDecoder<Vec<u8>>>),
    Br(Box<DecompressorWriter<Vec<u8>>>),
}

impl Streaming {
    fn new(coding: &str) -> Self {
        if coding == BR {
            Self::Br(Box::new(DecompressorWriter::new(Vec::new(), 4096)))
        } else {
            Self::Gz(Box::new(GzStreamDecoder::new(Vec::new())))
        }
    }

    fn feed(&mut self, chunk: &[u8]) -> String {
        let bytes = match self {
            Self::Gz(d) => {
                d.write_all(chunk).unwrap();
                d.flush().unwrap();
                d.get_ref().clone()
            }
            Self::Br(d) => {
                d.write_all(chunk).unwrap();
                d.flush().unwrap();
                d.get_ref().clone()
            }
        };
        String::from_utf8(bytes).unwrap()
    }
}

/// Reads body frames until `want` is among the decoded text, or the wait (3 s) runs out.
#[expect(
    clippy::panic,
    clippy::expect_used,
    reason = "a test that must fail loudly"
)]
async fn until_decoded(body: &mut Body, dec: &mut Streaming, so_far: &mut String, want: &str) {
    while !so_far.contains(want) {
        let frame = timeout(Duration::from_secs(3), body.frame())
            .await
            .unwrap_or_else(|_| {
                panic!("{want:?} did not arrive before the stream ended (not flushed)")
            })
            .expect("the stream ended early")
            .unwrap();
        if let Ok(data) = frame.into_data() {
            *so_far = dec.feed(&data);
        }
    }
}

/// TestStreamFlushesEachEvent: the handler sends one event and waits until the client has decoded
/// it before it sends the next. Without a flush through the encoder the client never sees the first
/// event while the stream is open.
#[tokio::test]
async fn each_event_arrives_before_the_stream_ends() {
    for coding in [BR, GZ] {
        let (tx, rx) = mpsc::channel::<Result<Bytes, io::Error>>(4);
        let rx = Arc::new(Mutex::new(Some(rx)));
        let d = dispatcher(true, |r| {
            r.get(
                "/stream",
                handler(move || {
                    let rx = rx.lock().unwrap().take().unwrap();
                    http::Response::builder()
                        .header(CONTENT_TYPE, "text/event-stream")
                        .body(Body::from_stream(ReceiverStream::new(rx)))
                        .unwrap()
                }),
            );
        });
        let mut req = Request::new(Method::GET, "/stream");
        req.headers.insert(
            ACCEPT_ENCODING,
            HeaderValue::from_static(if coding == BR { BR } else { GZ }),
        );
        let resp = d.dispatch(req).await;
        assert_eq!(resp.headers().get(CONTENT_ENCODING).unwrap(), coding);
        assert_eq!(resp.headers().get(VARY).unwrap(), "Accept-Encoding");
        let mut body = resp.into_body();
        let mut dec = Streaming::new(coding);
        let mut seen = String::new();

        tx.send(Ok(Bytes::from(
            "event: datastar-patch-elements\ndata: elements <div id=\"first\">one</div>\n\n",
        )))
        .await
        .unwrap();
        until_decoded(
            &mut body,
            &mut dec,
            &mut seen,
            "<div id=\"first\">one</div>",
        )
        .await;
        assert!(
            !seen.contains("second"),
            "{coding}: the second event came early"
        );

        tx.send(Ok(Bytes::from(
            "event: datastar-patch-elements\ndata: elements <div id=\"second\">two</div>\n\n",
        )))
        .await
        .unwrap();
        until_decoded(
            &mut body,
            &mut dec,
            &mut seen,
            "<div id=\"second\">two</div>",
        )
        .await;

        // the stream ends complete: the trailer / the last block, then nothing
        drop(tx);
        loop {
            match timeout(Duration::from_secs(3), body.frame()).await.unwrap() {
                Some(Ok(frame)) => {
                    if let Ok(data) = frame.into_data() {
                        seen = dec.feed(&data);
                    }
                }
                Some(Err(e)) => panic!("{coding}: stream error {e}"),
                None => break,
            }
        }
        match &mut dec {
            Streaming::Gz(d) => {
                d.try_finish().unwrap();
            }
            Streaming::Br(d) => {
                d.close().unwrap();
            }
        }
        assert!(
            seen.contains("first") && seen.contains("second"),
            "{coding}"
        );
    }
}

/// `live_stream` keeps working through the middleware: its first render and its next poll each
/// arrive while the stream is still open.
#[tokio::test]
async fn live_stream_keeps_working_through_the_middleware() {
    let d = dispatcher(true, |r| {
        r.get(
            "/live",
            Arc::new(|_req: Request| {
                Box::pin(async {
                    let mut n = 0_u32;
                    Ok(live_stream(
                        LiveOptions {
                            fallback_poll: Duration::from_millis(150),
                            initial_render: true,
                        },
                        move |p| {
                            n += 1;
                            p.outer(&Html::raw(format!("<div id=\"tick\">tick {n}</div>")))
                                .map(|_| ())
                        },
                    ))
                })
            }),
        );
    });
    for coding in [BR, GZ] {
        let mut req = Request::new(Method::GET, "/live");
        req.headers.insert(
            ACCEPT_ENCODING,
            HeaderValue::from_static(if coding == BR { BR } else { GZ }),
        );
        let resp = d.dispatch(req).await;
        assert_eq!(resp.headers().get(CONTENT_ENCODING).unwrap(), coding);
        let mut body = resp.into_body();
        let mut dec = Streaming::new(coding);
        let mut seen = String::new();
        until_decoded(&mut body, &mut dec, &mut seen, "tick 1").await;
        until_decoded(&mut body, &mut dec, &mut seen, "tick 2").await;
    }
}

/// TestAssetsGetAnETagPerEncodingAndConditionalRequestsMatchPerVariant: the static assets (no
/// compression of their own) through the middleware.
#[tokio::test]
async fn assets_through_the_middleware_get_an_etag_per_coding() {
    let assets = Arc::new(Assets::load());
    let d = dispatcher(true, |r| assets_routes(&assets, r));
    let url = assets.url("kit.css").unwrap();
    let plain = send(&d, Method::GET, &url, &ae("")).await;
    let base = plain.h(ETAG.as_str()).to_owned();
    assert!(plain.status == StatusCode::OK && base.len() > 3);
    assert_eq!(plain.h(CONTENT_ENCODING.as_str()), "");
    assert_eq!(plain.vary(), "Accept-Encoding");
    let tag = |suffix: &str| format!("{}{suffix}\"", base.trim_end_matches('"'));
    let (tag_br, tag_gz) = (tag("-br"), tag("-gz"));
    for (coding, own) in [(BR, &tag_br), (GZ, &tag_gz)] {
        let a = send(&d, Method::GET, &url, &ae(coding)).await;
        assert_eq!(a.status, StatusCode::OK, "{coding}");
        assert_eq!(a.h(CONTENT_ENCODING.as_str()), coding);
        assert_eq!(a.h(ETAG.as_str()), own);
        assert_eq!(a.vary(), "Accept-Encoding");
        assert_eq!(a.h(CONTENT_LENGTH.as_str()), "");
        assert_eq!(a.h(CACHE_CONTROL.as_str()), CSS_CACHE);
        assert_eq!(decode(coding, &a.body), plain.body.as_ref(), "{coding}");
        // its own tag: 304 with the variant's tag and Vary, no body
        let nm = send(
            &d,
            Method::GET,
            &url,
            &[("accept-encoding", coding), ("if-none-match", own)],
        )
        .await;
        assert_eq!(nm.status, StatusCode::NOT_MODIFIED, "{coding} own tag");
        assert_eq!(nm.h(ETAG.as_str()), own);
        assert_eq!(nm.vary(), "Accept-Encoding");
        assert!(nm.body.is_empty());
        assert_eq!(nm.h(CONTENT_ENCODING.as_str()), "");
        // weak form and a list
        let list = format!("\"zzz\", W/{own}");
        let nm = send(
            &d,
            Method::GET,
            &url,
            &[("accept-encoding", coding), ("if-none-match", &list)],
        )
        .await;
        assert_eq!(nm.status, StatusCode::NOT_MODIFIED, "{coding} weak/list");
    }
    // the other coding's tag matches nothing
    let a = send(
        &d,
        Method::GET,
        &url,
        &[("accept-encoding", BR), ("if-none-match", &tag_gz)],
    )
    .await;
    assert!(a.status == StatusCode::OK && a.h(ETAG.as_str()) == tag_br);
    let a = send(
        &d,
        Method::GET,
        &url,
        &[("accept-encoding", GZ), ("if-none-match", &tag_br)],
    )
    .await;
    assert_eq!(a.status, StatusCode::OK);
    // an unrelated tag never matches
    let a = send(
        &d,
        Method::GET,
        &url,
        &[("accept-encoding", BR), ("if-none-match", "\"other-br\"")],
    )
    .await;
    assert_eq!(a.status, StatusCode::OK);
    // without an acceptable coding the plain tag is the validator
    let a = send(
        &d,
        Method::GET,
        &url,
        &[("accept-encoding", "gzip;q=0"), ("if-none-match", &base)],
    )
    .await;
    assert!(a.status == StatusCode::NOT_MODIFIED && a.h(ETAG.as_str()) == base);
    let a = send(&d, Method::GET, &url, &[("if-none-match", &tag_br)]).await;
    assert_eq!(
        a.status,
        StatusCode::OK,
        "a variant tag does not match the plain body"
    );
    // `*` still matches
    let a = send(
        &d,
        Method::GET,
        &url,
        &[("accept-encoding", BR), ("if-none-match", "*")],
    )
    .await;
    assert_eq!(a.status, StatusCode::NOT_MODIFIED);
    // HEAD carries the headers of the GET answer
    let head = send(&d, Method::HEAD, &url, &ae(BR)).await;
    assert!(head.status == StatusCode::OK && head.body.is_empty());
    assert_eq!(head.h(ETAG.as_str()), tag_br);
    assert_eq!(head.h(CONTENT_ENCODING.as_str()), BR);
    assert_eq!(head.vary(), "Accept-Encoding");
    // the sprite is image/svg+xml and the islands text/javascript: all compressed
    for name in [SPRITE_NAME, "datastar.js"] {
        let a = send(&d, Method::GET, &assets.url(name).unwrap(), &ae(BR)).await;
        assert_eq!(a.h(CONTENT_ENCODING.as_str()), BR, "{name}");
        assert!(a.h(ETAG.as_str()).ends_with("-br\""), "{name}");
    }
}

/// TestHandlerDoesNotMutateTheCallersRequest: a `Request` is owned in Rust, so the caller's value
/// cannot change; what is left to prove is that the handler sees its own (suffix-free) tag.
#[tokio::test]
async fn the_handler_sees_its_own_tag() {
    let seen = Arc::new(Mutex::new(String::new()));
    let seen2 = Arc::clone(&seen);
    let d = dispatcher(true, |r| {
        r.get(
            "/x",
            Arc::new(move |req: Request| {
                let seen = Arc::clone(&seen2);
                Box::pin(async move {
                    *seen.lock().unwrap() = req
                        .headers
                        .get(IF_NONE_MATCH)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_owned();
                    Ok(http::Response::builder()
                        .status(StatusCode::NO_CONTENT)
                        .body(Body::empty())
                        .unwrap())
                })
            }),
        );
    });
    send(
        &d,
        Method::GET,
        "/x",
        &[("accept-encoding", BR), ("if-none-match", "\"abc-br\"")],
    )
    .await;
    assert_eq!(*seen.lock().unwrap(), "\"abc\"");
    // another coding's suffix is left as it is
    send(
        &d,
        Method::GET,
        "/x",
        &[("accept-encoding", BR), ("if-none-match", "\"abc-gz\"")],
    )
    .await;
    assert_eq!(*seen.lock().unwrap(), "\"abc-gz\"");
}

/// TestCompressibleVariantTagAndEncode.
#[test]
fn compressible_variant_tag_and_encode() {
    for (ctype, want) in [
        ("text/css; charset=utf-8", true),
        ("text/javascript; charset=utf-8", true),
        ("image/svg+xml", true),
        ("TEXT/CSS", true),
        ("text/plain; charset=utf-8", false),
        ("image/png", false),
        ("text/html; charset=utf-8", false),
        ("", false),
    ] {
        assert_eq!(
            compress::compressible(ctype),
            want,
            "compressible({ctype:?})"
        );
    }
    for (etag, coding, want) in [
        ("\"abc\"", Coding::Brotli, "\"abc-br\""),
        ("\"abc\"", Coding::Gzip, "\"abc-gz\""),
        ("W/\"abc\"", Coding::Brotli, "W/\"abc-br\""),
        ("abc", Coding::Brotli, "abc"),
    ] {
        assert_eq!(compress::variant_tag(etag, coding), want);
    }
    let body = "the kit stylesheet ".repeat(500).into_bytes();
    for coding in [Coding::Brotli, Coding::Gzip] {
        let enc = compress::encode(coding, &body).unwrap();
        assert!(enc.len() < body.len());
        assert_eq!(decode(coding.as_str(), &enc), body, "{coding:?}");
    }
}

// ---- go/ui/assets/compression_test.go ---------------------------------------------------------

/// TestCompressedAnswers: the same answers from the handler alone and wrapped by the middleware,
/// which passes an answer that already has a Content-Encoding through.
#[tokio::test]
async fn compressed_assets_answers() {
    let assets = Arc::new(Assets::load().with_compression(true));
    let file = assets.bytes("kit.css").unwrap().to_vec();
    let url = assets.url("kit.css").unwrap();
    for (wrapper, with_mw) in [("alone", false), ("under the middleware", true)] {
        let d = dispatcher(with_mw, |r| assets_routes(&assets, r));
        let plain = send(&d, Method::GET, &url, &ae("")).await;
        let plain_tag = plain.h(ETAG.as_str()).to_owned();
        let tag_br = compress::variant_tag(&plain_tag, Coding::Brotli);
        let tag_gz = compress::variant_tag(&plain_tag, Coding::Gzip);
        assert!(
            plain.status == StatusCode::OK && plain.body == file,
            "{wrapper} identity"
        );
        assert_eq!(plain.h(CONTENT_ENCODING.as_str()), "");
        assert_eq!(plain.vary(), "Accept-Encoding", "{wrapper}");
        for (coding, own) in [(BR, &tag_br), (GZ, &tag_gz)] {
            let a = send(&d, Method::GET, &url, &ae(coding)).await;
            assert_eq!(a.status, StatusCode::OK, "{wrapper} {coding}");
            assert_eq!(a.h(CONTENT_ENCODING.as_str()), coding, "{wrapper}");
            assert_eq!(a.h(ETAG.as_str()), own, "{wrapper}");
            assert_eq!(a.vary(), "Accept-Encoding", "{wrapper}");
            assert_eq!(a.h(CONTENT_TYPE.as_str()), "text/css; charset=utf-8");
            assert_eq!(a.h(CACHE_CONTROL.as_str()), CSS_CACHE);
            assert_eq!(
                a.h(CONTENT_LENGTH.as_str()),
                a.body.len().to_string(),
                "{wrapper} {coding}"
            );
            assert!(a.body.len() < file.len());
            assert_eq!(decode(coding, &a.body), file, "{wrapper} {coding}");
            // its own tag, weak or in a list: 304 with the variant's tag and Vary, no body
            for inm in [own.clone(), format!("\"zzz\", W/{own}")] {
                let nm = send(
                    &d,
                    Method::GET,
                    &url,
                    &[("accept-encoding", coding), ("if-none-match", &inm)],
                )
                .await;
                assert_eq!(
                    nm.status,
                    StatusCode::NOT_MODIFIED,
                    "{wrapper} {coding} {inm}"
                );
                assert_eq!(nm.h(ETAG.as_str()), own);
                assert_eq!(nm.vary(), "Accept-Encoding");
                assert!(nm.body.is_empty());
                assert_eq!(nm.h(CONTENT_ENCODING.as_str()), "");
            }
            // the plain tag (a client that stored the uncompressed body): 304 with the plain tag
            let nm = send(
                &d,
                Method::GET,
                &url,
                &[("accept-encoding", coding), ("if-none-match", &plain_tag)],
            )
            .await;
            assert!(
                nm.status == StatusCode::NOT_MODIFIED && nm.h(ETAG.as_str()) == plain_tag,
                "{wrapper} {coding} plain tag"
            );
            // HEAD: the GET's headers, no body
            let head = send(&d, Method::HEAD, &url, &ae(coding)).await;
            assert!(
                head.status == StatusCode::OK && head.body.is_empty(),
                "{wrapper} HEAD"
            );
            assert_eq!(head.h(CONTENT_ENCODING.as_str()), coding);
            assert_eq!(head.h(ETAG.as_str()), own);
            assert_eq!(
                head.h(CONTENT_LENGTH.as_str()),
                a.h(CONTENT_LENGTH.as_str())
            );
        }
        // the other coding's tag matches nothing; nor does a variant tag on an identity request
        let a = send(
            &d,
            Method::GET,
            &url,
            &[("accept-encoding", BR), ("if-none-match", &tag_gz)],
        )
        .await;
        assert!(
            a.status == StatusCode::OK && a.h(ETAG.as_str()) == tag_br,
            "{wrapper}"
        );
        let a = send(
            &d,
            Method::GET,
            &url,
            &[("accept-encoding", GZ), ("if-none-match", &tag_br)],
        )
        .await;
        assert_eq!(a.status, StatusCode::OK, "{wrapper}");
        let a = send(&d, Method::GET, &url, &[("if-none-match", &tag_br)]).await;
        assert!(
            a.status == StatusCode::OK && a.h(CONTENT_ENCODING.as_str()).is_empty(),
            "{wrapper}"
        );
        let a = send(
            &d,
            Method::GET,
            &url,
            &[
                ("accept-encoding", "gzip;q=0, br;q=0"),
                ("if-none-match", &plain_tag),
            ],
        )
        .await;
        assert!(
            a.status == StatusCode::NOT_MODIFIED && a.h(ETAG.as_str()) == plain_tag,
            "{wrapper}"
        );
        let a = send(
            &d,
            Method::GET,
            &url,
            &[("accept-encoding", BR), ("if-none-match", "*")],
        )
        .await;
        assert_eq!(a.status, StatusCode::NOT_MODIFIED, "{wrapper} *");
        // gzip when brotli is refused
        let a = send(&d, Method::GET, &url, &ae("br;q=0, gzip")).await;
        assert_eq!(a.h(CONTENT_ENCODING.as_str()), GZ, "{wrapper}");
        // the sprite and the scripts are compressed; a licence notice (text/plain) is not, and
        // does not vary
        for name in [SPRITE_NAME, "datastar.js", "fc-diagram.js"] {
            let a = send(&d, Method::GET, &assets.url(name).unwrap(), &ae(BR)).await;
            assert_eq!(a.h(CONTENT_ENCODING.as_str()), BR, "{wrapper} {name}");
            assert_eq!(
                decode(BR, &a.body),
                assets.bytes(name).unwrap(),
                "{wrapper} {name}"
            );
        }
        let a = send(
            &d,
            Method::GET,
            &assets.url("LICENSE-datastar.md").unwrap(),
            &ae(BR),
        )
        .await;
        assert_eq!(a.h(CONTENT_ENCODING.as_str()), "", "{wrapper}");
        assert_eq!(a.vary(), "", "{wrapper} licence notice");
        assert_eq!(a.body, assets.bytes("LICENSE-datastar.md").unwrap());
    }
}

/// TestNoCompressionByDefault: nothing is compressed and nothing varies.
#[tokio::test]
async fn no_compression_by_default() {
    let assets = Arc::new(Assets::load());
    let d = dispatcher(false, |r| assets_routes(&assets, r));
    let a = send(
        &d,
        Method::GET,
        &assets.url("kit.css").unwrap(),
        &ae("br, gzip"),
    )
    .await;
    assert_eq!(a.h(CONTENT_ENCODING.as_str()), "");
    assert_eq!(a.vary(), "");
    assert!(!a.h(ETAG.as_str()).contains("-br") && !a.h(ETAG.as_str()).contains("-gz"));
    assert_eq!(a.body, assets.bytes("kit.css").unwrap());
}

/// TestConcurrentFirstRequests: concurrent first requests share one compression and all get the
/// whole body.
#[test]
fn concurrent_first_requests() {
    let assets = Arc::new(Assets::load().with_compression(true));
    let want = assets.bytes("fc-diagram.js").unwrap().to_vec();
    let url = assets.url("fc-diagram.js").unwrap();
    let (path, query) = url.split_once('?').unwrap();
    let handles: Vec<_> = (0..16)
        .map(|i| {
            let assets = Arc::clone(&assets);
            let (path, query) = (path.to_owned(), query.to_owned());
            thread::spawn(move || {
                let mut h = HeaderMap::new();
                let coding = if i % 2 == 0 { BR } else { GZ };
                h.insert(ACCEPT_ENCODING, HeaderValue::from_static(coding));
                let resp = assets.serve(&Method::GET, &path, Some(&query), &h);
                let enc = resp
                    .headers()
                    .get(CONTENT_ENCODING)
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .to_owned();
                let body = futures_executor_collect(resp.into_body());
                decode(&enc, &body)
            })
        })
        .collect();
    for h in handles {
        assert_eq!(h.join().unwrap(), want);
    }
}

/// Collects a body that is already in memory.
fn futures_executor_collect(body: Body) -> Bytes {
    Builder::new_current_thread()
        .build()
        .unwrap()
        .block_on(async { body.collect().await.unwrap().to_bytes() })
}

/// TestCompressionOnlyWhenItHelpsAndForCompressibleTypes.
#[tokio::test]
async fn compression_only_when_it_helps_and_for_compressible_types() {
    let assets = Arc::new(
        Assets::load()
            .with_compression(true)
            .with_file("tiny.css", b"a".to_vec())
            .with_file("logo.png", vec![b'x'; 4096]),
    );
    let d = dispatcher(false, |r| assets_routes(&assets, r));
    // a compressed body that is not smaller than the file is not used; the answer still varies
    let a = send(&d, Method::GET, &assets.url("tiny.css").unwrap(), &ae(BR)).await;
    assert_eq!(a.h(CONTENT_ENCODING.as_str()), "");
    assert!(!a.h(ETAG.as_str()).contains("-br"));
    assert_eq!(a.body.as_ref(), b"a");
    assert_eq!(a.vary(), "Accept-Encoding");
    // an image/png is never compressed, and does not vary
    let a = send(&d, Method::GET, &assets.url("logo.png").unwrap(), &ae(BR)).await;
    assert_eq!(a.h(CONTENT_ENCODING.as_str()), "");
    assert!(!a.vary().contains("Accept-Encoding"));
}
