//! The rules and ticket keys the service syncs to the Logres push gateway (push contract section 18):
//! the body, the order after the definitions, the dry run, and the warning when the platform client
//! is disabled.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)] // helpers of a test crate, as tests (clippy.toml)

mod common;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::State;
use axum::response::Response;
use common::{LogCapture, TICKET_KEY, at, build, offline_db};
use http::{Request, StatusCode, header};
use serde_json::{Value, json};
use seroni_core::config::Environment;
use seroni_core::{AppBuilder, AppName, ApplicationCode, Boot, FixedClock, PrincipalId, Secret};
use seroni_logres::{
    CatalogConfig, Definitions, PlatformClient, PlatformConfig, SyncCommand, SyncOnBoot,
};
use seroni_push::{PushModule, Pushes};
use tokio::net::TcpListener;
use tracing::subscriber::{set_default, set_global_default};

type Calls = Arc<Mutex<Vec<(String, String, Value)>>>;

async fn handle(State(calls): State<Calls>, req: Request<Body>) -> Response {
    let method = req.method().as_str().to_owned();
    let path = req.uri().path().to_owned();
    let bytes = to_bytes(req.into_body(), 1 << 20).await.unwrap();
    let body: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    calls.lock().unwrap().push((method, path, body));
    let answer = json!({"applicationCode": "fulfil", "created": 1, "updated": 0, "deleted": 0, "syncedCodes": []});
    let mut resp = Response::new(Body::from(serde_json::to_vec(&answer).unwrap()));
    *resp.status_mut() = StatusCode::OK;
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static("application/json"),
    );
    resp
}

async fn fake_platform() -> (String, Calls) {
    let calls = Calls::default();
    let app = Router::new()
        .fallback(handle)
        .with_state(Arc::clone(&calls));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });
    (format!("http://{addr}"), calls)
}

fn platform(base_url: &str, enabled: bool) -> Arc<PlatformClient> {
    let cfg = PlatformConfig {
        enabled,
        base_url: base_url.to_owned(),
        application: ApplicationCode::try_from("fulfil").unwrap(),
        client_id: "fulfil-svc".to_owned(),
        client_secret: None,
        static_token: Some(Secret::new("test-token".to_owned())),
        static_service_principal: Some(PrincipalId::try_from("prn_0SVC").unwrap()),
        timeout: Duration::from_secs(2),
    };
    Arc::new(PlatformClient::new(cfg, Arc::new(FixedClock::at(at()))).unwrap())
}

async fn pushes() -> Pushes {
    build(
        PushModule::new("fulfil")
            .topic("fulfil:order:{principal}:{id}", &["fulfil:order:view"])
            .topic("fulfil:user:{principal}", &[])
            .topic(
                "fulfil:team:{principal}",
                &["fulfil:team:view", "fulfil:team:edit"],
            )
            .public_topic("fulfil:announcements"),
        &[("PUSH_TICKET_KEY", TICKET_KEY)],
        offline_db(),
    )
    .await
    .unwrap()
}

fn definitions(pushes: &Pushes) -> Definitions {
    let mut defs = Definitions::new();
    defs.module("fulfil").event_type(
        "fulfil:orders:order:changed",
        "Order changed",
        "An order changed.",
    );
    defs.module("push").pushes(pushes);
    defs
}

fn catalog(pushes: &Pushes) -> seroni_logres::Catalog {
    definitions(pushes)
        .catalog(
            &ApplicationCode::try_from("fulfil").unwrap(),
            &CatalogConfig::default(),
        )
        .unwrap()
}

#[tokio::test]
async fn the_sync_sends_the_rules_and_the_public_keys_after_the_definitions() {
    let pushes = pushes().await;
    let (base, calls) = fake_platform().await;
    let command = SyncCommand::new(platform(&base, true), catalog(&pushes));
    let mut out = Vec::new();
    assert_eq!(
        command.execute(&[], &mut out).await,
        0,
        "{}",
        String::from_utf8_lossy(&out)
    );

    let calls = calls.lock().unwrap().clone();
    let paths: Vec<&str> = calls.iter().map(|c| c.1.as_str()).collect();
    assert!(calls.iter().all(|c| c.0 == "POST"), "every sync is a POST");
    assert_eq!(
        paths,
        [
            "/api/applications/fulfil/event-types/sync",
            "/api/applications/fulfil/push/sync"
        ],
        "the push category follows the definitions"
    );
    let body = &calls[1].2;
    assert_eq!(
        body,
        &json!({
            "rules": [
                {"pattern": "fulfil:order:{principal}:{id}", "requires": ["fulfil:order:view"]},
                {"pattern": "fulfil:user:{principal}"},
                {"pattern": "fulfil:team:{principal}", "requires": ["fulfil:team:view", "fulfil:team:edit"]},
                {"pattern": "fulfil:announcements", "public": true}
            ],
            "keys": {"keys": [{
                "kty": "OKP", "crv": "Ed25519", "kid": "test-2026-a",
                "x": "C5tnrYkj67IDkzahPXBR70jrqnjByoUmQMvv4oOk5S8",
                "alg": "EdDSA", "use": "sig"
            }]}
        })
    );
    let text = body.to_string();
    assert!(
        !text.contains("5BgJptHbkz4uIeRqgLz3Ws") && !text.contains("\"d\""),
        "the private seed never leaves the service: {text}"
    );
}

#[tokio::test]
async fn a_dry_run_lists_the_patterns_and_sends_nothing() {
    let pushes = pushes().await;
    let (base, calls) = fake_platform().await;
    let command = SyncCommand::new(platform(&base, true), catalog(&pushes));
    let mut out = Vec::new();
    assert_eq!(
        command.execute(&["--dry-run".to_owned()], &mut out).await,
        0
    );
    let text = String::from_utf8(out).unwrap();
    assert!(text.contains("PUSH"), "{text}");
    for pattern in [
        "fulfil:order:{principal}:{id}",
        "fulfil:user:{principal}",
        "fulfil:announcements",
    ] {
        assert!(text.contains(pattern), "{pattern}: {text}");
    }
    assert!(text.contains("dry run: nothing was sent"), "{text}");
    assert!(
        calls.lock().unwrap().is_empty(),
        "a dry run makes no request"
    );
}

async fn register_on_boot(platform: Arc<PlatformClient>, pushes: Option<&Pushes>) -> LogCapture {
    let capture = LogCapture::default();
    // Without a listener for the whole process, another test may have `tracing` turn an event off for all.
    set_global_default(tracing_subscriber::registry()).ok();
    let _guard = set_default(
        tracing_subscriber::fmt()
            .with_writer(capture.clone())
            .with_ansi(false)
            .finish(),
    );
    let defs = match pushes {
        Some(p) => definitions(p),
        None => {
            let mut d = Definitions::new();
            d.module("fulfil").event_type(
                "fulfil:orders:order:changed",
                "Order changed",
                "An order changed.",
            );
            d
        }
    };
    let cat = Arc::new(
        defs.catalog(
            &ApplicationCode::try_from("fulfil").unwrap(),
            &CatalogConfig::default(),
        )
        .unwrap(),
    );
    let dir = tempfile::tempdir().unwrap();
    let app = AppBuilder::new(AppName::of("push-test"))
        .config_dir(dir.path().join("none"))
        .environment(Environment::from_pairs([("APP_ENV", "test")]));
    let _built = app
        .configure()
        .await
        .unwrap()
        .build(async move |boot: &mut Boot| {
            SyncOnBoot::new(platform, cat, true).register(boot);
            Ok(())
        })
        .await
        .unwrap();
    capture
}

#[tokio::test]
async fn a_disabled_platform_client_warns_once_that_the_rules_are_not_synced() {
    let pushes = pushes().await;
    let capture = register_on_boot(platform("http://127.0.0.1:1", false), Some(&pushes)).await;
    let warnings = capture.warnings();
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    assert!(warnings[0].contains("push rules"), "{}", warnings[0]);
}

#[tokio::test]
async fn no_warning_when_the_client_is_enabled_or_declares_no_rules() {
    let pushes = pushes().await;
    let on = register_on_boot(platform("http://127.0.0.1:1", true), Some(&pushes)).await;
    assert!(on.warnings().is_empty(), "{:?}", on.warnings());
    let none = register_on_boot(platform("http://127.0.0.1:1", false), None).await;
    assert!(none.warnings().is_empty(), "{:?}", none.warnings());
}
