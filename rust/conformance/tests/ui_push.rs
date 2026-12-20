//! Server-rendered pages that update the moment a push arrives
//! (`docs/contracts/server-rendered-ui.md` section 21): the page policy's connect source, the
//! document scripts, the island's asset, the gateway table of each environment, the ticket route,
//! and the long-run component in both modes with its refresh route.
//!
//! The kit fixtures of `push-listener` and `long-run-push` run in `ui_kit.rs`; the `rules` cases of
//! `conformance/push/topics.json` run in `push.rs` against `TopicRule::allows`, the evaluation the
//! ticket route here applies.
#![expect(clippy::unwrap_used, reason = "conformance test harness")]

use std::fs;
use std::future::Future;
use std::panic::{UnwindSafe, catch_unwind};
use std::path::Path;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::to_bytes;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use bytes::Bytes;
use http::header::{CONTENT_TYPE, ORIGIN};
use http::{HeaderValue, Method};
use jiff::Timestamp;
use serde_json::{Value, json};
use seroni_core::config::Environment;
use seroni_core::{
    AppBuilder, AppName, Boot, ClientId, Context, FixedClock, Permission, PrincipalId,
};
use seroni_db::{Databases, Db};
use seroni_http::{DispatcherConfig, HttpError, Request, Router, TestClient};
use seroni_longrun::{RunProgress, RunView, State};
use seroni_push::{CheckedTicketError, PushModule, Pushes, TicketKeys, TicketRoute};
use seroni_ui::assets::{Assets, PUSH_SHA256};
use seroni_ui::html::{Html, RenderCtx};
use seroni_ui::kit::longrun::{LongRunProps, long_run};
use seroni_ui::kit::push::{PushListenerProps, push_listener};
use seroni_ui::longruns::{LongRunViews, RunExtras, RunReader};
use seroni_ui::push::PushListeners;
use seroni_ui::views::{
    Views, ViewsConfig, ViewsError, csp, csp_with_image_sources, csp_with_loopback_sources,
    csp_with_sources,
};
use sha2::{Digest, Sha256};
use sqlx::postgres::PgPoolOptions;
use tokio::time::timeout;

const GATEWAY: &str = "https://platform.example.com/api";
const SERVICE: &str = "https://orders.example.com";

fn views_with(cfg: ViewsConfig) -> Result<Views, ViewsError> {
    Views::new(Arc::new(Assets::load()), cfg)
}

fn panics(f: impl FnOnce() + UnwindSafe) -> bool {
    catch_unwind(f).is_err()
}

// ------------------------------------------------------------------------------------------------
// The island: served with its type, pinned, and loaded by every document when there is a gateway.

#[test]
fn the_island_is_served_as_javascript_and_pinned() {
    let assets = Assets::load();
    let bytes = assets.bytes("fc-push.js").unwrap();
    assert_eq!(bytes.len(), 14_089);
    assert_eq!(hex::encode(Sha256::digest(bytes)), PUSH_SHA256);
    let shared = fs::read(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../java/seroni-ui/src/main/resources/fw-ui/fc-push.js"),
    )
    .unwrap();
    assert_eq!(
        bytes,
        shared.as_slice(),
        "the copy is the Java source file's bytes"
    );

    // the versioned URL carries a query: serve it by path and query as a router would
    let url = assets.url("fc-push.js").unwrap();
    let (path, query) = url.split_once('?').unwrap();
    let resp = assets.serve(&Method::GET, path, Some(query), &http::HeaderMap::new());
    assert_eq!(resp.status(), 200);
    assert_eq!(
        resp.headers()[CONTENT_TYPE],
        "text/javascript; charset=utf-8"
    );
    assert_eq!(resp.headers()["x-content-type-options"], "nosniff");
    assert!(
        resp.headers()["cache-control"]
            .to_str()
            .unwrap()
            .contains("immutable")
    );
}

/// The policy and the document of a full page of `views`.
async fn page_headers(views: &Views) -> (String, String) {
    let page = views
        .page(
            &http::HeaderMap::new(),
            "Orders",
            &Html::raw("<p>x</p>"),
            &RenderCtx::default(),
        )
        .unwrap();
    let csp = page.headers()["content-security-policy"]
        .to_str()
        .unwrap()
        .to_owned();
    let bytes = to_bytes(page.into_body(), usize::MAX).await.unwrap();
    (csp, String::from_utf8(bytes.to_vec()).unwrap())
}

#[tokio::test]
async fn a_gateway_adds_its_origin_to_connect_src_and_loads_the_island_in_every_document() {
    let plain = views_with(ViewsConfig::default()).unwrap();
    let (plain_csp, plain_doc) = page_headers(&plain).await;
    assert_eq!(plain_csp, csp(&[]).unwrap(), "no gateway: byte for byte");
    assert!(!plain_doc.contains("fc-push"));
    assert_eq!(plain.push_gateway(), "");

    let live = views_with(ViewsConfig::default().with_push_gateway(GATEWAY, "production")).unwrap();
    let (live_csp, live_doc) = page_headers(&live).await;
    assert_eq!(
        live_csp,
        csp_with_sources(&[], &[], &["https://platform.example.com"]).unwrap()
    );
    assert!(
        live_csp
            .contains("; connect-src 'self' https://platform.example.com; frame-ancestors 'none';")
    );
    let script = format!(
        "<script type=\"module\" src=\"{}\"></script>",
        live.assets().url("fc-push.js").unwrap()
    );
    assert!(live_doc.contains(&script), "{live_doc}");
    assert_eq!(live.push_gateway(), GATEWAY);
    assert!(!live.push_gateway_is_loopback());

    // an empty address is no gateway
    let empty = views_with(ViewsConfig::default().with_push_gateway("", "production")).unwrap();
    assert_eq!(page_headers(&empty).await.0, csp(&[]).unwrap());

    // a document script is any JavaScript asset, once, after Datastar; anything else is refused
    let two = views_with(ViewsConfig::default().with_document_scripts([
        "fc-diagram.js",
        "fc-diagram.js",
        "datastar.js",
    ]))
    .unwrap();
    let (_, doc) = page_headers(&two).await;
    let diagram = two.assets().url("fc-diagram.js").unwrap();
    assert_eq!(doc.matches(&format!("src=\"{diagram}\"")).count(), 1);
    for bad in ["kit.css", "nonexistent.js", "KIT-THIRD-PARTY-NOTICES.md"] {
        assert!(
            views_with(ViewsConfig::default().with_document_scripts([bad])).is_err(),
            "{bad}"
        );
    }
}

// ------------------------------------------------------------------------------------------------
// The page policy: the connect-source lists (the image-source rule, to the letter).

const SOURCES_ACCEPTED: [(&[&str], &str); 8] = [
    (&[], "connect-src 'self'"),
    (
        &["https://tile.openstreetmap.org"],
        "connect-src 'self' https://tile.openstreetmap.org",
    ),
    (
        &[
            "https://tile.openstreetmap.org",
            "https://tiles.example.org",
            "https://cdn.example.net",
        ],
        "connect-src 'self' https://tile.openstreetmap.org https://tiles.example.org https://cdn.example.net",
    ),
    (
        &["https://*.tile.openstreetmap.org"],
        "connect-src 'self' https://*.tile.openstreetmap.org",
    ),
    (
        &["https://tiles.example.org:8443"],
        "connect-src 'self' https://tiles.example.org:8443",
    ),
    (
        &["https://localhost:65535", "https://192.168.0.10:1"],
        "connect-src 'self' https://localhost:65535 https://192.168.0.10:1",
    ),
    (
        &["HTTPS://Tile.OpenStreetMap.ORG"],
        "connect-src 'self' https://tile.openstreetmap.org",
    ),
    (
        &[
            "https://b.example.org",
            "https://a.example.org",
            "https://b.example.org",
            "HTTPS://A.example.org",
        ],
        "connect-src 'self' https://b.example.org https://a.example.org",
    ),
];

const SOURCES_REFUSED: [&str; 51] = [
    "",
    "*",
    "https:",
    "https://",
    "https:/tile.example.org",
    "data:",
    "blob:",
    "'self'",
    "'none'",
    "http://tile.example.org",
    "wss://tile.example.org",
    "tile.example.org",
    "//tile.example.org",
    "https://tile.example.org/",
    "https://tile.example.org/tiles/{z}/{x}/{y}.png",
    "https://tile.example.org?x=1",
    "https://tile.example.org#x",
    "https://user@tile.example.org",
    "https://user:pw@tile.example.org",
    " https://tile.example.org",
    "https://tile.example.org ",
    "https://tile.example .org",
    "https://tile.example.org\t",
    "https://tile.example.org\n",
    "'https://tile.example.org'",
    "\"https://tile.example.org\"",
    "https://a.example.org,https://b.example.org",
    "https://a.example.org;",
    "https://a.example.org; script-src *",
    "https://*",
    "https://*.",
    "https://*.*.example.org",
    "https://a.*.example.org",
    "https://*example.org",
    "https://tile.example.org:",
    "https://tile.example.org:0",
    "https://tile.example.org:080",
    "https://tile.example.org:65536",
    "https://tile.example.org:99999",
    "https://tile.example.org:*",
    "https://tile..example.org",
    "https://.example.org",
    "https://example.org.",
    "https://tile_1.example.org",
    "https://[::1]",
    "https://tile.\u{212A}example.org",
    "https://til\u{e9}.example.org",
    "http://[::1]:8080",
    "https://localhost:8080/api",
    "https://tile.example.org:8443/x",
    "https://*.example.org:0",
];

fn base_csp() -> String {
    csp(&[]).unwrap()
}

#[test]
fn connect_sources_widen_only_connect_src() {
    for (sources, connect) in SOURCES_ACCEPTED {
        let got = csp_with_sources(&[], &[], sources).unwrap();
        let want = base_csp().replacen("connect-src 'self'", connect, 1);
        assert_eq!(got, want, "{sources:?}");
        let views =
            views_with(ViewsConfig::default().with_connect_sources(sources.iter().copied()))
                .unwrap();
        assert_eq!(views.csp_header(), want, "{sources:?}");
    }
    // image sources keep working beside them, and hashes too
    let both = csp_with_sources(
        &["sha256-abc="],
        &["https://tile.openstreetmap.org"],
        &["https://platform.example.com"],
    )
    .unwrap();
    assert!(both.contains("'unsafe-eval' 'sha256-abc='; style-src"));
    assert!(both.contains("; img-src 'self' data: https://tile.openstreetmap.org; font-src 'self'; connect-src 'self' https://platform.example.com; frame-ancestors"));
    // without connect sources the policy is byte for byte the one before the option existed
    assert_eq!(csp_with_sources(&[], &[], &[]).unwrap(), base_csp());
    assert_eq!(
        csp_with_sources(&[], &["https://t.example.org"], &[]).unwrap(),
        csp_with_image_sources(&[], &["https://t.example.org"]).unwrap()
    );
    assert_eq!(
        views_with(ViewsConfig::default().with_connect_sources(Vec::<String>::new()))
            .unwrap()
            .csp_header(),
        base_csp()
    );
}

#[test]
fn connect_sources_outside_the_rule_are_refused() {
    for bad in SOURCES_REFUSED {
        let err = csp_with_sources(&[], &[], &["https://ok.example.org", bad]).unwrap_err();
        assert!(err.to_string().contains("connect source"), "{bad:?}: {err}");
        assert!(
            views_with(ViewsConfig::default().with_connect_sources([bad])).is_err(),
            "{bad:?}"
        );
        assert!(
            views_with(
                ViewsConfig::default()
                    .with_loopback_connect_sources()
                    .with_connect_sources([bad])
            )
            .is_err(),
            "{bad:?} with the loopback option"
        );
    }
    for bad in [
        "",
        "*",
        "http://tile.example.org",
        "https://tile.example.org/",
    ] {
        let err = csp_with_sources(&[], &[], &[bad]).unwrap_err().to_string();
        assert!(err.contains("https origin"), "{bad:?}: {err}");
    }
}

#[test]
fn loopback_connect_sources_are_taken_only_with_the_option() {
    for (source, want) in [
        ("http://localhost", "http://localhost"),
        ("http://localhost:8080", "http://localhost:8080"),
        ("http://127.0.0.1", "http://127.0.0.1"),
        ("http://127.0.0.1:8080", "http://127.0.0.1:8080"),
        ("http://localhost:1", "http://localhost:1"),
        ("http://localhost:65535", "http://localhost:65535"),
        ("HTTP://LocalHost:8080", "http://localhost:8080"),
    ] {
        let got = csp_with_loopback_sources(&[], &[], &[source]).unwrap();
        assert_eq!(
            got,
            base_csp().replacen(
                "connect-src 'self'",
                &format!("connect-src 'self' {want}"),
                1
            ),
            "{source}"
        );
        // without the option it is refused, with a message that says what would take it
        let err = csp_with_sources(&[], &[], &["https://ok.example.org", source])
            .unwrap_err()
            .to_string();
        assert!(
            err.contains("connect source") && err.contains("local or test"),
            "{source}: {err}"
        );
        assert!(views_with(ViewsConfig::default().with_connect_sources([source])).is_err());
        // an image source is never plain http
        let err = csp_with_loopback_sources(&[], &[source], &[])
            .unwrap_err()
            .to_string();
        assert!(err.contains("image source"), "{source}: {err}");
    }
    for bad in [
        "http://[::1]",
        "http://[::1]:8080",
        "http://::1",
        "http://[0:0:0:0:0:0:0:1]:8080",
        "http://platform.example.com",
        "http://platform.example.com:8080",
        "http://localhost.example.com",
        "http://sub.localhost",
        "http://*.localhost",
        "http://*",
        "http://127.0.0.2:8080",
        "http://127.1",
        "http://0.0.0.0:8080",
        "http://10.0.0.1",
        "http://2130706433",
        "http://127.0.0.1.example.com",
        "http://localhost:0",
        "http://localhost:65536",
        "http://localhost:99999",
        "http://localhost:",
        "http://localhost:80a",
        "http://localhost/",
        "http://localhost:8080/",
        "http://localhost:8080/api",
        "http://localhost?x=1",
        "http://localhost#x",
        "http://user@localhost",
        "http://user:pw@localhost:8080",
        "http://localhost@evil.example",
        "http://localhost:8080 http://evil.example",
        "http://localhost; script-src *",
        " http://localhost",
        "http://localhost\n",
        "http:",
        "http://",
        "ws://localhost:8080",
        "localhost:8080",
        "//localhost:8080",
    ] {
        assert!(
            csp_with_loopback_sources(&[], &[], &["http://localhost:8080", bad]).is_err(),
            "{bad:?} accepted with the option"
        );
        assert!(
            views_with(
                ViewsConfig::default()
                    .with_loopback_connect_sources()
                    .with_connect_sources([bad])
            )
            .is_err(),
            "{bad:?}"
        );
    }
    // the option takes nothing away and changes nothing by itself
    for (sources, _) in SOURCES_ACCEPTED {
        assert_eq!(
            csp_with_loopback_sources(&[], &[], sources).unwrap(),
            csp_with_sources(&[], &[], sources).unwrap()
        );
    }
    assert_eq!(
        views_with(ViewsConfig::default().with_loopback_connect_sources())
            .unwrap()
            .csp_header(),
        base_csp()
    );
    // documents send the sources in the given order, each once
    let doc = views_with(
        ViewsConfig::default()
            .with_loopback_connect_sources()
            .with_connect_sources([
                "http://localhost:8080",
                "https://platform.example.com",
                "HTTP://LOCALHOST:8080",
                "http://127.0.0.1:8080",
            ]),
    )
    .unwrap();
    assert!(doc.csp_header().contains(
        "connect-src 'self' http://localhost:8080 https://platform.example.com http://127.0.0.1:8080;"
    ));
}

// ------------------------------------------------------------------------------------------------
// The gateway table of contract section 21 rule 6, in each environment.

#[tokio::test]
async fn the_gateway_of_each_environment() {
    let build =
        |url: &str, env: &str| views_with(ViewsConfig::default().with_push_gateway(url, env));
    for env in ["local", "test", "staging", "production"] {
        let v = build(GATEWAY, env).unwrap();
        assert_eq!(v.push_gateway(), GATEWAY, "{env}");
        assert!(!v.push_gateway_is_loopback());
    }
    // plain http on a loopback host: the gateway in local and test, a failure elsewhere
    for url in [
        "http://localhost:8080/api",
        "http://127.0.0.1:18080/tenants/acme_1/api",
        "http://localhost/api",
    ] {
        for env in ["local", "test"] {
            let v = build(url, env).unwrap();
            assert_eq!(v.push_gateway(), url, "{url} {env}");
            assert!(v.push_gateway_is_loopback());
            let origin = url
                .split("/api")
                .next()
                .unwrap()
                .split("/tenants")
                .next()
                .unwrap();
            assert!(
                v.csp_header()
                    .contains(&format!("connect-src 'self' {origin};")),
                "{url}: {}",
                v.csp_header()
            );
            assert!(
                page_headers(&v)
                    .await
                    .1
                    .contains(&v.assets().url("fc-push.js").unwrap())
            );
        }
        for env in ["staging", "production", ""] {
            let err = build(url, env).err().unwrap().to_string();
            assert!(err.contains("local and test"), "{url} {env}: {err}");
        }
    }
    // plain http on another host that is otherwise well-formed: no gateway in local and test
    for url in [
        "http://platform:8080/api",
        "http://platform.example.com/api",
    ] {
        for env in ["local", "test"] {
            let v = build(url, env).unwrap();
            assert_eq!(v.push_gateway(), "", "{url} {env}");
            assert_eq!(v.csp_header(), base_csp());
        }
        for env in ["staging", "production"] {
            assert!(build(url, env).is_err(), "{url} {env}");
        }
    }
    // anything else fails in every environment, `[::1]` included
    for url in [
        "http://[::1]:8080/api",
        "ftp://platform.example.com/api",
        "https://platform.example.com/api/",
        "https://Platform.example.com/api",
        "https://platform.example.com/api?x=1",
        "platform.example.com/api",
        "https://*.example.com/api",
    ] {
        for env in ["local", "test", "staging", "production"] {
            assert!(build(url, env).is_err(), "{url} {env}");
        }
    }
}

// ------------------------------------------------------------------------------------------------
// The element and the long-run component: what the kit refuses.

fn listener(refresh: &str) -> PushListenerProps {
    PushListenerProps {
        id: "live".to_owned(),
        gateway: GATEWAY.to_owned(),
        topics: vec!["orders:board".to_owned()],
        ticket_url: "/ui/push/ticket".to_owned(),
        refresh: refresh.to_owned(),
        ..PushListenerProps::default()
    }
}

fn gateway_run(state: &str) -> LongRunProps {
    LongRunProps {
        id: "long-run-run_1".to_owned(),
        state: state.to_owned(),
        gateway: GATEWAY.to_owned(),
        topic: "orders:long-run:prn_1:run_1".to_owned(),
        ticket_url: "/ui/push/ticket".to_owned(),
        refresh: "/ui/long-runs/run_1/refresh".to_owned(),
        ..LongRunProps::default()
    }
}

#[test]
fn a_component_refuses_a_refresh_path_that_is_not_local() {
    let ctx = RenderCtx::default();
    for bad in [
        "https://evil.example/x",
        "//evil.example/x",
        "orders",
        "/a?b=c",
        "/a b",
        "/a\"b",
        "javascript:alert(1)",
    ] {
        assert!(
            panics(|| {
                let _checked = push_listener(&listener(bad));
            }),
            "{bad}: the listener"
        );
        let mut p = gateway_run("RUNNING");
        p.refresh = bad.to_owned();
        assert!(
            panics(|| {
                let _checked = long_run(&RenderCtx::default(), &p);
            }),
            "{bad}: the long-run component"
        );
        // checked in every state, though the listener is rendered only while the run is active
        let mut done = gateway_run("SUCCEEDED");
        done.refresh = bad.to_owned();
        assert!(
            panics(|| {
                let _checked = long_run(&RenderCtx::default(), &done);
            }),
            "{bad}: a final state"
        );
    }
    // the ticket path is the same kind of path
    let mut p = listener("/orders");
    p.ticket_url = "https://evil.example/t".to_owned();
    assert!(panics(|| {
        let _checked = push_listener(&p);
    }));
    // and a good one renders
    let ok = long_run(&ctx, &gateway_run("RUNNING"));
    assert!(ok.as_str().contains("<fc-push id=\"long-run-run_1-push\""));
}

#[test]
fn a_long_run_is_live_in_one_way() {
    let ctx = RenderCtx::default();
    // gateway mode: the listener while the run is active, none in a final state
    for state in ["QUEUED", "RUNNING"] {
        assert!(
            long_run(&ctx, &gateway_run(state))
                .as_str()
                .contains("<fc-push ")
        );
    }
    for state in ["SUCCEEDED", "FAILED", "CANCELLED"] {
        let html = long_run(&ctx, &gateway_run(state));
        assert!(!html.as_str().contains("fc-push"), "{state}");
        assert!(!html.as_str().contains("data-live-url"), "{state}");
    }
    // stream mode keeps the hook and has no listener
    let stream = LongRunProps {
        id: "long-run-run_1".to_owned(),
        state: "RUNNING".to_owned(),
        live: "/ui/long-runs/run_1/live".to_owned(),
        ..LongRunProps::default()
    };
    let html = long_run(&ctx, &stream);
    assert!(
        html.as_str()
            .contains("data-live-url=\"/ui/long-runs/run_1/live\"")
    );
    assert!(!html.as_str().contains("fc-push"));
    // some of the four without the others, or any of them with `live`, is refused
    let full = gateway_run("RUNNING");
    for drop_one in 0..4 {
        let mut p = full.clone();
        match drop_one {
            0 => p.gateway.clear(),
            1 => p.topic.clear(),
            2 => p.ticket_url.clear(),
            _ => p.refresh.clear(),
        }
        assert!(
            panics(|| {
                let _checked = long_run(&RenderCtx::default(), &p);
            }),
            "without {drop_one}"
        );
    }
    let mut both = full.clone();
    both.live = "/ui/long-runs/run_1/live".to_owned();
    assert!(panics(|| {
        let _checked = long_run(&RenderCtx::default(), &both);
    }));
    // the topic passes the checks of the listener, in every state
    for topic in ["orders", "orders:{id}", "Orders:x", "orders:*"] {
        let mut p = full.clone();
        p.topic = topic.to_owned();
        assert!(
            panics(|| {
                let _checked = long_run(&RenderCtx::default(), &p);
            }),
            "{topic}"
        );
        p.state = "SUCCEEDED".to_owned();
        assert!(
            panics(|| {
                let _checked = long_run(&RenderCtx::default(), &p);
            }),
            "{topic} (final)"
        );
    }
    // a loopback gateway needs the prop
    let mut loopback = full;
    loopback.gateway = "http://localhost:8080/api".to_owned();
    assert!(panics(|| {
        let _checked = long_run(&RenderCtx::default(), &loopback);
    }));
    loopback.allow_loopback = true;
    assert!(
        long_run(&ctx, &loopback)
            .as_str()
            .contains("data-gateway=\"http://localhost:8080/api\"")
    );
}

// ------------------------------------------------------------------------------------------------
// The ticket route.

/// The module of `orders` on a pool that never connects (minting touches no database), with a
/// ticket key made for this run and the rules a page of this service declares.
async fn pushes() -> Pushes {
    let dir = tempfile::tempdir().unwrap();
    let key = TicketKeys::generate("test-2026-a").unwrap();
    let mut app = AppBuilder::new(AppName::of("ui-push-conformance"))
        .config_dir(dir.path().join("none"))
        .clock(Arc::new(FixedClock::at(
            Timestamp::from_second(1_800_000_000).unwrap(),
        )))
        .environment(Environment::from_pairs([
            ("APP_ENV", "test"),
            ("PUSH_TICKET_KEY", key.as_str()),
        ]));
    let declared = app.module(
        PushModule::new("orders")
            .topic("orders:client:{client}:board", &["orders:board:view"])
            .topic("orders:user:{principal}", &[])
            .public_topic("orders:announcements")
            .public_topic("orders:feed:{id}"),
    );
    let slot = Arc::new(Mutex::new(None));
    let out = Arc::clone(&slot);
    let _built = app
        .configure()
        .await
        .unwrap()
        .build(async move |boot: &mut Boot| {
            let pool = PgPoolOptions::new()
                .connect_lazy("postgres://unused@127.0.0.1:1/unused")
                .unwrap();
            let databases = Databases::of(Db::from_pool("main", pool, false));
            *out.lock().unwrap() = Some(declared.build(boot, &databases)?);
            Ok(())
        })
        .await
        .unwrap();
    slot.lock().unwrap().take().unwrap()
}

/// A signed-in caller by headers: `x-client`, `x-principal` and `x-perms` (comma separated); no
/// `x-client` is no session.
fn resolve_by_headers(router: &mut Router) {
    router.context_resolver(Arc::new(|req: &mut Request| {
        let get = |name: &str| {
            req.headers
                .get(name)
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned)
        };
        let (client, principal, perms) = (get("x-client"), get("x-principal"), get("x-perms"));
        Box::pin(async move {
            let Some(client) = client else {
                return Err(HttpError::unauthenticated("authentication required"));
            };
            let mut cx = Context::new(ClientId::new(client).unwrap());
            if let Some(p) = principal {
                cx = cx.with_principal(PrincipalId::new(p).unwrap());
            }
            let perms = perms
                .iter()
                .flat_map(|p| p.split(','))
                .filter(|p| !p.is_empty())
                .map(|p| Permission::try_from(p).unwrap())
                .collect::<Vec<_>>();
            Ok(cx.with_permissions(perms))
        })
    }));
}

struct Rig {
    http: TestClient,
    live: PushListeners,
}

async fn rig(gateway: &str) -> Rig {
    let views =
        Arc::new(views_with(ViewsConfig::default().with_push_gateway(gateway, "test")).unwrap());
    let live = PushListeners::new(&views, pushes().await, SERVICE).unwrap();
    let mut router = Router::new();
    resolve_by_headers(&mut router);
    live.register_routes(&mut router);
    Rig {
        http: TestClient::new(router.build(DispatcherConfig::default()).unwrap()),
        live,
    }
}

/// A same-origin JSON post as the element's `fetch` makes it.
fn post(path: &str, caller: Option<(&str, &str, &str)>, body: &str) -> Request {
    let mut req = Request::new(Method::POST, path);
    req.headers
        .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    req.headers
        .insert("sec-fetch-site", HeaderValue::from_static("same-origin"));
    if let Some((client, principal, perms)) = caller {
        req.headers.insert("x-client", client.parse().unwrap());
        req.headers
            .insert("x-principal", principal.parse().unwrap());
        req.headers.insert("x-perms", perms.parse().unwrap());
    }
    req.body = Bytes::from(body.to_owned());
    req
}

const ANN: (&str, &str, &str) = ("acme", "prn_ann", "orders:board:view");

fn topics_body(topics: &[&str]) -> String {
    json!({ "topics": topics }).to_string()
}

fn claims_of(ticket: &str) -> Value {
    let payload = ticket.split('.').nth(1).unwrap();
    serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).unwrap()).unwrap()
}

#[tokio::test]
async fn the_ticket_route_mints_for_the_topics_the_rules_allow() {
    let r = rig(GATEWAY).await;
    assert_eq!(r.live.ticket_path(), "/ui/push/ticket");
    let topics = [
        "orders:client:acme:board",
        "orders:user:prn_ann",
        "orders:announcements",
    ];
    let resp = r
        .http
        .send(post("/ui/push/ticket", Some(ANN), &topics_body(&topics)))
        .await;
    assert_eq!(resp.status, 200, "{}", resp.text().len());
    assert_eq!(resp.header("cache-control"), Some("no-store"));
    assert_eq!(resp.header("content-type"), Some("application/json"));
    let answer: Value = resp.json().unwrap();
    assert_eq!(answer.as_object().unwrap().len(), 1);
    let ticket = answer["ticket"].as_str().unwrap();
    // the claims of push contract 6.4: this caller's client and principal, these topics
    let claims = claims_of(ticket);
    assert_eq!(claims["iss"], "orders");
    assert_eq!(claims["aud"], "fw-push");
    assert_eq!(claims["client"], "acme");
    assert_eq!(claims["sub"], "prn_ann");
    assert_eq!(claims["topics"], json!(topics));
    assert_eq!(
        claims["exp"].as_i64().unwrap() - claims["iat"].as_i64().unwrap(),
        120
    );

    // a public topic needs no permission, and 100 topics are the most
    let hundred: Vec<String> = (0..100).map(|i| format!("orders:feed:f{i}")).collect();
    let refs: Vec<&str> = hundred.iter().map(String::as_str).collect();
    let resp = r
        .http
        .send(post(
            "/ui/push/ticket",
            Some(("acme", "prn_bob", "")),
            &topics_body(&refs),
        ))
        .await;
    assert_eq!(resp.status, 200);
}

#[tokio::test]
async fn the_ticket_route_needs_a_context() {
    let r = rig(GATEWAY).await;
    let resp = r
        .http
        .send(post(
            "/ui/push/ticket",
            None,
            &topics_body(&["orders:announcements"]),
        ))
        .await;
    assert_eq!(resp.status, 401);
    assert!(!resp.text().contains("ticket\""));
}

#[tokio::test]
async fn the_ticket_route_refuses_a_topic_the_rules_do_not_allow() {
    let r = rig(GATEWAY).await;
    let forbidden = [
        // another principal's own topic
        "orders:user:prn_bob",
        // another client's board, and the board without the permission
        "orders:client:globex:board",
    ];
    for topic in forbidden {
        let resp = r
            .http
            .send(post("/ui/push/ticket", Some(ANN), &topics_body(&[topic])))
            .await;
        assert_eq!(resp.status, 403, "{topic}");
        let body: Value = resp.json().unwrap();
        assert_eq!(body["error"], "TOPIC_FORBIDDEN", "{topic}");
        assert!(
            !resp.text().contains(topic),
            "the answer names the topic: {}",
            resp.text()
        );
        assert!(!resp.text().contains("ticket\""));
    }
    // among allowed ones the whole request is refused and nothing is minted
    let resp = r
        .http
        .send(post(
            "/ui/push/ticket",
            Some(ANN),
            &topics_body(&[
                "orders:announcements",
                "orders:user:prn_bob",
                "orders:user:prn_ann",
            ]),
        ))
        .await;
    assert_eq!(resp.status, 403);
    assert_eq!(resp.json::<Value>().unwrap()["error"], "TOPIC_FORBIDDEN");
    assert!(!resp.text().contains("prn_bob"));
    // the permission is the rule's: without it the board is forbidden
    let resp = r
        .http
        .send(post(
            "/ui/push/ticket",
            Some(("acme", "prn_ann", "")),
            &topics_body(&["orders:client:acme:board"]),
        ))
        .await;
    assert_eq!(resp.status, 403);
    // a concrete topic no rule covers is forbidden, not a validation failure
    let resp = r
        .http
        .send(post(
            "/ui/push/ticket",
            Some(ANN),
            &topics_body(&["orders:secret:1"]),
        ))
        .await;
    assert_eq!(resp.status, 403);
}

#[tokio::test]
async fn the_ticket_route_refuses_what_is_not_a_topic_of_this_application() {
    let r = rig(GATEWAY).await;
    let too_many: Vec<String> = (0..101).map(|i| format!("orders:feed:f{i}")).collect();
    let too_many_refs: Vec<&str> = too_many.iter().map(String::as_str).collect();
    let cases: Vec<(&str, String)> = vec![
        ("another application", topics_body(&["fulfil:order:1"])),
        (
            "a pattern with a placeholder",
            topics_body(&["orders:client:{client}:board"]),
        ),
        ("a pattern with a star", topics_body(&["orders:*"])),
        ("not a topic", topics_body(&["not a topic"])),
        ("one segment", topics_body(&["orders"])),
        ("an empty segment", topics_body(&["orders:"])),
        ("no topics", topics_body(&[])),
        ("101 topics", topics_body(&too_many_refs)),
        (
            "a string for the list",
            r#"{"topics":"orders:announcements"}"#.to_owned(),
        ),
        (
            "a number among them",
            r#"{"topics":["orders:announcements",1]}"#.to_owned(),
        ),
        (
            "an unknown member",
            r#"{"topics":["orders:announcements"],"x":1}"#.to_owned(),
        ),
        ("no members", "{}".to_owned()),
        ("not JSON", "topics=orders:announcements".to_owned()),
        ("not an object", r#"["orders:announcements"]"#.to_owned()),
        ("empty body", String::new()),
    ];
    for (name, body) in cases {
        let resp = r.http.send(post("/ui/push/ticket", Some(ANN), &body)).await;
        assert_eq!(resp.status, 400, "{name}: {}", resp.text());
        assert_eq!(
            resp.json::<Value>().unwrap()["error"],
            "VALIDATION",
            "{name}"
        );
        assert!(!resp.text().contains("fulfil"), "{name}: {}", resp.text());
        assert!(!resp.text().contains("\"ticket\""), "{name}");
    }
    // a topic of the application that is a pattern is not "forbidden": it is not a topic
    let body_too_big = format!("{{\"topics\":[\"orders:{}\"]}}", "x".repeat(70_000));
    let resp = r
        .http
        .send(post("/ui/push/ticket", Some(ANN), &body_too_big))
        .await;
    assert_eq!(resp.status, 413);
}

#[tokio::test]
async fn the_ticket_route_is_behind_the_sessions_cross_origin_guard() {
    let r = rig(GATEWAY).await;
    let body = topics_body(&["orders:announcements"]);
    let mut cross = post("/ui/push/ticket", Some(ANN), &body);
    cross
        .headers
        .insert("sec-fetch-site", HeaderValue::from_static("cross-site"));
    let resp = r.http.send(cross).await;
    assert_eq!(resp.status, 403);
    assert_eq!(
        resp.json::<Value>().unwrap()["error"],
        "CROSS_ORIGIN_REQUEST"
    );

    // an Origin that is not the service's, and no provenance at all
    let mut wrong_origin = post("/ui/push/ticket", Some(ANN), &body);
    wrong_origin.headers.remove("sec-fetch-site");
    wrong_origin
        .headers
        .insert(ORIGIN, HeaderValue::from_static("https://evil.example"));
    assert_eq!(r.http.send(wrong_origin).await.status, 403);
    let mut none = post("/ui/push/ticket", Some(ANN), &body);
    none.headers.remove("sec-fetch-site");
    assert_eq!(r.http.send(none).await.status, 403);

    // the service's own Origin is the provenance, and a form body is refused
    let mut own = post("/ui/push/ticket", Some(ANN), &body);
    own.headers.remove("sec-fetch-site");
    own.headers.insert(
        ORIGIN,
        HeaderValue::from_static("https://orders.example.com"),
    );
    assert_eq!(r.http.send(own).await.status, 200);
    let mut form = post(
        "/ui/push/ticket",
        Some(ANN),
        "topics=orders%3Aannouncements",
    );
    form.headers.insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/x-www-form-urlencoded"),
    );
    assert_eq!(r.http.send(form).await.status, 415);
}

#[tokio::test]
async fn the_route_and_the_listener_follow_the_prefix_and_the_gateway() {
    // without a gateway the route is still the service's, and a listener renders nothing
    let none = rig("").await;
    assert!(!none.live.enabled());
    assert!(
        none.live
            .props("x", "/board", &["orders:announcements".to_owned()])
            .is_none()
    );
    assert!(
        none.live
            .listener("x", "/board", &["orders:announcements".to_owned()])
            .as_str()
            .is_empty()
    );
    let resp = none
        .http
        .send(post(
            "/ui/push/ticket",
            Some(ANN),
            &topics_body(&["orders:announcements"]),
        ))
        .await;
    assert_eq!(resp.status, 200);

    let r = rig(GATEWAY).await;
    assert!(r.live.enabled());
    let topics = vec!["orders:client:acme:board".to_owned()];
    let props = r.live.props("board-live", "/board", &topics).unwrap();
    assert_eq!(props.gateway, GATEWAY);
    assert_eq!(props.ticket_url, "/ui/push/ticket");
    assert_eq!(props.refresh, "/board");
    assert!(!props.allow_loopback);
    assert_eq!(
        r.live.listener("board-live", "/board", &topics).as_str(),
        "<fc-push id=\"board-live\" hidden data-gateway=\"https://platform.example.com/api\" data-topics=\"orders:client:acme:board\" data-ticket-url=\"/ui/push/ticket\" data-event=\"fc-push\" data-refresh-url=\"/board\" data-on:fc-push=\"@get(el.dataset.refreshUrl)\"></fc-push>"
    );

    // a loopback gateway in test: the listener carries the choice
    let lo = rig("http://localhost:8080/api").await;
    assert!(lo.live.props("x", "", &topics).unwrap().allow_loopback);

    // the prefix is literal segments
    let views = views_with(ViewsConfig::default()).unwrap();
    let base = PushListeners::new(&views, pushes().await, SERVICE).unwrap();
    for bad in ["ui", "/ui/", "/ui/{id}", "/a b", "//ui", "/"] {
        assert!(base.clone().with_prefix(bad).is_err(), "{bad}");
    }
    let moved = base.with_prefix("/app/ui").unwrap();
    assert_eq!(moved.ticket_path(), "/app/ui/push/ticket");
}

// ------------------------------------------------------------------------------------------------
// The long-run component in both modes, and its refresh route.

fn view(id: &str, state: State, topic: Option<&str>) -> RunView {
    let now = Timestamp::from_second(1_800_000_000).unwrap();
    RunView {
        id: id.to_owned(),
        kind: "orders-export".to_owned(),
        state,
        created_at: now,
        started_at: None,
        updated_at: now,
        finished_at: None,
        cancel_requested: false,
        can_cancel: true,
        steps: 0,
        step_failures: None,
        next_attempt_at: None,
        progress: RunProgress {
            done: 300,
            total: 1000,
            detail: None,
        },
        result: None,
        result_object: None,
        error: None,
        topic: topic.map(str::to_owned),
    }
}

/// Reads runs from a table, by the read rule of the long-run module: another client's run is a 404.
struct Runs(Mutex<Vec<(String, RunView)>>);

impl RunReader for Runs {
    fn view<'a>(
        &'a self,
        cx: &'a Context,
        id: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<RunView, HttpError>> + Send + 'a>> {
        Box::pin(async move {
            self.0
                .lock()
                .unwrap()
                .iter()
                .find(|(client, v)| client == cx.client().as_str() && v.id == id)
                .map(|(_, v)| v.clone())
                .ok_or_else(|| HttpError::not_found("no such run"))
        })
    }
}

fn extras(view: &RunView) -> RunExtras {
    RunExtras {
        title: "Orders export".to_owned(),
        live: format!("/ui/long-runs/{}/live", view.id),
        cancel_action: format!("/ui/long-runs/{}/cancel", view.id),
    }
}

#[tokio::test]
async fn the_long_run_mapping_chooses_the_mode_by_gateway_and_topic() {
    let views =
        Arc::new(views_with(ViewsConfig::default().with_push_gateway(GATEWAY, "test")).unwrap());
    let live = PushListeners::new(&views, pushes().await, SERVICE).unwrap();
    let ctx = RenderCtx::default();

    // gateway mode: a gateway and a topic
    let gateway_mode = LongRunViews::new(Arc::clone(&views))
        .with_push(&live)
        .with_extras(extras);
    let v = view(
        "run_1",
        State::Running,
        Some("orders:long-run:prn_ann:run_1"),
    );
    let p = gateway_mode.props(&v);
    assert_eq!(p.id, "long-run-run_1");
    assert_eq!(p.gateway, GATEWAY);
    assert_eq!(p.topic, "orders:long-run:prn_ann:run_1");
    assert_eq!(p.ticket_url, "/ui/push/ticket");
    assert_eq!(p.refresh, "/ui/long-runs/run_1/refresh");
    assert_eq!(p.live, "");
    assert_eq!(p.cancel_action, "/ui/long-runs/run_1/cancel");
    assert_eq!(p.title, "Orders export");
    let html = gateway_mode.component(&ctx, &v);
    assert!(
        html.as_str()
            .contains("<fc-push id=\"long-run-run_1-push\"")
    );
    assert!(!html.as_str().contains("data-live-url"));

    // stream mode: a run without a topic keeps its stream, whatever the module has
    let no_topic = view("run_2", State::Running, None);
    let p = gateway_mode.props(&no_topic);
    assert_eq!((p.gateway.as_str(), p.refresh.as_str()), ("", ""));
    assert_eq!(p.live, "/ui/long-runs/run_2/live");
    let html = gateway_mode.component(&ctx, &no_topic);
    assert!(
        html.as_str()
            .contains("data-live-url=\"/ui/long-runs/run_2/live\"")
    );
    assert!(!html.as_str().contains("fc-push"));

    // stream mode: no listeners, or listeners of a module without a gateway
    let plain_views = Arc::new(views_with(ViewsConfig::default()).unwrap());
    let plain_live = PushListeners::new(&plain_views, pushes().await, SERVICE).unwrap();
    for mode in [
        LongRunViews::new(Arc::clone(&views)).with_extras(extras),
        LongRunViews::new(Arc::clone(&plain_views))
            .with_push(&plain_live)
            .with_extras(extras),
    ] {
        let p = mode.props(&v);
        assert_eq!(p.gateway, "");
        assert_eq!(p.live, "/ui/long-runs/run_1/live");
        let html = mode.component(&ctx, &v);
        assert!(html.as_str().contains("data-live-url"));
        assert!(!html.as_str().contains("fc-push"));
    }

    // the cancel path only when the viewer may cancel; the final state has no listener
    let mut cannot = v.clone();
    cannot.can_cancel = false;
    assert_eq!(gateway_mode.props(&cannot).cancel_action, "");
    let done = view(
        "run_1",
        State::Succeeded,
        Some("orders:long-run:prn_ann:run_1"),
    );
    assert!(
        !gateway_mode
            .component(&ctx, &done)
            .as_str()
            .contains("fc-push")
    );

    // a loopback gateway in test: the component carries the choice
    let lo_views = Arc::new(
        views_with(ViewsConfig::default().with_push_gateway("http://localhost:8080/api", "test"))
            .unwrap(),
    );
    let lo_live = PushListeners::new(&lo_views, pushes().await, SERVICE).unwrap();
    let lo = LongRunViews::new(lo_views).with_push(&lo_live);
    let p = lo.props(&v);
    assert!(p.allow_loopback);
    assert!(
        lo.component(&ctx, &v)
            .as_str()
            .contains("data-gateway=\"http://localhost:8080/api\"")
    );
}

#[tokio::test]
async fn the_refresh_route_answers_one_patch_and_holds_nothing_open() {
    let views =
        Arc::new(views_with(ViewsConfig::default().with_push_gateway(GATEWAY, "test")).unwrap());
    let live = PushListeners::new(&views, pushes().await, SERVICE).unwrap();
    let lr = LongRunViews::new(Arc::clone(&views))
        .with_push(&live)
        .with_extras(extras);
    let runs = Arc::new(Runs(Mutex::new(vec![
        (
            "acme".to_owned(),
            view(
                "run_1",
                State::Running,
                Some("orders:long-run:prn_ann:run_1"),
            ),
        ),
        (
            "acme".to_owned(),
            view(
                "run_2",
                State::Succeeded,
                Some("orders:long-run:prn_ann:run_2"),
            ),
        ),
        (
            "globex".to_owned(),
            view(
                "run_3",
                State::Running,
                Some("orders:long-run:prn_bob:run_3"),
            ),
        ),
    ])));
    let mut router = Router::new();
    resolve_by_headers(&mut router);
    lr.register_routes(&mut router, runs);
    let http = TestClient::new(router.build(DispatcherConfig::default()).unwrap());

    let get = |id: &str, caller: Option<(&str, &str, &str)>| {
        let mut req = Request::new(Method::GET, &format!("/ui/long-runs/{id}/refresh"));
        if let Some((client, principal, perms)) = caller {
            req.headers.insert("x-client", client.parse().unwrap());
            req.headers
                .insert("x-principal", principal.parse().unwrap());
            req.headers.insert("x-perms", perms.parse().unwrap());
        }
        req
    };
    // one patch by id, and the response ends: the client collects the whole body, so a stream that
    // stayed open would time out here
    let resp = timeout(Duration::from_secs(5), http.send(get("run_1", Some(ANN))))
        .await
        .expect("the refresh response ends");
    assert_eq!(resp.status, 200);
    assert!(
        resp.header("content-type")
            .unwrap()
            .starts_with("text/event-stream")
    );
    let body = resp.text();
    assert_eq!(
        body.matches("event: datastar-patch-elements").count(),
        1,
        "{body}"
    );
    assert!(body.contains("id=\"long-run-run_1\""), "{body}");
    assert!(
        body.contains("<fc-push id=\"long-run-run_1-push\""),
        "{body}"
    );
    assert!(
        body.contains("data-refresh-url=\"/ui/long-runs/run_1/refresh\""),
        "{body}"
    );
    assert!(!body.contains("data-live-url"));

    // a final state is rendered like any other, and holds no listener
    let resp = timeout(Duration::from_secs(5), http.send(get("run_2", Some(ANN))))
        .await
        .expect("the refresh response ends");
    assert_eq!(resp.status, 200);
    assert!(resp.text().contains("id=\"long-run-run_2\""));
    assert!(!resp.text().contains("fc-push"));

    // the read rule is the module's: another client's run is a 404, and no Context is a 401
    assert_eq!(http.send(get("run_3", Some(ANN))).await.status, 404);
    assert_eq!(http.send(get("run_missing", Some(ANN))).await.status, 404);
    assert_eq!(http.send(get("run_1", None)).await.status, 401);
    let mut other_method = get("run_1", Some(ANN));
    other_method.method = Method::POST;
    assert_ne!(http.send(other_method).await.status, 200);
}

// ------------------------------------------------------------------------------------------------
// The API ticket route (push contract section 6.4a) and the checked mint both routes call.

fn cx_of(client: &str, principal: &str, perms: &[&str]) -> Context {
    Context::new(ClientId::new(client).unwrap())
        .with_principal(PrincipalId::new(principal).unwrap())
        .with_permissions(perms.iter().map(|p| Permission::try_from(*p).unwrap()))
}

#[tokio::test]
async fn the_checked_mint_checks_every_topic_against_the_rules() {
    let pushes = pushes().await;
    let ann = cx_of("acme", "prn_ann", &["orders:board:view"]);
    let owned = |t: &[&str]| t.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
    let ticket = pushes
        .ticket_checked(
            &ann,
            &owned(&["orders:client:acme:board", "orders:user:prn_ann"]),
        )
        .unwrap();
    let claims = claims_of(&ticket);
    assert_eq!(claims["client"], "acme");
    assert_eq!(claims["sub"], "prn_ann");
    assert_eq!(
        pushes.ticket_checked(
            &ann,
            &owned(&["orders:announcements", "orders:user:prn_bob"])
        ),
        Err(CheckedTicketError::Forbidden)
    );
    assert_eq!(
        pushes.ticket_checked(
            &cx_of("acme", "prn_ann", &[]),
            &owned(&["orders:client:acme:board"])
        ),
        Err(CheckedTicketError::Forbidden)
    );
    for bad in [
        owned(&[]),
        owned(&["fulfil:order:1"]),
        owned(&["orders:client:{client}:board"]),
        owned(&["orders:*"]),
        owned(&["orders"]),
        (0..101).map(|i| format!("orders:feed:f{i}")).collect(),
    ] {
        assert_eq!(
            pushes.ticket_checked(&ann, &bad),
            Err(CheckedTicketError::Invalid)
        );
    }
}

#[tokio::test]
async fn the_api_ticket_route_is_the_checked_mint_under_the_api_prefix() {
    let mut router = Router::new();
    resolve_by_headers(&mut router);
    let route = TicketRoute::new(pushes().await, SERVICE).unwrap();
    assert_eq!(route.path(), "/api/push/ticket");
    route.mount(&mut router);
    let http = TestClient::new(router.build(DispatcherConfig::default()).unwrap());
    let path = "/api/push/ticket";

    let allowed = [
        "orders:client:acme:board",
        "orders:user:prn_ann",
        "orders:announcements",
    ];
    let resp = http
        .send(post(path, Some(ANN), &topics_body(&allowed)))
        .await;
    assert_eq!(resp.status, 200);
    assert_eq!(resp.header("cache-control"), Some("no-store"));
    let claims = claims_of(resp.json::<Value>().unwrap()["ticket"].as_str().unwrap());
    assert_eq!(claims["topics"], json!(allowed));
    assert_eq!(claims["client"], "acme");
    assert_eq!(claims["aud"], "fw-push");

    assert_eq!(
        http.send(post(path, None, &topics_body(&allowed)))
            .await
            .status,
        401
    );
    // one refused topic among allowed ones refuses all, and names none
    let resp = http
        .send(post(
            path,
            Some(ANN),
            &topics_body(&["orders:announcements", "orders:user:prn_bob"]),
        ))
        .await;
    assert_eq!(resp.status, 403);
    assert_eq!(resp.json::<Value>().unwrap()["error"], "TOPIC_FORBIDDEN");
    assert!(!resp.text().contains("prn_bob"));
    let too_many: Vec<String> = (0..101).map(|i| format!("orders:feed:f{i}")).collect();
    let too_many: Vec<&str> = too_many.iter().map(String::as_str).collect();
    for body in [
        topics_body(&["fulfil:order:1"]),
        topics_body(&["orders:client:{client}:board"]),
        topics_body(&["orders:*"]),
        topics_body(&[]),
        topics_body(&too_many),
        "not json".to_owned(),
        r#"{"topics":"orders:announcements"}"#.to_owned(),
    ] {
        let resp = http.send(post(path, Some(ANN), &body)).await;
        assert_eq!(resp.status, 400, "{}", resp.text());
        assert_eq!(resp.json::<Value>().unwrap()["error"], "VALIDATION");
    }
    let mut cross = post(path, Some(ANN), &topics_body(&allowed));
    cross
        .headers
        .insert("sec-fetch-site", HeaderValue::from_static("cross-site"));
    assert_eq!(http.send(cross).await.status, 403);
    assert!(
        TicketRoute::new(pushes().await, SERVICE)
            .unwrap()
            .with_prefix("/a b")
            .is_err()
    );
    assert!(TicketRoute::new(pushes().await, "not a url").is_err());

    // the guard is on by default: no provenance at all is refused, as a wrong Origin is
    let mut none = post(path, Some(ANN), &topics_body(&allowed));
    none.headers.remove("sec-fetch-site");
    assert_eq!(http.send(none).await.status, 403);
    let mut wrong = post(path, Some(ANN), &topics_body(&allowed));
    wrong.headers.remove("sec-fetch-site");
    wrong
        .headers
        .insert(ORIGIN, HeaderValue::from_static("https://evil.example"));
    assert_eq!(http.send(wrong).await.status, 403);

    // the named opt-out, for a bearer-token service: no provenance headers needed
    let mut open = Router::new();
    resolve_by_headers(&mut open);
    TicketRoute::new(pushes().await, SERVICE)
        .unwrap()
        .without_cross_origin_guard()
        .mount(&mut open);
    let open = TestClient::new(open.build(DispatcherConfig::default()).unwrap());
    let mut bearer = post(path, Some(ANN), &topics_body(&allowed));
    bearer.headers.remove("sec-fetch-site");
    assert_eq!(open.send(bearer).await.status, 200);
}
